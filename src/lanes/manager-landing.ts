// 닫힌 레인의 반영과 폐기, 반영하지 못했을 때의 되돌림(코어 rebase)을 맡는다.

import { cutCodePointSafe } from "../channel/text";
import type { LaneClaim, LaneLand } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";
import { unmention } from "./chat-text";
import type { LaneCore } from "./core";
import { coreRebase, type LandResult, laneLandBlockers } from "./land";
import { archiveLaneProgress, preserveLaneArtifacts } from "./lane-artifacts";
import { treeOf } from "./lane-tree";
import { AUTO_LAND_OFF, LAND_ATTEMPTS_MAX, LAND_ERRORS_MAX } from "./manager-constants";
import { drawLandingCard, finishLanding, holdReworkWhileFrozen, showLaneResult } from "./manager-result";
import { settleInBackground } from "./manager-settle";
import { discardText } from "./manager-text";
import { editCard, postInThread } from "./manager-thread-io";
import type { LaneCoreRebase, LaneRequestOutcome } from "./manager-types";
import { PR_LAND_POLL_MS } from "./pr-land-steps";
import { resetRunMeta, rewindStaleLanding } from "./proof-card-guard";
import { primeGateChanges } from "./runtime";
import { landWithdrawn, OWNER_PAUSE_HELD } from "./status";
import { buildRebasePrompt } from "./trigger";
import { defaultGit } from "./verify";

/** The owner's `머지해` while the run a `멈춰` held is still ending (the tick goes on after it). */
const LAND_AGAIN_TEXT = "⏳ 머지를 다시 걸었습니다 — 지금 도는 확인이 끝나는 대로 이어 갑니다.";
const LAND_HELD_TEXT =
	"⏸ 오너가 멈춰 머지를 보류했습니다. 바뀐 것은 없습니다 — `머지해`나 `머지` 버튼으로 다시 시작합니다.";
const LAND_WITHDRAWN_FAILED_TEXT =
	"⏸ 오너가 멈춰 머지를 보류했습니다. 하던 단계는 git 또는 호스트 오류로 끝나지 않았습니다 — `머지해`라고 하면 이어서 다시 합니다.";
/** A landing deferred because the lane's turn is running (the tick retries it). */
const LAND_DEFERRED_TEXT =
	"⏳ 레인이 마무리 보고를 쓰는 중이라, 끝나는 대로 머지합니다. 결과는 이 스레드의 카드에 표시됩니다.";
/** A discard refused because the lane's turn is running. */
const LANE_DISCARD_BUSY_TEXT = "레인이 아직 마무리 보고를 쓰는 중입니다. 끝난 뒤 다시 시도해 주세요.";

/** What the core's rebase did to the lane's commit, as the owner reads it. */
const movedText = (rebase: { oldSha: string; newSha: string }): string =>
	`${rebase.oldSha.slice(0, 12)}→${rebase.newSha.slice(0, 12)}`;

/** `[reason]` while an apply code rollback holds auto-merge (`autoland.hold`, logged `task_autoland_held`); `[]` otherwise. */
export function autoLandHeld(core: LaneCore, name: string): string[] {
	const hold = core.deps.autoLandHold?.();
	if (hold === undefined) return [];
	core.deps.log.info("task_autoland_held", { lane: name, reason: hold });
	return [`autoland.hold: ${hold}`];
}

/**
 * Lands a closed lane: the owner's `머지` button or `머지해` (`owner`, allowed while frozen — a freeze holds only
 * what the bot does on its own), or `taskAutoLand` (`auto`). Only a `pending` or `blocked` landing takes it, and
 * one lane lands once at a time. The owner's request always pushes `origin/<baseBranch>`; an auto-merge pushes
 * because it only happens inside `taskAutoLand.repos`.
 */
