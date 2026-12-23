// A plain owner message that arrives while the running turn waits on exactly one owner dialog becomes that dialog's
// answer (never a steer); extracted from `OriginMailbox` so the mailbox keeps its size ratchet.
import { isCancelWord } from "../safety/form-notice";
import type { InboundRow } from "../store/db-rows";
import type { MailboxHost } from "./mailbox-types";
import { splitOwnerText } from "./normalize";

/**
 * A plain owner message while the running turn waits on exactly one owner dialog: it becomes that dialog's answer
 * (never a steer) and rides the turn's opRef, so the turn's final settles it as answered. With 2+ open dialogs the
 * owner is told to answer in a card's thread and the message takes the normal path. An `injected` row (`jabbu
 * inject`, which anyone with the socket can send) never answers a card: it takes the normal path, the card open.
 */
export async function answerOwnerDialog(host: MailboxHost, row: InboundRow): Promise<boolean> {
	const { dialogs, store, originKey, log } = host.deps;
	const turn = host.turn();
	const driver = host.driver();
	if (dialogs === undefined || turn === undefined || driver === undefined || row.injected) return false;
	if (turn.capDeferred.has(row.platformMessageId)) return false;
	const open = dialogs.open(originKey, turn.opRef);
	if (open === 0) return false;
	if (open > 1) {
		log.info("dialog_reply_ambiguous", { origin: originKey, id: row.platformMessageId, open });
		dialogs.ambiguous({ originKey, threadRef: row.threadRef });
		return false;
	}
	if (!(await dialogs.answer(originKey, row.textRef, turn.opRef))) {
		// The card closed under the message (a click a moment earlier): it is steered or starts the next turn.
		log.info("dialog_reply_unconsumed", { origin: originKey, id: row.platformMessageId });
		return false;
	}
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
