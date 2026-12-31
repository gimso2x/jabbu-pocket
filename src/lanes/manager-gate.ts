// 닫힌 레인의 독립 리뷰(게이트 슬롯·영수증 기록)를 맡는다. manager.ts의 줄 수 래칫 안에서 이 주제를 나눠 둔다.
import type { LaneReview } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";
import { noReviewerReceipt } from "./gate-receipts";
import type { GateSlot } from "./gate-slot";
import type { LaneHostOps } from "./host";
import type { LaneManagerDeps } from "./manager-types";
import { formatConfidence, reviewLane, reviewModelWarning } from "./review";

/** What the review gate needs of its lane manager. */
export interface GateCtx {
	deps: LaneManagerDeps;
	ops: LaneHostOps;
	reviewing: Set<string>;
	checkAborts: Set<AbortController>;
	stopped(): boolean;
	reviewSlot: GateSlot;
	announce(name: string): Promise<void>;
	dropReviewFiles(lane: LaneRow): void;
}

/** Runs the independent review of a closed lane's claim commit. */
export class GateHost {
	readonly #ctx: GateCtx;

	constructor(ctx: GateCtx) {
		this.#ctx = ctx;
	}

	/**
	 * Runs the independent review of the closed lane's claim commit (one review at a time across lanes) and records
	 * its receipt, then announces the lane again with it. A review killed by `stop()` records nothing (the tick after
	 * the restart reviews again); one whose lane moved on meanwhile (reopened) is not recorded either.
	 */
	async review(name: string, review: { model: string; timeoutMs: number }, staleReason?: string): Promise<void> {
		const { store, log, clock } = this.#ctx.deps;
		const abort = new AbortController();
		let recorded = false;
		try {
			let receipt: LaneReview;
			const free = await this.#ctx.reviewSlot();
			try {
				const lane = store.getLane(name);
				if (this.#ctx.stopped() || lane?.status !== "closed" || lane.meta.sha === undefined) return;
				this.#ctx.checkAborts.add(abort);
				const reviewer = this.#ctx.deps.reviewer;
				log.info("lane_review_started", { lane: name, sha: lane.meta.sha, model: review.model });
				receipt =
					reviewer === undefined
						? noReviewerReceipt(lane.meta.sha, review.model, clock.now())
						: await reviewLane(
								{ lane, model: review.model, timeoutMs: review.timeoutMs, signal: abort.signal },
								{
									...reviewer,
									headOf: (worktree) => this.#ctx.ops.headOf(worktree),
									now: () => clock.now(),
									log,
								},
							);
			} finally {
				this.#ctx.checkAborts.delete(abort);
				free();
			}
			if (abort.signal.aborted) {
				log.info("lane_review_stopped", { lane: name });
				return;
			}
			const current = store.getLane(name);
			if (current?.meta.sha !== receipt.sha) {
				log.info("lane_review_stale", { lane: name, sha: receipt.sha });
				if (current !== undefined) this.#ctx.dropReviewFiles(current);
				return;
			}
			const { workerModel, tier, parentOrigin } = current.meta;
			const modelWarning = reviewModelWarning({
				workerModel,
				workerTier: tier,
				reviewModel: receipt.model,
				// Without the conversation that started the lane, the tiers it chose from are unknown.
				tierModels: parentOrigin === undefined ? undefined : this.#ctx.deps.laneModels?.(parentOrigin),
			});
			const label = receipt.verdict === "inconclusive" ? "확인 불가" : receipt.verdict;
			const row = store.patchLane(
				name,
				{
					event: "review",
					detail: `${receipt.confidence === undefined ? label : `${label} ${formatConfidence(receipt.confidence)}`} · ${receipt.model}${staleReason === undefined ? "" : ` · 재검사(${staleReason})`}`,
					sha: receipt.sha,
				},
				{
					review: {
						...receipt,
						...(modelWarning === undefined ? {} : { modelWarning }),
						attempts: current.meta.review?.sha === receipt.sha ? 2 : 1,
					},
				},
			);
			log.info("lane_reviewed", {
				lane: name,
				sha: receipt.sha,
				verdict: receipt.verdict,
				reason: receipt.reason ?? "",
				...(receipt.confidence === undefined ? {} : { confidence: receipt.confidence }),
				...(modelWarning === undefined ? {} : { modelWarning }),
			});
			// The owner merged or discarded it while the review ran: that landing's cleanup may have come first.
			const state = row.meta.land?.state;
			if (state !== "pending" && state !== "blocked") this.#ctx.dropReviewFiles(row);
			recorded = true;
		} finally {
			this.#ctx.reviewing.delete(name);
		}
		if (recorded) await this.#ctx.announce(name);
	}
}
