import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkDocDrift } from "../src/dev/check-doc-drift";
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
import {
	checkEnvNames,
	checkGateCounts,
	checkModuleMap,
	checkSubKeys,
	checkValueDrift,
	INTERNAL_ENV,
	type ValueDoc,
} from "../src/dev/check-doc-drift-values";

describe("check-doc-drift-skeleton", () => {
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
			expect(
				checkLayerTable(arch(`${head}| \`store\` | \`cli\` \`daemon\` |\n| \`omp\` | \`daemon\` |`), rules),
			).toEqual([]);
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
			const source =
				'globs: ["src/core/mailbox*.ts", "src/safety/**", ".github/workflows/**", ".gitmodules", "**/AGENTS.md"]';
			expect(
				checkProtectedZones(
					arch("`src/core/mailbox*.ts` `src/safety/**` `.github/workflows/**` `.gitmodules` `**/AGENTS.md`"),
					source,
				),
			).toEqual([]);
			expect(tokens(checkProtectedZones(arch("`src/core/mailbox*.ts`"), source))).toEqual([
				"protected src/safety/**",
				"protected .github/workflows/**",
				"protected .gitmodules",
				"protected **/AGENTS.md",
			]);
		});

		test("check 스크립트의 검사 파일이 문서에 없으면 잡는다", () => {
			const script = "tsc --noEmit && bun src/dev/check-layers.ts && bun scripts/tla-covered.ts";
			expect(checkCheckSteps(arch("`src/dev/check-layers.ts` `scripts/tla-covered.ts`"), script)).toEqual([]);
			expect(tokens(checkCheckSteps(arch("`src/dev/check-layers.ts`"), script))).toEqual([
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
			"`src/core/mailbox*.ts` `src/dev/check-layers.ts` `src/dev/prompt-size.ts` `jabbu-pocket status` `!new` `jabbu_dispatch`",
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
					scripts: { check: "bun src/dev/check-layers.ts && bun src/dev/prompt-size.ts --fixture --max-ratio 0.6" },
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
				JSON.stringify({ scripts: { check: "bun src/dev/check-layers.ts" }, dependencies: { zod: "1" } }),
			);
			expect(tokens(checkSkeleton([arch(ARCH_OK)], facts())).filter((t) => t.startsWith("budget "))).toEqual([
				"budget prompt-tokens",
			]);
		});
	});
});

