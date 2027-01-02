// 소유자 메시지 처리와 레인의 진행·첫 실행 거부 보고를 맡는다. manager.ts의 줄 수 래칫 안에서 이 주제를 나눠 둔다.
import { cutCodePointSafe } from "../channel/text";
import { sessionToResume } from "../core/mailbox";
import type { OmpSessionDriver, TodoPhase } from "../omp/driver";
import { redact } from "../redact";
import type { LaneRow } from "../store/lane-rows";
import type { LaneCore } from "./core";
import { oneLine } from "./docs";
import { CLOSED_LANE_REPLY, MAX_LANE_EVIDENCE, MAX_MILESTONE_CHARS, PAUSED_LANE_REPLY } from "./manager-constants";
import { stopHeldTurn } from "./manager-lifecycle";
import { dropReviewFiles } from "./manager-result";
import { editCard, postInThread } from "./manager-thread-io";
import { type LaneProgressOptions, ownerQuestionOf } from "./owner-silence";
import { verifyProgressEvidence } from "./progress-evidence";
import { resetRunMeta } from "./proof-card-guard";
import { answersLane } from "./status";
import { buildLaneTodos, classifyClosedLaneMessage } from "./trigger";
import { advertisedWorkflow, isUlwWorkflow } from "./workflow";

/**
 * The owner wrote in the lane's thread. On a closed lane only `!reopen` reopens it (same recorded session, root 🔄
 * again); a question is answered by the lane session while the lane stays closed — an answer-only turn makes no
 * commit, so a reopened lane could never leave `working` again — and a control command (`!model`, `!new`…) is
 * neither. A pending claim or question is answered only by a message the session hears or that cuts it off
 * (`answersLane`): the claim then no longer auto-closes.
 */
export function onOwnerMessage(core: LaneCore, lane: LaneRow, text = ""): void {
	const { store, clock } = core.deps;
	const answers = answersLane(text);
	if (answers && lane.meta.ownerQuestion !== undefined)
		store.patchLane(lane.name, undefined, { ownerQuestion: undefined });
	const closedAs = lane.status === "closed" ? classifyClosedLaneMessage(text, lane.meta.land?.state) : undefined;
	// `머지해`/`폐기해` are settled by the caller; a lane without its worktree cannot reopen: no change here.
	if (closedAs === "land" || closedAs === "discard" || closedAs === "pr") return;
	if (closedAs === "question") store.patchLane(lane.name, { event: "owner_question" }, {});
	else if (closedAs === "reopen") {
		if (reopenRefusal(core, lane) !== undefined) return;
		const now = clock.now();
		const reopened = store.transitionLane(
			lane.name,
			"working",
			// `baseSha` moves below: the first of these entries keeps where the lane started (`laneStartOf`).
			{ event: "reopened", ...(lane.meta.baseSha === undefined ? {} : { sha: lane.meta.baseSha }) },
			{
				...resetRunMeta(lane.meta, now),
				integrityApproval: undefined,
				baseSha: lane.meta.sha ?? lane.meta.baseSha,
				land: undefined,
				// Only a PR that exists is kept: the next close asks `PR 갱신` for the same PR.
				pr: lane.meta.pr?.url === undefined ? undefined : { ...lane.meta.pr, state: "published", reason: undefined },
				review: undefined,
				scopeViolations: undefined,
				scopeError: undefined,
				leftovers: undefined,
			},
		);
		core.deps.log.info("lane_reopened", { lane: lane.name });
		dropReviewFiles(core, reopened);
		void core.sync(reopened, "transition");
		const cardTs = lane.meta.land?.cardTs;
		if (cardTs !== undefined) {
			core.spawn(lane.name, () =>
				editCard(core.deps, reopened, cardTs, { kind: "rework", reason: "오너가 레인을 다시 열었습니다." }),
			);
		}
	} else if (lane.status === "done-claimed" && answers)
		store.transitionLane(
			lane.name,
			"working",
			{ event: "owner_reply" },
			{ claim: undefined, integrityApproval: undefined },
		);
}

/**
 * The mailbox reports a held lane's driver working on its own (a queued message omp started without a turn).
 * The thread is warned once per pause (`pausedAt` is the key, so a restart stays quiet too) and the stop is
 * retried once more.
 */
export function onHeldWork(core: LaneCore, originKey: string): void {
	const { store, clock, log } = core.deps;
	const lane = store.getLaneByOrigin(originKey);
	if (lane?.status !== "paused") return;
	const warned = store.getCursor(`lane_paused_work:${lane.name}:${lane.meta.pausedAt ?? 0}`) !== undefined;
	if (!warned) store.setCursor(`lane_paused_work:${lane.name}:${lane.meta.pausedAt ?? 0}`, String(clock.now()));
	log.warn("lane_paused_working", { lane: lane.name, warned });
	core.spawn(lane.name, async () => {
		if (!warned) await postInThread(core.deps, lane, "⚠️ 멈춘 레인이 다시 작업을 시작했습니다 — 다시 멈췄습니다");
		await stopHeldTurn(core, lane.name);
	});
}

