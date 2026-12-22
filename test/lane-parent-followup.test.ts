import { describe, expect, test } from "bun:test";
import { formatParentReceipts, tellParent } from "../src/lanes/parent-followup";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { LaneMeta } from "../src/store/lane-meta";
import type { LaneRow } from "../src/store/lane-rows";

const SHA = "abcdef1234567890abcdef1234567890abcdef12";
const OTHER_SHA = "1111111111111111111111111111111111111111";
const SECRET = "ghp_0123456789abcdefghij0123456789abcdef";

function baseMeta(patch: Partial<LaneMeta> = {}): LaneMeta {
	return {
		startedAt: 1,
		lastProgressAt: 1,
		steerSeq: 0,
		sha: SHA,
		...patch,
	};
}

function makeLane(meta: LaneMeta): LaneRow {
	return {
		name: "receipt-lane",
		title: "영수증 테스트",
		threadRef: "100:200",
		originKey: "jabbu/work/receipt-lane",
		status: "closed",
		cwd: "/tmp/repo",
		sessionDir: "/tmp/session",
		createdAt: 1,
		updatedAt: 2,
		history: [],
		meta: {
			parentOrigin: "discord/ch/100/t/300",
			land: { state: "landed", attempts: 1 },
			...meta,
		},
	};
}

describe("formatParentReceipts", () => {
	test("returns undefined when sha is missing/empty or no receipt matches sha", () => {
		expect(formatParentReceipts(baseMeta({ sha: undefined }))).toBeUndefined();
		expect(formatParentReceipts(baseMeta({ sha: "" }))).toBeUndefined();
		expect(formatParentReceipts(baseMeta())).toBeUndefined();
		expect(
			formatParentReceipts(
				baseMeta({
					checks: { head: OTHER_SHA, results: [{ id: "AC-1", signal: "test", ok: true, detail: "exit 0" }] },
					review: { sha: OTHER_SHA, verdict: "CLEAR", model: "m", at: 1, notes: "" },
					qa: { sha: OTHER_SHA, verdict: "PASS", findings: [], model: "m", at: 1 },
				}),
			),
		).toBeUndefined();
	});

	test("ignores empty checks.results", () => {
		expect(formatParentReceipts(baseMeta({ checks: { head: SHA, results: [] } }))).toBeUndefined();
	});

	test("summarizes checks (capped at 4 items), review, and qa for the same commit", () => {
		const line = formatParentReceipts(
			baseMeta({
				checks: {
					head: SHA,
					results: [
						{ id: "AC-1", signal: "cmd", ok: true, detail: "exit 0" },
						{ id: "AC-2", signal: "cmd", ok: false, inconclusive: true, detail: "timeout" },
						{ id: "AC-3", signal: "cmd", ok: false, detail: "exit 1" },
						{ id: "AC-4", signal: "cmd", ok: true, detail: "" },
						{ id: "AC-5", signal: "cmd", ok: true, detail: "ignored overflow" },
					],
				},
				review: { sha: SHA, verdict: "CLEAR", confidence: 0.92, model: "m", at: 1, notes: "" },
				qa: { sha: SHA, verdict: "PASS", findings: [], model: "m", at: 1 },
			}),
		);
		expect(line).toBe(
			`검증 영수증(${SHA.slice(0, 12)}): 검사 3/5 통과 · 확인불가 1 · 실패 1(AC-1 ✓ exit 0, AC-2 ? timeout, AC-3 ✗ exit 1, AC-4 ✓ 외 1건) · 리뷰 CLEAR(0.92) · QA PASS`,
		);
	});

	test("handles review and qa variants independently and drops stale receipts", () => {
		expect(
			formatParentReceipts(
				baseMeta({
					checks: { head: OTHER_SHA, results: [{ id: "AC-1", signal: "cmd", ok: true, detail: "exit 0" }] },
					review: { sha: SHA, verdict: "CLEAR", model: "m", at: 1, notes: "" },
					qa: { sha: OTHER_SHA, verdict: "PASS", findings: [], model: "m", at: 1 },
				}),
			),
		).toBe(`검증 영수증(${SHA.slice(0, 12)}): 리뷰 CLEAR`);

		expect(
			formatParentReceipts(
				baseMeta({
					review: { sha: SHA, verdict: "BLOCK", model: "m", at: 1, notes: "bad" },
					qa: { sha: SHA, verdict: "FAIL", findings: ["boom"], model: "m", at: 1 },
				}),
			),
		).toBe(`검증 영수증(${SHA.slice(0, 12)}): 리뷰 BLOCK · QA FAIL`);

		expect(
			formatParentReceipts(
				baseMeta({
					review: { sha: SHA, verdict: "inconclusive", reason: "VERDICT 없음", model: "m", at: 1, notes: "" },
					qa: { sha: SHA, verdict: "inconclusive", reason: "", model: "m", at: 1, findings: [] },
				}),
			),
		).toBe(`검증 영수증(${SHA.slice(0, 12)}): 리뷰 확인불가(VERDICT 없음) · QA 확인불가`);
	});

	test("redacts secret-shaped tokens and caps the summary line length at 400 chars", () => {
		const line = formatParentReceipts(
			baseMeta({
				checks: {
					head: SHA,
					results: [
						{ id: `AC-${"1".repeat(80)}`, signal: "cmd", ok: false, detail: `token=${SECRET} ${"a".repeat(80)}` },
						{ id: `AC-${"2".repeat(80)}`, signal: "cmd", ok: false, detail: "b".repeat(80) },
						{ id: `AC-${"3".repeat(80)}`, signal: "cmd", ok: false, detail: "c".repeat(80) },
						{ id: `AC-${"4".repeat(80)}`, signal: "cmd", ok: false, detail: "d".repeat(80) },
					],
				},
				review: { sha: SHA, verdict: "inconclusive", reason: `err ${SECRET}`, model: "m", at: 1, notes: "" },
				qa: { sha: SHA, verdict: "inconclusive", reason: `qa ${SECRET}`, model: "m", at: 1, findings: [] },
			}),
		);
		expect(line).toBeDefined();
		expect(line).not.toContain(SECRET);
		expect(line).toContain("[REDACTED]");
		expect((line ?? "").length).toBeLessThanOrEqual(400);
	});
});