export async function requestLand(core: LaneCore, name: string, by: "owner" | "auto"): Promise<LaneRequestOutcome> {
	const { store } = core.deps;
	const lane = store.getLane(name);
	const land = lane?.meta.land;
	if (lane?.meta.externalPr !== undefined)
		return { handled: false, text: "외부 PR 레인은 base에 머지하지 않습니다 — PR 게시를 쓰세요." };
	if (lane?.status !== "closed" || land === undefined || (land.state !== "pending" && land.state !== "blocked"))
		return { handled: false, text: `머지할 상태가 아닙니다 (${land?.state ?? lane?.status ?? "레인 없음"}).` };
	if (core.held("landing", { name })) {
		if (by !== "owner" || !landWithdrawn(land)) return { handled: false, text: "이미 머지가 진행 중입니다." };
		// `멈춰` took this run's request back and the owner asks again before it ended: recorded, the tick goes on.
		core.patchLand(name, { requestedBy: by, reason: undefined }, { event: "land_requested", detail: by });
		if (land.cardTs !== undefined) await drawLandingCard(core, name, land.cardTs);
		return { handled: true, text: LAND_AGAIN_TEXT };
	}
	return asLanding(core, name, async () => {
		// Recorded before any git runs: a restart finds the landing begun and the tick finishes it.
		core.patchLand(
			name,
			{
				state: "pending",
				requestedBy: by,
				reason: undefined,
				// The owner's request waits for the PR's new head afresh, whatever step the landing is at.
				...(by === "owner" && land.prLand !== undefined
					? { prLand: { ...land.prLand, headWaitSince: undefined } }
					: {}),
			},
			{ event: "land_requested", detail: by },
		);
		const queued = core.deps.laneBusy?.(lane.originKey) === true;
		// The owner's click is answered on the card at once (the buttons go); an auto-merge card already says so.
		if (by === "owner" && land.cardTs !== undefined)
			await editCard(core.deps, lane, land.cardTs, { kind: "merging", queued });
		if (queued) {
			if (landWithdrawn(store.getLane(name)?.meta.land))
				return { handled: true, text: await endHeldLanding(core, lane) };
			// The lane's own turn is still running in the worktree this landing removes: the tick lands it afterwards.
			core.deps.log.info("lane_land_deferred", { lane: name, by, reason: "lane_turn_running" });
			return { handled: true, text: LAND_DEFERRED_TEXT };
		}
		return { handled: true, text: unmention(await runLanding(core, name, false)) };
	});
}

/** Runs `work` as the one merge of lane `name` in this process: `멈춰` can take it back until it begins. */
async function asLanding<T>(core: LaneCore, name: string, work: () => Promise<T>): Promise<T> {
	const lane = core.deps.store.getLane(name);
	core.take("landing", { name });
	core.landRuns.set(name, "waiting");
	try {
		return await work();
	} finally {
		core.landRuns.delete(name);
		core.release("landing", { name });
		// The cleanup held them (a rebase lets them go itself): sent now that the landing's outcome is in the ledger.
		if (lane !== undefined && core.held("turnsHeld", lane)) await core.resumeTurns(lane);
	}
}

/**
 * Ends a merge taken back before it changed anything. The hold's record stands; its card goes up once more (this
 * run's `머지 중` may have been drawn over it). Asked for again meanwhile: the next tick runs that request.
 */
async function endHeldLanding(core: LaneCore, lane: LaneRow): Promise<string> {
	const row = core.deps.store.getLane(lane.name) ?? lane;
	const land = row.meta.land;
	core.deps.log.info("lane_land_held", { lane: lane.name });
	core.deps.wikiNotes?.laneDropDraft(lane);
	if (!landWithdrawn(land)) return LAND_AGAIN_TEXT;
	await core.redrawCard(row, [OWNER_PAUSE_HELD]);
	return LAND_HELD_TEXT;
}

