import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { headTailReason } from "../core/mailbox-log-text";
import { redact } from "../redact";
import { COST_CAP_STOP_PREFIX } from "../turn/turn-cap";
import { writeOmpLastAnswer } from "./agy-last-answer";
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
import { IdleVersion } from "./idle-version";
import type { RpcExit } from "./rpc-child";
import { OmpRpcClient, type PromptResultFrame, type RpcProtocolError } from "./rpc-client";
import {
	askDialogFrame,
	buildRpcArgs,
	cachedAvailableModels,
	leafIdViaCursor,
	listen,
	persistFreshRpcSession,
	type RpcOmpDriverOptions,
	setRpcModel,
	singleFlight,
	stateOf,
	stateWithIdleVersion,
	type TurnEnd,
	toDriverError,
} from "./rpc-helpers";
import { applySettlementTextRead } from "./rpc-settle";
import { TurnEndWaiters } from "./rpc-turn-end";
import { ExtensionUiTap } from "./rpc-ui-tap";
import { type UnsettledHooks, UnsettledTurnCoordinator } from "./rpc-unsettled-tail";
import { checkOmpRuntime } from "./runtime-check";

export type { RpcOmpDriverOptions } from "./rpc-helpers";
/** Silence after a `prompt_result` with `sessionSettled:false` before the turn ends anyway (a normal end), unless omp has
 * work left: then it is judged again every such silence, up to `TAIL_HOLD_MAX_MS`. A wait without work (and every monitor
 * wait) so ends before `MONITOR_STALL_ABORT_MS` (20 min) and `STALL_NOTIFY_MS` (30 min); a held one may outlast them and
 * still raises no stall, since the mailbox does not judge stalls during the wait. */
export const TAIL_WAIT_MS = 15 * 60 * 1000;

/** How often the wait asks `get_state` whether the session settled, for an omp that sends no `session_settled`. */
export const TAIL_POLL_MS = 10_000;

/** How long an accepted abort waits for the turn's end before the child counts as wedged. */
export const ABORT_END_GRACE_MS = 5_000;

/** Driver events (not omp's) around that wait: its silence is no stall (`checkStall`); the end comes before the final. */
export const TAIL_WAIT_START_EVENT = "tail_wait_start";
export const TAIL_WAIT_END_EVENT = "tail_wait_end";

/**
 * Session-only omp events jabbu reads: `auto_retry_end` (an over-delay retry ends with `finalError` and no
 * `auto_retry_start`), the two `auto_compaction_*`, `todo_updated` (live task-list commits outside the `todo` tool),
 * and `notice` (omp's own spend warning).
 */
const FORWARDED_SESSION_EVENTS: ReadonlySet<string> = new Set(
	"auto_retry_start auto_retry_end retry_fallback_applied auto_compaction_start auto_compaction_end todo_updated notice".split(
		" ",
	),
);

