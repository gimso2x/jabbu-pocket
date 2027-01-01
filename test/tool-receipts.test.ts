import { describe, expect, test } from "bun:test";
import { createStuckDetector } from "../src/core/stuck";
import {
	createToolReceiptLedger,
	MAX_EVICTED_ENTRIES,
	MAX_PENDING_CALLS,
	MAX_RECEIPT_ENTRIES,
	type ReceiptLedgerCompleteness,
	type ReceiptTextVerification,
	type ReceiptVerification,
	type ToolReceiptLedger,
} from "../src/core/tool-receipts";
import type { OmpEvent } from "../src/omp/driver";

function startEvent(callId: string, toolName: string, args: unknown): OmpEvent {
	return { type: "tool_execution_start", toolCallId: callId, toolName, args };
}

function endEvent(callId: string, toolName: string, result: unknown, isError = false): OmpEvent {
	return { type: "tool_execution_end", toolCallId: callId, toolName, result, isError };
}

function issue(ledger: ToolReceiptLedger, event: OmpEvent): string {
	const token = ledger.observe(event);
	if (token === undefined) throw new Error("expected a receipt token");
	return token;
}

function issueCall(
	ledger: ToolReceiptLedger,
	callId: string,
	args: unknown,
	options: { toolName?: string; result?: unknown; isError?: boolean } = {},
): string {
	const { toolName = "bash", result = { content: [{ type: "text", text: "ok" }] }, isError = false } = options;
	ledger.observe(startEvent(callId, toolName, args));
	return issue(ledger, endEvent(callId, toolName, result, isError));
}

describe("tool receipts: issue and verify", () => {
	test("issues a jr-<ts>-<hmac> receipt and verifies its stored record", () => {
		const ledger = createToolReceiptLedger({ now: () => 1700000000123 });
		const token = issueCall(ledger, "c1", { command: "ls" }, { toolName: "bash" });
		expect(token).toMatch(/^jr-\d+-[A-Za-z0-9_-]{43}$/);
		expect(token.startsWith("jr-1700000000123-")).toBe(true);
		const verified: ReceiptVerification = ledger.verify(token);
		expect(verified).toEqual({
			valid: true,
			status: "verified",
			toolName: "bash",
			ts: 1700000000123,
			isError: false,
		});
		const completeness: ReceiptLedgerCompleteness = ledger.completeness;
		expect(completeness).toBe("complete");

		const errorLedger = createToolReceiptLedger({ now: () => 42 });
		const errorToken = issueCall(errorLedger, "c2", { command: "false" }, { isError: true });
		expect(errorLedger.verify(errorToken)).toEqual({
			valid: true,
			status: "verified",
			toolName: "bash",
			ts: 42,
			isError: true,
		});
	});

	test("issues a receipt for an end event whose result is missing", () => {
		const ledger = createToolReceiptLedger({ now: () => 10 });
		const token = issue(ledger, { type: "tool_execution_end", toolCallId: "c1", toolName: "edit_file" });
		expect(ledger.verify(token)).toEqual({
			valid: true,
			status: "verified",
			toolName: "edit_file",
			ts: 10,
			isError: false,
		});
	});

	test("rejects a token with one altered hmac character", () => {
		const ledger = createToolReceiptLedger({ now: () => 100 });
		const token = issueCall(ledger, "c1", { a: 1 });
		const prefix = token.slice(0, -1);
		const last = token.slice(-1);
		const replacement = last === "A" ? "B" : "A";
		expect(ledger.verify(`${prefix}${replacement}`)).toEqual({ valid: false, status: "forged" });
	});

	test("rejects a 42- or 44-character hmac part without throwing", () => {
		const ledger = createToolReceiptLedger({ now: () => 100 });
		const token = issueCall(ledger, "c1", { a: 1 });
		const hmac = token.slice(-43);
		const short = `${token.slice(0, -43)}${hmac.slice(0, 42)}`;
		const long = `${token}A`;
		expect(() => ledger.verify(short)).not.toThrow();
		expect(ledger.verify(short)).toEqual({ valid: false, status: "forged" });
		expect(() => ledger.verify(long)).not.toThrow();
		expect(ledger.verify(long)).toEqual({ valid: false, status: "forged" });
	});

	test("rejects an unissued token of valid shape", () => {
		const ledger = createToolReceiptLedger({ now: () => 100 });
		expect(ledger.verify(`jr-100-${"A".repeat(43)}`)).toEqual({ valid: false, status: "forged" });
	});

	test("rejects a token issued by another ledger", () => {
		const first = createToolReceiptLedger({ now: () => 100 });
		const second = createToolReceiptLedger({ now: () => 100 });
		first.observe(startEvent("c1", "bash", { a: 1 }));
		const token = issue(second, endEvent("c1", "bash", "ok"));
		expect(second.verify(token).valid).toBe(true);
		expect(first.verify(token)).toEqual({ valid: false, status: "forged" });
	});
});