/**
 * One run of a begun landing (`meta.land.requestedBy`), from the top: `landLane` skips what an earlier run already
 * did. `resumed`: the tick picked it up after a restart or a failed run — nobody is watching the card, so a result
 * that needs the owner goes up as a new card. Returns the owner-facing result line.
 */
async function runLanding(core: LaneCore, name: string, resumed: boolean): Promise<string> {
	const { store, log } = core.deps;
	const lane = store.getLane(name);
	const land = lane?.meta.land;
	const tree = treeOf(lane);
	const { baseBranch, sha } = lane?.meta ?? {};
	if (lane === undefined || land === undefined || tree === undefined || baseBranch === undefined || sha === undefined)
		throw new Error(`lane ${name} has nothing to land`);
	const { repo, worktree } = tree;
	const at = { ...tree, baseBranch, sha };
	// Only a closed lane whose landing is still open is landed, whatever the caller read before.
	if (lane.status !== "closed" || (land.state !== "pending" && land.state !== "pr-open"))
		return "이 레인은 머지 대기 상태가 아닙니다.";
	/** `멈춰` took back the request this run serves, whether or not the owner asked anew since. */
	const superseded = (): boolean => {
		const now = store.getLane(name)?.meta.land;
		return landWithdrawn(now) || (now?.state === "pending" && now.requestedBy !== land.requestedBy);
	};
	if (superseded()) return endHeldLanding(core, lane);
	const by = land.requestedBy ?? "owner";
	const policy = core.deps.autoLandPolicy?.();
	const matched = policy !== undefined && (await core.matcher(repo, policy.repos));
	// `lanes.land` is read when the landing begins (`land.mode` keeps it for the rest): `pr` lands through a PR, never asks.
	const landMode = lane.meta.externalPr === undefined ? await core.deps.landMode?.(repo) : undefined;
	const prMode = land.mode === "pr" || landMode?.config.mode === "pr";
	/** Why an auto-merge may not land the lane now, by the live settings; `[]` also for the owner's request. */
	const autoStop = async (isFrozen: boolean, merged?: () => Promise<string[]>): Promise<string[]> => {
		const row = store.getLane(name) ?? lane;
		if (row.meta.land?.requestedBy !== "auto") return [];
		const live = core.deps.autoLandPolicy?.();
		if (live === undefined) return [AUTO_LAND_OFF];
		await primeGateChanges(row.meta);
		const inRepos = await core.matcher(repo, live.repos);
		return [
			...autoLandHeld(core, name),
			...laneLandBlockers(row, live, inRepos, isFrozen, undefined, prMode),
			...((await merged?.()) ?? []),
		];
	};
	// An auto-merge (not the owner's request) is re-judged before git runs; `taskAutoLand` off withdraws it too. An
	// open PR is read on whatever they say, and judged right before its merge (`PrLandInput.autoStop`).
	if (by === "auto" && land.state === "pending") {
		const blockers = await autoStop(core.deps.frozen?.() !== undefined);
		if (superseded()) return endHeldLanding(core, lane);
		if (blockers.length > 0) {
			const row = core.patchLand(
				name,
				{ requestedBy: undefined },
				{ event: "auto_land_withdrawn", detail: blockers.join(" | ") },
			);
			log.info("lane_autoland_skipped", { lane: name, reasons: blockers.join(" | ") });
			if (rewindStaleLanding(store, row, blockers)) return `자동 머지 보류, 다시 검토: ${blockers.join(" · ")}`;
			await core.redrawCard(row, blockers);
			return `자동 머지 안 함: ${blockers.join(" · ")}`;
		}
	}
	const push = by === "owner" || matched;
	// An auto-merge speaks up when it fails (nobody clicked anything); so does a landing the tick resumed.
	const unattended = by === "auto" || resumed;
	// A `pr-open` lane comes back here on every CI read: only the landing's start is logged.
	if (land.state !== "pr-open") log.info("lane_land_started", { lane: name, by, push, resumed });
	// Before the landing removes the worktree and branch: the note's content is collected while they exist.
	await core.deps.wikiNotes?.laneDraft(lane);
	if (superseded()) return endHeldLanding(core, lane);
	let result: LandResult;
	let held = false;
	try {
		// A turn may have started while the landing was prepared: the tick retries after it, like the entry check.
		// An idle child stays up until the worktree goes (`beforeCleanup`): a landing sent back to work reuses it.
		if (core.deps.laneBusy?.(lane.originKey) === true) {
			log.info("lane_land_deferred", { lane: name, by, reason: "lane_turn_running" });
			return LAND_DEFERRED_TEXT;
		}
		if (prMode) {
			core.landRuns.set(name, "pr");
			const outcome = await core.prLand.run(lane, landMode, at, (merged) => autoStop(false, merged));
			const settled = await core.prLand.settle(lane, outcome, unattended);
			if (typeof settled === "string") {
				// A rework also leaves `pending` without a request, but on a lane that works again.
				const row = store.getLane(name);
				if (row?.status === "closed" && landWithdrawn(row.meta.land)) await endHeldLanding(core, lane);
				return settled;
			}
			result = settled;
		} else {
			result = await core.land(
				{ ...at, push },
				{
					begin: () => {
						held = superseded();
						if (!held) core.landRuns.set(name, "merging");
						return !held;
					},
					onMerged: (preSha) => void core.patchLand(name, { preSha }),
					// An idle child of this lane still has the worktree as its cwd.
					beforeCleanup: async () => {
						const empty = await core.holdTurns(lane);
						await preserveLaneArtifacts(core.deps, name, worktree);
						return empty;
					},
					preserveEvidence: () => preserveLaneArtifacts(core.deps, name, worktree),
					archiveProgress: () => archiveLaneProgress(core.deps, name, worktree),
				},
			);
		}
	} catch (error) {
		if (held || (!prMode && superseded())) return endHeldLanding(core, lane);
		const errors = (store.getLane(name)?.meta.land?.errors ?? 0) + 1;
		log.warn("lane_land_unavailable", { lane: name, errors, error: String(error) });
		if (errors < LAND_ERRORS_MAX) {
			core.patchLand(name, { errors }, { event: "land_unavailable", detail: cutCodePointSafe(String(error), 200) });
			if (landWithdrawn(store.getLane(name)?.meta.land)) return LAND_WITHDRAWN_FAILED_TEXT;
			return "⚠️ 머지를 끝내지 못했습니다(git 또는 호스트 오류). 코어가 곧 이어서 다시 시도합니다.";
		}
		result = { state: "blocked", reason: `머지를 ${errors}번 끝내지 못함: ${cutCodePointSafe(String(error), 200)}` };
	}
	// Read again with no `await` before the ledger is written: a landing taken back keeps waiting for the owner.
	if ((result.state === "not-ff" || result.state === "blocked") && superseded()) return endHeldLanding(core, lane);
	if (result.state === "not-ff") {
		const attempts = land.attempts + 1;
		core.deps.wikiNotes?.laneDropDraft(lane);
		if (attempts < LAND_ATTEMPTS_MAX) return backToWork(core, lane, attempts, result.reason);
		result = {
			state: "blocked",
			reason: `${result.reason} — ${attempts}번째라 레인에 다시 맡기지 않았습니다. 직접 rebase하거나 \`!reopen\`·\`폐기\`로 정해 주세요.`,
		};
		core.patchLand(name, { attempts });
	}
	if (result.state === "blocked") {
		core.deps.wikiNotes?.laneDropDraft(lane);
		// The same claim sha blocking for the same cause is the same block: history and the warn log stay at one per sha and cause (the attempt/error count in the reason is not a new block).
		const first = core.landProbes.firstLandBlocked(name, sha, result.reason);
		const row = core.patchLand(
			name,
			{ state: "blocked", reason: result.reason, requestedBy: undefined, errors: undefined },
			first ? { event: "land_blocked", detail: result.reason } : undefined,
		);
		if (first) log.warn("lane_land_blocked", { lane: name, reason: result.reason });
		await showLaneResult(core.deps, await core.sync(row, "transition"), unattended);
		return `🚧 머지하지 못했습니다: ${result.reason}`;
	}
	// Merged. `"unknown"` only means this run found the merge done: keep what the run that merged recorded.
	const recorded = store.getLane(name)?.meta.land?.preSha;
	const preSha = result.preSha === "unknown" ? (recorded ?? "unknown") : result.preSha;
	const { cleanup } = result;
	if (cleanup !== undefined) log.warn("lane_cleanup_failed", { lane: name, sha, cleanup });
	if (result.state === "merged-not-pushed") {
		const row = core.patchLand(
			name,
			{ state: "merged-not-pushed", preSha, reason: result.reason, errors: undefined, cleanup },
			{ event: "merged_not_pushed", detail: result.reason, sha },
		);
		log.warn("lane_merged_not_pushed", { lane: name, sha, reason: result.reason });
		await finishLanding(core, row, { reviewFiles: true, followups: true, fresh: unattended });
		return `⚠️ ${baseBranch}에 머지했지만 push origin/${baseBranch}는 되지 않았습니다: ${result.reason}${
			cleanup === undefined ? "" : ` · ⚠️ ${cleanup}`
		}`;
	}
	const row = core.patchLand(
		name,
		{
			state: "landed",
			preSha,
			reason: undefined,
			errors: undefined,
			cleanup,
			...(result.pushed === undefined ? {} : { pushed: result.pushed }),
		},
		{ event: "landed", sha, ...(result.pushed === undefined ? {} : { detail: `push ${result.pushed}` }) },
	);
	log.info("lane_landed", { lane: name, sha, pushed: result.pushed ?? "none", by });
	await finishLanding(core, row, { note: true, reviewFiles: true, followups: true });
	return `✅ 머지했습니다: ${baseBranch} ← ${sha.slice(0, 12)} · ${result.pushed === undefined ? "push 없음(origin 원격 없음)" : `push ${result.pushed}`} · ${cleanup === undefined ? "worktree 정리" : `⚠️ ${cleanup}`}`;
}