export class RpcOmpDriver implements OmpSessionDriver {
	readonly #options: RpcOmpDriverOptions;
	/** The started client: commands go here. */
	#client: OmpRpcClient | undefined;
	/** A start() in flight: stop() awaits it, and a second start() refuses while it runs. */
	#starting: Promise<void> | undefined;
	/** The client whose child is (or was last) running: its exit and stream reports count until `stop()` ends. */
	#active: OmpRpcClient | undefined;
	#stopping = false;
	#adopted = false;
	/** The stop() in flight: a re-entering stop() awaits it instead of returning. */
	#stopPromise: Promise<void> | undefined;
	/** The live child exited: a `#finalize` read that fails then is a dead session, not a slow one. */
	#exited = false;
	/** Set when the stream broke the RPC protocol; a settlement read then fails at once instead of waiting. */
	#protocolError: string | undefined;
	/** The real exit of a broken child seen while a final was still being read: the report to send instead of a blank one. */
	#heldExit: RpcExit | undefined;
	/** True after a fresh `openSession()` (`resumed: false`) until materialized on disk or replaced. */
	#freshUnpersisted = false;
	readonly #finalListeners = new Set<(final: OmpFinal) => void>();
	readonly #eventListeners = new Set<(event: OmpEvent) => void>();
	readonly #exitListeners = new Set<(info: OmpExitInfo) => void>();
	readonly #admitted = new Set<string>();
	/** Ends of prompts whose `prompt()` has not resolved yet, delivered on admission so onFinal never precedes it. */
	readonly #early = new Map<string, () => void>();
	/** Prompts in flight: only while one runs may an end be buffered in #early (a late frame after a rejection is dropped). */
	#prompting = 0;
	/** opRefs whose final is being read: a steer in that window would start an orphan omp run. */
	readonly #finalizing = new Set<string>();
	/** Last leafId this driver saw from a `leafId()` read; seed for the delta read in `leafIdViaCursor`. */
	readonly #leafCursor: { since?: string } = {};
	/** Unsettled completion coordinator: optional early foreground reply probe or tail wait polling. */
	readonly #unsettled = new UnsettledTurnCoordinator();
	readonly #idle = new IdleVersion();
	readonly #abortedEnd = new TurnEndWaiters();
	#tap: ExtensionUiTap | undefined;
	readonly #compacting: { current?: Promise<OmpCompactResult> } = {};
	#unsubscribers: Array<() => void> = [];

	constructor(options: RpcOmpDriverOptions) {
		this.#options = options;
	}

	/** Pid of the live child (for leftover-process checks); undefined when not running. */
	get pid(): number | undefined {
		return this.#active?.pid;
	}

	/** The last start took over a child that was already up (`claimStandby`) instead of starting one. */
	get adopted(): boolean {
		return this.#adopted;
	}

