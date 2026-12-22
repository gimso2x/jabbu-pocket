import type { Logger } from "../log";

// agy retries quota failures itself and reports each attempt only as a line of agent text. Regexes copied from omp
// (oh-my-pi eca7acfa45, MIT, `packages/ai/src/providers/antigravity-cli/host.ts` RETRY_NOTICE…NOTICE_ATTEMPT).
const RETRY_NOTICE = /(?:^|\n)[^\S\n]*(?:⚠\uFE0F?[^\S\n]*)?API error \(attempt \d+\):[^\S\n]*([^\n]+)/;
const EXHAUSTED_NOTICE =
	/(?:^|\n)[^\S\n]*⚠\uFE0F?[^\S\n]*(RESOURCE_EXHAUSTED[^\S\n]+\(code[^\S\n]+429\):[^\S\n]*\S[^\n]*)/;
const QUOTA_EXHAUSTED = /\bRESOURCE_EXHAUSTED\b|\bcode 429\b/;
const NOTICE_HEAD = "API error (attempt ";
const NOTICE_ATTEMPT = /^\d*$|^\d+\)(?::.*)?$/;
const EXHAUSTED_HEAD = "RESOURCE_EXHAUSTED (code ";
const EXHAUSTED_ATTEMPT = /^\d*$|^\d+\)(?::[^\S\n]*)?$/;
const QUOTE_OPEN = /^<<<quoted-([^>\n]*)>>>$/;
const INDENTED_CODE = /^(?: {4}|\t)/;
const FINAL_QUOTA_LINE =
	/^⚠\uFE0F?[^\S\n]+(Individual quota reached\. Please upgrade your subscription to increase your limits\. Resets in \d+(?:\.\d+)?[hms](?:\s*\d+(?:\.\d+)?[hms])*\.?)$/;

function parseFenceOpen(line: string): { char: "`" | "~"; len: number } | undefined {
	const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
	if (match === null) return undefined;
	const marks = match[1] as string;
	const char = marks[0] as "`" | "~";
	const info = match[2] ?? "";
	if (char === "`" && info.includes("`")) return undefined;
	return { char, len: marks.length };
}

function isFenceClose(line: string, char: "`" | "~", len: number): boolean {
	const match = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line);
	if (match === null) return false;
	const marks = match[1] as string;
	return marks[0] === char && marks.length >= len;
}

function quotaRetryNoticeLine(line: string): string | undefined {
	// Same code rule as finalLineQuotaNotice: a 4-space/tab indented line is quoted code, never a live notice.
	if (INDENTED_CODE.test(line)) return undefined;
	const detail = RETRY_NOTICE.exec(line)?.[1]?.trim();
	if (detail && QUOTA_EXHAUSTED.test(detail)) return detail;
	return EXHAUSTED_NOTICE.exec(line)?.[1]?.trim();
}

/** The quota detail of an agy retry notice outside fenced code blocks ("RESOURCE_EXHAUSTED (code 429): …"), else undefined. */
export function quotaRetryNotice(text: string): string | undefined {
	let fence: { char: "`" | "~"; len: number } | undefined;
	for (const line of text.split("\n")) {
		if (fence === undefined) {
			fence = parseFenceOpen(line);
			if (fence !== undefined) continue;
			const hit = quotaRetryNoticeLine(line);
			if (hit !== undefined) return hit;
		} else if (isFenceClose(line, fence.char, fence.len)) {
			fence = undefined;
		}
	}
	return undefined;
}

/** True when an agy error/text directly indicates a 429 / RESOURCE_EXHAUSTED quota failure. */
export function isQuotaErrorText(text: string): boolean {
	return QUOTA_EXHAUSTED.test(text);
}

/**
 * Walks `lines`, skipping code fences and `<<<quoted-…>>>` blocks: `onBlock` fires when a block or indented code
 * line is entered, `onLine` for each other non-empty line. Returns true when a fence or quote is left unclosed.
 */
