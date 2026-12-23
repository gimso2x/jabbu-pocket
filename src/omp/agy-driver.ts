import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { AGY_THINKING_LEVELS } from "../config-agy";
import { classifyFailure } from "../core/failure-kind";
import type { AgyAccountEntry } from "./agy-account-pool";
import { AgyAcpClient, acpSessionParams, resolveAgyExecutable } from "./agy-acp-client";
import { type AcpConfigOption, AGY_PROVIDER, acpUsageOf, configOptionsOf, num, recordOf, str } from "./agy-acp-wire";
import { hasAgyFingerprint } from "./agy-cloak";
import { AgyEntryLog } from "./agy-entries";
import { nextImageCap, overLimitNote, promptImageBlocks } from "./agy-images";
import { writeAgyLastAnswer } from "./agy-last-answer";
import { appendTurnChunk, resetTurnText, warnConversationLost } from "./agy-notice";
import * as Quota from "./agy-quota";
import * as Switch from "./agy-switch";
import { AgyToolKeepalive } from "./agy-tool-keepalive";
import { isTrajectoryLoss, noteDroppedSteers, promptReplyEnd, withDroppedSteers } from "./agy-trajectory";
import { agyConversationDbPath, peekAgyModelStepIdx, readAgyFallbackUsage } from "./agy-usage-db";
import {
	type OmpCommand,
	type OmpCompactResult,
	OmpDriverError,
	type OmpEntries,
	type OmpEvent,
	type OmpExitInfo,
	type OmpFinal,
	type OmpOpenResult,
	type OmpSessionDriver,
	type OmpState,
	type TodoPhase,
} from "./driver";
import { buildChildEnv } from "./env";

export type AgyOmpDriverOptions = Switch.AgyOmpDriverOptions;
// Antigravity CLI ACP child (`agy acp`) boundary per origin: initialize/load|new, prompt/update -> OmpFinal, rotate on usage_update.
/** Share of the context window at which a conversation is rotated after its turn ends. */
export const AGY_ROTATE_RATIO = 0.7;

const DEFAULT_STARTUP_TIMEOUT_MS = 60_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 30 * 60_000; // `session/prompt` silence bound (`promptTimeoutMs`; 0 disables)
const KILL_GRACE_MS = 2_000;
const STOP_GRACE_MS = 5_000;
// A kept stderr tail can start mid-pair; the orphaned low half at the window edge goes.
const CUT_LOW_HALF = /^[\uDC00-\uDFFF]/;

const isThinkingLevel = (level: string): boolean => (AGY_THINKING_LEVELS as readonly string[]).includes(level);

const sessionLoss = (lost: string, actual: string | undefined, notify: boolean): OmpEvent => ({
	type: Switch.AGY_SESSION_LOST_EVENT,
	lost,
	actual: actual ?? "",
	notify,
});

export class AgyOmpDriver implements OmpSessionDriver {
	readonly #options: Switch.AgyOmpDriverOptions;
	readonly #pointerPath: string;
	readonly #toolKeepalive: AgyToolKeepalive;
	#started = false;
	#stopping = false;
	#client: AgyAcpClient | undefined;
	#account: AgyAccountEntry | undefined;
	#appDataDir: string | undefined;
	#switchedBeforePrompt = false;
	/** The child being started: its death fails the start instead of reaching `onExit`. */
	#launching: AgyAcpClient | undefined;
	/** True while `session/load` replays the conversation: its updates are history, not this turn (omp: `#loading`). */
	#loading = false;
	/** Children this driver ended on purpose: their exit is no crash. */
	readonly #ended = new WeakSet<AgyAcpClient>();
	/** Entries of the CURRENT child only: a bounded mirror, cleared on every (re)spawn. */
	#entries = new AgyEntryLog();
	#entrySeq = 0;
	#turn: Switch.PendingTurn | undefined;
	/** Steered texts held until the running prompt's reply; sent together as the turn's next prompt. */
	#queued: string[] = [];
	#sessionId: string | undefined;
	/** The session replaced a lost one and has not been told what it lost: the next prompt carries the rotation context. */
	#owesContext = false;
	/** A session loss no listener has heard yet (the session opens before the mailbox subscribes). */
	#sessionLoss: OmpEvent | undefined;
	/** True while the live child resumed the session it was asked to (what `openSession().resumed` reports). */
	#resumedCurrent = false;
	#loadedUnanswered = false; // live session came from session/load, not answered yet: a lost trajectory reopens once
	#imageInput = false; // the live child's initialize offered promptCapabilities.image
	/** Learned per-session inline image count cap after a provider media/payload rejection; cleared on session reset. */
	#sessionImageCap: number | undefined;
	/** Default model from config; unset = agy's own default. */
	#defaultModel: string | undefined;
	/** Default thinking level from config. */
	#defaultThinking: string | undefined;
	/** Model explicitly chosen via `/model` (persists across rotations, switches, and restarts). */
	#userModel: string | undefined;
	/** Thinking level explicitly chosen for this session. */
	#userThinking: string | undefined;
	#configOptions: AcpConfigOption[] = [];
	/** Latest `usage_update` of the live session. */
	#context: { used: number; size: number } | undefined;
	/** A `usage_update` arrived for the live turn; without one rotation judges on the previous turn's numbers. */
	#usageUpdatedThisTurn = false;
	/** This blindness episode already warned once (a later update clears it). */
	#contextBlindWarned = false;
	/** Tool calls of the live child: open until their `completed|failed` update. */
	readonly #tools = new Map<string, "open" | "done">();
	readonly #unknownUpdates = new Set<string>();
	readonly #finalListeners = new Set<(final: OmpFinal) => void>();
	readonly #eventListeners = new Set<(event: OmpEvent) => void>();
	readonly #exitListeners = new Set<(info: OmpExitInfo) => void>();
	/** Set while `#spawn` replaces the child: a prompt meanwhile waits for the new child instead of spawning its own. */
	#respawning: Promise<void> | undefined;

