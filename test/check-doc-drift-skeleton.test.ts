import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	checkBudgets,
	checkCheckSteps,
	checkFragmentCaps,
	checkInvariantGates,
	checkLayerTable,
	checkProtectedZones,
	checkSkeleton,
	checkSurfaceDocumented,
	checkTlaNames,
	readTlaRules,
	type SkeletonDoc,
	type SkeletonFacts,
} from "../src/dev/check-doc-drift-skeleton";

const doc = (rel: string, text: string, pathsOnly = false): SkeletonDoc => ({
	rel,
	pathsOnly,
	lines: text.split("\n").map((line, i) => ({ n: i + 1, text: line })),
});
const arch = (text: string) => doc("docs/architecture.md", text);
const tokens = (found: { kind: string; token: string }[]) => found.map((f) => `${f.kind} ${f.token}`);

describe("불변식 표의 게이트 칸", () => {
	const tla = new Set(["OriginFifo"]);
	const scripts = new Set(["check"]);
	const exists = (rel: string) => rel === "test/a.test.ts";
	const gates = (text: string) => tokens(checkInvariantGates(arch(text), tla, scripts, exists));

	test("있는 테스트 파일·TLA+ 규칙·bun run 스크립트·`게이트 없음`은 통과한다", () => {
		const table = [
			"| I1 | 가 | `a.ts` | `test/a.test.ts` |",
			"| I2 | 나 | `b.ts` | TLA+ `OriginFifo` |",
			"| I3 | 다 | `c.ts` | `bun run check` |",
			"| I4 | 라 | `d.ts` | 게이트 없음(리뷰) |",
		].join("\n");
		expect(gates(table)).toEqual([]);
	});

	test("없는 파일·모르는 규칙·글뿐인 게이트 칸과 건너뛴 번호를 잡는다", () => {
		expect(gates("| I1 | 가 | `a.ts` | `test/none.test.ts` |")).toEqual(["invariant I1"]);
		expect(gates("| I1 | 가 | `a.ts` | TLA+ `NoSuchRule` |")).toEqual(["invariant I1"]);
		expect(gates("| I1 | 가 | `a.ts` | 테스트 |")).toEqual(["invariant I1"]);
		expect(gates("| I1 | 가 | `a.ts` | `bun run nosuch` |")).toEqual(["invariant I1"]);
		expect(gates("| I1 | 가 | `a.ts` | `test/a.test.ts` |\n| I3 | 나 | `b.ts` | `test/a.test.ts` |")).toEqual([
			"invariant I3",
		]);
	});

	test("`게이트 없음` 행도 백틱으로 적은 게이트 파일이 없으면 잡고, 참조가 없으면 통과한다", () => {
		expect(gates("| I1 | 가 | `a.ts` | `test/a.test.ts`. 게이트 없음: 일부 |")).toEqual([]);
		expect(gates("| I1 | 가 | `a.ts` | `test/none.test.ts`. 게이트 없음: 일부 |")).toEqual(["invariant I1"]);
		expect(gates("| I1 | 가 | `a.ts` | 게이트 없음(`clock.now()` 같은 글) |")).toEqual([]);
	});

	test("불변식 행이 하나도 없으면 표가 없다고 알린다", () => {
		expect(gates("# 제목")).toEqual(["invariant I1"]);
	});
});

describe("TLA+ 규칙 이름", () => {
	const rules = { all: new Set(["A", "B", "TypeOK"]), passing: new Set(["A", "TypeOK"]) };

	test("문서의 이름은 모델에 있어야 하고 통과 모델의 규칙은 문서에 있어야 한다(TypeOK 제외)", () => {
		expect(checkTlaNames(arch("TLA+ `A`·`B`"), rules)).toEqual([]);
		expect(tokens(checkTlaNames(arch("TLA+ `A`, `C`"), rules))).toEqual(["tla C"]);
		expect(tokens(checkTlaNames(arch("TLA+ `B`"), rules))).toEqual(["tla A"]);
	});
});

