// 완료 주장의 판정을 맡는다: git 검증, 무결성, 수락기준 `[check: …]`, 닫힘과 되돌림, 오너의 닫기.

import { cutCodePointSafe, errorFields } from "../channel/text";
import type { LaneCheckResult } from "../lane-meta-deps";
import type { ApprovalOutcome } from "../safety/approval";
import type { LaneChecksInconclusive, LaneLand } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";
import { codeText, unmention } from "./chat-text";
import { type LaneChecksRun, laneChecksOf } from "./checker";
import { resolveClaimSha } from "./claim-sha";
import type { LaneCore } from "./core";
import { runWorktreeChecks } from "./evaluate";
import {
	approvalCovers,
	approvalRecord,
	askIntegrityCard,
	askLaneCard,
	holdUnanswered,
	type IntegrityVerdict,
	integrityVerdictOf,
	ownerEventCount,
	refusalRemedies,
	unansweredStands,
} from "./integrity-approval";
import { treeOf } from "./lane-tree";
import {
	CHECK_DETAIL_MAX,
	CLAIM_GRACE_MS,
	CLOSED_LANE_REPLY,
	DEFERRED_REPLY,
	INCONCLUSIVE_RUNS_MAX,
	OVERLAP_REPLY,
	PAUSED_LANE_REPLY,
	STOPPED_REPLY,
} from "./manager-constants";
import { pauseLane } from "./manager-lifecycle";
import { heldByFreeze } from "./manager-result";
import { failedChecksOf } from "./manager-text";
import { postInThread } from "./manager-thread-io";
import type { LaneRequestOutcome, SettleOutcome } from "./manager-types";
import { firstLineOf, readPrBody } from "./pr";
import { currentRuntime } from "./runtime";
import { checkLaneScope, parseLaneLeftovers } from "./scope";
import { CHECK_JOB_TIMEOUT_MS, CHECK_TIMEOUT_MS, JOB_TIMEOUT_DETAIL, type SignalCheck } from "./signals";
import { INCONCLUSIVE_APPROVED, INTEGRITY_APPROVED, OWNER_ACCEPTED } from "./status";
import { buildNotDonePrompt } from "./trigger";
import { type ClaimEvidence, localReadGit, type VerifyResult, verifyClaim } from "./verify";

/** The lane says it is done. The core decides with git, not with the lane's word. */
export async function claimDone(
	core: LaneCore,
	originKey: string,
	evidence: ClaimEvidence & { leftovers?: unknown },
): Promise<string> {
	const { store } = core.deps;
	const lane = core.requireLane(originKey);
	if (lane.status === "closed") return `lane ${lane.name} ${CLOSED_LANE_REPLY}`;
	if (lane.status === "paused") return `lane ${lane.name} ${PAUSED_LANE_REPLY}`;
	if (core.held("discarding", lane))
		return `lane ${lane.name} is being discarded: nothing was recorded. Claim again only if the discard fails.`;
	const { leftovers: rawLeftovers, ...claimed } = evidence;
	const leftovers = parseLaneLeftovers(rawLeftovers);
	if (!leftovers.ok) return `claim not recorded: ${leftovers.problem}`;
	const claimedAt = core.claimStamp(lane);
	const claim = { ...claimed, claimedAt };
	const resolving = resolveClaimSha(claimed, lane.cwd, localReadGit);
	const entry = { event: "claim", detail: `${evidence.repo}@${evidence.commit}: ${evidence.summary}` };
	// A new claim is judged afresh: the last close's scope result and the last claim's leftovers go with it.
	const patch = {
		claim,
		lastClaimedAt: claimedAt,
		leftovers: leftovers.value.length === 0 ? undefined : leftovers.value,
		scopeViolations: undefined,
		scopeError: undefined,
	};
	if (lane.status === "done-claimed") store.patchLane(lane.name, entry, patch);
	else store.transitionLane(lane.name, "done-claimed", entry, patch);
	// The claim is written at once; the verdict waits for its sha so the close records the commit it verified.
	const sha = await resolving;
	const current = store.getLane(lane.name)?.meta.claim;
	if (sha !== undefined && current?.claimedAt === claimedAt)
		store.patchLane(lane.name, undefined, { claim: { ...current, commit: sha } });
	return (await settleClaim(core, lane.name)).text;
}

