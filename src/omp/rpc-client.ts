import { isProtectedPgid } from "../core/terminate-tree";
import { type OmpCommand, OmpDriverError, type OmpEntries, type OmpEvent, type TodoPhase } from "./driver";
import {
	exitMessage,
	keepTail,
	type RpcChild,
	type RpcExit,
	type RpcSpawnOptions,
	STDERR_REPORT_CHARS,
	spawnProcessGroup,
	stdoutLastOf,
} from "./rpc-child";
import {
	asResponse,
	Channel,
	errorText,
	type Frame,
	fits,
	isBoolean,
	isNumber,
	isString,
	listOf,
	MAX_RPC_FRAME_BYTES,
	MAX_RPC_REASSEMBLED_BYTES,
	oneOf,
	parseObject,
	promptResultOf,
	type Response,
	RpcChunkAssembler,
	RpcProtocolError,
	readLines,
	type Shape,
} from "./rpc-frames";
import { type RpcHostTool, RpcToolCalls } from "./rpc-tools";
import { isRecord } from "./type-guards";

export {
	MAX_RPC_FRAME_BYTES,
	MAX_RPC_REASSEMBLED_BYTES,
	RPC_CHUNK_PAYLOAD_BYTES,
	RpcChunkAssembler,
	RpcProtocolError,
	readLines,
} from "./rpc-frames";
export type { RpcHostTool } from "./rpc-tools";

/*
 * omp's stdio RPC, spoken directly: no file of the omp package is imported (types included), so an omp executable is
 * whatever `ompExecutable` names (`dist/cli.js` or the standalone binary).
 *
 * Wire (omp 19, `--mode rpc` / `rpc-ui`): one JSON object per stdout line, `ready` first. With protocol 2 (after
 * `negotiate_protocol`) a frame over 1 MiB arrives as consecutive `rpc_chunk` lines (base64 slices of its UTF-8 JSON,
 * at most 256 KiB each, 64 MiB in all). Commands carry an `id` the `response` echoes; everything else is an event or
 * a request from the child (`host_tool_call`, `host_tool_cancel`, `extension_ui_request`).
 */

const REQUEST_TIMEOUT_MS = 30_000;
const READY_TIMEOUT_MS = 30_000;
/** How long the process group gets between SIGTERM and SIGKILL. */
const TERMINATION_GRACE_MS = 15_000;
/** How long a child whose stdout ended has to exit before that counts as a broken stream. */
const EOF_EXIT_GRACE_MS = 5_000;

/** Agent events (`onEvent`); the session listener hears these too. */
const AGENT_EVENT_TYPES: ReadonlySet<unknown> = new Set(
	"agent_start agent_end turn_start turn_end message_start message_update message_end tool_execution_start tool_execution_update tool_stream_update tool_execution_end".split(
		" ",
	),
);

/** Session-level events (`onSessionEvent`), on top of the agent events. */
const SESSION_EVENT_TYPES: ReadonlySet<unknown> = new Set([
	...AGENT_EVENT_TYPES,
	..."auto_compaction_start auto_compaction_end manual_compaction_start manual_compaction_end auto_retry_start auto_retry_end cache_warming_start cache_warming_end retry_fallback_applied retry_fallback_succeeded ttsr_triggered todo_reminder todo_auto_clear todo_updated irc_message notice thinking_level_changed model_changed goal_updated loop_updated advisor_reviewing_changed paused_changed queue_update".split(
		" ",
	),
	// The session is done: the run ended and nothing is live, queued or scheduled (once per stretch of activity).
	"session_settled",
]);

/** The `ready` frame of an omp that offers protocol 2 with the limits this client reads. */
const READY: Shape = {
	supportedProtocolVersions: (versions) => Array.isArray(versions) && versions.includes(2),
	maxFrameBytes: oneOf(MAX_RPC_FRAME_BYTES),
	maxReassembledFrameBytes: oneOf(MAX_RPC_REASSEMBLED_BYTES),
};

