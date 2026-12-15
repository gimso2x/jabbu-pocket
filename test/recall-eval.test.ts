import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_RECALL_EVAL_THRESHOLDS,
	evaluateRecallCases,
	loadRecallEvalCases,
	type RecallEvalCase,
	type RecallEvalFailure,
	type RecallEvalReport,
} from "../scripts/recall-eval";

describe("recall-eval", () => {
	test("baseline anonymized fixtures meet all recall thresholds with zero failures", () => {
		const cases = loadRecallEvalCases();
		expect(cases.length).toBeGreaterThanOrEqual(16);
		expect(cases.some((c) => c.kind === "positive" && c.expectedTrigger === "past")).toBe(true);
		expect(cases.some((c) => c.kind === "positive" && c.expectedTrigger === "fresh")).toBe(true);
		expect(cases.some((c) => c.kind === "negative")).toBe(true);
		expect(cases.some((c) => c.kind === "demote")).toBe(true);

		const report: RecallEvalReport = evaluateRecallCases(cases, DEFAULT_RECALL_EVAL_THRESHOLDS);
		expect(report.failures).toEqual([]);
		expect(report.passed).toBe(true);
		expect(report.recallAt1).toBe(1);
		expect(report.recallAt3).toBe(1);
		expect(report.mrr).toBe(1);
		expect(report.negativePassRate).toBe(1);
		expect(report.demotePassRate).toBe(1);
	});

	test("detects degraded ranking and negative leaks cleanly", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-recall-eval-"));
		try {
			const broken: RecallEvalCase[] = [
				{
					id: "broken-pos",
					kind: "positive",
					description: "unrelated text causes miss",
					channel: "C-eval",
					freshSession: false,
					query: "저번에 배포 스크립트 고친 거",
					expectedIds: ["missing-match"],
					expectedTrigger: "past",
					candidates: [
						{
							id: "missing-match",
							kind: "inbound",
							originKey: "discord/ch/C-eval",
							threadRef: "C-eval:1",
							createdAt: 1000,
							text: "점심 메뉴 논의",
							opRef: null,
						},
					],
				},
				{
					id: "broken-neg",
					kind: "negative",
					description: "matching row leaks past empty check",
					channel: "C-eval",
					freshSession: false,
					query: "저번에 인증서 갱신 얘기",
					expectedOutcome: "empty",
					candidates: [
						{
							id: "unexpected-hit",
							kind: "inbound",
							originKey: "discord/ch/C-eval",
							threadRef: "C-eval:2",
							createdAt: 1000,
							text: "인증서 갱신 일정",
							opRef: null,
						},
					],
				},
			];
			const customPath = join(dir, "broken.json");
			writeFileSync(customPath, JSON.stringify(broken), "utf8");
			const loaded = loadRecallEvalCases(customPath);
			const report = evaluateRecallCases(loaded);
			expect(report.passed).toBe(false);
			expect(report.recallAt3).toBe(0);
			expect(report.mrr).toBe(0);
			expect(report.negativePassRate).toBe(0);
			const ids = report.failures.map((f: RecallEvalFailure) => f.caseId);
			expect(ids).toEqual(["broken-pos", "broken-neg"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("CLI exits 0 on baseline and exits 1 when threshold cannot be met", () => {
		const root = join(import.meta.dir, "..");
		const passRun = Bun.spawnSync([process.execPath, "scripts/recall-eval.ts", "--json"], {
			cwd: root,
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(passRun.exitCode).toBe(0);
		const parsed = JSON.parse(passRun.stdout.toString("utf8")) as RecallEvalReport;
		expect(parsed.passed).toBe(true);
		expect(parsed.totalCases).toBeGreaterThanOrEqual(16);

		const failRun = Bun.spawnSync([process.execPath, "scripts/recall-eval.ts", "--min-recall3", "1.1"], {
			cwd: root,
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(failRun.exitCode).toBe(1);
		expect(failRun.stdout.toString("utf8")).toContain("recall-eval FAIL");
	});
});