/**
 * The base branch moved ahead of the claim (frozen: `holdReworkWhileFrozen`). The core rebases the lane's branch onto it first
 * (`rebaseLane`): a clean rebase is the lane's new claim and the whole verdict (checks included) runs again without
 * the lane. Otherwise — a conflict, a detached HEAD, a rebase that left nothing, a git failure, a running lane turn —
 * the lane stays `working` with the rebase instruction, and its next claim runs the verdict again.
 */
async function backToWork(core: LaneCore, lane: LaneRow, attempts: number, reason: string): Promise<string> {
	const held = await holdReworkWhileFrozen(core.deps, core.reworkHeld, lane, reason);
	if (held !== undefined) return held;
	const { store, clock, log } = core.deps;
	if (landWithdrawn(store.getLane(lane.name)?.meta.land)) return endHeldLanding(core, lane);
	const now = clock.now();
	// As the ledger has it now: the card may have gone up while the landing ran.
	const { land, guard } = (store.getLane(lane.name) ?? lane).meta;
	const cardTs = land?.cardTs;
	const base = lane.meta.baseBranch ?? "";
	const redraw = (row: LaneRow, why: string) =>
		cardTs === undefined
			? undefined
			: editCard(core.deps, row, cardTs, { kind: "rework", reason: `${reason} — ${why}.` });
	const working = store.transitionLane(
		lane.name,
		"working",
		{ event: "land_not_ff", detail: reason },
		{ ...resetRunMeta({ land, guard }, now), land: { state: "pending", attempts } },
	);
	log.info("lane_land_not_ff", { lane: lane.name, attempts });
	const rebase = await rebaseLane(core, lane);
	if (rebase.state === "rebased") {
		const claimed = store.getLane(lane.name) ?? working;
		await core.sync(claimed, "transition");
		await redraw(claimed, `코어가 \`${base}\` 위로 rebase해 검사를 다시 돌립니다`);
		// Started after the claim is recorded; the landing that got here ends before the verdict can land it again.
		settleInBackground(core, lane.name, false);
		return `🔄 머지하지 못했습니다: ${reason}. 코어가 \`${base}\` 위로 rebase해(${movedText(rebase)}) 검사를 다시 돌립니다 — 통과하면 Outcome 카드로 다시 알립니다.`;
	}
	if (rebase.state === "superseded") {
		// Paused while git ran: no claim, no verdict, no rebase prompt; the lane picks the rebased branch up on resume.
		const paused = await core.sync(store.getLane(lane.name) ?? working, "transition");
		const note = `코어가 \`${base}\` 위로 rebase했지만(${movedText(rebase)}) 그사이 레인이 ${rebase.status}가 되어 완료로 올리지 않았습니다`;
		await redraw(paused, note);
		return `🔄 머지하지 못했습니다: ${reason}. ${note}.`;
	}
	await core.sync(working, "transition");
	const missed = ` (코어 rebase 안 함: ${rebase.why}${rebase.abortFailed === undefined ? "" : " — ⚠️ 되돌리기 실패, worktree가 rebase 중일 수 있습니다"}${rebase.note === undefined ? "" : ` — ${rebase.note}`})`;
	const prompt = buildRebasePrompt({ branch: lane.meta.branch ?? "", baseBranch: base });
	const sent = await core.send(lane.name, "rebase", prompt);
	const state = sent ? `레인이 \`${base}\` 위로 rebase하고 있습니다` : "rebase 안내를 레인에 보내지 못했습니다";
	await redraw(working, `${state}${missed}`);
	if (!sent) {
		const warning =
			"⚠️ rebase 안내를 레인에 보내지 못했습니다 — 레인이 working으로 돌아갔지만 rebase 지시를 받지 못했습니다. 이 스레드에 직접 rebase를 지시하세요.";
		await postInThread(core.deps, working, warning);
		log.warn("lane_land_rebase_send_failed", { lane: lane.name });
		return `🔄 머지하지 못했습니다: ${reason}${missed}. ⚠️ rebase 안내를 레인에 보내지 못했습니다 — 레인이 rebase 지시를 받지 못했으니 이 스레드에 직접 rebase를 지시하세요.`;
	}
	return `🔄 머지하지 못했습니다: ${reason}${missed}. 레인이 rebase한 뒤 다시 완료를 주장합니다.`;
}