describe("check-doc-drift", () => {
	const SPACES = " ".repeat(33);
	const USAGE = [
		"usage: jabbu-pocket <command>",
		"  status [--json]                ledger counts",
		"  backup [--keep N]              snapshot",
		"  omp sync                       profile sync",
		"  gates [--json]",
		`${SPACES}gates: backup_age, frozen (only with config x)`,
	].join("\n");

	const GUIDE = [
		"# 가이드",
		"",
		"### 5. 설정 파일 `~/.jabbu/config.json`",
		"",
		"| 키 | 필수 | 설명 |",
		"| --- | --- | --- |",
		"| `channels.discord` | 예 | 디스코드 |",
		"| `costCap` | 아니요 | 상한 |",
		"| `model` | 아니요 | 모델 |",
		"",
		"### 다른 절",
		"",
		"| 게이트 | 열리는 조건 |",
		"| --- | --- |",
		"| `backup_age` | 오래됨 |",
		"| `frozen` | 동결 |",
		"",
	].join("\n");
	const CLEAN_DOC =
		"`jabbu-pocket backup --keep 3`·`!status`·`costCap.dailyUsd`·`src/config.ts`·[설정](docs/guide.md#다른-절)\n2개 건강 게이트\n";

	let root = "";
	beforeAll(() => {
		root = mkdtempSync(path.join(tmpdir(), "check-doc-drift-"));
		const files: Record<string, string> = {
			"README.md": CLEAN_DOC,
			"docs/guide.md": GUIDE,
			"src/config.ts": [
				'const ROOT_KEYS = new Set(["channels", "costCap", "model"]);',
				"export interface JabbuConfig {",
				"\tchannels: { discord?: { ownerUserId: string } };",
				"\tcostCap?: { turnUsd?: number; dailyUsd?: number };",
				"\tmodel?: string;",
				"}",
			].join("\n"),
			"src/core/types.ts":
				'export const COMMAND_TEXT: Record<CommandKind, string> = {\n\tstatus: "/status-jabbu",\n};\n',
			"src/ops/gates.ts": 'export const GATE_NAMES = [\n\t"backup_age",\n\t"frozen",\n] as const;\n',
			"src/config-removed-keys.ts": 'export const REMOVED_ROOT_KEYS = ["workerAgy"] as const;\n',
			"src/cli/index.ts": 'parseArgs({ options: { keep: { type: "string" }, json: { type: "boolean" } } });\n',
		};
		for (const [rel, text] of Object.entries(files)) {
			mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
			writeFileSync(path.join(root, rel), text);
		}
	});
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	/** README에 줄을 더한 모형을 검사해 `종류 토큰` 목록을 돌려준다. */
	function drift(extra: string, usage = USAGE): string[] {
		writeFileSync(path.join(root, "README.md"), `${CLEAN_DOC}${extra}\n`);
		return checkDocDrift(root, usage).map((f) => `${f.kind} ${f.token}`);
	}

	describe("check-doc-drift", () => {
		test("문서와 코드가 맞는 모형은 0건이다", () => {
			expect(drift("")).toEqual([]);
		});

		test("REVIEW.md도 검사 대상이라 없는 파일 경로를 잡는다", () => {
			writeFileSync(path.join(root, "REVIEW.md"), "`src/tasks/none.ts`\n");
			expect(checkDocDrift(root, USAGE)).toEqual([
				{ kind: "path", doc: "REVIEW.md:1", token: "src/tasks/none.ts", why: "없는 파일" },
			]);
			rmSync(path.join(root, "REVIEW.md"));
		});

		test("USAGE에 없는 명령·하위 명령·플래그와 파서에 없는 USAGE 플래그를 잡는다", () => {
			expect(drift("`jabbu-pocket nosuch`")).toEqual(["cli nosuch"]);
			expect(drift("`jabbu-pocket omp trial`")).toEqual(["cli omp trial"]);
			expect(drift("`jabbu-pocket backup --nope`")).toEqual(["cli backup --nope"]);
			expect(drift("`jb nosuch`·`jb backup --keep 3`")).toEqual(["cli nosuch"]);
			expect(drift("`jabbu-pocket daemon9 --force9`")).toEqual(["cli daemon9", "cli daemon9 --force9"]);
			expect(drift("", `${USAGE}\n  gc [--dry-run]                 delete`)).toEqual(["cli --dry-run"]);
		});

		test("숫자 붙은 명령·플래그도 USAGE 대조에서 새지 않는다", () => {
			const usage9 = `${USAGE}\n  daemon9 [--json]                  numbered`;
			expect(drift("`jabbu-pocket daemon9 --json`", usage9)).toEqual([]);
			expect(drift("`jabbu-pocket daemon9 --force9`", usage9)).toEqual(["cli daemon9 --force9"]);
		});

		test("없는 설정 키(점 경로·예시 객체)와 없는 채팅 명령을 잡는다", () => {
			expect(drift("`costCap.weeklyUsd`")).toEqual(["config costCap.weeklyUsd"]);
			expect(drift('```json\n{ "costCap": { "dailyUsd": 1, "weekly": 2 }, "model": "x" }\n```')).toEqual([
				"config costCap.weekly",
			]);
			expect(drift('```json\n{ "costCap": {}, "model": "x", "bogus": 1 }\n```')).toEqual(["config bogus"]);
			expect(drift("`!nosuch`")).toEqual(["chat !nosuch"]);
		});

		test("제거된 설정 키를 기능처럼 적은 문서를 잡는다", () => {
			expect(drift("`workerAgy`")).toEqual(["config workerAgy"]);
			expect(drift("`workerAgy.some`")).toEqual(["config workerAgy.some"]);
			expect(drift("`model`")).toEqual([]);
		});

		test("없는 경로와 없는 링크 대상·제목 앵커를 잡는다", () => {
			expect(drift("`src/missing.ts`")).toEqual(["path src/missing.ts"]);
			expect(drift("[x](docs/none.md)")).toEqual(["link docs/none.md"]);
			expect(drift("[x](docs/guide.md#없는-제목)")).toEqual(["link docs/guide.md#없는-제목"]);
		});

		test("모듈 지도에 이름만 적은 파일은 그 행의 디렉터리에 있어야 한다", () => {
			const arch = path.join(root, "docs/architecture.md");
			const map = (row: string): string[] => {
				writeFileSync(arch, `## 2. 모듈 지도\n\n${row}\n`);
				const paths = checkDocDrift(root, USAGE).filter((f) => f.kind === "path");
				rmSync(arch);
				return paths.map((f) => f.token);
			};
			expect(map("| `src/ops/` | 운영 | `gates.ts` |")).toEqual([]);
			expect(map("| `src/cli/`, `src/ops/` | 둘 | `gates.ts`, `src/config.ts` |")).toEqual([]);
			expect(map("| `src/config*.ts` | 설정 | `config.ts` |")).toEqual([]);
			expect(map("| `src/core/` | 코어 | `gates.ts` |")).toEqual(["gates.ts"]);
		});

		test("게이트 이름(USAGE·게이트 표)과 README의 게이트 개수 불일치를 잡는다", () => {
			expect(drift("", USAGE.replace("backup_age, frozen", "backup_age, frozen, extra_gate"))).toEqual([
				"gate extra_gate",
			]);
			expect(drift("3개 건강 게이트")).toEqual(["gate 3개 건강 게이트"]);
			writeFileSync(path.join(root, "docs/guide.md"), GUIDE.replace("| `frozen` | 동결 |\n", ""));
			expect(drift("")).toEqual(["gate frozen"]);
			writeFileSync(path.join(root, "docs/guide.md"), GUIDE);
		});

		test("설정 표에 행이 없는 스키마 최상위 키를 잡는다", () => {
			writeFileSync(path.join(root, "docs/guide.md"), GUIDE.replace("| `model` | 아니요 | 모델 |\n", ""));
			expect(drift("")).toEqual(["config model"]);
			writeFileSync(path.join(root, "docs/guide.md"), GUIDE);
		});
	});
});

describe("check-doc-drift-values", () => {
	const doc = (rel: string, text: string, pathsOnly = false): ValueDoc => ({
		rel,
		pathsOnly,
		lines: text.split("\n").map((line, i) => ({ n: i + 1, text: line, fence: null })),
	});
	const tokens = (found: { token: string }[]) => found.map((f) => f.token);

	describe("설정 하위 키", () => {
		const keyNames = new Map([["dispatchHosts", new Set(["*", "ssh", "pool", "weight", "maxWorkers"])]]);

		test("코드 조각에 없는 하위 키를 잡고, `*`와 설명 문장 속 낱말은 세지 않는다", () => {
			const found = checkSubKeys(keyNames, [
				doc("docs/guide.md", "`ssh`·`pool` 지원. weight 와 maxWorkers 는 문장 속"),
			]);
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
			const map = doc("docs/architecture.md", "| `src/core/` | 코어 |\n| `src/ops/`, `src/dev/` | 운영 |");
			expect(tokens(checkModuleMap(["core", "ops", "brief", "dev"], map))).toEqual(["src/brief/"]);
			expect(checkModuleMap(["core", "ops", "dev"], map)).toEqual([]);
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
});
