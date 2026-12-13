// 닫힌 레인의 독립 리뷰와 실행 QA(게이트 슬롯·영수증 기록)를 맡는다. manager.ts의 줄 수 래칫 안에서 이 주제를 나눠 둔다.
import type { LaneQa, LaneReview } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";
import type { LaneQaPolicy } from "../tasks/auto-land-policy";
import type { TaskHostOps } from "../tasks/host";
import { noQaReceipt, noReviewerReceipt } from "./gate-receipts";
import type { LaneManagerDeps } from "./manager-types";
import { type GateSlot, qaDepsOf, runLaneQa, untilAborted } from "./qa";
import { formatConfidence, reviewLane } from "./review";

/** What the review and QA gates need of their lane manager. */
export interface GateCtx {
	deps: LaneManagerDeps;
	ops: TaskHostOps;
	reviewing: Set<string>;
	/** The lane's running QA: its abort switch and when its run (not the announce after it) has ended. */
	qaRunning: Map<string, { abort: AbortController; ended: Promise<void> }>;
	checkAborts: Set<AbortController>;
	stopped(): boolean;
	reviewSlot: GateSlot;
	qaSlot: GateSlot;
	spawn(lane: string, work: () => Promise<void>): void;
	announce(name: string): Promise<void>;
	dropReviewFiles(lane: LaneRow): void;
}

/** Runs the independent review and the run QA of a closed lane's claim commit. */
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
			const label = receipt.verdict === "inconclusive" ? "확인 불가" : receipt.verdict;
			const row = store.patchLane(
				name,
				{
					event: "review",
					detail: `${receipt.confidence === undefined ? label : `${label} ${formatConfidence(receipt.confidence)}`} · ${receipt.model}${staleReason === undefined ? "" : ` · 재검사(${staleReason})`}`,
					sha: receipt.sha,
				},
				{ review: { ...receipt, attempts: current?.meta.review?.sha === receipt.sha ? 2 : 1 } },
			);
			log.info("lane_reviewed", {
				lane: name,
				sha: receipt.sha,
				verdict: receipt.verdict,
				reason: receipt.reason ?? "",
				...(receipt.confidence === undefined ? {} : { confidence: receipt.confidence }),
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

	/** Starts the run QA in the background, registered before any await (a landing or discard finds it at once). */
	startQa(name: string, qa: LaneQaPolicy, staleReason?: string): void {
		const abort = new AbortController();
		const ended = Promise.withResolvers<void>();
		this.#ctx.qaRunning.set(name, { abort, ended: ended.promise });
		this.#ctx.spawn(name, () => this.#qa(name, qa, abort, ended.resolve, staleReason));
	}

	/**
	 * Runs the QA of the closed lane's claim commit (in the QA slot: one QA at a time while reviews keep their own
	 * wider one) and records its receipt, then announces the lane again with it. An aborted QA (a landing, a discard,
	 * `!reopen`, `stop()`) records nothing, and neither does one whose lane was landed or moved to another commit
	 * meanwhile: the lane is read again right before the write.
	 */
	async #qa(
		name: string,
		qa: LaneQaPolicy,
		abort: AbortController,
		end: () => void,
		staleReason?: string,
	): Promise<void> {
		const { store, log, clock } = this.#ctx.deps;
		let recorded = false;
		try {
			let receipt: LaneQa;
			const slot = this.#ctx.qaSlot();
			const free = await untilAborted(slot, abort.signal);
			if (free === undefined) {
				// Aborted while waiting: the place in the queue is taken already, so it is given back when it comes.
				void slot.then((late) => late());
				log.info("lane_qa_stopped", { lane: name });
				return;
			}
			try {
				const lane = store.getLane(name);
				if (this.#ctx.stopped() || abort.signal.aborted || lane?.status !== "closed" || lane.meta.sha === undefined)
					return;
				this.#ctx.checkAborts.add(abort);
				const reviewer = this.#ctx.deps.reviewer;
				log.info("lane_qa_started", { lane: name, sha: lane.meta.sha, model: qa.model });
				receipt =
					reviewer === undefined || this.#ctx.deps.qaWorktreesDir === undefined
						? noQaReceipt(lane.meta.sha, qa.model, clock.now())
						: await runLaneQa(
								{ lane, policy: qa, signal: abort.signal },
								qaDepsOf(reviewer, this.#ctx.deps.qaWorktreesDir, () => clock.now(), log),
							);
			} finally {
				this.#ctx.checkAborts.delete(abort);
				free();
			}
			if (abort.signal.aborted) {
				log.info("lane_qa_stopped", { lane: name });
				return;
			}
			const current = store.getLane(name);
			const land = current?.meta.land;
			if (
				current?.status !== "closed" ||
				current.meta.sha !== receipt.sha ||
				(land?.state !== "pending" && land?.state !== "blocked") ||
				land.requestedBy !== undefined
			) {
				log.info("lane_qa_stale", { lane: name, sha: receipt.sha });
				return;
			}
			const label = receipt.verdict === "inconclusive" ? `확인 불가(${receipt.reason ?? "?"})` : receipt.verdict;
			const redone = staleReason === undefined ? "" : ` · 재검사(${staleReason})`;
			store.patchLane(
				name,
				{ event: "qa", detail: `${label} · ${receipt.model}${redone}`, sha: receipt.sha },
				{ qa: receipt },
			);
			log.info("lane_qa_recorded", {
				lane: name,
				sha: receipt.sha,
				verdict: receipt.verdict,
				reason: receipt.reason ?? "",
			});
			recorded = true;
		} finally {
			// Before the announce: a landing that announce starts must not wait for this QA.
			this.#ctx.qaRunning.delete(name);
			end();
		}
		if (recorded) await this.#ctx.announce(name);
	}

	/** Aborts the lane's running QA and waits until its run ended (its copy removed); at once when none runs. */
	async stopQa(name: string): Promise<void> {
		const running = this.#ctx.qaRunning.get(name);
		if (running === undefined) return;
		running.abort.abort();
		this.#ctx.deps.log.info("lane_qa_aborted", { lane: name });
		await running.ended;
	}
}
