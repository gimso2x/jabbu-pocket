import { errorFields } from "../channel/text";
import { AGY_SESSION_LOST_EVENT } from "../omp/agy-switch";
import { alreadySent, interimOf, NO_ANSWER } from "../omp/answers";
import {
	OmpDriverError,
	type OmpEntry,
	type OmpEvent,
	type OmpExitInfo,
	type OmpFinal,
	type OmpSessionDriver,
	type OmpState,
} from "../omp/driver";
import { extractMessageChannels, guardRunawayAnswer, REPETITION_ABORT_PREFIX } from "../omp/repetition-guard";
import { TAIL_WAIT_END_EVENT, TAIL_WAIT_START_EVENT } from "../omp/rpc-driver";
import { byteLength, redact } from "../redact";
import { injectTargetBlocks } from "../safety/inject-target";
import { injectionWarning, scanForInjection } from "../safety/injection";
import { peerTouchedTurnNotice } from "../safety/prompt";
import type { InboundRow } from "../store/db-rows";
import { typicalTurnDuration } from "../store/turn-duration";
import { childRestartCause, type SpawnSnapshot, spawnSnapshot } from "../turn/cache-miss-cause";
import {
	CACHE_MISS_NOTIFY_MS,
	CACHE_MISS_NOTIFY_TOKENS,
	type CacheBaseline,
	type CacheCall,
	CacheMonitor,
	cacheCallOf,
	classifyCacheEconomics,
} from "../turn/cache-monitor";
import { COST_CAP_STOP_PREFIX, messageCost } from "../turn/turn-cap";
import { relayCostWarning } from "./cost-warning-relay";
import { classifyFailure, exitReason } from "./failure-kind";
import { type IdleKeepDeps, IdleKeeper, type IdleSweepContext } from "./idle-keep";
import { newActiveTurn, turnSettledInfo } from "./mailbox-active-turn";
import { collectTurnAnswer, toolcallLeakLogger } from "./mailbox-answer";
import { noticeColdResumeRotated, rotateOnColdResume, sessionBaseline, warnColdCache } from "./mailbox-cold-resume";
import {
	type CompactionBarrierArmResult,
	coalescePendingCompacts,
	createCompactionBarrierPersistence,
	PreCompactionBarrier,
} from "./mailbox-compaction-barrier";
import { ContextMemory, type LiveViewWithContext } from "./mailbox-context";
import { judgeTurnCost, liveTurnCost, recordDailyCost, refreshTurnFileCost } from "./mailbox-cost";
import { RefusalFallbackTracker } from "./mailbox-fallback";
import { resolveSessionContextBlock, spendTurnContextCursors } from "./mailbox-handoff";
import { toolActivityText } from "./mailbox-helpers";
import { headTailReason, queuedModelKey, resumePinKey, rotationCursorKey } from "./mailbox-log-text";
import {
	applyQueuedModel,
	healSessionFileFor,
	ModelHold,
	planTurnModelSync,
	readQueuedModel,
	syncOriginSettingsBeforeTurn,
} from "./mailbox-model-hold";
import {
	CUT_TURN_ENDED_TEXT,
	DIALOG_CANCELLED_LINE,
	failedNotice,
	NO_MODEL_NOTICE,
	NO_MODEL_SIGN,
	NOTHING_TO_STOP_TEXT,
	noticeWithProgress,
	OWNER_STOP_ERROR,
	OWNER_STOPPED_TEXT,
	STALE_STOP_TEXT,
	STEER_BEFORE_ANSWER_SEEN_NOTE,
	turnPeerOf,
} from "./mailbox-notices";
import { answerOwnerDialog } from "./mailbox-owner-dialog";
import { markOrPark, parkUncertain } from "./mailbox-park";
import { purposeMemo, setHome } from "./mailbox-purpose";
import {
	beginSend,
	discardRefusedBacklog,
	EntryCursorError,
	parkInterruptedSends,
	REFUSED_OP_PREFIX,
	readEntryCursor,
	settleFailedSend,
	settleTimedOutSend,
} from "./mailbox-sending";
import {
	clearSessionCreateBudget,
	dispatchFailureOutcome,
	openOriginWithBudget,
	persistFresh,
	releaseSessionCreateBudgetForRetry,
	SessionCreateHeldError,
} from "./mailbox-session-guard";
import { applyOriginSettings, healStaleSessionModel } from "./mailbox-settings";
import {
	classifyDriverEvent,
	firstEventStallMs,
	isFirstResponseEvent,
	isTurnWorkEvent,
	judgeStallTurn,
	START_LIFECYCLE_EVENTS,
	shouldResetStallOnRelease,
	stallPhaseOf,
} from "./mailbox-stall";
import {
	abortForStop,
	type CancelWatermark,
	exemptRetried,
	findPendingCancelFor,
	isCancelledByWatermark,
	isExemptFromCancelWatermark,
	isPendingCancelRow,
	lateNewScope,
	newEpochKeeping,
	readCancelWatermark,
	recordCancelWatermark,
	settleStaleNew,
	stopScopeOf,
	workLeftOf,
} from "./mailbox-stop";
import {
	OWN_ANSWER_LINE,
	ownerThreadRootBlock,
	peerThreadContextBlock,
	RECALL_CANDIDATE_LIMIT,
	THREAD_ANSWER_LINE,
	THREAD_CONTEXT_TIMEOUT_MS,
	type ThreadSource,
} from "./mailbox-thread-context";
import {
	type ActiveTurn,
	DEFAULT_ESCALATE_AFTER,
	failureSign,
	inDrainOrder,
	isAutoFollowupRow,
	isAutonomousRow,
	isModelFailureSign,
	isProviderLimit,
	MAX_STEERS,
	type MailboxDeps,
	type MailboxHost,
	type MailboxState,
	mayAnswerCard,
	type PauseCheck,
	RECENT_TOOLS,
	sessionToResume,
	todoProgress,
	todoProgressFromPhases,
} from "./mailbox-types";
import { parseFallbackSelector } from "./model-id";
import { parseThreadRef, TOP_LEVEL_TS } from "./normalize";
import { parseChatOrigin } from "./origin-key";
import { isLaneOrigin, isTaskOrigin, MONITOR_ORIGIN_PREFIX } from "./origin-prefixes";
import { type ExpectedOriginSettings, expectedOriginSettings } from "./presets";
import { buildRecallBlock, recallLogFields, SeenRecallBlocks } from "./recall";
import { isRecalledAutoReport } from "./recall-demote";
import { epochDirIsFresh } from "./sessions";
import { type StuckHit, stuckCancelReason, stuckSteerText } from "./stuck";
import { readLastAssistantEntry } from "./tool-free-recovery";
import { sweepUncertainRows } from "./tool-free-sweep";
import {
	composeTurnPrompt,
	EVENT_PERSIST_MS,
	IDLE_STOP_MS,
	type InboundRecord,
	isHomeCommand,
	MONITOR_IDLE_STOP_MS,
	type ParsedCommand,
	parseCommand,
	STALL_MS,
	STALL_RELEASE_MS,
	STATUS_SIDE_SUFFIX,
} from "./types";

/** Slash-command replies load on first use: a turn with no command (every ordinary message) never parses them. */
const commands = () => require("./mailbox-commands") as typeof import("./mailbox-commands");

export type {
	BoardNotice,
	CacheMissInfo,
	ColdCacheInfo,
	DriverFactory,
	MailboxDeps,
	PauseCheck,
	ProviderLimitInfo,
	RecentTool,
	SessionMismatchInfo,
	StallEscalation,
	TurnFailureEscalation,
	TurnProgress,
	TurnSettledInfo,
} from "./mailbox-types";
export { isAutonomousRow, isProviderLimit, openOriginSession, sessionToResume } from "./mailbox-types";

/** `cacheCallOf` for a session entry, or `undefined` when it carries no usable call. */
function seedCallOf(entry: OmpEntry | undefined): CacheCall | undefined {
	const stamp = entry?.timestamp;
	const at = typeof stamp === "string" ? Date.parse(stamp) : typeof stamp === "number" ? stamp : Number.NaN;
	return Number.isNaN(at) ? undefined : cacheCallOf(entry?.message, at);
}

/** Session heals one `!model` may need: the named model, then the usual candidates (`healSessionFileFor`). */
const MAX_COMMAND_HEALS = 3;

/**
 * What `#dispatch` did: `taken` (another writer's claim went through it first — nothing sent, go on), `sent`, or
 * `pending` (nothing was sent and the row still waits — a drain stops, so no later row is reordered ahead of it).
 */
type DispatchOutcome = "sent" | "pending" | "taken" | "refused";

/** Serial actor per origin: processes inbound messages, driver finals, and exits on one promise chain. */
export class OriginMailbox {
	readonly #deps: MailboxDeps & IdleKeepDeps;
	readonly #idle: IdleKeeper;
	readonly #host: MailboxHost;
	readonly #idleStopMs: number;
	#tail: Promise<unknown> = Promise.resolve();
	#driver: OmpSessionDriver | undefined;
	#sessionFile: string | undefined;
	#activeModel: string | undefined;
	#appliedModel: string | undefined; // the last `!model <x>` applied; consumed by `#modelChosen`
	readonly #refusalFallback = new RefusalFallbackTracker();
	readonly #modelHold: ModelHold;
	readonly #compaction: PreCompactionBarrier;
	#autoCompacting = false;
	readonly #context = new ContextMemory();
	#unsubscribe: Array<() => void> = [];
	#turn: ActiveTurn | undefined;
	/** `#startTurn` calls in flight: the child spawn and ready wait come before `#turn` is set. */
	#starting = 0;
	#lastActivityAt: number;
	#lastEventAt = 0;
	/** When the running turn's last event was written to the ledger (throttled by EVENT_PERSIST_MS). */
	#eventPersistedAt = 0;
	#stalled = false;
	/** True until the first prompt of a freshly created session (`openSession` resumed=false): the one turn that may carry injected thread context. */
	#freshSession = false;
	/** The epoch of a fresh session that has not been sent a prompt yet: it stays fresh when its child is replaced. */
	#unpromptedEpoch: number | undefined;
	/** The driver dropped a full conversation after the last turn (agy rotation): the next prompt re-feeds the thread. */
	#rotatedSession = false;
	/** The child was taken over ready (`standbyOmp`) and has not run a turn yet. */
	#adoptedUnused = false;
	/** Whether the live child already knows about peer taint or has no host tools. */
	#skipPeerNotice = false;
	/** Host tool calls (approval wait, upload, dispatch) running for this origin's child; no omp events come meanwhile. */
	#hostToolsRunning = 0;
	#stopAfterTurn = false; // set by `stopWhenIdle()` while a turn runs: the child is stopped once that turn has settled
	#redrain = false; // set by `/queue retry`: the command's end runs a drain so the row it made pending goes out
	readonly #turnEndWaiters: Array<() => void> = []; // `whenTurnEnds` callers, woken where the turn is dropped (final, exit, `/new`)
	#acceptingDispatch = true; // cleared at shutdown (`stopDispatching`): pending rows stay pending, the drain awaits running turns only
	#consecFailures = 0; // failed turns in a row; a completed turn resets it
	#lastMismatchEpoch: number | undefined;
	#cache = new CacheMonitor();
	/** The baseline a compaction outdated: the context it measured is gone. A new call replaces the baseline object. */
	#compactedBaseline: CacheBaseline | undefined;
	/** Recall blocks already sent in this session; cleared with the cache (reset, compaction). */
	#seenRecallBlocks = new SeenRecallBlocks();
	#cacheNoticedAt: number | undefined;
	#coldWarned: CacheBaseline | undefined;
	#purpose = purposeMemo();
	/** Set by a cold-resume rotation: the turn's first prompt re-feeds the previous epoch (`coldResumeContextBlock`). */
	#coldResume: { previousEpoch: number; previousFile: string | undefined } | undefined;
	/** One-shot context a verbatim `/…` turn could not carry, for the next turn of the same epoch. */
	#held: { epoch: number; fresh: boolean; thread: string | null } | undefined;
	/** The session file's digests when the live child was spawned: `child_restart` misses name their cause from it. */
	#spawn: SpawnSnapshot | undefined;
	/** A child whose `stop()` threw: detached, but it may still run, so a repeated `!stop` or pause tries it again. */
	#unstopped: OmpSessionDriver | undefined;
	/** The message that started the latest turn: a `!stop` sent before it does not end what that turn left running. */
	#lastRootId: string | undefined;
	/** Cached pre-admission cancel watermark (`undefined` = not loaded yet, `null` = none stored). */
	#cancelWatermark: CancelWatermark | null | undefined = undefined;