const CANCELLED: Shape = { cancelled: isBoolean };
const STATE: Shape = {
	sessionId: isString,
	isStreaming: isBoolean,
	isCompacting: isBoolean,
	isSettled: isBoolean,
	queuedMessageCount: isNumber,
	messageCount: isNumber,
};
const orNull = (value: unknown): boolean => value === null || isString(value);
const MODEL: Shape = { provider: isString, id: isString };
const MODELS = listOf((model) => fits(model, MODEL));

/** A failed command; `code` is omp's machine-readable error code when it sent one (e.g. `unknown_since`). */
export class RpcCommandError extends Error {
	constructor(
		message: string,
		readonly command: string,
		readonly code?: string,
	) {
		super(message);
		this.name = "RpcCommandError";
	}
}

export interface PromptResultFrame {
	id?: string;
	status: "completed" | "aborted" | "error";
	error?: { message: string; code?: string };
	/** omp's settle predicate when the agent yielded: `false` means background work may still open runs (`session_settled` follows). */
	sessionSettled?: boolean;
}

export interface RpcState {
	sessionId: string;
	sessionFile?: string;
	isStreaming: boolean;
	isCompacting: boolean;
	isSettled: boolean;
	/** Background jobs or sub-agents still run after the run ended; absent on an omp that does not report it. */
	hasPendingAsyncWork?: unknown;
	queuedMessageCount: number;
	messageCount: number;
	model?: { provider?: string; id?: string };
	/** The effort omp actually runs with. */
	thinkingLevel?: string;
	/** omp 19.1+: the selector the session was set to (`auto` while auto mode picks `thinkingLevel`). */
	configuredThinkingLevel?: unknown;
	/** omp 19.1+: selectors the active model accepts (`off`, `auto`, then its efforts). */
	thinkingLevels?: unknown;
	/** `{ tokens, contextWindow, percent }`; read field by field, never trusted as typed. */
	contextUsage?: unknown;
	/** `TodoPhase[]` (`{ name, tasks: [{ content, status }] }`); read field by field, never trusted as typed. */
	todoPhases?: unknown;
	/** Current goal-mode state (`GoalModeState | null`); read field by field. */
	goal?: unknown;
	/** Current loop-mode state (`RpcLoopState | null`); read field by field. */
	loop?: unknown;
	fastModeEnabled?: unknown;
	/** omp 19.9.2+: configured advisors (`{ name, status, model?, reviewing? }[]`); read field by field. */
	advisors?: unknown;
	/** omp 19.9.2+: process-wide user pause (`set_paused`). */
	paused?: unknown;
}

/** Where the owner of a client hears about stdout it cannot use (`OmpRpcClient.observe`). */
export interface RpcClientObserver {
	/** Every non-blank stdout line that is not one JSON object; the line is skipped. */
	onUnreadable?: (line: string) => void;
	/** A `host_tool_call` frame too malformed to answer (no usable `id`), as truncated JSON; nothing is sent for it. */
	onMalformedToolCall?: (frame: string) => void;
	/** An `extension_error` frame as received (its fields are unchecked). Not a session event: idle time keeps running. */
	onExtensionError?: ((frame: Frame) => void) | undefined;
}

export interface OmpRpcClientOptions {
	/** The omp executable, started as is (`dist/cli.js` through its shebang, or the standalone binary). */
	executable: string;
	/** Arguments after the executable (`--mode rpc` …). */
	args: string[];
	cwd: string;
	/** The child's whole environment (not merged with this process's). */
	env: Record<string, string>;
	/** Process launcher (tests); default `spawnProcessGroup`. */
	spawn?: (argv: string[], options: RpcSpawnOptions) => RpcChild;
	/** Response deadline per command (tests); default 30 s. */
	requestTimeoutMs?: number;
	/** SIGTERM→SIGKILL grace (tests); default 15 s. */
	terminationGraceMs?: number;
	/** Wait for the exit after stdout ended (tests); default 5 s. */
	eofGraceMs?: number;
}

type Command = Frame & { type: string };

