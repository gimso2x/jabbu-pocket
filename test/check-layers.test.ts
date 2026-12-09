import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	FORBIDDEN_LAYERS,
	LAYER_ROWS,
	layerViolations,
	lowerLayerBaseline,
	scanImportSpecifiers,
	scanLayerIssues,
} from "../src/dev/check-layers";

const roots: string[] = [];
afterAll(() => {
	for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function makeTempRepo(): string {
	const dir = mkdtempSync(path.join(tmpdir(), "check-layers-"));
	roots.push(dir);
	return dir;
}

describe("check-layers", () => {
	test("정적·타입·re-export·동적·require·shebang import를 추출하고 비선언과 주석을 무시한다", () => {
		const sample = `#!/usr/bin/env bun
// import { commented } from "../daemon/fake";
/* export * from "../tasks/fake"; */
import side from "../core/a";
import type { OnlyType } from "../lanes/b";
import "../channel/c";
import Legacy = require("../store/d");
export { reexp } from "../monitors/e";
export type { ReType } from "../wiki/f";
export * as ns from "../review/g";
export const notReExport = 1;
const str = 'import x from "../daemon/str"';
const tmpl = \`head \${1 + 2} import y from "../daemon/tmpl"\`;
const rx1 = /'/;
const rx2 = /"/;
if (true) /'/.test("x");
const fakeObj = { import: (x: string) => x };
fakeObj.import("../daemon/prop");
type Dyn = typeof import("../dispatch/h");
const loader = () => import("../flow/i");
`;
		expect(scanImportSpecifiers(sample)).toEqual([
			"../channel/c",
			"../core/a",
			"../dispatch/h",
			"../flow/i",
			"../lanes/b",
			"../monitors/e",
			"../review/g",
			"../store/d",
			"../wiki/f",
		]);
	});

	test("금지 계층 역참조와 I7 금지 패키지 import를 구분해 판정한다", () => {
		const dir = makeTempRepo();
		mkdirSync(path.join(dir, "src", "store"), { recursive: true });
		mkdirSync(path.join(dir, "src", "core"), { recursive: true });
		mkdirSync(path.join(dir, "src", "daemon"), { recursive: true });
		mkdirSync(path.join(dir, "src", "channel"), { recursive: true });
		writeFileSync(path.join(dir, "src", "core", "a.ts"), "export const a = 1;\n");
		writeFileSync(path.join(dir, "src", "daemon", "d.ts"), 'import { a } from "../core/a";\nexport { a };\n');
		writeFileSync(
			path.join(dir, "src", "store", "s.ts"),
			'import { a } from "../core/a";\nimport { a as d } from "../daemon/d";\nexport { a, d };\n',
		);
		writeFileSync(path.join(dir, "src", "channel", "c.ts"), 'import "zod";\nimport "@oh-my-pi/pi-coding-agent";\n');

		const issues = scanLayerIssues(dir);
		expect(issues).toEqual({
			hard: ["src/channel/c.ts -> @oh-my-pi/pi-coding-agent (I7 금지 패키지)"],
			edges: ["src/store/s.ts -> src/daemon/d"],
		});
		expect(layerViolations(issues, ["src/store/s.ts -> src/daemon/d"])).toEqual([
			"src/channel/c.ts -> @oh-my-pi/pi-coding-agent (I7 금지 패키지)",
		]);
		expect(layerViolations(issues, [issues.hard[0] ?? ""])).toEqual([
			"src/channel/c.ts -> @oh-my-pi/pi-coding-agent (I7 금지 패키지)",
			"src/store/s.ts -> src/daemon/d",
		]);
	});

	test("core가 ops를 import하면 걸린다", () => {
		const dir = makeTempRepo();
		mkdirSync(path.join(dir, "src", "core"), { recursive: true });
		mkdirSync(path.join(dir, "src", "ops"), { recursive: true });
		writeFileSync(path.join(dir, "src", "ops", "o.ts"), "export const o = 1;\n");
		writeFileSync(path.join(dir, "src", "core", "c.ts"), 'import { o } from "../ops/o";\nexport { o };\n');

		expect(scanLayerIssues(dir)).toEqual({ hard: [], edges: ["src/core/c.ts -> src/ops/o"] });
	});

	test("turn이 ops를 import하면 걸린다", () => {
		const dir = makeTempRepo();
		mkdirSync(path.join(dir, "src", "turn"), { recursive: true });
		mkdirSync(path.join(dir, "src", "ops"), { recursive: true });
		writeFileSync(path.join(dir, "src", "ops", "o.ts"), "export const o = 1;\n");
		writeFileSync(path.join(dir, "src", "turn", "t.ts"), 'import { o } from "../ops/o";\nexport { o };\n');

		expect(scanLayerIssues(dir)).toEqual({ hard: [], edges: ["src/turn/t.ts -> src/ops/o"] });
	});

	test("기준선 하향은 여전히 존재하는 항목만 남기고 --update가 파일에 기록한다", () => {
		expect(
			lowerLayerBaseline(["src/a.ts -> src/b", "src/c.ts -> src/d"], ["src/gone.ts -> src/x", "src/a.ts -> src/b"]),
		).toEqual(["src/a.ts -> src/b"]);

		const dir = makeTempRepo();
		mkdirSync(path.join(dir, "src", "dev"), { recursive: true });
		mkdirSync(path.join(dir, "src", "store"), { recursive: true });
		mkdirSync(path.join(dir, "src", "daemon"), { recursive: true });
		writeFileSync(path.join(dir, "src", "daemon", "x.ts"), "export const x = 1;\n");
		writeFileSync(path.join(dir, "src", "store", "s.ts"), 'import { x } from "../daemon/x";\nexport { x };\n');
		const baselineFile = path.join(dir, "src", "dev", "layer-baseline.json");
		writeFileSync(
			baselineFile,
			`${JSON.stringify(["src/store/gone.ts -> src/daemon/y", "src/store/s.ts -> src/daemon/x"], null, "\t")}\n`,
		);

		const scriptPath = path.resolve(import.meta.dir, "../src/dev/check-layers.ts");
		const res = Bun.spawnSync(["bun", scriptPath, `--root=${dir}`, "--update"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(res.exitCode).toBe(0);
		expect(JSON.parse(readFileSync(baselineFile, "utf8"))).toEqual(["src/store/s.ts -> src/daemon/x"]);
	});

	test("저장소의 현재 src는 커밋된 계층 기준선을 넘지 않고 잔여 부채도 없다", () => {
		const repo = path.join(import.meta.dir, "..");
		const baseline = JSON.parse(readFileSync(path.join(repo, "src/dev/layer-baseline.json"), "utf8")) as string[];
		const issues = scanLayerIssues(repo);
		expect(layerViolations(issues, baseline)).toEqual([]);
		expect(lowerLayerBaseline(issues.edges, baseline)).toEqual(baseline);
	});

	test("규칙은 §2.1 그림 전체를 따른다: 위 층은 모두 금지, 같은 줄은 기존 금지 셋만", () => {
		const denied = [
			["core", "tasks"],
			["store", "lanes"],
			["dashboard", "daemon"],
			["brief", "dashboard"],
			["(root)", "tasks"],
			["lanes", "discord"],
			["safety", "web"],
			["discord", "web"],
			["discord", "dashboard"],
			["web", "discord"],
		];
		const allowed = [
			["main", "cli"],
			["daemon", "lanes"],
			["lanes", "tasks"],
			["tasks", "lanes"],
			["dashboard", "ops"],
		];
		const forbids = ([from, to]: string[]) => FORBIDDEN_LAYERS[from ?? ""]?.has(to ?? "");
		expect(denied.filter((pair) => !forbids(pair))).toEqual([]);
		expect(allowed.filter(forbids)).toEqual([]);

		// 파일 짝으로도 같다: `src/main.ts`는 `(root)`가 아니라 진입층 `main`이다.
		const dir = makeTempRepo();
		for (const layer of ["cli", "tasks", "core", "dashboard", "daemon"])
			mkdirSync(path.join(dir, "src", layer), { recursive: true });
		writeFileSync(path.join(dir, "src", "tasks", "t.ts"), "export const t = 1;\n");
		writeFileSync(path.join(dir, "src", "cli", "c.ts"), "export const c = 1;\n");
		writeFileSync(path.join(dir, "src", "daemon", "d.ts"), "export const d = 1;\n");
		writeFileSync(path.join(dir, "src", "main.ts"), 'import "./cli/c";\n');
		writeFileSync(path.join(dir, "src", "config.ts"), 'import "./tasks/t";\n');
		writeFileSync(path.join(dir, "src", "core", "k.ts"), 'import "../tasks/t";\n');
		writeFileSync(path.join(dir, "src", "dashboard", "v.ts"), 'import "../daemon/d";\n');
		expect(scanLayerIssues(dir)).toEqual({
			hard: [],
			edges: ["src/config.ts -> src/tasks/t", "src/core/k.ts -> src/tasks/t", "src/dashboard/v.ts -> src/daemon/d"],
		});
	});

	test("src 아래 모든 디렉터리가 층 번호를 갖고, 층 없는 디렉터리가 생기면 검사가 실패한다", () => {
		const repo = path.join(import.meta.dir, "..");
		const dirs = readdirSync(path.join(repo, "src"), { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && entry.name !== "dev")
			.map((entry) => entry.name);
		const layered = new Set(LAYER_ROWS.flat());
		expect(dirs.filter((name) => !layered.has(name))).toEqual([]);
		for (const name of ["brief", "onboarding", "pr"]) expect(layered.has(name)).toBe(true);

		const dir = makeTempRepo();
		mkdirSync(path.join(dir, "src", "newlayer"), { recursive: true });
		writeFileSync(path.join(dir, "src", "newlayer", "n.ts"), "export const n = 1;\n");
		const issues = scanLayerIssues(dir);
		expect(issues.hard).toEqual(["src/newlayer/n.ts (층 번호 없는 계층 newlayer: LAYER_ROWS에 넣으세요)"]);
		expect(layerViolations(issues, [])).toHaveLength(1);
	});
});
