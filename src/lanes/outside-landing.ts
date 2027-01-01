import { cutCodePointSafe } from "../channel/text";
import type { LaneLand } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";
import type { LaneCore } from "./core";
import { keptIgnoredRefusal } from "./host-sync";
import { CLAIM_SHA, probeLandedOutside, pushedOutside } from "./land-outside";
import { archiveLaneProgress, preserveLaneArtifacts } from "./lane-artifacts";
import { closeLaneTreeGone, laneTreeLeft, leftoverCleanup } from "./lane-tree";
import { dropReviewFiles } from "./manager-gate";
import { recordFollowups, showLaneResult } from "./manager-result";
import { laneStartOf } from "./status";
import { defaultGit } from "./verify";

export function isUnlanded(lane: LaneRow): boolean {
	return lane.status === "closed" && (lane.meta.land?.state === "pending" || lane.meta.land?.state === "blocked");
}

/**
 * A `not-done` worktree lane whose work someone merged into the base branch outside the lane: closed as `landed`, its worktree and branch removed (both left when the worktree holds ignored files worth keeping). Only when its last claim's work (made on the lane branch) is in the base branch, merged or squash-merged (`standingProofs`), the worktree is clean and no turn runs. A git call that fails changes nothing and is logged.
 */
export async function closeIfLandedOutside(core: LaneCore, name: string, now: number): Promise<void> {
	const { store, log } = core.deps;
	const lane = store.getLane(name);
	const wasClosed = lane?.status === "closed";
	const claim = lane?.meta.claim;
	// `claimDone` stores the resolved sha; a claim from before that may still say `HEAD`, so `meta.sha` is its fallback.
	const commit =
		claim !== undefined && CLAIM_SHA.test(claim.commit) ? claim.commit : wasClosed ? lane?.meta.sha : undefined;
	const { repo, worktree, branch, baseBranch, baseSha } = lane?.meta ?? {};
	if (
		lane === undefined ||
		!(lane.status === "not-done" || isUnlanded(lane)) ||
		commit === undefined ||
		repo === undefined ||
		worktree === undefined ||
		branch === undefined ||
		baseBranch === undefined ||
		baseSha === undefined ||
		core.held("settling", lane) ||
		core.held("landing", lane) ||
		core.deps.laneBusy?.(lane.originKey) === true ||
		!(await core.landProbes.shouldProbe(defaultGit, name, lane, commit, now))
	)
		return;
	const tree = { repo, worktree, branch };
	// Both reads are inside the try: a failed check is a warn-and-skip - the tick tries again later - never a failed tick.
	let standing: string[] = [];
	let found: { sha: string; pushed: boolean } | undefined;
	try {
		standing = await laneTreeLeft(defaultGit, tree);
		// Branch gone: the claim-vs-base check still runs first, so work merged outside counts as shipped — a
		// branch deleted by hand must not make the probe throw on every tick.
		found = await probeLandedOutside(
			defaultGit,
			{ repo, worktree, branch, baseBranch, baseSha, start: laneStartOf(lane), claim: commit },
			!standing.some((item) => item.startsWith("브랜치 ")),
		);
	} catch (error) {
		log.warn("lane_external_land_check_failed", { lane: name, error: cutCodePointSafe(String(error), 300) });
		return;
	}
	const treeGone = standing.length === 0;
	if (found === undefined) {
		if (!treeGone || core.held("landing", lane)) return;
		log.warn("lane_tree_gone", { lane: name, worktree, branch });
		await showLaneResult(core.deps, await core.sync(closeLaneTreeGone(store, lane), "transition"), false);
		return;
	}
	// Read again: an owner message or a new claim may have come meanwhile. A landing started during the checks
	// holds the lane's `landing` lock while its state reads "pending", so the lock is re-checked (no landed patch here).
	const current = store.getLane(name);
	if (
		current === undefined ||
		core.held("landing", lane) ||
		current.status !== lane.status ||
		(wasClosed
			? current.meta.land?.state !== lane.meta.land?.state || current.meta.sha !== lane.meta.sha
			: current.meta.claim?.claimedAt !== claim?.claimedAt)
	)
		return;
	if (core.deps.laneBusy?.(lane.originKey) === true) return;
	const { sha, pushed } = found;
	const land: LaneLand = { state: "landed", attempts: 0, ...(pushed ? { pushed: `origin/${baseBranch}` } : {}) };
	const landedEntry = { event: "landed", sha, detail: `레인 밖에서 머지됨 · claim ${sha.slice(0, 12)}` };
	const landedMeta = { sha, milestone: undefined, milestoneEvidence: undefined, land };
	if (wasClosed) store.patchLane(name, landedEntry, landedMeta);
	else store.transitionLane(name, "closed", landedEntry, landedMeta);
	log.info("lane_landed_outside", { lane: name, sha, pushed: pushed ? `origin/${baseBranch}` : "none" });
	// Before the worktree and branch go. A failure here must not orphan the worktree: the lane is already
	// landed, so no later tick retries this close — the failure is recorded for a retry by hand instead.
	let settleError: string | undefined;
	try {
		const landed = store.getLane(name);
		if (landed !== undefined) await core.deps.wikiNotes?.laneLanded(landed);
		// An idle child of this lane still has the worktree as its cwd.
		await core.deps.stopWhenIdle(lane.originKey);
	} catch (error) {
		settleError = cutCodePointSafe(String(error), 200);
	}
	// A turn may have started while the landing was prepared: leave the worktree, like discard does. The tick
	// only revisits unlanded lanes, so a skipped removal is recorded on `land.cleanup` instead of retried.
	const running = core.deps.laneBusy?.(lane.originKey) === true;
	// Ignored files (`.env`) go with a forced worktree removal: the same check as the landing's own cleanup. A git
	// that rejects counts as a listing that failed, as no later tick comes back to record it.
	const listGit = core.deps.landGit ?? defaultGit;
	const refused = running
		? undefined
		: await keptIgnoredRefusal(
				(args) => listGit(args).catch((error: unknown) => ({ code: -1, stdout: "", stderr: String(error) })),
				worktree,
				{
					preserveEvidence: () => preserveLaneArtifacts(core.deps, name, worktree),
					archiveProgress: () => archiveLaneProgress(core.deps, name, worktree),
				},
			);
	// Read again: the check above takes a while.
	const busy = running || core.deps.laneBusy?.(lane.originKey) === true;
	const left =
		refused !== undefined ? [] : busy ? await laneTreeLeft(defaultGit, tree) : await core.removeWorktree(name, tree);
	const note = refused ?? (left.length > 0 ? leftoverCleanup(left) : undefined);
	const cleanup =
		settleError === undefined ? note : `정리 재시도 필요: ${settleError}${note === undefined ? "" : ` — ${note}`}`;
	const row = cleanup === undefined ? store.getLane(name) : core.patchLand(name, { cleanup });
	if (settleError !== undefined) log.warn("lane_external_land_settle_failed", { lane: name, error: settleError });
	if (refused !== undefined) log.warn("lane_external_land_cleanup_left", { lane: name, reason: refused });
	else if (left.length > 0)
		log.warn(busy ? "lane_external_land_deferred" : "lane_external_land_cleanup_left", {
			lane: name,
			left: left.join(", "),
		});
	dropReviewFiles(core, row ?? lane);
	// As on every landing path: refresh the Outcome card (no stale 머지 대기 buttons) and record leftovers.
	if (row !== undefined) await showLaneResult(core.deps, await core.sync(row, "transition"), false);
	if (row !== undefined) await recordFollowups(core.deps, row);
}

