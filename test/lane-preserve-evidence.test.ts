import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preserveFileEvidence } from "../src/lanes/progress-evidence";

const root = mkdtempSync(join(tmpdir(), "jabbu-preserve-evidence-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const sha256Of = (text: string): string => createHash("sha256").update(text).digest("hex");

/** A worktree holding `a.txt` with the recorded hash, and an artifacts dir with a link/FIFO planted at the old fixed temp name. */
function rig(
	name: string,
	plant: "symlink" | "fifo" | "",
): {
	worktree: string;
	artifacts: string;
	sha256: string;
	sentinel: string;
} {
	const dir = join(root, name);
	const worktree = join(dir, "wt");
	const artifacts = join(dir, "artifacts");
	mkdirSync(worktree, { recursive: true });
	mkdirSync(artifacts, { recursive: true });
	const content = "evidence bytes\n";
	writeFileSync(join(worktree, "a.txt"), content);
	const sha256 = sha256Of(content);
	const sentinel = join(dir, "sentinel");
	writeFileSync(sentinel, "do not touch\n");
	if (plant === "symlink") symlinkSync(sentinel, join(artifacts, `${sha256}.tmp`));
	if (plant === "fifo") Bun.spawnSync(["mkfifo", join(artifacts, `${sha256}.tmp`)]);
	return { worktree, artifacts, sha256, sentinel };
}

describe("preserveFileEvidence temp staging (r45 F2)", () => {
	test("a symlink at the old fixed temp name is never followed: the sentinel stays, the artifact is a regular file", async () => {
		const { worktree, artifacts, sha256, sentinel } = rig("symlink", "symlink");
		const result = await preserveFileEvidence(worktree, artifacts, [{ file: "a.txt", sha256 }]);
		expect(readFileSync(sentinel, "utf8")).toBe("do not touch\n");
		const target = join(artifacts, sha256);
		expect(lstatSync(target).isSymbolicLink()).toBe(false);
		expect(lstatSync(target).isFile()).toBe(true);
		expect(readFileSync(target, "utf8")).toBe("evidence bytes\n");
		expect(result.problems).toEqual([]);
		expect(result.evidence).toEqual([{ file: "a.txt", sha256, preserved: true }]);
	});

	test("a FIFO at the old fixed temp name never blocks the copy", async () => {
		const { worktree, artifacts, sha256, sentinel } = rig("fifo", "fifo");
		const result = await Promise.race([
			preserveFileEvidence(worktree, artifacts, [{ file: "a.txt", sha256 }]),
			// sleep-ok: bounded wait proving preserveFileEvidence never opens the planted FIFO (a regression hangs here instead of passing)
			Bun.sleep(5000).then(() => {
				throw new Error("preserveFileEvidence blocked on the planted FIFO");
			}),
		]);
		expect(readFileSync(sentinel, "utf8")).toBe("do not touch\n");
		expect(readFileSync(join(artifacts, sha256), "utf8")).toBe("evidence bytes\n");
		expect(result.problems).toEqual([]);
	});
});
