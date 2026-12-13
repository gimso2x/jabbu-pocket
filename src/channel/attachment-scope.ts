// Past-attachment hygiene: recall rows and cold-resume exchanges re-feed earlier turns' text into a later prompt, and
// that text still carries `[첨부: <경로> (<mime>)]` note lines. The path or URL inside is a live handle to a file on
// this disk or the platform CDN, and nothing in the replay says the note belongs to a past turn — so an old message
// can read as an attachment of the current one. `redactHistoricalAttachments` keeps the file name and the mime, drops
// the handle, and marks the note as past material. Running it twice changes nothing: a redacted note no longer
// matches the `[첨부: ` shape the matcher looks for.
//
// The same file identity also scopes where bytes live: `findExistingInboundFile` finds an earlier copy of a file
// under the inbound root, so a re-sent file is reused instead of downloaded again.
import { readdir, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

const NOTE = /\[첨부: ([^\]\n]+)\]/g;
/** A trailing ` (<mime>)` after one space; a handle itself may hold parens, so the leading space is part of the shape. */
const MIME_TAIL = /\s\([^()]*\)$/;

/** The tail a handle keeps: an http(s) URL loses its query and fragment, then the last path segment stays. */
function handleTail(handle: string): string {
	const bare = /^https?:\/\//i.test(handle) ? (handle.split(/[?#]/, 1)[0] ?? handle) : handle;
	const segments = bare.split("/").filter((part) => part !== "");
	return segments.at(-1) ?? handle;
}

/** One note redone: name and mime stay, the disk path or URL handle goes, and the note says it is past material. */
function redactNote(inner: string): string {
	const at = inner.search(MIME_TAIL);
	const mime = at === -1 ? undefined : inner.slice(at + 2, -1);
	const handle = (at === -1 ? inner : inner.slice(0, at)).trim();
	const name = handleTail(handle);
	return mime === undefined
		? `[과거 첨부: ${name} — 현재 메시지 첨부 아님]`
		: `[과거 첨부: ${name} (${mime}) — 현재 메시지 첨부 아님]`;
}

/**
 * Every `[첨부: …]` note in `text` loses its file handle. Apply it to conversation history that is re-fed into a
 * prompt (recall blocks, cold-resume exchanges) — never to the current turn's own body, whose notes are live. The
 * failure notice (`[첨부 실패: …]`) holds no handle and is left alone.
 */
export function redactHistoricalAttachments(text: string): string {
	return text.replace(NOTE, (_note, inner: string) => redactNote(inner));
}

/**
 * The newest copy of a file named `<prefix>_<fileKey>.<ext>` anywhere under the inbound `root`, or undefined.
 * At most 1,000 matching copies are scanned; a reused copy keeps its mtime, so the 24h sweep still expires it on schedule.
 */
export async function findExistingInboundFile(
	root: string,
	fileKey: string,
	prefix: string,
): Promise<string | undefined> {
	let best: { path: string; mtimeMs: number } | undefined;
	// The cap bounds matches, not raw entries: it used to slice the whole listing first, so a newest copy
	// past the first 1,000 entries hid behind the slice and came back as a stale copy (or a re-download).
	const wanted = `${prefix}_${fileKey}.`;
	const matches = (await readdir(root, { recursive: true }).catch(() => [] as string[]))
		.filter((name) => {
			const base = basename(name);
			// `<dest>.tmp-<hex>` keeps the wanted prefix, but it is an interrupted download's partial bytes.
			return base.startsWith(wanted) && !base.includes(".tmp-");
		})
		.slice(0, 1000);
	for (const name of matches) {
		const path = join(root, name);
		const mtimeMs = await stat(path)
			.then((s) => (s.isFile() ? s.mtimeMs : -1))
			.catch(() => -1);
		if (mtimeMs > (best?.mtimeMs ?? -1)) best = { path, mtimeMs };
	}
	return best?.path;
}

/**
 * Removes `<destPath>.tmp-*` leftovers for one destination — bytes an interrupted download left behind. Only entries
 * older than 60 s go, so a concurrent sibling download of the same destination keeps its in-flight tmp.
 */
export async function removeStaleInboundTmp(destPath: string): Promise<void> {
	const dir = dirname(destPath);
	const prefix = `${basename(destPath)}.tmp-`;
	const now = Date.now();
	for (const name of await readdir(dir).catch(() => [] as string[])) {
		if (!name.startsWith(prefix)) continue;
		const path = join(dir, name);
		const age = await stat(path)
			.then((s) => now - s.mtimeMs)
			.catch(() => 0);
		if (age > 60_000) await rm(path, { force: true }).catch(() => undefined);
	}
}