/** Starts `settleClaim` without awaiting it. A tick verdict that ended deferred on the same claim is not started
 * by the tick again before `CLAIM_GRACE_MS`; a throw is logged, never left unhandled. */
export function settleInBackground(core: LaneCore, name: string, fromTick: boolean): void {
	const { store, clock, log } = core.deps;
	const claimedAt = store.getLane(name)?.meta.claim?.claimedAt;
	const run: Promise<void> = settleClaim(core, name, fromTick)
		.then((outcome) => {
			if (!fromTick || outcome.text !== DEFERRED_REPLY || claimedAt === undefined) return;
			const lane = store.getLane(name);
			if (lane?.status === "done-claimed" && lane.meta.claim?.claimedAt === claimedAt)
				core.nextSettleAt.set(name, { claimedAt, at: clock.now() + CLAIM_GRACE_MS });
		})
		.catch((error: unknown) => log.error("lane_tick_failed", { lane: name, ...errorFields(error) }))
		.finally(() => core.settles.delete(run));
	core.settles.add(run);
}

/**
 * Verifies the pending claim. Closed when git agrees, `not-done` with reasons when not, still pending when git cannot
 * run. `fromTick`: the core's own deferred verdict — when a freeze began while it ran, a not-done stays pending
 * (could not be steered now) so the first tick after unfreeze judges it again. A claim made while the lane's verdict
 * runs is judged right after that verdict ends (not after the grace).
 */
async function settleClaim(core: LaneCore, name: string, fromTick = false): Promise<SettleOutcome> {
	const { store, log } = core.deps;
	if (core.held("settling", { name })) {
		core.resettle.add(name);
		return { text: OVERLAP_REPLY };
	}
	const lane = store.getLane(name);
	const claim = lane?.meta.claim;
	core.take("settling", { name });
	try {
		if (lane?.status !== "done-claimed" || !claim) return { text: "no pending claim" };
		let result: VerifyResult;
		try {
			const verify = core.deps.verify ?? verifyClaim;
			const { baseSha, baseBranch } = lane.meta;
			result = await verify(claim, lane.cwd, baseSha, baseBranch, localReadGit);
		} catch (error) {
			log.warn("lane_verify_unavailable", { lane: name, error: String(error) });
			store.patchLane(name, { event: "verify_unavailable", detail: String(error) }, {});
			return { text: DEFERRED_REPLY };
		}
		// An owner answer or a new claim while git ran voids this claim; a newer one is judged in `finally`.
		const superseded = core.claimSuperseded(lane);
		if (superseded !== undefined) return superseded;
		if (!result.ok) return await notDone(core, lane, result.reasons, fromTick);
		const { externalPr, worktree } = lane.meta;
		if (externalPr !== undefined && worktree !== undefined) {
			const body = readPrBody(worktree, externalPr.bodyFile);
			const bodyProblem = !body.ok
				? body.reason
				: firstLineOf(body.text) === undefined
					? `본문 파일 없음: \`${externalPr.bodyFile}\`가 없거나 비어 있습니다.`
					: undefined;
			if (bodyProblem !== undefined)
				return await notDone(core, lane, [`${bodyProblem} — PR 본문을 작성해 커밋한 뒤 다시 주장하세요`], fromTick);
		}
		// Git proved the commit; the claim's own text and diff still have to read as finished work.
		const verdict = await integrityVerdictOf(
			{ ...core.deps, plansRoot: () => core.deps.recordsRepo?.(), warn: (e, f) => log.warn(e, f) },
			lane,
			claim,
			result.sha,
		);
		// Awaited here: the `finally` must not release `settling` while the checks or the approval card still run.
		if (verdict.refusals.length === 0) return await closeIfChecksPass(core, lane, result.sha, fromTick);
		if (approvalCovers(lane, result.sha, verdict)) {
			const approved = lane.meta.integrityApproval?.sha;
			log.info("lane_integrity_approval_reused", { lane: name, approved, sha: result.sha });
			return await closeIfChecksPass(core, lane, result.sha, fromTick, INTEGRITY_APPROVED);
		}
		return await refusedByIntegrity(core, lane, result.sha, verdict, fromTick);
	} finally {
		// The re-judge starts in the same step as the release: a claim in between would find the lane unjudged.
		core.release("settling", { name });
		if (core.resettle.delete(name)) {
			const current = store.getLane(name);
			if (current?.status === "done-claimed" && current.meta.claim?.claimedAt !== claim?.claimedAt)
				settleInBackground(core, name, false);
		}
	}
}

