/**
 * Cold-resume rotation: a chat conversation whose prompt cache expired while it was quiet starts its next turn in a
 * new epoch's empty session instead of rewriting the whole old context into the cache. The pending row keeps its place
 * (`Store.rotateEpochKeepPending`); the first prompt re-feeds the thread head and the previous epoch's latest exchanges.
 */
import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { redactHistoricalAttachments } from "../channel/attachment-scope";
import { COLD_RESUME_ROTATE_DEFAULT_TOKENS, type JabbuConfig } from "../config";
import { isLaneOrigin, isTaskOrigin } from "../lanes/status";
import { MONITOR_ORIGIN_PREFIX } from "../monitors/ledger";
import { SESSION_TAIL_MAX_BYTES } from "../omp/session-tail";
import type { InboundRow } from "../store/db-rows";
import {
	type CacheBaseline,
	CacheMonitor,
	cacheCallOf,
	isColdCache,
	shouldRotateOnColdResume,
} from "../turn/cache-monitor";
import {
	MAX_ROTATION_EXCHANGES,
	OWN_ANSWER_LINE,
	ROTATION_CONTEXT_HEADER,
	threadHeadLines,
} from "./mailbox-thread-context";
import { type MailboxDeps, sessionToResume } from "./mailbox-types";
import { threadRefOfOrigin } from "./normalize";
import { parseChatOrigin } from "./origin-key";

/** The rotation block's ceiling in characters; the oldest exchanges go first. */
export const ROTATION_BLOCK_MAX_CHARS = 8000;
/** Characters of one question or answer in the block (the agy path keeps its own, byte-based preview). */
const EXCHANGE_PREVIEW_CHARS = 1000;
/**
 * A chat session file this large rotates at its next turn, idle or not: a fresh omp child answers the driver's first
 * `get_entries` with the whole session, and omp refuses a response over 64 MiB (`MAX_RPC_REASSEMBLED_BYTES`), so a
 * session past that fails every turn after a restart. Half of the ceiling leaves room for the entries' JSON framing.
 */
export const SESSION_ROTATE_MAX_BYTES = 32 * 1024 * 1024;

type RotationDeps = Pick<
	MailboxDeps,
	| "store"
	| "originKey"
	| "clock"
	| "log"
	| "sessionDirFor"
	| "coldResumeRotateTokens"
	| "onLargeLaneSession"
	| "remoteLaneSessionSize"
>;

/** What a rotation leaves for the turn's first prompt: the old epoch and the session file it ran in. */
export interface ColdResumeRotation {
	row: InboundRow;
	previousEpoch: number;
	previousFile: string | undefined;
	prefixTokens: number;
	idleMs: number;
	/** Set when the rotation came from the session file's size (`SESSION_ROTATE_MAX_BYTES`), not a cold cache. */
	sessionBytes?: number;
}

/** The token threshold the daemon hands every mailbox: the config's (default on), off for an agy bot (it rotates itself). */
export function coldResumeTokens(config: Pick<JabbuConfig, "agent" | "coldResumeRotateTokens">): number {
	return config.agent === "agy" ? 0 : (config.coldResumeRotateTokens ?? COLD_RESUME_ROTATE_DEFAULT_TOKENS);
}

/** Thread line of a rotated turn. */
export function formatColdResumeNotice(info: { prefixTokens: number; sessionBytes?: number }): string {
	if (info.sessionBytes !== undefined) {
		return `-# 세션 기록이 커져(${Math.round(info.sessionBytes / (1024 * 1024))}MB) 새 세션으로 이어 갑니다`;
	}
	return `-# 오래 쉰 대화라 새 세션으로 이어 갑니다(이전 문맥 ${Math.round(info.prefixTokens / 1000)}k)`;
}

/**
 * The last assistant call of a session file that reports cache use as a cache baseline, read from the last
 * {@link SESSION_TAIL_MAX_BYTES} only (a long-lived session file is never loaded whole); throws when the file cannot
 * be read. An aborted record or one with no usage or zero tokens says nothing about the cache: the call before it counts.
 */
function sessionBaseline(file: string): CacheBaseline | undefined {
	const fd = openSync(file, "r");
	try {
		const size = fstatSync(fd).size;
		const start = Math.max(0, size - SESSION_TAIL_MAX_BYTES);
		const buffer = Buffer.alloc(size - start);
		readSync(fd, buffer, 0, buffer.length, start);
		const lines = buffer.toString("utf8").split("\n");
		for (let i = lines.length - 1; i >= 0; i--) {
			let entry: { timestamp?: unknown; message?: { role?: unknown } } | undefined;
			try {
				entry = JSON.parse(lines[i] ?? "");
			} catch {
				continue;
			}
			if (entry?.message?.role !== "assistant") continue;
			const stamp = entry.timestamp;
			const at = typeof stamp === "string" ? Date.parse(stamp) : typeof stamp === "number" ? stamp : Number.NaN;
			const call = Number.isNaN(at) ? undefined : cacheCallOf(entry.message, at);
			if (call === undefined) continue;
			const monitor = new CacheMonitor();
			monitor.seed(call);
			if (monitor.baseline !== undefined) return monitor.baseline;
		}
		return undefined;
	} finally {
		closeSync(fd);
	}
}