function scanOutsideCode(
	lines: string[],
	onBlock: () => void,
	onLine: (raw: string, trimmed: string, index: number) => void,
): boolean {
	let fence: { char: "`" | "~"; len: number } | undefined;
	let quoteEnd: string | undefined;
	for (let i = 0; i < lines.length; i += 1) {
		const raw = (lines[i] ?? "").replace(/\r$/, "");
		const trimmed = raw.trim();
		if (quoteEnd !== undefined) {
			if (trimmed === quoteEnd) quoteEnd = undefined;
			continue;
		}
		if (fence !== undefined) {
			if (isFenceClose(raw, fence.char, fence.len)) fence = undefined;
			continue;
		}
		const open = parseFenceOpen(raw);
		const quote = open === undefined ? QUOTE_OPEN.exec(trimmed) : null;
		if (open !== undefined) fence = open;
		else if (quote !== null) quoteEnd = `<<<end-quoted-${quote[1]}>>>`;
		else if (!INDENTED_CODE.test(raw)) {
			if (trimmed !== "") onLine(raw, trimmed, i);
			continue;
		}
		onBlock();
	}
	return fence !== undefined || quoteEnd !== undefined;
}

/**
 * Quota detail when the final non-empty line outside code fences (including 4-space/tab indented blocks) and
 * `<<<quoted-…>>>` blocks is agy's standalone `⚠ Individual quota reached… Resets in …` notice, else undefined.
 * With `standaloneOnly`, returns undefined if any earlier prose/code/quote content preceded that line.
 */
export function finalLineQuotaNotice(text: string, options?: { standaloneOnly?: boolean }): string | undefined {
	let lastNonEmpty: string | undefined;
	let hasOtherContent = false;
	const unclosed = scanOutsideCode(
		text.split("\n"),
		() => {
			hasOtherContent = true;
			lastNonEmpty = undefined;
		},
		(_raw, trimmed) => {
			if (lastNonEmpty !== undefined) hasOtherContent = true;
			lastNonEmpty = trimmed;
		},
	);
	if (unclosed || lastNonEmpty === undefined) return undefined;
	if (options?.standaloneOnly === true && hasOtherContent) return undefined;
	return FINAL_QUOTA_LINE.exec(lastNonEmpty)?.[1];
}

/** Strips a trailing standalone/retry quota notice line outside fences and quoted blocks, keeping earlier prose. */
export function stripTrailingQuotaNotice(text: string): string {
	const lines = text.split("\n");
	let lastIdx = -1;
	let lastRaw = "";
	const unclosed = scanOutsideCode(
		lines,
		() => {
			lastIdx = -1;
		},
		(raw, _trimmed, index) => {
			lastIdx = index;
			lastRaw = raw;
		},
	);
	if (unclosed || lastIdx === -1) return text.trim();
	const isNotice = FINAL_QUOTA_LINE.test(lastRaw.trim()) || quotaRetryNoticeLine(lastRaw) !== undefined;
	return isNotice ? lines.slice(0, lastIdx).join("\n").trim() : text.trim();
}

/**
 * Incremental state for streaming `agent_message_chunk` scans. `text` is `lines + tail`. The scan reads `tail` only:
 * indexing or slicing a string built by `+=` first copies all of it, which per line would make a long answer quadratic.
 */
export interface NoticeScanState {
	/** Everything received so far. */
	text: string;
	/** The completed lines, the last newline included. */
	lines: string;
	/** The live line, after the last newline. */
	tail: string;
	/** The live line cannot become a notice any more: later chunks skip it. */
	quotaLineDead: boolean;
	fenceChar?: "`" | "~";
	fenceLen?: number;
}

/** The scan state before the first chunk. */
export function emptyNoticeScan(): NoticeScanState {
	return { text: "", lines: "", tail: "", quotaLineDead: false };
}

/** Clears accumulated turn text and resets the incremental retry-notice scan. */
export function resetTurnText(state: NoticeScanState): void {
	Object.assign(state, emptyNoticeScan());
	delete state.fenceChar;
	delete state.fenceLen;
}

