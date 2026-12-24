import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { checkDocDrift } from "../src/dev/check-doc-drift";
import { git, makeRepo } from "./helpers/git-fixtures";

const SCRIPT = resolve(import.meta.dir, "../scripts/changelog.ts");
const OLDER = "## 0.1.0 — 2026-01-02\n\n- 옛 줄\n\n## 0.0.1 — 2026-01-01\n\n- 더 옛 줄\n";
const changelog = (unreleased: string) => `# 변경 기록\n\n안내.\n\n## Unreleased\n\n${unreleased}${OLDER}`;

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function write(root: string, files: Record<string, string>): void {
	for (const [rel, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, rel)), { recursive: true });
		writeFileSync(join(root, rel), text);
	}
}

function tree(files: Record<string, string>): string {
	const root = mkdtempSync(join(tmpdir(), "changelog-"));
	dirs.push(root);
	write(root, files);
	return root;
}

const read = (root: string, rel: string) => readFileSync(join(root, rel), "utf8");

function release(root: string, version: string, date: string) {
	const run = Bun.spawnSync([process.execPath, SCRIPT, "release", version, date, "--root", root]);
	return { code: run.exitCode, err: run.stderr.toString() };
}

/** 실패한 실행은 모든 파일을 그대로 두어야 한다. */
function expectRefused(files: Record<string, string>, version: string, date: string, message: string): void {
	const root = tree(files);
	const run = release(root, version, date);
	expect(run.code).toBe(1);
	expect(run.err).toContain(message);
	for (const [rel, text] of Object.entries(files)) expect(read(root, rel)).toBe(text);
}

describe("scripts/changelog.ts release", () => {
	test("Unreleased의 줄과 조각을 파일 이름순으로 새 버전 아래에 옮기고 조각을 지운다", () => {
		const root = tree({
			"CHANGELOG.md": changelog("- 남아 있던 줄\n\n"),
			"changelog.d/b.md": "- 비 하나\n",
			"changelog.d/a.md": "- 에이 하나\n\n- 에이 둘\n",
		});

		expect(release(root, "0.2.0", "2026-02-28")).toEqual({ code: 0, err: "" });

		expect(read(root, "CHANGELOG.md")).toBe(
			changelog("## 0.2.0 — 2026-02-28\n\n- 남아 있던 줄\n- 에이 하나\n- 에이 둘\n- 비 하나\n\n"),
		);
		expect(existsSync(join(root, "changelog.d/a.md"))).toBe(false);
		expect(existsSync(join(root, "changelog.d/b.md"))).toBe(false);
	});

	test("잘못된 조각이 하나라도 있으면 모두 이름을 대고 아무것도 바꾸지 않는다", () => {
		const good = { "CHANGELOG.md": changelog(""), "changelog.d/good.md": "- 좋은 줄\n" };
		for (const [name, text] of [
			["bad.md", "- 좋은 줄\n표식 없는 줄\n"],
			["empty.md", ""],
			["note.txt", "- 줄\n"],
		] as const)
			expectRefused({ ...good, [`changelog.d/${name}`]: text }, "0.2.0", "2026-02-28", `changelog.d/${name}`);
	});

	test("잘못된 버전·날짜, 이미 있는 버전, 옮길 줄 없음은 거절한다", () => {
		const files = { "CHANGELOG.md": changelog(""), "changelog.d/a.md": "- 줄\n" };
		expectRefused(files, "0.2", "2026-02-28", "x.y.z");
		expectRefused(files, "0.2.0", "2026-02-30", "YYYY-MM-DD");
		expectRefused(files, "0.1.0", "2026-02-28", "이미 있습니다");
		expectRefused({ "CHANGELOG.md": changelog("") }, "0.2.0", "2026-02-28", "옮길 줄이 없습니다");
	});

	test("한 base에서 갈라진 두 브랜치가 각자 조각을 더하면 충돌 없이 합쳐진다", () => {
		const repo = makeRepo(dirs);
		for (const name of ["a", "b"]) {
			git(repo, "switch", "-q", "-c", name, "main");
			write(repo, { [`changelog.d/${name}.md`]: `- ${name}\n` });
			git(repo, "add", "--", `changelog.d/${name}.md`);
			git(repo, "commit", "-q", "-m", name);
		}
		git(repo, "switch", "-q", "main");
		git(repo, "merge", "-q", "--no-ff", "-m", "merge a", "a");
		git(repo, "merge", "-q", "--no-ff", "-m", "merge b", "b");

		expect(read(repo, "changelog.d/a.md")).toBe("- a\n");
		expect(read(repo, "changelog.d/b.md")).toBe("- b\n");
	});
});

describe("check-doc-drift의 변경 기록 검사", () => {
	const found = (files: Record<string, string>) =>
		checkDocDrift(tree(files), "usage: jabbu-pocket <command>\n")
			.filter((f) => f.kind === "changelog" || f.kind === "path" || f.kind === "link")
			.map((f) => `${f.kind} ${f.token}`);

	test("Unreleased에 줄이 있으면 잡는다", () => {
		expect(found({ "CHANGELOG.md": changelog("- 줄\n\n") })).toEqual(["changelog ## Unreleased"]);
	});

	test("조각의 없는 경로와 잘못된 모양을 잡는다", () => {
		expect(found({ "changelog.d/a.md": "- `src/no-such-file.ts`\n" })).toEqual(["path src/no-such-file.ts"]);
		expect(found({ "changelog.d/a.md": "표식 없는 줄\n" })).toEqual(["changelog changelog.d/a.md"]);
	});

	test("조각의 상대 링크를 잡는다: 조각 자리에서 맞는 링크도 릴리스가 옮기면 깨진다", () => {
		const files = { "docs/guide.md": "# 안내\n", "changelog.d/a.md": "- [안내](../docs/guide.md)\n" };
		expect(found(files)).toEqual(["changelog changelog.d/a.md"]);
	});

	test("빈 Unreleased와 올바른 조각은 통과한다", () => {
		const files = {
			"CHANGELOG.md": changelog(""),
			"docs/guide.md": "# 안내\n",
			"changelog.d/a.md": "- `docs/guide.md`, `[글](x.md)`, [밖](https://example.com/a)\n",
		};
		expect(found(files)).toEqual([]);
	});
});
