import type { OmpSessionDriver, TodoPhase } from "../omp/driver";
import type { Store } from "../store/db";
import type { LaneBoardPost } from "../store/lane-board";
import type { LaneReservation, LaneRow } from "../store/lane-rows";
import { type BoardWakeResult, wakeForBoardMention } from "./board-mentions";
import { LaneCore } from "./core";
import { announceLane } from "./manager-announce";
import { PR_CUT_BY_STOP } from "./manager-constants";
import { discardLane, requestLand } from "./manager-landing";
import { attachLane, detachLane, pauseLane, pickSession, resumeLane } from "./manager-lifecycle";
import { initialTodos, launchRefusal, onHeldWork, onOwnerMessage, progress, reopenRefusal } from "./manager-owner";
import { attachExternalPr, holdPublish, requestPublish } from "./manager-publish";
import {
	cancelReservation,
	type LaneReserveInput,
	type LaneStartInput,
	reserve,
	startReservation,
} from "./manager-reservations";
import { acceptByOwner, claimDone } from "./manager-settle";
import { failLaunch, startLane } from "./manager-start";
import { threadLink } from "./manager-thread-io";
import { tickAll } from "./manager-tick";
import type { LaneAttachOutcome, LaneManagerDeps, LaneRequestOutcome } from "./manager-types";
import type { LaneProgressOptions } from "./owner-silence";
import type { ClaimEvidence } from "./verify";

/** Work lanes: one omp session per long task with its own thread, registry row and verified end. */
export class LaneManager {
	readonly #core: LaneCore;

	constructor(deps: LaneManagerDeps) {
		this.#core = new LaneCore(deps, announceLane);
	}

