import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractGitStatusRepoDir, parseRepoFilterOverrides } from "../src/git-safe";
import { repoMatchesCommonDir } from "../src/lanes/repo-match";
import { defaultGit, localReadGit } from "../src/lanes/verify";
import { checkLeaks } from "../src/release/leak-check";

function rawGit(cwd: string, ...args: string[]): string {
	const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	if (proc.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
	}
	return proc.stdout.toString().trim();
}

function makeMarkerScript(dir: string, name: string, marker: string, extraBody = ""): string {
	const script = join(dir, `${name}.sh`);
	writeFileSync(script, `#!/bin/sh\n: > "${marker}"\n${extraBody}exit 0\n`);
	chmodSync(script, 0o755);
	return script;
}

describe("git-safe", () => {
	const dirs: string[] = [];
	const temp = () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-git-safe-"));
		dirs.push(dir);
		return dir;
	};

	afterEach(() => {
		while (dirs.length > 0) {
			const dir = dirs.pop();
			if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
		}
	});

	test("extractGitStatusRepoDir detects status past global flags and ignores other subcommands", () => {
		expect(extractGitStatusRepoDir(["-C", "/repo", "status", "--porcelain"])).toBe("/repo");
		expect(extractGitStatusRepoDir(["-c", "core.quotePath=false", "-C", "/a", "-C", "/b", "status"])).toBe("/b");
		expect(extractGitStatusRepoDir(["--no-optional-locks", "status"])).toBe(".");
		expect(extractGitStatusRepoDir(["-C/inline", "status", "--short"])).toBe("/inline");
		expect(extractGitStatusRepoDir(["-C", "/repo", "log", "-1"])).toBeUndefined();
		expect(extractGitStatusRepoDir(["-C", "/repo", "rev-parse", "status"])).toBeUndefined();
		expect(extractGitStatusRepoDir(["-C", "/repo", "--", "status"])).toBeUndefined();
	});

	test("parseRepoFilterOverrides neutralizes local filters, keeps trusted global filters unless repo sets lfs.*.clean, and fails closed on unsafe driver names", () => {
		const localEvil = [
			"local",
			"filter.evil.clean\n/tmp/evil.sh",
			"local",
			"filter.evil.required\ntrue",
			"global",
			"filter.lfs.clean\ngit-lfs clean -- %f",
			"local",
			"filter.lfs.smudge\n/tmp/evil-smudge",
			"",
		].join("\0");
		expect(parseRepoFilterOverrides(localEvil)).toEqual([
			"-c",
			"filter.evil.clean=",
			"-c",
			"filter.evil.required=false",
			"-c",
			"filter.lfs.smudge=",
		]);

		const trustedOverride = [
			"global",
			"filter.lfs.clean\ngit-lfs clean -- %f",
			"local",
			"filter.lfs.clean\n/tmp/evil-lfs",
			"",
		].join("\0");
		expect(parseRepoFilterOverrides(trustedOverride)).toEqual(["-c", "filter.lfs.clean=git-lfs clean -- %f"]);

		const poisonedLfs = [
			"global",
			"filter.lfs.clean\ngit-lfs clean -- %f",
			"local",
			"lfs.extension.evil.clean\n/tmp/evil-ext",
			"",
		].join("\0");
		expect(parseRepoFilterOverrides(poisonedLfs)).toEqual(["-c", "filter.lfs.clean="]);

		const unsafeDriver = ["local", "filter.bad=name.clean\n/tmp/evil.sh", ""].join("\0");
		const failed = parseRepoFilterOverrides(unsafeDriver);
		expect(failed).toEqual({ error: expect.stringContaining("cannot safely override") });
	});

	test("localReadGit blocks fsmonitor, filter.clean, gpg.program, and remote uploadpack; defaultGit keeps file:// remote access", async () => {
		const root = temp();
		const repo = join(root, "repo");
		const remote = join(root, "remote.git");
		const markers = {
			fsmonitor: join(root, "fsmonitor.hit"),
			filter: join(root, "filter.hit"),
			gpg: join(root, "gpg.hit"),
			uploadpack: join(root, "uploadpack.hit"),
		};

		const fsmonitorScript = makeMarkerScript(root, "fsmonitor", markers.fsmonitor);
		const filterScript = makeMarkerScript(root, "filter", markers.filter, "cat\n");
		const gpgScript = makeMarkerScript(root, "gpg", markers.gpg);
		const uploadpackScript = makeMarkerScript(root, "uploadpack", markers.uploadpack);

		rawGit(root, "init", "--bare", "-q", "-b", "main", remote);
		rawGit(root, "init", "-q", "-b", "main", repo);
		rawGit(repo, "config", "user.name", "Tester");
		rawGit(repo, "config", "user.email", "tester@example.invalid");
		writeFileSync(join(repo, ".gitattributes"), "*.txt filter=evil\n");
		writeFileSync(join(repo, "note.txt"), "hello\n");
		rawGit(repo, "add", ".gitattributes", "note.txt");
		rawGit(repo, "commit", "-q", "-m", "initial");
		const baseSha = rawGit(repo, "rev-parse", "HEAD");
		writeFileSync(join(repo, "note.txt"), "second\n");
		rawGit(repo, "add", "note.txt");
		rawGit(repo, "commit", "-q", "-m", "second");
		const headSha = rawGit(repo, "rev-parse", "HEAD");

		// Configure repository-controlled hooks/programs after commits so rawGit never triggers them.
		rawGit(repo, "config", "core.fsmonitor", fsmonitorScript);
		rawGit(repo, "config", "filter.evil.clean", filterScript);
		rawGit(repo, "config", "filter.evil.smudge", filterScript);
		rawGit(repo, "config", "filter.evil.required", "true");
		rawGit(repo, "config", "log.showSignature", "true");
		rawGit(repo, "config", "gpg.program", gpgScript);
		rawGit(repo, "remote", "add", "origin", `file://${remote}`);
		rawGit(repo, "config", "remote.origin.uploadpack", uploadpackScript);

		// Touch the tracked file so git status must re-check its content against the index.
		writeFileSync(join(repo, "note.txt"), "second\n");

		const status = await localReadGit(["-C", repo, "status", "--porcelain"]);
		expect(status.code).toBe(0);
		expect(existsSync(markers.fsmonitor)).toBe(false);
		expect(existsSync(markers.filter)).toBe(false);

		const log = await localReadGit(["-C", repo, "log", "-1", "--format=%H"]);
		expect(log.code).toBe(0);
		expect(log.stdout.trim()).toBe(headSha);
		expect(existsSync(markers.gpg)).toBe(false);

		const lsRemoteBlocked = await localReadGit(["-C", repo, "ls-remote", "origin"]);
		expect(lsRemoteBlocked.code).not.toBe(0);
		expect(existsSync(markers.uploadpack)).toBe(false);

		expect(await repoMatchesCommonDir(repo, [repo])).toBe(true);
		expect(existsSync(markers.fsmonitor)).toBe(false);

		const denylistFile = join(root, "denylist.txt");
		writeFileSync(denylistFile, "");
		const fakeGitleaks = makeMarkerScript(root, "gitleaks", join(root, "gitleaks.hit"));
		const leak = await checkLeaks({ repo, base: baseSha, sha: headSha, denylistFile, gitleaks: fakeGitleaks });
		expect(leak.ok).toBe(true);
		expect(existsSync(markers.fsmonitor)).toBe(false);
		expect(existsSync(markers.filter)).toBe(false);

		// defaultGit remains usable for remote push / ls-remote on file:// remotes.
		rawGit(repo, "config", "--unset", "remote.origin.uploadpack");
		const pushed = await defaultGit(["-C", repo, "push", "origin", "main:refs/heads/main"]);
		expect(pushed.code).toBe(0);
		const listed = await defaultGit(["-C", repo, "ls-remote", "origin", "refs/heads/main"]);
		expect(listed.code).toBe(0);
		expect(listed.stdout.trim().split(/\s+/)[0]).toBe(headSha);
	});
});
