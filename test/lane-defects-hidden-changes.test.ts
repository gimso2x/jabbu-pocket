import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { realProcessRunner } from "../src/dispatch/omp";
import { hiddenChanges } from "../src/lanes/hidden-changes";
import { createLaneHostOps } from "../src/lanes/host";
import { defaultGit, type GitRunner } from "../src/lanes/verify";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { git } from "./helpers/git-fixtures";
import { trackedRealTempDir } from "./helpers/tracked-temp-dir";

const FLAGS = ["--assume-unchanged", "--skip-worktree"];

/** `hash-object` opens what a path leads to: it must not run on these; a fake answer keeps a FIFO from blocking. */
const REFUSED = { code: 128, stdout: "", stderr: "refused by the test" };

const SPECIAL: ReadonlyArray<readonly [string, (path: string, fifo: string) => void]> = [
	["a retargeted symlink", (path) => symlinkSync("other.txt", path)],
	["a symlink to a FIFO", (path, fifo) => symlinkSync(fifo, path)],
	["a symlink to /dev/zero", (path) => symlinkSync("/dev/zero", path)],
	["a FIFO", (path) => execFileSync("mkfifo", [path])],
];

/** `link` (a symlink to `target.txt`) and `data.txt` (a regular file), committed. */
function seed(dir: string, ...init: string[]): void {
	git(dir, "init", "-q", ...init);
	writeFileSync(join(dir, "target.txt"), "target\n");
	writeFileSync(join(dir, "data.txt"), "data\n");
	symlinkSync("target.txt", join(dir, "link"));
	git(dir, "add", "-A");
	git(dir, "commit", "-q", "-m", "init");
}

let dirs: string[] = [];
let dir: string;
let fifo: string;
beforeEach(() => {
	dirs = [];
	dir = trackedRealTempDir(dirs, "jabbu-hidden-links-");
	fifo = join(trackedRealTempDir(dirs, "jabbu-hidden-fifo-"), "pipe");
	execFileSync("mkfifo", [fifo]);
});
afterEach(() => {
	for (const each of dirs) rmSync(each, { recursive: true, force: true });
});

describe("hiddenChanges on symlinks and special files", () => {
	const hashed: string[] = [];
	const recording: GitRunner = async (args) => {
		if (!args.includes("hash-object")) return defaultGit(args);
		hashed.push(args.at(-1) as string);
		return REFUSED;
	};
	beforeEach(() => {
		hashed.length = 0;
		seed(dir);
	});

	test.each(FLAGS)("an untouched symlink flagged %s is clean", async (flag) => {
		git(dir, "update-index", flag, "link");
		expect(await hiddenChanges(defaultGit, dir)).toEqual([]);
	});

	test.each(FLAGS)("an untouched symlink to a FIFO flagged %s is clean", async (flag) => {
		unlinkSync(join(dir, "link"));
		symlinkSync(fifo, join(dir, "link"));
		git(dir, "commit", "-q", "-am", "to the pipe");
		git(dir, "update-index", flag, "link");
		expect(await hiddenChanges(recording, dir)).toEqual([]);
		expect(hashed).toEqual([]);
	});

	for (const [what, replace] of SPECIAL) {
		for (const path of ["link", "data.txt"]) {
			test.each(FLAGS)(`${what} in place of ${path} flagged %s is a change, unread`, async (flag) => {
				git(dir, "update-index", flag, path);
				unlinkSync(join(dir, path));
				replace(join(dir, path), fifo);
				expect(await hiddenChanges(recording, dir)).toEqual([path]);
				expect(hashed).toEqual([]);
			});
		}
	}

	test("a regular file in place of a symlink is a change, unread", async () => {
		git(dir, "update-index", "--assume-unchanged", "link");
		unlinkSync(join(dir, "link"));
		writeFileSync(join(dir, "link"), "target.txt");
		expect(await hiddenChanges(recording, dir)).toEqual(["link"]);
		expect(hashed).toEqual([]);
	});

	test("a regular file is still hashed by git: clean as committed, a change once edited", async () => {
		git(dir, "update-index", "--assume-unchanged", "data.txt");
		expect(await hiddenChanges(defaultGit, dir)).toEqual([]);
		writeFileSync(join(dir, "data.txt"), "edited\n");
		expect(await hiddenChanges(defaultGit, dir)).toEqual(["data.txt"]);
	});
});

test("a symlink in a sha256 repository is compared by its sha256 blob id", async () => {
	seed(dir, "--object-format=sha256");
	git(dir, "update-index", "--assume-unchanged", "link");
	expect(git(dir, "rev-parse", "HEAD:link")).toHaveLength(64);
	expect(await hiddenChanges(defaultGit, dir)).toEqual([]);
	unlinkSync(join(dir, "link"));
	symlinkSync("data.txt", join(dir, "link"));
	expect(await hiddenChanges(defaultGit, dir)).toEqual(["link"]);
});

describe("headOf of a host worktree on symlinks and special files", () => {
	const hashed: string[] = [];
	const recording: ProcessRunner = async (argv, options) => {
		if (!argv.includes("hash-object")) return realProcessRunner(argv, options);
		hashed.push(argv.at(-1) as string);
		return { ...REFUSED, timedOut: false };
	};
	const headOf = () => createLaneHostOps({ run: recording }).headOf(dir);
	beforeEach(() => {
		hashed.length = 0;
		seed(dir);
	});

	test.each(FLAGS)("an untouched symlink flagged %s reads clean", async (flag) => {
		git(dir, "update-index", flag, "link");
		expect((await headOf()).clean).toBe(true);
		expect(hashed).toEqual([]);
	});

	for (const [what, replace] of SPECIAL) {
		test.each(FLAGS)(`${what} in place of a file flagged %s reads not clean, unread`, async (flag) => {
			git(dir, "update-index", flag, "data.txt");
			unlinkSync(join(dir, "data.txt"));
			replace(join(dir, "data.txt"), fifo);
			expect((await headOf()).clean).toBe(false);
			expect(hashed).toEqual([]);
		});
	}

	test("a retargeted symlink reads not clean", async () => {
		git(dir, "update-index", "--assume-unchanged", "link");
		unlinkSync(join(dir, "link"));
		symlinkSync("data.txt", join(dir, "link"));
		expect((await headOf()).clean).toBe(false);
	});
});
