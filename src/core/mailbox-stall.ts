import { MONITOR_ORIGIN_PREFIX } from "../monitors/ledger";
import { turnAnswerParts } from "../omp/answers";
import { entryText, type OmpEntry, type OmpEvent } from "../omp/driver";
import { TAIL_WAIT_END_EVENT, TAIL_WAIT_START_EVENT } from "../omp/rpc-driver";
import { isRecord } from "../omp/type-guards";
import {
	type ActiveTurn,
	type MailboxDeps,
	type MailboxHost,
	minutes,
	type StallEscalation,
	sessionToResume,
} from "./mailbox-types";
import { readSessionEntriesSince } from "./tool-free-recovery";
import { isTurnPromptFor, MONITOR_STALL_ABORT_MS, promptTextOf, STALL_NOTIFY_COUNT, STALL_NOTIFY_MS } from "./types";

/** Proven completed answer read from the origin's session JSONL before a stall abort. */
export interface StalledAnswerProof {
	text: string;
	parts: string[];
	assistantEntryId: string;
}

const TOOL_CONTENT_BLOCK_TYPES = new Set(["toolCall", "tool_use", "server_tool_use", "toolResult", "tool_result"]);

/** Stall-abort notice retries: the post reports not delivered, so the abort waits this long between tries. */
const STALL_ABORT_NOTICE_ATTEMPTS = 3;
const STALL_ABORT_NOTICE_RETRY_MS = 250;

function hasToolBlock(content: unknown): boolean {
	if (!Array.isArray(content)) return false;
	return content.some(
		(block) => isRecord(block) && typeof block.type === "string" && TOOL_CONTENT_BLOCK_TYPES.has(block.type),
	);
}

/**
 * Verifies from session entries that every prompt of the turn landed in order and the last message after the final
 * prompt is a non-empty, error-free assistant `stop` reply without pending tool blocks. Fails closed (`undefined`)
 * on any missing prompt, incomplete stopReason, errorMessage, tool block, or empty text.
 */
export function proveCompletedAnswer(
	entries: readonly OmpEntry[],
	prompts: readonly string[],
	lastOnly: boolean,
): StalledAnswerProof | undefined {
	if (prompts.length === 0) return undefined;
	let searchFrom = 0;
	let firstPromptAt = -1;
	let lastPromptAt = -1;
	for (const prompt of prompts) {
		let matchedAt = -1;
		for (let i = searchFrom; i < entries.length; i++) {
			const entry = entries[i];
			if (
				entry !== undefined &&
				entry.type === "message" &&
				entry.message?.role === "user" &&
				isTurnPromptFor(entryText(entry), prompt)
			) {
				matchedAt = i;
				break;
			}
		}
		if (matchedAt === -1) return undefined;
		if (firstPromptAt === -1) firstPromptAt = matchedAt;
		lastPromptAt = matchedAt;
		searchFrom = matchedAt + 1;
	}
	const afterLast = entries.slice(lastPromptAt + 1);
	const last = afterLast.findLast((entry) => entry.type === "message");
	const msg: unknown = last?.message;
	if (last === undefined || !isRecord(msg)) return undefined;
	if (msg.role !== "assistant" || msg.stopReason !== "stop") return undefined;
	if (typeof msg.errorMessage === "string" && msg.errorMessage.trim() !== "") return undefined;
	if (hasToolBlock(msg.content)) return undefined;
	const lastText = entryText(last);
	if (lastText.trim() === "") return undefined;
	if (lastOnly) return { text: lastText, parts: [lastText], assistantEntryId: last.id };
	const parts = turnAnswerParts(entries.slice(firstPromptAt + 1));
	return parts.length === 0 ? undefined : { text: parts.join("\n\n"), parts, assistantEntryId: last.id };
}

