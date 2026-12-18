import { cutCodePointSafe } from "../channel/text";
import { parseThreadRef, TOP_LEVEL_TS } from "../core/normalize";
import { approvalOf, type DaemonContext } from "./daemon-context";
import { ingestOwnerText } from "./daemon-owner-ingest";

/** The `다시 요청` button of a timed-out approval card; owns the one-click-per-approval keys. */
export class ApprovalRetryClicks {
	readonly #ctx: DaemonContext;
	/** Approvals (`<channel>:<ts>`) whose `다시 요청` was clicked in this process, on either card. Never cleared. */
	readonly #clicks = new Set<string>();

	constructor(ctx: DaemonContext) {
		this.#ctx = ctx;
	}

	/** A `다시 요청` click on a timed-out approval card: the owner asks the requesting thread to put the request up again (a new turn; approving takes a click on the new card). One successful click per approval per process; a failed re-ask leaves the button live. */
	async handle(approvalId: string, channel: string | undefined, messageTs: string | undefined): Promise<void> {
		const log = this.#ctx.log;
		if (this.#clicks.has(approvalId) || this.#ctx.store?.getCursor(`approval_retry:${approvalId}`) !== undefined) {
			log.info("approval_retry_ignored", { id: approvalId, reason: "duplicate" });
			return;
		}
		this.#clicks.add(approvalId);
		const clicked = channel === undefined || messageTs === undefined ? undefined : `${channel}:${messageTs}`;
		const redraw = (note: string, keep = false) => approvalOf(this.#ctx).redrawCards(approvalId, note, clicked, keep);
		const row = this.#ctx.store?.getApproval(approvalId);
		const thread = row?.originThreadRef ? parseThreadRef(row.originThreadRef) : undefined;
		if (row === undefined || row.status !== "expired" || thread === undefined || thread.threadTs === TOP_LEVEL_TS) {
			const reason = row === undefined ? "not_found" : row.status !== "expired" ? row.status : "bad_thread";
			const why =
				reason === "not_found"
					? "승인 기록 없음"
					: reason === "bad_thread"
						? "요청 스레드를 알 수 없음"
						: `상태 ${reason}`;
			log.info("approval_retry_ignored", { id: approvalId, reason });
			await redraw(`⚠️ 다시 요청할 수 없음 (${why})`);
			return;
		}
		const firstLine = row.summary.split("\n")[0] ?? "";
		const posted: { ts?: string } = {};
		try {
			const { outcome } = await ingestOwnerText(
				this.#ctx,
				{ channel: thread.channel, threadTs: thread.threadTs, kind: "ch" },
				`다시 요청: ${cutCodePointSafe(firstLine, 200)}\n(방금 시간 초과로 거부된 승인 요청입니다. 같은 요청을 jabbu_request_approval로 다시 올려 주세요.)`,
				"🔘 다시 요청 (버튼)",
				undefined,
				posted,
			);
			if (outcome !== "dropped" && outcome !== "card_rejected") {
				await redraw(`▶ 다시 요청됨 · ${this.#ctx.clockFormat.format(this.#ctx.clock.now())}`);
				log.info("approval_retry_requested", { id: approvalId, marker: posted.ts, outcome });
				this.#ctx.store?.setCursor(`approval_retry:${approvalId}`, String(this.#ctx.clock.now()));
				return;
			}
			log.warn("approval_retry_inject_rejected", { id: approvalId, reason: "dropped", marker: posted.ts });
		} catch (error) {
			log.warn("approval_retry_inject_rejected", {
				id: approvalId,
				reason: "error",
				marker: posted.ts,
				error: String(error),
			});
		}
		this.#clicks.delete(approvalId);
		await redraw("⚠️ 다시 요청을 넣지 못함 — 스레드에 직접 다시 요청해 주세요", true);
	}
}