/**
 * Rotates the origin to a new epoch when its new turn resumes a cold cache of `coldResumeRotateTokens` or more, or
 * when its session file has reached `SESSION_ROTATE_MAX_BYTES` (cache state then does not matter). The
 * baseline is the mailbox's own, else the session file's last assistant record (no child is started for it; an
 * unreadable file means no rotation). Chat conversations only: monitors, [TASK]s and lanes never rotate; a lane at the
 * size ceiling is warned instead (`warnLargeLaneSession`). `row` of the result is the pending row after the move to the
 * new epoch; the caller stops the idle child and resets its cache state.
 */
export function rotateOnColdResume(
	deps: RotationDeps,
	baseline: CacheBaseline | undefined,
	row: InboundRow,
): ColdResumeRotation | undefined {
	const { store, originKey, clock, log } = deps;
	if (isLaneOrigin(originKey)) {
		void warnLargeLaneSession(deps, row.threadRef);
		return undefined;
	}
	const tokens = deps.coldResumeRotateTokens?.() ?? 0;
	if (parseChatOrigin(originKey) === undefined) return undefined;
	if (originKey.startsWith(MONITOR_ORIGIN_PREFIX) || isTaskOrigin(originKey)) return undefined;
	const origin = store.getOrigin(originKey);
	if (origin === undefined) return undefined;
	const now = clock.now();
	let previousFile: string | undefined;
	let known = baseline;
	let sessionBytes: number | undefined;
	try {
		previousFile = sessionToResume(origin);
		const size = previousFile === undefined || !existsSync(previousFile) ? 0 : statSync(previousFile).size;
		if (size >= SESSION_ROTATE_MAX_BYTES) sessionBytes = size;
		else {
			// `0` turns off the cold-cache rotation only: the size ceiling still applies below.
			if (tokens <= 0) return undefined;
			if (known === undefined && previousFile !== undefined) known = sessionBaseline(previousFile);
			if (known === undefined || !shouldRotateOnColdResume(known, now, tokens)) return undefined;
		}
	} catch (error) {
		log.warn("cold_resume_baseline_failed", { origin: originKey, error: String(error) });
		return undefined;
	}
	const rotated = store.rotateEpochKeepPending(originKey, deps.sessionDirFor(originKey, origin.epoch + 1));
	const idleMs = known === undefined ? 0 : now - known.at;
	log.info("epoch_new", {
		origin: originKey,
		epoch: rotated.epoch,
		reason: sessionBytes === undefined ? "cold_resume" : "session_size",
		prefix: known?.prefix ?? 0,
		idleSec: Math.round(idleMs / 1000),
		...(sessionBytes === undefined ? {} : { sessionBytes }),
	});
	return {
		row: store.getInbound(row.platformMessageId) ?? row,
		previousEpoch: origin.epoch,
		previousFile,
		prefixTokens: known?.prefix ?? 0,
		idleMs,
		sessionBytes,
	};
}

/** Thread line of a lane whose session file reached `SESSION_ROTATE_MAX_BYTES` (lanes keep their session). */
export function formatLargeLaneSessionNotice(info: { sessionBytes: number }): string {
	const mb = Math.round(info.sessionBytes / (1024 * 1024));
	return `⚠️ 레인 세션 기록이 ${mb}MB입니다. 64MB를 넘으면 재시작 뒤 이 레인의 턴이 모두 실패하니, 마무리하거나 새 레인으로 나눠 주세요.`;
}

/** Lane session files already warned in this process (`warnLargeLaneSession` fires once per file). */
const warnedLaneSessions = new Set<string>();

/**
 * Warns a lane's thread once when its session file has reached `SESSION_ROTATE_MAX_BYTES`: a lane never rotates (its
 * work lives in the session), so the owner decides. A remote lane's session lives on its host, so when no local
 * session file exists — unpinned, or pinned to a host path by `/resume-jabbu` — the driver-reported file is stat on
 * the host (size only) instead, and the seam falls back to the lane's newest remote session file when no driver
 * runs; without that dep, or when the host cannot stat it, a remote lane is not warned — today's behaviour. A
 * failing stat or notice is logged and never stops the turn. The local stat runs before any await, so a local lane
 * is warned synchronously as before.
 */