function advanceFence(state: NoticeScanState, line: string): boolean {
	if (state.fenceChar === undefined) {
		const open = parseFenceOpen(line);
		if (open === undefined) return false;
		state.fenceChar = open.char;
		state.fenceLen = open.len;
		return true;
	}
	if (isFenceClose(line, state.fenceChar, state.fenceLen ?? 3)) {
		delete state.fenceChar;
		delete state.fenceLen;
	}
	return true;
}

const INLINE_SPACE = /[^\S\n]/;
const isInlineSpace = (ch: string | undefined): boolean =>
	ch !== undefined && (ch === " " || ch === "\t" || (ch !== "\n" && INLINE_SPACE.test(ch)));
// Longest text after the notice head that can still be a pending (unfinished) notice. A real attempt counter plus
// `): ` is a few chars; anything longer is prose, so the tail is declared dead instead of re-tested per chunk.
const MAX_PENDING_DETAIL = 160;
const pendingHead = (rest: string, head: string, tail: RegExp): boolean => {
	if (rest.length < head.length) return head.startsWith(rest);
	if (!rest.startsWith(head)) return false;
	const detail = rest.slice(head.length);
	return detail.length <= MAX_PENDING_DETAIL && tail.test(detail);
};

function skipNoticePrefix(text: string, start: number): number {
	let i = start;
	while (isInlineSpace(text[i])) i += 1;
	if (text[i] === "⚠") {
		i += 1;
		if (text[i] === "\uFE0F") i += 1;
		while (isInlineSpace(text[i])) i += 1;
	}
	return i;
}

/**
 * Appends `chunk` and returns `{ quota, shown }`: only newly completed lines and the live trailing line outside code
 * fences are inspected, so the cost follows the chunk and the live line, not the answer so far.
 */
export function appendTurnChunk(state: NoticeScanState, chunk: string): { quota?: string; shown: string } {
	const before = state.text;
	state.text += chunk;
	let lineStart = 0;
	let nl = chunk.indexOf("\n");
	while (nl !== -1) {
		const line = state.tail + chunk.slice(lineStart, nl);
		if (!advanceFence(state, line) && state.fenceChar === undefined) {
			const quota = quotaRetryNoticeLine(line);
			if (quota !== undefined) return { quota, shown: state.text };
		}
		state.tail = "";
		state.quotaLineDead = false;
		lineStart = nl + 1;
		nl = chunk.indexOf("\n", lineStart);
	}
	if (lineStart > 0) state.lines = before + chunk.slice(0, lineStart);
	state.tail += chunk.slice(lineStart);
	if (state.fenceChar !== undefined) {
		state.quotaLineDead = true;
		return { shown: state.text };
	}
	if (state.quotaLineDead) return { shown: state.text };
	const { tail } = state;
	const quota = quotaRetryNoticeLine(tail);
	if (quota !== undefined) return { quota, shown: state.text };
	// An indented live line is quoted code: it can never become a notice. Mark the tail dead so later chunks stop
	// inspecting it, and show it instead of withholding it as a pending notice. This runs only while the tail is
	// live (the dead tail returns above), so no per-chunk scan of a long tail happens here.
	if (INDENTED_CODE.test(tail)) {
		state.quotaLineDead = true;
		return { shown: state.text };
	}
	let ws = 0;
	while (isInlineSpace(tail[ws])) ws += 1;
	if (ws === tail.length) return { shown: state.lines };
	const hasWarn = tail[ws] === "⚠";
	const rest = tail.slice(skipNoticePrefix(tail, ws));
	const pending =
		pendingHead(rest, NOTICE_HEAD, NOTICE_ATTEMPT) || (hasWarn && pendingHead(rest, EXHAUSTED_HEAD, EXHAUSTED_ATTEMPT));
	if (!pending) state.quotaLineDead = true;
	return { shown: pending ? state.lines : state.text };
}

/** Warns that agy opened a different conversation than `session/load` was asked for (like the print driver's `agy.print.conversation_lost`). */
export function warnConversationLost(
	log: Logger | undefined,
	originKey: string | undefined,
	wanted: string,
	opened: string,
): void {
	log?.warn("agy.acp.conversation_lost", { origin: originKey, wanted, opened });
}