/**
 * The core's own rebase of a not-ff lane (`lane` as it was before going back to `working`). While it runs the
 * lane's mailbox holds its rows (`isCoreRebasing`), so no lane turn works in the worktree; they are dispatched
 * after it, whatever happened. A clean rebase is recorded as the lane's claim (`done-claimed`) before that.
 */
async function rebaseLane(core: LaneCore, lane: LaneRow): Promise<LaneCoreRebase> {
	const { store, log } = core.deps;
	const { worktree = lane.cwd, branch = "", baseBranch = "" } = lane.meta;
	// The landing waited for the lane's turn, but a message may have started one since.
	if (core.deps.laneBusy?.(lane.originKey) === true) {
		log.info("lane_core_rebase_skipped", { lane: lane.name, why: "lane_turn_running" });
		return { state: "missed", why: "레인 턴 진행 중", detail: "lane turn running" };
	}
	const rebase = async (): Promise<LaneCoreRebase> => {
		const result = await coreRebase(core.deps.rebaseGit ?? defaultGit, { worktree, branch, baseBranch });
		if (result.state === "missed") {
			log.info("lane_core_rebase_missed", { lane: lane.name, why: result.why, detail: result.detail });
			if (result.abortFailed !== undefined)
				log.warn("lane_core_rebase_abort_failed", { lane: lane.name, worktree, error: result.abortFailed });
			return result;
		}
		const moved = movedText(result);
		const current = store.patchLane(lane.name, { event: "core_rebased", detail: moved, sha: result.newSha }, {});
		// A lane paused (or moved on) while git ran keeps the rebase but gets no claim: it would close a held lane.
		if (current.status !== "working") {
			log.warn("lane_core_rebase_superseded", { lane: lane.name, status: current.status, to: result.newSha });
			return { state: "superseded", status: current.status, oldSha: result.oldSha, newSha: result.newSha };
		}
		const claim: LaneClaim = {
			repo: lane.meta.claim?.repo ?? worktree,
			commit: result.newSha,
			summary: `${lane.meta.claim?.summary ?? lane.title} (코어 rebase ${moved})`,
			claimedAt: core.claimStamp(current),
		};
		store.transitionLane(
			lane.name,
			"done-claimed",
			{ event: "claim", detail: `${claim.repo}@${claim.commit}: ${claim.summary}` },
			{ claim, lastClaimedAt: claim.claimedAt },
		);
		log.info("lane_core_rebased", { lane: lane.name, from: result.oldSha, to: result.newSha });
		return result;
	};
	try {
		return await core.holding("turnsHeld", lane, rebase);
	} finally {
		await core.resumeTurns(lane);
	}
}

