import {
	appendFileSync,
	closeSync,
	existsSync,
	fstatSync,
	fsyncSync,
	openSync,
	readFileSync,
	readSync,
	statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../atomic-write";
import { dateIn } from "./candidates";
import { DAY_MS } from "./ledger";

/**
 * Size management of the experiments ledger (`experiments.md`): over `capBytes`, entries settled more than `keepDays`
 * ago move, byte for byte, to an archive next to it; with `archiveSettled`, settled entries (효과·미달·반증·보류(종결))
 * also move `EXPERIMENTS_SETTLED_KEEP_DAYS` after their verdict, under the cap too, so the ledger keeps only live
 * experiments. Entries without a settled verdict (none, 보류, 대기) age from the date in their id and carry a
 * ` (판정 없음)` mark in the archive copy only. Nothing newer is moved to hit the cap: a ledger still over it is
 * reported (`overCap`), not trimmed further.
 */

export const EXPERIMENTS_CAP_BYTES = 102_400;
export const EXPERIMENTS_KEEP_DAYS = 30;
/** With `archiveSettled`, a settled entry stays this long after its verdict date, then moves even under the cap. */
export const EXPERIMENTS_SETTLED_KEEP_DAYS = 7;
const ARCHIVE_HEAD = "# 실험 장부 보관(오래된 항목)\n";
const UNJUDGED_MARK = " (판정 없음)";

export type ExperimentVerdict = "효과" | "미달" | "반증" | "보류(종결)" | "보류" | "대기" | "none";

export interface ExperimentEntry {
	id: string;
	bytes: number;
	verdict: ExperimentVerdict;
	/** `YYYY-MM-DD` the entry ages from. */
	settledOn: string;
	/** The entry's text as stored, from its `## ` line up to the next `## ` line. */
	raw: string;
	start: number;
	end: number;
}

const ENTRY_RE = /^## E-((\d{4})(\d{2})(\d{2})-\d+)/;
const VERDICT_RE = /^(효과|미달|반증|보류|대기)(?=$|[\s(:])/;
const SETTLED = new Set<ExperimentVerdict>(["효과", "미달", "반증", "보류(종결)"]);
const VERDICT_LINE_RE = /^- 판정(?!일)[ \t]*:?[ \t]*\S/m;

function parseEntry(raw: string, start: number, head: RegExpMatchArray): ExperimentEntry {
	let verdict: ExperimentVerdict = "none";
	let settledOn = `${head[2]}-${head[3]}-${head[4]}`;
	const value = /^- 판정(?!일)[ \t]*:?[ \t]*(.*)$/m.exec(raw)?.[1];
	const word = value === undefined ? null : VERDICT_RE.exec(value);
	if (value !== undefined && word !== null) {
		const base = word[1] as ExperimentVerdict;
		verdict = base === "보류" && /종결/.test(value) ? "보류(종결)" : base;
		const day = /(\d{4}-\d{2}-\d{2})/.exec(value);
		if (SETTLED.has(verdict) && day !== null) settledOn = day[1] as string;
	}
	return {
		id: head[1] as string,
		bytes: Buffer.byteLength(raw),
		verdict,
		settledOn,
		raw,
		start,
		end: start + raw.length,
	};
}

/**
 * Splits at `## E-<YYYYMMDD>-<NN>` lines outside fenced code blocks; the text before the first one is `head`,
 * untouched. A `## ` line that is not an entry heading (a subsection inside an entry) stays in the entry, so a
 * verdict written after it is still the entry's verdict — but after the last entry it opens a trailing non-entry
 * section (the ops log), which is no entry's and stays in the ledger. The verdict that extends the last entry
 * must sit in the entry body or its first trailing subsection: a verdict-like line in a later trailing section
 * is that section's, not the entry's, so an unjudged last entry is never judged by the ops log's line.
 */
export function splitExperiments(text: string): { head: string; entries: ExperimentEntry[] } {
	const starts: { at: number; match: RegExpMatchArray }[] = [];
	const others: number[] = [];
	let offset = 0;
	let inFence = false;
	for (const line of text.split(/(?<=\n)/)) {
		const trimmed = line.trimStart();
		if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) inFence = !inFence;
		else if (!inFence && line.startsWith("## ")) {
			const match = ENTRY_RE.exec(line);
			if (match !== null) starts.push({ at: offset, match });
			else others.push(offset);
		}
		offset += line.length;
	}
	// The last entry's verdict line is searched only up to the second non-entry `## ` heading after it: the
	// entry body or its first trailing subsection may carry it, but a verdict-like line in a later trailing
	// section (the ops log) must not extend the entry past that section's heading. With no verdict line there
	// the entry is unjudged and ends at the first trailing heading — a verdict in a second subsection reads as
	// unjudged rather than risking the ops log's line judging the entry.
	const last = starts.at(-1)?.at ?? -1;
	const trailing = others.filter((at) => at > last);
	const verdictBound = trailing[1] ?? text.length;
	const lastVerdict = last < 0 ? null : VERDICT_LINE_RE.exec(text.slice(last, verdictBound));
	const tail =
		last < 0
			? text.length
			: (trailing.filter((at) => lastVerdict === null || last + lastVerdict.index < at)[0] ?? text.length);
	const entries = starts.map(({ at, match }, i) => parseEntry(text.slice(at, starts[i + 1]?.at ?? tail), at, match));
	return { head: text.slice(0, starts[0]?.at ?? text.length), entries };
}

export interface RotationOptions {
	capBytes?: number;
	keepDays?: number;
	/** Move settled entries older than `EXPERIMENTS_SETTLED_KEEP_DAYS` even when the ledger is under `capBytes`. */
	archiveSettled?: boolean;
}

/** Pure plan: which entries to move, what stays, and whether the kept part is still over the cap. `moving` carries
 * the exact entries selected (by age), so callers must not re-derive them by id — duplicate ids exist. */
export function planRotation(
	text: string,
	now: number,
	tz: string,
	opts: RotationOptions = {},
): { moveIds: string[]; moving: ExperimentEntry[]; keptBytes: number; overCap: boolean } {
	const cap = opts.capBytes ?? EXPERIMENTS_CAP_BYTES;
	const keepDays = opts.keepDays ?? EXPERIMENTS_KEEP_DAYS;
	const size = Buffer.byteLength(text);
	if (size <= cap && !opts.archiveSettled) return { moveIds: [], moving: [], keptBytes: size, overCap: false };
	const today = Date.parse(`${dateIn(now, tz)}T00:00:00Z`);
	const moved = splitExperiments(text).entries.filter((e) => {
		const age = (today - Date.parse(`${e.settledOn}T00:00:00Z`)) / DAY_MS;
		if (size > cap && age > keepDays) return true;
		return opts.archiveSettled === true && SETTLED.has(e.verdict) && age > EXPERIMENTS_SETTLED_KEEP_DAYS;
	});
	const keptBytes = size - moved.reduce((sum, e) => sum + e.bytes, 0);
	return { moveIds: moved.map((e) => e.id), moving: moved, keptBytes, overCap: keptBytes > cap };
}

export interface RotateDeps {
	path: string;
	archivePath: string;
	/** Optional per-entry archive destination (e.g. monthly `experiments-archive-YYYY-MM.md`). */
	archivePathFor?: (entry: ExperimentEntry) => string;
	now: number;
	timeZone: string;
	capBytes?: number;
	keepDays?: number;
	archiveSettled?: boolean;
	/** Test seam: runs after the new ledger is written to its temp file, before the conflict check and rename. */
	beforeSwap?: () => void;
	/** Test seam: runs after the conflict check, immediately before the rename — simulates a write landing in the
	 * post-check window. */
	afterCheck?: () => void;
	/** Called when a write in the post-check window rewrote the ledger (its prefix no longer matches what was
	 * read), so no tail was restored onto the new ledger. */
	onTailConflict?: () => void;
}

export interface RotateResult {
	/** `idle`: nothing to do (absent, under the cap, or nothing old enough); `conflict`: the ledger changed under us. */
	status: "idle" | "rotated" | "conflict";
	moved: number;
	keptBytes: number;
	overCap: boolean;
}

/** `experiments-archive.md` beside the ledger. */
export const archivePathOf = (workspaceDir: string): string => join(workspaceDir, "experiments-archive.md");

/** Monthly `experiments-archive-YYYY-MM.md` beside the ledger, keyed by `settledOn` month. */
export const monthlyArchivePathOf = (workspaceDir: string, settledOn: string): string =>
	join(workspaceDir, `experiments-archive-${settledOn.slice(0, 7)}.md`);

class RotateConflict extends Error {}

function markUnjudged(e: ExperimentEntry): string {
	const raw = e.raw.endsWith("\n") ? e.raw : `${e.raw}\n`;
	if (SETTLED.has(e.verdict)) return raw;
	const nl = raw.indexOf("\n");
	return `${raw.slice(0, nl)}${UNJUDGED_MARK}${raw.slice(nl)}`;
}

/** Best-effort fsync of the directory holding `path`, so the rename itself (not just the file bytes) reaches the
 * disk. A failure leaves the rename intact, so rotation still succeeds. */
function fsyncDirOf(path: string): void {
	const fd = openSync(dirname(path), "r");
	try {
		fsyncSync(fd);
	} catch {
		// Only the directory entry's durability is lost; the file bytes were fsynced before the rename.
	} finally {
		closeSync(fd);
	}
}

/** Reads exactly `size` bytes from `fd` at offset 0 — the inode as fstat'd, even if the path was replaced since. */
function readFd(fd: number, size: number): string {
	const buf = Buffer.alloc(size);
	let read = 0;
	while (read < size) read += readSync(fd, buf, read, size - read, read);
	return buf.toString("utf8");
}

/**
 * Archive first, then the ledger is rewritten atomically; the rewrite is abandoned when the ledger's content moved
 * since it was read. The archive is deduped on (id + content): an entry already archived byte-for-byte is skipped,
 * but if the ledger copy changed since (e.g. the owner edited it after a run died between the two writes) the
 * archived block is replaced with the new version instead of dropping the edit. The moved entries are the exact
 * ones the plan selected, not a re-filter by id, so a duplicate id never moves an entry the plan kept. Both writes
 * are fsynced (file bytes, plus a best-effort directory fsync so the renames are durable), so the archive-first
 * ordering survives a power loss, not just a process death; a write that lands on the old file between the check
 * and the rename has its appended tail restored onto the new ledger, but only when the bytes before it still equal
 * what was read (a true append) — a rewrite in that window restores nothing, so interior bytes of the rewritten
 * file never land on the new ledger as garbage, and the rewrite is reported via `onTailConflict`.
 */
export function rotateExperiments(deps: RotateDeps): RotateResult {
	const cap = deps.capBytes ?? EXPERIMENTS_CAP_BYTES;
	if (!existsSync(deps.path)) return { status: "idle", moved: 0, keptBytes: 0, overCap: false };
	// Held open across the rotation: after the ledger rename it still refers to the pre-rename inode, so a write
	// that landed on that inode in the post-check window can be detected and its tail restored.
	const fd = openSync(deps.path, "r");
	try {
		return rotateWithFd(deps, fd, cap);
	} finally {
		closeSync(fd);
	}
}

function rotateWithFd(deps: RotateDeps, fd: number, cap: number): RotateResult {
	const before = fstatSync(fd);
	const text = readFd(fd, before.size);
	const plan = planRotation(text, deps.now, deps.timeZone, {
		capBytes: cap,
		keepDays: deps.keepDays,
		archiveSettled: deps.archiveSettled,
	});
	if (plan.moveIds.length === 0) return { status: "idle", moved: 0, keptBytes: plan.keptBytes, overCap: plan.overCap };

	const moving = plan.moving;
	const mode = before.mode & 0o777;
	const targetOf = deps.archivePathFor ?? (() => deps.archivePath);
	const byTarget = new Map<string, ExperimentEntry[]>();
	for (const e of moving) {
		const target = targetOf(e);
		const list = byTarget.get(target);
		if (list === undefined) byTarget.set(target, [e]);
		else list.push(e);
	}
	for (const [target, group] of byTarget) {
		const archive = existsSync(target) ? readFileSync(target, "utf8") : ARCHIVE_HEAD;
		const archivedById = new Map<string, ExperimentEntry>();
		for (const a of splitExperiments(archive).entries) if (!archivedById.has(a.id)) archivedById.set(a.id, a);
		let nextArchive = archive;
		const replaced = new Set<number>();
		const replacements: { start: number; end: number; text: string }[] = [];
		const appended: string[] = [];
		for (const e of group) {
			const marked = markUnjudged(e);
			const old = archivedById.get(e.id);
			if (old === undefined) {
				appended.push(marked);
			} else if (old.raw !== marked && !replaced.has(old.start)) {
				replaced.add(old.start);
				replacements.push({ start: old.start, end: old.end, text: marked });
			}
		}
		for (const r of replacements.sort((a, b) => b.start - a.start))
			nextArchive = `${nextArchive.slice(0, r.start)}${r.text}${nextArchive.slice(r.end)}`;
		if (appended.length > 0)
			nextArchive = `${nextArchive}${nextArchive.endsWith("\n") ? "" : "\n"}${appended.join("")}`;
		if (appended.length > 0 || replacements.length > 0) {
			writeFileAtomic(target, nextArchive, { mode, fsync: true });
			fsyncDirOf(target);
		}
	}

	let kept = "";
	let at = 0;
	for (const e of moving) {
		kept += text.slice(at, e.start);
		at = e.end;
	}
	kept += text.slice(at);
	try {
		writeFileAtomic(deps.path, kept, {
			mode,
			fsync: true,
			beforeRename: () => {
				deps.beforeSwap?.();
				// Content, not size or mtime: a same-size rewrite with the mtime forged back still conflicts.
				if (readFileSync(deps.path, "utf8") !== text) throw new RotateConflict();
				deps.afterCheck?.();
			},
		});
	} catch (error) {
		if (error instanceof RotateConflict) {
			// The size the ledger has now (it moved): an honest answer to "still over the cap?".
			let current = before.size;
			try {
				current = statSync(deps.path).size;
			} catch {
				// The ledger vanished mid-conflict; report the size it had when read.
			}
			return { status: "conflict", moved: 0, keptBytes: current, overCap: current > cap };
		}
		throw error;
	}
	fsyncDirOf(deps.path);
	// A write that landed on the old inode between the check and the rename: the rename discarded it, so restore
	// the appended tail (bytes past what was read) onto the new ledger — but only a true append. A rewrite in the
	// window replaces interior bytes, so bytes past `before.size` are interior bytes of the rewritten file, not
	// an appended tail; restoring them would corrupt the new ledger. The prefix check tells them apart.
	const after = fstatSync(fd);
	if (after.size > before.size) {
		if (readFd(fd, before.size) === text) {
			const tail = Buffer.alloc(after.size - before.size);
			let read = 0;
			while (read < tail.length) read += readSync(fd, tail, read, tail.length - read, before.size + read);
			appendFileSync(deps.path, tail);
		} else {
			deps.onTailConflict?.();
		}
	}
	const keptBytes = statSync(deps.path).size;
	return { status: "rotated", moved: moving.length, keptBytes, overCap: keptBytes > cap };
}
