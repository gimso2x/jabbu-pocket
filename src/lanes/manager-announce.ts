// 닫힌 레인의 Outcome 카드와 그 앞의 독립 리뷰(게이트 슬롯·영수증 기록)를 맡는다.
import { cutCodePointSafe } from "../channel/text";
import { isRetryableReviewFormatFailure, type LaneChanges, type LaneReview } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";
import { computeLaneChanges } from "./changes";
import type { LaneCore } from "./core";
import { noReviewerReceipt } from "./gate-receipts";
import { confidentBand, laneLandBlockers, receiptNowOf, receiptStaleOf } from "./land";
import { autoLandHeld, requestLand } from "./manager-landing";
import { drawLandingCard, dropReviewFiles } from "./manager-result";
import { editCard, ownerOf, postCard, retireStaleCards } from "./manager-thread-io";
import { retireCard } from "./proof-card-guard";
import { formatConfidence, reviewLane, reviewModelWarning } from "./review";
import { primeGateChanges } from "./runtime";

/**
 * The Outcome card of a closed lane whose landing nobody asked for yet. With `taskAutoLand` and no blocker the card
 * is news and the core lands the lane at once; otherwise the card asks (`머지`·`폐기`), naming why it was not
 * merged unasked. A card that could not be posted leaves the lane as it is: the next tick tries again, so nothing
 * is merged under an announcement the owner never saw.
 */
export async function announceLane(core: LaneCore, name: string): Promise<void> {
	const { store, log } = core.deps;
	// A running review announces the lane itself when it ends.
	if (core.held("announcing", { name }) || core.held("landing", { name }) || core.held("reviewing", { name })) return;
	core.take("announcing", { name });
	try {
		const lane = store.getLane(name);
		const waiting = (row: LaneRow | undefined): row is LaneRow =>
			row?.status === "closed" &&
			row.meta.land?.state === "pending" &&
			row.meta.land.cardTs === undefined &&
			row.meta.land.requestedBy === undefined;
		if (!waiting(lane)) return;
		const repo = lane.meta.repo ?? lane.cwd;
		const landConfig = lane.meta.externalPr === undefined ? (await core.deps.landMode?.(repo))?.config : undefined;
		const prMode = lane.meta.land?.mode === "pr" || landConfig?.mode === "pr";
		const policy = core.deps.autoLandPolicy?.();
		let skipped: string[] | undefined;
		if (policy !== undefined) {
			await primeGateChanges(lane.meta);
			const now = receiptNowOf(policy);
			const reviewStale = receiptStaleOf(lane.meta.review, now);
			const matched = await core.matcher(repo, policy.repos);
			const frozen = core.deps.frozen?.() !== undefined;
			const held = autoLandHeld(core, name);
			// Whether to review is judged without the review's own reasons: its missing receipt would hold it forever.
			const { review, ...withoutReview } = policy;
			// A lane in the confident band is held back by its risk only until its review: judge it at that band's top.
			const band = confidentBand(lane.meta.risk, policy);
			const gate = band === undefined ? withoutReview : { ...withoutReview, maxRisk: band.maxRisk };
			// Only a lane the review alone holds back is reviewed, one commit once; a malformed VERDICT line gets one retry.
			if (
				review !== undefined &&
				held.length === 0 &&
				(lane.meta.review?.sha !== lane.meta.sha ||
					reviewStale !== undefined ||
					isRetryableReviewFormatFailure(lane.meta.review, lane.meta.sha)) &&
				laneLandBlockers(lane, gate, matched, frozen, now, prMode).length === 0
			) {
				// Up to 30 minutes: in the background, so the tick that announces never waits for it.
				core.take("reviewing", { name });
				if (reviewStale !== undefined) log.info("receipt_stale", { lane: name, kind: "review", reason: reviewStale });
				core.spawn(name, async () => reviewClosed(core, name, review, reviewStale));
				return;
			}
			skipped = [...held, ...laneLandBlockers(lane, policy, matched, frozen, now, prMode)];
		}
		const auto = skipped !== undefined && skipped.length === 0;
		// The card says what the merge does, so a `lanes.land` mode `pr` is recorded before it goes up (see `runLanding`).
		const decided = prMode ? core.patchLand(name, { mode: "pr", autoMerge: landConfig?.autoMerge !== false }) : lane;
		// Once per claim commit (a restart keeps it): the row returned by the patch is what the first card shows.
		const shown = decided.meta.changes?.sha === decided.meta.sha ? decided : await recordChanges(core, decided);
		const cardTs = await postCard(
			core.deps,
			shown,
			auto ? { kind: "auto" } : { kind: "ask", ownerUserId: ownerOf(core.deps, lane), skipped },
		);
		if (cardTs === undefined) return;
		// Read and written with no `await` between: the lane may have moved on while the card went up.
		const current = store.getLane(name);
		const land = current?.meta.land;
		if (
			current?.status !== "closed" ||
			current.meta.claim?.claimedAt !== lane.meta.claim?.claimedAt ||
			land?.state !== "pending" ||
			land.cardTs !== undefined
		) {
			// Reopened, claimed again or merged meanwhile: nobody follows this card. Recorded first, so a failed edit is retried.
			if (current !== undefined) retireCard(store, current, cardTs);
			return await editCard(core.deps, current ?? shown, cardTs, { kind: "superseded" });
		}
		await retireStaleCards(core.deps, core.patchLand(name, { cardTs }), cardTs);
		if (skipped !== undefined && !auto) log.info("lane_autoland_skipped", { lane: name, reasons: skipped.join(" | ") });
		// The owner asked for the merge while the card went up, or a `멈춰` then keeps it with the owner: the card says so.
		if (land.requestedBy !== undefined || (auto && land.autoLandHeld !== undefined))
			await drawLandingCard(core, name, cardTs);
		else if (auto) await requestLand(core, name, "auto");
	} finally {
		// In the same step as the return: the `announce` a review ends with finds `announcing` free.
		core.release("announcing", { name });
	}
}

/**
 * Records what the lane's claim commit changed and which unmerged lanes or base commits touched the same files, for
 * the Outcome card only (nothing decides on it). A computation that throws is recorded as its `error`.
 */
async function recordChanges(core: LaneCore, lane: LaneRow): Promise<LaneRow> {
	const { store, log } = core.deps;
	let changes: LaneChanges;
	try {
		changes = await computeLaneChanges(lane, store.listLanes(), core.deps.changesGit);
	} catch (error) {
		changes = {
			sha: lane.meta.sha ?? "",
			files: 0,
			insertions: 0,
			deletions: 0,
			top: [],
			overlaps: [],
			baseDrift: [],
			error: cutCodePointSafe(String(error), 200),
		};
	}
	if (changes.error !== undefined) log.warn("lane_changes_failed", { lane: lane.name, error: changes.error });
	// The owner may have reopened the lane while git ran: a reopened lane keeps no changes of its old commit.
	if (store.getLane(lane.name)?.meta.sha !== lane.meta.sha) return lane;
	return store.patchLane(lane.name, undefined, { changes });
}

/**
 * Runs the independent review of the closed lane's claim commit (one review at a time across lanes) and records
 * its receipt, then announces the lane again with it. A review killed by `stop()` records nothing (the tick after
 * the restart reviews again); one whose lane moved on meanwhile (reopened) is not recorded either.
 */
async function reviewClosed(
	core: LaneCore,
	name: string,
	review: { model: string; timeoutMs: number },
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
	if (recorded) await core.announce(name);
}