describe("tellParent", () => {
	test("includes same-commit receipt line and dedupe guidance when receipts exist", async () => {
		const routed: string[] = [];
		const logged = Promise.withResolvers<void>();
		const log = createLogger({
			sink: (line) => {
				if (line.includes("event=lane_parent_told")) logged.resolve();
			},
			clock: { now: () => 0 },
			redact,
		});
		tellParent(
			{
				store: { listInbound: () => [] } as never,
				log,
				route: async (row) => {
					routed.push(row.text);
					return undefined;
				},
			},
			makeLane(
				baseMeta({
					checks: { head: SHA, results: [{ id: "AC-1", signal: "cmd", ok: true, detail: "exit 0" }] },
					review: { sha: SHA, verdict: "CLEAR", confidence: 0.95, model: "m", at: 1, notes: "" },
				}),
			),
		);
		await logged.promise;
		expect(routed).toHaveLength(1);
		expect(routed[0]).toContain(
			`\n검증 영수증(${SHA.slice(0, 12)}): 검사 1/1 통과(AC-1 ✓ exit 0) · 리뷰 CLEAR(0.95)\n`,
		);
		expect(routed[0]).toContain("같은 커밋의 통과 영수증은 중복 재실행하지 않아도 된다");
	});

	test("keeps legacy single-line message when no fresh receipt exists", async () => {
		const routed: string[] = [];
		const logged = Promise.withResolvers<void>();
		const log = createLogger({
			sink: (line) => {
				if (line.includes("event=lane_parent_told")) logged.resolve();
			},
			clock: { now: () => 0 },
			redact,
		});
		tellParent(
			{
				store: { listInbound: () => [] } as never,
				log,
				route: async (row) => {
					routed.push(row.text);
					return undefined;
				},
			},
			makeLane(
				baseMeta({
					checks: { head: OTHER_SHA, results: [{ id: "AC-1", signal: "cmd", ok: true, detail: "exit 0" }] },
				}),
			),
		);
		await logged.promise;
		expect(routed).toHaveLength(1);
		expect(routed[0]).not.toContain("검증 영수증");
		expect(routed[0]).not.toContain("\n");
		expect(routed[0]).toContain("다음: 이 대화에서 맡긴 일의 결과(커밋·PR·시험)를 직접 확인하고 짧게 보고한다.");
	});
});
