import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Logger } from "../log";
import type { HostToolDef } from "../safety/host-tools";
import { writeOmpLastAnswer } from "./agy-last-answer";
import {
	type OmpCommand,
	type OmpCompactResult,
	type OmpDialogAnswerer,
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
import type { RpcChild, RpcExit, RpcSpawnOptions } from "./rpc-child";
import { OmpRpcClient, type PromptResultFrame, type RpcProtocolError } from "./rpc-client";
import { UnsettledTurnCoordinator } from "./rpc-early-reply";
import { leafIdViaCursor, listen, singleFlight, stateOf, type TurnEnd, toDriverError } from "./rpc-helpers";
import { applySettlementTextRead } from "./rpc-settle";
import { ExtensionUiTap } from "./rpc-ui-tap";
import { checkOmpRuntime } from "./runtime-check";

/**
 * Longest silence (no omp event) a turn waits after a `prompt_result` with `sessionSettled:false` before it ends
 * anyway (`tail_wait_timeout`, a normal end). Shorter than the monitor abort line `MONITOR_STALL_ABORT_MS` (20 min)
 * and the owner stall notice `STALL_NOTIFY_MS` (30 min): the wait is not counted as a stall, so it must end first.
 */
export const TAIL_WAIT_MS = 15 * 60 * 1000;

/** How often the wait asks `get_state` whether the session settled, for an omp that sends no `session_settled`. */
export const TAIL_POLL_MS = 10_000;

/**
 * Driver events (not omp's) around that wait: the turn is waiting for runs the prompt left behind, so its silence is
 * no stall (`mailbox.ts` `checkStall`); the end event comes right before the turn's final, or with an abort.
 */
export const TAIL_WAIT_START_EVENT = "tail_wait_start";
export const TAIL_WAIT_END_EVENT = "tail_wait_end";

/**
 * Session-only omp events jabbu reads. `auto_retry_end` is here because a retry whose delay exceeds
 * `retry.maxDelayMs` with no fallback ends with `finalError` and no `auto_retry_start` before it.
 */
const FORWARDED_SESSION_EVENTS: ReadonlySet<string> = new Set(
	"auto_retry_start auto_retry_end retry_fallback_applied".split(" "),
);

export interface RpcOmpDriverOptions {
	/** The omp executable (`JABBU_OMP_EXECUTABLE`): the package's `dist/cli.js` or the standalone binary. */
	ompExecutable: string;
	cwd: string;
	sessionDir: string;
	lastAnswerDir?: string;
	provider?: string;
	model?: string;
	thinking?: string;
	/** jabbu-owned `--config` overlay file, only when needed. */
	overlayConfig?: string;
	/** Extra child env, e.g. `{ OMP_WIKI_NOTE_DISABLE: "1" }`. `SLACK_`/`JABBU_` keys are rejected. */
	env?: Record<string, string>;
	extraArgs?: string[];
	/** Host tools registered with `set_host_tools` on start (executed by this process). */
	hostTools?: HostToolDef[];
	/** Parent environment source (tests); default `process.env`. */
	baseEnv?: Record<string, string | undefined>;
	/**
	 * Owner answers to omp's select/confirm/input/editor/ask dialogs (chat cards). With it the driver opts in to the
	 * `ask` dialog (`set_ask_dialog enabled:true`) and spawns `--mode rpc-ui` so omp offers the `ask` tool; without it
	 * the child stays headless `rpc` and every dialog is cancelled at once.
	 */
	answerDialog?: OmpDialogAnswerer;
	/** Silence cap of the wait for an unsettled session's runs; default `TAIL_WAIT_MS`. */
	tailWaitMs?: number;
	/** `get_state` interval during that wait; default `TAIL_POLL_MS`. */
	tailPollMs?: number;
	/** Where `omp_stream_unreadable` and `omp_tool_call_malformed` warnings go. */
	log?: Logger;
	/** Process launcher (tests: an in-memory RPC peer); default a new process group of the executable. */
	spawn?: (argv: string[], options: RpcSpawnOptions) => RpcChild;
	/** The child runs on another host (an ssh spawn): `cwd`/`sessionDir` are its paths, so no local runtime check (`--version` runs there) and no local dirs are made here. */
	remoteHost?: boolean;
	/** Remote omp probe before the spawn (remoteHost only): fails fast with `omp_executable_missing` if the remote omp is broken. */
	remoteRuntimeCheck?: () => Promise<void>;
	/** Settlement read retry delays and wait override for deterministic tests. */
	settlementRetryDelaysMs?: readonly number[];
	settlementWait?: (ms: number) => Promise<void>;
	/** Emit foreground final as soon as `prompt_result` completes with text even when `sessionSettled:false`. */
	earlyForegroundReply?: boolean | (() => boolean);
}

export class RpcOmpDriver implements OmpSessionDriver {
	readonly #options: RpcOmpDriverOptions;
	/** The started client: commands go here. */
	#client: OmpRpcClient | undefined;
	/** A start() in flight: stop() awaits it, and a second start() refuses while it runs. */
	#starting: Promise<void> | undefined;
	/** The client whose child is (or was last) running: its exit and stream reports count until `stop()` ends. */
	#active: OmpRpcClient | undefined;
	#stopping = false;
	/** The live child exited: a `#finalize` read that fails then is a dead session, not a slow one. */
	#exited = false;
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
		// A remote lane's session dir is remote, but the local cwd (the ssh child's own cwd) must exist here.
		const dirs = options.remoteHost === true ? [options.cwd] : [options.cwd, options.sessionDir];
		const problem = options.remoteHost === true ? undefined : await checkOmpRuntime(options.ompExecutable, env);
		if (problem) throw new OmpDriverError(problem.code, problem.message);
		if (options.remoteHost === true) await options.remoteRuntimeCheck?.();
		for (const dir of dirs) mkdirSync(resolve(dir), { recursive: true });
		// omp builds the `ask` tool only for a UI session; a child whose dialogs reach the owner runs `rpc-ui`.
		const args = ["--mode", options.answerDialog === undefined ? "rpc" : "rpc-ui", "--no-title"];
		if (options.provider) args.push("--provider", options.provider);
		if (options.model) args.push("--model", options.model);
		args.push("--session-dir", options.sessionDir);
		if (options.overlayConfig) args.push("--config", options.overlayConfig);
		if (options.thinking) args.push("--thinking", options.thinking);
		args.push(...(options.extraArgs ?? []));

		// No `#stopping = false` here: start() already cleared it, and a stop() issued while the runtime check above
		// awaited must survive — re-clearing it would report the deliberate teardown as an unexpected exit.
		this.#exited = false;
		const client: OmpRpcClient = new OmpRpcClient({
			executable: options.ompExecutable,
			args,
			cwd: options.cwd,
			env,
			...(options.hostTools === undefined ? {} : { hostTools: options.hostTools }),
			...(options.spawn === undefined ? {} : { spawn: options.spawn }),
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
			if (this.#active !== client) return;
			this.#unsettled.clear();
			this.#emitExit(exit);
		});
		this.#unsubscribers = [
			client.onFrame((frame) => tap.frame(frame)),
			client.onEvent((event) => this.#emit(event)),
			// Session events also include the agent events `onEvent` delivers, so only the session-only types pass.
			client.onSessionEvent((event) => {
				if (FORWARDED_SESSION_EVENTS.has(event.type)) this.#emit(event);
				this.#unsettled.onEvent(event);
			}),
			client.onPromptResult((frame) => this.#onPromptResult(frame)),
			client.onProtocolError((error) => {
				if (this.#active === client) this.#onProtocolError(error);
			}),
		];
		try {
			await client.start();
		} catch (error) {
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
		// `ask` arrives as one dialog only when someone answers it; otherwise explicit false, so a default change cannot
		// enable a dialog nobody answers.
		this.#writeRaw(client, {
			type: "set_ask_dialog",
			id: `jabbu-ask-dialog-${options.answerDialog !== undefined ? "on" : "off"}`,
			enabled: options.answerDialog !== undefined,
		});
	}

	#emit(event: OmpEvent): void {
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
		this.#unsettled.clear();
		const opRefs = [...this.#admitted];
		this.#options.log?.warn("omp_stream_protocol_error", { error: error.message, prompts: opRefs.length });
		this.#admitted.clear();
		this.#early.clear();
		for (const opRef of opRefs)
			this.#emitFinal({ opRef, status: "error", text: "", error: `omp stream broken: ${error.message}` });
		void this.stop().catch((e: unknown) => this.#options.log?.warn("omp_stop_failed", { error: String(e) }));
	}

	#onPromptResult(frame: PromptResultFrame): void {
		const id = frame.id;
		if (id === undefined) return;
		if (frame.status === "completed" && frame.sessionSettled === false && !this.#unsettled.active) {
			if (this.#admitted.has(id)) this.#onUnsettledComplete(id);
			else if (this.#prompting > 0) {
				this.#options.log?.warn("prompt_result_unadmitted", { opRef: id });
				this.#early.set(id, () => this.#onUnsettledComplete(id));
			}
			return;
		}
		this.#endTurn(id, frame);
	}

	#onUnsettledComplete(opRef: string): void {
		const client = this.#client;
		if (client === undefined) return;
		const opt = this.#options.earlyForegroundReply;
		const early = typeof opt === "function" ? opt() : opt === true;
		this.#unsettled.start(opRef, early, {
			...this.#settlementReadOpts(opRef, client),
			getState: async () => stateOf(await client.getState()),
			isAdmitted: (id) => this.#admitted.has(id),
			isHoldOpen: () =>
				this.#tap?.open === true
					? "tail_wait_dialog_open"
					: this.#client?.hasActiveToolCall === true
						? "tail_wait_host_tool_open"
						: undefined,
			tailWaitMs: this.#options.tailWaitMs ?? TAIL_WAIT_MS,
			tailPollMs: this.#options.tailPollMs ?? TAIL_POLL_MS,
			startEvent: TAIL_WAIT_START_EVENT,
			endEvent: TAIL_WAIT_END_EVENT,
			emitEvent: (event) => this.#emit(event),
			emitFinal: (id, final) => {
				this.#admitted.delete(id);
				this.#emitFinal(final);
			},
			endTurn: (id, end) => this.#endTurn(id, end),
		});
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
			this.#emitFinal({ opRef: id, status: "completed", text: output });
		};
		if (this.#admitted.has(id)) deliver();
		else if (this.#prompting > 0) this.#early.set(id, deliver);
	}

	#settlementReadOpts(opRef: string, client: OmpRpcClient) {
		return {
			opRef,
			readText: () => client.getLastAssistantText(),
			isExited: () => this.#exited,
			isStopped: () => this.#stopping || this.#client !== client,
			retryDelaysMs: this.#options.settlementRetryDelaysMs,
			wait: this.#options.settlementWait,
			log: this.#options.log,
		};
	}

	async #finalize(opRef: string, frame: TurnEnd): Promise<void> {
		this.#finalizing.add(opRef);
		try {
			this.#admitted.delete(opRef);
			const final: OmpFinal = { opRef, status: frame.status, text: "" };
			if (frame.error) final.error = frame.error.message;
			if (frame.status === "completed" && this.#client) {
				await applySettlementTextRead(final, this.#settlementReadOpts(opRef, this.#client));
			}
			this.#emitFinal(final);
		} finally {
			this.#finalizing.delete(opRef);
		}
	}

	/** A session path the remote host owns is used as-is; a local one is resolved against the local cwd. */
	#sessionPath = (f: string): string => (this.#options.remoteHost === true ? f : resolve(f));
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
		if (this.#finalizing.size > 0 || this.#unsettled.probeActive)
			throw new OmpDriverError("rpc_error", "steer rejected: final pending");
		await this.#call((c) => c.steer(text));
	};

	abort(): Promise<void> {
		this.#unsettled.clear(this.#dropWait);
		return this.#call((client) => client.abort());
	}

	async abortAndClearQueue(): Promise<void> {
		this.#unsettled.clear(this.#dropWait);
		// The withdrawn queue is dropped: those messages are ledger rows of the stopped turn, settled with it.
		await this.#call((client) => client.abortAndRestoreQueue());
	}

	newSession = (): Promise<{ cancelled: boolean }> => this.#call((c) => c.newSession());

	async openSession(): Promise<OmpOpenResult> {
		const result = await this.#call((client) => client.openSession(this.#sessionPath(this.#options.sessionDir)));
		return { resumed: result.resumed, sessionId: result.sessionId };
	}

	state = async (): Promise<OmpState> => stateOf(await this.#call((client) => client.getState()));

	switchSession = (f: string) => this.#call((c) => c.switchSession(this.#sessionPath(f)));

	availableModels = async (): Promise<string[]> =>
		(await this.#call((c) => c.getAvailableModels())).map((m) => `${m.provider}/${m.id}`);

	async setModel(model: string): Promise<string> {
		const slash = model.indexOf("/");
		if (slash <= 0 || slash === model.length - 1)
			throw new OmpDriverError("rpc_error", `model must be provider/id: ${model}`);
		const set = await this.#call((client) => client.setModel(model.slice(0, slash), model.slice(slash + 1)));
		return `${set.provider}/${set.id}`;
	}

	/** omp 19.1+ lists the selectors (with `auto`) in `get_state`; older omp only through its separate query. */
	thinkingLevels = async (): Promise<string[]> => {
		const { thinkingLevels } = await this.#call((client) => client.getState());
		return Array.isArray(thinkingLevels) && thinkingLevels.every((level) => typeof level === "string")
			? thinkingLevels
			: this.#call((client) => client.getAvailableThinkingLevels());
	};

	availableCommands = (): Promise<OmpCommand[]> => this.#call((c) => c.getAvailableCommands());

	setThinking = (level: string): Promise<void> => this.#call((c) => c.setThinkingLevel(level));

	setFastMode = (enabled: boolean): Promise<{ enabled: boolean; active: boolean }> =>
		this.#call((client) => client.setFastMode(enabled));

	setTodos = (phases: TodoPhase[]): Promise<void> => this.#call((c) => c.setTodos(phases)).then(() => undefined);

	compact = (instructions?: string): Promise<OmpCompactResult> =>
		singleFlight(this.#compacting, () => this.#call((client) => client.compact(instructions)));

	// mailbox.ts reads the cursor per message/per steer; keep it a delta read instead of a whole-session one.
	leafId = (): Promise<string | null> => leafIdViaCursor((since) => this.entriesSince(since), this.#leafCursor);

	entriesSince = (since?: string): Promise<OmpEntries> => this.#call((c) => c.getEntries(since));

	onFinal = (fn: (final: OmpFinal) => void): (() => void) => listen(this.#finalListeners, fn);
	onEvent = (fn: (event: OmpEvent) => void): (() => void) => listen(this.#eventListeners, fn);
	onExit = (fn: (info: OmpExitInfo) => void): (() => void) => listen(this.#exitListeners, fn);

	async stop(): Promise<void> {
		this.#stopping = true;
		this.#compacting.current = undefined;
		await this.#starting?.catch(() => undefined);
		const client = this.#client;
		if (!client) return;
		this.#client = undefined;
		this.#unsettled.clear();
		for (const off of this.#unsubscribers) off();
		this.#unsubscribers = [];
		await client.stop();
		// The spawn's cleanup (e.g. stopping a remote unit) runs awaited; a failing cleanup only warns.
		await client
			.cleanup()
			.catch((error: unknown) => this.#options.log?.warn("ssh_rpc_unit_stop_failed", { error: String(error) }));
		this.#admitted.clear();
		this.#early.clear();
		if (this.#active === client) this.#active = undefined;
	}
}
