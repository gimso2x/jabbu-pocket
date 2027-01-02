import { type CommandKind, isHomeCommand, parseCommand } from "../core/types";
import type { LaneLand, LaneMeta } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";

/** `autoLandHeld` values: auto-merge skips the lane, the owner's `머지` still lands it (checks timed out twice, failed checks closed by `닫아`, owner pause). `INTEGRITY_APPROVED` is only read: a lane an older release closed and has not merged yet still holds it. */
export const INTEGRITY_APPROVED = "무결성 승인";
export const INCONCLUSIVE_APPROVED = "확인 불가 승인";
export const OWNER_ACCEPTED = "오너 수락";
export const OWNER_PAUSE_HELD = "오너 멈춤";

/** What `멈춰` leaves of a landing whose merge had not begun: nobody asks for it, so only a new request goes on. */
export const landWithdrawn = (land: LaneLand | undefined): boolean =>
	land?.state === "pending" && land.requestedBy === undefined;

/**
 * A merge of the lane is asked for and not yet ended: the owner's or the auto-merge's request (running ones included),
 * or a pull request waiting for its CI. It is what `멈춰` can withdraw.
 */
export const landRequested = (land: LaneLand | undefined): boolean =>
	land?.state === "pr-open" ||
	((land?.state === "pending" || land?.state === "blocked") && land.requestedBy !== undefined);

/** Which commands say something to the lane's session or cut it off; a pattern: only with an argument it matches. */
const COMMAND_ANSWERS: Record<CommandKind | "removed", boolean | RegExp> = {
	new: true,
	stop: true,
	followup: /./,
	resume: /./,
	status: false,
	model: false,
	compact: false,
	// Sends an uncertain message to the session again; whether that number exists is the queue's to say.
	queue: /^retry\s+\d+$/,
	council: false,
	repair: false,
	preset: false,
	restart: false,
	help: false,
	removed: false,
};

/** Whether an owner message in a lane's thread answers the lane's pending claim and question: words (an unknown `!word` too) do. */
export function answersLane(text: string): boolean {
	if (isHomeCommand(text)) return false;
	const command = parseCommand(text);
	if (command === undefined) return true;
	const answers = COMMAND_ANSWERS[command.kind];
	return typeof answers === "boolean" ? answers : answers.test(command.arg);
}

/**
 * The commit the lane started from. `!reopen` moves `meta.baseSha` to the claim before it, and that claim's commits are
 * still the lane's: the first `reopened` entry keeps the start. `undefined` = not known (an entry from before it was
 * kept, or a history that no longer reaches back to `created`).
 */
export function laneStartOf({ meta, history }: Pick<LaneRow, "meta" | "history">): string | undefined {
	if (history[0]?.event !== "created") return undefined;
	const reopened = history.find((entry) => entry.event === "reopened");
	return reopened === undefined ? meta.baseSha : reopened.sha;
}

/** Whether an attached lane goes on by itself once the terminal ends: only the terminal holds it, not the owner. */
export const resumesAfterTerminal = (meta: Pick<LaneMeta, "attach" | "pausedBy">): boolean =>
	meta.pausedBy === "attach" && meta.attach?.keepPaused !== true;

/** Inbound ids of messages the core itself steers into a lane (first prompt, not-done, nudge): never the owner's. */
export const isCoreSteerId = (platformMessageId: string): boolean => platformMessageId.startsWith("lane:");
