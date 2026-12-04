import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import {
	OWN_ANSWER_LINE,
	ROTATION_CONTEXT_HEADER,
	rotationContextBlock,
	THREAD_ANSWER_LINE,
	THREAD_CONTEXT_HEADER,
	THREAD_QUESTION_LINE,
	THREAD_ROOT_LINE,
} from "../core/mailbox-thread-context";
import { fencedBlock } from "../core/turn-prompt-guard";
import type { Logger } from "../log";
import { PRIVATE_DURABLE, writeFileAtomic } from "../ops/atomic-write";
import { INJECTION_WARNING_HEAD, injectionWarning, scanForInjection } from "../safety/injection";
import type { Store } from "../store/db";
import { formatLocal } from "../time";
import type { AgyAccountPool, AgyBlockedAccount } from "./agy-account-pool";
import { formatPromptRejectedError, isPromptFingerprintRejection } from "./agy-cloak";
import { finalLineQuotaNotice, isQuotaErrorText, quotaRetryNotice } from "./agy-notice";
import { OmpDriverError } from "./driver";
import { isRecord } from "./type-guards";

/** Re-exported for drivers that fingerprint what they send without importing the cloak module. */
export { hasAgyFingerprint } from "./agy-cloak";

export const DEFAULT_QUOTA_BLOCK_MS = 60 * 60_000;
export const QUOTA_RESET_BUFFER_MS = 120_000;
export const EFFORT_SUFFIX = /-(low|medium|high|xhigh)$/;
const MAX_POINTER_BYTES = 64 * 1024;

/** Updates that only refresh state; any other kind is debug-logged once. */
export const QUIET_UPDATES: Record<string, true> = {
	available_commands_update: true,
	session_info_update: true,
	current_mode_update: true,
	user_message_chunk: true,
	plan: true,
};

const RESET_PHRASE = /Resets in ([0-9hms.\s]+)/i;
const RESET_PART = /([\d.]+)\s*([hms])/gi;

/** Parses agy's `Resets in 2h30m` phrase into ms plus safety buffer (falls back to 60 min + buffer). */
export function parseResetDurationMs(detail: string): number {
	const match = RESET_PHRASE.exec(detail);
	if (match !== null) {
		const phrase = match[1] ?? "";
		let totalMs = 0;
		for (const part of phrase.matchAll(RESET_PART)) {
			const value = Number(part[1]);
			const unit = part[2]?.toLowerCase();
			if (!Number.isFinite(value) || value <= 0) continue;
			if (unit === "h") totalMs += value * 3_600_000;
			else if (unit === "m") totalMs += value * 60_000;
			else if (unit === "s") totalMs += value * 1_000;
		}
		if (totalMs > 0) return Math.ceil(totalMs) + QUOTA_RESET_BUFFER_MS;
	}
	return DEFAULT_QUOTA_BLOCK_MS + QUOTA_RESET_BUFFER_MS;
}

/** Prepends an injection warning line when quoted lines inside a rotation block contain instruction-like text. */
function applyRotationInjectionWarning(block: string, log?: Logger, originKey?: string): string {
	if (block.startsWith(INJECTION_WARNING_HEAD)) return block;
	const quoted = block
		.split("\n")
		.filter(
			(line) =>
				line.startsWith(THREAD_ANSWER_LINE) ||
				line.startsWith(OWN_ANSWER_LINE) ||
				line.startsWith(THREAD_QUESTION_LINE) ||
				line.startsWith(THREAD_ROOT_LINE),
		);
	const where = "스레드 맥락";
	const findings = scanForInjection(quoted.join("\n"), where);
	const warning = injectionWarning(findings);
	if (warning === null) return block;
	log?.info("injection_flagged", { origin: originKey, where, kinds: findings.map((f) => f.kind) });
	return `${warning}\n${block}`;
}

/** A prompt already carrying rotation/thread context at its start (past one leading injection-warning line). */
function hasContextHead(prompt: string): boolean {
	const rest = prompt.startsWith(INJECTION_WARNING_HEAD) ? prompt.slice(prompt.indexOf("\n") + 1) : prompt;
	return rest.startsWith(ROTATION_CONTEXT_HEADER) || rest.startsWith(THREAD_CONTEXT_HEADER);
}