/** The task list a fresh session of the lane starts with (its acceptance criteria, then the wrap-up). */
export function initialTodos(core: LaneCore, originKey: string): TodoPhase[] | undefined {
	const lane = core.deps.store.getLaneByOrigin(originKey);
	return lane === undefined ? undefined : buildLaneTodos(lane.meta.acceptance ?? []);
}

/**
 * Why a lane's first prompt must not be sent: the model its tier chose (the origin's setting) is not in omp's model
 * list or the list could not be read, or the ULW workflow its head chose is not loaded in this omp (or the
 * command list could not be read). `undefined` = send it. A chosen `jevify` (omp's own notice) is not checked.
 * Later turns and conversation sessions keep the old behavior: a model omp lacks is logged and the default runs.
 */
export async function launchRefusal(
	core: LaneCore,
	originKey: string,
	driver: Pick<OmpSessionDriver, "availableCommands" | "availableModels">,
): Promise<string | undefined> {
	const model = core.deps.store.getOrigin(originKey)?.model;
	if (model !== null && model !== undefined) {
		try {
			if (!(await driver.availableModels()).includes(model))
				return `레인 모델 \`${model}\`이 레인 omp의 모델 목록에 없습니다`;
		} catch (error) {
			return `레인 모델 \`${model}\`을 확인하지 못했습니다: ${cutCodePointSafe(oneLine(String(error)), 200)}`;
		}
	}
	const workflow = core.deps.store.getLaneByOrigin(originKey)?.meta.workflow;
	if (workflow === undefined || !isUlwWorkflow(workflow.name)) return undefined;
	try {
		if (advertisedWorkflow(await driver.availableCommands(), workflow.name)) return undefined;
	} catch (error) {
		return `워크플로 \`${workflow.name}\` 명령을 확인하지 못했습니다: ${cutCodePointSafe(oneLine(String(error)), 200)}`;
	}
	return `워크플로 \`${workflow.name}\` 명령이 레인 omp에 로드되어 있지 않습니다`;
}

/**
 * Milestone report from the lane (`jabbu_lane_progress`): recorded and shown in the status message at once. It
 * needs evidence: a regular file inside the lane's worktree or a tool call the lane session finished, whose sha256
 * the core records with the milestone. A
 * report that asks the owner to decide (`needsOwner`) is a question, not a claim, and is taken without evidence
 * (a valid file is still recorded). Without usable evidence nothing is recorded.
 */
export async function progress(
	core: LaneCore,
	originKey: string,
	text: string,
	options: LaneProgressOptions = {},
): Promise<string> {
	const lane = core.requireLane(originKey);
	if (lane.status === "closed") return `lane ${lane.name} ${CLOSED_LANE_REPLY}`;
	if (lane.status === "paused") return `lane ${lane.name} ${PAUSED_LANE_REPLY}`;
	const milestone = cutCodePointSafe(redact(text.replace(/\s+/g, " ").trim()), MAX_MILESTONE_CHARS);
	if (milestone === "") throw new Error("text is required");
	const origin = core.deps.store.getOrigin(lane.originKey);
	const sessionFile =
		(await core.deps.session.openFile(lane.originKey)) ?? (origin === undefined ? undefined : sessionToResume(origin));
	const evidence = await verifyProgressEvidence(lane.meta.worktree ?? lane.cwd, options.evidence, sessionFile);
	if (!evidence.ok && options.needsOwner !== true) return `progress not recorded: ${evidence.reason}`;
	const recorded = evidence.ok
		? [...(lane.meta.evidence ?? []), evidence.value].slice(-MAX_LANE_EVIDENCE)
		: lane.meta.evidence;
	const ownerQuestion = ownerQuestionOf(options, core.deps.clock.now());
	const patched = core.deps.store.patchLane(
		lane.name,
		{ event: options.needsOwner === true ? "needs_owner" : "progress", detail: milestone },
		{ milestone, milestoneEvidence: evidence.ok ? evidence.value : undefined, evidence: recorded, ownerQuestion },
	);
	await core.sync(patched, "milestone");
	return "progress recorded";
}

/** Why `!reopen` cannot reopen this closed lane; `undefined` = it can. A landed, pushed-or-not, or discarded lane */
/** has no worktree left to work in, and a landing that is running must not lose its lane. */
export function reopenRefusal(core: LaneCore, lane: LaneRow): string | undefined {
	const land = lane.meta.land;
	if (lane.status !== "closed" || land === undefined) return undefined;
	if (core.held("landing", lane)) return "머지가 진행 중이라 다시 열 수 없습니다. 끝난 뒤 다시 시도하세요.";
	if (land.state === "pending" || land.state === "blocked") return undefined;
	if (land.state === "pr-open")
		return "PR이 열려 CI를 기다리는 중입니다. 코어가 머지하거나 레인으로 돌려보낸 뒤 다시 시도하세요.";
	const done = land.state === "discarded" ? "폐기" : "머지";
	return `이 레인은 이미 ${done}되어 worktree가 없습니다. 이어서 할 일은 새 레인(\`작업: <제목> @<경로>\`)으로 시작하세요.`;
}