describe("tool receipts: caps and eviction", () => {
	test("evicts issued records FIFO above maxEntries, marks them expired, and exposes defaults", () => {
		expect(MAX_RECEIPT_ENTRIES).toBe(500);
		expect(MAX_EVICTED_ENTRIES).toBe(5000);
		expect(MAX_PENDING_CALLS).toBe(500);
		const ledger = createToolReceiptLedger({ maxEntries: 2, now: () => 1000 });
		const first = issueCall(ledger, "c1", { n: 1 });
		const second = issueCall(ledger, "c2", { n: 2 });
		expect(ledger.completeness).toBe("complete");
		const third = issueCall(ledger, "c3", { n: 3 });
		expect(ledger.completeness).toBe("partial");
		expect(ledger.verify(first)).toEqual({ valid: false, status: "expired" });
		expect(ledger.verify(second)).toEqual({
			valid: true,
			status: "verified",
			toolName: "bash",
			ts: 1000,
			isError: false,
		});
		expect(ledger.verify(third)).toEqual({
			valid: true,
			status: "verified",
			toolName: "bash",
			ts: 1000,
			isError: false,
		});
	});

	test("keeps forged tokens sharing an evicted timestamp and malformed tokens classified as forged", () => {
		const ledger = createToolReceiptLedger({ maxEntries: 1, now: () => 1000 });
		const first = issueCall(ledger, "c1", { n: 1 });
		issueCall(ledger, "c2", { n: 2 });
		expect(ledger.verify(first)).toEqual({ valid: false, status: "expired" });
		const alteredLast = first.slice(-1) === "A" ? "B" : "A";
		expect(ledger.verify(`${first.slice(0, -1)}${alteredLast}`)).toEqual({ valid: false, status: "forged" });
		expect(ledger.verify(`jr-1000-${"B".repeat(43)}`)).toEqual({ valid: false, status: "forged" });
		expect(ledger.verify("jr-broken")).toEqual({ valid: false, status: "forged" });
	});

	test("promotes a re-issued identical evicted token back to verified", () => {
		const ledger = createToolReceiptLedger({ maxEntries: 2, now: () => 1000 });
		const first = issueCall(ledger, "c1", { n: 1 });
		const second = issueCall(ledger, "c2", { n: 2 });
		const third = issueCall(ledger, "c3", { n: 3 });
		expect(ledger.verify(first)).toEqual({ valid: false, status: "expired" });
		expect(ledger.completeness).toBe("partial");

		const reissued = issueCall(ledger, "c1-again", { n: 1 });
		expect(reissued).toBe(first);
		expect(ledger.verify(first)).toEqual({
			valid: true,
			status: "verified",
			toolName: "bash",
			ts: 1000,
			isError: false,
		});
		expect(ledger.verify(second)).toEqual({ valid: false, status: "expired" });
		expect(ledger.verify(third)).toEqual({
			valid: true,
			status: "verified",
			toolName: "bash",
			ts: 1000,
			isError: false,
		});
		expect(ledger.completeness).toBe("partial");
	});

	test("transitions completeness to incomplete when evicted index overflows and fails closed", () => {
		const ledger = createToolReceiptLedger({ maxEntries: 2, maxEvictedEntries: 2, now: () => 1000 });
		const t1 = issueCall(ledger, "c1", { n: 1 });
		const t2 = issueCall(ledger, "c2", { n: 2 });
		expect(ledger.completeness).toBe("complete");

		const t3 = issueCall(ledger, "c3", { n: 3 });
		expect(ledger.completeness).toBe("partial");
		const t4 = issueCall(ledger, "c4", { n: 4 });
		expect(ledger.completeness).toBe("partial");
		const t5 = issueCall(ledger, "c5", { n: 5 });
		expect(ledger.completeness).toBe("incomplete");

		expect(ledger.verify(t1)).toEqual({ valid: false, status: "forged" });
		expect(ledger.verify(t2)).toEqual({ valid: false, status: "expired" });
		expect(ledger.verify(t3)).toEqual({ valid: false, status: "expired" });
		expect(ledger.verify(t4).status).toBe("verified");
		expect(ledger.verify(t5).status).toBe("verified");

		const summary = ledger.verifyText(`[receipt: ${t1}] [receipt: ${t2}] [receipt: ${t5}]`);
		expect(summary).toEqual({
			verified: [t5],
			expired: [t2],
			forged: [t1],
			completeness: "incomplete",
		});
	});

	test("clamps maxEvictedEntries for zero, negative, and non-finite inputs", () => {
		for (const badMax of [0, -5]) {
			const ledger = createToolReceiptLedger({ maxEntries: 1, maxEvictedEntries: badMax, now: () => 1000 });
			const first = issueCall(ledger, "c1", { n: 1 });
			expect(ledger.completeness).toBe("complete");
			issueCall(ledger, "c2", { n: 2 });
			expect(ledger.completeness).toBe("incomplete");
			expect(ledger.verify(first)).toEqual({ valid: false, status: "forged" });
		}
		for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			const ledger = createToolReceiptLedger({ maxEntries: 1, maxEvictedEntries: nonFinite, now: () => 1000 });
			const first = issueCall(ledger, "c1", { n: 1 });
			issueCall(ledger, "c2", { n: 2 });
			expect(ledger.completeness).toBe("partial");
			expect(ledger.verify(first)).toEqual({ valid: false, status: "expired" });
		}
	});

	test("keeps evicted tokens isolated across ledgers", () => {
		const ledgerA = createToolReceiptLedger({ maxEntries: 1, now: () => 1000 });
		const ledgerB = createToolReceiptLedger({ maxEntries: 1, now: () => 1000 });
		const evictedFromA = issueCall(ledgerA, "a1", { n: 1 });
		issueCall(ledgerA, "a2", { n: 2 });
		issueCall(ledgerB, "b1", { n: 1 });
		issueCall(ledgerB, "b2", { n: 2 });
		expect(ledgerA.verify(evictedFromA)).toEqual({ valid: false, status: "expired" });
		expect(ledgerB.verify(evictedFromA)).toEqual({ valid: false, status: "forged" });
	});

	test("evicts pending call args FIFO above MAX_PENDING_CALLS", () => {
		const ledger = createToolReceiptLedger({ now: () => 1000 });
		ledger.observe(startEvent("c0", "bash", { a: 1 }));
		for (let i = 1; i <= MAX_PENDING_CALLS; i++) {
			ledger.observe(startEvent(`c${i}`, "bash", { a: i + 1 }));
		}
		const evictedToken = issue(ledger, endEvent("c0", "bash", "ok"));
		const unknownToken = issue(ledger, endEvent("unknown", "bash", "ok"));
		expect(evictedToken).toBe(unknownToken);

		const control = createToolReceiptLedger({ now: () => 1000 });
		control.observe(startEvent("kept", "bash", { a: 1 }));
		const keptToken = issue(control, endEvent("kept", "bash", "ok"));
		const controlUnknownToken = issue(control, endEvent("unknown", "bash", "ok"));
		expect(keptToken).not.toBe(controlUnknownToken);
	});
});

