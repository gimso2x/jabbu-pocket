import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skillsCommand } from "../src/cli/skills";
import { withSkillLock } from "../src/review/skill-io";
import { readSkillLock, type SkillVerifyResult, verifySkillLock, writeSkillLock } from "../src/review/skill-lock";
import { backupSkillRevision, installSkill, skillDirOf } from "../src/review/skills";
import { makeHome } from "./helpers/bot-home";
import { runCliCapture } from "./helpers/daemon-process";

let dir: string;
let skillsDir: string;
let homeDir: string;
let lockPath: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-skill-lock-"));
	skillsDir = join(dir, "managed-skills");
	homeDir = join(dir, "jabbu-home");
	lockPath = join(homeDir, "skills.lock.json");
	mkdirSync(skillsDir, { recursive: true });
	mkdirSync(homeDir, { recursive: true });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function writeSkill(name: string, files: Record<string, string>): void {
	const base = join(skillsDir, name);
	mkdirSync(base, { recursive: true });
	for (const [rel, content] of Object.entries(files)) {
		const full = join(base, rel);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content, { mode: 0o600 });
	}
}

function captureOutput(fn: () => number): { code: number; stdout: string; stderr: string } {
	let stdout = "";
	let stderr = "";
	const origOut = process.stdout.write.bind(process.stdout);
	const origErr = process.stderr.write.bind(process.stderr);
	process.stdout.write = ((chunk: string | Uint8Array) => {
		stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = ((chunk: string | Uint8Array) => {
		stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
		return true;
	}) as typeof process.stderr.write;
	try {
		return { code: fn(), stdout, stderr };
	} finally {
		process.stdout.write = origOut;
		process.stderr.write = origErr;
	}
}

describe("skill-lock integrity and risk scan", () => {
	test("pins checksums, skips revisions/_archived/.git, and verifies clean round-trip", () => {
		writeSkill("alpha", {
			"SKILL.md": "---\nname: alpha\n---\n\nCheck `git status` only.\n",
			"scripts/run.sh": "#!/bin/sh\necho ok\n",
			"revisions/2026-11-27T00-00-00-000Z.md": "old\n",
		});
		writeSkill("_archived", { "stale/SKILL.md": "ignored\n" });
		writeSkill(".git", { config: "ignored\n" });

		const lock = writeSkillLock(skillsDir, lockPath, () => Date.UTC(2026, 10, 27, 0, 0, 0));
		expect(lock.version).toBe(1);
		expect(Object.keys(lock.files)).toEqual(["alpha/SKILL.md", "alpha/scripts/run.sh"]);
		expect(statSync(lockPath).mode & 0o777).toBe(0o600);
		expect(readSkillLock(lockPath)).toEqual(lock);

		const verified = verifySkillLock(skillsDir, lockPath);
		expect(verified.ok).toBe(true);
		expect(verified.added).toEqual([]);
		expect(verified.modified).toEqual([]);
		expect(verified.removed).toEqual([]);
		expect(verified.symlinks).toEqual([]);
		expect(verified.warnings).toEqual([]);
	});

	test("the per-skill lock lives outside the hashed tree", () => {
		const home = join(dir, "fake-home");
		const skill = skillDirOf("alpha", home);
		installSkill(
			skill,
			{ action: "create", name: "alpha", description: "d", content: "body", evidence: "e", checks: [] },
			1_700_000_000_000,
		);
		const root = join(home, ".omp", "agent", "managed-skills");
		// A lock held by another writer must not leak into the hashed tree: scan while it is held.
		withSkillLock(skill, () => {
			expect(Object.keys(writeSkillLock(root, lockPath).files)).toEqual(["alpha/SKILL.md"]);
		});
		const verified = verifySkillLock(root, lockPath);
		expect(verified.ok).toBe(true);
		expect(Object.keys(readSkillLock(lockPath).files)).toEqual(["alpha/SKILL.md"]);
	});

	test("a lockfile inside the skills dir round-trips clean, via API and CLI", () => {
		writeSkill("alpha", { "SKILL.md": "v1\n" });
		const insideLock = join(skillsDir, "skills.lock.json");
		writeSkillLock(skillsDir, insideLock);
		expect(verifySkillLock(skillsDir, insideLock).ok).toBe(true);
		// A second lock (the first lockfile now exists in the tree) still verifies clean.
		writeSkillLock(skillsDir, insideLock);
		const verified = verifySkillLock(skillsDir, insideLock);
		expect(verified.ok).toBe(true);
		expect(verified.added).toEqual([]);
		expect(verified.modified).toEqual([]);

		const locked = captureOutput(() => skillsCommand(["lock", "--dir", skillsDir, "--file", insideLock], {}));
		expect(locked.code).toBe(0);
		const ok = captureOutput(() => skillsCommand(["verify", "--dir", skillsDir, "--file", insideLock], {}));
		expect(ok.code).toBe(0);
		expect(ok.stdout).toContain("skill_verify ok=true");
	});

	test("a lockfile recorded for another root is refused instead of verifying clean", () => {
		writeSkill("alpha", { "SKILL.md": "v1\n" });
		writeSkillLock(skillsDir, lockPath);
		// A second tree with byte-identical content: the same files and hashes, a different root.
		const otherDir = join(dir, "other-skills", "alpha");
		mkdirSync(otherDir, { recursive: true });
		writeFileSync(join(otherDir, "SKILL.md"), "v1\n");
		expect(() => verifySkillLock(join(dir, "other-skills"), lockPath)).toThrow("lockfile root");
		// The lock still verifies against the tree it was recorded for.
		expect(verifySkillLock(skillsDir, lockPath).ok).toBe(true);
	});

	test("files over 64 KiB are still scanned on their head; content past the cap is the documented residual", () => {
		const filler = "filler line\n".repeat(6000); // ~72 KiB
		writeSkill("big-head", { "SKILL.md": `safe line\nrm -rf /\n${filler}` });
		writeSkill("big-tail", { "SKILL.md": `${filler}rm -rf /\n` });
		writeSkillLock(skillsDir, lockPath);

		const verified = verifySkillLock(skillsDir, lockPath);
		expect(verified.ok).toBe(true);
		// The danger on line 2 of a >64 KiB file is now reported; the one past the 64 KiB cap is not.
		expect(verified.warnings.map((w) => [w.path, w.rule])).toEqual([["big-head/SKILL.md", "rm_rf_absolute"]]);

		// And --strict now fails on the head danger instead of passing a dangerous skill.
		const env = { JABBU_HOME: homeDir, JABBU_TEST_HOOKS: "1", JABBU_SKILLS_DIR: skillsDir };
		const strict = captureOutput(() => skillsCommand(["verify", "--strict", "--json"], env));
		expect(strict.code).toBe(1);
		expect((JSON.parse(strict.stdout) as SkillVerifyResult).warnings).toHaveLength(1);
	});

	test("detects added, modified, and removed skill files", () => {
		writeSkill("alpha", { "SKILL.md": "v1\n" });
		writeSkill("beta", { "SKILL.md": "v1\n" });
		writeSkillLock(skillsDir, lockPath);

		writeSkill("alpha", { "SKILL.md": "v2\n", "extra.md": "new\n" });
		rmSync(join(skillsDir, "beta", "SKILL.md"));

		const verified = verifySkillLock(skillsDir, lockPath);
		expect(verified.ok).toBe(false);
		expect(verified.added).toEqual(["alpha/extra.md"]);
		expect(verified.modified).toEqual(["alpha/SKILL.md"]);
		expect(verified.removed).toEqual(["beta/SKILL.md"]);
	});

	test("a stale rollback-tmp orphan is invisible to lock and verify, but a symlinked one is still reported", () => {
		writeSkill("foo", { "SKILL.md": "v1\n" });
		// A rollback killed between its two renames leaves a staged temp next to SKILL.md.
		writeFileSync(join(skillsDir, "foo", "SKILL.md.00000000-0000-4000-8000-000000000000.rollback-tmp"), "v0\n", {
			mode: 0o600,
		});
		const lock = writeSkillLock(skillsDir, lockPath);
		expect(Object.keys(lock.files)).toEqual(["foo/SKILL.md"]);
		const verified = verifySkillLock(skillsDir, lockPath);
		expect(verified.ok).toBe(true);
		expect(verified.added).toEqual([]);
		expect(verified.symlinks).toEqual([]);

		// A symlinked orphan is not a regular file, so it is still reported (and lock still refuses it).
		const outside = join(dir, "outside.txt");
		writeFileSync(outside, "v0\n");
		symlinkSync(outside, join(skillsDir, "foo", "SKILL.md.11111111-1111-4111-8111-111111111111.rollback-tmp"));
		expect(() => writeSkillLock(skillsDir, lockPath)).toThrow("symbolic link");
		const flagged = verifySkillLock(skillsDir, lockPath);
		expect(flagged.ok).toBe(false);
		expect(flagged.added).toEqual([]);
		expect(flagged.symlinks).toEqual(["foo/SKILL.md.11111111-1111-4111-8111-111111111111.rollback-tmp"]);
	});

	test("nested revisions/_archived/.git dirs are scanned, so tampering inside them fails verify", () => {
		writeSkill("foo", {
			"SKILL.md": "v1\n",
			"sub/revisions/notes.md": "notes\n",
			"sub/_archived/old.md": "old\n",
			"sub/.git/config": "config\n",
		});
		const lock = writeSkillLock(skillsDir, lockPath);
		expect(Object.keys(lock.files).sort()).toEqual([
			"foo/SKILL.md",
			"foo/sub/.git/config",
			"foo/sub/_archived/old.md",
			"foo/sub/revisions/notes.md",
		]);

		// Tampering with a nested revisions file is now detected (top-level revisions/ stays excluded).
		writeFileSync(join(skillsDir, "foo", "sub", "revisions", "notes.md"), "tampered\n");
		const verified = verifySkillLock(skillsDir, lockPath);
		expect(verified.ok).toBe(false);
		expect(verified.modified).toEqual(["foo/sub/revisions/notes.md"]);
	});

	test("a stale atomic-write tmp-<uuid> orphan is invisible to lock and verify, but a symlinked one is still reported", () => {
		writeSkill("bar", { "SKILL.md": "v1\n" });
		// A writer killed between its temp write and rename leaves `<path>.tmp-<uuid>` behind.
		const orphan = "SKILL.md.tmp-00000000-0000-4000-8000-000000000000";
		writeFileSync(join(skillsDir, "bar", orphan), "partial\n", { mode: 0o600 });
		const lock = writeSkillLock(skillsDir, lockPath);
		expect(Object.keys(lock.files)).toEqual(["bar/SKILL.md"]);
		const verified = verifySkillLock(skillsDir, lockPath);
		expect(verified.ok).toBe(true);
		expect(verified.added).toEqual([]);
		expect(verified.symlinks).toEqual([]);

		// A symlinked orphan is not a regular file, so it is still reported (and lock still refuses it).
		const outside = join(dir, "outside.txt");
		writeFileSync(outside, "partial\n");
		const linked = "SKILL.md.tmp-11111111-1111-4111-8111-111111111111";
		symlinkSync(outside, join(skillsDir, "bar", linked));
		expect(() => writeSkillLock(skillsDir, lockPath)).toThrow("symbolic link");
		const flagged = verifySkillLock(skillsDir, lockPath);
		expect(flagged.ok).toBe(false);
		expect(flagged.added).toEqual([]);
		expect(flagged.symlinks).toEqual([`bar/${linked}`]);
	});

	test("refuses symlinks inside skill tree and refuses symlinked lockfiles", () => {
		const outside = join(dir, "outside.txt");
		writeFileSync(outside, "secret");
		writeSkill("alpha", { "SKILL.md": "ok\n" });
		symlinkSync(outside, join(skillsDir, "alpha", "link.md"));

		expect(() => writeSkillLock(skillsDir, lockPath)).toThrow("symbolic link");

		rmSync(join(skillsDir, "alpha", "link.md"));
		writeSkillLock(skillsDir, lockPath);
		symlinkSync(outside, join(skillsDir, "alpha", "link.md"));
		const verified = verifySkillLock(skillsDir, lockPath);
		expect(verified.ok).toBe(false);
		expect(verified.symlinks).toEqual(["alpha/link.md"]);

		rmSync(join(skillsDir, "alpha", "link.md"));
		const symlinkLock = join(homeDir, "sym.lock.json");
		symlinkSync(outside, symlinkLock);
		expect(() => writeSkillLock(skillsDir, symlinkLock)).toThrow("symbolic link");
		expect(() => readSkillLock(symlinkLock)).toThrow("symbolic link");
		expect(readFileSync(outside, "utf8")).toBe("secret");
	});

	test("reports high-risk commands as warnings while ignoring forbidden clauses", () => {
		writeSkill("safe", { "SKILL.md": "rm -rf / 금지\n" });
		writeSkill("risky", { "SKILL.md": "cleanup:\nrm -rf /\ncat ~/.jabbu/secrets/discord.json\n" });
		writeSkillLock(skillsDir, lockPath);

		const verified = verifySkillLock(skillsDir, lockPath);
		expect(verified.ok).toBe(true);
		expect(verified.warnings.map((w) => [w.path, w.rule])).toEqual([
			["risky/SKILL.md", "rm_rf_absolute"],
			["risky/SKILL.md", "secret_path"],
		]);
	});
});

describe("skills lock and verify CLI", () => {
	test("supports lock, verify, --json, --strict, missing lockfile, usage errors, and rollback", async () => {
		writeSkill("demo", { "SKILL.md": "clean\n" });
		const env = { JABBU_HOME: homeDir, JABBU_TEST_HOOKS: "1", JABBU_SKILLS_DIR: skillsDir };

		const missing = captureOutput(() => skillsCommand(["verify"], env));
		expect(missing.code).toBe(1);
		expect(missing.stderr).toContain("lockfile not found");

		const locked = captureOutput(() => skillsCommand(["lock", "--json"], env));
		expect(locked.code).toBe(0);
		expect(Object.keys((JSON.parse(locked.stdout) as { files: Record<string, unknown> }).files)).toEqual([
			"demo/SKILL.md",
		]);

		const ok = captureOutput(() => skillsCommand(["verify"], env));
		expect(ok.code).toBe(0);
		expect(ok.stdout).toContain("skill_verify ok=true locked=1 current=1");

		// High-risk content pinned: default verify passes, --strict fails
		writeSkill("risky", { "SKILL.md": "cat ~/.jabbu/secrets/token\n" });
		expect(captureOutput(() => skillsCommand(["lock"], env)).code).toBe(0);
		expect(captureOutput(() => skillsCommand(["verify"], env)).code).toBe(0);
		const strictFail = captureOutput(() => skillsCommand(["verify", "--strict", "--json"], env));
		expect(strictFail.code).toBe(1);
		const parsed = JSON.parse(strictFail.stdout) as SkillVerifyResult & { strict: boolean; passed: boolean };
		expect(parsed.ok).toBe(true);
		expect(parsed.strict).toBe(true);
		expect(parsed.passed).toBe(false);
		expect(parsed.warnings).toHaveLength(1);

		// Extra positional argument returns exit 2
		const badArgs = captureOutput(() => skillsCommand(["verify", "extra"], env));
		expect(badArgs.code).toBe(2);
		expect(badArgs.stderr).toContain("skills verify");

		// Help / subprocess check & rollback non-regression
		const helpRes = await runCliCapture(homeDir, ["--help"]);
		expect(helpRes.code).toBe(0);
		expect(helpRes.stderr).toContain("skills lock");
		expect(helpRes.stderr).toContain("skills verify");
	});
});

describe("skills rollback records the ops change (r62 F8)", () => {
	test("a successful CLI rollback appends a skill-rollback line; a failed one records nothing", () => {
		const home = makeHome("jabbu-skills-rollback-ops-");
		const skillsDir = mkdtempSync(join(tmpdir(), "jabbu-skills-rollback-ops-skills-"));
		try {
			const skill = join(skillsDir, "demo");
			mkdirSync(skill, { recursive: true });
			writeFileSync(join(skill, "SKILL.md"), "v1");
			backupSkillRevision(skill, Date.UTC(2026, 11, 7, 3, 0, 0));
			writeFileSync(join(skill, "SKILL.md"), "v2");
			const env = { JABBU_TEST_HOOKS: "1", JABBU_SKILLS_DIR: skillsDir, JABBU_HOME: home.dir };
			const ok = captureOutput(() => skillsCommand(["rollback", "demo"], env));
			expect(ok.code).toBe(0);
			expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toBe("v1");
			const ledger = join(home.dir, "workspace", "experiments.md");
			expect(readFileSync(ledger, "utf8")).toContain("스킬 복원 `demo`");
			// A rollback with no saved revision fails and records nothing more.
			const bare = join(skillsDir, "bare");
			mkdirSync(bare, { recursive: true });
			writeFileSync(join(bare, "SKILL.md"), "only");
			const failed = captureOutput(() => skillsCommand(["rollback", "bare"], env));
			expect(failed.code).toBe(1);
			expect(
				readFileSync(ledger, "utf8")
					.split("\n")
					.filter((line) => line.includes("스킬 복원")),
			).toHaveLength(1);
		} finally {
			home.remove();
			rmSync(skillsDir, { recursive: true, force: true });
		}
	});
});
