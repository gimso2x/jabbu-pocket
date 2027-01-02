/*
 * Tool repeat-loop detection, ported to TypeScript from omp-bot (commit 2173ea1, `src/stuck.mjs`, MIT License,
 * Copyright (c) 2026 omp-bot contributors). Messages were rewritten in Korean; exempt tools were added for jabbu.
 * Fingerprint = tool name + args + result (isError): same args with a changed result is progress. Counts span the
 * whole turn, so an A,B,A,B loop is caught too. They restart when the session is compacted (the model lost the earlier
 * results and has to ask again); empty `wait` counts also restart on a result new to the turn.
 * Pure functions: no model, no process.
 */

import { createHash } from "node:crypto";
import type { OmpEvent } from "../omp/driver";
import {
	formatStuckCancelReason,
	formatStuckSteerText,
	hasContent,
	resultText,
	stable,
	stripRepeatNote,
	summarizeStuckArgs,
	summarizeStuckResult,
} from "./stuck-format";
import { createToolReceiptLedger, type ToolReceiptLedger } from "./tool-receipts";

/** Machine prefix of a stuck-loop failure reason; a human sentence follows. */
const STUCK_CODE = "stuck-loop";
export const STUCK_LOOP_PREFIX = `${STUCK_CODE}:`;
/** Same fingerprint this many times in a turn: one steer asking for another approach. */
export const STUCK_STEER_AT = 3;
/** Same fingerprint this many times in a turn: the turn is aborted. */
export const STUCK_CANCEL_AT = 6;
/** Max distinct repeated-loop steers per turn before the next distinct loop aborts the turn. */
export const STUCK_MAX_STEERS = 3;

// Timeouts, rate limits, 5xx, dropped connections: waiting may fix them, so the same error a few more times is not
// necessarily a loop — the thresholds double.
export const TRANSIENT =
	/timed?\s*out|timeout|rate[\s_-]?limit|too many requests|\b429\b|\b50[234]\b|\b(?:http(?:\/\d(?:\.\d)?)?\s+|status(?:\s+code)?[\s:=]+|error\s+)5\d{2}\b|internal server error|gateway timeout|overloaded|bad gateway|service unavailable|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|socket hang up|temporarily unavailable|websocket closed \((?:1001|1006|1012|1013)\)|(?:stream|websocket) closed before response\.completed|tunnel (?:closed before the response ended|response was cut short)|stream disconnected before completion/i;

/** An error result whose text looks like a transient failure (timeout, rate limit, 5xx, connection reset). */
function isTransientError(result: unknown, isError: boolean): boolean {
	return isError && TRANSIENT.test(resultText(result));
}

/**
 * sha256(tool \0 sorted-JSON(args) \0 sorted-JSON(result.content) \0 isError), first 32 hex chars. Only the content
 * the model sees is hashed: `result.details` often carries durations and timestamps that hide a true repeat.
 */
export function toolFingerprint(toolName: string, args: unknown, result: unknown, isError: boolean): string {
	const hash = createHash("sha256");
	hash.update(toolName);
	hash.update("\0");
	hash.update(stable(args));
	hash.update("\0");
	hash.update(stable(hasContent(result) ? stripRepeatNote(result.content) : result));
	hash.update(isError ? "\0E" : "\0");
	return hash.digest("hex").slice(0, 32);
}

/** Paths of `read` calls that poll a background job or agent; the same answer there is normal waiting. */
const POLLING_READ = /^(proc|agent):\/\//;

/** Normalized fingerprint payload for empty `wait` polls so fluctuating relative times (e.g. `5s ago`) still match. */
const EMPTY_WAIT_FINGERPRINT = { content: [{ type: "text", text: "empty-wait-poll" }] };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/**
 * True when a `wait` tool result reports nothing left to wait for: either `noop: true` (oh-my-pi PR #23194+) or
 * omp 19.8.2's idle-empty shape (`useless: true` with `details: { op: "wait", jobs: [] }` and neither `expired` nor
 * `interrupted`). Legitimate blocking waits (`expired: true` while a service runs, non-empty `jobs`, or interrupts)
 * stay exempt.
 */
function isEmptyWaitPoll(toolName: string, result: unknown): boolean {
	if (toolName !== "wait" || !isRecord(result)) return false;
	if (result.noop === true) return true;
	if (result.useless !== true) return false;
	const details = result.details;
	return (
		isRecord(details) &&
		details.op === "wait" &&
		Array.isArray(details.jobs) &&
		details.jobs.length === 0 &&
		details.expired !== true &&
		details.interrupted !== true
	);
}

/**
 * Tools whose identical result is normal (waiting, polling), checked against omp 18.16's built-in tool list
 * (`BUILTIN_TOOL_NAMES`; it has `wait`, no `await`) and jabbu's host tools: `wait` (except empty no-op polls),
 * `jabbu_request_approval`, and `read` of a `proc://` / `agent://` path.
 */
