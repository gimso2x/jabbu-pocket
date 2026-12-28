import { isProtectedPgid } from "../core/terminate-tree";
import { redactThenClip } from "../redact";
import { type OmpCommand, OmpDriverError, type OmpEntries, type OmpEvent, type TodoPhase } from "./driver";
import {
	exitMessage,
	type RpcChild,
	type RpcExit,
	type RpcSpawnOptions,
	redactTail,
	STDERR_REPORT_CHARS,
	spawnProcessGroup,
	stdoutLastOf,
} from "./rpc-child";
import {
	asResponse,
	errorText,
	normalizeToolResult,
	promptResultOf,
	type Response,
	unknownToolParam,
} from "./rpc-frames";
import {
	MAX_RPC_FRAME_BYTES,
	MAX_RPC_REASSEMBLED_BYTES,
	parseObject,
	RPC_CHUNK_PAYLOAD_BYTES,
	RpcChunkAssembler,
	RpcProtocolError,
	readLines,
} from "./rpc-stream";
import { isRecord } from "./type-guards";

export {
	MAX_RPC_FRAME_BYTES,
	MAX_RPC_REASSEMBLED_BYTES,
	parseObject,
	RPC_CHUNK_PAYLOAD_BYTES,
	RpcChunkAssembler,
	RpcProtocolError,
	readLines,
};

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

const COMPLETED_TOOL_CALLS_MAX = 100;

/** Agent events (`onEvent`); the session listener hears these too. */
const AGENT_EVENT_TYPES: ReadonlySet<string> = new Set(
	"agent_start agent_end turn_start turn_end message_start message_update message_end tool_execution_start tool_execution_update tool_stream_update tool_execution_end".split(
		" ",
	),
);

/** Session-level events (`onSessionEvent`), on top of the agent events. */
const SESSION_EVENT_TYPES: ReadonlySet<string> = new Set([
	...AGENT_EVENT_TYPES,
	..."auto_compaction_start auto_compaction_end manual_compaction_start manual_compaction_end auto_retry_start auto_retry_end cache_warming_start cache_warming_end retry_fallback_applied retry_fallback_succeeded ttsr_triggered todo_reminder todo_auto_clear todo_updated irc_message notice thinking_level_changed model_changed goal_updated loop_updated queue_update".split(
		" ",
	),
	// The session is done: the run ended and nothing is live, queued or scheduled (once per stretch of activity).
	"session_settled",
]);

/** The fields of a response's `data` this process reads, each with what it accepts. */
type DataShape = Record<string, (value: unknown) => boolean>;

const isString = (value: unknown): boolean => typeof value === "string";
const isNumber = (value: unknown): boolean => typeof value === "number";
const isBoolean = (value: unknown): boolean => typeof value === "boolean";
const listOf =
	(item: (value: unknown) => boolean) =>
	(value: unknown): boolean =>
		Array.isArray(value) && value.every(item);
const isModel = (value: unknown): boolean => isRecord(value) && isString(value.provider) && isString(value.id);

const CANCELLED_SHAPE: DataShape = { cancelled: isBoolean };
const STATE_SHAPE: DataShape = {
	sessionId: isString,
	isStreaming: isBoolean,
	isCompacting: isBoolean,
	isSettled: isBoolean,
	queuedMessageCount: isNumber,
	messageCount: isNumber,
};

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
	error?: { message: string };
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
}

/** A tool result as omp's `AgentToolResult`; a tool may return a plain string instead. */
export interface RpcToolResult {
	content: Array<{ type: "text"; text: string }>;
	details?: unknown;
}

/** A tool this process executes for the child (`set_host_tools`). */
export interface RpcHostTool {
	name: string;
	label?: string;
	description: string;
	parameters: Record<string, unknown>;
	execute(
		params: Record<string, unknown>,
		context: {
			toolCallId: string;
			signal: AbortSignal;
			/** Streams a partial result to the child as `host_tool_update`. */
			sendUpdate(partial: string | RpcToolResult): void;
		},
	): Promise<string | RpcToolResult> | string | RpcToolResult;
}