/**
 * A `merged-not-pushed` lane whose merge reached `origin/<baseBranch>` afterwards (`pushedOutside`): becomes
 * `landed` with `pushed`, so its root and card stop showing ⚠️. A git call that fails changes nothing and is logged.
 */
function isStillMergedNotPushed(core: LaneCore, lane: LaneRow | undefined, sha: string): boolean {
	return (
		lane?.status === "closed" &&
		lane.meta.land?.state === "merged-not-pushed" &&
		lane.meta.sha === sha &&
		!core.held("landing", lane)
	);
}

export async function markPushedOutside(core: LaneCore, name: string): Promise<void> {
	const { store, log } = core.deps;
	const lane = store.getLane(name);
	const { repo, baseBranch, sha } = lane?.meta ?? {};
	if (!isStillMergedNotPushed(core, lane, sha ?? "")) return;
	if (lane === undefined || repo === undefined || baseBranch === undefined || sha === undefined) return;
	const at = { repo, baseBranch, sha, start: laneStartOf(lane) };
	const pushed = await pushedOutside(core.deps.landGit ?? defaultGit, at).catch((error: unknown) => {
		log.warn("lane_pushed_outside_check_failed", { lane: name, error: cutCodePointSafe(String(error), 300) });
		return false;
	});
	if (!pushed) return;
	// Read again: a reopen or a landing during the git check must not get a `landed` patch.
	if (!isStillMergedNotPushed(core, store.getLane(name), sha)) return;
	const row = core.patchLand(
		name,
		{ state: "landed", reason: undefined, pushed: `origin/${baseBranch}` },
		{ event: "landed", sha, detail: `push origin/${baseBranch} · 레인 밖에서 push됨` },
	);
	log.info("lane_pushed_outside", { lane: name, sha, pushed: `origin/${baseBranch}` });
	await core.deps.wikiNotes?.laneLanded(row);
	await showLaneResult(core.deps, await core.sync(row, "transition"), false);
}
