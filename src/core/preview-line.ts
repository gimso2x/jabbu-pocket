import { createHash } from "node:crypto";
import { redact, secretIndexGeneration } from "../redact";
import { INJECTION_WARNING_HEAD } from "../safety/injection";
import { HANDOFF_MEMO_HEAD, QUOTED_HEADER } from "./normalize";
import { extractPeerPreview } from "./preview-peer";

/** Longest request line a turn shows. */
export const PREVIEW_CHARS = 80;
const QUOTE_HEADS = [QUOTED_HEADER.slice(0, QUOTED_HEADER.indexOf("]") + 1), INJECTION_WARNING_HEAD];

/** A request as one masked line: drops a handoff memo, strips quotes/peer wrappers, folds links/attachments, masks secrets, and caps length. */
export function previewLine(text: string, fallback?: string, limit = PREVIEW_CHARS): string {
	const memo = text.indexOf(HANDOFF_MEMO_HEAD);
	const extracted = extractPeerPreview(memo < 0 ? text : text.slice(0, memo));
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

/** Most distinct texts the memo keeps; a miss on a full memo drops the least recently used one. */
const MEMO_LIMIT = 2048;
/** Texts up to this length are keyed whole; longer ones (a request can be 7.5 KB) by length and a SHA-256 prefix. */
const RAW_KEY_MAX = 256;
const lines = new Map<string, string>();
let linesGeneration = secretIndexGeneration;

function memoKey(text: string): string {
	if (text.length <= RAW_KEY_MAX) return `r:${text}`;
	return `h:${text.length}:${createHash("sha256").update(text).digest("hex").slice(0, 32)}`;
}

/**
 * A {@link previewLine} that makes each distinct text's line once, also across snapshot builds: the dashboard shows the
 * same requests build after build. The lines depend on the secret index, so a memo made under an older index is dropped
 * whole before any lookup (a secret indexed since must mask the line). The memo is least-recently-used: a hit only
 * refreshes recency, and only a miss on a full memo evicts the oldest entry.
 */
export function previewMemo(): (text: string) => string {
	return (text) => {
		if (linesGeneration !== secretIndexGeneration) {
			lines.clear();
			linesGeneration = secretIndexGeneration;
		}
		const key = memoKey(text);
		const hit = lines.get(key);
		if (hit !== undefined) {
			lines.delete(key);
			lines.set(key, hit);
			return hit;
		}
		const line = previewLine(text);
		if (lines.size >= MEMO_LIMIT) {
			const oldest = lines.keys().next().value;
			if (oldest !== undefined) lines.delete(oldest);
		}
		lines.set(key, line);
		return line;
	};
}