/** One omp child over stdio RPC: `start()` resolves once it is ready; `stop()` ends the process group. Not restartable. */
export class OmpRpcClient {
	readonly #options: OmpRpcClientOptions;
	#observer: RpcClientObserver = {};
	readonly #tools = new RpcToolCalls(
		(frame) => this.#writeQuiet(frame),
		(frame) => this.#observer.onMalformedToolCall?.(frame),
	);
	#child: RpcChild | undefined;
	#ready: PromiseWithResolvers<Frame> | undefined;
	#stopping: Promise<void> | undefined;
	/** The SIGKILL #onExit arms when a child dies on its own; stop() clears it and arms its own. */
	#kill: ReturnType<typeof setTimeout> | undefined;
	#protocol2 = false;
	/** Set once the child has exited: later requests fail with it instead of waiting for an answer that cannot come. */
	#exitError: OmpDriverError | undefined;
	#requestId = 0;
	readonly #pending = new Map<unknown, PromiseWithResolvers<Response> & { command: string }>();
	/** Spawn time and stdout read so far (exit report): last line, total length, longest line, time of the last one. */
	readonly #stdout = { spawnedAt: 0, last: undefined as string | undefined, total: 0, longest: 0, lastAt: 0 };
	readonly #frames = new Channel<Frame>();
	readonly #events = new Channel<OmpEvent>();
	readonly #sessionEvents = new Channel<OmpEvent>();
	readonly #promptResults = new Channel<PromptResultFrame>();
	readonly #exits = new Channel<RpcExit>();
	readonly #protocolErrors = new Channel<RpcProtocolError>();

	/** Every decoded frame, before it is routed (chunked frames reassembled). */
	readonly onFrame = this.#frames.on;
	readonly onEvent = this.#events.on;
	/** Session events, agent events included. */
	readonly onSessionEvent = this.#sessionEvents.on;
	readonly onPromptResult = this.#promptResults.on;
	/** The child exited (on its own or through `stop()`). */
	readonly onExit = this.#exits.on;
	/** The stream broke the protocol; the client is stopping the child. */
	readonly onProtocolError = this.#protocolErrors.on;

	constructor(options: OmpRpcClientOptions) {
		this.#options = options;
	}

	get pid(): number | undefined {
		return this.#child?.pid;
	}

	/** Set once the child has exited, by itself or through `stop()`. */
	get exitError(): OmpDriverError | undefined {
		return this.#exitError;
	}

	/** A host tool call is waiting on this process (e.g. an owner approval card) and has not been cancelled. */
	get hasActiveToolCall(): boolean {
		return this.#tools.active;
	}

	/** Replaces who hears about unusable stdout: a client handed on (`OmpStandby`) reports to its new owner. */
	observe(observer: RpcClientObserver): void {
		this.#observer = observer;
	}

	async start(): Promise<void> {
		if (this.#child) throw new OmpDriverError("already_started", "rpc client already started");
		const { executable, args, cwd, env, spawn = spawnProcessGroup } = this.#options;
		const child = spawn([executable, ...args], { cwd, env });
		this.#stdout.spawnedAt = Date.now();
		this.#child = child;
		const ready = Promise.withResolvers<Frame>();
		this.#ready = ready;
		void child.exited.then(
			(code) => this.#onExit(child, code),
			() => this.#onExit(child, null),
		);
		void this.#read(child);
		const timer = setTimeout(() => {
			const message = `omp did not become ready within ${READY_TIMEOUT_MS / 1000}s: ${this.#stderrTail()}`;
			ready.reject(new OmpDriverError("not_started", message));
		}, READY_TIMEOUT_MS);
		try {
			const frame = await ready.promise;
			if (!fits(frame, READY)) {
				const offer = JSON.stringify(frame).slice(0, 200);
				const message = `omp at ${executable} does not offer RPC protocol 2 (ready: ${offer})`;
				throw new OmpDriverError("omp_rpc_unsupported", message);
			}
			// Chunks are legal from the moment the request is out: omp switches before writing its answer.
			this.#protocol2 = true;
			const negotiated = await this.#request({ type: "negotiate_protocol", protocolVersion: 2 });
			if (this.#data<Frame>(negotiated, {}).protocolVersion !== 2)
				throw new OmpDriverError("omp_rpc_unsupported", "omp refused RPC protocol 2");
		} catch (error) {
			await this.stop();
			throw error;
		} finally {
			clearTimeout(timer);
			this.#ready = undefined;
		}
	}

	/** Hands the ready child the tools this process runs for it (`set_host_tools`; nothing is sent for none). */
	async registerHostTools(tools: readonly RpcHostTool[]): Promise<void> {
		if (tools.length === 0) return;
		this.#data(await this.#request({ type: "set_host_tools", tools: this.#tools.register(tools) }));
	}

	/** Ends the process group (SIGTERM, SIGKILL after the grace) and rejects what still waits. Idempotent. */
	stop(): Promise<void> {
		const child = this.#child;
		if (!child) return Promise.resolve();
		this.#stopping ??= this.#end(child);
		return this.#stopping;
	}

	async #end(child: RpcChild): Promise<void> {
		clearTimeout(this.#kill);
		this.#rejectAll(new Error("rpc client stopped"));
		const kill = this.#terminate(child);
		await child.exited.catch(() => null);
		clearTimeout(kill);
		if (isProtectedPgid(child.pid)) return;
		// The group may be gone (pgid reused): only signal stragglers while it is still there.
		try {
			process.kill(-child.pid, 0);
			child.signal("SIGKILL");
		} catch {
			// ESRCH: the group is gone; EPERM: not ours to signal — either way the kill wave is a no-op.
		}
	}

	#terminate(child: RpcChild): ReturnType<typeof setTimeout> {
		child.signal("SIGTERM");
		return setTimeout(() => child.signal("SIGKILL"), this.#options.terminationGraceMs ?? TERMINATION_GRACE_MS);
	}

	#onExit(child: RpcChild, code: number | null): void {
		const { spawnedAt, last, total, longest, lastAt } = this.#stdout;
		const stdoutLast = stdoutLastOf(last);
		const exit: RpcExit = {
			code,
			signal: child.signalCode?.() ?? null,
			uptimeMs: Date.now() - spawnedAt,
			stderr: child.stderr(),
			readBytes: total,
			maxFrame: longest,
			sinceLastMs: Date.now() - (lastAt || spawnedAt),
			...(stdoutLast === undefined ? {} : { stdoutLast }),
		};
		this.#ready?.reject(new OmpDriverError("not_started", exitMessage(exit, " before ready")));
		const message = exitMessage(exit);
		this.#exitError = new OmpDriverError("not_started", message);
		this.#rejectAll(new Error(message));
		// Died on its own: what it started would outlive it, so the group is ended the way stop() ends it.
		if (this.#stopping === undefined) this.#kill = this.#terminate(child);
		this.#exits.emit(exit);
	}

	#rejectAll(cause: Error): void {
		const reason = new OmpDriverError("rpc_error", cause.message, { cause });
		for (const request of this.#pending.values()) request.reject(reason);
		this.#pending.clear();
		this.#tools.abortAll(reason);
	}

	async #read(child: RpcChild): Promise<void> {
		const chunks = new RpcChunkAssembler();
		const seen = this.#stdout;
		try {
			for await (const line of readLines(child.stdout)) {
				if (line.trim() === "") continue;
				if (this.#exitError !== undefined) return;
				seen.last = line;
				seen.total += line.length;
				seen.longest = Math.max(seen.longest, line.length);
				seen.lastAt = Date.now();
				const value = parseObject(line);
				if (value === undefined) this.#observer.onUnreadable?.(line);
				else if (this.#ready !== undefined && value.type === "ready") this.#ready.resolve(value);
				else {
					if (value.type === "rpc_chunk" && !this.#protocol2)
						throw new RpcProtocolError("rpc_chunk before protocol 2 was negotiated");
					const frame = chunks.push(value);
					if (frame !== undefined) this.#dispatch(frame);
				}
			}
			if (await this.#outlivesStdout(child)) throw new RpcProtocolError("stdout closed while omp is still running");
		} catch (error) {
			if (this.#stopping !== undefined) return;
			const broken = error instanceof RpcProtocolError ? error : new RpcProtocolError(`stdout: ${errorText(error)}`);
			this.#ready?.reject(new OmpDriverError("not_started", `${broken.message} (before ready)`, { cause: broken }));
			this.#protocolErrors.emit(broken);
			void this.stop();
		}
	}

	/** An exiting child ends stdout just before `exited` resolves; that exit is reported by `#onExit`, not here. */
	async #outlivesStdout(child: RpcChild): Promise<boolean> {
		const grace = Promise.withResolvers<boolean>();
		const timer = setTimeout(grace.resolve, this.#options.eofGraceMs ?? EOF_EXIT_GRACE_MS, true);
		const ended = () => false;
		try {
			return await Promise.race([child.exited.then(ended, ended), grace.promise]);
		} finally {
			clearTimeout(timer);
		}
	}

	#dispatch(frame: Frame): void {
		this.#frames.emit(frame);
		const { type } = frame;
		if (type === "response") this.#onResponse(frame);
		else if (type === "host_tool_call") void this.#tools.call(frame);
		else if (type === "host_tool_cancel") this.#tools.cancel(frame.targetId);
		else if (type === "prompt_result") {
			if (typeof frame.agentInvoked === "boolean") this.#promptResults.emit(promptResultOf(frame));
		} else if (type === "extension_error") this.#observer.onExtensionError?.(frame);
		else if (SESSION_EVENT_TYPES.has(type)) {
			this.#sessionEvents.emit(frame as OmpEvent);
			if (AGENT_EVENT_TYPES.has(type)) this.#events.emit(frame as OmpEvent);
		}
	}

	#onResponse(frame: Frame): void {
		const waiting = this.#pending.get(frame.id);
		if (waiting === undefined) return;
		this.#pending.delete(frame.id);
		const response = asResponse(frame);
		// The answer to a waiting command, but unreadable: waiting out the deadline could not improve it. Whether omp
		// took a prompt stays unknown, which is what a timeout means to the caller (never sent again).
		const code = waiting.command === "prompt" ? "request_timeout" : "rpc_error";
		if (response !== undefined) waiting.resolve(response);
		else waiting.reject(new OmpDriverError(code, "omp sent an invalid response"));
	}

	/** One frame to the child outside request tracking (dialog answers, tool results). */
	write(frame: Frame): void {
		if (!this.#child) throw new OmpDriverError("not_started", "rpc client not started");
		this.#child.write(`${JSON.stringify(frame)}\n`);
	}

	/** `write` for frames whose loss only matters through the child's exit, which is reported on its own. */
	#writeQuiet(frame: Frame): void {
		try {
			this.write(frame);
		} catch {
			// the child is gone; onExit reports it
		}
	}

	#stderrTail(): string {
		return keepTail(this.#child?.stderr() ?? "", STDERR_REPORT_CHARS);
	}

	/** One command out; `timeoutMs` overrides the client default (0: no timer, for `compact`'s slow LLM answer). */
	#request(command: Command, timeoutMs = this.#options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS): Promise<Response> {
		if (this.#exitError) return Promise.reject(this.#exitError);
		const id = `req_${++this.#requestId}`;
		const answered = Promise.withResolvers<Response>();
		const onDeadline = () => {
			if (!this.#pending.delete(id)) return;
			const message = `no response to ${command.type} within ${timeoutMs / 1000}s: ${this.#stderrTail()}`;
			answered.reject(new OmpDriverError("request_timeout", message));
		};
		const timer = timeoutMs > 0 ? setTimeout(onDeadline, timeoutMs) : undefined;
		this.#pending.set(id, { ...answered, command: command.type });
		try {
			this.write({ ...command, id });
		} catch (error) {
			this.#pending.delete(id);
			answered.reject(error instanceof Error ? error : new Error(String(error)));
		}
		return answered.promise.finally(() => clearTimeout(timer));
	}

	/**
	 * The `data` of a successful response. With a `shape`, data that is no object or has a field the shape refuses fails
	 * the command; a command whose data is not read passes none.
	 */
	#data<T>({ success, error = "", command, code, data }: Response, shape?: Shape): T {
		if (!success) throw new RpcCommandError(error, command, code);
		if (shape && !fits(data, shape)) throw new OmpDriverError("rpc_error", `invalid ${command} response`);
		return data as T; // the shape each command answers with (rpc-types.ts of omp 19)
	}

	// Each command goes through exactly one of these three: callers of several commands see them settle in the order they
	// were sent only while every command takes the same number of promise steps.
	async #tell(command: Command): Promise<void> {
		this.#data(await this.#request(command));
	}

	async #ask<T>(command: Command, shape?: Shape, timeoutMs?: number): Promise<T> {
		return this.#data(await this.#request(command, timeoutMs), shape);
	}

	/** The one field of the answer's data the caller wants. */
	async #field<T>(command: Command, name: string, accepts: Shape[string], timeoutMs?: number): Promise<T> {
		return this.#data<Record<string, T>>(await this.#request(command, timeoutMs), { [name]: accepts })[name] as T;
	}

	/** Resolves with the request id once the prompt is admitted; its end comes as a `prompt_result` with that id. */
	prompt = async (message: string): Promise<string> => {
		const response = await this.#request({ type: "prompt", message });
		this.#data(response);
		return response.id ?? "";
	};

	// A refusal throws: the mailbox parks a refused steer `uncertain` and treats a refused abort as failed.
	steer = (message: string): Promise<void> => this.#tell({ type: "steer", message });
	abort = (): Promise<void> => this.#tell({ type: "abort" });
	/** Aborts and withdraws omp's steer/follow-up queue, resolving with what was withdrawn. */
	abortAndRestoreQueue = (): Promise<unknown> => this.#ask({ type: "abort_and_restore_queue" });
	setThinkingLevel = (level: string): Promise<void> => this.#tell({ type: "set_thinking_level", level });
	setFastMode = (enabled: boolean): Promise<{ enabled: boolean; active: boolean }> =>
		this.#ask({ type: "set_fast_mode", enabled });

	newSession = (): Promise<{ cancelled: boolean }> => this.#ask({ type: "new_session" }, CANCELLED);
	switchSession = (sessionPath: string): Promise<{ cancelled: boolean }> =>
		this.#ask({ type: "switch_session", sessionPath }, CANCELLED);
	openSession = (sessionDir: string): Promise<{ cancelled: boolean; resumed: boolean; sessionId: string }> =>
		this.#ask({ type: "open_session", sessionDir }, { resumed: isBoolean, sessionId: isString });

	getState = (): Promise<RpcState> => this.#ask({ type: "get_state" }, STATE);
	getEntries = (since?: string, options?: { before?: string; limit?: number }): Promise<OmpEntries> =>
		this.#ask(
			{
				type: "get_entries",
				since,
				...(options?.before === undefined ? {} : { before: options.before }),
				...(options?.limit === undefined ? {} : { limit: options.limit }),
			},
			{ entries: listOf(isRecord), leafId: orNull },
		);
	getLastAssistantText = (timeoutMs?: number): Promise<string | null> =>
		this.#field({ type: "get_last_assistant_text" }, "text", orNull, timeoutMs);
	getAvailableModels = (): Promise<Array<{ provider: string; id: string }>> =>
		this.#field({ type: "get_available_models" }, "models", MODELS);
	getAvailableThinkingLevels = (): Promise<string[]> =>
		this.#field({ type: "get_available_thinking_levels" }, "levels", listOf(isString));
	getAvailableCommands = (): Promise<OmpCommand[]> =>
		this.#field({ type: "get_available_commands" }, "commands", listOf(isRecord));

	setModel = (provider: string, modelId: string): Promise<{ provider: string; id: string }> =>
		this.#ask({ type: "set_model", provider, modelId }, MODEL);
	/** Replaces the session's task list; resolves with the phases omp stored. */
	setTodos = (phases: TodoPhase[]): Promise<TodoPhase[]> =>
		this.#field({ type: "set_todos", phases }, "todoPhases", Array.isArray);
	/** No request timeout: the answer is an LLM summary call, so waiting past 30 s is normal (see `#request`). */
	compact = (customInstructions?: string): Promise<{ summary: string; tokensBefore: number }> =>
		this.#ask({ type: "compact", customInstructions }, { summary: isString, tokensBefore: isNumber }, 0);
}
