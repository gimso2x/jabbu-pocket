import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { OmpEvent } from "../omp/driver";
import { stable } from "./stuck-format";

/** Default cap of issued receipt records kept in one ledger; the oldest is evicted FIFO above it. */
export const MAX_RECEIPT_ENTRIES = 500;
/** Cap of unfinished tool calls whose args wait for the matching end event; oldest evicted FIFO above it. */
export const MAX_PENDING_CALLS = 500;

/** One issued receipt record kept in memory; the raw token is the map key. */
interface ReceiptRecord {
	hmac: string;
	toolName: string;
	ts: number;
	isError: boolean;
}

export interface ToolReceiptLedger {
	/** Records one omp event: start stores args by toolCallId, end issues and returns a receipt token. */
	observe(event: OmpEvent): string | undefined;
	/** Returns the record only for a receipt this ledger issued and still keeps; never throws. */
	verify(token: string): { valid: true; toolName: string; ts: number; isError: boolean } | { valid: false };
	/** Extracts every `[receipt: jr-…]` marker, classifies each token, dedupes, keeps first-seen order. */
	verifyText(text: string): { verified: string[]; forged: string[] };
}

export interface ToolReceiptLedgerOptions {
	/** Issued-record cap (default `MAX_RECEIPT_ENTRIES`, minimum 1). */
	maxEntries?: number;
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
	const argsByCall = new Map<string, unknown>();
	const entries = new Map<string, ReceiptRecord>();

	function verify(token: string): { valid: true; toolName: string; ts: number; isError: boolean } | { valid: false } {
		const match = TOKEN_PATTERN.exec(token);
		if (match === null) return { valid: false };
		const supplied = match[2];
		if (supplied === undefined) return { valid: false };
		const record = entries.get(token);
		if (record === undefined) return { valid: false };
		const storedBytes = Buffer.from(record.hmac, "base64url");
		const suppliedBytes = Buffer.from(supplied, "base64url");
		if (storedBytes.byteLength !== suppliedBytes.byteLength) return { valid: false };
		if (!timingSafeEqual(storedBytes, suppliedBytes)) return { valid: false };
		return { valid: true, toolName: record.toolName, ts: record.ts, isError: record.isError };
	}

	return {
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
			entries.delete(token);
			entries.set(token, { hmac, toolName, ts, isError });
			while (entries.size > maxEntries) {
				const oldest = entries.keys().next().value;
				if (oldest === undefined) break;
				entries.delete(oldest);
			}
			return token;
		},
		verify,
		verifyText(text) {
			const verified: string[] = [];
			const forged: string[] = [];
			const seen = new Set<string>();
			for (const match of text.matchAll(MARKER_PATTERN)) {
				const token = match[1];
				if (token === undefined || seen.has(token)) continue;
				seen.add(token);
				if (verify(token).valid) verified.push(token);
				else forged.push(token);
			}
			return { verified, forged };
		},
	};
}
