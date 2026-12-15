import { describe, expect, test } from "bun:test";
import { parseTaskSpecInput } from "../src/tasks/docs";

// A truncated PEM (no END line): redact.ts only masks it while the line breaks are still there,
// so every taskSpec text field must be redacted before it is collapsed to one line.
const BODY_A = "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ";
const BODY_B = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0123456";
const pem = ["-----BEGIN OPENSSH PRIVATE KEY-----", BODY_A, BODY_B].join("\n");
const withPem = (prefix: string): string => `${prefix}\n${pem}`;

const base = { title: "t", risk: "L2", goal: "g", acceptance: ["a"], repo: "/r" };

const expectMasked = (text: string | undefined, prefix: string): void => {
	expect(text).toBeDefined();
	expect(text).toContain(prefix);
	expect(text).toContain("[REDACTED]");
	expect(text).not.toContain("BEGIN OPENSSH PRIVATE KEY");
	expect(text).not.toContain(BODY_A);
	expect(text).not.toContain(BODY_B);
};

describe("taskSpec truncated PEM masking", () => {
	test("masks a multiline truncated PEM in every new-spec text field", () => {
		const parsed = parseTaskSpecInput({
			...base,
			title: withPem("제목"),
			goal: withPem("목표"),
			scope: [withPem("범위")],
			exclusions: [withPem("제외")],
			falsePasses: [withPem("거짓통과")],
			acceptance: [withPem("기준")],
			assumptions: withPem("가정"),
			background: withPem("배경"),
			tier: "high",
			tierReason: withPem("이유"),
		});
		expect(parsed.kind).toBe("new");
		if (parsed.kind !== "new") return;
		const { spec } = parsed;
		expectMasked(spec.title, "제목");
		expectMasked(spec.goal, "목표");
		expectMasked(spec.scope[0], "범위");
		expectMasked(spec.exclusions[0], "제외");
		expectMasked(spec.falsePasses?.[0], "거짓통과");
		expectMasked(spec.acceptance[0], "기준");
		expectMasked(spec.assumptions, "가정");
		expectMasked(spec.background, "배경");
		expectMasked(spec.tierReason, "이유");
		for (const oneLineField of [
			spec.title,
			spec.goal,
			spec.scope[0],
			spec.exclusions[0],
			spec.falsePasses?.[0],
			spec.acceptance[0],
			spec.assumptions,
			spec.tierReason,
		])
			expect(oneLineField).not.toContain("\n");
	});

	test("masks a multiline truncated PEM in a resume tierReason", () => {
		const parsed = parseTaskSpecInput({ id: "T-20261026-01", tier: "high", tierReason: withPem("이유") });
		expect(parsed.kind).toBe("resume");
		if (parsed.kind !== "resume") return;
		expectMasked(parsed.tierReason, "이유");
		expect(parsed.tierReason).not.toContain("\n");
	});

	test("plain multiline title and goal still collapse to single spaces", () => {
		const parsed = parseTaskSpecInput({ ...base, title: "첫째\n  둘째\n\n셋째", goal: "가\n\n나   다" });
		expect(parsed.kind).toBe("new");
		if (parsed.kind !== "new") return;
		expect(parsed.spec.title).toBe("첫째 둘째 셋째");
		expect(parsed.spec.goal).toBe("가 나 다");
	});
});
