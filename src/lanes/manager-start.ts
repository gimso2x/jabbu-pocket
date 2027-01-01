import type { MessageRef } from "../channel/port";
import { cutCodePointSafe, formatElapsed } from "../channel/text";
import { withThreadWord } from "../channel/thread-word";
import { parseThreadRef, threadRefOf } from "../core/normalize";
import { laneOriginKey } from "../core/origin-prefixes";
import { frozenMessage } from "../ops/freeze";
import { redact } from "../redact";
import type { LaneExternalPr, LaneLand } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";
import { localDay } from "../time";
import { diskHeadroom } from "../turn/host-resources";
import { startCapacity } from "../turn/start-capacity";
import {
	claimBorrowedThread,
	failBorrowedStatus,
	failLaneRoot,
	type OpenedLaneThread,
	openLaneThread,
} from "./borrow-thread";
import { chatText, unmention } from "./chat-text";
import { laneChecksOf } from "./checker";
import type { LaneCore } from "./core";
import { planLocations } from "./declared";
import { oneLine, worktreePathOf } from "./docs";
import { neverRejects, removalRefusal } from "./land";
import { archiveLaneProgress, preserveLaneArtifacts } from "./lane-artifacts";
import { confirmLaneForce } from "./lane-force";
import { leftoverCleanup, treeOf } from "./lane-tree";
import { laneHeadOf, makeLaneWorktree } from "./lane-worktree";
import { DEFAULT_MAX_LANES, LaneCapError, LaneInputError, MAX_BRIEF_CHARS } from "./manager-constants";
import { cleanupStartLeftovers, laneWorktreeDirTaken } from "./manager-host";
import type { LaneStartInput } from "./manager-reservations";
import { pauseButton, slugify, splitModelThinking } from "./manager-text";
import { archiveThreadOf, postInThread } from "./manager-thread-io";
import { ownerOriginBlock } from "./owner-origin";
import { defaultPrTools, resolveExternalPr } from "./pr";
import { supersedeLaneReservations } from "./reservation-supersede";
import { applyRiskFloor } from "./risk-floor";
import { openLanesOfRepo } from "./same-repo";
import { expectsCheck, NO_CHECK_NOTE, parseStartArgs, startDir } from "./start-args";
import { closedDrawn } from "./sync";
import { buildLanePrompt } from "./trigger";
import { findReusableOpenLane, normalizeLaneTitle } from "./trigger-format";
import { defaultGit } from "./verify";
import { resolveWorkerTier } from "./worker-tier";
import { skipExhaustedWorkerTier } from "./worker-tier-quota";
import { laneBranchOf, laneIdsOnBranches, nextLaneId, resolveLaneRepo } from "./worktree";

function uniqueName(core: LaneCore, base: string): string {
	let name = base;
	for (let n = 2; core.deps.store.getLane(name) || core.starts.names.has(name); n += 1) name = `${base}-${n}`;
	return name;
}

/**
 * Creates the lane's worktree and branch, the thread, the registry row and starts the lane's first turn. The lane
 * works in `<repo>-l-yyyymmdd-nn` on `lane/L-YYYYMMDD-NN`, at the same sub path `cwd` had in its repository; the
 * repository's own checkout is never touched, so several lanes can run on one repository. `acceptance` and `risk`
 * arrive as the tool received them and are validated here. Throws `LaneInputError` for a refusal (nothing created).
 */