/** Prepends `rotationContext` once to a retried/switched prompt when not already carrying thread/rotation context. */
export function prependRotationContext(prompt: string, context: string | null): string {
	if (context === null || context === "") return prompt;
	if (hasContextHead(prompt)) return prompt;
	return `${fencedBlock(applyRotationInjectionWarning(context))}\n\n${prompt}`;
}

/** Builds a rotation context block for `originKey` from the store's latest inbound row of that origin. */
export function latestRotationContext(store: Store | undefined, originKey: string, log?: Logger): string | null {
	if (store === undefined) return null;
	const row = store.lastInbound(originKey);
	if (row === undefined) return null;
	const block = rotationContextBlock(store, originKey, row);
	return block === null ? null : applyRotationInjectionWarning(block, log, originKey);
}

/** Human-readable quota failure line naming either the switched next account or the soonest reset time. */
export function formatQuotaExhaustedError(params: {
	detail: string;
	hadToolCall: boolean;
	nextAccount?: string | undefined;
	soonest?: AgyBlockedAccount | undefined;
	timezone?: string | undefined;
}): string {
	const { detail, hadToolCall, nextAccount, soonest, timezone } = params;
	if (nextAccount === undefined) {
		const resetHint =
			soonest === undefined
				? ""
				: ` (가장 빠른 리셋: ${formatLocal(soonest.until, timezone ?? "UTC")}, ${soonest.name})`;
		return `agy rate limited (429): 모든 계정 한도 소진${resetHint}`;
	}
	if (hadToolCall) {
		return `agy rate limited (429): ${detail} (도구 실행 후 중단 — 다음 계정 ${nextAccount}으로 전환됨, 이어서 요청해 주세요)`;
	}
	return `agy rate limited (429): ${detail} (다음 계정 ${nextAccount}으로 전환됨, 이어서 요청해 주세요)`;
}

/** Errors built by `allAccountsExhaustedError`: marked by identity, so no caller has to compare the wording. */
const allExhaustedErrors = new WeakSet<Error>();

/** Builds the `rpc_error` thrown when every pool account is currently rate-limited. */
export function allAccountsExhaustedError(accounts: AgyAccountPool, now: number, timezone?: string): OmpDriverError {
	const error = new OmpDriverError(
		"rpc_error",
		formatQuotaExhaustedError({
			detail: "all accounts exhausted",
			hadToolCall: false,
			soonest: accounts.soonestReset(now),
			timezone,
		}),
	);
	allExhaustedErrors.add(error);
	return error;
}

/** True for the error `allAccountsExhaustedError` built: agy could not start a turn because every account is blocked. */
export function isAllAccountsExhausted(error: unknown): boolean {
	return error instanceof Error && allExhaustedErrors.has(error);
}

/** The head of every agy quota failure's turn error (the daemon blocks a headless agy task on it). */
export const AGY_RATE_LIMIT_HEAD = "agy rate limited (429)";

/** Records a quota retry notice detail (`RESOURCE_EXHAUSTED …`) onto the active turn. */
export function setQuotaNotice(
	turn: {
		rateLimit?: string;
		rateLimitDetail?: string;
		rateLimitResetMs?: number;
		promptFingerprinted?: boolean;
		promptRejected?: boolean;
	},
	detail: string,
): void {
	turn.rateLimitDetail = detail;
	if (isPromptFingerprintRejection(detail, turn.promptFingerprinted === true)) {
		turn.promptRejected = true;
		turn.rateLimit = formatPromptRejectedError(detail);
		return;
	}
	turn.rateLimit = `${AGY_RATE_LIMIT_HEAD}: ${detail}`;
	turn.rateLimitResetMs = parseResetDurationMs(detail);
}

/** Records a 429/RESOURCE_EXHAUSTED error failure onto the turn when no retry notice already did. */
export function recordQuotaFailure(
	turn: {
		rateLimit?: string;
		rateLimitDetail?: string;
		rateLimitResetMs?: number;
		promptFingerprinted?: boolean;
		promptRejected?: boolean;
	},
	failure: unknown,
): void {
	if (failure === undefined || turn.rateLimit !== undefined) return;
	const message = failure instanceof Error ? failure.message : String(failure);
	if (!isQuotaErrorText(message)) return;
	setQuotaNotice(turn, quotaRetryNotice(message) ?? message);
}