/** Reads the turn's session JSONL on disk and probes whether a concluded reply already landed for all dispatched rows. */
export function probeStalledAnswer(
	deps: Pick<MailboxDeps, "store" | "log" | "originKey">,
	turn: ActiveTurn,
	sessionFile: string | undefined,
): StalledAnswerProof | undefined {
	const origin = deps.store.getOrigin(deps.originKey);
	const file = origin?.sessionFile ?? sessionFile ?? (origin === undefined ? undefined : sessionToResume(origin));
	if (file === undefined) return undefined;
	const prompts = deps.store
		.listInbound({ originKey: deps.originKey, state: "dispatched" })
		.filter((row) => row.opRef === turn.opRef)
		.map((row) => promptTextOf(row.textRef));
	if (prompts.length === 0) return undefined;
	try {
		const entries = readSessionEntriesSince(file, turn.entryCursor);
		if (entries === undefined) return undefined;
		return proveCompletedAnswer(entries, prompts, deps.originKey.startsWith(MONITOR_ORIGIN_PREFIX));
	} catch (error) {
		deps.log.warn("stall_probe_failed", { origin: deps.originKey, opRef: turn.opRef, file, error: String(error) });
		return undefined;
	}
}

/**
 * Before aborting a stalled monitor turn, probes the session JSONL while the child context is still intact; if a
 * completed reply is proven, settles the turn as completed (stopping the wedged child) without posting a failure notice.
 */
export async function abortStalledTurn(
	host: MailboxHost,
	turn: ActiveTurn,
	info: StallEscalation,
	sessionFile: string | undefined,
	abortWith: (turn: ActiveTurn, error: string, stopFirst: boolean, warnEvent: string) => Promise<void>,
): Promise<void> {
	const driver = host.driver();
	if (!driver || host.turn() !== turn || turn.finalArrived) return;
	const { originKey, log, onStallEscalate } = host.deps;
	const proof = probeStalledAnswer(host.deps, turn, sessionFile);
	if (proof !== undefined) {
		log.info("stall_abort_recovered", {
			origin: originKey,
			opRef: turn.opRef,
			entry: proof.assistantEntryId,
			silentMs: info.totalSilentMs,
			chars: proof.text.length,
		});
		await host.onFinal(driver, { opRef: turn.opRef, status: "completed", text: proof.text }, true);
		return;
	}
	log.warn("stall_escalated", {
		origin: originKey,
		opRef: turn.opRef,
		kind: info.kind,
		count: info.count,
		totalSilentMs: info.totalSilentMs,
	});
	// The abort notice is the owner's only trace of the abort, and the turn never judges again: retry it while
	// the post reports not delivered (the incident is already un-resolved, so a retry re-notifies). A throw
	// still only logs, as before.
	const escalate = async (): Promise<boolean | undefined> => {
		try {
			return await onStallEscalate?.(info);
		} catch (error) {
			log.warn("stall_escalate_failed", { origin: originKey, opRef: turn.opRef, error: String(error) });
			return undefined;
		}
	};
	let delivered = await escalate();
	for (let attempt = 1; delivered === false && attempt < STALL_ABORT_NOTICE_ATTEMPTS; attempt += 1) {
		await new Promise<void>((resolve) => setTimeout(resolve, STALL_ABORT_NOTICE_RETRY_MS));
		delivered = await escalate();
	}
	if (delivered === false)
		log.warn("stall_abort_notice_failed", {
			origin: originKey,
			opRef: turn.opRef,
			attempts: STALL_ABORT_NOTICE_ATTEMPTS,
		});
	await abortWith(turn, `stall_abort silent=${minutes(info.totalSilentMs)}`, true, "stall_abort_failed");
}

