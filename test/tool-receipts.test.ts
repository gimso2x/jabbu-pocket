import { describe, expect, test } from "bun:test";
import { createStuckDetector } from "../src/core/stuck";
import {
	createToolReceiptLedger,
	MAX_PENDING_CALLS,
	MAX_RECEIPT_ENTRIES,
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
		expect(ledger.verify(token)).toEqual({
			valid: true,
			toolName: "bash",
			ts: 1700000000123,
			isError: false,
		});

		const errorLedger = createToolReceiptLedger({ now: () => 42 });
		const errorToken = issueCall(errorLedger, "c2", { command: "false" }, { isError: true });
		expect(errorLedger.verify(errorToken)).toEqual({
			valid: true,
			toolName: "bash",
			ts: 42,
			isError: true,
		});
	});

	test("issues a receipt for an end event whose result is missing", () => {
		const ledger = createToolReceiptLedger({ now: () => 10 });
		const token = issue(ledger, { type: "tool_execution_end", toolCallId: "c1", toolName: "edit_file" });
		expect(ledger.verify(token)).toEqual({ valid: true, toolName: "edit_file", ts: 10, isError: false });
	});

	test("rejects a token with one altered hmac character", () => {
		const ledger = createToolReceiptLedger({ now: () => 100 });
		const token = issueCall(ledger, "c1", { a: 1 });
		const prefix = token.slice(0, -1);
		const last = token.slice(-1);
		const replacement = last === "A" ? "B" : "A";
		expect(ledger.verify(`${prefix}${replacement}`)).toEqual({ valid: false });
	});

	test("rejects a 42- or 44-character hmac part without throwing", () => {
		const ledger = createToolReceiptLedger({ now: () => 100 });
		const token = issueCall(ledger, "c1", { a: 1 });
		const hmac = token.slice(-43);
		const short = `${token.slice(0, -43)}${hmac.slice(0, 42)}`;
		const long = `${token}A`;
		expect(() => ledger.verify(short)).not.toThrow();
		expect(ledger.verify(short)).toEqual({ valid: false });
		expect(() => ledger.verify(long)).not.toThrow();
		expect(ledger.verify(long)).toEqual({ valid: false });
	});

	test("rejects an unissued token of valid shape", () => {
		const ledger = createToolReceiptLedger({ now: () => 100 });
		expect(ledger.verify(`jr-100-${"A".repeat(43)}`)).toEqual({ valid: false });
	});

	test("rejects a token issued by another ledger", () => {
		const first = createToolReceiptLedger({ now: () => 100 });
		const second = createToolReceiptLedger({ now: () => 100 });
		first.observe(startEvent("c1", "bash", { a: 1 }));
		const token = issue(second, endEvent("c1", "bash", "ok"));
		expect(second.verify(token).valid).toBe(true);
		expect(first.verify(token)).toEqual({ valid: false });
	});
});

describe("tool receipts: caps and eviction", () => {
	test("evicts issued records FIFO above maxEntries and exposes 500-entry defaults", () => {
		expect(MAX_RECEIPT_ENTRIES).toBe(500);
		expect(MAX_PENDING_CALLS).toBe(500);
		const ledger = createToolReceiptLedger({ maxEntries: 2, now: () => 1000 });
		const first = issueCall(ledger, "c1", { n: 1 });
		const second = issueCall(ledger, "c2", { n: 2 });
		const third = issueCall(ledger, "c3", { n: 3 });
		expect(ledger.verify(first)).toEqual({ valid: false });
		expect(ledger.verify(second)).toEqual({ valid: true, toolName: "bash", ts: 1000, isError: false });
		expect(ledger.verify(third)).toEqual({ valid: true, toolName: "bash", ts: 1000, isError: false });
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
	test("extracts markers, verifies tokens, dedupes, and keeps first-seen order", () => {
		const ledger = createToolReceiptLedger({ now: () => 1000 });
		const real = issueCall(ledger, "c1", { a: 1 });
		const forged = `jr-1000-${"B".repeat(43)}`;
		const text = [
			`first [receipt: ${real}]`,
			`bad [receipt:${forged}]`,
			`again [receipt: ${real}]`,
			"broken [receipt: jr-broken]",
			`bad-again [receipt: ${forged}]`,
		].join(" ");
		expect(ledger.verifyText(text)).toEqual({
			verified: [real],
			forged: [forged, "jr-broken"],
		});
	});

	test("returns empty lists when no marker is present", () => {
		const ledger = createToolReceiptLedger();
		expect(ledger.verifyText("no receipts here")).toEqual({ verified: [], forged: [] });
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
