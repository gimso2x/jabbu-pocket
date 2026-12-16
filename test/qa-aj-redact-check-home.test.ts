import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { redactCriterion } from "../src/tasks/docs";

describe("redactCriterion [check:] home paths vs secrets (AC-2)", () => {
	test("an absolute path under the home directory in argv passes unchanged", () => {
		const script = join(homedir(), "project", "scripts", "verify.sh");
		const text = `검증이 통과한다 [check: command ["bun","run","check","--config",${JSON.stringify(script)}]]`;
		expect(redactCriterion(text, 0)).toBe(text);
	});

	test("a secret-shaped token in the same check is refused", () => {
		const script = join(homedir(), "project", "scripts", "verify.sh");
		const text = `검증이 통과한다 [check: command ["bun","run","check",${JSON.stringify(script)},"sk-TEST-0123456789abcdefghijklmnop"]]`;
		expect(() => redactCriterion(text, 0)).toThrow(/비밀값/);
	});
});
