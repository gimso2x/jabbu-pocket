// Historical attachments: a past turn's `[첨부: <disk path or URL> (<mime>)]` note is reduced to the file name before it
// is replayed into a later prompt, so a file from an earlier message cannot be opened or described as this message's
// attachment. Independent implementation of the gajae-way attachment-scope design (roadmap #1221 UP-02).

/** What every washed note says instead of the handle: the file came from an earlier message. */
export const HISTORICAL_ATTACHMENT_MARK = "과거 첨부; 현재 메시지 첨부 아님";

/** One attachment note (`src/channel/attachments.ts` writes `[첨부: <dest> (<mime>)]`); never spans a line. */
const ATTACHMENT_NOTE = /\[첨부:\s*([^\]\n]*)\]/g;
/** The trailing ` (<mime>)` of a note body. */
const MIME_TAIL = /\s*\(([^()\n]{1,120})\)\s*$/;
/** Scheme and authority of a URL handle, which a file name never carries. */
const URL_PREFIX = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i;
/** Query and fragment of a URL handle. */
const URL_SUFFIX = /[?#][\s\S]*$/;

/** The last path segment of a disk path or URL handle (`/a/b/c.txt` and `https://h/b/c.txt?x=1` both give `c.txt`). */
function fileNameOf(handle: string): string {
	const path = handle.replace(URL_PREFIX, "").replace(URL_SUFFIX, "");
	const parts = path.split(/[\\/]/).filter((part) => part !== "");
	return parts.at(-1) ?? "";
}

/**
 * `text` with every attachment note reduced to its file name and mime and marked as an earlier message's attachment;
 * the disk path or URL is gone. Idempotent: a washed note is left as it is, and text without a note is returned as is.
 */
export function redactHistoricalAttachments(text: string): string {
	return text.replace(ATTACHMENT_NOTE, (whole, body: string) => {
		const inner = body.trim();
		if (inner.endsWith(HISTORICAL_ATTACHMENT_MARK)) return whole;
		const mime = MIME_TAIL.exec(inner);
		const name = fileNameOf((mime === null ? inner : inner.slice(0, mime.index)).trim());
		// A note with neither a name nor a mime carries no handle to lose: leave it be rather than mark an empty note.
		if (name === "" && (mime === null || mime[1] === undefined)) return whole;
		const kept = [name, mime === null ? "" : `(${mime[1]})`].filter((part) => part !== "").join(" ");
		return `[첨부: ${kept} - ${HISTORICAL_ATTACHMENT_MARK}]`;
	});
}