function isStuckExempt(toolName: string, args: unknown, result?: unknown): boolean {
	if (toolName === "jabbu_request_approval") return true;
	if (toolName === "wait") return !isEmptyWaitPoll(toolName, result);
	if (toolName !== "read" || args === null || typeof args !== "object") return false;
	return "path" in args && typeof args.path === "string" && POLLING_READ.test(args.path);
}

export interface StuckHit {
	action: "steer" | "cancel";
	toolName: string;
	count: number;
	/** Present when cancelled because distinct repeated loops exceeded `maxSteers`. */
	steeredCount?: number;
	/** Redacted single-line summary of the repeated call's arguments (present on steer when non-empty). */
	argsSummary?: string;
	/** Redacted single-line summary of the repeated call's text result (present on steer when non-empty). */
	resultSummary?: string;
}

export interface StuckDetector {
	/** Receipts issued for every tool call this detector observed, including exempt tools. */
	readonly receipts: ToolReceiptLedger;
	/**
	 * Feeds one omp event (`tool_execution_start` records the call's args, `tool_execution_end` counts it; other events
	 * are ignored). Returns a steer at most once per fingerprint up to `maxSteers` and a cancel at most once per turn.
	 */
	observe(event: OmpEvent): StuckHit | null;
	/** The session was compacted: what was called and steered before is gone from the model's context, so counting starts over. */
	compacted(): void;
}

export interface StuckDetectorOptions {
	exempt?: (toolName: string, args: unknown, result?: unknown) => boolean;
	/** Max distinct repeated-loop steers in one turn before the next escalates to cancel (default `STUCK_MAX_STEERS`). */
	maxSteers?: number;
}

/** One detector per turn. */
export function createStuckDetector({
	exempt = isStuckExempt,
	maxSteers = STUCK_MAX_STEERS,
}: StuckDetectorOptions = {}): StuckDetector {
	const steerCap = Math.max(1, Math.trunc(Number.isFinite(maxSteers) ? maxSteers : STUCK_MAX_STEERS));
	/** The running calls, each with how many steers had gone out when it started. */
	const running = new Map<string, { args: unknown; steers: number }>();
	const counts = new Map<string, number>();
	const steered = new Set<string>();
	const emptyWaits = new Set<string>();
	const receipts = createToolReceiptLedger();
	let cancelled = false;
	return {
		receipts,
		compacted() {
			counts.clear();
			steered.clear();
			emptyWaits.clear();
		},
		observe(event) {
			if (cancelled) return null;
			receipts.observe(event);
			const callId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
			if (event.type === "tool_execution_start") {
				if (callId !== undefined) running.set(callId, { args: event.args, steers: steered.size });
				return null;
			}
			if (event.type !== "tool_execution_end") return null;
			const started = callId === undefined ? undefined : running.get(callId);
			if (callId !== undefined) running.delete(callId);
			const args = started?.args;
			const toolName = typeof event.toolName === "string" ? event.toolName : "";
			// No result (agy's edit_file reports only its path): a repeat cannot be told from progress, so it is not counted.
			if (event.result === undefined || exempt(toolName, args, event.result)) return null;
			const isError = event.isError === true;
			const emptyWait = isEmptyWaitPoll(toolName, event.result);
			const fingerprintResult = emptyWait ? EMPTY_WAIT_FINGERPRINT : event.result;
			const fingerprint = toolFingerprint(toolName, args, fingerprintResult, isError);
			if (emptyWait) emptyWaits.add(fingerprint);
			// A result new to this turn is progress: the empty waits counted so far were not a loop.
			else if (!counts.has(fingerprint)) for (const key of emptyWaits) counts.delete(key);
			const count = (counts.get(fingerprint) ?? 0) + 1;
			counts.set(fingerprint, count);
			const margin = isTransientError(event.result, isError) ? 2 : 1;
			if (count >= STUCK_CANCEL_AT * margin) {
				cancelled = true;
				return { action: "cancel", toolName, count };
			}
			if (count >= STUCK_STEER_AT * margin && !steered.has(fingerprint)) {
				if (steered.size >= steerCap) {
					// Started beside the calls those steers were about: the model has not read them yet.
					if (started !== undefined && started.steers < steerCap) return null;
					cancelled = true;
					return { action: "cancel", toolName, count, steeredCount: steered.size };
				}
				steered.add(fingerprint);
				const argsSummary = summarizeStuckArgs(args);
				const resultSummary = summarizeStuckResult(event.result);
				return {
					action: "steer",
					toolName,
					count,
					...(argsSummary === undefined ? {} : { argsSummary }),
					...(resultSummary === undefined ? {} : { resultSummary }),
				};
			}
			return null;
		},
	};
}

/** Steer sent to the child at the steer threshold. */
export function stuckSteerText(
	toolName: string,
	count: number,
	summary?: Pick<StuckHit, "argsSummary" | "resultSummary">,
): string {
	return formatStuckSteerText(toolName, count, summary);
}

/** Failure reason of a turn stopped for a loop: `stuck-loop: <sentence>`. */
export function stuckCancelReason(toolName: string, count: number, steeredCount?: number): string {
	return formatStuckCancelReason(STUCK_CODE, toolName, count, steeredCount);
}