/** Where the owner of a client hears about stdout it cannot use (`OmpRpcClient.observe`). */
export interface RpcClientObserver {
	/** Every non-blank stdout line that is not one JSON object; the line is skipped. */
	onUnreadable?: (line: string) => void;
	/** A `host_tool_call` frame too malformed to answer (no usable `id`), as truncated JSON; nothing is sent for it. */
	onMalformedToolCall?: (frame: string) => void;
	/** An `extension_error` frame as received (its fields are unchecked). Not a session event: idle time keeps running. */
	onExtensionError?: ((frame: Record<string, unknown>) => void) | undefined;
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

/** One omp child over stdio RPC: `start()` resolves once it is ready; `stop()` ends the process group. Not restartable. */
export class OmpRpcClient {
	readonly #options: OmpRpcClientOptions;
	#observer: RpcClientObserver = {};
	#hostTools: readonly RpcHostTool[] = [];
	#child: RpcChild | undefined;
	#stopping: Promise<void> | undefined;
	/** The SIGKILL wave #onExit arms when a child dies on its own; stop() clears it. */
	#exitKill: ReturnType<typeof setTimeout> | undefined;
	#protocol2 = false;
	/** Set once the child has exited: later requests fail with it instead of waiting for an answer that cannot come. */
	#exitError: OmpDriverError | undefined;
	#requestId = 0;
	readonly #pending = new Map<
		string,
		{ command: string; resolve: (response: Response) => void; reject: (error: Error) => void }
	>();
	readonly #toolCalls = new Map<string, AbortController>();
	/** Results of recently completed host tool calls, by frame id: a re-delivered call replays its result. */
	readonly #completedToolCalls = new Map<string, { result: RpcToolResult; isError?: boolean }>();
	readonly #frameListeners = new Set<(frame: Record<string, unknown>) => void>();
	readonly #eventListeners = new Set<(event: OmpEvent) => void>();
	readonly #sessionListeners = new Set<(event: OmpEvent) => void>();
	readonly #promptResultListeners = new Set<(frame: PromptResultFrame) => void>();
	readonly #exitListeners = new Set<(exit: RpcExit) => void>();
	/** Spawn time and stdout read so far (exit report): last line, total bytes, biggest line, time of the last one. */
	#spawnedAt = 0;
	#lastLine: string | undefined;
	#readBytes = 0;
	#maxFrame = 0;
	#lastAt = 0;
	readonly #protocolErrorListeners = new Set<(error: RpcProtocolError) => void>();
	#ready: PromiseWithResolvers<Record<string, unknown>> | undefined;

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

	/** Replaces who hears about unusable stdout: a client handed on (`OmpStandby`) reports to its new owner. */
	observe(observer: RpcClientObserver): void {
		this.#observer = observer;
	}

	/** A host tool call is waiting on this process (e.g. an owner approval card) and has not been cancelled. */
	get hasActiveToolCall(): boolean {
		for (const controller of this.#toolCalls.values()) {
			if (!controller.signal.aborted) return true;
		}
		return false;
	}