/**
 * A closed lane whose landing is still `pending`: one that began (`requestedBy`) and is not running in this process
 * was cut off or waited for the lane's turn to end — run it from the top; one without a card gets its card (the
 * earlier post failed). A begun auto-merge waits while frozen; the owner's does not.
 */
export async function tickLanding(core: LaneCore, listed: LaneRow): Promise<void> {
	// Read again: the tick's list is stale; the owner may have landed, discarded or reopened the lane meanwhile.
	const lane = core.deps.store.getLane(listed.name);
	const land = lane?.meta.land;
	if (lane?.status !== "closed") return;
	if (land?.state === "blocked") {
		if (land.cardTs === undefined) await showLaneResult(core.deps, lane, true);
		return;
	}
	if (land?.state !== "pending") return;
	if (land.requestedBy === undefined) {
		if (land.cardTs === undefined) await core.announce(lane.name);
		return;
	}
	if (core.held("landing", lane) || core.deps.laneBusy?.(lane.originKey) === true) return;
	if (core.reworkHeld.has(lane.name)) return;
	if (land.requestedBy === "auto" && core.deps.frozen?.() !== undefined) return;
	if (land.prLand?.headWaitSince !== undefined && !pollDue(core, land.prLand)) return;
	await asLanding(core, lane.name, () => runLanding(core, lane.name, true));
}

