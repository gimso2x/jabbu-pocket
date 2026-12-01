import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";

/**
 * Shared k=v stamp plumbing: the sweep heartbeat (`daemon/heartbeat.ts`) and the backup stamp (`ops/backup.ts`)
 * write and read the same `k=v k=v` one-liner format, so the parser and the atomic 0600 write live here once.
 */

/** UTF-8 text of a regular file; throws for anything else, since opening a FIFO or an endless device blocks for good. */
export function readRegularText(path: string): string {
	if (!statSync(path).isFile()) throw new Error(`${path} is not a regular file`);
	return readFileSync(path, "utf8");
}

/**
 * Reads a `k=v k=v` stamp file: its fields plus the `ts=` field as a `Date`. `undefined` when the file is missing,
 * not a regular file, unreadable, or has no parseable `ts=`. The mtime is no stand-in: an empty or truncated stamp
 * would read as a sweep or backup that just succeeded (qa-l #12).
 */
export function readStampFields(path: string): { fields: Map<string, string>; ts: Date } | undefined {
	let text: string;
	try {
		text = readRegularText(path);
	} catch {
		return undefined;
	}
	const fields = new Map<string, string>();
	for (const part of text.trim().split(/\s+/)) {
		const eq = part.indexOf("=");
		if (eq > 0) fields.set(part.slice(0, eq), part.slice(eq + 1));
	}
	const ts = new Date(fields.get("ts") ?? Number.NaN);
	return Number.isNaN(ts.getTime()) ? undefined : { fields, ts };
}

/** Atomic 0600 write (temp + fsync + rename), so a half-written stamp is never observable; returns the final path. */
export function writeAtomic0600(path: string, content: string | Uint8Array): string {
	const tmp = `${path}.tmp-${crypto.randomUUID()}`;
	try {
		writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
		const fd = openSync(tmp, "r+");
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(tmp, path);
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
	return path;
}
