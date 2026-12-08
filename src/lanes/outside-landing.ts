import { cutCodePointSafe } from "../channel/text";
import type { TaskHostOps } from "../tasks/host";
import { CLAIM_SHA, pushedOutside } from "./land";
import { type LandProbeCache, probeLandedOutside } from "./land-outside";
import { closeLaneTreeGone, type LaneTree, leftoverCleanup } from "./lane-tree";
import { laneLeftOfLane } from "./manager-host";
import { archiveForumPost } from "./manager-thread-io";
import type { LaneManagerDeps } from "./manager-types";
import { remoteLandProbeOf } from "./pr-land-remote";
import type { LaneLand, LaneRow } from "./status";
import { defaultGit } from "./verify";

/** What the outside-landing checks need of their lane manager. */
export interface OutsideLandingCtx {
	deps: LaneManagerDeps;
	/** Lanes with a landing running in this process. */
	landing: Set<string>;
	/** Lanes whose close is in flight (a tick must not probe them again). */
	settling: Set<string>;
	/** Skips the probe of a lane while nothing moved. */
	landProbes: LandProbeCache;
	/** Ops of a lane's host (`undefined` is this machine): a remote lane's worktree and its cleanliness are read through them. */
	hostOpsFor(host: string | undefined): TaskHostOps;
	removeWorktree(name: string, input: LaneTree): Promise<string[]>;
	patchLand(name: string, patch: Partial<LaneLand>, entry?: { event: string; detail?: string; sha?: string }): LaneRow;
	dropReviewFiles(lane: LaneRow): void;
	showResult(lane: LaneRow, fresh: boolean): Promise<void>;
	sync(lane: LaneRow, reason: "transition" | "milestone" | "tick"): Promise<LaneRow>;
	recordFollowups(lane: LaneRow): Promise<void>;
}

export function isUnlanded(lane: LaneRow): boolean {
	return lane.status === "closed" && (lane.meta.land?.state === "pending" || lane.meta.land?.state === "blocked");
}

/**
 * A `not-done` worktree lane whose work someone merged into the base branch outside the lane: closed as `landed`, its worktree and branch removed. Only when its last claim's work (made on the lane branch) is in the base branch, merged or squash-merged (`landedOutside`), the worktree is clean and no turn runs. A git call that fails changes nothing and is logged.
 */
