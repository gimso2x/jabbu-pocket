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
 * ago move, byte for byte, to `experiments-archive.md` next to it. Entries without a settled verdict (none, 보류, 대기)
 * age from the date in their id and carry a ` (판정 없음)` mark in the archive copy only. Nothing newer is moved to hit
 * the cap: a ledger still over it is reported (`overCap`), not trimmed further.
 */

export const EXPERIMENTS_CAP_BYTES = 102_400;
export const EXPERIMENTS_KEEP_DAYS = 30;
const ARCHIVE_HEAD = "# 실험 장부 보관(오래된 항목)\n";
const UNJUDGED_MARK = " (판정 없음)";

export type ExperimentVerdict = "효과" | "미달" | "반증" | "보류" | "대기" | "none";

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
const VERDICT_RE = /^(효과|미달|반증|보류|대기)/;
const SETTLED = new Set<ExperimentVerdict>(["효과", "미달", "반증"]);

function parseEntry(raw: string, start: number, head: RegExpMatchArray): ExperimentEntry {
	let verdict: ExperimentVerdict = "none";
	let settledOn = `${head[2]}-${head[3]}-${head[4]}`;
	const value = /^- 판정(?!일)[ \t]*:?[ \t]*(.*)$/m.exec(raw)?.[1];
	const word = value === undefined ? null : VERDICT_RE.exec(value);
	if (value !== undefined && word !== null) {
		verdict = word[1] as ExperimentVerdict;
		const day = /\((\d{4}-\d{2}-\d{2})\)/.exec(value);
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

/** Splits at `## E-<YYYYMMDD>-<NN>` lines; the text before the first one is `head`, untouched. */
export function splitExperiments(text: string): { head: string; entries: ExperimentEntry[] } {
	const starts: { at: number; match: RegExpMatchArray }[] = [];
	const ends: number[] = [];
	let offset = 0;
	for (const line of text.split(/(?<=\n)/)) {
		if (line.startsWith("## ")) {
			const match = ENTRY_RE.exec(line);
			if (match !== null) starts.push({ at: offset, match });
			ends.push(offset);
		}
		offset += line.length;
	}
	const entries = starts.map(({ at, match }) => {
		const end = ends.find((e) => e > at) ?? text.length;
		return parseEntry(text.slice(at, end), at, match);
	});
	return { head: text.slice(0, starts[0]?.at ?? text.length), entries };
}

export interface RotationOptions {
	capBytes?: number;
	keepDays?: number;
}

/** Pure plan: which ids to move, what stays, and whether the kept part is still over the cap. */
export function planRotation(
	text: string,
	now: number,
	tz: string,
	opts: RotationOptions = {},
): { moveIds: string[]; keptBytes: number; overCap: boolean } {
	const cap = opts.capBytes ?? EXPERIMENTS_CAP_BYTES;
	const keepDays = opts.keepDays ?? EXPERIMENTS_KEEP_DAYS;
	const size = Buffer.byteLength(text);
	if (size <= cap) return { moveIds: [], keptBytes: size, overCap: false };
	const today = Date.parse(`${dateIn(now, tz)}T00:00:00Z`);
	const moved = splitExperiments(text).entries.filter(
		(e) => (today - Date.parse(`${e.settledOn}T00:00:00Z`)) / DAY_MS > keepDays,
	);
	const keptBytes = size - moved.reduce((sum, e) => sum + e.bytes, 0);
	return { moveIds: moved.map((e) => e.id), keptBytes, overCap: keptBytes > cap };
}

export interface RotateDeps {
	path: string;
	archivePath: string;
	now: number;
	timeZone: string;
	capBytes?: number;
	keepDays?: number;
	/** Test seam: runs after the new ledger is written to its temp file, before the conflict check and rename. */
	beforeSwap?: () => void;
	/** Test seam: runs after the conflict check, immediately before the rename — simulates a write landing in the
	 * post-check window. */
	afterCheck?: () => void;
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
 * Archive first (ids already there are skipped, so a run that died between the two writes finishes cleanly), then
 * the ledger is rewritten atomically. Both writes are fsynced (file bytes, plus a best-effort directory fsync so
 * the renames are durable), so the archive-first ordering survives a power loss, not just a process death. The
 * rewrite is abandoned when the ledger's content moved since it was read; a write that lands on the old file
 * between that check and the rename has its appended tail restored onto the new ledger.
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
	const plan = planRotation(text, deps.now, deps.timeZone, { capBytes: cap, keepDays: deps.keepDays });
	if (plan.moveIds.length === 0) return { status: "idle", moved: 0, keptBytes: plan.keptBytes, overCap: plan.overCap };

	const ids = new Set(plan.moveIds);
	const moving = splitExperiments(text).entries.filter((e) => ids.has(e.id));
	const archive = existsSync(deps.archivePath) ? readFileSync(deps.archivePath, "utf8") : ARCHIVE_HEAD;
	const have = new Set([...archive.matchAll(/^## E-(\d{8}-\d+)/gm)].map((m) => m[1]));
	const added = moving.filter((e) => !have.has(e.id)).map(markUnjudged);
	const mode = before.mode & 0o777;
	if (added.length > 0) {
		writeFileAtomic(deps.archivePath, `${archive}${archive.endsWith("\n") ? "" : "\n"}${added.join("")}`, {
			mode,
			fsync: true,
		});
		fsyncDirOf(deps.archivePath);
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
				if (readFileSync(deps.path, "utf8") !== text) throw new RotateConflict();
				deps.afterCheck?.();
			},
		});
	} catch (error) {
		if (error instanceof RotateConflict) {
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
	// the appended tail (bytes past what was read) onto the new ledger.
	const after = fstatSync(fd);
	if (after.size > before.size) {
		const tail = Buffer.alloc(after.size - before.size);
		let read = 0;
		while (read < tail.length) read += readSync(fd, tail, read, tail.length - read, before.size + read);
		appendFileSync(deps.path, tail);
	}
	const keptBytes = statSync(deps.path).size;
	return { status: "rotated", moved: moving.length, keptBytes, overCap: keptBytes > cap };
}