export async function startLane(
	core: LaneCore,
	input: LaneStartInput,
): Promise<LaneRow & { startNote?: string; reused?: boolean }> {
	const { store, channels, clock, log } = core.deps;
	const frozen = core.deps.frozen?.();
	if (frozen !== undefined) {
		log.warn("lane_refused_frozen", { channel: input.channel });
		throw new LaneInputError(frozenMessage(frozen));
	}
	const { title, titleHash } = normalizeLaneTitle(input.title);
	if (title === "") throw new LaneInputError("작업 제목이 비어 있습니다.");
	const models = core.deps.laneModels?.(input.parentOrigin);
	const parsed = parseStartArgs(input, models);
	const { risk, acceptance, scope, requestedTier, tierConfidence, tierReason, externalPrInput, workflow } = parsed;
	const { brief, briefCut, fullBrief } = parsed;
	const givenReason = tierReason === undefined ? "" : redact(oneLine(tierReason));
	// Topic keywords put a floor under the class (raise only); `startNote` tells the starter.
	const floored = applyRiskFloor(risk, [title, fullBrief]);
	// The tier follows the final risk (floor applied; an unrated lane counts as DEFAULT_LANE_RISK); a held provider
	// moves a default tier to another configured one.
	const requested = {
		tier: requestedTier,
		tierReason: givenReason !== "" ? givenReason : requestedTier === undefined ? `위험 ${floored.risk} 기본` : "요청",
	};
	const worker = skipExhaustedWorkerTier(resolveWorkerTier(floored.risk, requested, models), {
		risk: floored.risk,
		explicit: requestedTier !== undefined,
		models,
		refusal: core.deps.quotaRefusal,
	});
	const model = splitModelThinking(worker.model);
	const cwd = startDir(input.cwd);
	// Both checks run before the gate's await: a concurrent start of the same key sees the registration.
	if (input.reuseOpen === true && input.parentOrigin !== undefined) {
		const open = findReusableOpenLane(store.listLanes(), input.parentOrigin, title, titleHash, cwd);
		if (open !== undefined) {
			log.info("lane_start_reused", { lane: open.name, parentOrigin: input.parentOrigin });
			const startNote = `이미 같은 요청의 레인이 열려 있어 새로 만들지 않았습니다: ${open.name}`;
			return { ...open, reused: true, startNote };
		}
	}
	// A start without a conversation (no `parentOrigin`) has nothing to be the same request of: its key is its own.
	const startKey = `${input.parentOrigin ?? crypto.randomUUID()}\0${titleHash ?? title}\0${cwd}`;
	if (core.starts.keys.has(startKey)) throw new LaneInputError("같은 레인을 시작하는 중입니다");
	core.starts.keys.add(startKey);
	const borrowed = claimBorrowedThread(input, core.starts.threads, core.deps.store);
	try {
		// A lane brief reaches an unattended worker: the handoff risk scan gates it first (a reuse sends none).
		const gateSuffix = await (require("./brief-gate") as typeof import("./brief-gate")).gateLaneBrief(core.deps, {
			...input,
			cwd,
			acceptance,
		});
		const found = await resolveLaneRepo(cwd);
		if (!found.ok) throw new LaneInputError(found.problem);
		const { repo, baseBranch, sub } = found.value;
		const disk = diskHeadroom(repo, core.deps.statfs);
		let capacity = startCapacity(core.deps.hostLoad, [disk], core.deps.hostSessions);
		// The child kept ready for a conversation must not cost a lane its place: end it, then measure once more.
		if (
			(capacity.sessionFull === true || capacity.memoryLow === true) &&
			(await core.deps.hostSessions?.releaseStandby?.()) === true
		)
			capacity = startCapacity(core.deps.hostLoad, [disk], core.deps.hostSessions);
		const quotaHold = core.deps.quotaRefusal?.(model?.model);
		const refusals = [...capacity.refusals, ...(quotaHold === undefined ? [] : [quotaHold])];
		// `force` is the model's claim the owner ordered it: each refusal asks the owner on a card (no approver → refused).
		if (refusals.length > 0 && !(await confirmLaneForce(core.deps, input, refusals))) {
			log.warn("lane_start_refused_capacity", { channel: input.channel, repo, refusals: [...refusals] });
			throw new LaneInputError(`시작 거부: ${refusals.join(", ")}`);
		}
		if (refusals.length > 0) log.info("lane_start_forced", { channel: input.channel, repo });
		const branchIds = await laneIdsOnBranches(repo);
		const max = core.deps.maxLanes?.() ?? DEFAULT_MAX_LANES;
		if (store.countOpenLanes() + core.starts.count >= max) throw new LaneCapError(max);
		// No await between picking the id and reserving it: a concurrent start sees the reservation.
		const rowIds = new Set(store.listLanes().map((lane) => lane.meta.laneId));
		const laneId = nextLaneId(
			localDay(clock.now(), core.deps.timezone),
			(id) => rowIds.has(id) || branchIds.has(id) || core.starts.laneIds.has(id) || laneWorktreeDirTaken(repo, id),
			core.deps.idStart?.() ?? 1,
		);
		const worktree = worktreePathOf(repo, laneId);
		const branch = laneBranchOf(laneId);
		// Root and status are mrkdwn: the model's title must not mention anyone (`<!channel>` stays text).
		const shown = chatText(title);
		core.starts.count += 1;
		let starting = true;
		core.starts.laneIds.add(laneId);
		let created = false;
		let reservedName: string | undefined;
		// Filled as the root/thread come up: a later failure turns the root into ❌ so no 🔄 root is left behind.
		const opened: OpenedLaneThread = { thread: false };
		let statusRef: MessageRef | undefined;
		let lane: LaneRow | undefined;
		let externalPr: LaneExternalPr | undefined;
		try {
			if (externalPrInput !== undefined) {
				const at = { repoDir: repo, baseBranch, title, laneId };
				const resolved = await resolveExternalPr(externalPrInput, at, (core.deps.prTools ?? defaultPrTools).git);
				if (!resolved.ok) throw new LaneInputError(resolved.problem);
				externalPr = resolved.value;
			}
			await makeLaneWorktree(core.ops, repo, worktree, branch);
			created = true;
			const { baseSha, laneCwd } = await laneHeadOf(core.ops, worktree, sub);
			const port = channels.portFor(input.channel);
			// A borrowed thread is the conversation itself (or the owner's inline root with a new thread opened on it).
			const place = { channel: input.channel, title: withThreadWord("working", title), shown };
			const { channel: laneChannel, threadId, meta: threadMeta } = await openLaneThread(port, place, borrowed, opened);
			// No await between picking the name and reserving it (like the lane id above).
			const name = uniqueName(core, slugify(title));
			core.starts.names.add(name);
			reservedName = name;
			// The status message carries the ⏸ button from the very first draw; `LaneCore.sync` keeps it on every edit.
			const statusText = `⏳ ${shown} · ${formatElapsed(0)}`;
			const at = { conversationId: laneChannel, threadId };
			const status = await port.post(at, { text: statusText, buttons: [pauseButton(name)] });
			statusRef = { platform: port.platform, conversationId: laneChannel, messageId: status.messageId, threadId };
			const originKey = laneOriginKey(name);
			const now = clock.now();
			lane = store.insertLane({
				name,
				title,
				threadRef: threadRefOf(laneChannel, threadId),
				originKey,
				cwd: laneCwd,
				sessionDir: core.deps.sessionDirFor(originKey),
				meta: {
					statusTs: status.messageId,
					startedAt: now,
					lastProgressAt: now,
					...threadMeta,
					renderedStatus: statusText,
					steerSeq: 0,
					guard: { runSeq: 1 },
					baseSha,
					laneId,
					...(titleHash === undefined ? {} : { titleHash }),
					...(input.parentOrigin === undefined ? {} : { parentOrigin: input.parentOrigin }),
					requestedCwd: cwd,
					repo,
					worktree,
					branch,
					baseBranch,
					// Unrated lanes count as DEFAULT_LANE_RISK; the confident band is for explicit risks only.
					...(input.risk === undefined && floored.risk === risk ? {} : { risk: floored.risk }),
					tier: worker.tier,
					tierReason: worker.tierReason,
					...(tierConfidence === undefined ? {} : { tierConfidence }),
					...(worker.model === null ? {} : { workerModel: worker.model }),
					acceptance,
					...(scope.length === 0 ? {} : { scope }),
					...(brief === "" ? {} : { brief }),
					...(externalPr === undefined ? {} : { externalPr }),
					...(workflow === undefined ? {} : { workflow }),
				},
			});
			// The row counts under the cap from here on: this start is not counted beside it.
			core.starts.count -= 1;
			starting = false;
			if (model !== undefined) {
				store.ensureOrigin(lane.originKey, lane.sessionDir);
				store.setOriginSettings(lane.originKey, model);
			}
			log.info("lane_started", {
				lane: lane.name,
				origin: lane.originKey,
				cwd: lane.cwd,
				branch,
				model: model?.model,
				tier: worker.tier,
			});
			if (floored.note !== undefined)
				log.info("lane_risk_floor_raised", { lane: lane.name, from: risk, to: floored.risk });
			core.send(
				lane.name,
				"start",
				buildLanePrompt({
					name: lane.name,
					title,
					cwd: lane.cwd,
					brief: input.brief,
					ownerOrigin: ownerOriginBlock(input.parentOrigin, store),
					branch,
					baseBranch,
					acceptance,
					externalPr,
					land: (await core.deps.landMode?.(repo))?.config,
					workflow,
					sameRepoLanes: await openLanesOfRepo(store.listLanes(), lane.name, repo, core.matcher),
				}) + planLocations(input.brief, core.deps.recordsRepo?.()),
			);
			// After the first prompt went out: a prompt that fails to build closes the lane in `failLaunch`, so the reservation must survive.
			supersedeLaneReservations(core.deps, lane.name);
		} catch (error) {
			if (lane !== undefined) {
				const { originKey } = lane;
				// Through a promise of its own, as the manager's `failLaunch`: one hop less answers before the parent's log line.
				const close = async () => failLaunch(core, originKey, cutCodePointSafe(oneLine(String(error)), 200));
				await close().catch(() => undefined);
				throw error;
			}
			// The borrowed thread is the conversation: its status (when it was posted) says ❌, nothing is archived.
			if (borrowed !== undefined && statusRef !== undefined)
				await failBorrowedStatus(channels.portFor(statusRef.conversationId), log, statusRef, shown);
			// The root stays in the channel and says the lane never started.
			await failLaneRoot(core.deps, opened, shown);
			if (created) await cleanupStartLeftovers(core.deps, core.ops, { repo, worktree, branch, laneId });
			throw error;
		} finally {
			if (starting) core.starts.count -= 1;
			core.starts.laneIds.delete(laneId);
			if (reservedName !== undefined) core.starts.names.delete(reservedName);
		}
		if (briefCut) log.warn("lane_brief_cut", { lane: lane.name, chars: fullBrief.length, kept: MAX_BRIEF_CHARS });
		const cutNote = `브리프 ${fullBrief.length}자 중 앞 ${MAX_BRIEF_CHARS}자만 독립 리뷰에 남겼습니다. 긴 스펙은 파일로 두고 브리프에는 경로를 적으세요.`;
		const unchecked = expectsCheck(lane.meta.risk) && laneChecksOf(lane.meta.acceptance ?? []).length === 0;
		const notes = [
			floored.note,
			gateSuffix === "" ? undefined : gateSuffix.trim(),
			worker.note,
			capacity.warning,
			briefCut ? cutNote : undefined,
			unchecked ? NO_CHECK_NOTE : undefined,
		].filter((note) => note !== undefined);
		return notes.length === 0 ? lane : { ...lane, startNote: notes.join("\n") };
	} finally {
		core.starts.keys.delete(startKey);
		if (borrowed !== undefined) core.starts.threads.delete(borrowed.threadRef);
	}
}