	constructor(options: Switch.AgyOmpDriverOptions) {
		this.#options = options;
		this.#pointerPath = join(resolve(options.sessionDir), "agy-conversation.json");
		this.#toolKeepalive = new AgyToolKeepalive((event) => {
			if (this.#client !== undefined && this.#turn !== undefined) this.#emit(event);
		}, options.toolKeepalive);
		this.#defaultModel = options.model === "" ? undefined : options.model;
		this.#defaultThinking = isThinkingLevel(options.thinking ?? "") ? options.thinking : undefined;
	}

	/** Pid of the live child (for leftover-process checks); undefined when not running. */
	get pid(): number | undefined {
		return this.#client?.pid;
	}

	async start(): Promise<void> {
		if (this.#started) throw new OmpDriverError("already_started", "driver already started");
		resolveAgyExecutable(this.#options.agyExecutable, buildChildEnv(this.#options.env, this.#options.baseEnv));
		for (const dir of [this.#options.cwd, this.#options.sessionDir]) mkdirSync(resolve(dir), { recursive: true });
		this.#started = true;
		await this.#bindPinnedConversation();
	}

	async prompt(text: string): Promise<string> {
		this.#requireStarted();
		if (this.#turn) throw new OmpDriverError("rpc_error", "a turn is already running");
		await this.#ensureChild();
		const client = this.#client;
		if (client === undefined) throw new OmpDriverError("rpc_error", "agy child is not running");
		if (this.#turn) throw new OmpDriverError("rpc_error", "a turn is already running");
		const owed = this.#owesContext;
		const promptText = owed || this.#switchedBeforePrompt ? this.#behindContext(text) : text;
		// A command went out bare: the next plain message still owes the new session its context.
		if (!text.trimStart().startsWith("/")) {
			this.#switchedBeforePrompt = false;
			this.#settleOwedContext();
		}
		const opRef = `agy-${Date.now().toString(36)}-${++this.#entrySeq}`;
		const turn = Switch.createPendingTurn(opRef, text, this.#entries.endIndex);
		this.#turn = turn;
		this.#usageUpdatedThisTurn = false;
		this.#sendPrompt(client, turn, promptText, owed ? text : promptText);
		return opRef;
	}

	/** Text written mid-turn is held and sent as the next `session/prompt` once the running one replies (same opRef). */
	async steer(text: string): Promise<void> {
		this.#requireStarted();
		if (this.#turn === undefined) throw new OmpDriverError("rpc_error", "no turn is running to steer");
		this.#queued.push(text);
	}

	/** Cancels the running turn (`#cancel`); no turn runs once this returns. */
	async abort(): Promise<void> {
		this.#requireStarted();
		const turn = this.#turn;
		if (!turn) return;
		turn.abortRequested = true;
		const client = this.#client;
		if (client && !turn.switching) await this.#cancel(turn, client);
		await turn.settled.promise;
	}

	/** `session/cancel`, then the prompt's reply (`cancelled`) ends the turn and agy keeps running. No reply within
	 * `cancelTimeoutMs` (omp's CANCEL_TIMEOUT_MS): the child's process group gets SIGKILL like omp's `close()`, without
	 * an `onExit`, and the next prompt restarts it on the same session. */
	#cancel(turn: Switch.PendingTurn, client: AgyAcpClient): Promise<void> {
		this.#toolKeepalive.clear();
		if (!Switch.shouldKeepQueuedOnCancel(this.#options, turn) && this.#queued.length > 0)
			turn.droppedSteers = (turn.droppedSteers ?? 0) + this.#queued.splice(0).length;
		turn.cancelling ??= (async () => {
			try {
				client.notify("session/cancel", { sessionId: this.#sessionId });
			} catch {
				// a closed stdin: the kill below ends the turn
			}
			const unanswered = Promise.withResolvers<false>();
			const timer = setTimeout(() => unanswered.resolve(false), this.#options.cancelTimeoutMs ?? 5_000);
			const answered = await Promise.race([
				Promise.race([turn.settled.promise, turn.promptReplied.promise]).then(() => true),
				unanswered.promise,
			]);
			clearTimeout(timer);
			if (answered) return;
			this.#options.log?.warn("agy.acp.abort_killed", { origin: this.#options.originKey, pid: client.pid });
			if (this.#client === client) this.#client = undefined;
			this.#ended.add(client);
			client.kill("SIGKILL");
			await client.gone;
			if (turn.rateLimit !== undefined) return this.#handleQuotaSwitch(turn, client);
			this.#abortTurn(turn, "cancel unanswered; agy killed");
		})();
		return turn.cancelling;
	}

	/** `/new`: restart on a new session. No drop up front: the spawn overwrites the pointer on success (#openConversation), so a failed spawn keeps the old session resumable instead of orphaning it. */
	async newSession(): Promise<{ cancelled: boolean }> {
		this.#requireStarted();
		this.#switchedBeforePrompt = false;
		if (this.#client) {
			await this.#spawn(undefined, "new session");
		} else {
			// No live child, so no #launch runs to clear them: drop the transcript and open tools.
			this.#dropSession(false);
			this.#entries.clear();
			this.#tools.clear();
		}
		return { cancelled: false };
	}

	async openSession(): Promise<OmpOpenResult> {
		this.#requireStarted();
		await this.#bindPinnedConversation();
		return { resumed: this.#resumedCurrent, sessionId: this.#sessionId ?? "" };
	}

	/** Binds the session the pointer names: restarts on it when the live child holds another one. */
	async #bindPinnedConversation(): Promise<void> {
		const pointer = Quota.readAgyPointer(this.#pointerPath);
		if (pointer !== undefined && (pointer.conversationId !== this.#sessionId || !this.#client))
			return this.#spawn(pointer.conversationId, "conversation rebind", pointer.account);
		await this.#ensureChild();
	}

	/** Resumes the agy session named by `sessionFile` (a session id, or a path ending in one). */
	async switchSession(sessionFile: string): Promise<{ cancelled: boolean; resumed: boolean }> {
		this.#requireStarted();
		const stem = Quota.parseAgySessionStem(sessionFile);
		this.#switchedBeforePrompt = false;
		await this.#spawn(stem, "session switch");
		// A refused load leaves `#resumedCurrent` false; the refusal is logged as `agy.acp.load_failed`.
		return { cancelled: false, resumed: this.#resumedCurrent };
	}

	/** The live session's `model` option values, as `agy/<id>`. Read-only: never switches accounts. */
	async availableModels(): Promise<string[]> {
		if (this.#started && this.#turn === undefined) await this.#ensureChild(true);
		return (this.#option("model")?.values ?? []).map((id) => `${AGY_PROVIDER}/${id}`);
	}

	/** `session/set_config_option model` on the live session (no restart); the thinking level is set again after it. An exhausted pool cannot ensure a child, but recording the choice needs none: it is validated against the last-known model list and applied at the next launch. */
	async setModel(model: string): Promise<string> {
		this.#requireStarted();
		const slash = model.indexOf("/");
		if (slash <= 0 || slash === model.length - 1)
			throw new OmpDriverError("rpc_error", `model must be provider/id: ${model}`);
		const id = model.slice(slash + 1);
		const known = await this.availableModels().catch((error: unknown) => {
			if (!Quota.isAllAccountsExhausted(error)) throw error;
			return (this.#option("model")?.values ?? []).map((value) => `${AGY_PROVIDER}/${value}`);
		});
		if (model.slice(0, slash) !== AGY_PROVIDER || !known.includes(model))
			throw new OmpDriverError("rpc_error", `Model not found: ${model}`);
		const client = this.#client;
		if (client !== undefined) await this.#applyConfig(client, this.#sessionId ?? "", id);
		this.#userModel = id;
		return `${AGY_PROVIDER}/${id}`;
	}

	/** The levels the live model offers (`thought_level`); none for a model without it. Read-only: never switches accounts. */
	async thinkingLevels(): Promise<string[]> {
		if (this.#started && this.#turn === undefined) await this.#ensureChild(true);
		return [...(this.#option("thought_level")?.values ?? [])];
	}

	/** An agy conversation has no omp extension commands. */
	availableCommands(): Promise<OmpCommand[]> {
		return Promise.resolve([]);
	}

	/** agy has no omp task list: nothing is planted (a lane's prompt still carries its acceptance criteria). */
	async setTodos(phases: TodoPhase[]): Promise<void> {
		this.#options.log?.info("set_todos_unsupported", { driver: "agy", phases: phases.length });
	}

	/** `session/set_config_option thought_level` on the live session (no restart). */
	async setThinking(level: string): Promise<void> {
		this.#requireStarted();
		if (!isThinkingLevel(level)) throw new OmpDriverError("rpc_error", `Model not found: thinking ${level}`);
		await this.#ensureChild();
		const client = this.#client;
		if (client === undefined) throw new OmpDriverError("rpc_error", "agy child is not running");
		if (!this.#option("thought_level")?.values.includes(level)) {
			const msg = `agy model ${this.#option("model")?.currentValue ?? "?"} does not offer it`;
			throw new OmpDriverError("rpc_error", `Model not found: thinking ${level} (${msg})`);
		}
		await this.#setOption(client, this.#sessionId ?? "", "thought_level", level);
		this.#userThinking = level;
	}

	compact(): Promise<OmpCompactResult> {
		return Promise.reject(new OmpDriverError("rpc_error", "agy 세션은 compact를 지원하지 않습니다"));
	}

	async state(): Promise<OmpState> {
		const model = this.#option("model")?.currentValue ?? this.#userModel ?? this.#account?.model ?? this.#defaultModel;
		const thinking = this.#option("thought_level")?.currentValue;
		const c = this.#sessionId === undefined ? undefined : this.#context;
		return {
			sessionId: this.#sessionId ?? "",
			...(this.#sessionId === undefined ? {} : { sessionFile: this.#sessionId }),
			idle: this.#turn === undefined,
			settled: this.#turn === undefined,
			queuedMessageCount: this.#queued.length,
			messageCount: this.#entries.length,
			...(model === undefined ? {} : { model: `${AGY_PROVIDER}/${model}` }),
			...(thinking === undefined ? {} : { thinking }),
			...(c && c.size > 0 ? { context: { tokens: c.used, window: c.size, percent: (c.used / c.size) * 100 } } : {}),
		};
	}

	leafId = async (): Promise<string | null> => this.#entries.leafId;

	entriesSince = async (since?: string): Promise<OmpEntries> => this.#entries.entriesSince(since);

	onFinal(listener: (final: OmpFinal) => void): () => void {
		this.#finalListeners.add(listener);
		return () => this.#finalListeners.delete(listener);
	}

	onEvent(listener: (event: OmpEvent) => void): () => void {
		this.#eventListeners.add(listener);
		this.#deliverSessionLoss();
		return () => this.#eventListeners.delete(listener);
	}

	onExit(listener: (info: OmpExitInfo) => void): () => void {
		this.#exitListeners.add(listener);
		return () => this.#exitListeners.delete(listener);
	}

	async stop(): Promise<void> {
		try {
			this.#started = false;
			this.#toolKeepalive.clear();
			const turn = this.#turn;
			noteDroppedSteers(this.#options, "agy.acp.stop_steers_dropped", turn, this.#queued);
			this.#turn = undefined;
			this.#queued = [];
			if (turn !== undefined) this.#abortTurn(turn, "driver stopped");
			if (this.#launching !== undefined) await this.#endClient(this.#launching, STOP_GRACE_MS);
			await this.#respawning;
			const client = this.#client;
			this.#stopping = true;
			this.#client = undefined;
			if (client) await this.#endClient(client, STOP_GRACE_MS);
		} finally {
			this.#options.onStop?.();
		}
	}
	#endClient(client: AgyAcpClient, graceMs: number): Promise<void> {
		this.#ended.add(client);
		return client.end(graceMs);
	}

	#requireStarted(): void {
		if (!this.#started) throw new OmpDriverError("not_started", "driver not started");
	}

	#abortTurn(turn: Switch.PendingTurn, error = "cancelled"): void {
		this.#finish(turn, { opRef: turn.opRef, status: "aborted", text: "", error });
	}

	#dropSession(markSwitched = false): void {
		Quota.clearAgyPointer(this.#pointerPath);
		this.#sessionId = undefined;
		this.#sessionImageCap = undefined;
		this.#owesContext = false;
		if (markSwitched) this.#switchedBeforePrompt = true;
	}

	async #dropClient(client: AgyAcpClient): Promise<void> {
		if (this.#client === client) this.#client = undefined;
		await this.#endClient(client, KILL_GRACE_MS);
	}

	async #withRespawnLock<T>(fn: () => Promise<T>): Promise<T> {
		while (this.#respawning) await this.#respawning;
		const done = Promise.withResolvers<void>();
		this.#respawning = done.promise;
		try {
			return await fn();
		} finally {
			if (this.#respawning === done.promise) this.#respawning = undefined;
			done.resolve();
		}
	}

	/** Starts a child when none is live, or switches to a better/unblocked pool account before prompting. The switch is marked only once the replacement child is up, so a failed spawn keeps the old session resumable (pointer + #sessionId untouched) and prepends no rotation context for a switch that never happened. Read-only queries pass `noSwitch`: they ensure a child exists but never switch accounts (the switch still happens at the next real prompt). */
	async #ensureChild(noSwitch = false): Promise<void> {
		while (this.#respawning) await this.#respawning;
		if (this.#turn !== undefined) return;
		const accounts = this.#options.accounts;
		if (accounts !== undefined) {
			const now = this.#options.now?.() ?? Date.now();
			const wanted = accounts.selectAvailable(now);
			if (wanted === null) throw Quota.allAccountsExhaustedError(accounts, now, this.#options.timezone);
			if (this.#client && !noSwitch && Switch.shouldSwitchAgyAccount(this.#account, wanted, accounts, now)) {
				await this.#spawn(undefined, "account switch");
				this.#switchedBeforePrompt = true;
				return;
			}
		}
		if (this.#client) return;
		const account = this.#account?.name ?? Quota.readAgyPointer(this.#pointerPath)?.account;
		await this.#spawn(this.#sessionId, "child restart", account);
	}

	/** Ends the current child (if any) and waits for its exit, so two agy processes never hold one session, then starts
	 * a new one on `resume` (or a new session). A turn still running ends `aborted` (`reason` in the error) once the new
	 * child is up or failed to start, so a prompt sent on that final reaches the new child. */
	async #spawn(resume: string | undefined, reason: string, resumeAccount?: string): Promise<void> {
		const env = buildChildEnv(this.#options.env, this.#options.baseEnv);
		const executable = resolveAgyExecutable(this.#options.agyExecutable, env);
		let cut: Switch.PendingTurn | undefined;
		let dropped = 0;
		try {
			await this.#withRespawnLock(async () => {
				const previous = this.#client;
				cut = this.#turn;
				dropped = this.#queued.length;
				this.#turn = undefined;
				this.#queued = [];
				if (previous) await this.#dropClient(previous);
				// `stop()` while waiting (a retire or the old child's exit) must not be undone by a child launched after it.
				if (!this.#started) throw new OmpDriverError("not_started", "driver stopped while agy restarted");
				await this.#launch(executable, env, resume, resumeAccount, reason !== "session switch");
			});
		} finally {
			if (cut !== undefined) {
				cut.droppedSteers = (cut.droppedSteers ?? 0) + dropped;
				this.#abortTurn(cut, `agy restarted (${reason})${dropped > 0 ? ` (steer ${dropped}건 미전달)` : ""}`);
			}
		}
	}

	async #launch(
		executable: string,
		env: Record<string, string>,
		resume?: string,
		resumeAccount?: string,
		verifyAccount = true,
	): Promise<void> {
		const options = this.#options;
		const picked = Switch.selectLaunchAccount(options, this.#options.now?.() ?? Date.now());
		this.#entries.clear();
		this.#tools.clear();
		this.#toolKeepalive.clear(); // a cut turn's open tool must not keep ticking on the new child
		this.#configOptions = [];
		this.#context = undefined;
		this.#contextBlindWarned = false;
		this.#resumedCurrent = false;
		this.#loadedUnanswered = false;
		this.#imageInput = false;
		this.#stopping = false;
		const client: AgyAcpClient = new AgyAcpClient(
			{
				executable,
				cwd: resolve(options.cwd),
				env,
				log: options.log,
				originKey: options.originKey,
				timers: options.acpTimers,
				...(picked.appDataDir === undefined ? {} : { appDataDir: picked.appDataDir }),
			},
			{
				onNotification: (method, params) => {
					if (client === this.#client && method === "session/update") this.#onUpdate(params);
				},
				onRequest: (method) => options.log?.info("agy.acp.agent_request", { origin: options.originKey, method }),
				onExit: (code, stderr) => this.#onChildExit(client, code, stderr),
			},
		);
		// Only once the child exists: a spawn that failed leaves the account the session was last on.
		this.#account = picked.account;
		this.#appDataDir = picked.appDataDir;
		this.#client = client;
		this.#launching = client;
		const timeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
		try {
			const init = await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, timeoutMs);
			this.#requireStarted();
			this.#imageInput = recordOf(recordOf(init.agentCapabilities)?.promptCapabilities)?.image === true;
			const accountMismatch = resume !== undefined && verifyAccount && resumeAccount !== this.#account?.name;
			// `verifyAccount` is false only for `switchSession`, whose caller reports a refused load itself.
			await this.#openConversation(client, accountMismatch ? undefined : resume, accountMismatch, verifyAccount);
			if (accountMismatch) {
				options.log?.info("agy.acp.account_pointer_reset", {
					origin: options.originKey,
					from: resumeAccount ?? "default",
					to: this.#account?.name ?? "default",
				});
			}
			this.#requireStarted();
			options.log?.info("agy.acp.started", {
				origin: options.originKey,
				pid: client.pid,
				sessionId: this.#sessionId,
				resumed: this.#resumedCurrent,
				...(this.#account === undefined ? {} : { account: this.#account.name }),
			});
		} catch (error) {
			await this.#dropClient(client);
			this.#account = undefined;
			this.#appDataDir = undefined;
			if (error instanceof OmpDriverError && error.code === "request_timeout") throw error;
			const stderr = client.stderrTail.trim().slice(-400).replace(CUT_LOW_HALF, "");
			throw new OmpDriverError("rpc_error", `agy acp start failed: ${String(error)}${stderr ? ` | ${stderr}` : ""}`, {
				cause: error,
			});
		} finally {
			this.#loading = false;
			if (this.#launching === client) this.#launching = undefined;
		}
	}

	/** `session/load` of `resume` (replay ignored), else or when refused `session/new`; then pointer and config. A pending mismatch drop (`dropPointer`) runs only once the replacement session id is known, so a failed `session/new` leaves the old pointer (and #sessionId) for the next attempt. */
	async #openConversation(
		client: AgyAcpClient,
		resume: string | undefined,
		dropPointer = false,
		notifyLoss = true,
	): Promise<void> {
		const timeoutMs = this.#options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
		const params = acpSessionParams(this.#options);
		let opened: Record<string, unknown> | undefined;
		let nextSessionId: string | undefined;
		let nextResumed = false;
		let nextLoadedUnanswered = false;
		if (resume !== undefined) {
			try {
				this.#loading = true;
				opened = await client.request("session/load", { sessionId: resume, ...params }, timeoutMs);
				// agy may answer a load with a different conversation instead of refusing: never continue on it
				// with the requested id recorded as resumed — warn (like the print driver) and start fresh.
				const loadedId = str(opened.sessionId) ?? resume;
				const lost = loadedId !== resume;
				if (lost) opened = undefined;
				if (lost) warnConversationLost(this.#options.log, this.#options.originKey, resume, loadedId);
				if (!lost) nextSessionId = resume;
				nextResumed = !lost;
				nextLoadedUnanswered = !lost;
			} catch (error) {
				// Only a refusal ("Session not found") means the session is gone: a timeout or a dead child is
				// evidence about the child, not the session, so it fails the start and the pointer keeps naming it.
				if (!/Session not found/i.test(error instanceof Error ? error.message : String(error))) throw error;
				const fields = { origin: this.#options.originKey, sessionId: resume, error: String(error) };
				this.#options.log?.warn("agy.acp.load_failed", fields);
			}
		}
		this.#loading = false;
		const isNew = opened === undefined;
		if (opened === undefined) {
			opened = await client.request("session/new", params, timeoutMs);
			nextSessionId = str(opened.sessionId);
			if (nextSessionId === undefined) throw new OmpDriverError("rpc_error", "agy session/new without a sessionId");
		}
		// Nothing of the old conversation (id, flags, pointer, config) changes until the config applies.
		const previousConfigOptions = this.#configOptions;
		this.#configOptions = configOptionsOf(opened.configOptions) ?? [];
		try {
			await this.#applyConfig(client, nextSessionId ?? "");
		} catch (error) {
			this.#configOptions = previousConfigOptions;
			throw error;
		}
		if (dropPointer && isNew) this.#dropSession(true);
		if (isNew || nextSessionId !== this.#sessionId) {
			this.#sessionImageCap = undefined;
			// What an earlier process still owed this session; a loss is told on its first listener.
			const pointer = isNew ? undefined : Quota.readAgyPointer(this.#pointerPath);
			const kept = pointer?.conversationId === nextSessionId ? pointer : undefined;
			this.#owesContext = kept?.owesContext === true;
			this.#sessionLoss = kept?.lost === undefined ? undefined : sessionLoss(kept.lost, nextSessionId, true);
		}
		this.#sessionId = nextSessionId;
		this.#resumedCurrent = nextResumed;
		this.#loadedUnanswered = nextLoadedUnanswered;
		if (resume !== undefined && isNew) this.#noteSessionLoss(resume, notifyLoss);
		else {
			this.#writePointer();
			this.#deliverSessionLoss();
		}
	}

	/** The pointer also keeps what a lost session still owes, so a child or daemon restart in between forgets neither. */
	#writePointer(): void {
		const { sessionDir } = this.#options;
		const loss = this.#sessionLoss;
		Quota.writeAgyPointer(sessionDir, this.#pointerPath, this.#sessionId ?? "", this.#account?.name, {
			...(this.#owesContext ? { owesContext: true } : {}),
			...(loss?.notify === true ? { lost: String(loss.lost) } : {}),
		});
	}

	/** The next prompt carries the context the session was owed. */
	#settleOwedContext(): void {
		if (!this.#owesContext) return;
		this.#owesContext = false;
		this.#writePointer();
	}

	#noteSessionLoss(lost: string, notify: boolean): void {
		this.#owesContext = true;
		this.#sessionLoss = sessionLoss(lost, this.#sessionId, notify);
		this.#writePointer();
		this.#deliverSessionLoss();
	}

	#deliverSessionLoss(): void {
		const loss = this.#sessionLoss;
		if (loss === undefined || this.#eventListeners.size === 0) return;
		this.#sessionLoss = undefined;
		this.#emit(loss);
		if (loss.notify === true) this.#writePointer();
	}
	#option = (id: string): AcpConfigOption | undefined => this.#configOptions.find((option) => option.id === id);

	/** Sets the chosen model, then the thinking level when the model offers `thought_level`. */
	async #applyConfig(client: AgyAcpClient, sessionId: string, overrideModel?: string): Promise<void> {
		await Switch.applyAgyConfig({
			...(overrideModel === undefined ? {} : { overrideModel }),
			...(this.#userModel === undefined ? {} : { userModel: this.#userModel }),
			...(this.#account?.model === undefined ? {} : { accountModel: this.#account.model }),
			...(this.#defaultModel === undefined ? {} : { defaultModel: this.#defaultModel }),
			...(this.#userThinking === undefined ? {} : { userThinking: this.#userThinking }),
			...(this.#defaultThinking === undefined ? {} : { defaultThinking: this.#defaultThinking }),
			modelValues: this.#option("model")?.values ?? [],
			option: (id) => this.#option(id),
			setOption: (configId, value) => this.#setOption(client, sessionId, configId, value),
			...(this.#options.log === undefined ? {} : { log: this.#options.log }),
			...(this.#options.originKey === undefined ? {} : { originKey: this.#options.originKey }),
		});
	}

	/** `session/set_config_option`; a reply whose `currentValue` is not `value` counts as refused. */
	async #setOption(client: AgyAcpClient, sessionId: string, configId: string, value: string): Promise<void> {
		const result = await client.request(
			"session/set_config_option",
			{ sessionId, configId, value },
			this.#options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
		);
		this.#configOptions = configOptionsOf(result.configOptions) ?? this.#configOptions;
		const current = this.#option(configId)?.currentValue;
		if (current !== value)
			throw new OmpDriverError("rpc_error", `agy did not apply ${configId}=${value} (now ${current ?? "unset"})`);
	}

	#onChildExit(client: AgyAcpClient, code: number, stderr: string): void {
		if (this.#ended.has(client) || this.#launching === client || this.#client !== client) return;
		this.#client = undefined;
		this.#toolKeepalive.clear();
		// The dead turn gets no final (the mailbox fails it on `onExit`); an abort waiting on it returns.
		const turn = this.#turn;
		if (turn !== undefined) turn.finished = true;
		turn?.settled.resolve();
		noteDroppedSteers(this.#options, "agy.acp.child_died_steers_dropped", turn, this.#queued);
		this.#turn = undefined;
		this.#queued = [];
		if (!this.#stopping) for (const listener of this.#exitListeners) listener({ code, expected: false, stderr });
	}

	// ---- session updates ----

	#onUpdate(params: Record<string, unknown>): void {
		if (this.#loading || params.sessionId !== this.#sessionId) return;
		const update = recordOf(params.update) ?? {};
		const kind = str(update.sessionUpdate) ?? "";
		switch (kind) {
			case "agent_message_chunk": {
				const content = recordOf(update.content);
				const turn = this.#turn;
				const client = this.#client;
				if (!turn || turn.cancelling || !client || content?.type !== "text" || typeof content.text !== "string") return;
				// agy retrying a quota failure: stop its retry loop and switch or end as a 429.
				const { quota, shown } = appendTurnChunk(turn, content.text);
				if (quota !== undefined) {
					Quota.setQuotaNotice(turn, quota, this.#options.now?.() ?? Date.now());
					void this.#cancel(turn, client);
					return;
				}
				this.#emit({
					type: "message_update",
					message: { role: "assistant", content: [{ type: "text", text: shown }] },
				});
				return;
			}
			case "tool_call":
			case "tool_call_update":
				this.#onTool(update);
				return;
			case "usage_update": {
				const used = num(update.used);
				const size = num(update.size);
				if (used === undefined || size === undefined) return;
				this.#context = { used, size };
				this.#usageUpdatedThisTurn = true;
				this.#contextBlindWarned = false;
				return;
			}
			case "config_option_update": {
				this.#configOptions = configOptionsOf(update.configOptions) ?? this.#configOptions;
				return;
			}
			// The `-p` driver emitted no thinking either.
			case "agent_thought_chunk":
				return;
			default:
				if (Quota.QUIET_UPDATES[kind] || this.#unknownUpdates.has(kind)) return;
				this.#unknownUpdates.add(kind);
				this.#options.log?.debug("agy.acp.unknown_update", { origin: this.#options.originKey, kind });
		}
	}

	/** Tool calls become omp-style toolCall/toolResult entries and tool events (the mailbox's status lines). */
	#onTool(update: Record<string, unknown>): void {
		if (this.#turn === undefined) return;
		this.#turn.hadToolCall = true;
		Switch.applyAgyToolUpdate({
			update,
			entries: this.#entries.entries,
			nextSeq: () => ++this.#entrySeq,
			tools: this.#tools,
			toolKeepalive: this.#toolKeepalive,
			model: this.#option("model")?.currentValue,
			provider: AGY_PROVIDER,
			emit: (event) => this.#emit(event),
		});
		this.#entries.sync();
	}

	// ---- prompts ----

	/** Records the user entry (text only) once the `session/prompt` frame was accepted, then sends it with the attached images the child takes. */
	#sendPrompt(client: AgyAcpClient, turn: Switch.PendingTurn, text: string, entry: string = text): void {
		// entryStartIndex is set once per turn in prompt(): every leg shares one handoff slice.
		if (hasAgyFingerprint(text)) turn.promptFingerprinted = true;
		turn.mediaRetried = false;
		turn.sentLegText = text;
		this.#dispatchPrompt(client, turn, text, entry, this.#sessionImageCap);
	}

	/** Attaches up to `maxImages` inbound image blocks to `text` and dispatches `session/prompt`. */
	#dispatchPrompt(
		client: AgyAcpClient,
		turn: Switch.PendingTurn,
		text: string,
		entry: string | undefined,
		maxImages: number | undefined,
	): void {
		turn.sentImageCount = 0;
		const prompt: Array<Record<string, unknown>> = [{ type: "text", text }];
		const { inboundRoot, log, originKey } = this.#options;
		if (!this.#imageInput || inboundRoot === undefined) return void this.#request(client, turn, prompt, entry);
		// Re-arm before reading disk so an abort arriving during a retry leg's image read waits for settlement.
		turn.promptReplied = Promise.withResolvers<void>();
		const limits = maxImages === undefined ? undefined : { maxImages };
		void promptImageBlocks(text, inboundRoot, log, originKey, limits).then(({ blocks, overLimit, skipped }) => {
			if (this.#turn !== turn || this.#ended.has(client)) return;
			if (turn.abortRequested) return this.#abortTurn(turn);
			turn.sentImageCount = blocks.length;
			const unattached = overLimit.length + skipped.length;
			if (unattached > 0)
				(prompt[0] as { text: string }).text += overLimitNote(blocks.length + unattached, blocks.length);
			return this.#request(client, turn, [...prompt, ...blocks], entry);
		});
	}

	#request(
		client: AgyAcpClient,
		turn: Switch.PendingTurn,
		prompt: Array<Record<string, unknown>>,
		entry?: string,
	): void {
		this.#usageUpdatedThisTurn = false; // each session/prompt gets its own usage window
		turn.stepCursor = peekAgyModelStepIdx(this.#usageDbPath());
		resetTurnText(turn);
		turn.promptReplied = Promise.withResolvers<void>();
		if (entry !== undefined)
			this.#entries.push({ id: `ag-${++this.#entrySeq}`, type: "message", message: { role: "user", content: entry } });
		const timeoutMs = this.#options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;
		try {
			client.request("session/prompt", { sessionId: this.#sessionId, prompt }, timeoutMs).then(
				(result) => this.#onPromptReply(client, turn, prompt, result, undefined),
				(error: unknown) => this.#onPromptReply(client, turn, prompt, undefined, error),
			);
		} catch (error) {
			if (entry !== undefined) this.#entries.pop();
			setTimeout(() => this.#onPromptReply(client, turn, prompt, undefined, error), 0); // delivered after prompt() resolves: the mailbox creates its turn only then (cf. the print driver)
		}
	}

	#onPromptReply(
		client: AgyAcpClient,
		turn: Switch.PendingTurn,
		prompt: Array<Record<string, unknown>>,
		result: Record<string, unknown> | undefined,
		failure: unknown,
	): void {
		// A child ended on purpose (abort kill, restart) leaves the turn's end to whoever ended it.
		if (this.#turn !== turn || this.#ended.has(client)) return;
		turn.promptReplied.resolve();
		this.#toolKeepalive.clear();
		const stopReason = str(result?.stopReason);
		const now = this.#options.now?.() ?? Date.now();
		Quota.recordQuotaFailure(turn, failure, now);
		Quota.recordFinalQuotaNotice(turn, stopReason, turn.text, now);
		if (turn.rateLimit !== undefined) return void this.#handleQuotaSwitch(turn, client);
		if (this.#loadedUnanswered && !turn.abortRequested && isTrajectoryLoss(result, failure)) {
			void this.#reopenLostTrajectory(client, turn, prompt);
			return;
		}
		if (
			!turn.abortRequested &&
			!turn.hadToolCall &&
			!turn.mediaRetried &&
			(turn.sentImageCount ?? 0) > 0 &&
			stopReason !== "end_turn" &&
			stopReason !== "cancelled"
		) {
			const replyError = promptReplyEnd({ ...turn, stopReason, failure, dropped: 0 }).error;
			if (replyError !== undefined && classifyFailure(replyError).kind === "payload_too_large") {
				const nextCap = nextImageCap(turn.sentImageCount ?? 0, this.#sessionImageCap);
				if (nextCap !== undefined) {
					this.#sessionImageCap = nextCap;
					turn.mediaRetried = true;
					this.#options.log?.warn("agy.acp.image_limit_retry", {
						origin: this.#options.originKey,
						from: turn.sentImageCount,
						nextCap,
					});
					this.#dispatchPrompt(client, turn, turn.sentLegText ?? turn.originalPrompt, undefined, nextCap);
					return;
				}
			}
		}
		const usage = acpUsageOf(result?.usage) ?? readAgyFallbackUsage(this.#usageDbPath(), turn.stepCursor);
		Switch.addAgyUsage(turn.usage, usage);
		const succeeded = stopReason === "end_turn";
		if (succeeded) this.#loadedUnanswered = false;
		Switch.pushAgyAssistantEntry({
			entries: this.#entries.entries,
			nextSeq: () => ++this.#entrySeq,
			text: turn.text,
			succeeded,
			provider: AGY_PROVIDER,
			model: this.#option("model")?.currentValue,
			usage,
			emit: (event) => this.#emit(event),
		});
		this.#entries.sync();
		// Steered text is answered as part of the same turn: the opRef stays open until that answer arrives.
		if (succeeded && !turn.abortRequested && this.#queued.length > 0 && this.#client === client) {
			this.#emit({ type: "message_start" });
			const followup = this.#queued.splice(0).join("\n\n");
			turn.followupPrompt = turn.followupPrompt === undefined ? followup : `${turn.followupPrompt}\n\n${followup}`;
			this.#sendPrompt(client, turn, followup);
			return;
		}
		const dropped = (turn.droppedSteers ?? 0) + this.#queued.length;
		const end = promptReplyEnd({ ...turn, stopReason, failure, dropped });
		if (this.#context !== undefined && this.#usageUpdatedThisTurn) turn.usage.contextTokens = this.#context.used;
		// Before the final: a prompt sent on it must already find the conversation dropped.
		turn.usage.rotated = this.#rotateIfFull(turn.usage.calls);
		this.#finish(turn, { opRef: turn.opRef, text: turn.text, ...end });
		if (failure instanceof OmpDriverError && failure.code === "request_timeout") this.#retireChild();
	}

	/**
	 * agy loaded the resumed session but cannot prompt it (`trajectory not found`): drop the pointer, open a new session
	 * on the same child and send the same prompt once more, behind the rotation context. A failure there ends the turn as
	 * error, an abort as aborted.
	 */
	async #reopenLostTrajectory(client: AgyAcpClient, turn: Switch.PendingTurn, prompt: Array<Record<string, unknown>>) {
		const { log, originKey: origin } = this.#options;
		const lost = this.#sessionId ?? "";
		log?.warn("agy.acp.trajectory_reset", { origin, sessionId: lost });
		this.#dropSession(false);
		this.#resumedCurrent = false;
		// Same child, new session: the lost session's open tools can never complete, and their keepalive
		// entries must not fire in the reopened turn; its context window and transcript died with it too.
		this.#toolKeepalive.clear();
		this.#tools.clear();
		this.#entries.retainLast((e) => e.message?.role === "user");
		this.#context = undefined;
		this.#contextBlindWarned = false;
		try {
			await this.#openConversation(client, undefined);
		} catch (cause) {
			const error = `agy session reopen failed: ${cause instanceof Error ? cause.message : String(cause)}`;
			if (this.#turn === turn) this.#finish(turn, { opRef: turn.opRef, status: "error", text: "", error });
			return;
		}
		this.#noteSessionLoss(lost, true);
		if (this.#turn !== turn || this.#client !== client) return;
		if (turn.abortRequested) return this.#abortTurn(turn);
		const [head, ...images] = prompt;
		const text = String(head?.text);
		if (!text.trimStart().startsWith("/")) this.#settleOwedContext();
		turn.sentLegText = this.#behindContext(turn.sentLegText ?? turn.originalPrompt);
		this.#request(client, turn, [{ ...head, text: this.#behindContext(text) }, ...images]);
	}

	/** `text` behind the rotation context; a command has to stay first. */
	#behindContext(text: string): string {
		if (text.trimStart().startsWith("/")) return text;
		return Quota.prependRotationContext(text, this.#options.rotationContext?.() ?? null);
	}

	#usageDbPath(): string | undefined {
		return agyConversationDbPath(this.#sessionId, this.#appDataDir, this.#options);
	}

	#handleQuotaSwitch(turn: Switch.PendingTurn, client: AgyAcpClient): Promise<void> {
		return Switch.handleAgyQuotaSwitch(
			{
				options: this.#options,
				started: () => this.#started,
				activeTurn: () => this.#turn,
				activeClient: () => this.#client,
				currentAccount: () => this.#account,
				now: () => this.#options.now?.() ?? Date.now(),
				dropSession: (markSwitched) => this.#dropSession(markSwitched),
				retireChild: () => this.#retireChild(),
				endClient: (old) => this.#dropClient(old),
				launch: (executable, env) => this.#launch(executable, env, undefined),
				sendPrompt: (client, turn, text, entry) => this.#sendPrompt(client, turn, text, entry),
				finish: (activeTurn, final) => this.#finish(activeTurn, final),
				withRespawnLock: (fn) => this.#withRespawnLock(fn),
				turnEntries: (start) => this.#entries.sliceFrom(start),
				drainQueuedSteers: () => this.#queued.splice(0),
				emit: (event) => this.#emit(event),
			},
			turn,
			client,
		);
	}

	/** Ends `turn` once (a turn a restart cut off too): clears it and the queue, sends its final, wakes an abort. */
	#finish(turn: Switch.PendingTurn, final: Omit<OmpFinal, "usage">): void {
		if (turn.finished) return;
		turn.finished = true;
		// A completed answer goes durable before the final is sent: a crash between the two still leaves recovery one.
		writeAgyLastAnswer(this.#options, final);
		turn.promptReplied.resolve();
		const dropped = (turn.droppedSteers ?? 0) + (this.#turn === turn ? this.#queued.length : 0);
		if (this.#turn === turn) [this.#turn, this.#queued] = [undefined, []];
		const out = final.status === "completed" ? final : withDroppedSteers(final, dropped);
		for (const listener of this.#finalListeners) listener({ ...out, ...Switch.usageField(turn) });
		turn.settled.resolve();
	}

	/** Between turns only: a session at or over the rotation share of its window drops its pointer, its id and its
	 * child, so `#ensureChild` starts the next turn on a new session. `usage_update` is the only source of the
	 * window: a turn that called the model without one leaves rotation blind (no reading, or the previous turn's),
	 * so it warns once per episode instead of silently never rotating. */
	#rotateIfFull(calls: number): boolean {
		const context = this.#context;
		if ((context === undefined || !this.#usageUpdatedThisTurn) && calls > 0 && !this.#contextBlindWarned) {
			this.#contextBlindWarned = true;
			this.#options.log?.warn("agy_rotation_blind", { origin: this.#options.originKey, calls });
		}
		if (context === undefined || context.size <= 0 || context.used < context.size * AGY_ROTATE_RATIO) return false;
		this.#options.log?.info("agy_conversation_rotated", {
			origin: this.#options.originKey,
			conversationId: this.#sessionId,
			contextTokens: context.used,
			window: context.size,
		});
		this.#dropSession(false);
		this.#retireChild();
		return true;
	}

	/** Ends the live child without a replacement; a prompt meanwhile waits for its exit, then starts a new one. */
	#retireChild(): void {
		this.#toolKeepalive.clear();
		const client = this.#client;
		if (!client) return;
		this.#client = undefined;
		const retired: Promise<void> = this.#endClient(client, KILL_GRACE_MS).finally(() => {
			if (this.#respawning === retired) this.#respawning = undefined;
		});
		this.#respawning = retired;
	}

	#emit(event: OmpEvent): void {
		for (const listener of this.#eventListeners) listener(event);
	}
}
