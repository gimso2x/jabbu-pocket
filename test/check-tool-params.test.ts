import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { formatToolParamIssue, scanToolParams } from "../src/dev/check-tool-params";

const root = mkdtempSync(path.join(tmpdir(), "check-tool-params-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let fixtureCount = 0;
function writeFixture(files: Record<string, string>): string {
	const dir = path.join(root, `fixture-${++fixtureCount}`);
	for (const [rel, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		writeFileSync(path.join(dir, rel), text);
	}
	return dir;
}

const REPO_ROOT = path.join(import.meta.dir, "..");
const CHECK_SCRIPT = path.join(REPO_ROOT, "src", "dev", "check-tool-params.ts");

describe("check-tool-params 규칙", () => {
	test("AC-1: 스키마에 없는 params 이름을 읽으면 파일:줄과 이름을 출력하고 실패한다", () => {
		const dir = writeFixture({
			"src/tool.ts": [
				"const tool = {",
				'  name: "bad_tool",',
				'  parameters: { type: "object", properties: { title: { type: "string" } } },',
				"  execute: async (params) => {",
				"    return params.titl;",
				"  },",
				"};",
			].join("\n"),
		});
		const report = scanToolParams(dir);
		const issue = report.issues.find((item) => item.kind === "undeclared");
		if (!issue) throw new Error("undeclared issue was not reported");
		expect(issue.file).toBe("src/tool.ts");
		expect(issue.line).toBe(5);
		expect(issue.name).toBe("titl");
		expect(formatToolParamIssue(issue)).toContain("src/tool.ts:5: titl");

		const run = Bun.spawnSync([process.execPath, CHECK_SCRIPT, `--root=${dir}`], {
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(run.exitCode).toBe(1);
		const stderr = run.stderr.toString();
		expect(stderr).toContain("src/tool.ts:5: titl");
		expect(stderr).toContain("bad_tool");
	});

	test("AC-2: 선언만 하고 읽지 않으면 실패하고, 표지가 있으면 통과한다", () => {
		const unmarked = writeFixture({
			"src/tool.ts": [
				"const tool = {",
				'  name: "unused_tool",',
				"  parameters: {",
				'    type: "object",',
				"    properties: {",
				'      title: { type: "string" },',
				'      kept: { type: "string" },',
				"    },",
				"  },",
				"  execute: async (params) => params.title,",
				"};",
			].join("\n"),
		});
		const failed = scanToolParams(unmarked);
		const unused = failed.issues.find((item) => item.kind === "unused");
		if (!unused) throw new Error("unused issue was not reported");
		expect(unused.file).toBe("src/tool.ts");
		expect(unused.line).toBe(7);
		expect(unused.name).toBe("kept");
		expect(formatToolParamIssue(unused)).toContain("src/tool.ts:7: kept");

		const marked = writeFixture({
			"src/tool.ts": [
				"const tool = {",
				'  name: "marked_tool",',
				"  parameters: {",
				'    type: "object",',
				"    properties: {",
				'      title: { type: "string" },',
				"      // unused-param: 앞으로 쓸 자리",
				'      kept: { type: "string" },',
				'      other: { type: "string" }, // unused-param: 다른 이름으로 읽음',
				"    },",
				"  },",
				"  execute: async (params) => params.title,",
				"};",
			].join("\n"),
		});
		expect(scanToolParams(marked).issues).toEqual([]);
	});

	test("AC-3: params를 넘기면 같은 파일·import 한 단계 함수를 따라가고 못 따라가면 실패한다", () => {
		const sameFile = writeFixture({
			"src/tool.ts": [
				"function readTitle(p: Record<string, unknown>) {",
				"  return p.title;",
				"}",
				"const tool = {",
				'  name: "same_file_tool",',
				'  parameters: { type: "object", properties: { title: { type: "string" } } },',
				"  execute: async (params) => readTitle(params),",
				"};",
			].join("\n"),
		});
		const followed = scanToolParams(sameFile);
		expect(followed.issues).toEqual([]);
		expect(followed.tools[0]?.readKeys).toEqual(["title"]);

		const oneImport = writeFixture({
			"src/helper.ts": "export function readTitle(p: Record<string, unknown>) { return p.title; }\n",
			"src/tool.ts": [
				'import { readTitle } from "./helper";',
				"const tool = {",
				'  name: "import_tool",',
				'  parameters: { type: "object", properties: { title: { type: "string" } } },',
				"  execute: async (params) => readTitle(params),",
				"};",
			].join("\n"),
		});
		const oneHop = scanToolParams(oneImport);
		expect(oneHop.issues).toEqual([]);
		expect(oneHop.tools[0]?.readKeys).toEqual(["title"]);

		const keyedHelper = writeFixture({
			"src/tool.ts": [
				"function pick(p: Record<string, unknown>, key: string) { return p[key]; }",
				"const tool = {",
				'  name: "keyed_tool",',
				'  parameters: { type: "object", properties: { title: { type: "string" } } },',
				'  execute: async (params) => pick(params, "title"),',
				"};",
			].join("\n"),
		});
		const keyed = scanToolParams(keyedHelper);
		expect(keyed.issues).toEqual([]);
		expect(keyed.tools[0]?.readKeys).toEqual(["title"]);

		const unknown = writeFixture({
			"src/tool.ts": [
				"const tool = {",
				'  name: "unknown_tool",',
				'  parameters: { type: "object", properties: { title: { type: "string" } } },',
				"  execute: async (params) => external(params),",
				"};",
			].join("\n"),
		});
		const unfollowed = scanToolParams(unknown);
		const issue = unfollowed.issues.find((item) => item.kind === "unfollowed");
		if (!issue) throw new Error("unfollowed issue was not reported");
		expect(issue.file).toBe("src/tool.ts");
		expect(issue.line).toBe(4);
		expect(issue.name).toContain("external");
		expect(formatToolParamIssue(issue)).toContain("src/tool.ts:4");

		const secondHop = writeFixture({
			"src/deep.ts": "export function deep(p: Record<string, unknown>) { return p.title; }\n",
			"src/mid.ts": [
				'import { deep } from "./deep";',
				"export function pass(p: Record<string, unknown>) { return deep(p); }",
			].join("\n"),
			"src/tool.ts": [
				'import { pass } from "./mid";',
				"const tool = {",
				'  name: "second_hop",',
				'  parameters: { type: "object", properties: { title: { type: "string" } } },',
				"  execute: async (params) => pass(params),",
				"};",
			].join("\n"),
		});
		const second = scanToolParams(secondHop);
		expect(second.issues.some((item) => item.kind === "unfollowed" && item.file === "src/mid.ts")).toBe(true);
	});

	test("현재 저장소의 호스트 도구 정의는 모두 통과한다", () => {
		const report = scanToolParams(REPO_ROOT);
		expect(report.issues).toEqual([]);
		expect(report.tools.length).toBeGreaterThanOrEqual(15);
		const progress = report.tools.find((tool) => tool.name === "jabbu_lane_progress");
		expect(progress?.schemaKeys).toContain("recommend");
		expect(progress?.readKeys).toContain("reversible");
	});
});
