// 레인 관리자의 잠금과 메모리 상태가 모두 사는 곳. 단계 함수(`manager-*.ts`, `outside-landing.ts`)는 `LaneCore`를 첫
// 인자로 받는다. 거절은 부르는 쪽이 `held`로 정하고, 확인과 잡기(`holding`·`take`) 사이에 `await`를 두지 않는다.
import { errorFields } from "../channel/text";
import type { LaneLand, LanePr } from "../store/lane-meta";
import type { LaneRow } from "../store/lane-rows";
import { createGateSlot, type GateSlot } from "./gate-slot";
import { createLaneHostOps, type LaneHostOps } from "./host";
import { createGatedLander, type GatedLand } from "./land-gate";
import { LandProbeCache } from "./land-outside";
import type { LaneRemoval, LaneRemoved } from "./lane-tree";
import { archiveLaneProgress, preserveLaneArtifacts, removeLaneWorktreeOf } from "./manager-host";
import { PrLandHost } from "./manager-pr-land";
import { PrWatchRunner } from "./manager-pr-watch";
import { holdReworkWhileFrozen, showLaneResult } from "./manager-result";
import { editCard, ownerOf, postInThread } from "./manager-thread-io";
import type { LandRun, LaneManagerDeps, SettleOutcome } from "./manager-types";
import { repoMatchesCommonDir } from "./repo-match";
import type { RepoMatcher } from "./same-repo";
import { sendToLane } from "./send-fence";
import { syncLane } from "./sync";

type OfLane = Pick<LaneRow, "name">;
type LedgerEntry = { event: string; detail?: string; sha?: string };

/** The locks, and whose each one is: an origin's lock never takes a lane's name for its key, nor the other way round. */
interface Holds {
	/** The lane's merge, discard, close or publish runs in this process: a second request (a double click) does nothing. */
	landing: OfLane;
	/** The lane is being discarded (also `landing`): nothing else moves it meanwhile. */
	discarding: OfLane;
	/** The lane's terminal hand-over runs (the orphan check and a second attach leave it alone). */
	attaching: OfLane;
	/** The lane's verdict runs. */
	settling: OfLane;
	/** The lane's Outcome card is being posted (a close and a tick never post two). */
	announcing: OfLane;
	/** The lane's independent review runs (in the background: a tick never waits for one). */
	reviewing: OfLane;
	/** The origin's lane worktree is under an operation that forbids turns — a core rebase, or a landing, a discard or a failed start removing it (they never overlap: all but the failed start hold `landing`, and that one's lane is not closed yet). Its mailbox holds its rows (`isCoreRebasing`). */
	turnsHeld: Pick<LaneRow, "originKey">;
}

const keyOf = (hold: keyof Holds, of: { name?: string; originKey?: string }): string =>
	(hold === "turnsHeld" ? of.originKey : of.name) as string;

