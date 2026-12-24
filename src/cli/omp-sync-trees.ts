import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { SKILL_REVISIONS_DIR } from "../review/skill-io";
import { createWalkBudget, type SyncWalkBudget } from "./omp-sync-partial";

/**
 * Whether the owner's skill tree `src` differs from the profile copy `dst` anywhere: entry sets plus file contents
 * and modes, in either direction. `revisions/` is profile-owned and ignored on both sides. A broken source link
 * counts as differing: mirror() warns about it and leaves the profile entry alone.
 */
export function skillTreesDiffer(
	src: string,
	dst: string,
	budget: SyncWalkBudget = createWalkBudget(),
	depth = 0,
): boolean {
	budget.step(src, depth);
	const s = lstatSync(src, { throwIfNoEntry: false });
	const d = lstatSync(dst, { throwIfNoEntry: false });
	if (s === undefined || d === undefined) return s !== d;
	if (s.isSymbolicLink() || d.isSymbolicLink()) {
		if (!s.isSymbolicLink() || !d.isSymbolicLink()) return true;
		let real: string;
		try {
			real = realpathSync(src);
		} catch {
			return true;
		}
		return readlinkSync(dst) !== real;
	}
	if (s.isDirectory() || d.isDirectory()) {
		if (!s.isDirectory() || !d.isDirectory()) return true;
		const names = new Set(readdirSync(src));
		for (const name of readdirSync(dst)) names.add(name);
		for (const name of names) {
			if (name === SKILL_REVISIONS_DIR) continue;
			if (skillTreesDiffer(join(src, name), join(dst, name), budget, depth + 1)) return true;
		}
		return false;
	}
	if (!s.isFile() || !d.isFile()) return true;
	return (s.mode & 0o777) !== (d.mode & 0o777) || s.size !== d.size || !readFileSync(src).equals(readFileSync(dst));
}
