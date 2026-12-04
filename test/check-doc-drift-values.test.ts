import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkDocDrift } from "../src/dev/check-doc-drift";
import {
	checkEnvNames,
	checkGateCounts,
	checkModuleMap,
	checkSubKeys,
	checkValueDrift,
	INTERNAL_ENV,
	type ValueDoc,
} from "../src/dev/check-doc-drift-values";

const doc = (rel: string, text: string, pathsOnly = false): ValueDoc => ({
	rel,
	pathsOnly,
	lines: text.split("\n").map((line, i) => ({ n: i + 1, text: line, fence: null })),
});
const tokens = (found: { token: string }[]) => found.map((f) => f.token);

describe("설정 하위 키", () => {
	const keyNames = new Map([["dispatchHosts", new Set(["*", "ssh", "pool", "weight", "maxWorkers"])]]);

	test("코드 조각에 없는 하위 키를 잡고, `*`와 설명 문장 속 낱말은 세지 않는다", () => {
		const found = checkSubKeys(keyNames, [doc("docs/guide.md", "`ssh`·`pool` 지원. weight 와 maxWorkers 는 문장 속")]);
		expect(tokens(found)).toEqual(["dispatchHosts.…weight", "dispatchHosts.…maxWorkers"]);
	});

	test("인라인 백틱이나 펜스 안에 모두 있으면 잡지 않고, 목록 밖 루트는 보지 않는다", () => {
		const fenced: ValueDoc = {
			rel: "docs/guide.md",
			pathsOnly: false,
			lines: [{ n: 1, text: '{"pool": {"weight": 1, "maxWorkers": 3}}', fence: "json" }],
		};
		expect(checkSubKeys(keyNames, [doc("docs/guide.md", "`ssh`"), fenced])).toEqual([]);
		expect(checkSubKeys(new Map([["channels", new Set(["discord"])]]), [doc("docs/guide.md", "")])).toEqual([]);
	});

	test("CHANGELOG 같은 이력 문서의 언급은 문서화로 치지 않는다", () => {
		const found = checkSubKeys(keyNames, [doc("CHANGELOG.md", "`weight` `maxWorkers` `ssh` `pool`", true)]);
		expect(found.length).toBe(4);
	});
});

describe("환경변수", () => {
	const used = `process.env.JABBU_HOME; process.env.JABBU_NEW_KNOB; ${Object.keys(INTERNAL_ENV).join(" ")}; JABBU_TEST_ONLY`;

	test("src가 쓰는데 문서에도 내부 목록에도 없는 이름을 잡는다(JABBU_TEST_*는 제외)", () => {
		const found = checkEnvNames(used, used, [doc("docs/guide.md", "`JABBU_HOME`")]);
		expect(tokens(found)).toEqual(["JABBU_NEW_KNOB"]);
	});

	test("문서에 있거나 내부 목록에 있으면 잡지 않는다", () => {
		const found = checkEnvNames(used, used, [doc("docs/guide.md", "`JABBU_HOME` `JABBU_NEW_KNOB`")]);
		expect(found).toEqual([]);
	});

	test("문서가 말하는 이름이 저장소 어디에도 없으면 잡고, CHANGELOG의 옛 이름은 보지 않는다", () => {
		const docs = [doc("docs/guide.md", "`JABBU_HOME` `JABBU_GONE`"), doc("CHANGELOG.md", "JABBU_OLD", true)];
		const found = checkEnvNames(used, `${used} JABBU_NEW_KNOB`, docs);
		expect(found.filter((f) => f.why.includes("어디에도")).map((f) => `${f.doc} ${f.token}`)).toEqual([
			"docs/guide.md:1 JABBU_GONE",
		]);
	});

	test("src에서 사라진 이름이 내부 목록에 남아 있으면 잡는다", () => {
		const found = checkEnvNames("process.env.JABBU_HOME", "JABBU_HOME", [doc("docs/guide.md", "`JABBU_HOME`")]);
		expect(tokens(found)).toEqual(Object.keys(INTERNAL_ENV));
	});
});

describe("모듈 지도", () => {
	test("지도에 없는 src 디렉터리를 잡고, 있으면 잡지 않는다", () => {
		const map = doc("docs/architecture.md", "| `src/core/` | 코어 |\n| `src/ops/`, `src/eval/` | 운영 |");
		expect(tokens(checkModuleMap(["core", "ops", "brief", "eval"], map))).toEqual(["src/brief/"]);
		expect(checkModuleMap(["core", "ops", "eval"], map)).toEqual([]);
	});
});

