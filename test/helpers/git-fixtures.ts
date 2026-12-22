// A fixture git that cannot be changed by the developer's own git setup: every command runs with a throwaway HOME and
// global config (identity, default branch, no hooks, no signing), so a host `.gitconfig` with aliases, a different
// default branch or `commit.gpgsign = true` can never make a test pass or fail differently on someone else's machine.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** Root of the fixture's own git world; it lives under the test scratch dir, so the preload removes it with the run. */
const FIXTURE_ROOT = mkdtempSync(join(tmpdir(), "jabbu-git-fixture-"));
const FIXTURE_HOME = join(FIXTURE_ROOT, "home");
/** An empty hooks directory: `core.hooksPath` points here, so neither the host's nor the repository's hooks run. */
const FIXTURE_HOOKS = join(FIXTURE_ROOT, "no-hooks");
const FIXTURE_CONFIG = join(FIXTURE_ROOT, "gitconfig");

mkdirSync(FIXTURE_HOME, { recursive: true });
mkdirSync(FIXTURE_HOOKS, { recursive: true });
// Written once: what a fixture commit sees as its identity and branch name. A test that needs another author passes its
// own `-c user.email=…` after ours, and git keeps the last value.
writeFileSync(
	FIXTURE_CONFIG,
	[
		"[user]",
		"\tname = jabbu fixture",
		"\temail = fixture@jabbu.invalid",
		"[init]",
		"\tdefaultBranch = main",
		"[commit]",
		"\tgpgsign = false",
		"[tag]",
		"\tgpgsign = false",
		"[core]",
		`\thooksPath = ${FIXTURE_HOOKS}`,
		"\tfsmonitor = false",
		"[advice]",
		"\tdetachedHead = false",
		// `git commit` would leave a background `git maintenance` whose lock file vanishes under `copyRepo`.
		"[maintenance]",
		"\tauto = false",
		"",
	].join("\n"),
);

/** The environment of every fixture git: no inherited `GIT_*` variable survives, and the global config is ours. */
function fixtureEnv(): Record<string, string> {
	return {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: FIXTURE_HOME,
		GIT_CONFIG_GLOBAL: FIXTURE_CONFIG,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_ASKPASS: "/bin/true",
		LC_ALL: "C.UTF-8",
		TMPDIR: process.env.TMPDIR ?? tmpdir(),
	};
}

/**
 * Runs git in `dir` and returns its stdout without the trailing newline. A non-zero exit throws (the error carries
 * git's stderr), which is what a test asserting a refusal expects. Hooks, signing and the host's configuration stay
 * out of it: see the file comment.
 */
export function git(dir: string, ...args: string[]): string {
	const stdout = execFileSync("git", ["-C", dir, "-c", "protocol.file.allow=always", ...args], {
		encoding: "utf8",
		env: fixtureEnv(),
		stdio: ["ignore", "pipe", "pipe"],
		maxBuffer: 64 * 1024 * 1024,
	});
	return stdout.replace(/\n+$/, "");
}

/** Fixture repositories already built in this test process, by key (see `fixtureTemplate`). */
const templates = new Map<string, string>();

/**
 * The directory `build` filled for `key`: built on the first call in this test process, the same directory on every
 * later one. A test copies it (`copyRepo`) instead of running the same git commands again, so the copy has the very
 * objects, refs, reflogs and commit ids of the first build. `key` must name everything `build` depends on.
 */
export function fixtureTemplate(key: string, build: (dir: string) => void): string {
	let dir = templates.get(key);
	if (dir === undefined) {
		dir = mkdtempSync(join(FIXTURE_ROOT, "template-"));
		build(dir);
		templates.set(key, dir);
	}
	return dir;
}