	/** Resolves once the background work started so far (Outcome cards, auto-merges) has finished. */
	async idle(): Promise<void> {
		while (this.#core.background.size > 0) await Promise.all([...this.#core.background]);
	}

	/** Whether the core is rebasing the worktree of this origin's lane right now, or a discard is removing it:
	 * the origin's mailbox holds its rows so no lane turn runs in the worktree meanwhile (the daemon's `isHeld`). */
	isCoreRebasing(originKey: string): boolean {
		return this.#core.held("turnsHeld", { originKey });
	}

	/** A board post called this lane (`mentions`): wakes it unless held or throttled. */
	wakeForBoardMention(laneName: string, post: LaneBoardPost): Promise<BoardWakeResult> {
		return wakeForBoardMention(this.#core.deps, (key) => this.isCoreRebasing(key), laneName, post);
	}

	/** Tests only: resolves once the verdicts running in the background (and those they started) have ended. */
	async settledInBackground(): Promise<void> {
		while (this.#core.settles.size > 0) await Promise.all([...this.#core.settles]);
	}

	/**
	 * The core is stopping: running checks and reviews are killed (their results are not recorded) and no new one starts. The
	 * verdicts themselves are not awaited — the claim stays in the registry and the tick after the restart judges it.
	 */
	stop(): void {
		this.#core.stopped = true;
		for (const abort of this.#core.checkAborts.keys()) abort.abort();
		// A publish waiting for its approval (or pushing) is cut: nothing more goes out, the lane is held for the owner.
		for (const [name, abort] of this.#core.publishing) {
			abort.abort();
			const row = this.#core.patchPr(
				name,
				{ state: "held", reason: PR_CUT_BY_STOP },
				{ event: "pr_held", detail: PR_CUT_BY_STOP },
			);
			this.#core.release("landing", { name });
			this.#core.spawn(name, () => this.#core.redrawCard(row));
		}
		this.#core.publishing.clear();
		// The PR reads are read-only: aborting them loses nothing (the write steps of a PR landing resume from `step`).
		this.#core.prWatch.stop();
		this.#core.prLand.stop();
	}

	get store(): Store {
		return this.#core.deps.store;
	}

	/** Creates the lane's worktree, thread and row and starts its first turn (`startLane`); throws `LaneInputError` for a refusal. */
	start(input: LaneStartInput): Promise<LaneRow & { startNote?: string; reused?: boolean }> {
		return startLane(this.#core, input);
	}

	/**
	 * The owner wrote in the lane's thread. On a closed lane only `!reopen` reopens it (same recorded session, root 🔄
	 * again); a question is answered by the lane session while the lane stays closed; a pending claim is answered by
	 * the message (`manager-owner.ts`).
	 */
	onOwnerMessage(lane: LaneRow, text = ""): void {
		onOwnerMessage(this.#core, lane, text);
	}

	/**
	 * The owner stops this one lane (`멈춰` in the thread or the ⏸ button): registry first, then the turn
	 * (`pauseLane`; a closed lane only has its auto-merge held).
	 */
	async pause(
		name: string,
		by: "owner-message" | "button" | "integrity-unanswered",
		detail: string = by,
	): Promise<LaneRequestOutcome> {
		return pauseLane(this.#core, name, by, detail);
	}

	/** The owner gives the lane back (`계속`/▶), the only way out of `paused` (see `resumeLane`). */
	async resume(name: string, by: "owner-message" | "button" | "attach"): Promise<LaneRequestOutcome> {
		return resumeLane(this.#core, name, by);
	}

	/** `jabbu-pocket lanes attach`: hands the lane's session to a terminal omp (`attachLane`). */
	async attach(name: string, request: { pid: number; wait: boolean; keepPaused: boolean }): Promise<LaneAttachOutcome> {
		return attachLane(this.#core, name, request);
	}

	/** The terminal omp ended (or its attach process is gone): the lane is pinned to its file and resumed. */
	async detach(
		name: string,
		request: { sessionFile: string; newFiles: readonly string[]; by: "cli" | "orphan" },
	): Promise<LaneRequestOutcome> {
		return detachLane(this.#core, name, request);
	}

	/** The owner picked the session file a lane continues after a terminal hand-back that left new files. */
	async pickSession(name: string, index: number): Promise<LaneRequestOutcome> {
		return pickSession(this.#core, name, index);
	}

	/** The mailbox reports a held lane's driver working on its own (`manager-owner.ts`). */
	onHeldWork(originKey: string): void {
		onHeldWork(this.#core, originKey);
	}

	/** The task list a fresh session of the lane starts with (its acceptance criteria, then the wrap-up). */
	initialTodos(originKey: string): TodoPhase[] | undefined {
		return initialTodos(this.#core, originKey);
	}

	/** Why a lane's first prompt must not be sent (`manager-owner.ts`). */
	async launchRefusal(
		originKey: string,
		driver: Pick<OmpSessionDriver, "availableCommands" | "availableModels">,
	): Promise<string | undefined> {
		return launchRefusal(this.#core, originKey, driver);
	}

	/** A refused launch closes the lane as failed; the body lives in `manager-start.ts`. */
	async failLaunch(originKey: string, reason: string): Promise<void> {
		return failLaunch(this.#core, originKey, reason);
	}

	/** Milestone report from the lane (`jabbu_lane_progress`): recorded and shown at once (`manager-owner.ts`). */
	async progress(originKey: string, text: string, options: LaneProgressOptions = {}): Promise<string> {
		return progress(this.#core, originKey, text, options);
	}

	/** The lane says it is done. The core decides with git, not with the lane's word (`claimDone`). */
	claimDone(originKey: string, evidence: ClaimEvidence & { leftovers?: unknown }): Promise<string> {
		return claimDone(this.#core, originKey, evidence);
	}

	/** Why `!reopen` cannot reopen this closed lane; `undefined` = it can. */
	reopenRefusal(lane: LaneRow): string | undefined {
		return reopenRefusal(this.#core, lane);
	}

	/** Lands a closed lane: the owner's `머지` button or `머지해` (`owner`), or `taskAutoLand` (`auto`). */
	requestLand(name: string, by: "owner" | "auto"): Promise<LaneRequestOutcome> {
		return requestLand(this.#core, name, by);
	}

	/** Discards a closed lane unmerged (the owner's `폐기` button or `폐기해`). */
	discard(name: string): Promise<LaneRequestOutcome> {
		return discardLane(this.#core, name);
	}

	/** `!pr` (설계 1): marks a closed lane's work as a GitHub PR and redraws its card (`manager-publish.ts`). */
	async attachExternalPr(name: string, given: { repo?: string; prNumber?: number }): Promise<LaneRequestOutcome> {
		return attachExternalPr(this.#core, name, given);
	}

	/** `보류` (설계 5): the external PR waits for the owner; nothing goes out. */
	async hold(name: string): Promise<LaneRequestOutcome> {
		return holdPublish(this.#core, name);
	}

	/** `PR 게시` (설계 3): the click is answered at once; the approval and publish run in the background. */
	async requestPublish(name: string): Promise<LaneRequestOutcome> {
		return requestPublish(this.#core, name);
	}

	/** `!prwatch off <레인>`: the owner stops reading this lane's published PR (`PrWatchRunner.off`). */
	stopPrWatch(name: string): Promise<LaneRequestOutcome> {
		return this.#core.prWatch.off(name);
	}

	/** Closes a `not-done` lane whose check failed when the owner writes `닫아`. */
	acceptByOwner(name: string): Promise<LaneRequestOutcome> {
		return acceptByOwner(this.#core, name);
	}

	/**
	 * `jabbu_work_start` with `after`: freezes `start`'s arguments for a later ▶ (`manager-reservations.ts`). Refused
	 * (`LaneInputError`, nothing stored) for an argument `start` would refuse, for a missing prerequisite, in another
	 * repository, without a worktree, already discarded, repeated, named like the lane itself, or more than
	 * `RESERVATION_AFTER_MAX`.
	 */
	async reserve(input: LaneReserveInput): Promise<LaneReservation> {
		return reserve(this.#core, input);
	}

	/** ▶ 시작: the prerequisites and the expiry are read again, then the frozen arguments go to `start`. */
	async startReservation(id: number): Promise<LaneRequestOutcome> {
		return startReservation(this.#core, id);
	}

	/** ✖ 취소: a `waiting` or `ready` reservation is dropped. */
	cancelReservation(id: number): LaneRequestOutcome {
		return cancelReservation(this.#core, id);
	}

	/**
	 * Link to the lane's thread where it is not the conversation the lane was asked from (a platform whose threads are
	 * opened apart, Discord); `undefined` when the platform has none or when the lookup fails (logged).
	 */
	async threadLink(lane: LaneRow): Promise<string | undefined> {
		return threadLink(this.#core.deps, lane);
	}

	/** The periodic work (`tickAll`): deferred verdicts, landings cut off, reservations and every lane's messages. */
	tick(): Promise<void> {
		return tickAll(this.#core);
	}
}