	constructor(deps: MailboxDeps & IdleKeepDeps) {
		this.#deps = deps;
		const work = isLaneOrigin(deps.originKey) || isTaskOrigin(deps.originKey);
		const kind = deps.originKey.startsWith(MONITOR_ORIGIN_PREFIX) ? "monitor" : work ? "work" : "conversation";
		this.#modelHold = new ModelHold(deps, kind);
		this.#compaction = new PreCompactionBarrier(createCompactionBarrierPersistence(deps.store, deps.originKey));
		this.#host = {
			deps,
			turn: () => this.#turn,
			driver: () => this.#driver,
			background: (event, task) => this.#background(event, task),
			onFinal: (driver, final, stopFirst, wedged) => this.#onFinal(driver, final, stopFirst, wedged),
			ensureDriver: (threadRef, picked) => this.#ensureDriver(threadRef, picked),
			stopDriver: () => this.#stopDriver(),
			resetCache: () => {
				this.#cache = new CacheMonitor();
				this.#seenRecallBlocks.clear();
				this.#compaction.reset();
			},
			markCompacted: () => {
				this.#markCompacted();
				this.#compaction.markManualCompacted();
			},
			frozenHold: (row) => this.#frozenHold(row),
			requestRedrain: () => {
				this.#redrain = true;
			},
			exemptFromCancel: (id, retryId) => {
				this.#cancelWatermark = exemptRetried(deps, id, retryId, this.#getCancelWatermark());
			},
			noteModelApplied: (model) => (this.#appliedModel = model),
			quotaHoldReason: () => this.#holdReason(),
		};
		const idleStopMs = deps.idleStopMs ?? IDLE_STOP_MS;
		// A monitor child is released after MONITOR_IDLE_STOP_MS (or the shorter configured value); 0 still disables.
		this.#idleStopMs =
			deps.originKey.startsWith(MONITOR_ORIGIN_PREFIX) && idleStopMs > 0
				? Math.min(idleStopMs, MONITOR_IDLE_STOP_MS)
				: idleStopMs;
		this.#lastActivityAt = deps.clock.now();
		this.#idle = new IdleKeeper(deps, {
			due: () =>
				!!this.#driver &&
				!this.#turn &&
				this.#idleStopMs > 0 &&
				deps.clock.now() - this.#lastActivityAt >= this.#idleStopMs &&
				// omp can run without a turn of ours (a sub-agent's result woke it): what it waits on is work, not rest.
				this.#hostToolsRunning === 0 &&
				(deps.dialogs?.open(deps.originKey) ?? 0) === 0,
			since: () => this.#lastActivityAt,
			state: () => this.#driver?.state(),
			stop: () => this.#stopDriver(),
		});
	}

	/** A turn runs, or its child is still being opened and prompted (a restart drain waits for both). */
	get turnPending(): boolean {
		return this.#turn !== undefined || this.#starting > 0;
	}

	get state(): MailboxState {
		return {
			originKey: this.#deps.originKey,
			driverRunning: this.#driver !== undefined,
			busy: this.#turn !== undefined,
			...(this.#driver?.pid === undefined ? {} : { ompPid: this.#driver.pid }),
			...(this.#turn === undefined ? {} : { threadRef: this.#turn.threadRef }),
			...(this.#turn === undefined ? {} : { liveCostUsd: liveTurnCost(this.#turn) }),
		};
	}

	/** Record the message (idempotent on platformMessageId) and dispatch it. Resolves when it has been handled. */
	enqueue(record: InboundRecord): Promise<void> {
		return this.#serial(() => this.#handle(record));
	}

	/**
	 * Stops the work of an owner hold (a paused lane): a running turn is aborted and settles with `lane_paused` (no
	 * notice, no failure count), and the child is stopped with or without a turn, since an abort leaves its sub-agents
	 * and shell jobs running. Safe to call again: a child that did not stop is tried again. Resolves with what is left.
	 */
	pauseTurn(): Promise<PauseCheck> {
		return this.#serial(async () => {
			const { originKey, log } = this.#deps;
			const driver = this.#driver;
			const turn = this.#turn;
			let wedged = false;
			if (driver !== undefined) {
				if (turn !== undefined) this.#deps.dialogs?.withdraw?.(originKey, turn.opRef, "lane_paused");
				try {
					await driver.abort();
				} catch (error) {
					wedged = true;
					log.warn("pause_abort_failed", { origin: originKey, opRef: turn?.opRef, error: String(error) });
				}
			}
			try {
				if (driver !== undefined && turn !== undefined) {
					const final: OmpFinal = { opRef: turn.opRef, status: "aborted", text: "", error: "lane_paused" };
					await this.#onFinal(driver, final, true, wedged);
				} else await this.#stopIdleDriver(driver ?? this.#unstopped);
			} catch (error) {
				if (this.#unstopped === undefined) throw error;
				log.warn("pause_stop_failed", { origin: originKey, opRef: turn?.opRef, error: String(error) });
			}
			return { busy: this.#turn !== undefined, settled: this.#unstopped === undefined };
		});
	}

	/**
	 * Startup recovery: dispatch rows already in the ledger as `pending` (their thread comes from the row); a `sending`
	 * row (a send cut before its outcome was recorded) is parked as `uncertain`, never sent again. Resolves when drained.
	 */
	resumePending(): Promise<void> {
		return this.#serial(() => {
			this.#deps.store.ensureOrigin(this.#deps.originKey, this.#deps.sessionDirFor(this.#deps.originKey, 1));
			parkInterruptedSends(this.#deps.store, this.#deps.log, this.#deps.originKey);
			this.#lastActivityAt = this.#deps.clock.now();
			this.#stopAfterTurn = false;
			return this.#drain();
		});
	}

	/** Stop the omp child when it has rested for `idleStopMs` and `IdleKeeper` finds a reason to (`idle-keep.ts`). */
	sweepIdle(ctx: IdleSweepContext = {}): Promise<boolean> {
		return this.#serial(() => this.#idle.sweep(ctx));
	}

	/** `since` of a due conversation child the router may release under host pressure; `undefined` otherwise (a read). */
	idleCandidate(): number | undefined {
		return this.#idle.candidate();
	}

	/** Stops a child that is still a pressure candidate. Returns whether it stopped. */
	stopForPressure(): Promise<boolean> {
		return this.#serial(() => this.#idle.pressureStop());
	}

	/**
	 * Reports a running turn that has emitted no omp event for `STALL_MS`, and re-reads its cost files (sub-agent
	 * transcripts, own `model_usage`) so a quiet turn is still judged against the turn cap. Synchronous and
	 * clock-driven (daemon sweep and fake-clock tests); returns whether a new stall just began. Never while a host tool
	 * runs or during a `tailWaiting` wait (the cost re-read still runs there). Stalls of one turn merge: the first logs
	 * `stall_alert`, later ones `stall_repeat` until `STALL_RELEASE_MS` of calm. Every call also judges the accumulated
	 * silence: a conversation turn past the threshold asks the owner once, a monitor turn past its threshold is aborted.
	 */
	checkStall(): boolean {
		const turn = this.#turn;
		if (!turn || this.#hostToolsRunning > 0) return false;
		refreshTurnFileCost(this.#host, turn);
		if (turn.tailWaiting) return false;
		const { originKey, log, onStall, clock } = this.#deps;
		const now = clock.now();
		// Stall silence is monotonic when the clock provides one: a wall step must neither abort a healthy turn nor
		// hide a real stall (r50 F1). The release branch stays wall: `stallClearedAt`/`lastWorkAt` are wall stamps.
		const mono = clock.monoNow?.() ?? now;
		// A-1: first_event measures silence from the turn's start (no output has refreshed a clock) and turns the first stall on at its own threshold; after the first response the stream clock applies.
		const firstEvent = turn.firstResponseAt === undefined;
		const silentMs = mono - (firstEvent ? turn.startedMono : this.#lastEventAt);
		const began =
			!this.#stalled && silentMs >= (firstEvent ? firstEventStallMs(this.#deps.turnTimeouts?.()) : STALL_MS);
		if (began) {
			this.#stalled = true;
			turn.stallCount += 1;
			const stallFields = { origin: originKey, silentMs, opRef: turn.opRef, phase: stallPhaseOf(turn) };
			const totalSilentMs = turn.stallSilentMs + silentMs;
			if (turn.stallCount === 1) log.info("stall_alert", stallFields);
			else log.info("stall_repeat", { ...stallFields, count: turn.stallCount, totalSilentMs });
			if (!turn.stallShown) {
				turn.stallShown = true;
				onStall?.({ originKey, threadRef: turn.threadRef, stalled: true, silentMs });
			}
		} else if (!this.#stalled && turn.stallShown && now - turn.stallClearedAt >= STALL_RELEASE_MS) {
			turn.stallShown = false;
			log.info("stall_released", { origin: originKey, opRef: turn.opRef, count: turn.stallCount });
			if (shouldResetStallOnRelease(originKey, turn)) turn.stallCount = turn.stallSilentMs = 0;
			// The turn works again: the stall incident `notifyStall` opened for it is closed, so a later stall re-alerts.
			this.#deps.store.resolveAlertIncidents(`stall:${turn.opRef}`);
			onStall?.({ originKey, threadRef: turn.threadRef, stalled: false, silentMs });
		}
		void judgeStallTurn({
			host: this.#host,
			turn,
			stalled: this.#stalled,
			lastEventAt: this.#lastEventAt,
			sessionFile: this.#sessionFile,
			now: mono,
			abortWith: (t, e, s, w) => this.#abortTurnWith(t, e, s, w),
		}).catch((error: unknown) => {
			log.warn("stall_escalate_failed", { origin: originKey, opRef: turn.opRef, error: String(error) });
			turn.stallEscalated = false;
		});
		return began;
	}

	/**
	 * Aborts the turn's child and settles the turn as failed with `error` through the normal failure path
	 * (`recordTurnFailure` → monitor event failed with retry/backoff); a final that settled the turn first wins, this
	 * then does nothing. `stopFirst` stops the child before the drain; an abort that failed may leave it running, so
	 * that also stops it, before an answer could arrive after the failure notice. `warnEvent` names a refused abort.
	 */
	async #abortTurnWith(turn: ActiveTurn, error: string, stopFirst: boolean, warnEvent: string): Promise<void> {
		const driver = this.#driver;
		if (!driver || this.#turn !== turn) return;
		this.#deps.dialogs?.withdraw?.(this.#deps.originKey, turn.opRef, error);
		let abortFailed = false;
		try {
			await driver.abort();
		} catch (abortError) {
			abortFailed = true;
			this.#deps.log.warn(warnEvent, { origin: this.#deps.originKey, opRef: turn.opRef, error: String(abortError) });
		}
		if (this.#turn !== turn || this.#driver !== driver || turn.completedFinalArrived) return;
		await this.#onFinal(driver, { opRef: turn.opRef, status: "aborted", text: "", error }, stopFirst || abortFailed);
	}

	/**
	 * Turn caught in a tool repeat loop: abort the child and settle the turn as failed (`stuck-loop: ...`). The child is
	 * kept — not wedged, its session holds the conversation — unless the abort itself failed: then it is stopped
	 * before the drain.
	 */
	async #abortStuck(turn: ActiveTurn, { toolName, count, steeredCount }: StuckHit): Promise<void> {
		if (!this.#driver || this.#turn !== turn || turn.finalArrived) return;
		const { originKey, log } = this.#deps;
		const fields = { origin: originKey, opRef: turn.opRef, tool: toolName, count };
		log.warn("stuck_loop_cancel", steeredCount === undefined ? fields : { ...fields, steeredCount });
		await this.#abortTurnWith(turn, stuckCancelReason(toolName, count, steeredCount), false, "stuck_abort_failed");
	}

	/**
	 * Adds one assistant call's price to the running turn, judges it, and re-reads the turn's cost files off the
	 * actor's chain (a sub-agent may be spending while this session is quiet); the judgement repeats after that read.
	 */
	#accrueTurnCost(turn: ActiveTurn, message: unknown): void {
		turn.costUsd += messageCost(message);
		judgeTurnCost(this.#host, turn);
		refreshTurnFileCost(this.#host, turn);
	}

	/** Feeds a tool event to the turn's loop detector (only `tool_execution_end` carries the result). */
	#observeTool(turn: ActiveTurn, event: OmpEvent): void {
		const { originKey, log } = this.#deps;
		let hit: ReturnType<typeof turn.stuck.observe>;
		try {
			hit = turn.stuck.observe(event);
		} catch (error) {
			// A detector that cannot read an event must not turn a healthy turn into a protocol failure.
			log.warn("stuck_observe_failed", { origin: originKey, opRef: turn.opRef, error: String(error) });
			return;
		}
		if (hit === null) return;
		if (hit.action === "cancel") {
			this.#background("stuck_abort_settle_failed", () => this.#abortStuck(turn, hit));
			return;
		}
		log.info("stuck_loop_steer", { origin: originKey, opRef: turn.opRef, tool: hit.toolName, count: hit.count });
		this.#background("stuck_steer_failed", async () => {
			// Real omp starts a run when steered while idle: only a turn still running may be steered (a final may be queued).
			if (this.#turn !== turn || !this.#driver || turn.finalArrived) return;
			await this.#driver.steer(stuckSteerText(hit.toolName, hit.count, hit));
		});
	}

	/** Checks accumulated `text`, `thinking`, and consecutive `toolCall` streams for runaway loops and aborts. */
	#observeRepetition(turn: ActiveTurn, event: OmpEvent): void {
		if (turn.repetitionAborting) return;
		const { text, thinking } = extractMessageChannels(event.message);
		const channel = turn.repetitionText?.observe(text)
			? ("text" as const)
			: turn.repetitionThinking?.observe(thinking)
				? ("thinking" as const)
				: undefined;
		if (channel !== undefined) {
			const chars = channel === "text" ? text.length : thinking.length;
			turn.repetitionAborting = true;
			this.#deps.log.warn("repetition_loop_abort", {
				origin: this.#deps.originKey,
				opRef: turn.opRef,
				channel,
				chars,
			});
			this.#background("repetition_abort_failed", () =>
				this.#abortTurnWith(
					turn,
					`${REPETITION_ABORT_PREFIX} ${channel} (${chars} chars)`,
					false,
					"repetition_abort_failed",
				),
			);
			return;
		}
		const toolHit = turn.repetitionToolCalls?.observe(event.message, event.assistantMessageEvent);
		if (toolHit === undefined) return;
		turn.repetitionAborting = true;
		this.#deps.log.warn("repetition_loop_abort", {
			origin: this.#deps.originKey,
			opRef: turn.opRef,
			channel: "toolCall",
			tool: toolHit.toolName,
			count: toolHit.count,
		});
		this.#background("repetition_abort_failed", () =>
			this.#abortTurnWith(
				turn,
				`${REPETITION_ABORT_PREFIX} toolCall (${toolHit.toolName} x${toolHit.count})`,
				false,
				"repetition_abort_failed",
			),
		);
	}

	/** Host tool calls of this origin's child running now. */
	get hostToolsRunning(): number {
		return this.#hostToolsRunning;
	}

	/** Runs one host tool call of this origin's child: stall detection rests meanwhile; its end counts as turn activity. */
	async trackHostTool<T>(run: () => Promise<T>): Promise<T> {
		this.#hostToolsRunning += 1;
		try {
			const result = await run();
			if (this.#turn && !this.#turn.finalArrived) this.#turn.lastWorkAt = this.#deps.clock.now();
			return result;
		} finally {
			this.#hostToolsRunning -= 1;
			const mono = this.#deps.clock.monoNow?.() ?? this.#deps.clock.now();
			// A host tool wait is jabbu's own rest, not the child's silence: both stall clocks restart from the return (A-1: the first-event clock is `startedMono` until the first output).
			const turn = this.#turn;
			if (turn !== undefined && turn.firstResponseAt === undefined) turn.startedMono = mono;
			this.#lastEventAt = mono;
		}
	}

	/**
	 * omp's retry/fallback session events. They return before the stall clock is touched: a retry loop that never
	 * produces output must still count as silence (2026-11-02: six hours of retries hid behind a refreshed clock).
	 */
	#onRetryEvent(event: OmpEvent): boolean {
		const { log, originKey } = this.#deps;
		this.#modelHold.observeFallback(event);
		if (this.#refusalFallback.observe(event, this.#deps)) return true;
		let errorMessage: unknown;
		let maxAttempts = 0;
		if (event.type === "auto_retry_start") {
			errorMessage = event.errorMessage;
			maxAttempts = typeof event.maxAttempts === "number" ? event.maxAttempts : 0;
			const retrying = this.#turn;
			if (retrying && typeof event.attempt === "number" && event.attempt > retrying.progress.retries) {
				retrying.progress.retries = event.attempt;
				this.#reportProgress(retrying);
			}
		} else if (event.type === "auto_retry_end") {
			errorMessage = event.success === false ? event.finalError : undefined;
		} else return false;
		const turn = this.#turn;
		if (typeof errorMessage !== "string" || !isProviderLimit(errorMessage) || !turn || turn.providerLimitSeen)
			return true;
		turn.providerLimitSeen = true;
		const attempt = typeof event.attempt === "number" ? event.attempt : 0;
		log.warn("provider_limit_hit", { origin: originKey, attempt, error: headTailReason(redact(errorMessage)) });
		this.#deps.onProviderLimit?.({ originKey, threadRef: turn.threadRef, attempt, maxAttempts, errorMessage });
		return true;
	}

	/** The running turn's opRef; undefined between turns. */
	get turnOpRef(): string | undefined {
		return this.#turn?.opRef;
	}

	/** Latest completed tool/model/host-tool timestamp of the running turn; undefined until work finishes. */
	get lastTurnWorkAt(): number | undefined {
		return this.#turn?.lastWorkAt;
	}

	/** Queues at most one pre-compaction barrier before the next turn; duplicate requests coalesce cleanly. */
	requestPreCompaction(reason: string, instructions?: string): CompactionBarrierArmResult {
		return this.#compaction.armWithLog(reason, this.#deps, instructions);
	}

	/** What the running turn is writing now (dashboard `live` op); null without a turn or with nothing in flight. */
	liveView(): LiveViewWithContext | null {
		return this.#context.attach(this.#turn?.live.view() ?? null);
	}

	/**
	 * The session file the running child reports as open (`jabbu-pocket lanes watch`); undefined without a child or when it
	 * reports none. Only reads `state()`: never queued behind the running turn, never starts a child.
	 */
	async openSessionFile(): Promise<string | undefined> {
		const driver = this.#driver;
		return driver === undefined ? undefined : (await driver.state()).sessionFile;
	}

	/**
	 * The live child's state for `!status` (context use); undefined without a child. Off the serial chain like
	 * `openSessionFile`: `!status` asks from inside it, and `get_state` changes nothing while a turn runs.
	 */
	driverState(): Promise<OmpState | undefined> {
		return this.#driver?.state() ?? Promise.resolve(undefined);
	}

	#onDriverEvent(event: OmpEvent): void {
		const turn = this.#turn;
		const correlation = classifyDriverEvent(event, turn);
		if (correlation === "foreign") return;
		relayCostWarning(this.#deps, event, turn);
		turn?.live.feed(event);
		// A child that settled after its turn ended (a detached job): nothing it left can act now — settle and wake.
		if (turn === undefined && event.type === "session_settled") this.#wakeAfterSettle();
		if (turn === undefined && isTurnWorkEvent(event)) this.#lastActivityAt = this.#deps.clock.now();
		if (this.#onRetryEvent(event)) return;
		const waiting = event.type === TAIL_WAIT_START_EVENT;
		if (turn !== undefined && (waiting || event.type === TAIL_WAIT_END_EVENT)) {
			turn.tailWaiting = waiting;
			// A nudge after the wait must not count the silence from before it.
			if (!waiting) turn.stallClearedAt = this.#deps.clock.now();
		}
		const compacting = this.#compaction.observeEvent(event, () => this.#markCompacted(), this.#deps.clock.now());
		if (compacting !== undefined) this.#autoCompacting = compacting;
		if (event.type === "message_end") this.#observeCache(event.message);
		if (event.type === "message_end" && turn) this.#accrueTurnCost(turn, event.message);
		if (turn && (event.type === "message_end" || event.type === "auto_retry_start")) {
			turn.repetitionText?.reset();
			turn.repetitionThinking?.reset();
			turn.repetitionToolCalls?.reset();
		}
		if (turn && event.type === "message_update") this.#observeRepetition(turn, event);
		// A `task` result is where sub-agent spend lands: re-read before the turn goes on, so the cap sees it.
		if (event.type === "tool_execution_end" && event.toolName === "task" && turn) refreshTurnFileCost(this.#host, turn);
		if (turn && (event.type === "tool_execution_start" || event.type === "tool_execution_end"))
			this.#observeTool(turn, event);
		if (turn && !turn.repetitionAborting) this.#sendInterimOf(turn, event);
		if (event.type === "tool_execution_start") {
			const tool = typeof event.toolName === "string" ? event.toolName : undefined;
			this.#deps.log.info("tool_start", { origin: this.#deps.originKey, tool });
			// Held (a paused lane) and no turn of ours: a queued message omp started on its own — work while paused.
			if (tool !== undefined && turn === undefined && this.#deps.isHeld?.()) {
				this.#deps.onHeldWork?.({ originKey: this.#deps.originKey });
				return;
			}
			if (tool !== undefined && turn) {
				turn.progress.tools += 1;
				turn.progress.recentTools = [
					...turn.progress.recentTools,
					{
						text: toolActivityText(tool, event.args, event.intent),
						...(typeof event.toolCallId === "string" ? { callId: event.toolCallId } : {}),
						state: "running" as const,
						startedAt: this.#deps.clock.now(),
					},
				].slice(-RECENT_TOOLS);
				this.#reportProgress(turn);
			}
		}
		if (event.type === "tool_execution_end" && typeof event.toolCallId === "string" && turn) {
			const entry = turn.progress.recentTools.find((tool) => tool.callId === event.toolCallId);
			if (entry !== undefined) {
				entry.state = event.isError === true ? "error" : "ok";
				entry.endedAt = this.#deps.clock.now();
				this.#reportProgress(turn);
			}
		}
		if (event.type === "tool_execution_end" && event.toolName === "todo" && event.isError !== true && turn) {
			const todo = todoProgress(event.result);
			if (todo !== undefined) {
				turn.progress.todo = todo;
				this.#reportProgress(turn);
			}
		}
		if (event.type === "todo_updated" && turn) {
			const todo = todoProgressFromPhases(event.phases);
			if (todo !== undefined) {
				if (todo.total === 0) delete turn.progress.todo;
				else turn.progress.todo = todo;
				this.#reportProgress(turn);
			}
		}
		if (correlation !== "activity" || !turn) return;
		const now = this.#deps.clock.now();
		if (isTurnWorkEvent(event)) turn.lastWorkAt = now;
		const mono = this.#deps.clock.monoNow?.() ?? now;
		// A-1: before the first model/tool output, start frames (agent_start/turn_start/message_start, agy's steered followup included) are not progress and must not refresh the silence clock; the first response event marks `firstResponseAt` and switches to the stream phase below.
		if (turn.firstResponseAt === undefined) {
			if (START_LIFECYCLE_EVENTS.has(event.type)) return;
			if (isFirstResponseEvent(event)) turn.firstResponseAt = mono;
		}
		const silentMs = mono - this.#lastEventAt;
		this.#lastEventAt = mono;
		if (now - this.#eventPersistedAt >= EVENT_PERSIST_MS) {
			this.#eventPersistedAt = now;
			this.#deps.store.touchDispatched(this.#deps.originKey, turn.opRef);
		}
		if (!this.#stalled) return;
		this.#stalled = false;
		turn.stallSilentMs += silentMs;
		turn.stallClearedAt = now;
		this.#deps.log.info("stall_cleared", {
			origin: this.#deps.originKey,
			silentMs,
			opRef: turn.opRef,
			count: turn.stallCount,
		});
	}

	/** The session was compacted: earlier recall blocks may be shown again and the last call's size says nothing now. */
	#markCompacted(): void {
		this.#cache.markCompacted();
		this.#compactedBaseline = this.#cache.baseline;
		this.#seenRecallBlocks.clear();
	}

	/**
	 * Classifies one assistant call's prompt cache use. Every miss is logged; a large restart-caused or unexplained miss
	 * of a conversation turn is told to the owner once per origin per `CACHE_MISS_NOTIFY_MS`.
	 */
	#observeCache(message: unknown): void {
		const { originKey, log, clock } = this.#deps;
		const call = cacheCallOf(message, clock.now());
		if (call === undefined) return;
		// Usage proves the model ran in the session picked with `!resume`; a sent prompt alone (an omp `/command`) does not.
		const pin = resumePinKey(originKey);
		if (this.#deps.store.getCursor(pin) !== undefined) this.#deps.store.deleteCursor(pin);
		const prevBaseline = this.#cache.baseline;
		const miss = this.#cache.observe(call);
		const econ = classifyCacheEconomics(prevBaseline, call, { missReason: miss?.reason });
		if (econ !== undefined) {
			log.info("cache_economics_alert", {
				origin: originKey,
				kind: econ.kind,
				cacheWrite: econ.cacheWrite,
				cacheRead: econ.cacheRead,
				costCacheWrite: econ.costCacheWrite,
				hitRate: Number(econ.hitRate.toFixed(3)),
				model: call.model,
			});
		}
		if (miss === undefined) return;
		// A compacted prefix makes earlier recall blocks stale: they may be shown again.
		if (miss.reason === "compaction") this.#seenRecallBlocks.clear();
		log.info("cache_miss", {
			origin: originKey,
			reason: miss.reason,
			missed: miss.missedTokens,
			cacheWrite: miss.cacheWrite,
			costCacheWrite: miss.costCacheWrite,
			gapSec: Math.round(miss.gapMs / 1000),
			model: call.model,
			...(miss.reason === "child_restart" && this.#spawn !== undefined ? childRestartCause(this.#spawn) : {}),
		});
		const turn = this.#turn;
		if (
			turn === undefined ||
			originKey.startsWith(MONITOR_ORIGIN_PREFIX) ||
			(miss.reason !== "child_restart" && miss.reason !== "unexplained") ||
			(miss.reason === "unexplained" && miss.cacheWrite === 0) ||
			miss.missedTokens < CACHE_MISS_NOTIFY_TOKENS ||
			(this.#cacheNoticedAt !== undefined && call.at - this.#cacheNoticedAt < CACHE_MISS_NOTIFY_MS)
		) {
			return;
		}
		this.#cacheNoticedAt = call.at;
		this.#deps.onCacheMiss?.({ ...miss, originKey, threadRef: turn.threadRef, model: call.model });
	}

	/** Seeds an empty cache baseline from the session's last assistant entry (a new mailbox after a daemon restart). */
	async #seedCache(driver: OmpSessionDriver, sessionFile?: string): Promise<void> {
		if (this.#cache.baseline !== undefined) return;
		try {
			// The session file's tail holds the same last assistant entry the full history would give, without the transfer.
			const tail = sessionFile === undefined ? undefined : readLastAssistantEntry(sessionFile);
			const entries = tail === undefined ? (await driver.entriesSince()).entries : [];
			const index = entries.findLastIndex((entry) => entry.message?.role === "assistant");
			const call = seedCallOf(tail ?? entries[index]);
			if (call === undefined) return;
			this.#cache.seed(call);
			// The call still names a miss's cause, but its size is no reason to rotate or warn once compacted.
			const compacted =
				tail !== undefined && sessionFile !== undefined
					? sessionBaseline(sessionFile) === undefined
					: entries.slice(index + 1).some((entry) => entry.type === "compaction");
			if (compacted) this.#compactedBaseline = this.#cache.baseline;
		} catch (error) {
			this.#deps.log.warn("cache_seed_failed", { origin: this.#deps.originKey, error: String(error) });
		}
	}

	/**
	 * Interim delivery of a running conversation turn (never a monitor's: its answer is machine-read at the turn end).
	 * A `wait`/`ask` note goes out at `message_end`; a stop-ended answer waits for proof the turn goes on (`message_start`,
	 * `message_end`, `tool_execution_start`, `tail_wait_start`, or a tailed `agent_end` with `awaitingAsyncWork: true`) so
	 * the last answer goes out at the turn end under the turn's op ref.
	 */
	#sendInterimOf(turn: ActiveTurn, event: OmpEvent): void {
		if (this.#deps.originKey.startsWith(MONITOR_ORIGIN_PREFIX) || isTaskOrigin(this.#deps.originKey)) return;
		const awaitingMore = turn.tailWaiting && event.type === "agent_end" && event.awaitingAsyncWork === true;
		const flushes = ["message_start", "message_end", "tool_execution_start", TAIL_WAIT_START_EVENT];
		if (!awaitingMore && !flushes.includes(event.type)) return;
		const pending = turn.pendingAnswer;
		turn.pendingAnswer = undefined;
		if (pending !== undefined && this.#recordInterim(turn, pending))
			turn.lastInterimDeliveredAt = this.#deps.clock.now();
		if (event.type !== "message_end") return;
		const interim = interimOf(event.message, toolcallLeakLogger(this.#deps, turn));
		if (interim?.kind === "answer") turn.pendingAnswer = interim.text;
		else if (interim?.kind === "waitNote") this.#recordInterim(turn, interim.text);
	}

	/** One interim delivery, unless the turn already sent this text (nearly); true when a delivery row was recorded. */
	#recordInterim(turn: ActiveTurn, text: string): boolean {
		const { store, originKey, log } = this.#deps;
		if (alreadySent(text, turn.interim)) return false;
		const index = turn.interim.length;
		try {
			store.recordInterim({ originKey, opRef: turn.opRef, threadRef: turn.threadRef, index, body: text });
		} catch (error) {
			// The text is still part of the turn-end answer, which leaves out only what was recorded here.
			log.warn("interim_record_failed", { origin: originKey, opRef: turn.opRef, index, error: String(error) });
			return false;
		}
		turn.interim.push(text);
		log.info("interim_recorded", { origin: originKey, opRef: turn.opRef, index, chars: text.length });
		return true;
	}

	#reportProgress(turn: ActiveTurn): void {
		const { progress } = turn;
		this.#deps.onProgress?.({
			originKey: this.#deps.originKey,
			threadRef: turn.threadRef,
			progress: {
				...progress,
				recentTools: progress.recentTools.map((tool) => ({ ...tool })),
				...(progress.todo ? { todo: { ...progress.todo } } : {}),
			},
		});
	}

	/** Daemon shutdown: stop the child without aborting the turn. */
	close(): Promise<void> {
		return this.#serial(() => {
			return this.#stopDriver();
		});
	}

	/**
	 * Shutdown drain mode: no pending row is dispatched anymore. Without it, a turn settling during the drain would
	 * fire the trailing `#drain` into a fresh turn that the imminent child stop kills mid-flight — that row would
	 * come back as `interrupted_by_restart` (an owner resend at the whole session's cost) instead of the clean
	 * rule-(1) re-dispatch a pending row gets on the next boot. Already-running turns keep running and are awaited.
	 */
	stopDispatching(): void {
		this.#acceptingDispatch = false;
	}

	/**
	 * Stops the child without cutting a running turn short (a closed lane's last turn still reports back). A message
	 * that arrives before the child stopped keeps it alive.
	 */
	stopWhenIdle(): Promise<void> {
		return this.#serial(async () => {
			if (this.#turn) this.#stopAfterTurn = true;
			else await this.#stopDriver();
		});
	}

	#serial<T>(task: () => Promise<T>): Promise<T> {
		const run = this.#tail.then(task);
		this.#tail = run.catch(() => undefined);
		return run;
	}

	#wakeTurnEndWaiters(): void {
		if (this.#turn === undefined) for (const wake of this.#turnEndWaiters.splice(0)) wake();
	}

	/** Resolves once no turn runs; holds nothing back: the caller holds the origin first (`jabbu-pocket lanes attach --wait`). */
	whenTurnEnds(): Promise<void> {
		if (this.#turn === undefined) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#turnEndWaiters.push(resolve);
		return promise;
	}

	/** Events from the driver have nobody to reject to: errors are logged, never dropped silently. */
	#background(event: string, task: () => Promise<void>): void {
		this.#serial(task).catch((error: unknown) => {
			this.#deps.log.error(event, { origin: this.#deps.originKey, ...errorFields(error) });
		});
	}

	/**
	 * Whether `row` became the answer of an open question card during a restart drain. A plain owner
	 * message that did not is marked in `capDeferred`: it was not written for a card that opens later.
	 */
	async #answersCardWhileDraining(row: InboundRow): Promise<boolean> {
		if (!mayAnswerCard(this.#deps.originKey, row)) return false;
		if (isHomeCommand(row.textRef) || parseCommand(row.textRef) !== undefined) return false;
		if (this.#discardIfPreAdmissionCancelled(row)) return false;
		if (await answerOwnerDialog(this.#host, row)) return true;
		this.#turn?.capDeferred.add(row.platformMessageId);
		return false;
	}

	async #handle(record: InboundRecord): Promise<void> {
		const { store, originKey, log } = this.#deps;
		store.ensureOrigin(originKey, this.#deps.sessionDirFor(originKey, 1));
		this.#lastActivityAt = this.#deps.clock.now();
		this.#stopAfterTurn = false;
		const { inserted, row } = store.recordInbound({
			originKey,
			platformMessageId: record.platformMessageId,
			textRef: record.text,
			threadRef: record.threadRef,
			injected: record.injected === true,
		});
		if (!inserted) {
			log.info("inbound_duplicate", { origin: originKey, id: record.platformMessageId });
			return;
		}
		if (this.#discardIfPreAdmissionCancelled(row)) return;
		const command = parseCommand(record.text);
		// Before the drain and attach deferrals: a held `!restart` would run again in the next process.
		if (command?.kind === "restart") return this.#runCommand(row, command);
		// `!status` only reads: a drain holds every other command but answers it at once.
		if (command?.kind === "status" && this.#deps.isDraining?.()) return this.#runCommand(row, command);
		if (this.#deps.isDraining?.()) {
			if (await this.#answersCardWhileDraining(row)) return;
			log.info("drain_deferred", { origin: originKey, id: record.platformMessageId });
			return;
		}
		const viaDrain = command?.kind === "followup";
		if (command && !viaDrain && this.#deps.isAttached?.()) {
			// The session is open in a terminal omp: the command waits for it like a held message (the drain runs it).
			log.info("attached_command_deferred", { origin: originKey, id: record.platformMessageId });
			return;
		}
		if (command && !viaDrain) await this.#runCommand(row, command);
		else await this.#drain();
	}

	async #runCancellingCommand(row: InboundRow, pending: readonly InboundRow[]): Promise<boolean> {
		const cancel = findPendingCancelFor(this.#deps, row, pending, this.#getCancelWatermark());
		if (cancel === undefined) return false;
		if (this.#deps.store.getInbound(cancel.row.platformMessageId)?.state !== "pending") return false;
		await this.#runCommand(cancel.row, cancel.command);
		return true;
	}

	/** Dispatch pending rows in arrival order (`inDrainOrder`); unsteerable rows wait and block later messages (`followup` waits for idle). */
	async #drain(): Promise<void> {
		const { store, originKey } = this.#deps;
		// Restart drain or paused lane: pending rows wait, while `!restart` and the read-only `!status` still run now.
		// A drain waits for the running turn, so the turn's question card still takes its answer.
		if (this.#deps.isDraining?.() || this.#deps.isHeld?.()) {
			for (const row of store.listInbound({ originKey, state: "pending" })) {
				const command = row.peerUserId === null ? parseCommand(row.textRef) : undefined;
				if (command?.kind === "restart" || command?.kind === "status") await this.#runCommand(row, command);
				else if (!this.#deps.isHeld?.()) await this.#answersCardWhileDraining(row);
			}
			return;
		}
		// The listed rows are one snapshot and are not re-read: a row another writer takes first (a nested drain, another
		// process) is skipped by its claim, so a backlog costs one write per row that acts, not a read per row that waits.
		const pending = store.listInbound({ originKey, state: "pending" });
		const hasPendingCancel = pending.some(isPendingCancelRow);
		let blocked = false; // a plain row could not be steered into the running turn: later ones wait, commands run
		for (const row of inDrainOrder(pending)) {
			// Checked per row so a drain already mid-loop stops too when shutdown flips the flag.
			if (!this.#acceptingDispatch) return;
			if (this.#discardIfPreAdmissionCancelled(row)) continue;
			if (this.#discardIfRevokedPeer(row)) continue;
			// A frozen bot's autonomous rows wait without blocking the owner's rows behind them.
			if (this.#frozenHold(row)) continue;
			if (row.peerUserId !== null || isAutoFollowupRow(row)) {
				// Peer bot requests and injected `[자동 후속` reports never steer a running turn; they wait for idle like followup.
				if (blocked || this.#turn || this.#holdReason() !== undefined) continue;
				if (hasPendingCancel && (await this.#runCancellingCommand(row, pending))) return this.#drain();
				if (this.#blocks(await this.#dispatch(row))) {
					if (
						!this.#turn &&
						(await this.#runCancellingCommand(row, store.listInbound({ originKey, state: "pending" })))
					)
						return this.#drain();
					break;
				}
				continue;
			}
			if (isHomeCommand(row.textRef)) {
				setHome(this.#deps, row);
				continue;
			}
			const command = parseCommand(row.textRef);
			if (command?.kind === "followup" && command.arg !== "") {
				if (blocked || this.#turn || this.#holdReason() !== undefined) continue;
				if (hasPendingCancel && (await this.#runCancellingCommand(row, pending))) return this.#drain();
				if (this.#blocks(await this.#dispatch(row, command.arg))) {
					if (
						!this.#turn &&
						(await this.#runCancellingCommand(row, store.listInbound({ originKey, state: "pending" })))
					)
						return this.#drain();
					break;
				}
				continue;
			}
			if (command) {
				// A nested drain (`!stop` settles its turn through `#onFinal`) may have run this row: `!new` has no claim.
				if (store.getInbound(row.platformMessageId)?.state !== "pending") continue;
				const busyBefore = this.#turn !== undefined;
				const modelHeld = this.#modelHold.reason() !== undefined;
				await this.#runCommand(row, command);
				if (!busyBefore && command.kind === "compact") coalescePendingCompacts(this.#deps, row.platformMessageId);
				// A `!model` that lifted the hold re-drained every pending row from the oldest one: no row may pass it (I3).
				if (modelHeld && command.kind === "model" && this.#modelHold.reason() === undefined) return;
				continue;
			}
			if (blocked) continue;
			if (hasPendingCancel && (await this.#runCancellingCommand(row, pending))) return this.#drain();
			// Dialog answer path before steering: every pending drain hits here; drain return above bounds card timeout.
			if (await answerOwnerDialog(this.#host, row)) continue;
			if (this.#holdReason() !== undefined) continue;
			// A turn at its steer cap leaves the row pending for the next turn without blocking commands or dialog answers.
			const turn = this.#turn;
			if (turn && turn.progress.steers >= MAX_STEERS) {
				if (!turn.capDeferred.has(row.platformMessageId)) {
					turn.capDeferred.add(row.platformMessageId);
					this.#deps.log.info("steer_capped", { origin: originKey, id: row.platformMessageId, opRef: turn.opRef });
				}
				if (!turn.progress.steerCapped) {
					turn.progress.steerCapped = true;
					this.#reportProgress(turn);
				}
				continue;
			}
			if (this.#blocks(await this.#dispatch(row))) {
				if (!this.#turn && (await this.#runCancellingCommand(row, store.listInbound({ originKey, state: "pending" }))))
					return this.#drain();
				// Behind a running turn the commands still go (`!stop`). Once its final is in, `#onFinal` drains next.
				if (!this.#turn || this.#turn.finalArrived) break;
				blocked = true;
			}
		}
	}

	/** Why new turns wait: the quota hold, else the model hold. A `pending` row stops the drain unless a hold was just set. */
	#holdReason(): string | undefined {
		const quota = this.#deps.quotaHoldReason?.();
		// That hold is about the pinned model. A queued `!model` may lift it: the next turn's child takes it, then it is judged.
		const { store, originKey } = this.#deps;
		if (quota !== undefined && (this.#turn || readQueuedModel(store, originKey) === undefined)) return quota;
		return this.#modelHold.reason();
	}

	#blocks(outcome: DispatchOutcome): boolean {
		return outcome === "refused" || (outcome === "pending" && this.#holdReason() === undefined);
	}

	/** Whether the bot is frozen and `row` is autonomous work that must not start a turn now. */
	#frozenHold(row: InboundRow): boolean {
		// Autonomy first: an owner row never reads the (cached) freeze probe.
		return isAutonomousRow(this.#deps.originKey, row) && this.#deps.isFrozen?.() === true;
	}

	/** `taken`: another writer's claim went through the row first, so nothing was sent and the drain goes on; `sent`;
	 * `pending`: nothing sent and the row still waits (a drain stops, so no later row is reordered ahead of it). */
	async #dispatch(row: InboundRow, text: string = row.textRef): Promise<DispatchOutcome> {
		const { store, log, originKey } = this.#deps;
		if (this.#discardIfRevokedPeer(row)) return "taken";
		if (this.#deps.isHeld?.() || this.#holdReason() !== undefined) return "pending";
		if (this.#frozenHold(row)) return "pending"; // frozen: an autonomous row stays pending for the unfreeze
		const turn = this.#turn;
		if (turn && this.#driver) {
			if (turn.cursorTimedOut) return "pending";
			// The owner's first reply in a thread opened by this bot carries that root even when it is steered: the
			// thread's later replies no longer qualify, so this is its only chance. Peer rows are never steered.
			const context = row.peerUserId === null ? await this.#threadContextBlock(row) : null;
			// The fetch awaited: the turn may have ended meanwhile, and steering an idle child would start a run.
			if (this.#turn !== turn || !this.#driver) return this.#dispatch(row, text);
			// Written before the turn's last answer reached the owner (pending, or interim delivery after the row): the model is
			// told the answer went out. No time window — a row written after the delivery is steered as is.
			const beforeAnswerSeen =
				row.peerUserId === null &&
				(turn.pendingAnswer !== undefined ||
					(turn.lastInterimDeliveredAt !== undefined && row.createdAt < turn.lastInterimDeliveredAt));
			const blocks = injectTargetBlocks(originKey, text, beforeAnswerSeen && STEER_BEFORE_ANSWER_SEEN_NOTE, context);
			// Busy: steer ONLY while a turn runs (real omp starts a run when steered while idle). Each await below may see
			// the turn end: a settled turn is re-dispatched like above; a final still on the actor's chain leaves the row pending.
			const driver = this.#driver;
			const ended = (): "settled" | "final" | undefined =>
				this.#turn !== turn || this.#driver !== driver ? "settled" : turn.finalArrived ? "final" : undefined;
			// Before the steer nothing was sent: a failed read leaves the row pending (safe to retry). From the steer on it is parked `uncertain`.
			let entryCursor: string | null;
			try {
				entryCursor = await readEntryCursor(this.#deps, driver, row, "steer_failed");
			} catch (error) {
				const cause = error instanceof EntryCursorError ? error.cause : error;
				if (cause instanceof OmpDriverError && cause.code === "request_timeout") turn.cursorTimedOut = true;
				return "pending";
			}
			const late = ended();
			if (late !== undefined) {
				log.info("steer_turn_ended", { origin: originKey, id: row.platformMessageId, opRef: turn.opRef, late });
				return late === "settled" ? this.#dispatch(row, text) : "pending";
			}
			// The claim: another writer may have taken the row; a failed write sends nothing and leaves it pending (drain stops).
			const claim = beginSend(this.#deps, row, entryCursor);
			if (claim === "taken") return "taken";
			if (claim === "failed") return "pending";
			try {
				await driver.steer(composeTurnPrompt(blocks, text, false));
			} catch (error) {
				parkUncertain(this.#deps, row, "steer_threw", error);
				return "sent";
			}
			if (ended() !== undefined) {
				parkUncertain(this.#deps, row, "turn_ended_after_steer");
				return "sent";
			}
			if (!markOrPark(this.#deps, row, { opRef: turn.opRef, entryCursor })) return "sent";
			log.info("steer_delivered", {
				origin: originKey,
				id: row.platformMessageId,
				opRef: turn.opRef,
				...(beforeAnswerSeen ? { beforeAnswerSeen: true } : {}),
			});
			turn.progress.steers += 1;
			this.#reportProgress(turn);
			return "sent";
		}
		let failure: unknown;
		let cursorFailed = false;
		// A try that throws settles its write-ahead first: only an `unsent` row may be tried again (mailbox-sending.ts).
		const attempt = async (current: InboundRow) => {
			try {
				return await this.#startTurn(current, text);
			} catch (error) {
				cursorFailed = error instanceof EntryCursorError;
				failure = error instanceof EntryCursorError ? error.cause : error;
				return settleFailedSend(this.#deps, row, failure);
			}
		};
		// A rotation in the first try moved the row to the new epoch.
		const again = () => attempt(store.getInbound(row.platformMessageId) ?? row);
		let sent = await attempt(row);
		// Shutting down: nothing was sent, and the next process sends the row.
		if (sent === "unsent" && cursorFailed && (!this.#acceptingDispatch || this.#deps.isDraining?.() === true))
			return "pending";
		if (sent === "taken" || sent === "refused") return sent; // claimed by another writer or launch refused while opening
		if (sent === "unsent" && !(failure instanceof SessionCreateHeldError)) {
			const cancelPending =
				findPendingCancelFor(
					this.#deps,
					row,
					store.listInbound({ originKey, state: "pending" }),
					this.#getCancelWatermark(),
				) !== undefined;
			if (cancelPending) {
				if (cursorFailed)
					await this.#stopDriver().catch((error: unknown) =>
						this.#deps.log.warn("driver_stop_failed", { origin: this.#deps.originKey, ...errorFields(error) }),
					);
				return "pending";
			}
			// Restored missing model: rewrite last model_change to fallback and retry once; a dead or timed-out live child,
			// or one that cannot read its cursor: drop and retry once.
			if (this.#driver === undefined && isModelFailureSign(failureSign(failure))) {
				const sign = { failure: failureSign(failure) };
				if ((await healSessionFileFor(this.#deps, row.threadRef, undefined, sign)) !== undefined) {
					// The failed restores counted toward the create hold: lift one so the healed file gets its one retry.
					releaseSessionCreateBudgetForRetry(store, originKey);
					sent = await again();
				}
			} else if (
				this.#driver !== undefined &&
				(cursorFailed ||
					(failure instanceof OmpDriverError && (failure.code === "not_started" || failure.code === "request_timeout")))
			) {
				await this.#stopDriver();
				sent = await again();
			}
		}
		// The new child could not read its cursor either: the next message must not inherit it.
		if (sent === "unsent" && cursorFailed)
			await this.#stopDriver().catch((error: unknown) =>
				this.#deps.log.warn("driver_stop_failed", { origin: this.#deps.originKey, ...errorFields(error) }),
			);
		if (typeof sent === "boolean") return sent ? "sent" : "pending";
		if (sent === "timeout_sending" || sent === "parked") {
			const model = this.#turnModel();
			const origin = store.getOrigin(originKey);
			const sessionFile = origin === undefined ? undefined : sessionToResume(origin);
			// The child may hold the prompt: stopped, so no run goes on untracked; close if proven tool-free.
			await this.#stopDriver().catch(() => undefined);
			if (sent === "timeout_sending") settleTimedOutSend(this.#deps, row, failure, sessionFile, model);
			return "sent";
		}
		const { code, rawReason, notice } = dispatchFailureOutcome(failure, turnPeerOf(row), this.#threadSource());
		log.error("dispatch_failed", { origin: originKey, id: row.platformMessageId, code, ...errorFields(failure) });
		this.#logTurnFailed(rawReason, undefined, failure);
		const handled = await this.#deps.onDispatchFailed?.({ originKey, threadRef: row.threadRef, failure });
		if (handled?.suppressNotice) {
			store.discard(row.platformMessageId);
			return "sent";
		}
		const opRef = `failed:${row.platformMessageId}`;
		store.markDispatched(row.platformMessageId, { opRef, entryCursor: null });
		store.recordTurnFailure({ originKey, opRef, threadRef: row.threadRef, notice: handled?.notice ?? notice }, code);
		if (handled === undefined) {
			this.#noteQuotaErrorIfLimit(row.threadRef, rawReason);
			await this.#noteTurnFailure(row.threadRef, rawReason);
		}
		return "sent";
	}

	/**
	 * Opens the origin's session in a driver and starts one turn for the row; nothing is recorded on failure. False: the
	 * `sending` write-ahead failed, so nothing was sent and the row stays pending.
	 */
	async #startTurn(row: InboundRow, text: string): Promise<boolean | "taken" | "refused"> {
		this.#starting += 1;
		try {
			return await this.#openTurn(row, text);
		} finally {
			this.#starting -= 1;
		}
	}

	/** Cold-resume rotation (`rotateOnColdResume`): a new epoch for the turn about to start; the row moves with it. */
	async #coldResumeRotate(row: InboundRow): Promise<InboundRow> {
		// Compacted since the last measured call: the session file tells whether a call came after it.
		const baseline = this.#cache.baseline === this.#compactedBaseline ? undefined : this.#cache.baseline;
		const rotation = this.#turn === undefined ? rotateOnColdResume(this.#deps, baseline, row) : undefined;
		if (rotation === undefined) return row;
		await this.#stopDriver();
		this.#cache = new CacheMonitor();
		this.#seenRecallBlocks.clear();
		this.#compaction.reset();
		this.#coldResume = rotation;
		noticeColdResumeRotated(this.#deps, row.threadRef, rotation);
		return rotation.row;
	}

	/** Whether a turn-start sync has anything to match; checked synchronously so a no-op turn adds no await. */
	#turnSyncPlanned(): boolean {
		const origin = this.#deps.store.getOrigin(this.#deps.originKey);
		if (origin === undefined) return false;
		const alternativeActive = this.#modelHold.alternativeActive();
		return planTurnModelSync({ ...this.#deps, origin, alternativeActive }) !== undefined;
	}

	/** Brings a live child to the conversation's expected settings before its prompt (no pinned model of its own). */
	async #syncTurnSettings(driver: OmpSessionDriver): Promise<void> {
		const origin = this.#deps.store.getOrigin(this.#deps.originKey);
		if (origin === undefined) return;
		const alternativeActive = this.#modelHold.alternativeActive();
		const sync = await syncOriginSettingsBeforeTurn({ ...this.#deps, driver, origin, alternativeActive });
		if (sync === undefined) return;
		if (sync.applied !== undefined) {
			this.#activeModel = sync.applied;
			// Another model was chosen since the refusal: the one it fell back from is no longer to be restored.
			this.#refusalFallback.clear();
			this.#modelHold.observeApplied(sync.applied);
		} else if (sync.active !== undefined) {
			this.#activeModel = sync.active;
			this.#modelHold.observeActive(sync.active);
		}
	}

	async #openTurn(startRow: InboundRow, text: string): Promise<boolean | "taken" | "refused"> {
		const { store, log, originKey } = this.#deps;
		const row = await this.#coldResumeRotate(startRow);
		const driver = await this.#ensureDriver(row.threadRef);
		// The queued choice first: once it is the pin, the restore and the sync below have nothing older to go back to.
		if (readQueuedModel(store, originKey) !== undefined) {
			await this.#applyQueuedModel(driver);
			if (this.#holdReason() !== undefined) return false;
		}
		const restored = await this.#refusalFallback.restoreBeforeTurn(driver, this.#deps);
		if (restored !== undefined && "restored" in restored) {
			this.#activeModel = restored.restored;
			this.#modelHold.observeApplied(restored.restored);
		} else if (restored !== undefined) this.#modelHold.observeRestoreAbandoned();
		if (this.#turnSyncPlanned()) await this.#syncTurnSettings(driver);
		// Held: nothing sent (no write-ahead yet), the row stays pending until the owner settles the model.
		if (this.#modelHold.check(row.threadRef)) return false;
		await this.#compaction.runIfPending(
			driver,
			this.#deps,
			() => this.#autoCompacting,
			() => this.#markCompacted(),
		);
		// A child started before a peer bot wrote here is kept: it is told once, in front of its next prompt.
		const peerNotice = !this.#skipPeerNotice && store.originHasPeerInbound(originKey);
		// Its file exists from here on, so a child that replaces this one could not tell that nothing was prompted yet.
		if (this.#freshSession) this.#unpromptedEpoch = row.epoch;
		// Only a lane's first prompt has anything to check; every other turn goes on without an extra await.
		const refusal = this.#freshSession ? this.#deps.launchRefusal?.(driver) : undefined;
		if (refusal !== undefined && (await this.#refuseLaunch(row, await refusal))) return "refused";
		if (driver.ensureSessionOnDisk) this.#sessionFile = (await persistFresh(driver, this.#deps)) ?? this.#sessionFile;
		// Before `#firstTurnPrompt` clears the fresh flag: a continued session already has its todos.
		if (this.#freshSession) await this.#plantTodos(driver);
		const entryCursor = await readEntryCursor(this.#deps, driver, row, "open_turn_cursor_failed");
		const board = this.#deps.boardNotice?.();
		const newConversation = this.#freshSession;
		const { prompt, recallBlock, held } = await this.#firstTurnPrompt(row, text, peerNotice, board?.block);
		// The write-ahead and claim: a failed write sends nothing; a row another writer took since the list is skipped.
		const claim = beginSend(this.#deps, row, entryCursor);
		if (claim !== "claimed") {
			await this.#stopDriver().catch(() => undefined);
			return claim === "taken" ? "taken" : false;
		}
		this.#unpromptedEpoch = undefined;
		const opRef = await driver.prompt(prompt);
		// Only once the prompt went through: a failed one leaves the notices and the rotation context for the next turn.
		this.#held = held;
		// A verbatim turn carried no block, so nothing one-shot is spent.
		if (held === undefined) {
			if (peerNotice) this.#skipPeerNotice = true;
			board?.commit();
			if (this.#rotatedSession) this.#deps.store.deleteCursor(rotationCursorKey(this.#deps.originKey));
			spendTurnContextCursors(this.#deps.store, this.#deps.originKey);
			this.#rotatedSession = false;
			if (recallBlock !== undefined) this.#seenRecallBlocks.add(recallBlock);
			this.#coldResume = undefined;
		}
		// The child already runs this turn: a failed ledger write stops it, so no run goes on untracked.
		let recorded = false;
		try {
			recorded = markOrPark(this.#deps, row, { opRef, entryCursor });
		} finally {
			if (!recorded) await this.#stopDriver().catch(() => undefined);
		}
		if (!recorded) return true;
		this.#turn = newActiveTurn(this.#deps.clock, row, { opRef, entryCursor });
		this.#lastRootId = row.platformMessageId;
		const turnModel = this.#turnModel();
		if (turnModel !== undefined) this.#turn.model = turnModel;
		this.#lastEventAt = this.#deps.clock.monoNow?.() ?? this.#deps.clock.now();
		this.#eventPersistedAt = this.#deps.clock.now();
		this.#stalled = false;
		const adopted = this.#adoptedUnused;
		this.#adoptedUnused = false;
		log.info("turn_start", { origin: originKey, epoch: row.epoch, opRef, ...(adopted ? { standby: 1 } : {}) });
		// A rotated conversation is not new: the next one is still expected where it was.
		if (newConversation) this.#deps.idleKeep?.standby?.prepare(originKey);
		else if (adopted) this.#deps.idleKeep?.standby?.prepare();
		try {
			if (this.#cache.baseline !== this.#compactedBaseline)
				this.#coldWarned = warnColdCache(this.#deps, this.#cache, this.#coldWarned, row.threadRef);
		} catch (error) {
			log.warn("cold_cache_warn_failed", { origin: originKey, error: String(error) });
		}
		// Reported at once: a turn without tool calls would otherwise never show what is usual.
		const typical = typicalTurnDuration(store, originKey, log);
		this.#deps.onTurnStarted?.({ originKey, threadRef: row.threadRef, rowId: row.platformMessageId });
		if (typical !== undefined) {
			this.#turn.progress.typical = typical;
			this.#reportProgress(this.#turn);
		}
		return true;
	}

	/**
	 * A `launchRefusal` reason for the first prompt of a fresh session discards the row without a turn, stops the
	 * child and hands the reason to `onLaunchRefused` (it closes the lane); true = nothing was prompted.
	 */
	async #refuseLaunch(row: InboundRow, reason: string | undefined): Promise<boolean> {
		const { store, log, originKey, onLaunchRefused } = this.#deps;
		if (reason === undefined) return false;
		log.warn("launch_refused", { origin: originKey, id: row.platformMessageId, reason });
		// Closed, not left dispatched: a dispatched row would be cut by a drain and resumed by the next boot.
		store.discard(row.platformMessageId, `${REFUSED_OP_PREFIX}${row.platformMessageId}`);
		await this.#stopDriver();
		try {
			await onLaunchRefused?.(reason);
		} catch (error) {
			log.error("launch_refused_failed", { origin: originKey, ...errorFields(error) });
		}
		const remaining = store.listInbound({ originKey, state: "pending" });
		discardRefusedBacklog(this.#deps, remaining);
		if (remaining.length > 0) {
			log.warn("launch_refused_pending_discarded", { origin: originKey, count: remaining.length });
		}
		return true;
	}

	/** `initialTodos` into a fresh session; a driver that refuses them leaves the turn to go on without (warning only). */
	async #plantTodos(driver: OmpSessionDriver): Promise<void> {
		const { originKey, log } = this.#deps;
		const phases = this.#deps.initialTodos?.();
		if (phases === undefined) return;
		try {
			await driver.setTodos(phases);
			log.info("lane_set_todos", { origin: originKey, phases: phases.length });
		} catch (error) {
			log.warn("lane_set_todos_failed", { origin: originKey, error: String(error) });
		}
	}

	/**
	 * Prompt of a new turn (never a steer): the first prompt of a freshly created thread session is preceded by the
	 * thread context it never saw, and a chat conversation's turn by channel-scoped recall when `buildRecallBlock`
	 * finds the text points at the past (or a fresh session shares rare words). Bot answers quoted in either block
	 * are scanned for instruction-like passages; a hit puts a warning line in front of that block. `peerNotice` puts
	 * the peer-taint notice first: a block, so the prompt still ends with the request (`isTurnPromptFor`). `boardLine`
	 * (the lane board's new-post head line) is the last block, right above the request.
	 */
	async #firstTurnPrompt(
		row: InboundRow,
		text: string,
		peerNotice: boolean,
		boardLine: string | undefined,
	): Promise<{
		prompt: string;
		recallBlock?: string;
		held?: { epoch: number; fresh: boolean; thread: string | null };
	}> {
		const { store, originKey, log } = this.#deps;
		let recallBlock: string | undefined;
		const held = this.#held?.epoch === row.epoch ? this.#held : undefined;
		const fresh = this.#freshSession || held?.fresh === true;
		this.#freshSession = false;
		// Read, not spent, here: `#openTurn` spends them only after `driver.prompt()` resolves, so a failed prompt's retry still carries them.
		const rotated = this.#rotatedSession;
		const coldResume = this.#coldResume;
		const peerBlock = peerNotice && peerTouchedTurnNotice(originKey, this.#deps.promptLanguage);
		const blocks = injectTargetBlocks(originKey, text, peerBlock);
		// The handoff/rotation block already holds the thread head the fresh-session block would give.
		const context = resolveSessionContextBlock(this.#deps, row, { coldResume, rotated, fresh });
		if (context !== null) {
			const answers = context
				.split("\n")
				.filter((line) => line.startsWith(THREAD_ANSWER_LINE) || line.startsWith(OWN_ANSWER_LINE));
			blocks.push(this.#withInjectionWarning(context, answers, "스레드 맥락의 봇 답"));
		}
		const threadContext = (await this.#threadContextBlock(row)) ?? held?.thread ?? null;
		if (threadContext !== null) blocks.push(threadContext);
		const purposeBlock = this.#purpose(this.#deps, fresh || rotated || coldResume !== undefined);
		if (purposeBlock !== null) blocks.push(purposeBlock);
		const channel = parseChatOrigin(originKey)?.conversationId;
		// A peer bot's request never pulls recall: its fixed header would match other peer rows as rare words.
		if (channel !== undefined && row.peerUserId === null && this.#deps.recallEnabled?.() === true) {
			const recall = buildRecallBlock({
				text,
				candidates: () => store.listRecallCandidates(channel, row.threadRef, RECALL_CANDIDATE_LIMIT),
				freshSession: fresh,
				channel,
				timezone: this.#deps.timezone,
				isAutoReport: (candidate) =>
					isRecalledAutoReport(candidate, originKey, (key, after) =>
						store.listInbound({ originKey: key, after, limit: Number.MAX_SAFE_INTEGER }),
					),
			});
			if (recall.block !== null && recall.items.length > 0 && this.#seenRecallBlocks.has(recall.block)) {
				log.info("recall_deduped", { origin: originKey, trigger: recall.trigger, hits: recall.hits });
			} else if (recall.block !== null) {
				log.info("recall_injected", {
					origin: originKey,
					...recallLogFields({ ...recall, bytes: byteLength(recall.block) }),
				});
				// Scan what the block shows of each bot answer and automatic report (its line, truncated like the block), not the full row.
				const shown = recall.block.split("\n").slice(1);
				const scanned = recall.items.flatMap((item, i) =>
					item.kind === "delivery" || recall.reports?.includes(item) ? [shown[i] ?? ""] : [],
				);
				const where = recall.reports !== undefined ? "이전 대화 회상의 봇 답·자동 보고" : "이전 대화 회상의 봇 답";
				blocks.push(this.#withInjectionWarning(recall.block, scanned, where));
				if (recall.items.length > 0) recallBlock = recall.block;
			}
		}
		if (boardLine !== undefined) blocks.push(boardLine);
		const prompt = composeTurnPrompt(blocks, text);
		if (blocks.length === 0 || prompt !== text) return { prompt, recallBlock };
		// The place memo already took this block as told.
		if (purposeBlock !== null) this.#purpose = purposeMemo();
		// A peer's thread context belongs to its own request; the owner's thread root is read only once.
		return { prompt, held: { epoch: row.epoch, fresh, thread: row.peerUserId === null ? threadContext : null } };
	}

	/** `block` with the injection warning in front when the bot-authored lines it shows (`answers`) carry one. */
	#withInjectionWarning(block: string, answers: readonly string[], where: string): string {
		const { originKey, log } = this.#deps;
		const findings = scanForInjection(answers.join("\n"), where);
		const warning = injectionWarning(findings);
		if (warning === null) return block;
		log.info("injection_flagged", { origin: originKey, where, kinds: findings.map((f) => f.kind) });
		return `${warning}\n${block}`;
	}

	/** The thread reader of this origin's chat platform; none for other origins or a platform without one. */
	#threadSource(): ThreadSource | undefined {
		const platform = parseChatOrigin(this.#deps.originKey)?.platform;
		return platform === undefined ? undefined : this.#deps.threadSource?.get(platform);
	}

	/** The thread context of `row` ready to prepend (injection-scanned), or null. */
	async #threadContextBlock(row: InboundRow): Promise<string | null> {
		const context = await this.#threadContext(row);
		if (context === null) return null;
		const answers = context.split("\n").filter((line) => line.startsWith(THREAD_ANSWER_LINE));
		return this.#withInjectionWarning(context, answers, "스레드 맥락의 봇 글");
	}

	/**
	 * Platform-side thread context of a turn, read through `threadSource`: for a peer bot's request the root plus
	 * what followed this bot's last post; for the owner's first reply in a thread (no earlier inbound row of the
	 * thread, in any origin) the root when it is this bot's own post. A platform failure or a read slower than
	 * `THREAD_CONTEXT_TIMEOUT_MS` is logged and the turn goes on without context.
	 */
	async #threadContext(row: InboundRow): Promise<string | null> {
		const { store, originKey, log } = this.#deps;
		const threadSource = this.#threadSource();
		if (threadSource === undefined) return null;
		const ref = parseThreadRef(row.threadRef);
		if (ref === undefined || ref.threadTs === TOP_LEVEL_TS || row.threadRef === row.platformMessageId) return null;
		const peer = row.peerUserId !== null;
		if (!peer && store.hasInboundThreadBefore(row.threadRef, row.platformMessageId)) return null;
		const self = threadSource.botUserId();
		if (self === undefined) return null;
		// The platform client retries a failing call for up to ~30 minutes; this runs inside the origin's serial chain, so
		// a slow fetch gives up and the turn goes on without context.
		const timeoutMs = threadSource.timeoutMs ?? THREAD_CONTEXT_TIMEOUT_MS;
		const { promise: deadline, reject } = Promise.withResolvers<never>();
		const timer = setTimeout(() => reject(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
		try {
			const messages = await Promise.race([
				threadSource.replies(ref.channel, ref.threadTs, peer ? undefined : 1),
				deadline,
			]);
			if (peer) {
				const currentTs = row.platformMessageId.slice(row.platformMessageId.indexOf(":") + 1);
				return peerThreadContextBlock(messages, self, currentTs, row.threadRef);
			}
			const root = messages[0];
			return root === undefined || root.ts !== ref.threadTs || root.user !== self
				? null
				: ownerThreadRootBlock(root, row.threadRef);
		} catch (error) {
			log.warn("thread_context_failed", { origin: originKey, thread: row.threadRef, error: String(error) });
			return null;
		} finally {
			clearTimeout(timer);
		}
	}

	/** The running child, or a new one bound to the origin's session; `threadRef` is where a session mismatch is told. */
	async #ensureDriver(
		threadRef: string,
		picked?: { sessionDir: string; sessionFile: string },
	): Promise<OmpSessionDriver> {
		if (this.#driver) return this.#driver;
		const { store, originKey, log } = this.#deps;
		// Two omp processes writing one session file tangle its history: none starts while a terminal holds it.
		if (this.#deps.isAttached?.())
			throw new OmpDriverError("not_started", `${originKey} is attached to a terminal omp`);
		const stored = store.getOrigin(originKey);
		if (!stored) throw new OmpDriverError("not_started", `unknown origin ${originKey}`);
		// `!resume` opens the picked session as the next epoch before the ledger is moved to it.
		const origin = picked === undefined ? stored : { ...stored, ...picked, epoch: stored.epoch + 1 };
		// Freshness must be read before the child exists: an empty epoch dir means this session is brand-new.
		this.#freshSession = epochDirIsFresh(origin.sessionDir) || origin.epoch === this.#unpromptedEpoch;
		// The marker the rotation wrote is the only durable record of it; derive the flag from it on every child start,
		// so an epoch bump (`/new`, `/resume`, cold-resume) drops a stale flag instead of re-feeding its context.
		this.#rotatedSession = store.getCursor(rotationCursorKey(originKey)) === String(origin.epoch);
		if (this.#rotatedSession) this.#freshSession = false;
		const expected = sessionToResume(origin);
		this.#spawn = spawnSnapshot(origin.sessionDir, expected);
		const peerTouched = store.originHasPeerInbound(originKey);
		const spawnIdentity = this.#idle.identity();
		const { driver, check } = await openOriginWithBudget(this.#deps, origin, expected, () => !this.#acceptingDispatch);
		this.#sessionFile = check.actual;
		if (check.mismatch) {
			log.warn("session_resume_mismatch", {
				origin: originKey,
				expected: check.expected,
				actual: check.actual,
				...(check.heal === undefined ? {} : { heal: check.heal }),
			});
			if (origin.epoch !== this.#lastMismatchEpoch) {
				this.#lastMismatchEpoch = origin.epoch;
				this.#deps.onSessionMismatch?.({ originKey, threadRef, expected: check.expected, actual: check.actual });
			}
		}
		this.#activeModel = await applyOriginSettings({ ...this.#deps, driver, origin });
		this.#modelHold.observeOpen(this.#activeModel);
		await this.#seedCache(driver, expected);
		this.#cache.markChildRestart();
		this.#unsubscribe = [
			driver.onFinal((final) => {
				if (driver === this.#driver && this.#turn?.opRef === final.opRef) {
					this.#turn.finalArrived = true;
					if (final.status === "completed") this.#turn.completedFinalArrived = true;
				}
				this.#background("final_failed", () => this.#onFinal(driver, final));
			}),
			driver.onExit((info) => this.#background("exit_failed", () => this.#onExit(driver, info))),
			driver.onEvent((event) => {
				if (event.type !== AGY_SESSION_LOST_EVENT) return this.#onDriverEvent(event);
				// The new session has seen no recall block.
				this.#seenRecallBlocks.clear();
				if (event.notify !== true) return;
				this.#deps.onSessionMismatch?.({
					originKey,
					threadRef: this.#turn?.threadRef ?? threadRef,
					expected: String(event.lost),
					actual: String(event.actual),
					lost: true,
				});
			}),
		];
		this.#driver = this.#context.watch(driver);
		this.#adoptedUnused = driver.adopted === true;
		this.#idle.spawned(spawnIdentity);
		// A child without host tools has nothing to be told about them.
		this.#skipPeerNotice = peerTouched || this.#deps.hostTools?.() === false;
		// The resumed session is another conversation: a cold-resume context still waiting is not its own.
		if (picked !== undefined) this.#coldResume = undefined;
		return driver;
	}

	/** Counts failed turns, immediately heals missing models, and escalates once `escalateAfter` hits. */
	async #noteTurnFailure(threadRef: string, reason: string): Promise<void> {
		this.#consecFailures += 1;
		const { originKey, log, onEscalate } = this.#deps;
		let modelHealed = false;
		if (this.#driver !== undefined && isModelFailureSign(reason)) {
			const origin = this.#deps.store.getOrigin(originKey);
			if (origin) {
				const healed = await healStaleSessionModel({ ...this.#deps, driver: this.#driver, origin }).catch(
					(error: unknown) => {
						log.warn("model_heal_failed", { origin: originKey, error: String(error) });
						return undefined;
					},
				);
				if (healed?.activeModel !== undefined) this.#activeModel = healed.activeModel;
				modelHealed = healed?.outcome === "replaced";
				if (modelHealed && healed?.activeModel !== undefined) this.#modelHold.observeApplied(healed.activeModel);
			}
		}
		const threshold = this.#deps.escalateAfter ?? DEFAULT_ESCALATE_AFTER;
		if (threshold <= 0 || this.#consecFailures < threshold) return;
		log.error("turn_failures_escalated", {
			origin: originKey,
			failures: this.#consecFailures,
			modelHealed,
			reason: headTailReason(redact(reason).replace(/\s+/g, " ")),
		});
		onEscalate?.({ originKey, threadRef, failures: this.#consecFailures, reason, modelHealed });
	}

	#expectedSettings(): ExpectedOriginSettings {
		return expectedOriginSettings(this.#deps, this.#deps.store.getOrigin(this.#deps.originKey));
	}

	#pinnedModel(): string | null {
		return this.#expectedSettings().pinnedModel;
	}

	#turnModel(): string | undefined {
		return this.#activeModel ?? this.#expectedSettings().model;
	}

	/** Gives the live child a `!model` queued while an earlier turn ran (`applyQueuedModel`). */
	async #applyQueuedModel(driver: OmpSessionDriver): Promise<void> {
		const applied = await applyQueuedModel(this.#deps, driver);
		if (applied === undefined) return;
		this.#activeModel = applied;
		this.#refusalFallback.clear();
		this.#modelHold.observeChosen(this.#pinnedModel(), applied);
	}

	/** After `!model`: only a choice that took effect ends the model hold (its rows go out in this sweep) and drops the pending refusal-fallback restore; a bare listing, an unpickable arg, or a queued mid-turn choice changes nothing here. */
	#modelChosen(withArg: boolean): void {
		const applied = this.#appliedModel;
		this.#appliedModel = undefined;
		if (!withArg || applied === undefined) return;
		this.#deps.store.deleteCursor(queuedModelKey(this.#deps.originKey));
		this.#activeModel = undefined;
		this.#refusalFallback.clear();
		if (this.#modelHold.observeChosen(this.#pinnedModel(), applied)) this.#redrain = true;
	}

	#noteQuotaErrorIfLimit(threadRef: string, rawReason: string, model = this.#turnModel()): void {
		if (classifyFailure(rawReason).kind !== "provider_limit") return;
		this.#deps.onQuotaError?.({
			originKey: this.#deps.originKey,
			threadRef,
			...(model === undefined ? {} : { model }),
			reason: rawReason,
		});
	}

	#sweepToolFreeUncertain(): Promise<void> {
		return sweepUncertainRows(this.#deps, this.#driver, this.#turnModel(), this.#noteQuotaErrorIfLimit.bind(this));
	}

	/** A settled child with no turn of ours: close rows its final proof left open, then wake a queue a cached busy held. */
	#wakeAfterSettle(): void {
		this.#background("settled_wake", async () => {
			if (!this.#acceptingDispatch || this.#deps.isDraining?.()) return;
			await this.#sweepToolFreeUncertain();
			await this.#drain();
		});
	}
	async #stopDriver(child = this.#driver): Promise<void> {
		this.#detach();
		if (child === undefined) return;
		this.#unstopped = child;
		await child.stop();
		this.#unstopped = undefined;
	}
	/** Stops a child with no turn of ours: no `session_settled` of it will close the uncertain rows it held open. */
	async #stopIdleDriver(child = this.#driver): Promise<void> {
		await this.#stopDriver(child);
		await this.#sweepToolFreeUncertain();
	}

	#detach(): void {
		for (const off of this.#unsubscribe) off();
		this.#unsubscribe = [];
		this.#driver = undefined;
		this.#sessionFile = undefined;
		this.#autoCompacting = false;
		this.#refusalFallback.clear();
		this.#modelHold.clear(true);
	}

	/** `stopFirst`: the child is stopped before the drain, so a queued next row starts on a fresh child. `wedged` (default: `stopFirst`): it does not answer, so the settlement does not ask its state or entries again. A ledger write that throws still runs the tail: the error surfaces as `final_failed`, but queued rows drain. A `completed` final that arrives after a 3x crossing was found settles as that `cost_cap` reason instead (the abort lost the FIFO race to it). */
	async #onFinal(driver: OmpSessionDriver, final: OmpFinal, stopFirst = false, wedged = stopFirst): Promise<void> {
		const { store, originKey, log } = this.#deps;
		const turn = this.#turn;
		if (driver !== this.#driver || !turn || turn.opRef !== final.opRef)
			return log.info("final_ignored", { origin: originKey, opRef: final.opRef });
		if (final.status === "completed" && turn.costStopReason !== undefined)
			final = { ...final, status: "aborted", text: "", error: turn.costStopReason };
		this.#turn = undefined;
		this.#wakeTurnEndWaiters();
		this.#lastActivityAt = this.#deps.clock.now();
		try {
			if (final.usage?.rotated === true) {
				// Persist the epoch so a restart before the next turn still re-feeds the rotation context.
				this.#rotatedSession = true;
				this.#seenRecallBlocks.clear();
				const epoch = store.getOrigin(originKey)?.epoch;
				if (epoch !== undefined) store.setCursor(rotationCursorKey(originKey), String(epoch));
			}
			await recordDailyCost(this.#deps, driver, turn, wedged, final.usage);
			const base = { originKey, opRef: turn.opRef, threadRef: turn.threadRef };
			let answerEmpty: boolean | undefined;
			if (final.status === "completed") {
				const answer = await this.#turnAnswer(driver, turn, final.text, wedged);
				answerEmpty = answer.whole.trim() === "" || answer.whole === NO_ANSWER;
				const toolsMayHaveRun = turn.progress.tools > 0;
				store.recordAnswer({ ...base, parts: [answer.body], answer: answer.whole, toolsMayHaveRun });
				log.info("turn_completed", {
					origin: originKey,
					opRef: turn.opRef,
					ms: this.#deps.clock.now() - turn.startedAt,
					chars: answer.whole.length,
				});
				if (isTaskOrigin(originKey))
					log.info("task_turn_output_dropped", { origin: originKey, chars: answer.whole.length });
				this.#consecFailures = 0;
				this.#compaction.markTurnCompleted();
			} else if (final.error === OWNER_STOP_ERROR) {
				// The owner's `!stop`: its answer (the `stop:` op) is the one message — no notice, no failure count.
				log.info("owner_stop_settled", { origin: originKey, opRef: turn.opRef });
			} else if (final.error === "lane_paused") {
				// A hold (the owner's, or the code's after an unanswered integrity card), not a failure: no notice, no failure count — one short line in the thread.
				store.recordAnswer({
					...base,
					parts: ["⏸ 이 턴은 일시정지로 멈췄습니다. 재개는 오너만 합니다."],
				});
			} else if (final.status === "aborted" && final.error === undefined && turn.dialogCancelled === true) {
				// omp ends the turn whose question card the owner cancelled: the owner's stop, so one line, no failure count.
				store.recordAnswer({ ...base, parts: [DIALOG_CANCELLED_LINE] });
			} else {
				if (turn.pendingAnswer !== undefined) this.#recordInterim(turn, turn.pendingAnswer);
				const rawReason = final.error ?? final.status;
				this.#logTurnFailed(rawReason);
				if (classifyFailure(rawReason).kind === "context_overflow") this.#compaction.noteOverflow(this.#deps);
				const notice = noticeWithProgress(failedNotice(rawReason, turn.peer, this.#threadSource()), turn);
				const toolsMayHaveRun = turn.progress.tools > 0;
				store.recordTurnFailure(
					{ ...base, notice, ...(toolsMayHaveRun ? { toolsMayHaveRun: true } : {}) },
					classifyFailure(rawReason).kind,
				);
				// A spend brake, not a breakage: the notice carries the reason, the failure run stays as it was.
				if (!rawReason.startsWith(COST_CAP_STOP_PREFIX)) {
					this.#noteQuotaErrorIfLimit(turn.threadRef, rawReason, turn.model);
					await this.#noteTurnFailure(turn.threadRef, rawReason);
				}
			}
			const open = this.#deps.dialogs?.open(originKey, turn.opRef) ?? 0;
			this.#deps.onTurnSettled?.(turnSettledInfo(originKey, turn, final, answerEmpty, open));
		} finally {
			this.#deps.dialogs?.withdraw?.(originKey, turn.opRef, final.error ?? final.status);
			if (stopFirst) await this.#stopDriver();
			// A ledger write that throws must not stop the drain: the choice is still queued, the next turn takes it.
			if (!this.#turn && this.#driver !== undefined && readQueuedModel(store, originKey) !== undefined)
				await this.#applyQueuedModel(this.#driver).catch((error: unknown) =>
					log.error("model_queued_save_failed", { origin: originKey, error: String(error) }),
				);
			await this.#sweepToolFreeUncertain();
			await this.#drain();
			if (this.#stopAfterTurn && !this.#turn) {
				this.#stopAfterTurn = false;
				await this.#stopDriver();
			}
		}
	}

	/** Collects every stop-ended answer since start cursor ending with `finalText`, minus interim deliveries. */
	#turnAnswer(driver: OmpSessionDriver, turn: ActiveTurn, finalText: string, skipEntries = false) {
		if (this.#deps.originKey.startsWith(MONITOR_ORIGIN_PREFIX)) {
			const guarded = guardRunawayAnswer(finalText, (chars) =>
				this.#deps.log.warn("answer_repetition_loop", {
					origin: this.#deps.originKey,
					opRef: turn.opRef,
					chars,
				}),
			);
			return { body: guarded.trim() === "" ? NO_ANSWER : guarded, whole: guarded };
		}
		return collectTurnAnswer(this.#deps, driver, turn, finalText, skipEntries);
	}

	async #onExit(driver: OmpSessionDriver, info: OmpExitInfo): Promise<void> {
		const { store, originKey, log } = this.#deps;
		if (driver !== this.#driver) return;
		const session = info.expected ? undefined : this.#sessionFile; // before #detach(); this log only, no notice
		this.#detach();
		log.warn("omp_exit", {
			origin: originKey,
			code: info.code,
			expected: info.expected,
			...(info.stderr === "" ? {} : { stderr: headTailReason(redact(info.stderr)) }),
			signal: info.signal,
			uptimeMs: info.uptimeMs,
			stdoutLast: info.stdoutLast,
			readBytes: info.readBytes,
			maxFrame: info.maxFrame,
			sinceLastMs: info.sinceLastMs,
			session,
		});
		const turn = this.#turn;
		this.#turn = undefined;
		this.#wakeTurnEndWaiters();
		if (turn !== undefined) this.#deps.dialogs?.withdraw?.(originKey, turn.opRef, "omp_exited");
		try {
			// The dispatched rows of the dead turn are answered with one notice; the prompt is never resent.
			if (turn) {
				if (turn.pendingAnswer !== undefined) this.#recordInterim(turn, turn.pendingAnswer);
				// The dead child spent money too: charge the day as `#onFinal` does (its live total when the state is gone).
				await recordDailyCost(this.#deps, driver, turn);
				const codeReason = `omp_exited code=${info.code ?? "null"}`;
				const classifyReason = exitReason(codeReason, info);
				// Full text: #logTurnFailed keeps the head + tail — a pre-cut copy would miscount the dropped chars.
				this.#logTurnFailed(classifyReason);
				const notice = noticeWithProgress(
					failedNotice(codeReason, turn.peer, this.#threadSource(), classifyReason),
					turn,
				);
				const toolsMayHaveRun = turn.progress.tools > 0;
				store.recordTurnFailure(
					{
						originKey,
						opRef: turn.opRef,
						threadRef: turn.threadRef,
						notice,
						...(toolsMayHaveRun ? { toolsMayHaveRun: true } : {}),
					},
					"omp_exited",
				);
				this.#noteQuotaErrorIfLimit(turn.threadRef, classifyReason, turn.model);
				await this.#noteTurnFailure(turn.threadRef, codeReason);
			}
		} finally {
			await this.#sweepToolFreeUncertain();
			await this.#drain();
		}
	}

	#logTurnFailed(rawReason: string, classifyReason = rawReason, error?: unknown): void {
		const { kind } = classifyFailure(classifyReason);
		this.#deps.log.error("turn_failed", {
			origin: this.#deps.originKey,
			kind,
			reason: headTailReason(redact(rawReason)),
			...(error === undefined ? {} : errorFields(error)),
		});
	}

	async #runCommand(row: InboundRow, command: ParsedCommand): Promise<void> {
		const { store, originKey, log } = this.#deps;
		const threadRef = row.threadRef;
		// A `!status` answered in the thread of the running turn is a side post: it must not finish that turn's status.
		const side = command.kind === "status" && this.#turn?.threadRef === threadRef ? STATUS_SIDE_SUFFIX : "";
		const opRef = `${command.kind}:${row.platformMessageId}${side}`;
		// Here, not at receipt: a command a restart drain held runs in the next process. A row already taken closes nothing.
		if (
			(command.kind === "new" || command.kind === "stop") &&
			store.getInbound(row.platformMessageId)?.state === "pending"
		)
			this.#deps.onConversationReset?.({ threadRef, receivedAt: row.createdAt });
		if (command.kind === "new") return this.#newEpoch(row, opRef, threadRef);
		if (command.kind === "stop") return this.#stopTurn(row, opRef);
		// The claim, before anything else: unlike a fresh read, the conditional write itself says whether the row is ours.
		if (store.claimDispatched(row.platformMessageId, { opRef, entryCursor: null }) === undefined) return;
		let text: string;
		try {
			text = await this.#commandReplyHealing(command, opRef, threadRef);
		} catch (error) {
			const reason = error instanceof OmpDriverError ? error.message : String(error);
			log.error("command_failed", { origin: originKey, command: command.kind, ...errorFields(error) });
			const notice = NO_MODEL_SIGN.test(reason) ? NO_MODEL_NOTICE : failedNotice(`${command.kind}: ${reason}`);
			store.recordTurnFailure({ originKey, opRef, threadRef, notice }, "command_failed");
			return;
		}
		if (command.kind === "model") this.#modelChosen(command.arg !== "");
		store.recordAnswer({ originKey, opRef, threadRef, parts: [text] });
		// `/queue retry` made a row pending after any drain listed its rows: send it now. An enclosing drain skips rows
		// that are no longer pending, so the nesting cannot send anything twice.
		if (this.#redrain) {
			this.#redrain = false;
			await this.#drain();
		}
	}

	/**
	 * `commandReply`, except that `!model` on a dead restored model session heals the session file and retries
	 * (`!resume` repairs the file it picked itself): the failed restores counted toward the create hold, so one is
	 * released for each retry. A `provider/id` argument is the first model tried. A number, a name fragment or an id omp
	 * does not have needs a child's list: the next heal opens the session on a usual candidate and the retry picks it.
	 */
	async #commandReplyHealing(command: ParsedCommand, opRef: string, threadRef: string): Promise<string> {
		let preferred = /\s/.test(command.arg) ? undefined : parseFallbackSelector(command.arg)?.model;
		for (let heals = 0; ; heals += 1) {
			try {
				return await commands().commandReply(this.#host, command, opRef, threadRef);
			} catch (error) {
				if (command.kind !== "model" || this.#driver !== undefined || !isModelFailureSign(failureSign(error)))
					throw error;
				const revive = { failure: failureSign(error), preferred };
				if (heals === MAX_COMMAND_HEALS || !(await healSessionFileFor(this.#deps, threadRef, undefined, revive)))
					throw error;
				preferred = undefined;
				releaseSessionCreateBudgetForRetry(this.#deps.store, this.#deps.originKey);
			}
		}
	}

	/**
	 * A monitor fire starts a fresh session unless a turn runs: a monitor's directive keeps its state in files and
	 * script output, so paying the session's whole context again is waste. Same mechanism as `#newEpoch` minus the
	 * answer: an idle child is stopped, so the next dispatch opens the bumped epoch's empty session. Resolves false when
	 * a turn runs (the fire queues/steers in the current session), rows wait that the bump would discard (until the
	 * oldest is over an hour old) or the origin has no row yet (epoch 1 is fresh anyway).
	 */
	newEpochIfIdle(): Promise<boolean> {
		return this.#serial(async () => {
			if (this.#turn) return false;
			const { store, originKey } = this.#deps;
			const origin = store.getOrigin(originKey);
			if (!origin) return false;
			// `newEpoch` discards waiting rows: they get an hour to go out, then a hold that never lifts stops counting.
			const oldest = store.listInbound({ originKey, state: "pending" })[0];
			if (oldest !== undefined && this.#deps.clock.now() - oldest.createdAt <= 60 * 60_000) return false;
			if (this.#driver) await this.#stopDriver();
			const epoch = origin.epoch + 1;
			store.newEpoch(originKey, this.#deps.sessionDirFor(originKey, epoch));
			this.#coldResume = undefined;
			this.#cache = new CacheMonitor();
			this.#seenRecallBlocks.clear();
			this.#compaction.reset();
			this.#deps.log.info("epoch_new", { origin: originKey, epoch, reason: "monitor_fire" });
			return true;
		});
	}

	#getCancelWatermark(): CancelWatermark | undefined {
		if (this.#cancelWatermark === undefined) {
			this.#cancelWatermark = readCancelWatermark(this.#deps.store, this.#deps.originKey) ?? null;
		}
		return this.#cancelWatermark ?? undefined;
	}

	#noteCancelWatermark(cancelId: string, opRef: string, spared: readonly string[] = []): void {
		const next = recordCancelWatermark(this.#deps, cancelId, opRef, this.#getCancelWatermark(), spared);
		if (next !== undefined) this.#cancelWatermark = next;
	}

	#discardIfPreAdmissionCancelled(row: InboundRow): boolean {
		const wm = this.#getCancelWatermark();
		if (wm === undefined) return false;
		if (row.peerUserId === null && isExemptFromCancelWatermark(row.textRef)) return false;
		if (!isCancelledByWatermark(this.#deps.sentAt, wm, row.platformMessageId)) return false;
		// `#drain` iterates a snapshot taken before earlier rows ran (`!stop` may have already discarded this row).
		if (this.#deps.store.getInbound(row.platformMessageId)?.state !== "pending") return true;
		this.#deps.store.discard(row.platformMessageId, wm.opRef);
		this.#deps.log.info("inbound_cancelled_pre_admission", {
			origin: this.#deps.originKey,
			id: row.platformMessageId,
			cancelOpRef: wm.opRef,
		});
		return true;
	}

	#discardIfRevokedPeer(row: InboundRow): boolean {
		if (row.peerUserId === null || this.#deps.isAllowedPeer?.(row.peerUserId) !== false) return false;
		// `#drain` iterates a snapshot taken before earlier rows ran (`!stop` may have already discarded this row).
		if (this.#deps.store.getInbound(row.platformMessageId)?.state !== "pending") return true;
		this.#deps.store.discard(row.platformMessageId);
		this.#deps.log.info("peer_revoked_discarded", {
			origin: this.#deps.originKey,
			id: row.platformMessageId,
			peer: row.peerUserId,
		});
		return true;
	}

	/**
	 * Stops the running turn and the child with it (an abort alone leaves its sub-agents and shell jobs running), keeping
	 * the session: the next turn resumes it on a new child. Cancels earlier waiting rows; the turn settles on the stop op.
	 */
	async #stopTurn(row: InboundRow, opRef: string): Promise<void> {
		const { store, originKey, log, sentAt } = this.#deps;
		// A stop read late (backfill after a reconnect) acts only on what was sent (or last retried) before it.
		// Rows with no send time (web, lane steer, slash) fall back to ingest time — never the stop's own time.
		const createdAtOf = (id: string): number | undefined => store.getInbound(id)?.createdAt;
		const pending = store.listInbound({ originKey, state: "pending" });
		const pendingIds = pending.map((waiting) => waiting.platformMessageId);
		const { askedAfterStop, earlier } = stopScopeOf(
			sentAt,
			pendingIds,
			row.platformMessageId,
			createdAtOf,
			this.#getCancelWatermark(),
		);
		// Work the freeze holds is not this stop's to cancel: it runs once the freeze lifts.
		const frozen = pending.filter((waiting) => this.#frozenHold(waiting)).map((waiting) => waiting.platformMessageId);
		const cancelled = commands()
			.waitingRows(this.#host)
			.filter((waiting) => earlier.has(waiting.row.platformMessageId));
		// Mark first so a failing command never leaves its text pending; a row another writer took first is not marked twice.
		if (store.claimDispatched(row.platformMessageId, { opRef, entryCursor: null }) === undefined) return;
		// Rows already closed on this stop: the start after a restart ended the turn it cut (`recoverDispatched`).
		const recovered = store.discardedThreadsOfOp(originKey, opRef).length > 0;
		for (const waiting of cancelled) store.discard(waiting.row.platformMessageId, opRef);
		let note = cancelled.length === 0 ? "" : ` 대기 ${cancelled.length}개를 취소했습니다.`;
		const answer = (text: string): void => {
			store.recordAnswer({ originKey, opRef, threadRef: row.threadRef, parts: [`${text}${note}`] });
		};
		const turn = this.#turn;
		const driver = this.#driver;
		if (turn === undefined || driver === undefined) {
			this.#noteCancelWatermark(row.platformMessageId, opRef, frozen);
			const stale = driver !== undefined && this.#lastRootId !== undefined && askedAfterStop(this.#lastRootId);
			// Only the wording asks what omp reports: after an abort it reads settled while its sub-agents still run.
			const child = driver ?? this.#unstopped;
			const worked = child !== undefined && !stale && (child !== driver || (await workLeftOf(child, log, originKey)));
			log.info("owner_stop_idle", { origin: originKey, cancelled: cancelled.length, recovered, stale, worked });
			if (stale) return answer(recovered ? `${CUT_TURN_ENDED_TEXT}${STALE_STOP_TEXT}` : STALE_STOP_TEXT);
			answer(recovered || worked ? OWNER_STOPPED_TEXT : NOTHING_TO_STOP_TEXT);
			return this.#stopIdleDriver(child);
		}
		if (askedAfterStop(turn.rootId)) {
			log.info("owner_stop_stale", { origin: originKey, opRef: turn.opRef, cancelled: cancelled.length });
			answer(recovered ? `${CUT_TURN_ENDED_TEXT}${STALE_STOP_TEXT}` : STALE_STOP_TEXT);
			return;
		}
		this.#noteCancelWatermark(row.platformMessageId, opRef, frozen);
		this.#deps.dialogs?.withdraw?.(originKey, turn.opRef, OWNER_STOP_ERROR);
		const { wedged, droppedSteers } = await abortForStop(driver, turn, log, originKey);
		if (droppedSteers > 0) note += ` 아직 모델에 전달되지 않은 끼워넣기 ${droppedSteers}건도 취소했습니다.`;
		log.info("owner_stop", { origin: originKey, opRef: turn.opRef, cancelled: cancelled.length, wedged });
		const settles = this.#turn === turn && this.#driver === driver;
		if (settles) {
			for (const dispatched of store.listInbound({ originKey, state: "dispatched" })) {
				if (dispatched.opRef === turn.opRef) store.discard(dispatched.platformMessageId, opRef);
			}
		}
		answer(OWNER_STOPPED_TEXT);
		if (!settles) return;
		const final: OmpFinal = { opRef: turn.opRef, status: "aborted", text: "", error: OWNER_STOP_ERROR };
		await this.#onFinal(driver, final, true, wedged);
	}

	/** Aborts running turn, charges spent cost, stops child, bumps epoch (discarding pending rows), and resets cache. */
	async #newEpoch(row: InboundRow, opRef: string, threadRef: string): Promise<void> {
		const { store, originKey, log } = this.#deps;
		const late = lateNewScope(this.#deps, row, this.#turn?.rootId);
		if (late.turnLater) return settleStaleNew(this.#deps, row, opRef, threadRef);
		this.#noteCancelWatermark(row.platformMessageId, opRef);
		const turn = this.#turn;
		this.#turn = undefined;
		this.#wakeTurnEndWaiters();
		if (turn !== undefined) this.#deps.dialogs?.withdraw?.(originKey, turn.opRef, "epoch_new");
		const driver = this.#driver;
		if (driver) {
			let wedged = false;
			try {
				await driver.abort();
			} catch (error) {
				wedged = true;
				log.warn("new_abort_failed", { origin: originKey, error: String(error) });
			}
			if (turn) await recordDailyCost(this.#deps, driver, turn, wedged);
			await this.#stopDriver();
		}
		this.#modelHold.clear();
		const origin = store.getOrigin(originKey);
		if (!origin) throw new OmpDriverError("not_started", `unknown origin ${originKey}`);
		const epoch = origin.epoch + 1;
		// Rows that arrived while the abort/stop ran were not in `late`: judge them again, with no await before the rotation.
		const keep = new Set([...late.keep, ...lateNewScope(this.#deps, row, undefined).keep]);
		newEpochKeeping(this.#deps, this.#deps.sessionDirFor(originKey, epoch), opRef, keep);
		clearSessionCreateBudget(store, originKey);
		this.#cache = new CacheMonitor();
		this.#seenRecallBlocks.clear();
		this.#compaction.reset();
		this.#coldResume = undefined;
		// Rows dispatched into the aborted turn belong to the old epoch: their output must never be delivered.
		// They are linked to the command op so the command's delivery also finishes their status messages.
		for (const dispatched of store.listInbound({ originKey, state: "dispatched" })) {
			store.discard(dispatched.platformMessageId, opRef);
		}
		this.#deps.log.info("epoch_new", { origin: originKey, epoch });
		store.recordAnswer({ originKey, opRef, threadRef, parts: ["🆕 새 대화를 시작했습니다."] });
		if (keep.size > 0) await this.#drain(); // rows sent after the `/new` start the new epoch's first turn
	}
}
