// `bun run test:related`(scripts/test-related.ts)의 고르기 규칙: 진짜 임시 git 저장소를 만들어 무엇이 골라지고 돌았는지 봅니다.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { selectRelatedTests } from "../scripts/test-related";
import { copyRepo, fixtureTemplate, git } from "./helpers/git-fixtures";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const SCRIPT = join(import.meta.dir, "..", "scripts", "test-related.ts");
const tempDir = useTempDirs();
const WIDE_USERS = 21;

/** 돌면 자기 이름을 `RAN_LOG`에 남기는 가짜 테스트. */
function fixtureTest(name: string, preamble = "", body = ""): string {
	return [
		'import { appendFileSync, mkdtempSync, readdirSync } from "node:fs";',
		'import { tmpdir } from "node:os";',
		'import { join } from "node:path";',
		'import { expect, test } from "bun:test";',
		preamble,
		`test(${JSON.stringify(name)}, async () => {`,
		`	if (process.env.RAN_LOG) appendFileSync(process.env.RAN_LOG, ${JSON.stringify(`${name}\n`)});`,
		body,
		"});",
		"",
	].join("\n");
}

function write(repo: string, path: string, content: string): void {
	mkdirSync(dirname(join(repo, path)), { recursive: true });
	writeFileSync(join(repo, path), content);
}

function build(repo: string): void {
	const files: Record<string, string> = {
		"package.json": "{}\n",
		"src/alpha.ts": "export const alpha = 1;\n",
		"src/beta.ts": "export const beta = 2;\n",
		// 테스트가 직접 import하지 않는 층: leaf ← (export … from) barrel ← 테스트, leaf ↔ loop 순환.
		"src/leaf.ts": 'import type { Loop } from "./loop";\nexport const leaf: Loop = 1;\n',
		"src/loop.ts": 'import { leaf } from "./leaf";\nexport type Loop = number;\nexport const again = () => leaf;\n',
		"src/barrel.ts": 'export * from "./leaf";\n',
		"src/lazy.ts": "export const lazy = 1;\n",
		"src/mocked.ts": "export const mocked = 1;\n",
		"src/main.ts": "process.exit(0);\n",
		"src/page.html": "<p>page</p>\n",
		"src/server.ts": 'export const page = new URL("page.html", import.meta.url);\n',
		"src/helped.ts": "export const helped = 1;\n",
		"src/wide.ts": "export const wide = 1;\n",
		"assets/note.txt": "note\n",
		"docs/GUIDE.md": "docs\n",
		"other/GUIDE.md": "other\n",
		"test/bare-name.test.ts": fixtureTest("bare-name", "", 'const bare = "GUIDE.md";'),
		"test/path-name.test.ts": fixtureTest("path-name", "", 'const path = "docs/GUIDE.md";'),
		"test/helpers/inner.ts": "export const inner = 1;\n",
		"test/helpers/outer.ts": 'export { inner } from "./inner";\n',
		"test/helpers/helped-rig.ts": 'export { helped } from "../../src/helped";\n',
		"test/helpers/wide-rig.ts": 'export { wide } from "../../src/wide";\n',
		"test/alpha.test.ts": fixtureTest("alpha", 'import { alpha } from "../src/alpha";', "expect(alpha).toBe(1);"),
		"test/beta.test.ts": fixtureTest("beta", 'import { beta } from "../src/beta";', "expect(beta).toBe(2);"),
		"test/barrel.test.ts": fixtureTest("barrel", 'import { leaf } from "../src/barrel";'),
		"test/lazy.test.ts": fixtureTest("lazy", "", 'await import("../src/lazy");'),
		"test/mocked.test.ts": fixtureTest(
			"mocked",
			'import { mock } from "bun:test";',
			'mock.module("../src/mocked", () => ({}));',
		),
		"test/server.test.ts": fixtureTest("server", 'import { page } from "../src/server";'),
		"test/spawn.test.ts": fixtureTest("spawn", "", 'join(import.meta.dir, "..", "src", "main.ts");'),
		// 주석의 이름과 폴더가 어긋나는 이름은 참조가 아닙니다.
		"test/other-main.test.ts": fixtureTest("other-main", '// "../src/main.ts"', 'const other = "lib/main.ts";'),
		"test/outer.test.ts": fixtureTest("outer", 'import { inner } from "./helpers/outer";'),
		"test/helped.test.ts": fixtureTest("helped", 'import { helped } from "./helpers/helped-rig";'),
		"test/wide.test.ts": fixtureTest("wide", 'import { wide } from "../src/wide";'),
		"test/scan.test.ts": fixtureTest(
			"scan",
			'const REPO = join(import.meta.dir, "..");',
			'readdirSync(join(REPO, "assets"));',
		),
		// 임시 디렉터리를 훑는 것은 저장소 훑기가 아닙니다(같은 이름의 `let`도 값을 모릅니다).
		"test/temp-scan.test.ts": fixtureTest(
			"temp-scan",
			'let root = "";',
			'root = mkdtempSync(join(tmpdir(), "x-"));\n\treaddirSync(root);',
		),
	};
	for (let i = 0; i < WIDE_USERS; i += 1)
		files[`test/wide-user-${i}.test.ts`] = fixtureTest(`wide-user-${i}`, 'import { wide } from "./helpers/wide-rig";');
	for (const [path, content] of Object.entries(files)) write(repo, path, content);
	git(repo, "init", "-q");
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "base");
	git(repo, "tag", "base");
}