/**
 * A lane whose PR is open (`pr-open`) is read every `PR_LAND_POLL_MS`, in the background and one at a time: the
 * landing goes on from its saved step. A freeze does not stop the reads, only the merge (the run is told) and the
 * way back to work (`reworkHeld`: read again after the unfreeze).
 */
export function tickPrLand(core: LaneCore, lane: LaneRow): void {
	const land = lane.meta.land;
	if (lane.status !== "closed" || land?.state !== "pr-open" || core.held("landing", lane)) return;
	if (core.reworkHeld.has(lane.name)) return;
	if (!pollDue(core, land.prLand)) return;
	core.spawn(lane.name, () => asLanding(core, lane.name, async () => void (await runLanding(core, lane.name, true))));
}

/** Whether the landing's PR was last read `PR_LAND_POLL_MS` ago or earlier. */
function pollDue(core: LaneCore, prLand: LaneLand["prLand"]): boolean {
	return core.deps.clock.now() - (prLand?.lastPolledAt ?? 0) >= PR_LAND_POLL_MS;
}

/**
 * Discards a closed lane unmerged (the owner's `폐기` button or `폐기해`): its worktree and branch go, the claim
 * commit stays in the repository's object store until git prunes it. Only a `pending` or `blocked` landing takes it,
 * or a `not-done` lane (its claim refused, e.g. no new commit): that one is closed as discarded.
 */
