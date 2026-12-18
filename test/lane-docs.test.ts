import { describe, expect, test } from "bun:test";
import {
	acceptanceItems,
	oneLine,
	parseTierConfidence,
	readTierConfidence,
	redactCriterion,
	worktreePathOf,
} from "../src/lanes/docs";
import { parseChecks } from "../src/lanes/signals";

describe("lane-docs", () => {
	test("oneLine collapses whitespace runs, newlines included", () => {
		expect(oneLine("  첫째\n  둘째\n\n셋째  ")).toBe("첫째 둘째 셋째");
	});

	test("a lane worktree sits beside the repo under the lower-cased lane id", () => {
		expect(worktreePathOf("/home/u/repo", "L-20261026-01")).toBe("/home/u/repo-l-20261026-01");
	});

	test("tier confidence: only a finite number in [0, 1] passes; absent stays absent", () => {
		expect(parseTierConfidence(undefined)).toBeUndefined();
		expect(parseTierConfidence(0)).toBe(0);
		expect(parseTierConfidence(1)).toBe(1);
		for (const bad of [-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, "0.5", null]) {
			expect(parseTierConfidence(bad), String(bad)).toBeNull();
		}
		expect(readTierConfidence("0.25")).toBe(0.25);
		expect(readTierConfidence(0.5)).toBe(0.5);
		for (const bad of ["", "  ", "abc", "2", null, undefined]) expect(readTierConfidence(bad), String(bad)).toBeNull();
	});

	describe("acceptance snapshot", () => {
		test("ids count from AC-1 and a leading AC-n: the caller wrote is not shown twice", () => {
			expect(acceptanceItems(["확인", "AC-7: 다시 확인", "  README에   설명이\n있다"])).toEqual([
				{ id: "AC-1", text: "확인" },
				{ id: "AC-2", text: "다시 확인" },
				{ id: "AC-3", text: "README에 설명이 있다" },
			]);
		});

		test("two spaces inside a check argv survive the snapshot while the prose before it collapses", () => {
			const block = '[check: command ["bun", "test",  "-t", "a  b"]]';
			const registered = redactCriterion(`회전   테스트가\n통과한다 ${block}`, 0);
			expect(registered).toBe(`회전 테스트가 통과한다 ${block}`);
			const [item] = acceptanceItems([registered]);
			expect(item?.text).toBe(`회전 테스트가 통과한다 ${block}`);
			expect(parseChecks(item?.text ?? "")).toEqual([expect.objectContaining({ argv: ["bun", "test", "-t", "a  b"] })]);
		});
	});

	// A truncated PEM (no END line): redact.ts only masks it while the line breaks are still there,
	// so a criterion must be redacted before it is collapsed to one line.
	describe("criterion masking", () => {
		const BODY = ["b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ", "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0123456"];
		const withPem = (prefix: string): string =>
			`${prefix}\n${["-----BEGIN OPENSSH PRIVATE KEY-----", ...BODY].join("\n")}`;

		test("a multiline truncated PEM is masked and the criterion stays on one line", () => {
			const text = redactCriterion(withPem("기준"), 0);
			expect(text).toContain("기준");
			expect(text).toContain("[REDACTED]");
			expect(text).not.toContain("\n");
			for (const leaked of ["BEGIN OPENSSH PRIVATE KEY", ...BODY]) expect(text).not.toContain(leaked);
		});

		test("a criterion without secrets is kept as written", () => {
			const text = '회전 테스트가 통과한다 [check: command ["bun","test"]]';
			expect(redactCriterion(text, 0)).toBe(text);
		});
	});
});