	async start(): Promise<void> {
		if (this.#client || this.#starting) throw new OmpDriverError("already_started", "driver already started");
		this.#stopping = false;
		const starting = this.#startInner();
		this.#starting = starting;
		await starting.finally(() => (this.#starting = undefined));
	}

	async #startInner(): Promise<void> {
		const options = this.#options;
		const env = buildChildEnv(options.env, options.baseEnv);
		const problem = await checkOmpRuntime(options.ompExecutable, env);
		if (problem) throw new OmpDriverError(problem.code, problem.message);
		for (const dir of [options.cwd, options.sessionDir]) mkdirSync(resolve(dir), { recursive: true });
		const dialogs = options.answerDialog !== undefined;

		// No `#stopping = false` here: start() cleared it, and a stop() issued during the runtime check above must survive.
		this.#exited = false;
		this.#protocolError = undefined;
		this.#heldExit = undefined;
		// No await from here to `onExit`: a claimed child that dies in between would go unnoticed.
		const claimed = options.claimStandby?.();
		this.#adopted = claimed !== undefined;
		const client: OmpRpcClient =
			claimed ??
			new OmpRpcClient({
				executable: options.ompExecutable,
				// omp builds the `ask` tool only for a UI session; a child whose dialogs reach the owner runs `rpc-ui`.
				args: buildRpcArgs(options, dialogs),
				cwd: options.cwd,
				env,
				...(options.spawn === undefined ? {} : { spawn: options.spawn }),
			});
		client.observe({
			onExtensionError: options.onExtensionError,
			// A stdout line that is not one JSON object is skipped by the client; it is only logged.
			onUnreadable: (line) => {
				if (this.#active === client)
					this.#options.log?.warn("omp_stream_unreadable", { line: line.slice(0, 120), prompts: this.#admitted.size });
			},
			onMalformedToolCall: (frame) => {
				if (this.#active === client) this.#options.log?.warn("omp_tool_call_malformed", { frame });
			},
		});
		const tap = new ExtensionUiTap(
			(event) => this.#emit(event),
			(frame) => this.#writeRaw(client, frame),
			options.answerDialog,
			(id, output) => this.#onLocalCommand(client, id, output),
		);
		this.#tap = tap;
		this.#active = client;
		// Not in #unsubscribers: the exit of a child being stopped is still reported (expected: true).
		client.onExit((exit) => {
			tap.close();
			if (this.#active !== client || this.#exited) return;
			this.#abortedEnd.release(false);
			this.#unsettled.clear();
			if (this.#protocolError !== undefined && this.#finalizing.size > 0) this.#heldExit = exit;
			else this.#emitExit(exit);
		});
		this.#unsubscribers = [
			client.onFrame((frame) => tap.frame(frame)),
			client.onEvent((event) => this.#emit(event)),
			// Session events also include the agent events `onEvent` delivers, so only the session-only types pass.
			client.onSessionEvent((event) => {
				if (event.type === "goal_updated" || event.type === "loop_updated") this.#idle.note(event);
				if (FORWARDED_SESSION_EVENTS.has(event.type)) this.#emit(event);
				this.#unsettled.onEvent(event);
			}),
			client.onPromptResult((frame) => this.#onPromptResult(frame)),
			client.onProtocolError((error) => {
				if (this.#active === client) this.#onProtocolError(error);
			}),
		];
		try {
			if (claimed === undefined) await client.start();
			else if (claimed.exitError !== undefined) throw claimed.exitError;
			await client.registerHostTools(options.hostTools ?? []);
		} catch (error) {
			await client.stop();
			for (const off of this.#unsubscribers) off();
			this.#unsubscribers = [];
			if (this.#active === client) this.#active = undefined;
			throw toDriverError(error);
		}
		if (this.#stopping) {
			// stop() was called during start: tear the child down instead of publishing it.
			for (const off of this.#unsubscribers) off();
			this.#unsubscribers = [];
			if (this.#active === client) this.#active = undefined;
			await client.stop();
			return;
		}
		this.#client = client;
		// `ask` is a dialog only when someone answers it; else explicit false, so a default change cannot enable one.
		this.#writeRaw(client, askDialogFrame(dialogs));
	}

	#emit(event: OmpEvent): void {
		this.#idle.note(event);
		for (const listener of this.#eventListeners) listener(event);
	}

	/** One frame to the child outside request tracking (dialog answers, `set_ask_dialog`). */
	#writeRaw(client: OmpRpcClient, frame: Record<string, unknown>): void {
		try {
			client.write(frame);
		} catch {
			// the child is gone; its exit is reported through onExit
		}
	}

	#emitExit(exit: RpcExit): void {
		this.#exited = true;
		for (const listener of this.#exitListeners) listener({ ...exit, expected: this.#stopping });
	}

	#emitFinal(final: OmpFinal): void {
		writeOmpLastAnswer(this.#options, final); // durable before emit: all final paths, not just #finalize
		for (const listener of this.#finalListeners) listener(final);
	}

	/**
	 * The stream broke the RPC protocol (a bad `rpc_chunk` sequence) and the client is stopping the child: the running
	 * prompts can no longer get a result, so they end now with an error final and the next message starts a fresh one.
	 */
	#onProtocolError(error: RpcProtocolError): void {
		this.#protocolError = `omp stream broken: ${error.message}`;
		this.#unsettled.clear();
		const opRefs = [...this.#admitted];
		this.#options.log?.warn("omp_stream_protocol_error", { error: error.message, prompts: opRefs.length });
		this.#admitted.clear();
		this.#early.clear();
		this.#abortedEnd.release(false);
		for (const opRef of opRefs)
			this.#emitFinal({ opRef, status: "error", text: "", error: `omp stream broken: ${error.message}` });
		if (this.#finalizing.size > 0) {
			void this.stop().catch((e: unknown) => this.#options.log?.warn("omp_stop_failed", { error: String(e) }));
		} else {
			this.#stopBrokenChild();
		}
	}

	/**
	 * Tears down a wedged or protocol-broken child and notifies exit listeners so Mailbox detaches before draining.
	 * A child still alive is reported at once with blank figures; its real exit is logged when it comes.
	 */
	#stopBrokenChild(): void {
		const client = this.#active;
		void this.stop().catch((e: unknown) => this.#options.log?.warn("omp_stop_failed", { error: String(e) }));
		if (this.#exited) return;
		if (this.#heldExit !== undefined) {
			this.#emitExit(this.#heldExit);
			return;
		}
		// The listeners have detached by the time the child ends, so the driver writes that report itself.
		client?.onExit((exit) => {
			const { stderr, ...figures } = exit;
			this.#options.log?.warn("omp_exit", {
				...figures,
				expected: true,
				...(stderr === "" ? {} : { stderr: headTailReason(redact(stderr)) }),
			});
		});
		this.#emitExit({
			code: null,
			signal: null,
			stderr: "",
			uptimeMs: 0,
			readBytes: 0,
			maxFrame: 0,
			sinceLastMs: 0,
		});
	}

	#onPromptResult(frame: PromptResultFrame): void {
		const id = frame.id;
		if (id === undefined) return;
		const tailDue = frame.status === "completed" && frame.sessionSettled === false && !this.#abortedEnd.waiting;
		if (tailDue && !this.#unsettled.active) {
			if (this.#admitted.has(id)) this.#onUnsettledComplete(id);
			else if (this.#prompting > 0) {
				this.#options.log?.warn("prompt_result_unadmitted", { opRef: id });
				this.#early.set(id, () => this.#onUnsettledComplete(id, true));
			}
			return;
		}
		this.#endTurn(id, frame);
	}

	/** `early`: the caller of `prompt()` does not hold the turn yet. */
	#onUnsettledComplete(opRef: string, early = false): void {
		const client = this.#client;
		if (client === undefined) return;
		const hooks: UnsettledHooks = {
			isStopped: () => this.#stopping || this.#client !== client,
			log: this.#options.log,
			getState: async () => stateOf(await client.getState()),
			isHoldOpen: () =>
				this.#tap?.open === true
					? "tail_wait_dialog_open"
					: this.#client?.hasActiveToolCall === true
						? "tail_wait_host_tool_open"
						: undefined,
			holdForWork: this.#options.tailHold ?? true,
			now: this.#options.now ?? Date.now,
			tailWaitMs: this.#options.tailWaitMs ?? TAIL_WAIT_MS,
			tailPollMs: this.#options.tailPollMs ?? TAIL_POLL_MS,
			startEvent: TAIL_WAIT_START_EVENT,
			endEvent: TAIL_WAIT_END_EVENT,
			emitEvent: (event) => this.#emit(event),
			endTurn: (id, end) => this.#endTurn(id, end),
		};
		this.#unsettled.start(opRef, hooks, early);
	}

	/** The final of `opRef` now, or on admission when `prompt()` has not resolved yet. */
	#endTurn(opRef: string, end: TurnEnd): void {
		if (this.#unsettled.has(opRef)) this.#unsettled.clear();
		const deliver = () => void this.#finalize(opRef, end);
		if (this.#admitted.has(opRef)) deliver();
		else if (this.#prompting > 0) this.#early.set(opRef, deliver);
	}

	/** Drops a wait from active admission/early maps on abort. */
	#dropWait = (opRef: string): void => {
		this.#admitted.delete(opRef);
		this.#early.delete(opRef);
	};

	/**
	 * A prompt omp ran as a local slash command: no `prompt_result` will come, so it ends here, completed with the
	 * command's output. The last assistant text is not read — it is the previous turn's answer.
	 */
	#onLocalCommand(client: OmpRpcClient, id: string, output: string): void {
		if (this.#active !== client) return; // a stale tap's command belongs to a previous child
		const deliver = () => {
			this.#admitted.delete(id);
			this.#deliverFinal({ opRef: id, status: "completed", text: output });
		};
		if (this.#admitted.has(id)) deliver();
		else if (this.#prompting > 0) this.#early.set(id, deliver);
	}

	#settlementReadOpts(opRef: string, client: OmpRpcClient) {
		return {
			opRef,
			readText: (timeoutMs?: number) => client.getLastAssistantText(timeoutMs),
			protocolError: () => this.#protocolError,
			isExited: () => this.#exited,
			isStopped: () => this.#stopping || this.#client !== client,
			retryDelaysMs: this.#options.settlementRetryDelaysMs,
			wait: this.#options.settlementWait,
			log: this.#options.log,
		};
	}

	async #finalize(opRef: string, frame: TurnEnd): Promise<void> {
		this.#finalizing.add(opRef);
		let final: OmpFinal = { opRef, status: frame.status, text: "" };
		let fatalSettlement = false;
		if (frame.error) {
			final.error =
				frame.error.code === "cost_cap" && !frame.error.message.startsWith(COST_CAP_STOP_PREFIX)
					? `${COST_CAP_STOP_PREFIX}${frame.error.message}`
					: frame.error.message;
		}
		try {
			this.#admitted.delete(opRef);
			if (frame.status === "completed" && this.#client) {
				fatalSettlement = await applySettlementTextRead(final, this.#settlementReadOpts(opRef, this.#client));
			}
		} catch (error) {
			final = { opRef, status: "error", text: "", error: error instanceof Error ? error.message : String(error) };
		} finally {
			this.#finalizing.delete(opRef);
		}
		this.#deliverFinal(final, fatalSettlement);
	}

	#deliverFinal(final: OmpFinal, fatalSettlement = false): void {
		const deliver = () => {
			this.#emitFinal(final);
			if (fatalSettlement) this.#stopBrokenChild();
		};
		const ended = this.#admitted.size === 0 && this.#finalizing.size === 0;
		// The aborting caller settles the turn itself once `abort` resolves: it goes first, as when the end came later.
		if (ended && this.#abortedEnd.release(true)) setImmediate(deliver);
		else deliver();
	}

	#sessionPath = (f: string): string => resolve(f);
	#require(): OmpRpcClient {
		if (!this.#client) throw new OmpDriverError("not_started", "driver not started");
		return this.#client;
	}

	async #call<T>(run: (client: OmpRpcClient) => Promise<T>): Promise<T> {
		try {
			return await run(this.#require());
		} catch (error) {
			throw toDriverError(error);
		}
	}

	async prompt(text: string): Promise<string> {
		// One turn at a time (ACP driver, fake): a second prompt's finally would wipe the first turn's buffered end.
		// Admission alone is not the turn: an admitted turn still runs until its final (or tail wait) ends.
		const busy = this.#prompting > 0 || this.#admitted.size > 0 || this.#finalizing.size > 0;
		if (busy || this.#unsettled.active) throw new OmpDriverError("rpc_error", "a turn is already running");
		this.#prompting += 1;
		this.#tap?.beginPrompt();
		try {
			const opRef = await this.#call((client) => client.prompt(text));
			this.#admitted.add(opRef);
			const early = this.#early.get(opRef);
			this.#early.delete(opRef);
			early?.();
			return opRef;
		} finally {
			this.#tap?.endPrompt();
			this.#prompting -= 1;
			this.#early.clear(); // Never admitted, or a stale entry for an ended turn: no admission will ever consume it.
		}
	}

	steer = async (text: string): Promise<void> => {
		if (this.#finalizing.size > 0) throw new OmpDriverError("rpc_error", "steer rejected: final pending");
		await this.#call((c) => c.steer(text));
	};

	async abort(): Promise<void> {
		this.#unsettled.clear(this.#dropWait);
		await this.#call((client) => client.abort());
		await this.#awaitAbortedEnd();
	}

	async abortAndClearQueue(): Promise<void> {
		this.#unsettled.clear(this.#dropWait);
		// The withdrawn queue is dropped: those messages are ledger rows of the stopped turn, settled with it.
		await this.#call((client) => client.abortAndRestoreQueue());
		await this.#awaitAbortedEnd();
	}

	/**
	 * An accepted abort must still end the turn (`prompt_result`): until then no further prompt is taken. Throws when
	 * that does not come, so the caller stops the child.
	 */
	async #awaitAbortedEnd(): Promise<void> {
		// A result that raced the abort may have started a tail wait: the abort ends that too.
		this.#unsettled.clear(this.#dropWait);
		if (this.#admitted.size === 0 && this.#finalizing.size === 0) return;
		const graceMs = this.#options.abortGraceMs ?? ABORT_END_GRACE_MS;
		if (this.#exited || this.#stopping || !(await this.#abortedEnd.wait(graceMs)))
			throw new OmpDriverError("request_timeout", "omp accepted the abort but the turn did not end");
	}

	async #resetSession<T extends { cancelled: boolean }>(run: (client: OmpRpcClient) => Promise<T>): Promise<T> {
		const result = await this.#call(run);
		if (!result.cancelled) this.#freshUnpersisted = false;
		return result;
	}

	newSession = (): Promise<{ cancelled: boolean }> => this.#resetSession((c) => c.newSession());

	async openSession(): Promise<OmpOpenResult> {
		const result = await this.#call((client) => client.openSession(this.#sessionPath(this.#options.sessionDir)));
		this.#freshUnpersisted = !result.resumed;
		return { resumed: result.resumed, sessionId: result.sessionId };
	}

	async ensureSessionOnDisk(): Promise<string | undefined> {
		if (!this.#freshUnpersisted) return undefined;
		this.#freshUnpersisted = false;
		const file = await this.#call((c) => persistFreshRpcSession(c));
		if (file !== undefined) this.#leafCursor.since = undefined;
		return file;
	}

	state = (): Promise<OmpState> =>
		stateWithIdleVersion(() => this.#call((client) => client.getState()), this.#idle.value);

	switchSession = (f: string) => this.#resetSession((c) => c.switchSession(this.#sessionPath(f)));

	availableModels = (): Promise<string[]> =>
		cachedAvailableModels(this.#options, () => this.#call((c) => c.getAvailableModels()));

	setModel = (model: string): Promise<string> => this.#call((c) => setRpcModel(c, model, this.#options));

	/** omp 19.1+ lists the selectors (with `auto`) in `get_state`; older omp only through its separate query. */
	thinkingLevels = async (): Promise<string[]> => {
		const { thinkingLevels } = await this.#call((client) => client.getState());
		return Array.isArray(thinkingLevels) && thinkingLevels.every((level) => typeof level === "string")
			? thinkingLevels
			: this.#call((client) => client.getAvailableThinkingLevels());
	};

	availableCommands = (): Promise<OmpCommand[]> => this.#call((c) => c.getAvailableCommands());

	setThinking = (level: string): Promise<void> => this.#call((c) => c.setThinkingLevel(level));

	setTodos = (phases: TodoPhase[]): Promise<void> => this.#call((c) => c.setTodos(phases)).then(() => undefined);

	compact = (instructions?: string): Promise<OmpCompactResult> =>
		singleFlight(this.#compacting, () => this.#call((client) => client.compact(instructions)));

	// mailbox.ts reads the cursor per message/per steer; keep it a delta read instead of a whole-session one.
	leafId = (): Promise<string | null> => leafIdViaCursor((since) => this.entriesSince(since), this.#leafCursor);

	entriesSince = (since?: string): Promise<OmpEntries> => this.#call((c) => c.getEntries(since));

	onFinal = (fn: (final: OmpFinal) => void): (() => void) => listen(this.#finalListeners, fn);
	onEvent = (fn: (event: OmpEvent) => void): (() => void) => listen(this.#eventListeners, fn);
	onExit = (fn: (info: OmpExitInfo) => void): (() => void) => listen(this.#exitListeners, fn);

	/** Ends the child. Single-flighted: a re-entering stop() awaits the in-flight one instead of returning while it runs. */
	stop(): Promise<void> {
		this.#stopPromise ??= this.#stopInner().finally(() => {
			this.#stopPromise = undefined;
		});
		return this.#stopPromise;
	}

	async #stopInner(): Promise<void> {
		this.#stopping = true;
		this.#freshUnpersisted = false;
		this.#compacting.current = undefined;
		this.#abortedEnd.release(false);
		await this.#starting?.catch(() => undefined);
		const client = this.#client;
		if (!client) return;
		this.#client = undefined;
		try {
			this.#unsettled.clear();
			for (const off of this.#unsubscribers) off();
			this.#unsubscribers = [];
			await client.stop();
		} finally {
			this.#admitted.clear();
			this.#early.clear();
			if (this.#active === client) this.#active = undefined;
		}
	}
}