/** The claim reads unfinished: ask the owner with an approve button. Approved closes; denied or unasked is not-done; an expired card holds the lane (I28). */
async function refusedByIntegrity(
	core: LaneCore,
	lane: LaneRow,
	sha: string,
	verdict: IntegrityVerdict,
	fromTick: boolean,
): Promise<SettleOutcome> {
	const { log, store, clock } = core.deps;
	const { refusals } = verdict;
	const answer = await askIntegrityCard(core.deps, lane, verdict);
	// An approval is kept before the claim is judged superseded or the checks run: what it covers is not asked again.
	// Any other answer leaves an earlier approval as it is.
	const approval =
		answer === "approved"
			? approvalRecord(store.getLane(lane.name), ownerEventCount(lane), sha, verdict, clock.now())
			: undefined;
	if (approval !== undefined) store.patchLane(lane.name, undefined, { integrityApproval: approval });
	// The owner may have paused the lane, answered (back to working) or it claimed again while the card waited (an expired card still holds it).
	const superseded = core.claimSuperseded(lane);
	if (superseded !== undefined && !unansweredStands(answer, store.getLane(lane.name))) return superseded;
	if (answer === "approved") {
		log.warn("lane_integrity_overridden", { lane: lane.name, sha, refusals: refusals.length });
		return closeIfChecksPass(core, lane, sha, fromTick, INTEGRITY_APPROVED);
	}
	log.info("lane_integrity_refused", { lane: lane.name, categories: refusals.map((r) => r.category).join(",") });
	// An answered card (denied) or one never asked goes back to the worker; an expired one holds the lane (I28), frozen or not.
	if (answer === "timeout") {
		await holdUnanswered(
			{ store, pause: async (name, by, detail) => pauseLane(core, name, by, detail) },
			lane,
			refusals,
			(text) => postInThread(core.deps, lane, text),
		);
		return { text: "held: integrity card unanswered" };
	}
	return notDone(core, lane, refusalRemedies(refusals), fromTick);
}

/**
 * The last gate before `closed`: the `[check: …]` signals of the lane's acceptance run in its worktree, one at a
 * time — and one lane's checks at a time across all lanes (the check slot) — at the claimed commit only (HEAD must
 * be it, the tree clean). A failed check is not-done; a run that
 * cannot finish leaves the claim pending for the tick after the grace. The results are recorded per HEAD, so the
 * same commit is never checked twice — except a timed-out (inconclusive) one, which `judgeInconclusive` handles: run
 * again once after the grace, then the owner decides. Lanes without a worktree (older rows) or without checks close
 * on git alone.
 */
