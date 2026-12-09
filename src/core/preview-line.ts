import { redact, secretIndexGeneration } from "../redact";
import { INJECTION_WARNING_HEAD } from "../safety/injection";
import { QUOTED_HEADER } from "./normalize";
import { extractPeerPreview } from "./preview-peer";

/** Longest request line a turn shows. */
export const PREVIEW_CHARS = 80;
const QUOTE_HEADS = [QUOTED_HEADER.slice(0, QUOTED_HEADER.indexOf("]") + 1), INJECTION_WARNING_HEAD];

/** A request as one masked line: strips quotes/peer wrappers, folds links/attachments, masks secrets, and caps length. */
export function previewLine(text: string, fallback?: string, limit = PREVIEW_CHARS): string {
	const extracted = extractPeerPreview(text);
	let own = extracted.text.replace(/<<<quoted-([^>\n]*)>>>[\s\S]*?<<<end-quoted-\1>>>/g, "\n");
	const open = own.search(/<<<quoted-[^>\n]*>>>/);
	if (open >= 0) own = own.slice(0, open);
	own = own
		.replace(/<<<end-quoted-[^>\n]*>>>/g, "")
		.split("\n")
		.filter((line) => !QUOTE_HEADS.some((head) => line.trim().startsWith(head)))
		.join("\n");
	const folded = redact(own)
		.replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2")
		.replace(/<https?:\/\/([^>]+)>/g, "$1");
	const files = [...folded.matchAll(/\[첨부: ([^\]]*)\]/g)].map(
		(m) =>
			(m[1] ?? "")
				.replace(/\s+\([^)]*\)$/, "")
				.split("/")
				.pop() ?? "",
	);
	let line = folded
		.replace(/\[첨부: [^\]]*\]/g, "[첨부]")
		.replace(/(?:^|\n)\s*(?:-#|#{1,6}|>)\s+/g, " ")
		.replace(/\[([^\]]+)\]\(https?:\/\/[^)\s]+\)/g, "$1")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/__([^_]+)__/g, "$1")
		.replace(/~~([^~]+)~~/g, "$1")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
	if (extracted.peer) {
		const body = line.replaceAll("[첨부]", "").trim();
		line = body === "" ? `${extracted.peer} 요청` : `${extracted.peer} 요청 · ${line}`;
	} else if (line.replaceAll("[첨부]", "").trim() === "") {
		const name = fallback === undefined ? files.filter((f) => f !== "").join(", ") : redact(fallback).trim();
		line = name === "" ? "[첨부]" : `[첨부] ${name.replace(/\s+/g, " ")}`;
	}
	// Count code points only as far as the cap: a request can be kilobytes long and the line keeps `limit` of them.
	let count = 0;
	let at = 0;
	let keep = 0; // UTF-16 length of the first `limit - 1` code points
	for (const char of line) {
		if (count === limit - 1) keep = at;
		count += 1;
		if (count > limit) return `${line.slice(0, keep)}…`;
		at += char.length;
	}
	return line;
}

/** Most distinct texts the memo keeps; a full memo starts over. A key is a whole request (up to 7.5 KB). */
const MEMO_LIMIT = 1024;
let lines = new Map<string, string>();
let linesGeneration = secretIndexGeneration;

/**
 * A {@link previewLine} that makes each distinct text's line once, also across snapshot builds: the dashboard shows the
 * same requests build after build. The lines depend on the secret index, so a memo made under an older index is dropped
 * whole (a secret indexed since must mask the line), and the memo is dropped when it is full.
 */
export function previewMemo(): (text: string) => string {
	return (text) => {
		if (linesGeneration !== secretIndexGeneration || lines.size >= MEMO_LIMIT) {
			lines = new Map();
			linesGeneration = secretIndexGeneration;
		}
		let line = lines.get(text);
		if (line === undefined) {
			line = previewLine(text);
			lines.set(text, line);
		}
		return line;
	};
}