describe("계층 규칙 표", () => {
	const rules = { store: new Set(["daemon", "cli"]), omp: new Set(["daemon"]) };
	const head = "| 계층 | import하면 안 되는 계층 |\n| --- | --- |\n";

	test("FORBIDDEN_LAYERS와 같으면 0건, 빠진 행·다른 대상·남는 행을 잡는다", () => {
		expect(checkLayerTable(arch(`${head}| \`store\` | \`cli\` \`daemon\` |\n| \`omp\` | \`daemon\` |`), rules)).toEqual(
			[],
		);
		expect(tokens(checkLayerTable(arch(`${head}| \`store\` | \`daemon\` |`), rules))).toEqual([
			"layer store",
			"layer omp",
		]);
		expect(
			tokens(
				checkLayerTable(
					arch(`${head}| \`store\` | \`cli\` \`daemon\` |\n| \`omp\` | \`daemon\` |\n| \`web\` | \`cli\` |`),
					rules,
				),
			),
		).toEqual(["layer web"]);
		expect(tokens(checkLayerTable(arch("표 없음"), rules))).toEqual(["layer 계층 규칙 표"]);
	});
});

describe("예산표", () => {
	const head = "| 지표 | 기준선 | 예산 | 재는 법 | 게이트 |\n| --- | --- | --- | --- | --- |\n";
	const table = `${head}| 명령 수 (\`cli-commands\`) | 30 | 30 | x | y |\n| 토큰 (\`prompt-tokens\`) | 3,099 | 3,105 | x | y |\n| 운영 지표 | 5만 | 3.8만 | x | 없음 |`;

	test("지금 값이 예산 칸과 같으면 0건, 넘어도 모자라도 잡는다(여유분 없음)", () => {
		expect(checkBudgets(arch(table), { "cli-commands": 30 })).toEqual([]);
		expect(tokens(checkBudgets(arch(table), { "cli-commands": 31 }))).toEqual(["budget cli-commands"]);
		expect(tokens(checkBudgets(arch(table), { "cli-commands": 29 }))).toEqual(["budget cli-commands"]);
	});

	test("예산 칸의 천 단위 쉼표를 읽는다", () => {
		expect(checkBudgets(arch(table), { "prompt-tokens": 3105 })).toEqual([]);
		expect(tokens(checkBudgets(arch(table), { "prompt-tokens": 3000 }))).toEqual(["budget prompt-tokens"]);
	});

	test("행이 없는 지표와 표가 없는 문서를 잡는다", () => {
		expect(tokens(checkBudgets(arch(table), { "host-tools": 1 }))).toEqual(["budget host-tools"]);
		expect(tokens(checkBudgets(arch("표 없음"), { "host-tools": 1 }))).toEqual(["budget 예산표"]);
	});
});

describe("보호 구역·check 단계·표면", () => {
	test("protected-paths.ts의 글롭이 문서에 백틱으로 없으면 잡는다", () => {
		const source = 'globs: ["src/core/mailbox*.ts", "src/safety/**"]';
		expect(checkProtectedZones(arch("`src/core/mailbox*.ts` `src/safety/**`"), source)).toEqual([]);
		expect(tokens(checkProtectedZones(arch("`src/core/mailbox*.ts`"), source))).toEqual(["protected src/safety/**"]);
	});

	test("check 스크립트의 검사 파일이 문서에 없으면 잡는다", () => {
		const script = "tsc --noEmit && bun src/dev/check-loc.ts && bun scripts/tla-covered.ts";
		expect(checkCheckSteps(arch("`src/dev/check-loc.ts` `scripts/tla-covered.ts`"), script)).toEqual([]);
		expect(tokens(checkCheckSteps(arch("`src/dev/check-loc.ts`"), script))).toEqual([
			"check-step scripts/tla-covered.ts",
		]);
	});

	test("문서 어디에도 없는 CLI 명령·채팅 명령·호스트 도구를 잡고, 이력 문서의 언급은 세지 않는다", () => {
		const facts: SkeletonFacts = {
			root: "",
			commands: new Map([
				["status", new Set()],
				["gc", new Set()],
			]),
			chatCommands: new Set(["new", "stop"]),
			rootKeys: [],
			gates: [],
			srcText: "",
		};
		const docs = [
			doc("docs/guide.md", "`jabbu-pocket status` `!new` `jabbu_dispatch`"),
			doc("CHANGELOG.md", "`jabbu-pocket gc` `!stop` `jabbu_open_thread`", true),
		];
		expect(tokens(checkSurfaceDocumented(docs, facts, ["jabbu_dispatch", "jabbu_open_thread"]))).toEqual([
			"surface gc",
			"surface !stop",
			"surface jabbu_open_thread",
		]);
	});
});