describe("tool receipts: verifyText", () => {
	test("extracts markers, classifies verified/expired/forged, dedupes, and keeps first-seen order", () => {
		const ledger = createToolReceiptLedger({ maxEntries: 1, now: () => 1000 });
		const expired = issueCall(ledger, "c0", { a: 0 });
		const real = issueCall(ledger, "c1", { a: 1 });
		const forged = `jr-1000-${"B".repeat(43)}`;
		const altered = `${expired.slice(0, -1)}${expired.slice(-1) === "A" ? "B" : "A"}`;
		const text = [
			`old [receipt: ${expired}]`,
			`first [receipt: ${real}]`,
			`bad [receipt:${forged}]`,
			`old-again [receipt: ${expired}]`,
			`again [receipt: ${real}]`,
			`tampered [receipt: ${altered}]`,
			"broken [receipt: jr-broken]",
			`bad-again [receipt: ${forged}]`,
		].join(" ");
		const result: ReceiptTextVerification = ledger.verifyText(text);
		expect(result).toEqual({
			verified: [real],
			expired: [expired],
			forged: [forged, altered, "jr-broken"],
			completeness: "partial",
		});
	});

	test("returns empty lists and complete status when no marker is present", () => {
		const ledger = createToolReceiptLedger();
		expect(ledger.verifyText("no receipts here")).toEqual({
			verified: [],
			expired: [],
			forged: [],
			completeness: "complete",
		});
	});
});

describe("tool receipts: stuck detector integration", () => {
	test("exposes receipts, accepts an issued token, and keeps loop detection behavior", () => {
		const detector = createStuckDetector();
		const ledger = detector.receipts;
		const tokens: string[] = [];
		const inner = ledger.observe.bind(ledger);
		ledger.observe = (event) => {
			const token = inner(event);
			if (token !== undefined) tokens.push(token);
			return token;
		};

		const args = { command: "bun test" };
		const result = { content: [{ type: "text", text: "1 fail" }] };
		detector.observe(startEvent("loop-1", "bash", args));
		detector.observe(endEvent("loop-1", "bash", result));

		expect(tokens).toHaveLength(1);
		const token = tokens[0];
		expect(token).toBeDefined();
		if (token === undefined) return;
		expect(token).toMatch(/^jr-\d+-[A-Za-z0-9_-]{43}$/);
		const verification = detector.receipts.verify(token);
		expect(verification.valid).toBe(true);
		if (verification.valid) {
			expect(verification.toolName).toBe("bash");
			expect(verification.isError).toBe(false);
		}

		const hits: Array<{ i: number; action: string }> = [];
		for (let i = 2; i <= 6; i++) {
			detector.observe(startEvent(`loop-${i}`, "bash", args));
			const hit = detector.observe(endEvent(`loop-${i}`, "bash", result));
			if (hit !== null) hits.push({ i, action: hit.action });
		}
		expect(hits).toEqual([
			{ i: 3, action: "steer" },
			{ i: 6, action: "cancel" },
		]);
		expect(tokens).toHaveLength(6);
	});
});
