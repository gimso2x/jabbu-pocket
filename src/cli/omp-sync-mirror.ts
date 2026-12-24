/**
 * The tree-mirror engine behind `omp sync`, split out of `omp-sync.ts`: `mirror()` and the small helpers it (and
 * the rest of the sync) share. Moved verbatim so `omp-sync.ts` stays under its line cap.
 */
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	type Stats,
	statSync,
	symlinkSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { writeFileAtomic } from "../atomic-write";
import { assertSafeSkillPath, SKILL_REVISIONS_DIR } from "../review/skill-io";
import { createWalkBudget, type SyncContext, type SyncWalkBudget, SyncWalkLimitError } from "./omp-sync-partial";

/** Names never copied inside a mirrored tree: actual backup suffixes only (`.bak`, `.bak-1`, ...). Unanchored,
 * this also matched skill names such as `demo.bak` or `my.bakery-notes` and silently dropped whole skills. */
export const SKIPPED_NAME = /\.bak(-.*)?$/;

/** Whether a tree entry is left alone; `inSrc` is false for entries only the destination has. */
export type KeepEntry = (name: string, inSrc: boolean) => boolean;

export function lstatOrUndefined(path: string): Stats | undefined {
	return lstatSync(path, { throwIfNoEntry: false });
}

/**
 * Creates `path` (and any missing parents) as real directories, never following a symlink at any level: a symlinked
 * root would redirect every later copy and deletion under it. `mirror()` lstat-guards every level below its roots;
 * this is the same guard for the roots themselves.
 */
export function ensureRealDir(path: string): void {
	let current: string = sep;
	for (const part of resolve(path)
		.split(sep)
		.filter((segment) => segment !== "")) {
		current = join(current, part);
		const d = lstatOrUndefined(current);
		if (d?.isSymbolicLink()) throw new Error(`${current} is a symbolic link, refusing to sync through it`);
		if (d !== undefined && !d.isDirectory()) throw new Error(`${current} is not a directory`);
		if (d === undefined) mkdirSync(current, { mode: 0o700 });
	}
}

export function readLink(path: string): string | undefined {
	try {
		return readlinkSync(path);
	} catch {
		return undefined;
	}
}

function sameFile(a: string, b: string): boolean {
	const sa = statSync(a);
	const sb = statSync(b);
	return (sa.mode & 0o777) === (sb.mode & 0o777) && sa.size === sb.size && readFileSync(a).equals(readFileSync(b));
}

export function remove(path: string, rel: string, ctx: SyncContext): void {
	// The `removed` line is recorded only after `rmSync` returns: a failed removal used to be reported as applied
	// in the partial record (r52 F2) — the same record-after-write discipline as the config.yml copy (r40 F1).
	// A dry run deletes nothing, so it records the line as before.
	if (!ctx.dryRun) rmSync(path, { recursive: true, force: true });
	ctx.result.changed.push(`removed ${rel}`);
}

/** Walks `path` without mutating anything, enforcing `budget` before mirror/delete starts. */
export function checkTreeBudget(
	path: string,
	rel: string,
	budget: SyncWalkBudget,
	skipName?: (name: string) => boolean,
	depth = 0,
): void {
	const st = lstatOrUndefined(path);
	if (st === undefined) return;
	budget.step(rel, depth);
	if (st.isSymbolicLink() || !st.isDirectory()) return;
	let names: string[];
	try {
		names = readdirSync(path);
	} catch {
		// catch-ok: unreadable directories are reported by the main sync pass
		return;
	}
	for (const name of names) {
		if (skipName?.(name)) continue;
		checkTreeBudget(join(path, name), `${rel}/${name}`, budget, skipName, depth + 1);
	}
}

/** Copies one stashed entry (a whole dst-only subtree) into the stash dir, keeping its relative path. Symlinks are
 * re-created as links, never followed; a FIFO/socket/device has nothing to stash — the mirror drops it anyway. */
function copyStashEntry(from: string, to: string, budget: SyncWalkBudget, depth = 0): void {
	budget.step(from, depth);
	const st = lstatOrUndefined(from);
	if (st === undefined) return;
	if (st.isSymbolicLink()) {
		const target = readLink(from);
		if (target === undefined) return;
		mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
		symlinkSync(target, to);
		return;
	}
	if (st.isDirectory()) {
		mkdirSync(to, { mode: st.mode & 0o777 });
		for (const name of readdirSync(from)) {
			if (SKIPPED_NAME.test(name)) continue;
			copyStashEntry(join(from, name), join(to, name), budget, depth + 1);
		}
		return;
	}
	if (!st.isFile()) return;
	mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
	copyFileSync(from, to);
	chmodSync(to, st.mode & 0o777);
}

