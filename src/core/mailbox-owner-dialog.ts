// A plain owner message that arrives while exactly one owner dialog waits becomes that dialog's answer (never a steer
// or a new turn); extracted from `OriginMailbox` so the mailbox keeps its size ratchet.
import { isCancelWord } from "../safety/choice-common";
import type { InboundRow } from "../store/db-rows";
import { type MailboxHost, mayAnswerCard, type OpenDialogs } from "./mailbox-types";
import { splitOwnerText } from "./normalize";

/** Messages that found no single card while no turn ran: they were not written for a card that opens later. */
const passedBy = new WeakMap<MailboxHost, Set<string>>();

/**
 * A plain owner message (`mayAnswerCard`) while exactly one owner dialog waits: it becomes that dialog's answer. In a
 * running turn it rides the turn's opRef, so the turn's final settles it as answered; with no turn it is settled here
 * (`card:<id>`). With 2+ open dialogs the owner is told to answer in a card's thread and the message takes the normal
 * path, as does every other row, the card open.
 */
export async function answerOwnerDialog(host: MailboxHost, row: InboundRow): Promise<boolean> {
	const { dialogs, originKey } = host.deps;
	if (dialogs === undefined || !mayAnswerCard(originKey, row)) return false;
	const turn = host.turn();
	if (turn === undefined) return answerBetweenTurns(host, dialogs, row);
	const { store, log } = host.deps;
	const driver = host.driver();
	if (driver === undefined || turn.capDeferred.has(row.platformMessageId)) return false;
	if (!(await answerOpenDialog(host, dialogs, row, turn.opRef))) return false;
	let entryCursor: string | null = null;
	try {
		entryCursor = await driver.leafId();
	} catch (error) {
		log.warn("dialog_answer_cursor_failed", { origin: originKey, id: row.platformMessageId, error: String(error) });
	}
	// The claim is the staleness test: the drain keeps the rows it listed, so a row another writer took first is skipped.
	if (store.claimDispatched(row.platformMessageId, { opRef: turn.opRef, entryCursor }) === undefined) return true;
	if (isCancelWord(splitOwnerText(row.textRef).typed)) turn.dialogCancelled = true;
	log.info("dialog_answered", { origin: originKey, id: row.platformMessageId, opRef: turn.opRef });
	return true;
}

/** Gives `row`'s text to the one open dialog (scoped to `opRef` when given): false leaves the row on its normal path. */
async function answerOpenDialog(
	host: MailboxHost,
	dialogs: OpenDialogs,
	row: InboundRow,
	opRef?: string,
): Promise<boolean> {
	const { originKey, log } = host.deps;
	const open = dialogs.open(originKey, opRef);
	if (open === 0) return false;
	if (open > 1) {
		log.info("dialog_reply_ambiguous", { origin: originKey, id: row.platformMessageId, open });
		dialogs.ambiguous({ originKey, threadRef: row.threadRef });
		return false;
	}
	if (await dialogs.answer(originKey, row.textRef, opRef)) return true;
	// The card closed under the message (a click a moment earlier): it is steered or starts the next turn.
	log.info("dialog_reply_unconsumed", { origin: originKey, id: row.platformMessageId });
	return false;
}

/**
 * A card left open with no turn (no child needed here). The claim and the answer's record follow the answer without an
 * await, and a `card:` op ref is never resumed: after a stop in between, the text does not reach omp a second time.
 */
async function answerBetweenTurns(host: MailboxHost, dialogs: OpenDialogs, row: InboundRow): Promise<boolean> {
	const { store, originKey, log } = host.deps;
	const passed = passedBy.get(host) ?? new Set<string>();
	passedBy.set(host, passed);
	if (passed.has(row.platformMessageId)) return false;
	if (!(await answerOpenDialog(host, dialogs, row))) {
		passed.add(row.platformMessageId);
		return false;
	}
	const opRef = `card:${row.platformMessageId}`;
	if (store.claimDispatched(row.platformMessageId, { opRef, entryCursor: null }) === undefined) return true;
	store.recordAnswer({ originKey, opRef, threadRef: row.threadRef, parts: ["✅ 질문 카드의 답으로 받았습니다."] });
	log.info("dialog_answered", { origin: originKey, id: row.platformMessageId, opRef });
	return true;
}