async function closeIfChecksPass(
	core: LaneCore,
	lane: LaneRow,
	sha: string,
	fromTick: boolean,
	held?: string,
): Promise<SettleOutcome> {
	const { store, log, clock } = core.deps;
	const worktree = lane.meta.worktree;
	const requests = worktree === undefined ? [] : laneChecksOf(lane.meta.acceptance ?? []);
	if (worktree === undefined || requests.length === 0) return closeLane(core, lane, sha, held);
	const reasons: string[] = [];
	let inconclusive: LaneCheckResult[] = [];
	let tries: LaneChecksInconclusive | undefined;
	let capped = false;
	const abort = new AbortController();
	const notClaimedHead = (head: string) =>
		`HEAD가 클레임 커밋이 아님: worktree HEAD ${head}, 클레임 ${sha} — 클레임 커밋을 HEAD로 두고 다시 주장하세요`;
	try {
		const head = await core.ops.headOf(worktree);
		if (head.sha !== sha) reasons.push(notClaimedHead(head.sha));
		else if (!head.clean) reasons.push("미커밋 변경이 있어 check를 돌리지 않았습니다 — 모두 커밋한 뒤 다시 주장하세요");
		else {
			const recorded = lane.meta.checks;
			const prior = recorded?.inconclusive;
			// The HEAD whose timed-out checks had their last run: they are not run there again.
			const cappedAt = prior !== undefined && prior.runs >= INCONCLUSIVE_RUNS_MAX ? prior.head : undefined;
			/** Results of an earlier run at the same HEAD. A missing tool may be installed since: exit 127 is not remembered. */
			const knownAt = (at: string): Map<string, SignalCheck> => {
				const kept = (recorded?.head === at ? recorded.results : []).filter(
					(r) => !(r.inconclusive && cappedAt !== at) && !r.toolMissing,
				);
				return new Map(
					kept.map(({ signal, ok, detail, inconclusive: cut }) => [
						signal,
						{ signal, ok, detail, ...(cut ? { inconclusive: true as const } : {}) },
					]),
				);
			};
			// One check run at a time across lanes; git, the integrity read and approval cards stay outside the slot.
			const free = await core.checkSlot();
			let run: LaneChecksRun;
			try {
				// The wait may have outlived the claim, a freeze may have begun, or the core may be stopping.
				const skip = core.stopped
					? { text: STOPPED_REPLY }
					: (core.claimSuperseded(lane) ?? heldByFreeze(core.deps, lane.name, fromTick));
				if (skip !== undefined) return skip;
				core.checkAborts.set(abort, lane.name);
				const { extraDenyCommands } = core.deps;
				run = await runWorktreeChecks(
					core.ops,
					worktree,
					knownAt,
					requests,
					abort.signal,
					undefined,
					extraDenyCommands,
				);
			} finally {
				core.checkAborts.delete(abort);
				free();
			}
			if (abort.signal.aborted) return { text: STOPPED_REPLY };
			// A pause or an owner answer while the checks ran: the late result is not recorded on the lane. A renewed
			// claim on the same lane still records the HEAD-keyed result (the next claim reuses it only at that HEAD).
			const current = store.getLane(lane.name);
			if (current?.status === "paused") return { text: STOPPED_REPLY };
			if (current !== undefined && current.status !== "done-claimed") {
				const lateSkip = core.claimSuperseded(lane);
				if (lateSkip !== undefined) return lateSkip;
			}
			if ("deferred" in run) reasons.push(run.deferred);
			else {
				const failed = run.results.filter((result) => !result.ok && !result.inconclusive);
				inconclusive = run.results.filter((result) => result.inconclusive === true);
				capped = cappedAt === run.head;
				if (inconclusive.length > 0)
					tries =
						capped && prior !== undefined
							? prior
							: { head: run.head, runs: (prior?.head === run.head ? prior.runs : 0) + 1, lastAt: clock.now() };
				const passed = run.results.length - failed.length - inconclusive.length;
				const unsure = inconclusive.length > 0 ? ` · ${inconclusive.length} 확인 불가` : "";
				const checks = {
					head: run.head,
					results: run.results,
					...(tries === undefined ? {} : { inconclusive: tries }),
					runtime: { ...currentRuntime(), head: run.head },
				};
				const entry = { event: "checks", detail: `${passed}/${run.results.length} 통과${unsure}`, sha: run.head };
				store.patchLane(lane.name, entry, { checks });
				// A commit that landed between the two HEAD reads was checked instead of the claim: the claim is unproven.
				if (run.head !== sha) reasons.push(notClaimedHead(run.head));
				for (const check of failed)
					reasons.push(
						`check ${check.id} 실패: ${cutCodePointSafe(check.detail.replace(/\{\{mention:/gi, "{ {mention:"), CHECK_DETAIL_MAX)}`,
					);
			}
		}
	} catch (error) {
		// A check killed by `stop()` is no failure: nothing is recorded.
		if (abort.signal.aborted) return { text: STOPPED_REPLY };
		log.warn("lane_checks_unavailable", { lane: lane.name, error: String(error) });
		store.patchLane(lane.name, { event: "checks_unavailable", detail: String(error) }, {});
		return { text: DEFERRED_REPLY };
	}
	// An owner answer (back to working) or a new claim while the checks ran voids this claim.
	const superseded = core.claimSuperseded(lane);
	if (superseded !== undefined) return superseded;
	if (reasons.length > 0) return await notDone(core, lane, reasons, fromTick);
	if (tries !== undefined) return judgeInconclusive(core, lane, sha, inconclusive, tries.runs, capped, fromTick, held);
	return closeLane(core, lane, sha, held);
}

