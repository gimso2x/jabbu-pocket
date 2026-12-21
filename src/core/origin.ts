import { join } from "node:path";
import type { ConversationContext } from "../channel/port";
import type { Logger } from "../log";
import type { OmpSessionDriver, OmpState, TodoPhase } from "../omp/driver";
import { redact } from "../redact";
import { openStore, type Store } from "../store/db";
import { evictGoneMailboxes, type IdleKeepOptions, sweepIdleMailboxes } from "./idle-keep";
import type { LaneSessionOps } from "./lane-session-port";
import type { LiveView } from "./live-turn";
import type { BoardNotice, DriverFactory, MailboxDeps, OriginMailbox } from "./mailbox";
import type { RouterMailboxDeps } from "./mailbox-types";
import { isThreadOrigin } from "./normalize";
import { originDirName } from "./origin-dir";
import type { InboundRecord, MailboxClock, StatusProvider } from "./types";

/** One session directory per origin epoch (`/new` starts a new one, so old epochs can be garbage collected). */
export const sessionDirFor = (sessionsRoot: string, originKey: string, epoch: number): string =>
	join(sessionsRoot, originDirName(originKey), `e${epoch}`);

/** The store with the todo 4 redactor wired in: every stored body, text and error is masked. */
export function openBotStore(path: string, clock: MailboxClock): Store {
	return openStore({ path, clock, redact });
}

export interface OriginRouterDeps extends RouterMailboxDeps {
	store: Store;
	driverFactory: DriverFactory;
	clock: MailboxClock;
	/** Passed to every mailbox: the bot's zone (`config.timezone`); see `MailboxDeps.timezone`. */
	timezone: string;
	statusProvider: StatusProvider;
	/** Passed to every mailbox: the `/usage-jabbu` answer; see `MailboxDeps`. */
	usageProvider?: MailboxDeps["usageProvider"];
	/** Passed to every mailbox: the `!distill` answer; see `MailboxDeps`. */
	distillProvider?: MailboxDeps["distillProvider"];
	councilProvider?: MailboxDeps["councilProvider"];
	/** Passed to every mailbox: the `!repair [초점]` answer; see `MailboxDeps`. */
	repairProvider?: MailboxDeps["repairProvider"];
	/** Passed to every mailbox: the `!secret` modal opener; see `MailboxDeps`. */
	secretProvider?: MailboxDeps["secretProvider"];
	/** Per origin: the cached place of a chat origin (see `MailboxDeps.conversationContext`); `undefined`: none. */
	conversationContext?: (originKey: string) => ConversationContext | undefined;
	/** Passed to every mailbox: whether a turn prompt may carry channel-scoped recall; see `MailboxDeps`. */
	recallEnabled?: MailboxDeps["recallEnabled"];
	/** Passed to every mailbox: whether a child gets jabbu host tools; see `MailboxDeps.hostTools`. */
	hostTools?: MailboxDeps["hostTools"];
	/** Passed to every mailbox: live `costCap` for the per-turn brake; see `MailboxDeps.costCap`. */
	costCap?: MailboxDeps["costCap"];
	/** Passed to every mailbox: Thread reader for turn context; see `MailboxDeps.threadSource`. */
	threadSource?: MailboxDeps["threadSource"];
	log: Logger;
	sessionsRoot: string;
	/** Config default model (`provider/id`); fallback when a restored session's model no longer exists. */
	defaultModel?: string;
	defaultThinking?: string;
	/** Root of pre-heal session backups; passed to every mailbox (`MailboxDeps.sessionBackupsRoot`). */
	sessionBackupsRoot?: string;
	idleStopMs?: number;
	/** Idle keep-resident wiring (`src/core/idle-keep.ts`); passed to every mailbox, and `hostPressure` is read here. */
	idleKeep?: IdleKeepOptions;
	/** Passed to every mailbox: consecutive failed turns that escalate to the owner; see `MailboxDeps`. */
	escalateAfter?: number;
	onStall?: MailboxDeps["onStall"];
	/** Owner escalation of a stalled turn (DM once per turn); see `MailboxDeps`. */
	onStallEscalate?: MailboxDeps["onStallEscalate"];
	onProgress?: MailboxDeps["onProgress"];
	/** Owner escalation for a run of failed turns (the bot's own "나 망가짐" report); see `MailboxDeps`. */
	onEscalate?: MailboxDeps["onEscalate"];
	/** Owner notice for a provider usage limit seen in a turn's omp retry events; see `MailboxDeps`. */
	onProviderLimit?: MailboxDeps["onProviderLimit"];
	/** Thread notice for a large unexpected prompt cache miss; see `MailboxDeps`. */
	onCacheMiss?: MailboxDeps["onCacheMiss"];
	/** Thread notice for a large conversation resumed on a cold cache; see `MailboxDeps`. */
	onColdCache?: MailboxDeps["onColdCache"];
	coldResumeRotateTokens?: MailboxDeps["coldResumeRotateTokens"]; // see `MailboxDeps`
	onColdResumeRotated?: MailboxDeps["onColdResumeRotated"];
	onLargeLaneSession?: MailboxDeps["onLargeLaneSession"];
	onSessionMismatch?: MailboxDeps["onSessionMismatch"];
	/** Thread warning for a turn that reached `costCap.turnUsd`; see `MailboxDeps`. */
	onTurnWarning?: MailboxDeps["onTurnWarning"];
	/** Owner dialogs a plain message may answer; see `MailboxDeps.dialogs`. */
	dialogs?: MailboxDeps["dialogs"];
	/** Turn HEADs for the wiki turn notes; passed to every mailbox (`MailboxDeps.turnHeads`). */
	turnHeads?: MailboxDeps["turnHeads"];
	/** `!restart` launcher; passed to every mailbox (`MailboxDeps.restartProvider`). */
	restartProvider?: MailboxDeps["restartProvider"];
	/** `/usage-reset-jabbu` handler; passed to every mailbox (`MailboxDeps.usageResetProvider`). */
	usageResetProvider?: MailboxDeps["usageResetProvider"];
	/** Interactive command picker for bare commands; passed to every mailbox (`MailboxDeps.commandPicker`). */
	commandPicker?: MailboxDeps["commandPicker"];
	/** Whether an origin's work is held (a paused lane); passed per mailbox (`MailboxDeps.isHeld`). */
	isHeld?: (originKey: string) => boolean;
	/** Reason an origin's queued turns are held by a provider quota limit; absent when open. */
	quotaHoldReason?: (originKey: string) => string | undefined;
	/** Passed to every mailbox: live `turnTimeouts` for the A-1 first-event stall (`MailboxDeps.turnTimeouts`). */
	turnTimeouts?: MailboxDeps["turnTimeouts"];
	onQuotaError?: MailboxDeps["onQuotaError"]; // a turn/send failed with a provider quota/rate-limit error
	/** Whether the bot is frozen; passed to every mailbox (`MailboxDeps.isFrozen`). */
	isFrozen?: MailboxDeps["isFrozen"];
	/** A held origin's driver started working on its own; passed per mailbox (`MailboxDeps.onHeldWork`). */
	onHeldWork?: MailboxDeps["onHeldWork"];
	/** Task-list phases a fresh session of an origin starts with; passed per mailbox (`MailboxDeps.initialTodos`). */
	initialTodos?: (originKey: string) => TodoPhase[] | undefined;
	/** Why an origin's first prompt is not sent (`MailboxDeps.launchRefusal`); passed per mailbox. */
	launchRefusal?: (originKey: string, driver: OmpSessionDriver) => Promise<string | undefined> | undefined;
	/** An origin's first prompt was refused and its child stopped; passed per mailbox (`MailboxDeps.onLaunchRefused`). */
	onLaunchRefused?: (originKey: string, reason: string) => Promise<void>;
	/** The lane board's new-post line of an origin's next turn prompt; passed per mailbox (`MailboxDeps.boardNotice`). */
	boardNotice?: (originKey: string) => BoardNotice | undefined;
	/** Every turn that ended through the final path; passed to every mailbox (`MailboxDeps.onTurnSettled`). */
	onTurnSettled?: MailboxDeps["onTurnSettled"];
	/** Whether an origin's session is handed to a terminal omp; passed per mailbox (`MailboxDeps.isAttached`). */
	isAttached?: (originKey: string) => boolean;
}