/**
 * Stashes the destination-only entries of one skill — the files a mirror without a snapshot is about to delete —
 * under its `revisions/deleted-<timestamp>/`, so the deletion stays reversible. Type-changed entries are stashed
 * too: a name the source holds as a file but the profile holds as a directory (or the other way round) has its
 * whole destination subtree deleted by the mirror, even though the name exists in the source (r52 F1). With a
 * snapshot the mirror preserves destination-only entries, so only the type-changed ones are stashed then
 * (`includeDstOnly: false`). The stash lives in a subdirectory, not as top-level `.md` files: `skills verify`
 * skips `revisions/` entirely, and `listSkillRevisions` only reads top-level `.md` files, so no rollback
 * candidate appears. Returns false when the stash cannot be taken, in which case the caller must not mirror: a
 * warning preserves no content, and the files are often the only copy of bot-side work. A symlinked destination
 * is removed as a link, not a tree, so there is nothing to stash.
 */
export function stashDeletedProfileOnly(
	src: string,
	dst: string,
	rel: string,
	ctx: SyncContext,
	options?: { includeDstOnly?: boolean },
): boolean {
	const d = lstatOrUndefined(dst);
	if (d === undefined || !d.isDirectory()) return true;
	// Destination-only entries (a whole dst-only subtree counts once) and type-changed entries: the mirror
	// deletes exactly these.
	const deleted: { from: string; rel: string }[] = [];
	const includeDstOnly = options?.includeDstOnly ?? true;
	const what = includeDstOnly ? "deleted profile-only" : "replaced profile";
	const budget = ctx.budget ?? createWalkBudget();
	const collect = (srcDir: string, dstDir: string, prefix: string, depth: number): void => {
		budget.step(prefix === "" ? rel : `${rel}/${prefix}`, depth);
		const srcNames = new Set(existsSync(srcDir) ? readdirSync(srcDir) : []);
		for (const name of readdirSync(dstDir)) {
			if (name === SKILL_REVISIONS_DIR || SKIPPED_NAME.test(name)) continue;
			if (srcNames.has(name)) {
				const s = join(srcDir, name);
				const t = join(dstDir, name);
				const sIsDir = lstatOrUndefined(s)?.isDirectory() === true;
				const tIsDir = lstatOrUndefined(t)?.isDirectory() === true;
				if (sIsDir && tIsDir) collect(s, t, prefix === "" ? name : `${prefix}/${name}`, depth + 1);
				else if (sIsDir !== tIsDir) deleted.push({ from: t, rel: prefix === "" ? name : `${prefix}/${name}` });
				continue;
			}
			if (includeDstOnly) deleted.push({ from: join(dstDir, name), rel: prefix === "" ? name : `${prefix}/${name}` });
		}
	};
	try {
		collect(src, dst, "", 0);
	} catch (error) {
		if (error instanceof SyncWalkLimitError) throw error;
		ctx.result.warnings.push(
			`${rel}: could not list ${what} files: ${error instanceof Error ? error.message : String(error)}; profile copy kept`,
		);
		return false;
	}
	if (deleted.length === 0) return true;
	let stashName: string | undefined;
	try {
		const revisions = join(dst, SKILL_REVISIONS_DIR);
		if (!assertSafeSkillPath(revisions, "stash deleted", { requireDir: true })) mkdirSync(revisions, { mode: 0o700 });
		const stamp = new Date(ctx.now()).toISOString().replace(/[:.]/g, "-");
		for (let n = 1; ; n += 1) {
			const candidate = n === 1 ? `deleted-${stamp}` : `deleted-${stamp}-${n}`;
			try {
				mkdirSync(join(revisions, candidate), { mode: 0o700 });
				stashName = candidate;
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}
		for (const entry of deleted)
			copyStashEntry(entry.from, join(dst, SKILL_REVISIONS_DIR, stashName, entry.rel), budget);
	} catch (error) {
		if (error instanceof SyncWalkLimitError) throw error;
		ctx.result.warnings.push(
			`${rel}: could not stash ${what} files before the mirror: ${error instanceof Error ? error.message : String(error)}; profile copy kept`,
		);
		return false;
	}
	ctx.result.warnings.push(
		`${rel}: stashed ${deleted.length} ${what} ${deleted.length === 1 ? "entry" : "entries"} into ${SKILL_REVISIONS_DIR}/${stashName}`,
	);
	return true;
}

/**
 * Makes `dst` the same as `src`: files by content and mode, directories entry by entry (profile-only entries removed),
 * symlinks re-created as absolute links to the source link's real path (a relative link breaks two levels deeper).
 * A broken source link is skipped with a warning and leaves the profile's entry alone. Entries `keep` names are left
 * alone in both directions (used for a managed skill's `revisions/`, which the profile owns); `keep` also sees
 * whether the name exists in `src`, so a caller can preserve profile-only entries.
 */
export function mirror(src: string, dst: string, rel: string, ctx: SyncContext, keep?: KeepEntry, depth = 0): void {
	if (ctx.budget === undefined) ctx.budget = createWalkBudget();
	const budget = ctx.budget;
	if (depth === 0 && ctx.preflightDone !== true) {
		const pre = budget.withFreshEntries();
		const skip = (name: string): boolean =>
			SKIPPED_NAME.test(name) || (keep?.(name, true) === true && keep(name, false) === true);
		checkTreeBudget(src, rel, pre, skip);
		checkTreeBudget(dst, rel, pre, skip);
	}
	budget.step(rel, depth);
	const s = lstatOrUndefined(src);
	const d = lstatOrUndefined(dst);
	if (s === undefined) {
		if (d !== undefined) remove(dst, rel, ctx);
		return;
	}
	if (s.isSymbolicLink()) {
		let real: string;
		try {
			real = realpathSync(src);
		} catch {
			ctx.result.warnings.push(`skipped broken link ${rel} -> ${readLink(src) ?? "?"}`);
			return;
		}
		if (d?.isSymbolicLink() && readLink(dst) === real) return;
		ctx.result.changed.push(`linked ${rel} -> ${real}`);
		if (ctx.dryRun) return;
		if (d !== undefined) rmSync(dst, { recursive: true, force: true });
		symlinkSync(real, dst);
		return;
	}
	if (s.isDirectory()) {
		if (d !== undefined && !d.isDirectory()) remove(dst, rel, ctx);
		const present = d?.isDirectory() === true;
		if (!present) {
			ctx.result.changed.push(`created ${rel}/`);
			if (!ctx.dryRun) mkdirSync(dst, { recursive: true, mode: s.mode & 0o777 });
		}
		const srcNames = new Set(readdirSync(src));
		const names = new Set(srcNames);
		if (present) for (const name of readdirSync(dst)) names.add(name);
		for (const name of [...names].sort()) {
			if (SKIPPED_NAME.test(name)) continue;
			if (keep?.(name, srcNames.has(name))) continue;
			mirror(join(src, name), join(dst, name), `${rel}/${name}`, ctx, keep, depth + 1);
		}
		return;
	}
	// A FIFO, socket or device is not a file the profile can hold: warn like a broken link instead of dropping it
	// silently, and leave any destination entry alone.
	if (!s.isFile()) {
		ctx.result.warnings.push(`skipped non-file entry ${rel}`);
		return;
	}
	if (d?.isFile() && sameFile(src, dst)) return;
	// A destination directory (or link) under a source file is deleted, so route through `remove()`: the
	// deletion is recorded as `removed <rel>` instead of being hidden behind the `copied` line (r52 F1). It
	// runs before the dry-run return so the dry run lists the removal too, like the real run.
	if (d !== undefined && !d.isFile()) remove(dst, rel, ctx);
	// Atomic like the install path: stage next to the destination and rename into place, so a failed copy
	// (killed process, full disk, unreadable source) leaves the old file intact instead of a torn live SKILL.md.
	// The `copied` line is recorded only after the rename succeeds.
	if (ctx.dryRun) {
		ctx.result.changed.push(`copied ${rel}`);
		return;
	}
	writeFileAtomic(dst, readFileSync(src), { mode: s.mode & 0o777 });
	ctx.result.changed.push(`copied ${rel}`);
}
