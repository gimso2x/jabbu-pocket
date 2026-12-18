import { cutCodePointSafe } from "../channel/text";
import type { InboxEntry } from "./inbox";

/**
 * The inbox groups, one judgement for every view: `mine` (내 차례 — the owner answers or decides), `working` (진행 중 —
 * a worker or the machine has the turn), `done` (확인함).
 */
export type TurnGroup = "mine" | "working" | "done";
type TurnMark = "!" | "spin" | "ring";

/** What a row draws: its group, the mark at its left, one state word, its first line and one reason line. */
export interface Turn {
	group: TurnGroup;
	/** `!`, `spin` or `ring` (spelled through the type so the Discord reaction scan of `mark:` literals skips it). */
	mark: TurnMark;
	word: string;
	line: string;
	reason: string;
}

/**
 * The one state judgement of an inbox entry ({@link TurnGroup}). A 내 차례 entry stays there read or not (the owner
 * answers on Discord, not by opening it).
 * Self-contained (shipped to the page).
 */
export function turnOf(entry: InboxEntry): Turn {
	const { thread } = entry;
	const one = (text: string | undefined): string => {
		const flat = (text ?? "").replace(/\s+/g, " ").trim();
		return flat.length > 120 ? `${cutCodePointSafe(flat, 119)}…` : flat;
	};
	const turn = (group: TurnGroup, word: string, reason?: string): Turn => ({
		group,
		mark: group === "mine" ? "!" : group === "working" ? "spin" : "ring",
		word,
		line: one(entry.title),
		reason: one(reason),
	});
	const doubt = thread.latest.stalled ? "멈춤 의심" : undefined;
	if (thread.column === "attention") return turn("mine", "대화 확인", doubt ?? "마지막 턴 실패");
	return thread.column === "working" ? turn("working", "대화 중", doubt) : turn("done", "쉬는 중");
}
