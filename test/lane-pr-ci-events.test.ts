import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { requiredOnPullRequest } from "../src/lanes/pr-ci";

// Whether a repository's required checks surely run on `pull_request`: anything not understood answers no.

const yml = (on: string, job = "runs-on: x") => `on:${on}\njobs:\n  test:\n    ${job}\n`;
const judge = (workflows: string[], required = ["test"], base = "main") =>
	requiredOnPullRequest(workflows, required, base);

describe("requiredOnPullRequest", () => {
	test.each([
		["a string", " pull_request"],
		["a list", " [push, pull_request]"],
		["a map without a filter", "\n  push:\n  pull_request:"],
		["branches with the base", "\n  pull_request:\n    branches: [main, 'release/**']"],
		["types with both", "\n  pull_request:\n    types: [opened, synchronize, labeled]"],
	])("yes: %s", (_name, on) => {
		expect(judge([yml(on)])).toBe(true);
	});

	test.each([
		["push only", " push"],
		["another event of the same prefix", " pull_request_target"],
		["paths", "\n  pull_request:\n    paths: ['src/**']"],
		["paths-ignore", "\n  pull_request:\n    paths-ignore: ['docs/**']"],
		["branches without the base", "\n  pull_request:\n    branches: [develop]"],
		["a branch pattern", "\n  pull_request:\n    branches: ['ma*']"],
		["a negated branch", "\n  pull_request:\n    branches: [main, '!main']"],
		["branches-ignore", "\n  pull_request:\n    branches-ignore: [develop]"],
		["types without synchronize", "\n  pull_request:\n    types: [opened]"],
		["types without opened", "\n  pull_request:\n    types: synchronize"],
	])("no: %s", (_name, on) => {
		expect(judge([yml(on)])).toBe(false);
	});

	test("a job condition other than always() is not understood", () => {
		expect(judge([yml(" pull_request", "if: always()")])).toBe(true);
		// biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub expression, verbatim
		expect(judge([yml(" pull_request", "if: ${{ always() }}")])).toBe(true);
		expect(judge([yml(" pull_request", "if: github.event_name == 'push'")])).toBe(false);
		expect(judge([yml(" pull_request", "if: always() && github.ref == 'x'")])).toBe(false);
	});

	test("a job with needs is skipped when one of them fails, unless it always runs", () => {
		expect(judge([yml(" pull_request", "needs: [build]")])).toBe(false);
		expect(judge([yml(" pull_request", "needs: [build]\n    if: always()")])).toBe(true);
	});

	test("a required name is a job's name, else its key, and every name needs one", () => {
		const named = yml(" pull_request", "name: unit");
		expect(judge([named], ["unit"])).toBe(true);
		expect(judge([named], ["test"])).toBe(false);
		expect(judge([named], ["unit", "e2e"])).toBe(false);
		expect(judge([named], [])).toBe(false);
	});

	test("one name in two workflows: both have to run on pull_request, in either order", () => {
		const [pr, push] = [yml(" pull_request"), yml(" push")];
		expect(judge([pr, pr])).toBe(true);
		expect(judge([pr, push])).toBe(false);
		expect(judge([push, pr])).toBe(false);
	});

	test("a workflow that does not parse, or none at all", () => {
		expect(judge([yml(" pull_request"), "on: [push\njobs: {"])).toBe(false);
		expect(judge([])).toBe(false);
	});

	test("this repository's own ci.yml runs its gate on pull_request", () => {
		const ci = readFileSync(join(import.meta.dir, "../.github/workflows/ci.yml"), "utf8");
		expect(judge([ci], ["test", "ci-required"])).toBe(true);
	});
});
