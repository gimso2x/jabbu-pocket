import { randomUUID } from "node:crypto";
import { lstatSync, readlinkSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** Re-points an install symlink at `target` atomically: link at an unpredictable side name, then rename(2) over it. */
export const swapSymlink = (path: string, target: string): void => {
	// atomic-ok: an install-point re-point is a link swap via rename(2), not a state-file write
	const side = `${path}.swap-${randomUUID()}`;
	symlinkSync(target, side);
	try {
		renameSync(side, path);
	} catch (error) {
		rmSync(side, { force: true });
		throw error;
	}
};

/** Whether following `path`'s symlinks passes through `target` (a candidate naming the install point itself). */
export const passesThrough = (path: string, target: string): boolean => {
	let next = resolve(path);
	const resolvedTarget = resolve(target);
	for (let hop = 0; hop < 10; hop += 1) {
		if (next === resolvedTarget) return true;
		const st = lstatSync(next, { throwIfNoEntry: false });
		if (st === undefined || !st.isSymbolicLink()) return false;
		next = resolve(dirname(next), readlinkSync(next));
	}
	return false;
};

/** The install link's current target when it no longer points at `candidatePath`, else undefined. */
export const linkMovedFrom = (currentPath: string, candidatePath: string): string | undefined => {
	let target: string;
	try {
		target = readlinkSync(currentPath);
	} catch {
		return "(unreadable)";
	}
	const resolved = resolve(dirname(currentPath), target);
	return resolved === resolve(candidatePath) ? undefined : target;
};
