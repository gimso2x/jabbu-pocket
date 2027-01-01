import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { OmpEvent } from "../omp/driver";
import { stable } from "./stuck-format";

/** Default cap of issued receipt records kept in one ledger; the oldest is evicted FIFO above it. */
export const MAX_RECEIPT_ENTRIES = 500;
/** Default cap of evicted issued tokens kept to tell expired receipts from forgeries; oldest dropped FIFO above it. */
export const MAX_EVICTED_ENTRIES = 5000;
/** Cap of unfinished tool calls whose args wait for the matching end event; oldest evicted FIFO above it. */
export const MAX_PENDING_CALLS = 500;

/** Retention state of the receipt ledger: active-only (`complete`), evicted-index intact (`partial`), or overflowed (`incomplete`). */
export type ReceiptLedgerCompleteness = "complete" | "partial" | "incomplete";

export type ReceiptVerification =
	| { valid: true; status: "verified"; toolName: string; ts: number; isError: boolean }
	| { valid: false; status: "expired" }
	| { valid: false; status: "forged" };

export interface ReceiptTextVerification {
	verified: string[];
	expired: string[];
	forged: string[];
	completeness: ReceiptLedgerCompleteness;
}

/** One issued receipt record kept in memory; the raw token is the map key. */
interface ReceiptRecord {
	hmac: string;
	toolName: string;
	ts: number;
	isError: boolean;
}

export interface ToolReceiptLedger {
	/** Whether the ledger still accounts for every receipt it issued (`complete`, `partial`, or `incomplete`). */
	readonly completeness: ReceiptLedgerCompleteness;
	/** Records one omp event: start stores args by toolCallId, end issues and returns a receipt token. */
	observe(event: OmpEvent): string | undefined;
	/** Classifies a token as `verified`, `expired` (evicted but still tracked), or `forged`; never throws. */
	verify(token: string): ReceiptVerification;
	/** Extracts every `[receipt: jr-…]` marker, classifies each token, dedupes, keeps first-seen order. */
	verifyText(text: string): ReceiptTextVerification;
}

export interface ToolReceiptLedgerOptions {
	/** Issued-record cap (default `MAX_RECEIPT_ENTRIES`, minimum 1). */
	maxEntries?: number;
	/** Evicted-token retention cap (default `MAX_EVICTED_ENTRIES`, minimum 0). */
	maxEvictedEntries?: number;
	/** Clock for the receipt timestamp (default `Date.now`); tests pass a fixed clock. */
	now?: () => number;
}

const TOKEN_PATTERN = /^jr-(\d+)-([A-Za-z0-9_-]{43})$/;
const MARKER_PATTERN = /\[receipt:\s*(jr-[^\s\]]+)\]/g;

export function createToolReceiptLedger(options: ToolReceiptLedgerOptions = {}): ToolReceiptLedger {
	const key = randomBytes(32);
	const now = options.now ?? Date.now;
	const configuredMax = options.maxEntries;
	const defaultMax =
		typeof configuredMax === "number" && Number.isFinite(configuredMax) ? configuredMax : MAX_RECEIPT_ENTRIES;
	const maxEntries = Math.max(1, Math.trunc(defaultMax));
	const configuredMaxEvicted = options.maxEvictedEntries;
	const defaultMaxEvicted =
		typeof configuredMaxEvicted === "number" && Number.isFinite(configuredMaxEvicted)
			? configuredMaxEvicted
			: MAX_EVICTED_ENTRIES;
	const maxEvictedEntries = Math.max(0, Math.trunc(defaultMaxEvicted));
	const argsByCall = new Map<string, unknown>();
	const entries = new Map<string, ReceiptRecord>();
	const evicted = new Map<string, string>();
	let evictionOverflow = false;

	function getCompleteness(): ReceiptLedgerCompleteness {
		if (evictionOverflow) return "incomplete";
		return evicted.size > 0 ? "partial" : "complete";
	}

	function hmacMatches(stored: string, supplied: string): boolean {
		const storedBytes = Buffer.from(stored, "base64url");
		const suppliedBytes = Buffer.from(supplied, "base64url");
		return storedBytes.byteLength === suppliedBytes.byteLength && timingSafeEqual(storedBytes, suppliedBytes);
	}

	function verify(token: string): ReceiptVerification {
		const match = TOKEN_PATTERN.exec(token);
		if (match === null) return { valid: false, status: "forged" };
		const supplied = match[2];
		if (supplied === undefined) return { valid: false, status: "forged" };
		const record = entries.get(token);
		if (record !== undefined) {
			if (!hmacMatches(record.hmac, supplied)) return { valid: false, status: "forged" };
			return { valid: true, status: "verified", toolName: record.toolName, ts: record.ts, isError: record.isError };
		}
		const evictedHmac = evicted.get(token);
		if (evictedHmac !== undefined && hmacMatches(evictedHmac, supplied)) {
			return { valid: false, status: "expired" };
		}
		return { valid: false, status: "forged" };
	}

	return {
		get completeness(): ReceiptLedgerCompleteness {
			return getCompleteness();
		},
		observe(event): string | undefined {
			if (event.type === "tool_execution_start") {
				if (typeof event.toolCallId === "string") {
					argsByCall.delete(event.toolCallId);
					argsByCall.set(event.toolCallId, event.args);
					while (argsByCall.size > MAX_PENDING_CALLS) {
						const oldest = argsByCall.keys().next().value;
						if (oldest === undefined) break;
						argsByCall.delete(oldest);
					}
				}
				return undefined;
			}
			if (event.type !== "tool_execution_end") return undefined;
			const callId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
			const args = callId === undefined ? undefined : argsByCall.get(callId);
			if (callId !== undefined) argsByCall.delete(callId);
			const toolName = typeof event.toolName === "string" ? event.toolName : "";
			const isError = event.isError === true;
			const ts = now();
			const normalized = [toolName, stable(args), stable(event.result), isError ? "E" : "", String(ts)].join("\0");
			const hmac = createHmac("sha256", key).update(normalized).digest("base64url");
			const token = `jr-${ts}-${hmac}`;
			evicted.delete(token);
			entries.delete(token);
			entries.set(token, { hmac, toolName, ts, isError });
			while (entries.size > maxEntries) {
				const oldest = entries.entries().next().value;
				if (oldest === undefined) break;
				const [oldestToken, oldestRecord] = oldest;
				entries.delete(oldestToken);
				if (maxEvictedEntries === 0) {
					evictionOverflow = true;
				} else {
					evicted.delete(oldestToken);
					evicted.set(oldestToken, oldestRecord.hmac);
					while (evicted.size > maxEvictedEntries) {
						const oldestEvicted = evicted.keys().next().value;
						if (oldestEvicted === undefined) break;
						evicted.delete(oldestEvicted);
						evictionOverflow = true;
					}
				}
			}
			return token;
		},
		verify,
		verifyText(text): ReceiptTextVerification {
			const verified: string[] = [];
			const expired: string[] = [];
			const forged: string[] = [];
			const seen = new Set<string>();
			for (const match of text.matchAll(MARKER_PATTERN)) {
				const token = match[1];
				if (token === undefined || seen.has(token)) continue;
				seen.add(token);
				const result = verify(token);
				if (result.status === "verified") verified.push(token);
				else if (result.status === "expired") expired.push(token);
				else forged.push(token);
			}
			return { verified, expired, forged, completeness: getCompleteness() };
		},
	};
}
