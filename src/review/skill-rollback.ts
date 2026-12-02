import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeExclusiveNoFollow, writeFileAtomic } from "../ops/atomic-write";
import { assertSafeSkillPath, stageTempPath, withSkillLock } from "./skill-io";

/** Revisions of one skill live at `<skills>/<name>/revisions/<install-time>.md` — so no skill may be named `revisions`, or the lock scan (which skips that directory) could never see it. */
export const SKILL_REVISIONS_DIR = "revisions";

/** `<stamp>.md` or `<stamp>-<n>.md` (a second revision in the same millisecond) as `[stamp, n]`. */
function revisionOrder(name: string): [string, number] {
	const match = /^(.*?)(?:-(\d+))?\.md$/.exec(name);
	return [match?.[1] ?? name, match?.[2] === undefined ? 1 : Number(match[2])];
}

/** Revision files of a skill, newest first (timestamp, then the same-millisecond counter); empty when there are none. */
export function listSkillRevisions(dir: string): string[] {
	try {
		return readdirSync(join(dir, SKILL_REVISIONS_DIR))
			.filter((name) => name.endsWith(".md"))
			.sort((a, b) => {
				const [stampA, nA] = revisionOrder(a);
				const [stampB, nB] = revisionOrder(b);
				return stampA < stampB ? 1 : stampA > stampB ? -1 : nB - nA;
			})
			.map((name) => join(dir, SKILL_REVISIONS_DIR, name));
	} catch {
		return [];
	}
}

/**
 * Stale `*.rollback-tmp` files left by a rollback killed between its two renames. The staged files live next to
 * their targets — the slot temp in `revisions/`, the current temp at the skill root — so both directories are
 * swept. A temp whose bytes match the current file or the newest revision is a redundant copy and is deleted; any
 * other temp holds the only copy of a revision the swap lost, so it is promoted into `revisions/` as a recovered
 * revision (newest by stamp, so the rollback below applies it) instead of being deleted. Symlinks are never
 * followed: a planted link is removed as a link, and only regular files are read.
 */
function sweepRollbackTemps(dir: string, current: string, newest: string | undefined): void {
	let newestBytes: Buffer | undefined;
	try {
		if (
			newest !== undefined &&
			assertSafeSkillPath(newest, "rollback-sweep", { requireFile: true, checkHardLink: true })
		)
			newestBytes = readFileSync(newest);
	} catch {
		newestBytes = undefined;
	}
	const currentBytes = readFileSync(current);
	const stamp = new Date(Date.now()).toISOString().replace(/[:.]/g, "-");
	let n = 0;
	for (const scanDir of [dir, join(dir, SKILL_REVISIONS_DIR)]) {
		let entries: string[];
		try {
			entries = readdirSync(scanDir);
		} catch {
			continue;
		}
		for (const name of entries) {
			if (!name.endsWith(".rollback-tmp")) continue;
			const path = join(scanDir, name);
			let isLink = false;
			let isFile = false;
			try {
				const st = lstatSync(path);
				isLink = st.isSymbolicLink();
				isFile = st.isFile();
			} catch {
				continue;
			}
			if (isLink) {
				rmSync(path, { force: true });
				continue;
			}
			if (!isFile) continue;
			let bytes: Buffer;
			try {
				bytes = readFileSync(path);
			} catch {
				continue;
			}
			if (bytes.equals(currentBytes) || (newestBytes !== undefined && bytes.equals(newestBytes))) {
				rmSync(path, { force: true });
				continue;
			}
			n += 1;
			try {
				mkdirSync(join(dir, SKILL_REVISIONS_DIR), { recursive: true, mode: 0o700 });
				writeExclusiveNoFollow(
					join(dir, SKILL_REVISIONS_DIR, n === 1 ? `${stamp}-recovered.md` : `${stamp}-recovered-${n}.md`),
					bytes,
					{ mode: 0o600 },
				);
				rmSync(path, { force: true });
			} catch {
				// A name collision (two sweeps in one millisecond) leaves the orphan for the next rollback.
			}
		}
	}
}

/** Rolls the skill back to its newest revision (`jabbu-pocket skills rollback`). The swap keeps today's content in
 * the revision slot, so running it again restores it: an approved patch stays reversible both ways. A rollback
 * killed between the swap's two renames leaves a stale `*.rollback-tmp` file holding the only copy of the previous
 * revision; the next rollback recovers it into `revisions/` first. A rollback whose newest revision already equals
 * the current file is refused instead of reported as a success. */
export function rollbackSkill(dir: string): string {
	return withSkillLock(dir, () => {
		const current = join(dir, "SKILL.md");
		const revisions = join(dir, SKILL_REVISIONS_DIR);
		assertSafeSkillPath(dir, "rollback", { requireDir: true });
		if (!assertSafeSkillPath(current, "rollback", { requireFile: true, checkHardLink: true }))
			throw new Error(`skill not installed: ${dir}`);
		assertSafeSkillPath(revisions, "rollback", { requireDir: true });
		sweepRollbackTemps(dir, current, listSkillRevisions(dir)[0]);
		const newest = listSkillRevisions(dir)[0];
		if (newest === undefined) throw new Error(`no saved revision for ${dir}`);
		assertSafeSkillPath(newest, "rollback", { requireFile: true, checkHardLink: true });
		const outgoing = readFileSync(current);
		const previous = readFileSync(newest);
		if (previous.equals(outgoing)) throw new Error(`rollback refused: ${dir} is already at its newest revision`);
		const currentMode = lstatSync(current).mode & 0o777;
		const slotMode = lstatSync(newest).mode & 0o777;
		// Random exclusive temp files prevent pre-planted symlinks or concurrent writes from redirecting I/O outside `dir`.
		const stagedSlot = stageTempPath(newest, "rollback-tmp");
		const stagedCurrent = stageTempPath(current, "rollback-tmp");
		try {
			writeExclusiveNoFollow(stagedSlot, outgoing, { mode: slotMode });
			writeExclusiveNoFollow(stagedCurrent, previous, { mode: currentMode });
			renameSync(stagedSlot, newest); // atomic-ok: 임시 파일을 리비전 슬롯으로 옮기는 두 단계 교체의 첫 rename
		} catch (error) {
			rmSync(stagedSlot, { force: true });
			rmSync(stagedCurrent, { force: true });
			throw error;
		}
		try {
			renameSync(stagedCurrent, current); // atomic-ok: 위 슬롯 교체에 이어지는 두 번째 rename(둘을 한 파일 쓰기로 못 합친다)
		} catch (error) {
			// The slot already holds today's content: put the old revision back atomically so nothing is lost.
			writeFileAtomic(newest, previous, { mode: slotMode });
			rmSync(stagedCurrent, { force: true });
			throw error;
		}
		return newest;
	});
}
