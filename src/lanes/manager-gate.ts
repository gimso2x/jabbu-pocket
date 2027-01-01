// 닫힌 레인의 독립 리뷰(게이트 슬롯·영수증 기록)를 맡는다. manager.ts의 줄 수 래칫 안에서 이 주제를 나눠 둔다.
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { LaneReview } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";
import type { LaneCore } from "./core";
import { noReviewerReceipt } from "./gate-receipts";
import { REVIEW_FILE_SUFFIXES } from "./manager-constants";
import { formatConfidence, reviewLane, reviewModelWarning } from "./review";

/**
 * Runs the independent review of the closed lane's claim commit (one review at a time across lanes) and records
 * its receipt, then announces the lane again with it. A review killed by `stop()` records nothing (the tick after
 * the restart reviews again); one whose lane moved on meanwhile (reopened) is not recorded either.
 */
export async function reviewClosed(
	core: LaneCore,
	name: string,
	review: { model: string; timeoutMs: number },
	announce: (name: string) => Promise<void>,
	staleReason?: string,
): Promise<void> {
	const { store, log, clock } = core.deps;
	const abort = new AbortController();
	let recorded = false;
	try {
		let receipt: LaneReview;
		const free = await core.reviewSlot();
		try {
			const lane = store.getLane(name);
			if (core.stopped || lane?.status !== "closed" || lane.meta.sha === undefined) return;
			core.checkAborts.set(abort, undefined);
			const reviewer = core.deps.reviewer;
			log.info("lane_review_started", { lane: name, sha: lane.meta.sha, model: review.model });
			receipt =
				reviewer === undefined
					? noReviewerReceipt(lane.meta.sha, review.model, clock.now())
					: await reviewLane(
							{ lane, model: review.model, timeoutMs: review.timeoutMs, signal: abort.signal },
							{
								...reviewer,
								headOf: (worktree) => core.ops.headOf(worktree),
								now: () => clock.now(),
								log,
							},
						);
		} finally {
			core.checkAborts.delete(abort);
			free();
		}
		if (abort.signal.aborted) {
			log.info("lane_review_stopped", { lane: name });
			return;
		}
		const current = store.getLane(name);
		if (current?.meta.sha !== receipt.sha) {
			log.info("lane_review_stale", { lane: name, sha: receipt.sha });
			if (current !== undefined) dropReviewFiles(core, current);
			return;
		}
		const { workerModel, tier, parentOrigin } = current.meta;
		const modelWarning = reviewModelWarning({
			workerModel,
			workerTier: tier,
			reviewModel: receipt.model,
			// Without the conversation that started the lane, the tiers it chose from are unknown.
			tierModels: parentOrigin === undefined ? undefined : core.deps.laneModels?.(parentOrigin),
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
		if (state !== "pending" && state !== "blocked") dropReviewFiles(core, row);
		recorded = true;
	} finally {
		core.release("reviewing", { name });
	}
	if (recorded) await announce(name);
}

/** `text` with every RegExp metacharacter escaped, so a lane id is matched literally. */
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Removes the lane's review files (`<reviewsDir>/<laneId>-<12 hex>.diff`, `.omp.yml` and the
 * `.cwd` directories); the match is anchored to the file shape, so dropping `foo` never takes `foo-bar`'s
 * files. A missing one is no error, a failure is logged.
 */
export function dropReviewFiles(core: LaneCore, lane: LaneRow): void {
	const dir = core.deps.reviewer?.reviewsDir;
	if (dir === undefined) return;
	const suffix = REVIEW_FILE_SUFFIXES.map((suffix) => escapeRegExp(suffix.slice(1))).join("|");
	const reviewFile = new RegExp(`^${escapeRegExp(lane.meta.laneId ?? lane.name)}-[0-9a-f]{12}\\.(?:${suffix})$`);
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT")
			core.deps.log.warn("lane_review_files_unreadable", { lane: lane.name, error: String(error) });
		return;
	}
	for (const entry of entries) {
		if (!reviewFile.test(entry)) continue;
		try {
			rmSync(join(dir, entry), { force: true, recursive: true });
		} catch (error) {
			core.deps.log.warn("lane_review_file_remove_failed", { lane: lane.name, file: entry, error: String(error) });
		}
	}
}
