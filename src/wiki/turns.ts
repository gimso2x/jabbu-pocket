import { splitCards } from "../channel/card";
import { parseChatOrigin } from "../core/origin-key";
import { redact } from "../redact";
import type { WikiTurnRow } from "../store/db-rows";

/**
 * Conversation turn notes as the wiki gets them: what a turn is worth keeping, which day note it joins, and the note
 * bodies (request and answer kept line by line, cut at turn edges under the summarizer's input cap). The ledger and
 * the writing are `src/wiki/notes.ts`.
 */

/** A turn without commits is kept from this many characters of answer outside ` ```card ` fences. */
const SUBSTANTIVE_CHARS = 300;
export const REQUEST_KEEP = 1_000;
export const ANSWER_KEEP = 6_000;
/** A note body stays under the summarizer's 24 KiB input cap; a single turn over it is still one note. */
const NOTE_MAX_BYTES = 20_480;
/** The turns one note holds; a busier day goes out as follow-up notes (`-2`, `-3`, …) even when short. */
const TURNS_MAX = 20;
const CUT_MARK = "…(잘림)";

/**
 * `text` masked whole (a cut would let a secret escape), lines kept, at most `max` characters: a longer one keeps its
 * head and `…(잘림)`, never half an emoji. Running it again changes nothing.
 */
export function keepText(text: string, max: number): string {
	const masked = redact(text).replace(/\r\n?/g, "\n").trim();
	if (masked.length <= max) return masked;
	const end = max - CUT_MARK.length;
	return `${masked.slice(0, (masked.charCodeAt(end - 1) & 0xfc00) === 0xd800 ? end - 1 : end)}${CUT_MARK}`;
}

/** Whether an answer without commits is worth a note: 300 characters or more once card fences are left out. */
export function substantiveAnswer(answer: string): boolean {
	const text = splitCards(redact(answer))
		.flatMap((segment) => (segment.kind === "card" ? [] : [segment.kind === "text" ? segment.text : segment.raw]))
		.join("\n")
		.trim();
	return [...text].length >= SUBSTANTIVE_CHARS;
}

/** The note a chat turn joins for its day: its channel thread, its thread-less channel or its DM; none off chat. */
export function turnGroupKey(originKey: string, threadRef: string): string | undefined {
	const origin = parseChatOrigin(originKey);
	if (origin === undefined) return undefined;
	if (origin.threadId !== undefined) return `thread:${threadRef}`;
	return origin.kind === "dm" ? `dm:${originKey}` : `channel:${originKey}`;
}

/** `#` and `##` headings become `###`: the wiki cuts a note's sections at `## `, which a request or answer must not start. */
const demoteHeadings = (text: string): string => text.replace(/^[ \t]{0,3}#{1,2}(?=[ \t]|$)/gm, "###");

/** One turn of a note: its rows (one per repository it committed in) and its rendered block. */
interface TurnBlock {
	rows: WikiTurnRow[];
	block: string;
}

function turnBlocks(rows: readonly WikiTurnRow[]): TurnBlock[] {
	const turns = new Map<string, WikiTurnRow[]>();
	for (const row of rows) {
		const key = `${row.originKey}\n${row.opRef}`;
		turns.set(key, [...(turns.get(key) ?? []), row]);
	}
	return [...turns.values()].map((own, index) => {
		const first = own[0] as WikiTurnRow;
		const commits = own.flatMap((row) => row.commits).map((commit) => `\`${commit.sha}\` ${commit.subject}`);
		const lines = [
			`**${index + 1}. 요청**: ${demoteHeadings(keepText(first.inbound, REQUEST_KEEP))}`,
			"**응답**:",
			demoteHeadings(keepText(first.conclusion, ANSWER_KEEP)),
			...(commits.length === 0 ? [] : [`- 커밋: ${commits.join("; ")}`]),
		];
		return { rows: own, block: lines.join("\n") };
	});
}

function noteBody(turns: readonly TurnBlock[]): string {
	const first = turns[0]?.rows[0] as WikiTurnRow;
	const commits = turns.flatMap((turn) => turn.rows).flatMap((row) => row.commits).length;
	return [
		`### 대화 (턴 ${turns.length}개)`,
		turns.map((turn) => turn.block).join("\n\n"),
		"",
		"### 출처",
		`- 스레드 ${first.threadRef} · 날짜 ${first.day} · 턴 ${turns.length} · 커밋 ${commits}`,
	].join("\n");
}

/**
 * The notes of one group's day, in order: turns are added to a note while it holds fewer than `TURNS_MAX` and its body
 * stays within `NOTE_MAX_BYTES` (UTF-8), so a long day becomes follow-up notes cut at turn edges. Each chunk carries
 * the rows it covers.
 */
export function turnNoteChunks(rows: readonly WikiTurnRow[]): { rows: WikiTurnRow[]; body: string }[] {
	const chunks: TurnBlock[][] = [];
	let current: TurnBlock[] = [];
	for (const turn of turnBlocks(rows)) {
		const full =
			current.length >= TURNS_MAX || Buffer.byteLength(noteBody([...current, turn]), "utf8") > NOTE_MAX_BYTES;
		if (current.length > 0 && full) {
			chunks.push(current);
			current = [];
		}
		current.push(turn);
	}
	if (current.length > 0) chunks.push(current);
	return chunks.map((turns) => ({ rows: turns.flatMap((turn) => turn.rows), body: noteBody(turns) }));
}