export async function discardLane(core: LaneCore, name: string): Promise<LaneRequestOutcome> {
	const { store, log } = core.deps;
	const lane = store.getLane(name);
	const land = lane?.meta.land;
	const tree = treeOf(lane);
	const open = lane?.status === "closed" && (land?.state === "pending" || land?.state === "blocked");
	if (lane === undefined || tree === undefined || !(open || lane.status === "not-done"))
		return { handled: false, text: `폐기할 상태가 아닙니다 (${land?.state ?? lane?.status ?? "레인 없음"}).` };
	if (core.held("landing", lane)) return { handled: false, text: "머지가 진행 중이라 폐기할 수 없습니다." };
	if (land?.requestedBy !== undefined) return { handled: false, text: "머지가 예약돼 있어 폐기할 수 없습니다." };
	const busy = (): boolean => core.deps.laneBusy?.(lane.originKey) === true || core.held("settling", lane);
	if (busy()) return { handled: false, text: LANE_DISCARD_BUSY_TEXT };
	const removing = async (): Promise<LaneRequestOutcome> => {
		// An idle child of this lane still has the worktree as its cwd.
		await core.deps.stopWhenIdle(lane.originKey);
		// A turn may have started while the discard was prepared: leave the worktree, the owner retries.
		if (busy()) return { handled: false, text: LANE_DISCARD_BUSY_TEXT };
		if (store.getLane(name)?.status !== lane.status)
			return { handled: false, text: "그사이 레인 상태가 바뀌어 폐기하지 않았습니다. 다시 시도해 주세요." };
		const { left } = await core.removeWorktree(name, tree);
		// The branch too: a surviving `lane/*` branch burns the lane id and nothing else would report it.
		if (left.length > 0) {
			log.warn("lane_discard_failed", { lane: name, left: left.join(", ") });
			return { handled: false, text: `정리하지 못했습니다: ${left.join(", ")}` };
		}
		// The landing's draft is not needed: like the blocked path, drop it with the discard.
		core.deps.wikiNotes?.laneDropDraft(lane);
		// The row as it is now: the worktree is gone, so whatever is still open closes here.
		if (store.getLane(name)?.status !== "closed")
			store.transitionLane(name, "closed", { event: "closed", detail: "오너 폐기" });
		const row = core.patchLand(
			name,
			{ state: "discarded", reason: undefined, requestedBy: undefined },
			{ event: "discarded", ...(lane.meta.sha === undefined ? {} : { sha: lane.meta.sha }) },
		);
		// A steer held across the removal was recorded while the lane was still open, so no closed-lane notice wraps
		// it: the pending sweep would run it as a repo turn once the hold lifts (#1668's "stays pending" never held
		// in production). End it here, before the hold lifts, and tell the owner it was not sent.
		const stranded = store.listInbound({ originKey: lane.originKey, state: "pending" });
		for (const pending of stranded) store.discard(pending.platformMessageId);
		if (stranded.length > 0) log.info("lane_discard_stranded", { lane: name, rows: stranded.length });
		log.info("lane_discarded", { lane: name });
		await finishLanding(core, row, { reviewFiles: true });
		const note = stranded.length === 0 ? "" : `\n폐기 중 조종 ${stranded.length}건은 보내지 않았습니다.`;
		return { handled: true, text: discardText(tree.branch, lane.meta.sha, lane.meta.pr?.url) + note };
	};
	// Turns are held too across the removal (the rebase hold): a steer arriving now stays pending.
	const turnless = () => core.holding("turnsHeld", lane, removing);
	return core.holding("landing", lane, () => core.holding("discarding", lane, turnless));
}