/** The locks and the in-memory state of the lane manager, with the small moves every stage shares. */
export class LaneCore {
	readonly ops: LaneHostOps;
	/** The review slot (the daemon gives two at once). */
	readonly reviewSlot: GateSlot;
	readonly landProbes = new LandProbeCache();
	readonly land: GatedLand;
	/** Reads the published external PRs (pr-watch) and the PRs of `land: "pr"` lanes: both run in the background. */
	readonly prWatch: PrWatchRunner;
	readonly prLand: PrLandHost;
	/** Puts up a closed lane's Outcome card (`announceLane`): handed in, as its module is above the verdict that calls it. */
	readonly announce: (name: string) => Promise<void>;
	readonly #holds: Record<keyof Holds, Set<string>> = {
		landing: new Set(),
		discarding: new Set(),
		attaching: new Set(),
		settling: new Set(),
		announcing: new Set(),
		reviewing: new Set(),
		turnsHeld: new Set(),
	};
	/** External PR publishes running in this process (also in `landing`): `stop()` aborts them. */
	readonly publishing = new Map<string, AbortController>();
	/** Of `landing`, the merges (not a close, discard or publish) and how far each is (`LandRun`; memory only). */
	readonly landRuns = new Map<string, LandRun>();
	/** A tick verdict that was deferred judges the same claim (`claimedAt`) again only from `at` (memory only). */
	readonly nextSettleAt = new Map<string, { claimedAt: number; at: number }>();
	/** Landings that would send their lane back to work, held by a freeze (`holdReworkWhileFrozen`; memory only). */
	readonly reworkHeld = new Set<string>();
	/** Lanes that claimed again while their verdict ran: judged again as soon as it ends. */
	readonly resettle = new Set<string>();
	/** What the starts in flight hold before their lane has a registry row. */
	readonly starts = {
		/** Starts that hold a place under the lane cap. */
		count: 0,
		/** Lane ids already picked (two starts never take the same id). */
		laneIds: new Set<string>(),
		/** Lane names already picked (the status message is posted in between). */
		names: new Set<string>(),
		/** Keys (parentOrigin, title, cwd): a second start of the same key is refused. */
		keys: new Set<string>(),
		/** Conversation threads (`<channel>:<threadId>`) being borrowed: a second start opens a sibling. */
		threads: new Set<string>(),
		/** Reservations whose ▶ is inside `start` in this process: a `started` row without a lane is not an orphan yet. */
		reservations: new Set<number>(),
	};
	/** Work started without awaiting it (the card and auto-merge after a close); `idle()` waits for it. */
	readonly background = new Set<Promise<void>>();
	/** Verdicts started without awaiting them (by the tick, or a claim that overlapped a verdict). */
	readonly settles = new Set<Promise<void>>();
	/** The running checks' and reviews' abort switches (`stop()` pulls them), a check's with its lane (`abortChecks`). */
	readonly checkAborts = new Map<AbortController, string | undefined>();
	stopped = false;
	/** One `[check: …]` run at a time across all lanes: the tail of the queue for the check slot. */
	#checkSlotTail: Promise<void> = Promise.resolve();
	/** Lanes whose channel was found unregistered by a draw: the skip is logged once per lane per process. */
	readonly #unroutableWarned = new Set<string>();

	constructor(
		readonly deps: LaneManagerDeps,
		announce: (core: LaneCore, name: string) => Promise<void>,
	) {
		this.announce = (name) => announce(this, name);
		this.reviewSlot = deps.gateSlot ?? createGateSlot();
		this.ops = deps.hostOps ?? createLaneHostOps({ warn: (event, fields) => deps.log.warn(event, fields) });
		this.land = deps.land ?? createGatedLander({ removeWorktree: (input) => this.ops.removeWorktree(input) });
		this.prWatch = new PrWatchRunner(this);
		this.prLand = new PrLandHost({
			deps,
			removeWorktree: (input) => this.ops.removeWorktree(input),
			patchLand: (name, patch, entry) => this.patchLand(name, patch, entry),
			holdTurns: (lane) => this.holdTurns(lane),
			preserve: (name, worktree) => preserveLaneArtifacts(deps, name, worktree),
			archiveProgress: (name, worktree) => archiveLaneProgress(deps, name, worktree),
			sync: (row) => this.sync(row, "transition"),
			showResult: (row, fresh) => showLaneResult(deps, row, fresh),
			editCard: (row, cardTs, view) => editCard(deps, row, cardTs, view),
			post: (lane, text) => postInThread(deps, lane, text),
			send: (name, kind, text) => this.send(name, kind, text),
			holdRework: (lane, reason) => holdReworkWhileFrozen(deps, this.reworkHeld, lane, reason),
		});
	}

	/** Whether the lock is taken; reading it never takes it. */
	held<H extends keyof Holds>(hold: H, of: Holds[H]): boolean {
		return this.#holds[hold].has(keyOf(hold, of));
	}

	/**
	 * Takes a lock that `release` gives back: one handed over to background work, or one whose release must share a step
	 * with what comes after it. Everything else uses `holding`.
	 */
	take<H extends keyof Holds>(hold: H, of: Holds[H]): void {
		if (this.held(hold, of)) throw new Error(`${hold} is already held for ${keyOf(hold, of)}`);
		this.#holds[hold].add(keyOf(hold, of));
	}

	release<H extends keyof Holds>(hold: H, of: Holds[H]): void {
		this.#holds[hold].delete(keyOf(hold, of));
	}

	/** Runs `work` under the lock, taken before this returns. A lock already held is the caller's mistake: it throws, never waits. */
	async holding<H extends keyof Holds, T>(hold: H, of: Holds[H], work: () => Promise<T>): Promise<T> {
		this.take(hold, of);
		try {
			return await work();
		} finally {
			this.release(hold, of);
		}
	}

	/**
	 * Before a cleanup removes the worktree of `lane`: no turn starts there until `resumeTurns`, and its idle child (which
	 * has the worktree as its cwd) stops. `false`: a turn already runs there, so the worktree has to stay.
	 */
	async holdTurns(lane: LaneRow): Promise<boolean> {
		if (!this.held("turnsHeld", lane)) this.take("turnsHeld", lane);
		const running = (): boolean => this.deps.laneBusy?.(lane.originKey) === true;
		const ran = running();
		await this.deps.stopWhenIdle(lane.originKey);
		return !ran && !running();
	}

	/** Lets the turns of `lane` start again and sends what came in meanwhile. A failure is logged: the pending sweep retries it. */
	async resumeTurns(lane: LaneRow): Promise<void> {
		this.release("turnsHeld", lane);
		try {
			await this.deps.resumePending(lane.originKey);
		} catch (error) {
			this.deps.log.error("lane_resume_failed", { lane: lane.name, ...errorFields(error) });
		}
	}

	/** Ends a publish of `name` with its `landing` lock; a switch `stop()` already cut (or a later publish replaced) ends nothing. */
	endPublish(name: string, abort: AbortController): void {
		if (this.publishing.get(name) !== abort) return;
		this.publishing.delete(name);
		this.release("landing", { name });
	}

	/** The owner paused the lane: its running `[check: …]` is killed (its result is not recorded). */
	abortChecks(name: string): void {
		for (const [abort, lane] of this.checkAborts) if (lane === name) abort.abort();
	}

	/** Waits for the check slot (one check run at a time across lanes); the returned function frees it. */
	async checkSlot(): Promise<() => void> {
		const previous = this.#checkSlotTail;
		const freed = Promise.withResolvers<void>();
		this.#checkSlotTail = previous.then(() => freed.promise);
		await previous;
		return freed.resolve;
	}

	/** Starts `work` at once without awaiting it; a throw is logged, never left unhandled. */
	spawn(lane: string, work: () => Promise<void>): void {
		const run: Promise<void> = work()
			.catch((error: unknown) => this.deps.log.error("lane_background_failed", { lane, ...errorFields(error) }))
			.finally(() => this.background.delete(run));
		this.background.add(run);
	}

	/** Whether two worktrees belong to the same repository. */
	readonly matcher: RepoMatcher = (path, repos) => (this.deps.repoMatches ?? repoMatchesCommonDir)(path, repos);

	requireLane(originKey: string): LaneRow {
		const lane = this.deps.store.getLaneByOrigin(originKey);
		if (!lane) throw new Error(`no work lane for origin ${originKey}`);
		return lane;
	}

	/** The claim `lane` was read with is no longer the lane's pending claim (the owner answered, or it claimed again). */
	claimSuperseded(lane: LaneRow): SettleOutcome | undefined {
		const current = this.deps.store.getLane(lane.name);
		if (current?.status === "done-claimed" && current.meta.claim?.claimedAt === lane.meta.claim?.claimedAt)
			return undefined;
		return { text: "claim superseded by the owner" };
	}

	/** `claimedAt` for a new or renewed claim of `lane`: now, but later than any claim the lane had (`lastClaimedAt`). */
	claimStamp(lane: LaneRow): number {
		const last = Math.max(lane.meta.lastClaimedAt ?? 0, lane.meta.claim?.claimedAt ?? 0);
		return Math.max(this.deps.clock.now(), last + 1);
	}

	/** Merges `patch` into the lane's `meta.land` (one history entry when given); the row as written. */
	patchLand(name: string, patch: Partial<LaneLand>, entry?: LedgerEntry): LaneRow {
		const { store } = this.deps;
		const current = store.getLane(name)?.meta.land ?? { state: "pending", attempts: 0 };
		return store.patchLane(name, entry, { land: { ...current, ...patch } });
	}

	/** Merges `patch` into the lane's `meta.pr` (the last PR's url and branch stay; `reason` only when given). */
	patchPr(name: string, patch: LanePr, entry?: LedgerEntry): LaneRow {
		const { store } = this.deps;
		return store.patchLane(name, entry, { pr: { ...store.getLane(name)?.meta.pr, reason: undefined, ...patch } });
	}

	/** Brings the root and status messages to what the registry says (`syncLane`). */
	sync(lane: LaneRow, reason: "transition" | "milestone" | "tick"): Promise<LaneRow> {
		return syncLane(this.deps, this.#unroutableWarned, lane, reason);
	}

	send(name: string, kind: string, text: string): Promise<boolean> {
		return sendToLane(this.deps, name, kind, text);
	}

	/** Redraws a closed lane's Outcome card, asking the owner, where it is (an external PR lane's follows `meta.pr`); `skipped`: why it is not merged unasked; `at`: the row its number is read from. None posted: nothing. */
	async redrawCard(lane: LaneRow, skipped?: string[], at = lane): Promise<void> {
		const cardTs = at.meta.land?.cardTs;
		if (cardTs !== undefined)
			await editCard(this.deps, lane, cardTs, { kind: "ask", ownerUserId: ownerOf(this.deps, lane), skipped });
	}

	/** The one way a lane's worktree goes: see `removeLaneWorktreeOf`. */
	removeWorktree(name: string, input: LaneRemoval): Promise<LaneRemoved> {
		return removeLaneWorktreeOf(this.deps, this.ops, name, input);
	}
}