describe("입력 계보 표의 상한 칸", () => {
	const head = "| 어디 | 조각(순서대로) | 언제 | 상한 | 만드는 곳 |\n| --- | --- | --- | --- | --- |\n";
	const sources: Record<string, string> = {
		"src/a.ts": "export const A_MAX = 1;\nconst B_MAX = 2;\n",
		"src/b.ts": "export const ONLY_IN_B = 3;\n",
	};
	const caps = (rows: string) => checkFragmentCaps(arch(`${head}${rows}`), (rel) => sources[rel] ?? "");

	test("만드는 곳 파일에 const가 있는 상수·`상한 없음`·`고정 문구`는 통과한다", () => {
		expect(
			caps(
				[
					"| 턴 | 가 | x | `A_MAX`·`B_MAX` | `src/a.ts` |",
					"| 턴 | 나 | x | 상한 없음 | `src/a.ts` |",
					"| 턴 | 다 | x | 고정 문구 | `src/a.ts` |",
				].join("\n"),
			),
		).toEqual([]);
	});

	test("없는 상수 이름은 걸리고, 다른 파일에만 있는 같은 이름은 통과시키지 않는다", () => {
		expect(tokens(caps("| 턴 | 가 | x | `NO_SUCH_MAX` | `src/a.ts` |"))).toEqual(["fragment NO_SUCH_MAX"]);
		expect(tokens(caps("| 턴 | 가 | x | `ONLY_IN_B` | `src/a.ts` |"))).toEqual(["fragment ONLY_IN_B"]);
		expect(tokens(caps("| 턴 | 가 | x | 크기 제한 있음 | `src/a.ts` |"))).toEqual(["fragment 가"]);
		expect(tokens(checkFragmentCaps(arch("# 표 없음"), () => ""))).toEqual(["fragment 입력 계보 표"]);
	});
});

