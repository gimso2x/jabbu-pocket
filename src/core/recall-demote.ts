import type { InboundRow, RecallCandidate } from "../store/db-rows";
import { AUTO_FOLLOWUP_PREFIX, isAutoFollowupRow } from "./mailbox-types";
import { parseThreadRef } from "./normalize";
import { chatOriginKey, parseChatOrigin } from "./origin-key";

/** Heads of the texts the daemon delivers as automatic follow-ups (the failure variant carries a warning sign). */
export const AUTO_FOLLOW_UP_HEADS: readonly string[] = ["[자동 후속]", "⚠️ [자동 후속]"];

function startsWithAutoHead(text: string): boolean {
	const head = text.trimStart();
	return AUTO_FOLLOW_UP_HEADS.some((h) => head.startsWith(h));
}

/** The opRefs of every automatic follow-up inbound row, so the delivery that answered one can be demoted with it. */
export function autoFollowUpOpRefs(candidates: readonly RecallCandidate[]): Set<string> {
	const refs = new Set<string>();
	for (const c of candidates) {
		if (c.kind === "inbound" && c.opRef !== null && startsWithAutoHead(c.text)) refs.add(c.opRef);
	}
	return refs;
}

/** An automatic follow-up inbound row, or the delivery that answered one. */
export function isAutoFollowUpRow(candidate: RecallCandidate, opRefs: ReadonlySet<string>): boolean {
	if (candidate.kind === "inbound") return startsWithAutoHead(candidate.text);
	return candidate.opRef !== null && opRefs.has(candidate.opRef);
}

/** Matching rows first, automatic follow-ups after ordinary ones, then score, then newer first. Nothing is dropped. */
export function recallRankComparator(
	opRefs: ReadonlySet<string>,
): (a: { score: number; candidate: RecallCandidate }, b: { score: number; candidate: RecallCandidate }) => number {
	return (a, b) =>
		(b.score > 0 ? 1 : 0) - (a.score > 0 ? 1 : 0) ||
		Number(isAutoFollowUpRow(a.candidate, opRefs)) - Number(isAutoFollowUpRow(b.candidate, opRefs)) ||
		b.score - a.score ||
		b.candidate.createdAt - a.candidate.createdAt;
}

/**
 * Whether a recalled inbound row is an injected follow-up (`isAutoFollowupRow`). A candidate does not say whether it was
 * injected, so a row with the follow-up head is looked up in the conversation's origin and its thread's; the owner may
 * have typed that head, and only a row found and not injected counts as theirs.
 */
export function isRecalledAutoReport(
	candidate: RecallCandidate,
	originKey: string,
	rowsAfter: (originKey: string, after: number) => readonly InboundRow[],
): boolean {
	if (!candidate.text.trimStart().startsWith(AUTO_FOLLOWUP_PREFIX)) return false;
	const chat = parseChatOrigin(originKey);
	const ref = parseThreadRef(candidate.threadRef);
	if (chat === undefined || ref === undefined) return true;
	const conversation = chatOriginKey({ platform: chat.platform, kind: chat.kind, conversationId: chat.conversationId });
	const rows = [conversation, `${conversation}/t/${ref.threadTs}`]
		.flatMap((key) => rowsAfter(key, candidate.createdAt - 1))
		.filter(
			(row) =>
				row.threadRef === candidate.threadRef &&
				row.createdAt === candidate.createdAt &&
				row.textRef.startsWith(candidate.text),
		);
	return rows.length === 0 || rows.some(isAutoFollowupRow);
}
