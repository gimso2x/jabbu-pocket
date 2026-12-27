import { readFileSync, statSync } from "node:fs";
import { attempt } from "../attempt";

/**
 * Shared k=v stamp plumbing: the sweep heartbeat (`ops/heartbeat.ts`) and the backup stamp (`ops/backup.ts`)
 * write and read the same `k=v k=v` one-liner format, so the parser lives here once.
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
export function readStampFields(path: string): StampFields | undefined {
	const text = attempt(
		() => readRegularText(path),
		() => undefined,
	);
	return text === undefined ? undefined : parseStampFields(text);
}

interface StampFields {
	fields: Map<string, string>;
	ts: Date;
}

/** The `key=value` fields of a stamp's text; undefined without a readable `ts`. */
export function parseStampFields(text: string): StampFields | undefined {
	const fields = new Map<string, string>();
	for (const part of text.trim().split(/\s+/)) {
		const eq = part.indexOf("=");
		if (eq > 0) fields.set(part.slice(0, eq), part.slice(eq + 1));
	}
	const ts = new Date(fields.get("ts") ?? Number.NaN);
	return Number.isNaN(ts.getTime()) ? undefined : { fields, ts };
}
