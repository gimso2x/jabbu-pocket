import { lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { PRIVATE_DURABLE, writeFileAtomic } from "../atomic-write";
import { unfrozenAtPath, unfrozenFromPath } from "./freeze-stamps";
import { readRegularText } from "./stamp";

export { FreezeLiftClock, readUnfrozenAt, readUnfrozenFrom, unfrozenAtPath } from "./freeze-stamps";

/** `<home>/FROZEN`: while it exists the bot takes no autonomous action; owner conversation turns stay allowed. */
export interface FreezeState {
	/** ISO instant the freeze was set. */
	since: string;
	reason: string;
	/** Who set it: `cli` for `jabbu-pocket freeze`. */
	by: string;
}

/** A frozen daemon re-reads the file at most this often, so a CLI freeze lands within a few seconds. */
export const FREEZE_CACHE_MS = 2_000;

const MAX_REASON_CHARS = 200;

export function freezePath(homeDir: string): string {
	return join(homeDir, "FROZEN");
}

/** A hand-edited FROZEN must not break the one-line gate output: whitespace and control characters collapse. */
const oneLine = (value: string): string => value.replace(/[\s\p{Cc}]+/gu, " ").trim();
const oneToken = (value: string): string => value.replace(/[\s\p{Cc}]+/gu, "_");

/**
 * The freeze state of a home; `undefined` when not frozen. A FROZEN file that cannot be inspected or parsed still means
 * frozen (fail closed): only ENOENT means absent.
 */
export function readFreeze(homeDir: string): FreezeState | undefined {
	const path = freezePath(homeDir);
	try {
		lstatSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		return { since: "unknown", reason: "FROZEN unreadable", by: "unknown" };
	}
	try {
		const raw = JSON.parse(readRegularText(path)) as Partial<FreezeState>;
		return {
			since: typeof raw.since === "string" ? oneToken(raw.since) : "unknown",
			reason: typeof raw.reason === "string" ? oneLine(raw.reason).slice(0, MAX_REASON_CHARS) : "",
			by: typeof raw.by === "string" ? oneToken(raw.by) : "unknown",
		};
	} catch {
		return { since: "unknown", reason: "FROZEN unreadable", by: "unknown" };
	}
}

/** Writes FROZEN (0600, atomic). An existing freeze keeps its original `since`; the reason is replaced. */
export function writeFreeze(homeDir: string, input: { reason?: string; by: string; now: number }): FreezeState {
	const existing = readFreeze(homeDir);
	const state: FreezeState = {
		since: existing !== undefined && existing.since !== "unknown" ? existing.since : new Date(input.now).toISOString(),
		reason: (input.reason ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_REASON_CHARS),
		by: input.by,
	};
	const path = freezePath(homeDir);
	// Renaming over a FROZEN directory fails; removing it first would open an unfrozen window. Name the fix instead.
	if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true) {
		throw new Error(`${path}: FROZEN is not a regular file; run \`jabbu-pocket unfreeze\` first`);
	}
	// A fresh random temp name each time (`writeFileAtomic`): a link or FIFO left at a predictable name is never opened.
	// The legacy fixed temp name is still cleaned up: a FIFO there unlinks without opening, a directory is the owner's to clear.
	const legacyTmp = `${path}.tmp`;
	const legacyKind = lstatSync(legacyTmp, { throwIfNoEntry: false });
	if (legacyKind?.isDirectory() === true)
		throw new Error(`${legacyTmp}: FROZEN.tmp is not a regular file; remove it first`);
	if (legacyKind !== undefined && !legacyKind.isFile()) rmSync(legacyTmp);
	writeFileAtomic(path, `${JSON.stringify(state)}\n`, PRIVATE_DURABLE);
	return state;
}

/**
 * Removes FROZEN (a directory too); true when a freeze was in place. Lifting one stamps `unfrozen-at` (the lift
 * instant) and `unfrozen-from` (the freeze's start, the lower bound of the unfreeze grace) first, so no reader
 * sees neither; a removal that fails puts the previous stamps back, so a freeze still in place is never stamped lifted.
 * An unreadable FROZEN has no start to stamp, so its lift clears a stale `unfrozen-from` instead.
 */
export function clearFreeze(homeDir: string, now: number = Date.now()): boolean {
	const path = freezePath(homeDir);
	const was = lstatSync(path, { throwIfNoEntry: false }) !== undefined;
	if (!was) return false;
	// The freeze's start is read before FROZEN is gone.
	const sinceMs = Date.parse(readFreeze(homeDir)?.since ?? "");
	const stampPath = unfrozenAtPath(homeDir);
	const fromPath = unfrozenFromPath(homeDir);
	// Opening a FIFO for writing blocks for good; refuse symlinks and non-regular files before touching anything so FROZEN stays.
	for (const stamp of [stampPath, fromPath]) {
		const kind = lstatSync(stamp, { throwIfNoEntry: false });
		if (kind !== undefined && !kind.isFile() && !kind.isDirectory()) {
			throw Object.assign(new Error(`${stamp} is not a regular file`), { code: "EINVAL", path: stamp });
		}
	}
	let previous: string | undefined;
	let previousFrom: string | undefined;
	try {
		previous = readRegularText(stampPath);
	} catch {
		previous = undefined;
	}
	try {
		previousFrom = readRegularText(fromPath);
	} catch {
		previousFrom = undefined;
	}
	writeFileAtomic(stampPath, `${new Date(now).toISOString()}\n`, PRIVATE_DURABLE);
	if (Number.isNaN(sinceMs)) {
		if (lstatSync(fromPath, { throwIfNoEntry: false })?.isFile() === true) rmSync(fromPath, { force: true });
	} else writeFileAtomic(fromPath, `${new Date(sinceMs).toISOString()}\n`, PRIVATE_DURABLE);
	try {
		rmSync(path, { recursive: true, force: true });
	} catch (error) {
		if (previous === undefined) rmSync(stampPath, { force: true });
		else writeFileAtomic(stampPath, previous, PRIVATE_DURABLE);
		if (previousFrom === undefined) {
			if (lstatSync(fromPath, { throwIfNoEntry: false })?.isFile() === true) rmSync(fromPath, { force: true });
		} else writeFileAtomic(fromPath, previousFrom, PRIVATE_DURABLE);
		throw error;
	}
	return true;
}

/** Cached `readFreeze` for hot paths (a monitor tick, every dispatch call); refreshes after `FREEZE_CACHE_MS`. */
export function createFreezeProbe(
	homeDir: string,
	now: () => number = Date.now,
	cacheMs: number = FREEZE_CACHE_MS,
): () => FreezeState | undefined {
	let checkedAt = Number.NEGATIVE_INFINITY;
	let state: FreezeState | undefined;
	return () => {
		const at = now();
		if (at - checkedAt >= cacheMs || at < checkedAt) {
			state = readFreeze(homeDir);
			checkedAt = at;
		}
		return state;
	};
}

export function frozenMessage(state: FreezeState): string {
	return `동결 중입니다(${state.since}${state.reason === "" ? "" : `, 사유: ${state.reason}`}). 원격 위임·모니터·작업 레인은 멈춰 있고, 오너가 \`jabbu-pocket unfreeze\`로 풀어야 합니다.`;
}