async function warnLargeLaneSession(deps: RotationDeps, threadRef: string): Promise<void> {
	const { store, originKey, log, onLargeLaneSession, remoteLaneSessionSize } = deps;
	if (onLargeLaneSession === undefined) return;
	try {
		const origin = store.getOrigin(originKey);
		const file = origin === undefined ? undefined : sessionToResume(origin);
		// A pinned file that is not on this machine (a host path from `/resume-jabbu`) is not a local file: the
		// remote stat still runs for it. Gating on `file === undefined` alone left such a lane unwarned.
		const remote =
			(file === undefined || !existsSync(file)) && remoteLaneSessionSize !== undefined
				? await remoteLaneSessionSize(originKey)
				: undefined;
		const remoteFile = remote?.file;
		const sessionBytes = file !== undefined && existsSync(file) ? statSync(file).size : (remote?.bytes ?? 0);
		// The warned-once key is the file actually stat'ed: the driver-reported (or discovered) remote file when
		// the remote stat ran, else the pinned/local file.
		const warnedFile = remoteFile ?? file;
		if (warnedFile === undefined || warnedLaneSessions.has(warnedFile)) return;
		if (sessionBytes < SESSION_ROTATE_MAX_BYTES) return;
		warnedLaneSessions.add(warnedFile);
		log.warn("lane_session_large", { origin: originKey, sessionBytes });
		onLargeLaneSession({ originKey, threadRef, sessionBytes });
	} catch (error) {
		log.warn("lane_session_large_failed", { origin: originKey, error: String(error) });
	}
}

/** Tells the owner's thread about the rotation; a failing notice is logged and never stops the turn. */
export function noticeColdResumeRotated(
	deps: Pick<MailboxDeps, "originKey" | "log" | "onColdResumeRotated">,
	threadRef: string,
	rotation: ColdResumeRotation,
): void {
	const { originKey, log, onColdResumeRotated } = deps;
	try {
		const { prefixTokens, idleMs, sessionBytes } = rotation;
		onColdResumeRotated?.({
			originKey,
			threadRef,
			prefixTokens,
			idleMs,
			...(sessionBytes === undefined ? {} : { sessionBytes }),
		});
	} catch (error) {
		log.warn("cold_resume_notice_failed", { origin: originKey, error: String(error) });
	}
}

/**
 * `text` on one line, cut to `EXCHANGE_PREVIEW_CHARS` characters (not bytes: a Korean answer survives whole). A cut
 * that would split an emoji drops its high half too: the block is a model prompt, and a lone surrogate is invalid in it.
 */
const preview = (text: string): string => {
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length <= EXCHANGE_PREVIEW_CHARS) return flat;
	const split = (flat.charCodeAt(EXCHANGE_PREVIEW_CHARS - 1) & 0xfc00) === 0xd800;
	return flat.slice(0, split ? EXCHANGE_PREVIEW_CHARS - 1 : EXCHANGE_PREVIEW_CHARS);
};

/**
 * The first prompt's context of a rotated omp session: the thread head and the previous epoch's latest exchanges
 * (oldest dropped first to stay within `ROTATION_BLOCK_MAX_CHARS`). The previous session file is deliberately not
 * named: it is raw omp JSONL carrying live attachment handles, and the washed exchanges already carry its content.
 */
export function coldResumeContextBlock(
	deps: Pick<RotationDeps, "store" | "originKey">,
	current: InboundRow,
	previous: Pick<ColdResumeRotation, "previousEpoch">,
): string | null {
	const { store, originKey } = deps;
	const threadRef = threadRefOfOrigin(originKey);
	const head = threadRef === undefined ? [] : threadHeadLines(store, threadRef, originKey, current);
	const pairs = store
		.listOriginExchanges(originKey, previous.previousEpoch, MAX_ROTATION_EXCHANGES)
		.map((exchange) => [
			`- 받은 질문(${new Date(exchange.askedAt).toISOString()}): ${preview(redactHistoricalAttachments(exchange.question))}`,
			`${OWN_ANSWER_LINE}(${new Date(exchange.answeredAt).toISOString()}): ${preview(redactHistoricalAttachments(exchange.answer))}`,
		]);
	if (head.length + pairs.length === 0) return null;
	const render = (dropped: number): string =>
		[ROTATION_CONTEXT_HEADER, ...head, ...pairs.slice(dropped).flat()].join("\n");
	let dropped = 0;
	while (dropped < pairs.length && render(dropped).length > ROTATION_BLOCK_MAX_CHARS) dropped++;
	return render(dropped).slice(0, ROTATION_BLOCK_MAX_CHARS);
}

/** One line to the new turn's thread when it resumes a large conversation whose cache has expired; returns the baseline noticed. */
export function warnColdCache(
	deps: Pick<MailboxDeps, "originKey" | "clock" | "log" | "onColdCache">,
	cache: CacheMonitor,
	warned: CacheBaseline | undefined,
	threadRef: string,
): CacheBaseline | undefined {
	const { originKey, clock, log } = deps;
	const baseline = cache.baseline;
	const now = clock.now();
	if (originKey.startsWith(MONITOR_ORIGIN_PREFIX) || baseline === undefined || baseline === warned) return warned;
	if (!isColdCache(baseline, now)) return warned;
	const price = cache.writeCostPerToken;
	const idleMs = now - baseline.at;
	deps.onColdCache?.({
		originKey,
		threadRef,
		prefixTokens: baseline.prefix,
		idleMs,
		...(price === undefined ? {} : { estimatedCost: price * baseline.prefix }),
	});
	log.info("cold_cache_warned", { origin: originKey, prefix: baseline.prefix, idleSec: Math.round(idleMs / 1000) });
	return baseline;
}