function fixture(): string {
	const repo = tempDir("related-repo-");
	copyRepo(fixtureTemplate("test-related", build), repo);
	return repo;
}

/** 고른 테스트: `이름:이유`. */
function select(repo: string, base = "base"): string[] {
	return [...selectRelatedTests(repo, base).selected]
		.map(([file, reason]) => `${file.replace(/^test\/|\.test\.ts$/g, "")}:${reason}`)
		.sort();
}

/** 스크립트 프로세스를 실제로 돌리고, 돌아간 가짜 테스트 이름을 함께 돌려줍니다. */
function runScript(repo: string, base = "base") {
	const scratch = tempDir("related-run-");
	const log = join(scratch, "ran.log");
	const result = Bun.spawnSync([process.execPath, SCRIPT, "--base", base], {
		cwd: repo,
		env: { ...process.env, JABBU_HEAVY_RUN_DIR: join(scratch, "heavy"), RAN_LOG: log, GIT_CONFIG_GLOBAL: "/dev/null" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const ran = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).sort() : [];
	return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString(), ran };
}

/** 기본 fixture에 파일을 더해 그 상태를 새 기준으로 삼습니다. */
function fixtureWith(files: Record<string, string>): string {
	const repo = fixture();
	for (const [path, content] of Object.entries(files)) write(repo, path, content);
	git(repo, "add", "-A");
	git(repo, "commit", "-qm", "more");
	git(repo, "tag", "-f", "base");
	return repo;
}

describe("test:related 실행", () => {
	test("직접 import하는 테스트만 돈다(커밋한 변경)", () => {
		const repo = fixture();
		write(repo, "src/alpha.ts", "export const alpha = 1; // changed\n");
		git(repo, "commit", "-qam", "change");

		const result = runScript(repo);

		expect(result.ran).toEqual(["alpha"]);
		expect(result.out).toContain("(direct 1)");
		expect(result.code).toBe(0);
	});

	test("고른 테스트가 실패하면 0이 아닌 종료 코드", () => {
		const repo = fixture();
		write(repo, "src/alpha.ts", "export const alpha = 3;\n");

		const result = runScript(repo);

		expect(result.ran).toEqual(["alpha"]);
		expect(result.code).not.toBe(0);
	});

	test("걸리는 테스트가 없으면 바뀐 파일을 알리고 아무것도 돌리지 않는다", () => {
		const repo = fixture();
		write(repo, "docs/guide.md", "guide\n");

		const result = runScript(repo);

		expect(result.ran).toEqual([]);
		expect(result.out).toMatch(/^related: 0\/\d+ files .*docs\/guide\.md/);
		expect(result.code).toBe(0);
	});

	test("파싱하지 못하는 파일은 이름을 한 줄로 알리고 0이 아닌 종료 코드", () => {
		const repo = fixtureWith({ "test/broken.test.ts": 'import { alpha } from "../src/alpha";\nconst = ;\n' });
		write(repo, "src/alpha.ts", "export const alpha = 1; // changed\n");

		const result = runScript(repo);

		expect(result.err.trim().split("\n")).toEqual([expect.stringContaining("test/broken.test.ts")]);
		expect(result.ran).toEqual([]);
		expect(result.code).toBe(1);
	});

	test("기준 ref가 없으면 전체를 돌리고 이유를 적는다", () => {
		const result = runScript(fixture(), "no-such-ref");

		expect(result.out).toMatch(/^related: full suite .*no-such-ref/);
		expect(result.ran).toContain("temp-scan");
		expect(result.ran).toContain("beta");
		expect(result.code).toBe(0);
	});
});

describe("test:related 고르기", () => {
	test("새 파일(추적 전, 이름에 공백)과 스테이징만 한 변경", () => {
		const repo = fixture();
		write(repo, "src/new part.ts", "export const part = 1;\n");
		write(repo, "test/new part.test.ts", fixtureTest("new-part", 'import { part } from "../src/new part";'));
		write(repo, "src/beta.ts", "export const beta = 2; // staged\n");
		git(repo, "add", "src/beta.ts");

		expect(select(repo)).toEqual(["beta:direct", "new part:changed"]);
	});

	test("지운 소스는 아직 import하는 테스트를, 지운 테스트는 아무것도 고르지 않는다", () => {
		const repo = fixture();
		rmSync(join(repo, "src/beta.ts"));
		rmSync(join(repo, "test/alpha.test.ts"));

		expect(select(repo)).toEqual(["beta:direct"]);
	});

	test("헬퍼를 바꾸면 헬퍼를 거쳐 닿는 테스트", () => {
		const repo = fixture();
		write(repo, "test/helpers/inner.ts", "export const inner = 2;\n");

		expect(select(repo)).toEqual(["outer:helper"]);
	});

	test("직접 import가 없는 소스는 export … from을 거슬러 첫 층에서 멈춘다(순환 포함)", () => {
		const repo = fixture();
		write(repo, "src/loop.ts", 'import { leaf } from "./leaf";\nexport type Loop = number;\nexport const x = leaf;\n');

		expect(select(repo)).toEqual(["barrel:climbed"]);
	});

	test("올라간 층을 작은 헬퍼로 거쳐 쓰는 테스트도 그 층의 테스트다", () => {
		const repo = fixtureWith({
			"src/command.ts": "export const command = 1;\n",
			"src/dispatch.ts": 'export const run = async () => (await import("./command")).command;\n',
			"test/helpers/captured.ts": 'export { run } from "../../src/dispatch";\n',
			"test/dispatch.test.ts": fixtureTest("dispatch", 'import { run } from "../src/dispatch";'),
			"test/captured.test.ts": fixtureTest("captured", 'import { run } from "./helpers/captured";'),
		});
		write(repo, "src/command.ts", "export const command = 2;\n");

		expect(select(repo)).toEqual(["captured:climbed", "dispatch:climbed"]);
	});

	test("동적 import, mock.module, 자식 프로세스로 띄우는 .ts, 경로로 읽는 자산", () => {
		const repo = fixture();
		write(repo, "src/lazy.ts", "export const lazy = 2;\n");
		write(repo, "src/mocked.ts", "export const mocked = 2;\n");
		write(repo, "src/main.ts", "process.exit(1);\n");
		write(repo, "src/page.html", "<p>new</p>\n");

		expect(select(repo)).toEqual(["lazy:direct", "mocked:direct", "server:climbed", "spawn:named"]);
	});

	test("헬퍼를 거친 테스트는 고르고, 20개를 넘게 닿는 헬퍼는 건너뛰며 알린다", () => {
		const repo = fixture();
		write(repo, "src/helped.ts", "export const helped = 2;\n");
		write(repo, "src/wide.ts", "export const wide = 2;\n");

		expect(select(repo)).toEqual(["helped:helper", "wide:direct"]);
		expect(selectRelatedTests(repo, "base").skippedHelpers).toEqual([
			{ helper: "test/helpers/wide-rig.ts", tests: WIDE_USERS },
		]);
	});

	test("같은 이름의 파일이 여럿이면 폴더 없는 이름은 고르지 않고 폴더를 적은 이름만 고른다", () => {
		const repo = fixture();
		write(repo, "docs/GUIDE.md", "changed\n");

		expect(select(repo)).toEqual(["path-name:named"]);
	});

	test("저장소 폴더를 훑는 테스트만 고르고 임시 폴더를 훑는 테스트는 아니다", () => {
		const repo = fixture();
		write(repo, "assets/added.txt", "added\n");

		expect(select(repo)).toEqual(["scan:scanned"]);
	});

	test("src·scripts가 경로로 여는 Worker와 자산은 그 소스를 import하는 테스트로 이어진다", () => {
		const repo = fixtureWith({
			"src/worker.ts": "export {};\n",
			"src/host.ts": 'export const host = () => new Worker(new URL("./worker.ts", import.meta.url));\n',
			"test/host.test.ts": fixtureTest("host", 'import { host } from "../src/host";'),
			"scripts/data.json": "{}\n",
			"scripts/tool.ts": `export const data = Bun.file(\`\${import.meta.dir}/data.json\`);\n`,
			"test/tool.test.ts": fixtureTest("tool", 'import { data } from "../scripts/tool";'),
		});
		write(repo, "src/worker.ts", "export {}; // changed\n");
		write(repo, "scripts/data.json", '{ "a": 1 }\n');

		expect(select(repo)).toEqual(["host:climbed", "tool:climbed"]);
	});

	test("긴 글자 속 경로는 이름으로 보고 폴더 없는 낱말은 아니다", () => {
		const repo = fixtureWith({
			"scripts/run.sh": "true\n",
			"test/command.test.ts": fixtureTest("command", 'const command = "bun src/main.ts --help";'),
			"test/template.test.ts": fixtureTest(
				"template",
				`const command = \`\${import.meta.dir}/../src/main.ts --help\`;`,
			),
			"test/shell.test.ts": fixtureTest("shell", `const command = 'bash scripts/run.sh "$D"';`),
			"test/words.test.ts": fixtureTest("words", 'const words = "run main.ts and run.sh now";'),
		});
		write(repo, "src/main.ts", "process.exit(1);\n");
		write(repo, "scripts/run.sh", "false\n");

		expect(select(repo)).toEqual(["command:named", "shell:named", "spawn:named", "template:named"]);
	});

	test("헬퍼를 경로로 띄우는 테스트는 그 헬퍼가 import하는 소스의 변경에도 걸린다", () => {
		const repo = fixtureWith({
			"src/gamma.ts": "export const gamma = 1;\n",
			"test/helpers/child-main.ts": 'import { gamma } from "../../src/gamma";\nconsole.log(gamma);\n',
			"test/spawner.test.ts": fixtureTest(
				"spawner",
				'const child = join(import.meta.dir, "helpers", "child-main.ts");',
			),
		});
		write(repo, "src/gamma.ts", "export const gamma = 2;\n");

		expect(select(repo)).toEqual(["spawner:helper"]);
	});

	test("끝 빗금, 와일드카드 pathspec, ./로 시작하는 Glob도 저장소 훑기다", () => {
		const scan = (name: string, body: string) => fixtureTest(name, 'const REPO = join(import.meta.dir, "..");', body);
		const repo = fixtureWith({
			"test/slash.test.ts": scan("slash", 'Bun.spawnSync(["git", "ls-files", "lib/"], { cwd: REPO });'),
			"test/wild.test.ts": scan("wild", 'Bun.spawnSync(["git", "ls-files", "lib/*.ts"], { cwd: REPO });'),
			"test/dot.test.ts": scan("dot", 'new Bun.Glob("./lib/*.ts").scanSync(REPO);'),
		});
		write(repo, "lib/added.ts", "export {};\n");

		expect(select(repo)).toEqual(["dot:scanned", "slash:scanned", "wild:scanned"]);
	});

	test("폴더를 가리키는 .ts 심볼릭 링크는 파일로 치지 않는다", () => {
		const repo = fixture();
		symlinkSync("../docs", join(repo, "src/linked.ts"));
		git(repo, "add", "-A");
		git(repo, "commit", "-qm", "link");
		git(repo, "tag", "-f", "base");
		write(repo, "src/alpha.ts", "export const alpha = 1; // changed\n");

		expect(select(repo)).toEqual(["alpha:direct"]);
	});

	test("설정 파일이 바뀌면 전체", () => {
		for (const trigger of ["package.json", ".github/workflows/ci.yml", "test/preload.ts"]) {
			const repo = fixture();
			write(repo, trigger, "{ }\n");

			expect(selectRelatedTests(repo, "base").full).toContain(trigger);
		}
	});
});