	async start(): Promise<void> {
		if (this.#child) throw new OmpDriverError("already_started", "rpc client already started");
		const options = this.#options;
		const spawn = options.spawn ?? spawnProcessGroup;
		const child = spawn([options.executable, ...options.args], { cwd: options.cwd, env: options.env });
		this.#spawnedAt = Date.now();
		this.#child = child;
		const ready = Promise.withResolvers<Record<string, unknown>>();
		this.#ready = ready;
		void child.exited.then(
			(code) => this.#onExit(child, code),
			() => this.#onExit(child, null),
		);
		void this.#read(child);
		const timer = setTimeout(
			() =>
				ready.reject(
					new OmpDriverError(
						"not_started",
						`omp did not become ready within ${READY_TIMEOUT_MS / 1000}s: ${redactTail(child.stderr(), STDERR_REPORT_CHARS)}`,
					),
				),
			READY_TIMEOUT_MS,
		);
		try {
			const frame = await ready.promise;
			if (
				!Array.isArray(frame.supportedProtocolVersions) ||
				!frame.supportedProtocolVersions.includes(2) ||
				frame.maxFrameBytes !== MAX_RPC_FRAME_BYTES ||
				frame.maxReassembledFrameBytes !== MAX_RPC_REASSEMBLED_BYTES
			) {
				throw new OmpDriverError(
					"omp_rpc_unsupported",
					`omp at ${options.executable} does not offer RPC protocol 2 (ready: ${redactThenClip(JSON.stringify(frame), 200)})`,
				);
			}
			// Chunks are legal from the moment the request is out: omp switches before writing its answer.
			this.#protocol2 = true;
			const negotiated = this.#data<{ protocolVersion?: unknown }>(
				await this.#request({ type: "negotiate_protocol", protocolVersion: 2 }),
				{},
			);
			if (negotiated.protocolVersion !== 2) {
				throw new OmpDriverError("omp_rpc_unsupported", "omp refused RPC protocol 2");
			}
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
		const seen = new Set<string>();
		const definitions = tools.map(({ name, label, description, parameters }) => {
			if (seen.has(name)) throw new Error(`host tool "${name}" is registered twice`);
			seen.add(name);
			if (!isRecord(parameters)) throw new Error(`host tool "${name}" declares no parameters record`);
			if (parameters.additionalProperties === false && !isRecord(parameters.properties))
				throw new Error(`host tool "${name}" forbids extra parameters but declares no properties record`);
			return { name, label, description, parameters };
		});
		this.#hostTools = tools;
		this.#data(await this.#request({ type: "set_host_tools", tools: definitions }));
	}

	/** Ends the process group (SIGTERM, SIGKILL after the grace) and rejects what still waits. Idempotent. */
	stop(): Promise<void> {
		const child = this.#child;
		if (!child) return Promise.resolve();
		this.#stopping ??= (async () => {
			clearTimeout(this.#exitKill);
			this.#exitKill = undefined;
			this.#rejectAll(new Error("rpc client stopped"));
			child.signal("SIGTERM");
			const kill = setTimeout(() => child.signal("SIGKILL"), this.#options.terminationGraceMs ?? TERMINATION_GRACE_MS);
			await child.exited.catch(() => null);
			clearTimeout(kill);
			// The group may be gone (pgid reused): only signal stragglers while it is still there.
			if (!isProtectedPgid(child.pid)) {
				try {
					process.kill(-child.pid, 0);
					child.signal("SIGKILL");
				} catch {
					// ESRCH: the group is gone; EPERM: not ours to signal — either way the kill wave is a no-op.
				}
			}
		})();
		return this.#stopping;
	}

	#onExit(child: RpcChild, code: number | null): void {
		const signal = child.signalCode?.() ?? null;
		const stdoutLast = stdoutLastOf(this.#lastLine);
		const exit: RpcExit = {
			code,
			signal,
			uptimeMs: Date.now() - this.#spawnedAt,
			stderr: child.stderr(),
			readBytes: this.#readBytes,
			maxFrame: this.#maxFrame,
			sinceLastMs: Date.now() - (this.#lastAt || this.#spawnedAt),
		};
		if (stdoutLast !== undefined) exit.stdoutLast = stdoutLast;
		this.#ready?.reject(new OmpDriverError("not_started", exitMessage(exit, " before ready")));
		const message = exitMessage(exit);
		this.#exitError = new OmpDriverError("not_started", message);
		this.#rejectAll(new Error(message));
		if (this.#stopping === undefined) {
			// Died on its own: what it started would outlive it, so the group is ended the way stop() ends it.
			child.signal("SIGTERM");
			clearTimeout(this.#exitKill);
			this.#exitKill = setTimeout(
				() => child.signal("SIGKILL"),
				this.#options.terminationGraceMs ?? TERMINATION_GRACE_MS,
			);
		}
		for (const listener of this.#exitListeners) listener(exit);
	}

	#rejectAll(error: Error): void {
		const reason =
			error instanceof OmpDriverError ? error : new OmpDriverError("rpc_error", error.message, { cause: error });
		for (const request of this.#pending.values()) request.reject(reason);
		this.#pending.clear();
		for (const controller of this.#toolCalls.values()) controller.abort(reason);
		this.#toolCalls.clear();
	}

	async #read(child: RpcChild): Promise<void> {
		const chunks = new RpcChunkAssembler();
		try {
			for await (const line of readLines(child.stdout)) {
				if (line.trim() === "") continue;
				if (this.#exitError !== undefined) return;
				this.#lastLine = line;
				this.#readBytes += line.length;
				this.#maxFrame = Math.max(this.#maxFrame, line.length);
				this.#lastAt = Date.now();
				const value = parseObject(line);
				if (value === undefined) {
					this.#observer.onUnreadable?.(line);
					continue;
				}
				if (this.#ready !== undefined && value.type === "ready") {
					this.#ready.resolve(value);
					continue;
				}
				if (value.type === "rpc_chunk" && !this.#protocol2)
					throw new RpcProtocolError("rpc_chunk before protocol 2 was negotiated");
				const frame = chunks.push(value);
				if (frame !== undefined) this.#dispatch(frame);
			}
			if (await this.#outlivesStdout(child)) throw new RpcProtocolError("stdout closed while omp is still running");
		} catch (error) {
			if (this.#child !== child || this.#stopping !== undefined) return;
			const broken = error instanceof RpcProtocolError ? error : new RpcProtocolError(`stdout: ${errorText(error)}`);
			this.#ready?.reject(new OmpDriverError("not_started", `${broken.message} (before ready)`, { cause: broken }));
			for (const listener of this.#protocolErrorListeners) listener(broken);
			void this.stop();
		}
	}

	/** An exiting child ends stdout just before `exited` resolves; that exit is reported by `#onExit`, not here. */
	async #outlivesStdout(child: RpcChild): Promise<boolean> {
		const grace = Promise.withResolvers<boolean>();
		const timer = setTimeout(() => grace.resolve(true), this.#options.eofGraceMs ?? EOF_EXIT_GRACE_MS);
		const exited = child.exited.then(
			() => false,
			() => false,
		);
		try {
			return await Promise.race([exited, grace.promise]);
		} finally {
			clearTimeout(timer);
		}
	}

	#dispatch(frame: Record<string, unknown>): void {
		for (const listener of this.#frameListeners) listener(frame);
		const response = asResponse(frame);
		if (response !== undefined) {
			if (response.id !== undefined) {
				this.#pending.get(response.id)?.resolve(response);
				this.#pending.delete(response.id);
			}
			return;
		}
		if (frame.type === "response" && typeof frame.id === "string") {
			// The answer to a waiting command, but unreadable: waiting out the deadline could not improve it. Whether omp
			// took a prompt stays unknown, which is what a timeout means to the caller (never sent again).
			const waiting = this.#pending.get(frame.id);
			const code = waiting?.command === "prompt" ? "request_timeout" : "rpc_error";
			waiting?.reject(new OmpDriverError(code, "omp sent an invalid response"));
			this.#pending.delete(frame.id);
			return;
		}
		switch (frame.type) {
			case "host_tool_call":
				void this.#hostToolCall(frame);
				return;
			case "host_tool_cancel":
				if (typeof frame.targetId === "string") this.#toolCalls.get(frame.targetId)?.abort();
				return;
			case "prompt_result":
				if (typeof frame.agentInvoked !== "boolean") return;
				for (const listener of this.#promptResultListeners) listener(promptResultOf(frame));
				return;
			case "extension_error":
				this.#observer.onExtensionError?.(frame);
				return;
		}
		if (typeof frame.type !== "string" || !SESSION_EVENT_TYPES.has(frame.type)) return;
		const event = frame as OmpEvent;
		for (const listener of this.#sessionListeners) listener(event);
		if (AGENT_EVENT_TYPES.has(frame.type)) for (const listener of this.#eventListeners) listener(event);
	}

	async #hostToolCall(frame: Record<string, unknown>): Promise<void> {
		const { id, toolCallId, toolName } = frame;
		const args = frame.arguments;
		if (typeof id !== "string" || typeof toolCallId !== "string" || typeof toolName !== "string" || !isRecord(args)) {
			// Answered when it can still be addressed by `id`; else silent (listeners saw it) and the hook logs it.
			const reason =
				typeof toolCallId !== "string" ? "toolCallId" : typeof toolName !== "string" ? "toolName" : "arguments";
			if (typeof id === "string") this.#toolError(id, `malformed host_tool_call: ${reason} has the wrong type`);
			else this.#observer.onMalformedToolCall?.(redactThenClip(JSON.stringify(frame), 200));
			return;
		}
		// A re-delivered frame replays the stored result; a duplicate still in flight is ignored.
		if (this.#completedToolCalls.has(id)) {
			this.#writeQuiet({ type: "host_tool_result", id, ...this.#completedToolCalls.get(id) });
			return;
		}
		if (this.#toolCalls.has(id)) return;
		const tool = this.#hostTools.find((candidate) => candidate.name === toolName);
		if (tool === undefined) {
			this.#toolError(id, `Host tool "${toolName}" is not registered`);
			return;
		}
		// Enforce the schema's `additionalProperties: false` here: a typo'd key is refused by name, not dropped.
		const unknownParam = unknownToolParam(tool, args);
		if (unknownParam !== undefined) {
			this.#toolError(id, `unknown parameter "${unknownParam}" for host tool "${toolName}"`);
			return;
		}
		const controller = new AbortController();
		this.#toolCalls.set(id, controller);
		const sendUpdate = (partial: string | RpcToolResult): void => {
			if (controller.signal.aborted) return;
			this.#writeQuiet({ type: "host_tool_update", id, partialResult: normalizeToolResult(partial) });
		};
		try {
			const result = await tool.execute(args, { toolCallId, signal: controller.signal, sendUpdate });
			if (controller.signal.aborted) return;
			const normalized = normalizeToolResult(result);
			this.#rememberToolCall(id, normalized);
			this.#writeQuiet({ type: "host_tool_result", id, result: normalized });
		} catch (error) {
			if (controller.signal.aborted) return;
			this.#toolError(id, errorText(error));
		} finally {
			this.#toolCalls.delete(id);
		}
	}

	/** One frame to the child outside request tracking (dialog answers, tool results). */
	write(frame: Record<string, unknown>): void {
		if (!this.#child) throw new OmpDriverError("not_started", "rpc client not started");
		this.#child.write(`${JSON.stringify(frame)}\n`);
	}

	/** `write` for frames whose loss only matters through the child's exit, which is reported on its own. */
	#writeQuiet(frame: Record<string, unknown>): void {
		try {
			this.write(frame);
		} catch {
			// the child is gone; onExit reports it
		}
	}

	/** An `isError` `host_tool_result` for `id`; the result is kept for replay. */
	#toolError(id: string, text: string): void {
		const result: RpcToolResult = { content: [{ type: "text", text }], details: {} };
		this.#rememberToolCall(id, result, true);
		this.#writeQuiet({ type: "host_tool_result", id, result, isError: true });
	}

	/** Records a finished call's result, evicting the oldest once the replay window is full. */
	#rememberToolCall(id: string, result: RpcToolResult, isError = false): void {
		this.#completedToolCalls.set(id, { result, ...(isError ? { isError: true } : {}) });
		while (this.#completedToolCalls.size > COMPLETED_TOOL_CALLS_MAX)
			this.#completedToolCalls.delete(this.#completedToolCalls.keys().next().value as string);
	}

	/** One command out; `timeoutMs` overrides the client default (0: no timer, for `compact`'s slow LLM answer). */
	#request(command: Record<string, unknown> & { type: string }, timeoutMs?: number): Promise<Response> {
		if (this.#exitError) return Promise.reject(this.#exitError);
		const id = `req_${++this.#requestId}`;
		const answered = Promise.withResolvers<Response>();
		const deadlineMs = timeoutMs ?? this.#options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
		const timer =
			deadlineMs <= 0
				? undefined
				: setTimeout(() => {
						if (!this.#pending.delete(id)) return;
						const stderr = redactTail(this.stderr(), STDERR_REPORT_CHARS);
						const message = `no response to ${command.type} within ${deadlineMs / 1000}s: ${stderr}`;
						answered.reject(new OmpDriverError("request_timeout", message));
					}, deadlineMs);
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
	#data<T>(response: Response, shape?: DataShape): T {
		if (!response.success) throw new RpcCommandError(response.error ?? "", response.command, response.code);
		const { data } = response;
		if (shape && !(isRecord(data) && Object.entries(shape).every(([field, accepts]) => accepts(data[field]))))
			throw new OmpDriverError("rpc_error", `invalid ${response.command} response`);
		return data as T; // the shape each command answers with (rpc-types.ts of omp 19)
	}

	stderr = (): string => this.#child?.stderr() ?? "";

	/** Every decoded frame, before it is routed (chunked frames reassembled). */
	onFrame = (listener: (frame: Record<string, unknown>) => void): (() => void) =>
		this.#listen(this.#frameListeners, listener);

	onEvent = (listener: (event: OmpEvent) => void): (() => void) => this.#listen(this.#eventListeners, listener);

	/** Session events, agent events included. */
	onSessionEvent = (listener: (event: OmpEvent) => void): (() => void) =>
		this.#listen(this.#sessionListeners, listener);

	onPromptResult = (listener: (frame: PromptResultFrame) => void): (() => void) =>
		this.#listen(this.#promptResultListeners, listener);

	/** The child exited (on its own or through `stop()`). */
	onExit = (listener: (exit: RpcExit) => void): (() => void) => this.#listen(this.#exitListeners, listener);

	/** The stream broke the protocol; the client is stopping the child. */
	onProtocolError(listener: (error: RpcProtocolError) => void): () => void {
		return this.#listen(this.#protocolErrorListeners, listener);
	}

	#listen<T extends unknown[]>(set: Set<(...args: T) => void>, listener: (...args: T) => void): () => void {
		set.add(listener);
		return () => set.delete(listener);
	}

	/** Resolves with the request id once the prompt is admitted; its end comes as a `prompt_result` with that id. */
	async prompt(message: string): Promise<string> {
		const response = await this.#request({ type: "prompt", message });
		this.#data(response);
		return response.id ?? "";
	}

	// A refusal throws: the mailbox parks a refused steer `uncertain` and treats a refused abort as failed.
	async steer(message: string): Promise<void> {
		this.#data(await this.#request({ type: "steer", message }));
	}

	async abort(): Promise<void> {
		this.#data(await this.#request({ type: "abort" }));
	}

	async setThinkingLevel(level: string): Promise<void> {
		this.#data(await this.#request({ type: "set_thinking_level", level }));
	}

	async setFastMode(enabled: boolean): Promise<{ enabled: boolean; active: boolean }> {
		return this.#data(await this.#request({ type: "set_fast_mode", enabled }));
	}

	/** Aborts and withdraws omp's steer/follow-up queue, resolving with what was withdrawn. */
	async abortAndRestoreQueue(): Promise<unknown> {
		return this.#data(await this.#request({ type: "abort_and_restore_queue" }));
	}

	async newSession(): Promise<{ cancelled: boolean }> {
		return this.#data(await this.#request({ type: "new_session" }), CANCELLED_SHAPE);
	}

	async openSession(sessionDir: string): Promise<{ cancelled: boolean; resumed: boolean; sessionId: string }> {
		return this.#data(await this.#request({ type: "open_session", sessionDir }), {
			resumed: isBoolean,
			sessionId: isString,
		});
	}

	async switchSession(sessionPath: string): Promise<{ cancelled: boolean }> {
		return this.#data(await this.#request({ type: "switch_session", sessionPath }), CANCELLED_SHAPE);
	}

	async getState(): Promise<RpcState> {
		return this.#data(await this.#request({ type: "get_state" }), STATE_SHAPE);
	}

	async getEntries(since?: string): Promise<OmpEntries> {
		return this.#data(await this.#request({ type: "get_entries", since }), {
			entries: listOf(isRecord),
			leafId: (value) => value === null || isString(value),
		});
	}

	async getLastAssistantText(timeoutMs?: number): Promise<string | null> {
		return this.#data<{ text: string | null }>(await this.#request({ type: "get_last_assistant_text" }, timeoutMs), {
			text: (value) => value === null || isString(value),
		}).text;
	}

	async getAvailableModels(): Promise<Array<{ provider: string; id: string }>> {
		return this.#data<{ models: Array<{ provider: string; id: string }> }>(
			await this.#request({ type: "get_available_models" }),
			{ models: listOf(isModel) },
		).models;
	}

	async setModel(provider: string, modelId: string): Promise<{ provider: string; id: string }> {
		return this.#data(await this.#request({ type: "set_model", provider, modelId }), {
			provider: isString,
			id: isString,
		});
	}

	async getAvailableThinkingLevels(): Promise<string[]> {
		return this.#data<{ levels: string[] }>(await this.#request({ type: "get_available_thinking_levels" }), {
			levels: listOf(isString),
		}).levels;
	}

	async getAvailableCommands(): Promise<OmpCommand[]> {
		return this.#data<{ commands: OmpCommand[] }>(await this.#request({ type: "get_available_commands" }), {
			commands: listOf(isRecord),
		}).commands;
	}

	/** No request timeout: the answer is an LLM summary call, so waiting past 30 s is normal (see `#request`). */
	async compact(customInstructions?: string): Promise<{ summary: string; tokensBefore: number }> {
		return this.#data(await this.#request({ type: "compact", customInstructions }, 0), {
			summary: isString,
			tokensBefore: isNumber,
		});
	}

	/** Replaces the session's task list; resolves with the phases omp stored. */
	async setTodos(phases: TodoPhase[]): Promise<TodoPhase[]> {
		return this.#data<{ todoPhases: TodoPhase[] }>(await this.#request({ type: "set_todos", phases }), {
			todoPhases: Array.isArray,
		}).todoPhases;
	}
}