/**
 * Only timed-out checks stand between the claim and `closed` (no violation): nothing is steered into the lane, which
 * has nothing to fix. After the first such judgement at a HEAD the claim stays `done-claimed` and the tick runs the
 * timed-out checks again after `CLAIM_GRACE_MS`; after the second the owner decides once with an approve button
 * (as for an integrity refusal) — approved closes the lane, held from auto-merge; denied, timed out, or no approval
 * surface is not-done. A HEAD whose card was already asked (`capped`) is not-done without asking again.
 */
async function judgeInconclusive(
	core: LaneCore,
	lane: LaneRow,
	sha: string,
	checks: LaneCheckResult[],
	runs: number,
	capped: boolean,
	fromTick: boolean,
	held: string | undefined,
): Promise<SettleOutcome> {
	const { log } = core.deps;
	const budgetCut = checks.some((check) => check.detail === JOB_TIMEOUT_DETAIL);
	const limit = budgetCut ? `작업 제한 ${CHECK_JOB_TIMEOUT_MS / 1000}초` : `${CHECK_TIMEOUT_MS / 1000}초 초과`;
	const refused = () => {
		const reason = `${limit} ${INCONCLUSIVE_RUNS_MAX}회 — 오너가 닫지 않음. 검사를 빠르게 할 수 있으면 고쳐 새 커밋으로 다시 주장`;
		const reasons = checks.map((check) => `check ${check.id} ${reason}`);
		return notDone(core, lane, reasons, fromTick);
	};
	if (capped) return refused();
	const ids = checks.map((check) => check.id).join(", ");
	if (runs < INCONCLUSIVE_RUNS_MAX) {
		log.info("lane_checks_inconclusive", { lane: lane.name, sha, runs, checks: ids });
		return {
			text: `재실행 검사 확인 불가(${limit}): ${ids} — 위반은 없습니다. 코어가 ${CLAIM_GRACE_MS / 60_000}분 뒤 이 검사만 다시 돌립니다(같은 커밋에서 최대 ${INCONCLUSIVE_RUNS_MAX}회).`,
		};
	}
	let verdict: ApprovalOutcome | "unasked" = "timeout";
	try {
		verdict = await askLaneCard(
			core.deps,
			lane,
			`레인 ${lane.name} 재실행 검사 확인 불가(${limit} ${INCONCLUSIVE_RUNS_MAX}회) — 승인하면 이 검사 없이 닫습니다.\n${checks
				.map((check) => `- check ${check.id}: ${codeText(check.signal)}`)
				.join("\n")}`,
		);
	} catch (error) {
		log.warn("lane_inconclusive_approval_failed", { lane: lane.name, error: String(error) });
	}
	// The owner may have answered (back to working) or the lane claimed again while the card waited.
	const superseded = core.claimSuperseded(lane);
	if (superseded !== undefined) return superseded;
	if (verdict === "approved") {
		log.warn("lane_inconclusive_approved", { lane: lane.name, sha, checks: ids });
		return closeLane(core, lane, sha, held ?? INCONCLUSIVE_APPROVED);
	}
	log.info("lane_inconclusive_refused", { lane: lane.name, verdict, checks: ids });
	return refused();
}

/**
 * `closed`: the claim is proven (`held`: the owner let it through, `INTEGRITY_APPROVED`, `INCONCLUSIVE_APPROVED`
 * or `OWNER_ACCEPTED`). A worktree lane now waits for its merge (`meta.land` pending): the Outcome card goes up in
 * the background and, when `taskAutoLand` has no objection, the core lands it. A lane without a worktree (an older
 * row) is simply done.
 */
