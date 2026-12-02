import { randomBytes } from "node:crypto";
import { TOP_LEVEL_TS, threadRefOf } from "../core/normalize";
import { parseChatOrigin } from "../core/origin-key";
import { isReportOrigin, reportThreadPattern } from "../ops/apply";
import type { DaemonContext } from "./daemon-context";
import { NOTIFY_OP_PREFIX } from "./restart";

export interface NotifyRequest {
	origin: string;
	text: string;
	thread?: string | undefined;
	stamp?: string | undefined;
}

/**
 * IPC `notify` (`apply --report-plain`): one bot post in `thread` (or at the top level) of a report origin, put on the
 * delivery ledger like an answer under `notify:<stamp>` — no inbound row, no turn, no omp session; a same stamp no-ops.
 */
export function recordReportNotice(
	ctx: DaemonContext,
	request: NotifyRequest,
): { ok: true; opRef: string } | { ok: false; error: string } {
	const store = ctx.store;
	if (store === undefined) return { ok: false, error: "daemon not started" };
	const { origin, thread } = request;
	const ref = parseChatOrigin(origin);
	if (ref === undefined || !isReportOrigin(origin))
		return { ok: false, error: `notify origin must be discord/(dm|ch)/<id>: ${origin}` };
	if (thread !== undefined && !reportThreadPattern().test(thread))
		return { ok: false, error: `notify thread is not a message id: ${thread}` };
	if (!ctx.adapters.has(ref.platform)) return { ok: false, error: `${ref.platform} is not configured` };
	const text = request.text.trim();
	if (text === "") return { ok: false, error: "notify needs a non-empty text" };
	const opRef = `${NOTIFY_OP_PREFIX}${request.stamp ?? randomBytes(6).toString("hex")}`;
	store.recordAnswer({
		originKey: origin,
		opRef,
		threadRef: threadRefOf(ref.conversationId, thread ?? TOP_LEVEL_TS),
		parts: [text],
	});
	ctx.log.info("notify_recorded", { origin, opRef });
	return { ok: true, opRef };
}