describe("게이트 개수 숫자", () => {
	test("README 밖 문서의 `N개 건강 게이트`·`게이트 A/N개 열림`·`total=N` 어긋남을 잡는다", () => {
		const docs = [
			doc(
				"docs/guide.md",
				"(`게이트 1/19개 열림 — …`, 모두 닫히면 `게이트 N개 모두 정상`)\ngates_done open=0 unknown=0 total=20",
			),
			doc("docs/discord.md", "19개 건강 게이트"),
		];
		expect(tokens(checkGateCounts(21, docs))).toEqual([
			"게이트 1/19개 열림",
			"gates_done open=0 unknown=0 total=20",
			"19개 건강 게이트",
		]);
	});

	test("같은 개수이거나 일부 게이트 묶음(`원장 게이트 8개`)은 잡지 않는다", () => {
		const docs = [
			doc("docs/guide.md", "`게이트 1/21개 열림`, 원장 게이트 8개, total=T"),
			doc("docs/discord.md", "21개 건강 게이트"),
		];
		expect(checkGateCounts(21, docs)).toEqual([]);
	});

	test("README의 `N개 건강 게이트`는 기존 게이트 검사가 맡아 여기서는 세지 않는다", () => {
		expect(checkGateCounts(21, [doc("README.md", "19개 건강 게이트")])).toEqual([]);
	});
});

describe("checkValueDrift: 디스크 사본", () => {
	let root = "";
	beforeAll(() => {
		root = mkdtempSync(path.join(tmpdir(), "doc-drift-values-"));
		for (const rel of ["src/core/a.ts", "src/brief/b.ts", "docs/x.md"])
			mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
		writeFileSync(path.join(root, "src/core/a.ts"), "export const home = process.env.JABBU_HOME;\n");
		writeFileSync(path.join(root, "src/brief/b.ts"), "export const level = process.env.JABBU_LOG_LEVEL;\n");
		writeFileSync(
			path.join(root, "src/core/internal.ts"),
			`export const names = "${Object.keys(INTERNAL_ENV).join(" ")}";\n`,
		);
	});
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	test("모듈 지도·환경변수·게이트 개수·하위 키를 한 번에 센다", () => {
		const docs = [
			doc("docs/architecture.md", "| `src/core/` | 코어 |"),
			doc("docs/guide.md", "`JABBU_HOME` 게이트 3/19개 열림 `ssh`"),
		];
		const keyNames = new Map([["dispatchHosts", new Set(["ssh", "weight"])]]);
		const found = checkValueDrift(docs, { root, keyNames, gates: ["a", "b"] });
		expect(found.map((f) => `${f.kind} ${f.token}`).sort()).toEqual([
			"config-subkey dispatchHosts.…weight",
			"env JABBU_LOG_LEVEL",
			"gate 게이트 3/19개 열림",
			"module-map src/brief/",
		]);
	});

	test("맞춰 놓으면 0건이다", () => {
		const docs = [
			doc("docs/architecture.md", "`src/core/` `src/brief/`"),
			doc("docs/guide.md", "`JABBU_HOME` `JABBU_LOG_LEVEL` 게이트 1/2개 열림 `ssh` `weight`"),
		];
		const keyNames = new Map([["dispatchHosts", new Set(["ssh", "weight"])]]);
		expect(checkValueDrift(docs, { root, keyNames, gates: ["a", "b"] })).toEqual([]);
	});
});

describe("ROOT_KEYS 읽기 경로 회귀", () => {
	test("ROOT_KEYS가 src/config-root-keys.ts에 있고 src/config.ts에는 import만 있을 때도 모르는 최상위 키를 잡는다", () => {
		const dir = mkdtempSync(path.join(tmpdir(), "doc-drift-root-keys-"));
		try {
			const files: Record<string, string> = {
				"README.md": '```json\n{ "costCap": {}, "model": "x", "bogus": 1 }\n```\n',
				"docs/guide.md": [
					"### 5. 설정 파일 `~/.jabbu/config.json`",
					"| 키 | 필수 | 설명 |",
					"| --- | --- | --- |",
					"| `costCap` | 아니요 | 상한 |",
					"| `model` | 아니요 | 모델 |",
				].join("\n"),
				"src/config-root-keys.ts": 'export const ROOT_KEYS = new Set(["costCap", "model"]);\n',
				"src/config.ts": [
					'import { ROOT_KEYS } from "./config-root-keys";',
					"export interface JabbuConfig { costCap?: { dailyUsd?: number }; model?: string; }",
					"export { ROOT_KEYS };",
				].join("\n"),
				"src/core/types.ts": "export const COMMAND_TEXT = {};\n",
				"src/ops/gates.ts": "export const GATE_NAMES = [] as const;\n",
			};
			for (const [rel, text] of Object.entries(files)) {
				mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
				writeFileSync(path.join(dir, rel), text);
			}
			const found = checkDocDrift(dir, "usage: jabbu-pocket <command>\n").filter((f) => f.kind === "config");
			expect(found.map((f) => f.token)).toEqual(["bogus"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