/** Evaluates accumulated silence against notify/abort thresholds; aborts probe the session JSONL first. */
export async function judgeStallTurn(input: {
	host: MailboxHost;
	turn: ActiveTurn;
	stalled: boolean;
	lastEventAt: number;
	sessionFile: string | undefined;
	now: number;
	abortWith: (turn: ActiveTurn, error: string, stopFirst: boolean, warnEvent: string) => Promise<void>;
}): Promise<void> {
	const { host, turn, stalled, lastEventAt, sessionFile, now, abortWith } = input;
	if (turn.stallEscalated || turn.stallCount === 0) return;
	const { originKey, log, onStallEscalate } = host.deps;
	const totalSilentMs = turn.stallSilentMs + (stalled ? now - lastEventAt : 0);
	const kind = originKey.startsWith(MONITOR_ORIGIN_PREFIX) ? "abort" : "notify";
	const over =
		(kind === "abort" && totalSilentMs >= MONITOR_STALL_ABORT_MS) ||
		(kind === "notify" && (turn.stallCount >= STALL_NOTIFY_COUNT || totalSilentMs >= STALL_NOTIFY_MS));
	if (!over) return;
	const info: StallEscalation = {
		originKey,
		threadRef: turn.threadRef,
		opRef: turn.opRef,
		kind,
		count: turn.stallCount,
		totalSilentMs,
	};
	if (kind === "abort") {
		turn.stallEscalated = true;
		host.background("stall_abort_settle_failed", () => abortStalledTurn(host, turn, info, sessionFile, abortWith));
		return;
	}
	log.warn("stall_escalated", { origin: originKey, opRef: turn.opRef, kind, count: info.count, totalSilentMs });
	const outcome = onStallEscalate?.(info);
	turn.stallEscalated = true;
	if ((await outcome) === false) turn.stallEscalated = false;
}

/**
 * Correlation of a driver event with the active turn:
 * - `"foreign"`: belongs to a different `opRef` (or `tail_wait_*` missing/mismatched `opRef`) and must be dropped.
 * - `"hint"`: uncorrelated lifecycle/idle broadcast or post-final event; may feed status/interim without extending stall or lease clocks.
 * - `"activity"`: correlated active-turn work/output that advances `#lastEventAt`, `touchDispatched`, and stall recovery.
 */
export type DriverEventCorrelation = "foreign" | "hint" | "activity";

const UNCORRELATED_HINT_TYPES: ReadonlySet<string> = new Set([
	"agent_end",
	"agent_failed",
	"session_settled",
	"queue_update",
	"notice",
	"thinking_level_changed",
	"model_changed",
	"goal_updated",
]);

function isIdleActivityEvent(event: OmpEvent): boolean {
	return event.type === "activity" && (event.idle === true || event.state === "idle");
}

/** Classifies a driver event against the active turn so uncorrelated or foreign frames never extend stall clocks. */
export function classifyDriverEvent(event: OmpEvent, turn: ActiveTurn | undefined): DriverEventCorrelation {
	const eventOpRef = typeof event.opRef === "string" && event.opRef.trim() !== "" ? event.opRef : undefined;
	if (event.type === TAIL_WAIT_START_EVENT || event.type === TAIL_WAIT_END_EVENT) {
		return turn !== undefined && !turn.finalArrived && eventOpRef === turn.opRef ? "activity" : "foreign";
	}
	if (eventOpRef !== undefined) {
		if (turn === undefined || eventOpRef !== turn.opRef) return "foreign";
		return turn.finalArrived || isIdleActivityEvent(event) ? "hint" : "activity";
	}
	if (turn === undefined || turn.finalArrived) return "hint";
	if (UNCORRELATED_HINT_TYPES.has(event.type) || isIdleActivityEvent(event)) return "hint";
	return "activity";
}

/** Whether a correlated active-turn event represents completed tool or model work of the running turn. */
export function isTurnWorkEvent(event: OmpEvent): boolean {
	return (
		event.type === "tool_execution_end" ||
		event.type === "turn_end" ||
		(event.type === "message_end" && isRecord(event.message) && event.message.role === "assistant")
	);
}

/**
 * Conversation turns that sustained completed work through a full `STALL_RELEASE_MS` window reset their stall count
 * and accumulated silence so a single healthy long turn is not escalated as stuck.
 */
export function shouldResetStallOnRelease(originKey: string, turn: ActiveTurn): boolean {
	return (
		!originKey.startsWith(MONITOR_ORIGIN_PREFIX) &&
		!turn.stallEscalated &&
		turn.lastWorkAt !== undefined &&
		turn.lastWorkAt >= turn.stallClearedAt
	);
}
