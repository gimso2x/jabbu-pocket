import { posix } from "node:path";
import { cutMarked, oneLine } from "../channel/text";
import { isAutonomousRow, originalIdOf } from "../core/mailbox-types";
import { parseCommand, promptTextOf } from "../core/types";
import type { Store } from "../store/db";
import type { InboundRow } from "../store/db-rows";

/** Longest message start shown in the numbered list. */
const PREVIEW_MAX = 80;

/** A message of the running turn a Discord thread can be opened on. */
export interface HandoffCandidate {
	threadRef: string;
	/** What the message says now: the newest correction, without the edit marker or the `!followup` word. */
	text: string;
	/** False when nobody but the bot, a peer or `inject` wrote it: the message that started an automatic turn. */
	owner: boolean;
}

/**
 * The messages of the running turn, in the order they arrived: the one that started it (whoever wrote it) and every
 * owner message steered in since. One entry per message, however often it was edited.
 */
export function handoffCandidates(
	originKey: string,
	rows: readonly InboundRow[],
	starterRef: string,
): HandoffCandidate[] {
	const byRef = new Map<string, HandoffCandidate>();
	for (const row of rows) {
		const command = parseCommand(row.textRef);
		if (command !== undefined && (command.kind !== "followup" || command.arg === "")) continue;
		const owner = !row.injected && !isAutonomousRow(originKey, row);
		const steered = owner && !row.platformMessageId.startsWith("slash:");
		const known = byRef.get(row.threadRef);
		if (!steered && (row.threadRef !== starterRef || known !== undefined)) continue;
		// An edited row opens with a one-line marker for the session that saw the original; a new session never did.
		const text = row.platformMessageId.includes("#edit:")
			? row.textRef.slice(row.textRef.indexOf("\n") + 1)
			: promptTextOf(row.textRef);
		// Setting a known key keeps its place, so a correction never moves a number.
		byRef.set(row.threadRef, { threadRef: row.threadRef, text: text.trim(), owner });
	}
	return [...byRef.values()];
}

/** The rows of the turn running in `originKey`: a turn resumed after a restart stands for the messages of the cut one. */
export function turnRows(store: Store, originKey: string, starterRef: string): InboundRow[] {
	const rows = store.listInbound({ originKey, state: "dispatched" }).flatMap((row) => {
		const id = originalIdOf(row.platformMessageId);
		if (id === row.platformMessageId) return [row];
		const cut = store.getInbound(id);
		if (cut === undefined) return [row];
		return cut.opRef === null ? [cut] : store.listInbound({ originKey }).filter(({ opRef }) => opRef === cut.opRef);
	});
	if (rows.some(({ threadRef }) => threadRef === starterRef)) return rows;
	const starter = store.getInbound(starterRef);
	return starter === undefined ? rows : [starter, ...rows];
}

/** `2. <start of the message> (이미 넘김)`: attachments by name, since a message may be nothing else. */
export function candidateLine(candidate: HandoffCandidate, index: number, handedOff: boolean): string {
	const named = candidate.text
		.replace(/^\[file\]\n/, "")
		.replace(/\[첨부: (.+?)(?: \([^()]*\))?\]/g, (_note, path: string) => `[첨부 ${posix.basename(path)}]`);
	const marks = [...(candidate.owner ? [] : ["오너가 쓴 글 아님"]), ...(handedOff ? ["이미 넘김"] : [])];
	const shown = cutMarked(oneLine(named, PREVIEW_MAX * 2), PREVIEW_MAX) || "(본문 없음)";
	return `${index + 1}. ${shown}${marks.length === 0 ? "" : ` (${marks.join(", ")})`}`;
}
