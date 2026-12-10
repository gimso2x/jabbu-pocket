import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dispatchEnv } from "../src/dispatch/omp";
import { createTaskHostOps } from "../src/tasks/host";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();

const git = (dir: string, ...args: string[]): string =>
	execFileSync("git", ["-C", dir, ...args], { env: dispatchEnv(process.env), encoding: "utf8" }).trim();

let root: string;
let repo: string;

beforeEach(() => {
	root = realpathSync(tempDir("jabbu-host-hidden-"));
	repo = join(root, "repo");
	execFileSync("git", ["init", "-q", "-b", "main", repo], { env: dispatchEnv(process.env) });
	git(repo, "config", "user.name", "t");
	git(repo, "config", "user.email", "t@example.test");
	git(repo, "config", "commit.gpgsign", "false");
	writeFileSync(join(repo, "a.txt"), "task a\n");
	writeFileSync(join(repo, "run.sh"), "#!/bin/sh\n");
	chmodSync(join(repo, "run.sh"), 0o755);
	git(repo, "add", "a.txt", "run.sh");
	git(repo, "commit", "-q", "-m", "init");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("headOf hidden changes (the remote landing's cleanliness gate)", () => {
	const headOf = () => createTaskHostOps().headOf(repo);

	test("a clean worktree reads clean", async () => {
		const head = await headOf();
		expect(head.clean).toBe(true);
		expect(head.sha).toBe(git(repo, "rev-parse", "HEAD"));
	});

	test("a plain uncommitted edit reads not clean (as before)", async () => {
		writeFileSync(join(repo, "a.txt"), "edited\n");
		expect((await headOf()).clean).toBe(false);
	});

	test("an --assume-unchanged edit status hides reads not clean", async () => {
		git(repo, "update-index", "--assume-unchanged", "a.txt");
		writeFileSync(join(repo, "a.txt"), "hidden edit\n");
		expect(git(repo, "status", "--porcelain")).toBe("");
		expect((await headOf()).clean).toBe(false);
	});

	test("a --skip-worktree edit status hides reads not clean", async () => {
		git(repo, "update-index", "--skip-worktree", "a.txt");
		writeFileSync(join(repo, "a.txt"), "hidden edit\n");
		expect(git(repo, "status", "--porcelain")).toBe("");
		expect((await headOf()).clean).toBe(false);
	});

	test("a flag without an edit still reads clean", async () => {
		git(repo, "update-index", "--assume-unchanged", "a.txt");
		git(repo, "update-index", "--skip-worktree", "run.sh");
		expect((await headOf()).clean).toBe(true);
	});

	test("an execute-bit change under --assume-unchanged reads not clean", async () => {
		git(repo, "update-index", "--assume-unchanged", "a.txt");
		chmodSync(join(repo, "a.txt"), 0o755);
		expect(git(repo, "status", "--porcelain")).toBe("");
		expect((await headOf()).clean).toBe(false);
	});
});

describe("headOf hidden changes: gitlinks (a submodule's HEAD is the content)", () => {
	const headOf = () => createTaskHostOps().headOf(repo);

	const addSubmodule = (): string => {
		const srcRepo = join(root, "sub-src");
		execFileSync("git", ["init", "-q", "-b", "main", srcRepo], { env: dispatchEnv(process.env) });
		git(srcRepo, "config", "user.name", "t");
		git(srcRepo, "config", "user.email", "t@example.test");
		git(srcRepo, "config", "commit.gpgsign", "false");
		writeFileSync(join(srcRepo, "s.txt"), "sub\n");
		git(srcRepo, "add", "s.txt");
		git(srcRepo, "commit", "-q", "-m", "sub init");
		git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", srcRepo, "sub");
		git(repo, "commit", "-q", "-m", "add sub");
		return join(repo, "sub");
	};

	const moveSubmoduleHead = (sub: string): void => {
		writeFileSync(join(sub, "s.txt"), "moved\n");
		git(sub, "add", "s.txt");
		git(sub, "-c", "user.email=t@example.test", "-c", "user.name=t", "commit", "-q", "-m", "sub moved");
	};

	test("an assume-unchanged but unmodified readable submodule reads clean", async () => {
		addSubmodule();
		git(repo, "update-index", "--assume-unchanged", "sub");
		expect(git(repo, "status", "--porcelain")).toBe("");
		expect((await headOf()).clean).toBe(true);
	});

	test("a skip-worktree unmodified readable submodule reads clean", async () => {
		addSubmodule();
		git(repo, "update-index", "--skip-worktree", "sub");
		expect(git(repo, "status", "--porcelain")).toBe("");
		expect((await headOf()).clean).toBe(true);
	});

	test("a flagged submodule whose HEAD moved reads not clean", async () => {
		const sub = addSubmodule();
		git(repo, "update-index", "--assume-unchanged", "sub");
		moveSubmoduleHead(sub);
		expect(git(repo, "status", "--porcelain")).toBe("");
		expect((await headOf()).clean).toBe(false);
	});

	test("a flagged submodule git cannot read keeps the refusal", async () => {
		const sub = addSubmodule();
		git(repo, "update-index", "--assume-unchanged", "sub");
		rmSync(join(sub, ".git"), { recursive: true, force: true });
		expect((await headOf()).clean).toBe(false);
	});
});