/** A path git writes into its config as is: no quoting or escaping (`"`, `\`, `;`, `#`, control characters, edge spaces). */
const PLAIN_CONFIG_PATH = /^(?!\s)[^"\\;#\p{Cc}]*(?<!\s)$/u;

/**
 * Copies the git repository `from` (a work tree with its `.git` directory, or a bare repository) to `to`, which may
 * exist already (its other files stay). Each `[old, now]` of `moved` replaces the path `old` in the copied git config
 * (a remote's url, an `insteadOf` section) by `now`, so the copy points where the original did, moved along. The index
 * is restamped with the copied files' stat data: to git the copy is exactly as clean as the original, even to plumbing
 * that does not refresh the index (`git diff-files`).
 */
export function copyRepo(from: string, to: string, moved: ReadonlyArray<readonly [string, string]> = []): void {
	cpSync(from, to, { recursive: true });
	const workTree = existsSync(join(to, ".git"));
	const gitDir = workTree ? join(to, ".git") : to;
	if (moved.length > 0) {
		const configFile = join(gitDir, "config");
		let config = readFileSync(configFile, "utf8");
		for (const [old, now] of moved) {
			if (!PLAIN_CONFIG_PATH.test(now)) throw new Error(`copyRepo: git would quote the path ${JSON.stringify(now)}`);
			config = config.replaceAll(old, now);
		}
		writeFileSync(configFile, config);
	}
	if (workTree && existsSync(join(gitDir, "index"))) restampIndex(to, join(gitDir, "index"));
}

/**
 * Rewrites the stat data (ctime, mtime, device, inode) of every entry of the index `file` from the files under
 * `workTree`, and its checksum: what `git add` would have recorded for these files. Index versions 2 and 3 only (what
 * git writes unless configured otherwise); another version throws.
 */
function restampIndex(workTree: string, file: string): void {
	const index = readFileSync(file);
	const version = index.readUInt32BE(4);
	if (index.toString("latin1", 0, 4) !== "DIRC" || (version !== 2 && version !== 3)) {
		throw new Error(`restampIndex: unsupported index ${file} (version ${version})`);
	}
	// A time is stored as 32-bit seconds and nanoseconds, like every other stat field truncated to 32 bits.
	const putTime = (offset: number, ns: bigint): void => {
		index.writeUInt32BE(Number((ns / 1_000_000_000n) & 0xffffffffn), offset);
		index.writeUInt32BE(Number(ns % 1_000_000_000n), offset + 4);
	};
	let at = 12;
	for (let entry = index.readUInt32BE(8); entry > 0; entry--) {
		const extended = (index.readUInt16BE(at + 60) & 0x4000) !== 0;
		const nameAt = at + 62 + (extended ? 2 : 0);
		const nameEnd = index.indexOf(0, nameAt);
		// A gitlink (submodule) entry carries no stat data of a file.
		if ((index.readUInt32BE(at + 24) & 0o170000) !== 0o160000) {
			const stat = lstatSync(join(workTree, index.toString("utf8", nameAt, nameEnd)), { bigint: true });
			putTime(at, stat.ctimeNs);
			putTime(at + 8, stat.mtimeNs);
			index.writeUInt32BE(Number(stat.dev & 0xffffffffn), at + 16);
			index.writeUInt32BE(Number(stat.ino & 0xffffffffn), at + 20);
		}
		// The entry is NUL-padded to a multiple of 8 bytes, with at least one NUL.
		at += (nameEnd - at + 8) & ~7;
	}
	index.set(
		createHash("sha1")
			.update(index.subarray(0, index.length - 20))
			.digest(),
		index.length - 20,
	);
	writeFileSync(file, index);
}

/** The repository `makeRepo` copies, built once per test process. */
function repoTemplate(): string {
	return fixtureTemplate("repo", (dir) => {
		git(dir, "init", "-q", "-b", "main");
		writeFileSync(join(dir, "README.md"), "hello\n");
		git(dir, "add", "--", "README.md");
		git(dir, "commit", "-q", "-m", "init");
	});
}

/**
 * Creates a temporary repository on `main` with one commit (`README.md` = `hello\n`) and pushes its path onto `repos`
 * so the test's cleanup can remove it. `prefix` names the directory; a path a shell or `SHELL_SAFE_PATH` would refuse
 * is made by passing such a prefix. Every repository of a test process is a copy of the same one: the same commit id.
 */
export function makeRepo(repos: string[], prefix = "jabbu-repo-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	copyRepo(repoTemplate(), dir);
	repos.push(dir);
	return dir;
}

/** How `makeRepoWithRemote` adds the bare repository. */
interface BareRemote {
	/** The remote's name; default `origin`. */
	name?: string;
	/** The remote's url, which git rewrites to the bare repository (`url.<bare>.insteadOf`); default the bare path itself. */
	url?: string;
	/** Whether `main` is pushed to the bare repository (`git push -q <name> main`). */
	push: boolean;
}

/**
 * `makeRepo` with a remote: a bare repository made at `bare` (an empty directory, or none yet) and added as
 * `remote.name`, holding `main` when `remote.push`. As if made by `git init -q --bare`, `git remote add` (and
 * `git config url.<bare>.insteadOf <url>`) and `git push -q`, without running them for every test.
 */
export function makeRepoWithRemote(repos: string[], bare: string, remote: BareRemote): string {
	const { name = "origin", url, push } = remote;
	const template = fixtureTemplate(`repo-with-remote ${JSON.stringify([name, url, push])}`, (dir) => {
		const templateBare = join(dir, "bare");
		const templateRepo = join(dir, "repo");
		copyRepo(repoTemplate(), templateRepo);
		mkdirSync(templateBare);
		git(templateBare, "init", "-q", "--bare");
		git(templateRepo, "remote", "add", name, url ?? templateBare);
		if (url !== undefined) git(templateRepo, "config", `url.${templateBare}.insteadOf`, url);
		if (push) git(templateRepo, "push", "-q", name, "main");
	});
	const dir = mkdtempSync(join(tmpdir(), "jabbu-repo-"));
	copyRepo(join(template, "bare"), bare);
	copyRepo(join(template, "repo"), dir, [[join(template, "bare"), bare]]);
	repos.push(dir);
	return dir;
}

/**
 * The commit `HEAD` of the work tree root `dir` names, read from the files git wrote: `HEAD` itself when detached, else
 * its branch's loose ref in the common git directory (a linked worktree's `.git` is a `gitdir:` file pointing to its
 * own git directory, whose `commondir` names the shared one). A branch only in `packed-refs` asks `git rev-parse`.
 */
function headCommit(dir: string): string {
	const dotGit = join(dir, ".git");
	const gitDir = statSync(dotGit).isDirectory()
		? dotGit
		: resolve(
				dir,
				readFileSync(dotGit, "utf8")
					.replace(/^gitdir: /, "")
					.trim(),
			);
	const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
	if (!head.startsWith("ref: ")) return head;
	const commonDirFile = join(gitDir, "commondir");
	const commonDir = existsSync(commonDirFile) ? resolve(gitDir, readFileSync(commonDirFile, "utf8").trim()) : gitDir;
	const ref = join(commonDir, head.slice("ref: ".length));
	return existsSync(ref) ? readFileSync(ref, "utf8").trim() : git(dir, "rev-parse", "HEAD");
}

/** Commits `files` (each containing its own name) in the work tree root `dir` and returns the new HEAD. */
export function commitIn(dir: string, ...files: string[]): string {
	for (const file of files) writeFileSync(join(dir, file), `${file}\n`);
	git(dir, "add", "--", ...files);
	git(dir, "commit", "-q", "-m", `add ${files.join(" ")}`);
	return headCommit(dir);
}
