import { STAMP_PATTERN } from "../ops/apply-lock";
import type { DaemonContext } from "./daemon-context";
import { closeFollowupOnIngest } from "./daemon-followups";
import type { DaemonIpcHost } from "./daemon-ipc";

/** The `inject` and `notify` IPC ops: validate the request, then hand it to the daemon; undefined for any other op. */
export async function sendIpc(
	ctx: DaemonContext,
	daemon: DaemonIpcHost,
	request: Record<string, unknown>,
): Promise<unknown> {
	if (request.op === "inject") {
		const { text, origin, quoted, thread, followupId } = request;
		if (
			typeof text !== "string" ||
			typeof origin !== "string" ||
			(quoted !== undefined && typeof quoted !== "string") ||
			(thread !== undefined && typeof thread !== "string") ||
			(followupId !== undefined && !Number.isInteger(followupId))
		) {
			return { ok: false, error: "inject needs origin and text strings" };
		}
		const asOwner = request.asOwner === true;
		const sent = await daemon.inject({
			origin,
			asOwner,
			text,
			quoted,
			thread,
			followupId: followupId as number | undefined,
		});
		// The owner message is in the ledger, so the follow-up it answers closes (a turn opened now may arm again).
		await closeFollowupOnIngest(ctx, followupId as number | undefined);
		return { ok: true, ...sent };
	}
	if (request.op === "notify") {
		const { origin, thread, text, stamp } = request;
		if (
			typeof origin !== "string" ||
			typeof text !== "string" ||
			(thread !== undefined && typeof thread !== "string") ||
			(stamp !== undefined && (typeof stamp !== "string" || !STAMP_PATTERN.test(stamp)))
		) {
			return { ok: false, error: "notify needs origin and text strings (thread and stamp optional)" };
		}
		return daemon.notify({ origin, text, thread, stamp });
	}
	return undefined;
}