/** Records a final-line quota notice on a normal `end_turn` reply when no earlier notice or failure already did. */
export function recordFinalQuotaNotice(
	turn: { rateLimit?: string; rateLimitDetail?: string; rateLimitResetMs?: number; hadToolCall?: boolean },
	stopReason: string | undefined,
	text: string,
): boolean {
	if (turn.rateLimit !== undefined || stopReason !== "end_turn") return false;
	const detail = finalLineQuotaNotice(text, { standaloneOnly: turn.hadToolCall !== true });
	if (detail === undefined) return false;
	setQuotaNotice(turn, detail);
	return true;
}

/** Extracts the quota detail from a print-mode result (error text when failed, final line when succeeded). A
 * successful turn applies the ACP rule: with `hadToolCall` the trailing line is a quota notice even after prose,
 * without one only a standalone notice counts (a prose answer merely quoting the line is not a 429). */
export function resultQuotaDetail(
	succeeded: boolean,
	error: string,
	text: string,
	hadToolCall?: boolean,
): string | undefined {
	if (!succeeded) return isQuotaErrorText(error) ? (quotaRetryNotice(error) ?? error) : undefined;
	return finalLineQuotaNotice(text, { standaloneOnly: hadToolCall !== true });
}

export interface AgyPointer {
	conversationId: string;
	account?: string;
}

export function readAgyPointer(pointerPath: string): AgyPointer | undefined {
	try {
		if (lstatSync(pointerPath).isFile() !== true) return undefined;
		const fd = openSync(pointerPath, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
		let raw: string;
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.size > MAX_POINTER_BYTES) return undefined;
			raw = readFileSync(fd, "utf8");
		} finally {
			closeSync(fd);
		}
		const parsed: unknown = JSON.parse(raw);
		if (!isRecord(parsed) || typeof parsed.conversationId !== "string") return undefined;
		const account = typeof parsed.account === "string" && parsed.account !== "" ? parsed.account : undefined;
		return account === undefined
			? { conversationId: parsed.conversationId }
			: { conversationId: parsed.conversationId, account };
	} catch {
		return undefined;
	}
}

export function writeAgyPointer(sessionDir: string, pointerPath: string, sessionId: string, account?: string): void {
	mkdirSync(resolve(sessionDir), { recursive: true });
	const payload = account === undefined ? { conversationId: sessionId } : { conversationId: sessionId, account };
	writeFileAtomic(pointerPath, `${JSON.stringify(payload)}\n`, PRIVATE_DURABLE);
}

export function clearAgyPointer(pointerPath: string): void {
	rmSync(pointerPath, { force: true });
}

/** Extracts and validates an agy conversation id from a file path or raw id string. */
export function parseAgySessionStem(sessionFile: string): string {
	const stem =
		sessionFile
			.replace(/\.(jsonl?|pb)$/, "")
			.split(/[/\\]/)
			.at(-1) ?? "";
	if (!/^[\w-]{8,}$/.test(stem)) {
		throw new OmpDriverError("rpc_error", `not an agy conversation id: ${sessionFile}`);
	}
	return stem;
}

/**
 * The session pair that differs: `undefined` when either identity is unknown, when a path-like identity resolves to
 * the expected file, or when an unpinned driver reports a bare conversation id (it rebinds its pointer by design).
 * A bare id otherwise compares against the stem of the expected file. Returns the pair so callers keep the
 * `SessionOpenCheck` narrowing (a boolean helper cannot narrow `expected`/`actual` to `string`).
 */
export function differingSession(
	expected: string | undefined,
	actual: string | undefined,
	pinned: boolean,
): { expected: string; actual: string } | undefined {
	if (expected === undefined || actual === undefined) return undefined;
	if (actual.includes("/") || actual.includes("\\") || actual.endsWith(".jsonl")) {
		return resolve(expected) === resolve(actual) ? undefined : { expected, actual };
	}
	if (!pinned) return undefined;
	return parseAgySessionStem(expected) === actual ? undefined : { expected, actual };
}