describe("checkSkeleton: 디스크 사본", () => {
	let root = "";
	const facts = (): SkeletonFacts => ({
		root,
		commands: new Map([["status", new Set()]]),
		chatCommands: new Set(["new"]),
		rootKeys: ["model", "channels"],
		gates: ["frozen"],
		srcText: 'const tool = { name: "jabbu_dispatch" };',
	});
	const ARCH_OK = [
		"| I1 | 가 | `a.ts` | TLA+ `OnlyOnce`, `test/a.test.ts` |",
		"| I2 | 나 | `b.ts` | 게이트 없음 |",
		"",
		"긴 일은 한 길로 간다. (착지 전: 지금은 두 길이다.)",
		"",
		"`src/core/mailbox*.ts` `src/dev/check-loc.ts` `src/dev/prompt-size.ts` `jabbu-pocket status` `!new` `jabbu_dispatch`",
		"",
		"| 어디 | 조각(순서대로) | 언제 | 상한 | 만드는 곳 |",
		"| --- | --- | --- | --- | --- |",
		"| 턴 | 가 | x | `SOUL_MAX_BYTES` | `src/safety/prompt-files.ts` |",
		"| 턴 | 나 | x | 상한 없음 | `src/safety/prompt-files.ts` |",
		"",
		"| 지표 | 기준선 | 예산 | 재는 법 | 게이트 |",
		"| --- | --- | --- | --- | --- |",
		"| `cli-commands` | 1 | 1 | x | y |",
		"| `chat-commands` | 1 | 1 | x | y |",
		"| `config-root-keys` | 2 | 2 | x | y |",
		"| `host-tools` | 1 | 1 | x | y |",
		"| `health-gates` | 1 | 1 | x | y |",
		"| `runtime-deps` | 1 | 1 | x | y |",
		"| `ungated-invariants` | 1 | 1 | x | y |",
		"| `pending-landings` | 1 | 1 | x | y |",
		"| `uncapped-fragments` | 1 | 1 | x | y |",
		"| `layer-baseline` | 2 | 2 | x | y |",
		"| `owner-docs-kib` | 6 | 6 | x | y |",
		"| `prompt-tokens` | 55 | 60 | x | y |",
	].join("\n");

	beforeAll(() => {
		root = mkdtempSync(path.join(tmpdir(), "doc-drift-skeleton-"));
		const files: Record<string, string> = {
			"package.json": JSON.stringify({
				scripts: { check: "bun src/dev/check-loc.ts && bun src/dev/prompt-size.ts --fixture --max-ratio 0.6" },
				dependencies: { zod: "1" },
			}),
			"src/dev/prompt-size-baseline.json": '{ "totalTokens": 100 }',
			"src/tasks/protected-paths.ts": 'const ZONES = [{ globs: ["src/core/mailbox*.ts"] }];',
			"spec/tla/m/M.cfg": "CONSTANTS\n    X = 1\nINVARIANTS\n    TypeOK\n    OnlyOnce\n",
			"spec/tla/m/broken-twice.cfg": "INVARIANTS\n    OnlyOnce\nPROPERTIES\n    Live\n",
			"src/dev/layer-baseline.json": '["src/a.ts -> src/b", "src/a.ts -> src/c"]',
			"src/safety/prompt-files.ts":
				"export const SOUL_MAX_BYTES = 1024;\nexport const OWNER_NOTES_MAX_BYTES = 2048;\nexport const ROLE_SOUL_MAX_BYTES = 4096;\nexport const CONTEXT_MAP_MAX_BYTES = 1024;\nexport const PERSONA_MAX_BYTES = 2048;\n",
			"test/a.test.ts": "",
		};
		for (const [rel, text] of Object.entries(files)) {
			mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
			writeFileSync(path.join(root, rel), text);
		}
	});
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	test(".cfg의 INVARIANTS·PROPERTIES 아래 이름만 읽고 통과 모델과 깨진 모델을 가른다", () => {
		const rules = readTlaRules(root);
		expect([...rules.all].sort()).toEqual(["Live", "OnlyOnce", "TypeOK"]);
		expect([...rules.passing].sort()).toEqual(["OnlyOnce", "TypeOK"]);
	});

	test("설계 문서가 없는 트리에서는 아무것도 보지 않는다", () => {
		expect(checkSkeleton([doc("docs/guide.md", "")], facts())).toEqual([]);
	});

	test("표를 맞춰 놓으면 계층 규칙 표 말고는 0건이고, 표면이 예산을 넘으면 잡는다", () => {
		const layerOnly = (found: { kind: string; token: string }[]) =>
			tokens(found).filter((t) => !t.startsWith("layer "));
		expect(layerOnly(checkSkeleton([arch(ARCH_OK)], facts()))).toEqual([]);
		const grown = { ...facts(), rootKeys: ["model", "channels", "extra"] };
		expect(layerOnly(checkSkeleton([arch(ARCH_OK)], grown))).toEqual(["budget config-root-keys"]);
		const landed = ARCH_OK.replace(" (착지 전: 지금은 두 길이다.)", "");
		expect(layerOnly(checkSkeleton([arch(landed)], facts()))).toEqual(["budget pending-landings"]);
	});

	test("`상한 없음` 조각이 예산보다 많아지면 잡는다", () => {
		const grown = ARCH_OK.replace("| 턴 | 가 | x | `SOUL_MAX_BYTES` |", "| 턴 | 가 | x | 상한 없음 |");
		expect(tokens(checkSkeleton([arch(grown)], facts())).filter((t) => t.startsWith("budget "))).toEqual([
			"budget uncapped-fragments",
		]);
	});

	test("check에 prompt-size 상한 단계가 없으면 알린다", () => {
		writeFileSync(
			path.join(root, "package.json"),
			JSON.stringify({ scripts: { check: "bun src/dev/check-loc.ts" }, dependencies: { zod: "1" } }),
		);
		expect(tokens(checkSkeleton([arch(ARCH_OK)], facts())).filter((t) => t.startsWith("budget "))).toEqual([
			"budget prompt-tokens",
		]);
	});
});
