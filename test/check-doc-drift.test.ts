import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkDocDrift } from "../src/dev/check-doc-drift";

const SPACES = " ".repeat(33);
const USAGE = [
	"usage: jabbu-pocket <command>",
	"  status [--json]                ledger counts",
	"  backup [--keep N]              snapshot",
	"  omp status                     omp version",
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
		"src/core/types.ts": 'export const COMMAND_TEXT: Record<CommandKind, string> = {\n\tstatus: "/status-jabbu",\n};\n',
		"src/ops/gates.ts": 'export const GATE_NAMES = [\n\t"backup_age",\n\t"frozen",\n] as const;\n',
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