/**
 * The first prompt was refused (`launchRefusal`) and its child stopped: the lane closes as failed — ❌ root, the
 * reason in the thread, its worktree and branch removed (both left when files turned up in the worktree). The registry has no direct working → closed edge, so the
 * row goes through `done-claimed` with the failure on both history entries; no claim, review or landing follows.
 */
async function failLaneLaunch(core: LaneCore, originKey: string, reason: string): Promise<void> {
	const { deps } = core;
	const { store, log } = deps;
	const lane = store.getLaneByOrigin(originKey);
	if (lane === undefined || lane.status !== "working") return;
	const tree = treeOf(lane);
	const refused =
		tree === undefined
			? undefined
			: await removalRefusal(neverRejects(deps.landGit ?? defaultGit), tree.worktree, lane.meta.baseSha, {
					preserveEvidence: () => preserveLaneArtifacts(deps, lane.name, tree.worktree),
					archiveProgress: () => archiveLaneProgress(deps, lane.name, tree.worktree),
				});
	const left =
		tree === undefined || refused !== undefined
			? []
			: await core.removeWorktree(lane.name, { ...tree, keepChanges: true });
	const cleanup = refused ?? (left.length > 0 ? leftoverCleanup(left) : undefined);
	const land: LaneLand = { state: "discarded", attempts: 0, reason, ...(cleanup === undefined ? {} : { cleanup }) };
	store.transitionLane(lane.name, "done-claimed", { event: "launch_failed", detail: reason });
	const closed = store.transitionLane(
		lane.name,
		"closed",
		{ event: "closed", detail: `시작 실패: ${reason}` },
		{ launchFailed: reason, land },
	);
	log.warn("lane_launch_failed", { lane: lane.name, reason });
	if (cleanup !== undefined) log.warn("lane_launch_cleanup_left", { lane: lane.name, left: cleanup });
	const tidied =
		cleanup === undefined
			? "고 worktree와 브랜치를 지웠습니다."
			: refused === undefined
				? `지만 정리하지 못했습니다: ${left.join(", ")} — 손으로 지우세요.`
				: `습니다. ${refused}.`;
	const notice = `❌ 레인을 시작하지 못했습니다: ${reason}. 첫 프롬프트를 보내지 않았${tidied}`;
	await postInThread(deps, closed, unmention(notice));
	const synced = await core.sync(closed, "transition");
	// Archive only a thread whose ❌ root and status were drawn; a borrowed thread (the origin chat) stays open.
	const parsed = parseThreadRef(synced.threadRef);
	if (parsed !== undefined && synced.meta.borrowedThread !== true && closedDrawn(synced)) {
		const platform = deps.channels.portFor(parsed.channel).platform;
		await archiveThreadOf(deps, { platform, conversationId: parsed.channel, messageId: parsed.threadTs }, lane.name);
	}
}

/** The step the manager and a failed start call: a refused launch closes the lane as failed. */
export async function failLaunch(core: LaneCore, originKey: string, reason: string): Promise<void> {
	return failLaneLaunch(core, originKey, reason);
}