async function closeLane(
	core: LaneCore,
	lane: LaneRow,
	sha: string,
	held: string | undefined,
	detail?: string,
): Promise<SettleOutcome> {
	const { store, log, changesGit } = core.deps;
	const { branch, baseBranch } = lane.meta;
	const lands = treeOf(lane) !== undefined && baseBranch !== undefined;
	const accepted = held === OWNER_ACCEPTED;
	const before = store.getLane(lane.name)?.meta.land;
	const land: LaneLand = {
		state: "pending",
		// Refusals survive the trip back to `working`: the second not-ff landing goes to the owner.
		attempts: before?.attempts ?? 0,
		// So does the PR a landing sent back for a red CI left: the lane's next commits go to the same PR.
		...(before?.prLand === undefined ? {} : { mode: before.mode, prLand: before.prLand }),
		...(held === undefined ? {} : { autoLandHeld: held }),
	};
	// Every file the claim changed against `scope` (not the card's top five); a git failure holds the merge.
	const scope = lands ? await checkLaneScope(lane, sha, changesGit) : {};
	if (scope.scopeError !== undefined) log.warn("lane_scope_check_failed", { lane: lane.name, error: scope.scopeError });
	// The owner may have paused or answered, or the lane claimed again, while git ran.
	const refusal = accepted ? acceptRefusal(core, store.getLane(lane.name), sha) : undefined;
	if (refusal !== undefined) return { text: refusal };
	const superseded = accepted ? undefined : core.claimSuperseded(lane);
	if (superseded !== undefined) return superseded;
	const closed = store.transitionLane(
		lane.name,
		"closed",
		{ event: "closed", sha, ...(detail === undefined ? {} : { detail }) },
		{
			sha,
			milestone: undefined,
			milestoneEvidence: undefined,
			guard: { ...(lane.meta.guard ?? { runSeq: 1 }), landRunSeq: lane.meta.guard?.runSeq ?? 1 },
			...(lands ? { land, ...scope } : {}),
		},
	);
	log.info("lane_closed", { lane: lane.name, sha });
	const rendered = await core.sync(closed, "transition");
	const prefix = accepted ? `오너 수락으로 닫았습니다: 커밋 ${sha}.` : `검증 통과: 커밋 ${sha}.`;
	// The child stays up: a landing sent back to work (CI failure, base ahead) usually returns within minutes and
	// resumes on the same child's warm prompt cache. The idle stop or the landing's worktree cleanup ends it.
	const text = `${prefix} 레인 ${lane.name}을 닫았습니다.${lands ? ` ${branch}를 ${baseBranch}에 합치는 일은 코어와 오너가 합니다(스레드의 Outcome 카드).` : ""}`;
	if (lands) core.spawn(lane.name, () => core.announce(lane.name));
	return { text, row: rendered };
}

/** The claim is not proven: back to the lane with the reasons. A tick's verdict (`fromTick`) waits out a freeze. */
async function notDone(core: LaneCore, lane: LaneRow, reasons: string[], fromTick: boolean): Promise<SettleOutcome> {
	const { store, log } = core.deps;
	const held = heldByFreeze(core.deps, lane.name, fromTick);
	if (held !== undefined) return held;
	// The owner paused while the verdict ran: not-done cannot land now (paused takes no transition, no steer).
	if (store.getLane(lane.name)?.status === "paused") {
		log.warn("lane_notdone_held_paused", { lane: lane.name });
		return { text: "held while paused" };
	}
	const entry = { event: "not_done", detail: reasons.join(" | ") };
	const row = store.transitionLane(lane.name, "not-done", entry, {});
	log.info("lane_not_done", { lane: lane.name, reasons: reasons.length });
	const listed = reasons.map((r) => `- ${r}`).join("\n");
	// Frozen: no autonomous re-prompt into a running lane. The lane stays not-done; the next verdict after unfreeze steers.
	if (core.deps.frozen?.() !== undefined) log.warn("lane_send_held_frozen", { lane: lane.name });
	else if (!(await core.send(lane.name, "not-done", buildNotDonePrompt(reasons)))) {
		// The reasons live only in the ledger event and this steer — post them to the thread when it fails.
		const warning = `⚠️ not-done 안내를 레인에 보내지 못했습니다 — 완료 주장 실패 사유를 여기에 남깁니다:\n${listed}`;
		await postInThread(core.deps, row, unmention(warning));
		log.warn("lane_notdone_send_failed", { lane: lane.name, reasons: reasons.length });
	}
	const synced = await core.sync(row, "transition");
	return { text: `[not-done] 완료 주장이 검증을 통과하지 못했습니다:\n${listed}`, row: synced };
}

