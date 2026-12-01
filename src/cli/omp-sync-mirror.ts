/**
 * The tree-mirror engine behind `omp sync`, split out of `omp-sync.ts`: `mirror()` and the small helpers it (and
 * the rest of the sync) share. Moved verbatim so `omp-sync.ts` stays under its line cap.
 */
import {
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
import { join } from "node:path";
import { writeAtomicNoFollow } from "../review/skill-io";
import type { SyncContext } from "./omp-sync-partial";

/** Names never copied inside a mirrored tree: actual backup suffixes only (`.bak`, `.bak-1`, ...). Unanchored,
 * this also matched skill names such as `demo.bak` or `my.bakery-notes` and silently dropped whole skills. */
export const SKIPPED_NAME = /\.bak(-.*)?$/;

/** Whether a tree entry is left alone; `inSrc` is false for entries only the destination has. */
export type KeepEntry = (name: string, inSrc: boolean) => boolean;

export function lstatOrUndefined(path: string): Stats | undefined {
	return lstatSync(path, { throwIfNoEntry: false });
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
	ctx.result.changed.push(`removed ${rel}`);
	if (!ctx.dryRun) rmSync(path, { recursive: true, force: true });
}

/**
 * Makes `dst` the same as `src`: files by content and mode, directories entry by entry (profile-only entries removed),
 * symlinks re-created as absolute links to the source link's real path (a relative link breaks two levels deeper).
 * A broken source link is skipped with a warning and leaves the profile's entry alone. Entries `keep` names are left
 * alone in both directions (used for a managed skill's `revisions/`, which the profile owns); `keep` also sees
 * whether the name exists in `src`, so a caller can preserve profile-only entries.
 */
export function mirror(src: string, dst: string, rel: string, ctx: SyncContext, keep?: KeepEntry): void {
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
			mirror(join(src, name), join(dst, name), `${rel}/${name}`, ctx, keep);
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
	// Atomic like the install path: stage next to the destination and rename into place, so a failed copy
	// (killed process, full disk, unreadable source) leaves the old file intact instead of a torn live SKILL.md.
	// The `copied` line is recorded only after the rename succeeds.
	if (ctx.dryRun) {
		ctx.result.changed.push(`copied ${rel}`);
		return;
	}
	if (d !== undefined && !d.isFile()) rmSync(dst, { recursive: true, force: true });
	writeAtomicNoFollow(dst, readFileSync(src), s.mode & 0o777);
	ctx.result.changed.push(`copied ${rel}`);
}
