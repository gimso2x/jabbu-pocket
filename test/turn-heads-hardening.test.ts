import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readGitHeadFast } from "../src/turn/turn-heads";

const repoRoot = join(import.meta.dir, "..");
const SHA = "0123456789abcdef0123456789abcdef01234567";
let dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	dirs = [];
});

function makeRepo(): string {
	const repo = mkdtempSync(join(tmpdir(), "turn-heads-"));
	dirs.push(repo);
	mkdirSync(join(repo, ".git", "refs", "heads"), { recursive: true });
	return repo;
}

function mkfifo(path: string): void {
	expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
}

/** Runs readGitHeadFast in a child with a hard timeout, so a blocking read fails the test instead of hanging it. */
function headInChild(repo: string): { exitCode: number; out: string } {
	const script = `import { readGitHeadFast } from "./src/turn/turn-heads"; console.log(JSON.stringify(readGitHeadFast(${JSON.stringify(repo)}) ?? null));`;
	const run = Bun.spawnSync(["timeout", "5", "bun", "-e", script], { cwd: repoRoot });
	return { exitCode: run.exitCode ?? -1, out: run.stdout.toString().trim() };
}

describe("readGitHeadFast hardening", () => {
	test("loose ref still resolves to the sha", () => {
		const repo = makeRepo();
		writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
		writeFileSync(join(repo, ".git", "refs", "heads", "main"), `${SHA}\n`);
		expect(readGitHeadFast(repo)).toBe(SHA);
	});

	test("a FIFO at .git/HEAD returns undefined without blocking", () => {
		const repo = makeRepo();
		mkfifo(join(repo, ".git", "HEAD"));
		expect(headInChild(repo)).toEqual({ exitCode: 0, out: "null" });
	});

	test("a FIFO as the loose ref returns undefined without blocking", () => {
		const repo = makeRepo();
		writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
		mkfifo(join(repo, ".git", "refs", "heads", "main"));
		expect(headInChild(repo)).toEqual({ exitCode: 0, out: "null" });
	});

	test("a FIFO as the .git file returns undefined without blocking", () => {
		const repo = mkdtempSync(join(tmpdir(), "turn-heads-"));
		dirs.push(repo);
		mkfifo(join(repo, ".git"));
		expect(headInChild(repo)).toEqual({ exitCode: 0, out: "null" });
	});

	test("an oversize HEAD is rejected", () => {
		const repo = makeRepo();
		writeFileSync(join(repo, ".git", "HEAD"), `${SHA}${" ".repeat(8192)}`);
		expect(readGitHeadFast(repo)).toBeUndefined();
	});
});