/** Why the owner's `닫아` cannot close the lane as it now is, its checks read at `sha`; `undefined`: it can. `held`: a verdict or a rebase has it. */
function acceptRefusal(core: LaneCore, lane: LaneRow | undefined, sha: string, held = false): string | undefined {
	if (lane?.status !== "not-done") return `닫을 상태가 아닙니다 (${lane?.status ?? "레인 없음"}).`;
	if (lane.meta.checks?.head !== sha || failedChecksOf(lane).length === 0)
		return "그사이 검사 상태가 바뀌어 닫지 않았습니다.";
	if (held || core.deps.laneBusy?.(lane.originKey) === true)
		return '레인이 아직 작업 중입니다. 끝난 뒤 다시 "닫아"라고 해 주세요.';
	return undefined;
}

/**
 * Closes a `not-done` lane whose `[check: …]` failed (e.g. a criterion deferred by plan) when the owner writes
 * `닫아` in its thread: sets `autoLandHeld = OWNER_ACCEPTED` so auto-merge skips it and the owner decides `머지해` /
 * `폐기해` on the Outcome card. Never accepts a lane whose HEAD moved past the checked commit or has dirty work.
 */
export async function acceptByOwner(core: LaneCore, name: string): Promise<LaneRequestOutcome> {
	const { store, log } = core.deps;
	const lane = store.getLane(name);
	if (lane?.status !== "not-done")
		return { handled: false, text: `닫을 상태가 아닙니다 (${lane?.status ?? "레인 없음"}).` };
	const worktree = lane.meta.worktree;
	if (worktree === undefined) return { handled: false, text: "worktree가 없는 레인입니다." };
	const checksHead = lane.meta.checks?.head;
	const failed = failedChecksOf(lane);
	if (checksHead === undefined || checksHead === "" || failed.length === 0)
		return { handled: false, text: "실패한 검사가 없습니다 — 닫을 이유가 검사 실패가 아닙니다." };
	if (core.held("settling", lane))
		return { handled: false, text: "레인의 완료 검증이 진행 중입니다. 끝난 뒤 다시 시도해 주세요." };
	if (core.held("landing", lane)) return { handled: false, text: "이미 닫기 또는 머지 처리가 진행 중입니다." };
	if (core.held("turnsHeld", lane))
		return { handled: false, text: "코어 rebase가 진행 중입니다. 끝난 뒤 다시 시도해 주세요." };
	if (core.deps.laneBusy?.(lane.originKey) === true)
		return { handled: false, text: '레인이 아직 작업 중입니다. 끝난 뒤 다시 "닫아"라고 해 주세요.' };
	core.take("landing", lane);
	let closedLands = false;
	try {
		let head: { sha: string; clean: boolean };
		try {
			head = await core.ops.headOf(worktree);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			return { handled: false, text: `worktree 상태를 확인하지 못했습니다: ${unmention(detail)}` };
		}
		if (head.sha !== checksHead)
			return { handled: false, text: "HEAD가 마지막 검사 커밋이 아닙니다 — 레인이 새 커밋을 냈습니다." };
		if (!head.clean)
			return {
				handled: false,
				text: "worktree에 커밋하지 않은 변경이 있습니다 — 모두 커밋한 뒤 다시 시도해 주세요.",
			};
		const current = store.getLane(name);
		const held = core.held("settling", lane) || core.held("turnsHeld", lane);
		const refusal = acceptRefusal(core, current, checksHead, held);
		if (current === undefined || refusal !== undefined) return { handled: false, text: refusal ?? "" };
		const failedIds = failedChecksOf(current)
			.map((check) => check.id)
			.join(", ");
		const outcome = await closeLane(core, current, checksHead, OWNER_ACCEPTED, `오너 수락 · 실패 검사 ${failedIds}`);
		if (outcome.row === undefined) return { handled: false, text: outcome.text };
		closedLands = outcome.row.meta.land !== undefined;
		log.warn("lane_owner_accepted", { lane: name, sha: checksHead, checks: failedIds });
		return { handled: true, text: outcome.text };
	} finally {
		core.release("landing", lane);
		// `closeLane` spawned `announceLane` while `landing` was held, so it returned early; post the Outcome card now.
		if (closedLands) core.spawn(name, () => core.announce(name));
	}
}