/** Owns one `OriginMailbox` per origin key. */
export class OriginRouter {
	readonly #deps: OriginRouterDeps;
	readonly #mailboxes = new Map<string, OriginMailbox>();
	draining = false; // restart drain (memory only, so a restart always ends it); see `MailboxDeps.isDraining`
	/** Set at shutdown: every mailbox — existing and later-created — stops dispatching (`stopDispatching`). */
	#dispatchStopped = false;

	constructor(deps: OriginRouterDeps) {
		this.#deps = deps;
	}

	mailbox(originKey: string): OriginMailbox {
		let mailbox = this.#mailboxes.get(originKey);
		if (!mailbox) {
			const {
				sessionsRoot,
				isHeld,
				quotaHoldReason,
				initialTodos,
				launchRefusal,
				onLaunchRefused,
				isAttached,
				boardNotice,
				conversationContext,
				...rest
			} = this.#deps;
			mailbox = new (require("./mailbox") as typeof import("./mailbox")).OriginMailbox({
				...rest,
				originKey,
				sessionDirFor: (key, epoch) => sessionDirFor(sessionsRoot, key, epoch),
				isDraining: () => this.draining,
				...(isHeld === undefined ? {} : { isHeld: () => isHeld(originKey) }),
				...(quotaHoldReason === undefined ? {} : { quotaHoldReason: () => quotaHoldReason(originKey) }),
				...(initialTodos === undefined ? {} : { initialTodos: () => initialTodos(originKey) }),
				...(launchRefusal === undefined ? {} : { launchRefusal: (driver) => launchRefusal(originKey, driver) }),
				...(onLaunchRefused === undefined ? {} : { onLaunchRefused: (reason) => onLaunchRefused(originKey, reason) }),
				...(isAttached === undefined ? {} : { isAttached: () => isAttached(originKey) }),
				...(boardNotice === undefined ? {} : { boardNotice: () => boardNotice(originKey) }),
				...(conversationContext === undefined ? {} : { conversationContext: () => conversationContext(originKey) }),
			});
			if (this.#dispatchStopped) mailbox.stopDispatching();
			this.#mailboxes.set(originKey, mailbox);
		}
		return mailbox;
	}

	route(record: InboundRecord): Promise<void> {
		const known = this.#mailboxes.has(record.originKey);
		const mailbox = this.mailbox(record.originKey);
		// One line per thread-session lifetime: the first routed message opens `discord/ch/<C>/t/<rootId>`.
		if (!known && isThreadOrigin(record.originKey)) {
			const root = record.originKey.slice(record.originKey.lastIndexOf("/") + 1);
			this.#deps.log.info("thread_session_started", { origin: record.originKey, root });
		}
		return mailbox.enqueue(record);
	}

	/** Monitor fires: bump the origin's epoch so its next turn opens a fresh session — only when no turn runs (see `OriginMailbox.newEpochIfIdle`). Resolves false when the fire must stay in the current session. */
	newEpochIfIdle(originKey: string): Promise<boolean> {
		return this.mailbox(originKey).newEpochIfIdle();
	}

	/** Stops omp children of quiet origins (`sweepIdleMailboxes`) and drops mailboxes whose origin row the GC freed; returns how many stopped. */
	async sweepIdle(): Promise<number> {
		const stopped = await sweepIdleMailboxes([...this.#mailboxes], this.#deps.idleKeep, this.#deps.log);
		evictGoneMailboxes(this.#mailboxes, (key) => this.#deps.store.getOrigin(key) === undefined);
		return stopped;
	}

	/** Alerts origins whose running turn has gone silent; returns how many alerted now. */
	sweepStalls(): number {
		return [...this.#mailboxes.values()].filter((m) => m.checkStall()).length;
	}

	/** What the origin's running turn is writing now; null for an origin with no mailbox (never creates one). */
	liveView(originKey: string): LiveView | null {
		return this.#mailboxes.get(originKey)?.liveView() ?? null;
	}

	/** Whether the origin has a running turn or one whose child is still being opened and prompted (never creates a mailbox). */
	hasRunningTurn(originKey: string): boolean {
		return this.#mailboxes.get(originKey)?.turnPending === true;
	}

	/** The session file the origin's running child has open; undefined without a mailbox or child (never creates one). */
	openSessionFile(originKey: string): Promise<string | undefined> {
		return this.#mailboxes.get(originKey)?.openSessionFile() ?? Promise.resolve(undefined);
	}

	/** The origin's live child state (`!status` context line); undefined without a mailbox or child (never creates one). */
	driverState(originKey: string): Promise<OmpState | undefined> {
		return this.#mailboxes.get(originKey)?.driverState() ?? Promise.resolve(undefined);
	}

	/** The mailbox calls the terminal hand-over of a lane uses (`LaneManagerDeps.session`). */
	sessionOps(): LaneSessionOps {
		return {
			openFile: (originKey) => this.openSessionFile(originKey),
			whenTurnEnds: (originKey) => this.mailbox(originKey).whenTurnEnds(),
			release: (originKey) => this.mailbox(originKey).close(),
			childRunning: (originKey) => this.#mailboxes.get(originKey)?.state.driverRunning ?? false,
		};
	}

	/** Origins with a running turn, or one whose child is still starting (spawn and prompt not yet through). */
	busyTurns(): number {
		return [...this.#mailboxes.values()].filter((m) => m.turnPending).length;
	}

	/** Host tool calls running across every origin. */
	hostToolsRunning(): number {
		return [...this.#mailboxes.values()].reduce((sum, mailbox) => sum + mailbox.hostToolsRunning, 0);
	}

	/** Shutdown drain mode: stop dispatching pending rows across all mailboxes. */
	stopDispatching(): void {
		this.#dispatchStopped = true;
		for (const m of this.#mailboxes.values()) m.stopDispatching();
	}

	/** Origins with a running turn, or one whose child is still starting (spawn and prompt not yet through). */
	busyOrigins(): string[] {
		return [...this.#mailboxes.entries()].filter(([, m]) => m.turnPending).map(([k]) => k);
	}

	/** Shutdown drain: wait bounded for running turns to settle; returns origins still busy at timeout. The deadline is monotonic (`performance.now()`), so a wall-clock step neither cuts the drain short nor stalls `stop()` past the bound. */
	async drainRunning(boundMs: number): Promise<string[]> {
		const deadline = performance.now() + boundMs;
		for (;;) {
			const busy = this.busyOrigins();
			if (busy.length === 0 || performance.now() >= deadline) return busy;
			await new Promise<void>((resolve) => setTimeout(resolve, 50));
		}
	}

	async close(): Promise<void> {
		const results = await Promise.allSettled([...this.#mailboxes.values()].map((m) => m.close()));
		const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
		if (failed !== undefined) throw failed.reason;
	}
}
