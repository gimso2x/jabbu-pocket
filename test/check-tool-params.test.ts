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

	describe("리뷰 지적 회귀", () => {
		const header = (keys: string[], execute: string): string =>
			[
				"const tool = {",
				'  name: "t",',
				`  parameters: { type: "object", properties: { ${keys.map((key) => `${key}: { type: "string" }`).join(", ")} } },`,
				`  execute: ${execute},`,
				"};",
			].join("\n");
		const kinds = (dir: string) => scanToolParams(dir).issues.map((item) => `${item.kind}:${item.name}`);

		test("동명 헬퍼는 어휘 범위로 해석한다(다른 함수 안의 같은 이름 본문을 보지 않는다)", () => {
			const dir = writeFixture({
				"src/tool.ts": [
					header(["a"], "async (params) => outer(params)"),
					"function outer(p) {",
					"  function helper(q) { return q.a; }",
					"  return helper(p);",
					"}",
					"function other() {",
					"  function helper(q) { return q.zzz; }",
					"  return helper({});",
					"}",
				].join("\n"),
			});
			expect(kinds(dir)).toEqual([]);
		});

		test("지역 변수가 같은 이름의 최상위 함수를 가린다", () => {
			const dir = writeFixture({
				"src/tool.ts": [
					header(["a"], "async (params) => { const pick = (q) => q.a; return pick(params); }"),
					"function pick(q) { return q.nothere; }",
				].join("\n"),
			});
			expect(kinds(dir)).toEqual([]);
		});

		test("블록 안 섀도잉이 블록 밖으로 새지 않는다", () => {
			const dir = writeFixture({
				"src/tool.ts": header(
					["a", "b"],
					"async (params) => { if (params.a) { const params = {}; void params; } return params.b; }",
				),
			});
			expect(kinds(dir)).toEqual([]);
		});

		test("분기마다 다른 값을 대입해도 params를 담은 가능성을 잃지 않는다", () => {
			const dir = writeFixture({
				"src/tool.ts": header(
					["a"],
					"async (params) => { let src = {}; if (params.a) { src = params; } else { src = {}; } return src.a; }",
				),
			});
			expect(kinds(dir)).toEqual([]);
		});

		test("캡처한 params를 읽는 함수 선언 호출을 놓치지 않는다", () => {
			const dir = writeFixture({
				"src/tool.ts": header(["a"], "async (params) => { function read() { return params.a; } return read(); }"),
			});
			expect(kinds(dir)).toEqual([]);
			const undeclared = writeFixture({
				"src/tool.ts": header(
					["a"],
					"async (params) => { function read() { return params.b; } return [params.a, read()]; }",
				),
			});
			expect(kinds(undeclared)).toEqual(["undeclared:b"]);
		});

		test("알 수 없는 배열 원소·spread 뒤의 params 읽기도 검사한다", () => {
			const dir = writeFixture({
				"src/tool.ts": header(["a"], "async (params) => { const xs = [...other(), params.a]; return xs; }"),
			});
			expect(kinds(dir)).toEqual([]);
		});

		test("params를 객체·배열·생성자 인자에 담으면 따라갈 수 없다고 실패한다", () => {
			for (const body of [
				"const box = { p: params }; return [box, params.a];",
				"const list = [params]; return [list, params.a];",
				"return [new Foo(params), params.a];",
			]) {
				const dir = writeFixture({ "src/tool.ts": header(["a"], `async (params) => { ${body} }`) });
				expect(scanToolParams(dir).issues.some((item) => item.kind === "unfollowed")).toBe(true);
			}
		});

		test("추적 깊이를 넘으면 조용히 통과하지 않고 실패한다", () => {
			const chain: string[] = [];
			for (let i = 0; i < 30; i += 1) chain.push(`function h${i}(p) { return h${i + 1}(p); }`);
			chain.push("function h30(p) { return p.a; }");
			const dir = writeFixture({ "src/tool.ts": [header(["a"], "async (params) => h0(params)"), ...chain].join("\n") });
			expect(scanToolParams(dir).issues.some((item) => item.kind === "unfollowed")).toBe(true);
		});

		test("unused-param 표지는 그 속성 것만 인정한다(이웃 속성 줄·값 안 표지는 면제 아님)", () => {
			const neighbor = writeFixture({
				"src/tool.ts": [
					"const tool = {",
					'  name: "t",',
					"  parameters: {",
					'    type: "object",',
					"    properties: {",
					'      a: { type: "string" }, // unused-param: 호환용',
					'      b: { type: "string" },',
					"    },",
					"  },",
					"  execute: async () => 1,",
					"};",
				].join("\n"),
			});
			expect(kinds(neighbor)).toEqual(["unused:b"]);
			const inside = writeFixture({
				"src/tool.ts": [
					"const tool = {",
					'  name: "t",',
					"  parameters: {",
					'    type: "object",',
					"    properties: {",
					"      b: {",
					'        type: "string", // unused-param: 값 안의 표지',
					"      },",
					"    },",
					"  },",
					"  execute: async () => 1,",
					"};",
				].join("\n"),
			});
			expect(kinds(inside)).toEqual(["unused:b"]);
		});

		test("파라미터 기본값 식 안의 params 읽기도 따라간다", () => {
			const dir = writeFixture({
				"src/tool.ts": [
					header(["a", "b"], "async (params) => h(params)"),
					"function h(p, extra = p.b) { return [p.a, extra]; }",
				].join("\n"),
			});
			expect(kinds(dir)).toEqual([]);
		});

		test("default·namespace·재수출 import를 따라간다", () => {
			const dir = writeFixture({
				"src/exec.ts": "export default function run(p) { return p.a; }\n",
				"src/impl.ts": "export function readB(p) { return p.b; }\n",
				"src/barrel.ts": 'export { readB } from "./impl";\n',
				"src/ns.ts": "export function readC(p) { return p.c; }\n",
				"src/tool.ts": [
					'import run from "./exec";',
					'import { readB } from "./barrel";',
					'import * as ns from "./ns";',
					header(["a", "b", "c"], "async (params) => [run(params), readB(params), ns.readC(params)]"),
				].join("\n"),
			});
			expect(kinds(dir)).toEqual([]);
			const dflt = writeFixture({
				"src/exec.ts": "export default function run(p) { return p.a; }\n",
				"src/tool.ts": ['import run from "./exec";', header(["a"], "run")].join("\n"),
			});
			expect(kinds(dflt)).toEqual([]);
		});

		test(".tsx 도구와 .tsx 헬퍼도 검사한다", () => {
			const dir = writeFixture({
				"src/helper.tsx": "export function readA(p) { return p.a; }\n",
				"src/tool.tsx": [
					'import { readA } from "./helper";',
					header(["a"], "async (params) => readA(params)"),
					"const x = <div />;",
				].join("\n"),
				"src/bad.tsx": [
					'import { readZ } from "./helper";',
					header(["a"], "async (params) => [readZ(params), params.zz]"),
				].join("\n"),
			});
			const report = scanToolParams(dir);
			expect(report.tools.map((tool) => tool.file).sort()).toEqual(["src/bad.tsx", "src/tool.tsx"]);
			expect(report.issues.some((item) => item.kind === "undeclared" && item.name === "zz")).toBe(true);
		});

		test("스프레드로 가져온 parameters·properties를 해석한다", () => {
			const dir = writeFixture({
				"src/tool.ts": [
					'const BASE = { type: "object", properties: { a: { type: "string" } } };',
					'const tool = { name: "t", parameters: { ...BASE, additionalProperties: false }, execute: async (params) => params.a };',
				].join("\n"),
			});
			expect(kinds(dir)).toEqual([]);
		});

		test("import 대상 파일의 파싱 오류를 숨기지 않는다", () => {
			const dir = writeFixture({
				"lib/helper.ts": "export function readA(p) { return p.a ;; )\n",
				"src/tool.ts": [
					'import { readA } from "../lib/helper";',
					header(["a"], "async (params) => readA(params)"),
				].join("\n"),
			});
			const issue = scanToolParams(dir).issues.find((item) => item.kind === "parse");
			expect(issue?.file).toBe("lib/helper.ts");
		});

		test("동적 키·문자열 키·구조 분해·클로저·import 한 execute", () => {
			const dynamic = writeFixture({ "src/tool.ts": header(["a"], "async (params) => params[String(Date.now())]") });
			expect(kinds(dynamic).some((item) => item.startsWith("dynamic-key:"))).toBe(true);
			const stringKey = writeFixture({ "src/tool.ts": header(["a"], 'async (params) => params["a"]') });
			expect(kinds(stringKey)).toEqual([]);
			const destructure = writeFixture({
				"src/tool.ts": header(["a", "b"], "async (params) => { const { a, ...rest } = params; return [a, rest.b]; }"),
			});
			expect(kinds(destructure)).toEqual([]);
			const closure = writeFixture({
				"src/tool.ts": header(["a", "b"], "async (params) => [1].map(() => params.a).concat((() => params.b)())"),
			});
			expect(kinds(closure)).toEqual([]);
			const imported = writeFixture({
				"src/exec.ts": "export const run = async (params) => params.zz;\n",
				"src/tool.ts": ['import { run } from "./exec";', header(["a"], "run")].join("\n"),
			});
			expect(kinds(imported)).toContain("undeclared:zz");
		});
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