export async function closeIfLandedOutside(ctx: OutsideLandingCtx, name: string, now: number): Promise<void> {
	const { store, log } = ctx.deps;
	const lane = store.getLane(name);
	const wasClosed = lane?.status === "closed";
	const claim = lane?.meta.claim;
	// `claimDone` stores the resolved sha; a claim from before that may still say `HEAD`, so `meta.sha` is its fallback.
	const commit =
		claim !== undefined && CLAIM_SHA.test(claim.commit) ? claim.commit : wasClosed ? lane?.meta.sha : undefined;
	const { repo, worktree, branch, baseBranch, baseSha } = lane?.meta ?? {};
	const host = lane?.meta.host;
	if (
		lane === undefined ||
		// A remote lane whose host left `dispatchHosts` is skipped: its tree is not here, so the host reads below
		// could only throw or see a tree that looks gone.
		(host !== undefined && ctx.deps.remoteLane?.dispatchHosts?.()?.[host] === undefined) ||
		!(lane.status === "not-done" || isUnlanded(lane)) ||
		commit === undefined ||
		repo === undefined ||
		worktree === undefined ||
		branch === undefined ||
		baseBranch === undefined ||
		baseSha === undefined ||
		ctx.settling.has(name) ||
		ctx.landing.has(name) ||
		ctx.deps.laneBusy?.(lane.originKey) === true ||
		!(await ctx.landProbes.shouldProbe(defaultGit, name, lane, commit, now))
	)
		return;
	const tree = { repo, worktree, branch };
	// A remote lane's worktree and branch live on its host: what is left of them, and the probe, are read there.
	// Both are inside the try: an unreachable host is a warn-and-skip like any other failed check - the tick
	// tries again later - never a failed tick.
	let standing: string[] = [];
	let found: { sha: string; pushed: boolean } | undefined;
	try {
		standing = await laneLeftOfLane(ctx.deps.remoteLane, (host) => ctx.hostOpsFor(host), lane, tree);
		// Branch gone: the claim-vs-base check still runs first, so work merged outside counts as shipped — a
		// branch deleted by hand must not make the probe throw on every tick. A remote lane's branch is fetched
		// into the local temporary ref and its worktree's cleanliness is read from the host (neither is local).
		found = await probeLandedOutside(
			defaultGit,
			{ repo, worktree, branch, baseBranch, baseSha, claim: commit },
			!standing.some((item) => item.startsWith("브랜치 ")),
			remoteLandProbeOf(ctx.deps.remoteLane, (host) => ctx.hostOpsFor(host), lane, tree, ctx.deps.prTools),
		);
	} catch (error) {
		log.warn("lane_external_land_check_failed", { lane: name, error: cutCodePointSafe(String(error), 300) });
		return;
	}
	const treeGone = standing.length === 0;
	if (found === undefined) {
		if (!treeGone || ctx.landing.has(name)) return;
		log.warn("lane_tree_gone", { lane: name, worktree, branch });
		await ctx.showResult(await ctx.sync(closeLaneTreeGone(store, lane), "transition"), false);
		return;
	}
	// Read again: an owner message or a new claim may have come meanwhile. A landing started during the checks
	// holds the lane in #landing while its state reads "pending", so the set is re-checked (no landed patch here).
	const current = store.getLane(name);
	if (
		current === undefined ||
		ctx.landing.has(name) ||
		current.status !== lane.status ||
		(wasClosed
			? current.meta.land?.state !== lane.meta.land?.state || current.meta.sha !== lane.meta.sha
			: current.meta.claim?.claimedAt !== claim?.claimedAt)
	)
		return;
	if (ctx.deps.laneBusy?.(lane.originKey) === true) return;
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
		if (landed !== undefined) await ctx.deps.wikiNotes?.laneLanded(landed);
		// An idle child of this lane still has the worktree as its cwd.
		await ctx.deps.stopWhenIdle(lane.originKey);
	} catch (error) {
		settleError = cutCodePointSafe(String(error), 200);
	}
	// A turn may have started while the landing was prepared: leave the worktree, like discard does. The tick
	// only revisits unlanded lanes, so a skipped removal is recorded on `land.cleanup` instead of retried.
	const busy = ctx.deps.laneBusy?.(lane.originKey) === true;
	const left = busy
		? await laneLeftOfLane(ctx.deps.remoteLane, (host) => ctx.hostOpsFor(host), lane, tree)
		: await ctx.removeWorktree(name, tree);
	const cleanup =
		settleError !== undefined
			? `정리 재시도 필요: ${settleError}${left.length > 0 ? ` — ${leftoverCleanup(left)}` : ""}`
			: left.length > 0
				? leftoverCleanup(left)
				: undefined;
	const row = cleanup === undefined ? store.getLane(name) : ctx.patchLand(name, { cleanup });
	if (settleError !== undefined) log.warn("lane_external_land_settle_failed", { lane: name, error: settleError });
	if (left.length > 0)
		log.warn(busy ? "lane_external_land_deferred" : "lane_external_land_cleanup_left", {
			lane: name,
			left: left.join(", "),
		});
	ctx.dropReviewFiles(row ?? lane);
	// As on every landing path: refresh the Outcome card (no stale 머지 대기 buttons) and record leftovers.
	if (row !== undefined) await ctx.showResult(await ctx.sync(row, "transition"), false);
	if (row !== undefined) await ctx.recordFollowups(row);
	if (row !== undefined) await archiveForumPost(ctx.deps, row);
}

/**
 * A `merged-not-pushed` lane whose merge reached `origin/<baseBranch>` afterwards (`pushedOutside`): becomes
 * `landed` with `pushed`, so its root and card stop showing ⚠️. A git call that fails changes nothing and is logged.
 */
function isStillMergedNotPushed(ctx: OutsideLandingCtx, lane: LaneRow | undefined, sha: string): boolean {
	return (
		lane?.status === "closed" &&
		lane.meta.land?.state === "merged-not-pushed" &&
		lane.meta.sha === sha &&
		!ctx.landing.has(lane.name)
	);
}

export async function markPushedOutside(ctx: OutsideLandingCtx, name: string): Promise<void> {
	const { store, log } = ctx.deps;
	const lane = store.getLane(name);
	const { repo, baseBranch, sha } = lane?.meta ?? {};
	if (!isStillMergedNotPushed(ctx, lane, sha ?? "")) return;
	if (repo === undefined || baseBranch === undefined || sha === undefined) return;
	const pushed = await pushedOutside(ctx.deps.landGit ?? defaultGit, { repo, baseBranch, sha }).catch(
		(error: unknown) => {
			log.warn("lane_pushed_outside_check_failed", { lane: name, error: cutCodePointSafe(String(error), 300) });
			return false;
		},
	);
	if (!pushed) return;
	// Read again: a reopen or a landing during the git check must not get a `landed` patch.
	if (!isStillMergedNotPushed(ctx, store.getLane(name), sha)) return;
	const row = ctx.patchLand(
		name,
		{ state: "landed", reason: undefined, pushed: `origin/${baseBranch}` },
		{ event: "landed", sha, detail: `push origin/${baseBranch} · 레인 밖에서 push됨` },
	);
	log.info("lane_pushed_outside", { lane: name, sha, pushed: `origin/${baseBranch}` });
	await ctx.deps.wikiNotes?.laneLanded(row);
	await ctx.showResult(await ctx.sync(row, "transition"), false);
	await archiveForumPost(ctx.deps, row);
}
