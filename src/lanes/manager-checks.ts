// 완료 직전 검사(수락기준 `[check: …]` 실행과 확인 불가 재실행)를 맡는다. manager.ts의 줄 수 래칫 안에서
// 이 주제를 나눠 둔다.
import { cutCodePointSafe } from "../channel/text";
import type { LaneCheckResult } from "../lane-meta-deps";
import type { ApprovalOutcome } from "../safety/approval";
import type { LaneChecksInconclusive } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";
import { codeText } from "./chat-text";
import { type LaneChecksRun, laneChecksOf } from "./checker";
import type { LaneCore } from "./core";
import { runWorktreeChecks } from "./evaluate";
import { askLaneCard } from "./integrity-approval";
import {
	CHECK_DETAIL_MAX,
	CLAIM_GRACE_MS,
	DEFERRED_REPLY,
	INCONCLUSIVE_RUNS_MAX,
	STOPPED_REPLY,
} from "./manager-constants";
import { heldByFreeze } from "./manager-result";
import type { SettleOutcome } from "./manager-types";
import { currentRuntime } from "./runtime";
import { CHECK_JOB_TIMEOUT_MS, CHECK_TIMEOUT_MS, JOB_TIMEOUT_DETAIL, type SignalCheck } from "./signals";
import { INCONCLUSIVE_APPROVED, INTEGRITY_APPROVED } from "./status";

/** How a judged claim ends; both stay with the manager, which also closes and refuses without checks. */
type Verdicts = {
	notDone(lane: LaneRow, reasons: string[]): Promise<SettleOutcome>;
	close(lane: LaneRow, sha: string, held: string | undefined): Promise<SettleOutcome>;
};

/**
 * The last gate before `closed`: the `[check: …]` signals of the lane's acceptance run in its worktree, one at a
 * time — and one lane's checks at a time across all lanes (the check slot) — at the claimed commit only (HEAD must
 * be it, the tree clean). A failed check is not-done; a run that
 * cannot finish leaves the claim pending for the tick after the grace. The results are recorded per HEAD, so the
 * same commit is never checked twice — except a timed-out (inconclusive) one, which `judgeInconclusive` handles: run
 * again once after the grace, then the owner decides. Lanes without a worktree (older rows) or without checks close
 * on git alone.
 */
export async function closeIfChecksPass(
	core: LaneCore,
	verdicts: Verdicts,
	lane: LaneRow,
	sha: string,
	fromTick: boolean,
	integrityApproved: boolean,
): Promise<SettleOutcome> {
	const { store, log, clock } = core.deps;
	const held = integrityApproved ? INTEGRITY_APPROVED : undefined;
	const worktree = lane.meta.worktree;
	const requests = worktree === undefined ? [] : laneChecksOf(lane.meta.acceptance ?? []);
	if (worktree === undefined || requests.length === 0) return verdicts.close(lane, sha, held);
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
			const known = new Map<string, SignalCheck>();
			const recorded = lane.meta.checks;
			const prior = recorded?.inconclusive;
			// The HEAD whose timed-out checks had their last run: they are not run there again.
			const cappedAt = prior !== undefined && prior.runs >= INCONCLUSIVE_RUNS_MAX ? prior.head : undefined;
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
				run = await runWorktreeChecks(
					core.ops,
					worktree,
					(at) => {
						if (recorded?.head === at) {
							for (const r of recorded.results) {
								if (r.inconclusive && cappedAt !== at) continue;
								// A missing tool may be installed since: exit 127 is not remembered for the same HEAD.
								if (r.toolMissing) continue;
								known.set(r.signal, {
									signal: r.signal,
									ok: r.ok,
									detail: r.detail,
									...(r.inconclusive ? { inconclusive: true as const } : {}),
								});
							}
						}
						return known;
					},
					requests,
					abort.signal,
					undefined,
					core.deps.extraDenyCommands,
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
				store.patchLane(
					lane.name,
					{
						event: "checks",
						detail: `${run.results.length - failed.length - inconclusive.length}/${run.results.length} 통과${inconclusive.length > 0 ? ` · ${inconclusive.length} 확인 불가` : ""}`,
						sha: run.head,
					},
					{
						checks: {
							head: run.head,
							results: run.results,
							...(tries === undefined ? {} : { inconclusive: tries }),
							runtime: { ...currentRuntime(), head: run.head },
						},
					},
				);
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
	if (reasons.length > 0)
		return heldByFreeze(core.deps, lane.name, fromTick) ?? (await verdicts.notDone(lane, reasons));
	if (tries !== undefined)
		return judgeInconclusive(core, verdicts, lane, sha, inconclusive, tries.runs, capped, fromTick, held);
	return verdicts.close(lane, sha, held);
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
	verdicts: Verdicts,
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
	const refused = () =>
		heldByFreeze(core.deps, lane.name, fromTick) ??
		verdicts.notDone(
			lane,
			checks.map(
				(check) =>
					`check ${check.id} ${limit} ${INCONCLUSIVE_RUNS_MAX}회 — 오너가 닫지 않음. 검사를 빠르게 할 수 있으면 고쳐 새 커밋으로 다시 주장`,
			),
		);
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
		return verdicts.close(lane, sha, held ?? INCONCLUSIVE_APPROVED);
	}
	log.info("lane_inconclusive_refused", { lane: lane.name, verdict, checks: ids });
	return refused();
}
