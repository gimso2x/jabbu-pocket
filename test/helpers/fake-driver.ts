import {
	type OmpCommand,
	type OmpCompactResult,
	OmpDriverError,
	type OmpEntries,
	type OmpEntry,
	type OmpEvent,
	type OmpExitInfo,
	type OmpFinal,
	type OmpOpenResult,
	type OmpSessionDriver,
	type OmpState,
	type OmpTurnUsage,
	type TodoPhase,
} from "../../src/omp/driver";

export const FAKE_COMMANDS: readonly OmpCommand[] =
	"super superstack super-graph super-plan super-loop super-run super-research"
		.split(" ")
		.map((name) => ({ name, source: "extension", description: `Run the ${name} workflow` }));

/** Conversation storage shared between fake drivers, so stop/start + openSession resumes like a real sessionDir. */
export class FakeSessionStore {
	readonly sessions = new Map<string, { sessionId: string; entries: OmpEntry[]; nextId: number }>();
	/** Shared op-ref counter across drivers on this store (`<child>:req_<n>` stays unique across epoch bumps,
	 * `/new`, and resume so `(origin, op_ref)` keys never collide). */
	#prompts = 0;

	nextOpRefNumber = (): number => ++this.#prompts;

	open(dir: string, suffix?: string): { sessionId: string; entries: OmpEntry[]; nextId: number; resumed: boolean } {
		const existing = suffix === undefined ? this.sessions.get(dir) : undefined;
		if (existing) return { ...existing, resumed: true };
		// A fresh real omp session already holds entries (model_change, thinking_level_change), so leafId is never null.
		const entries: OmpEntry[] = [
			{ id: "e1", parentId: null, type: "model_change" },
			{ id: "e2", parentId: "e1", type: "thinking_level_change" },
		];
		const created = { sessionId: `fake-session-${this.sessions.size + 1}${suffix ?? ""}`, entries, nextId: 3 };
		this.sessions.set(dir, created);
		return { ...created, resumed: false };
	}
}

export interface FakeOmpDriverOptions {
	sessionDir?: string;
	store?: FakeSessionStore;
	/** Produces the assistant text for a turn from the prompt and the steer messages received during it. */
	respond?: (prompt: string, steers: readonly string[]) => string;
	/** Keep every turn running until `release()` / `abort()` so tests can steer deterministically. */
	holdTurns?: boolean;
	startError?: OmpDriverError; // make `start()` fail (e.g. `omp_executable_missing`)
	switchError?: OmpDriverError; // make `switchSession()` fail (e.g. a removed model)
	setTodosError?: OmpDriverError; // make `setTodos()` fail (broken pipe, missing op)
	/** Models `availableModels` reports and `setModel` accepts; the first is active at start. */
	models?: readonly string[];
	/** Thinking levels `thinkingLevels` reports and `setThinking` accepts; absent = off/low/medium/high. */
	thinkingLevels?: readonly string[];
	/** Commands `availableCommands` reports; absent = the seven SUPER/Superstack workflows an omp with omp-superkit offers. */
	commands?: readonly OmpCommand[];
	/** Active model at start, overriding `models[0]` — may be absent from `models`, like a session restored with a model the provider removed. */
	restoredModel?: string;
	/** Pid `state.ompPid` reports while a turn runs; absent = the driver exposes none (agy print). */
	pid?: number;
	/** Reported as `state().sessionFile` (the transcript on disk a turn's cost is read from); absent = none. */
	sessionFile?: string;
	/** Reported as `state().context` (omp `contextUsage`); absent = the driver cannot tell. */
	context?: OmpState["context"];
	fastMode?: boolean;
	fastModeSupported?: boolean;
	/** Emitted in order right after each turn starts, before `toolCalls` (omp payload shape, e.g. `auto_retry_start`). */
	events?: readonly OmpEvent[];
	/** Reported as `tool_execution_start` events right after each turn starts (omp payload shape). */
	toolCalls?: readonly { name: string; args?: unknown }[];
	/** Messages a completed turn appends instead of the single `respond` reply, e.g. stop answer -> developer todo
	 * reminder -> toolUse -> toolResult -> stop answer. `onFinal.text` is the last assistant text, like real omp. */
	script?: (prompt: string, steers: readonly string[]) => readonly FakeTurnMessage[];
	/** Like real omp, emit `{ type: "message_end", message }` for every `script` message while the turn runs: the
	 * messages are appended and emitted right after the turn's start events, before a held turn waits for `release()`
	 * (the script then sees no steers). `untilScripted()` resolves once they all went out. */
	messageEvents?: boolean;
	/** `usage` of each completed turn's final, like the agy driver reports it; absent = none (omp). */
	turnUsage?: (prompt: string) => OmpTurnUsage | undefined;
}

/** One message of a scripted turn (`FakeOmpDriverOptions.script`). */
export interface FakeTurnMessage {
	role: "assistant" | "developer" | "toolResult";
	text: string;
	/** Assistant messages only: `"stop"` ends the turn's answer, `"toolUse"` precedes a tool call. */
	stopReason?: "stop" | "toolUse";
	/** Assistant messages only: names or call specs rendered as omp `{ type: "toolCall", id, name, arguments }` blocks. */
	toolCalls?: readonly (string | { id?: string; name: string; arguments?: Record<string, unknown> })[];
	/** Tool result messages only: id of the matching tool call block. */
	toolCallId?: string;
}

export const FAKE_MODELS = ["fake/alpha", "fake/beta"] as const;
export const FAKE_THINKING_LEVELS = ["off", "low", "medium", "high"] as const;

interface ActiveTurn {
	opRef: string;
	prompt: string;
	steers: string[];
	release: () => void;
	abort: () => void;
	/** Resolved once a `messageEvents` turn emitted its scripted messages. */
	scripted: PromiseWithResolvers<void>;
}

/** Test double mirroring the real driver's observable semantics: entry ids and
 * `leafId`, `entriesSince` strictness (unknown cursor rejects with
 * `unknown_since`, never "everything"), `onFinal` strictly after `prompt`
 * resolves, one turn at a time, and process exit via `crash()`. */
export class FakeOmpDriver implements OmpSessionDriver {
	readonly #options: FakeOmpDriverOptions;
	readonly #store: FakeSessionStore;
	readonly #sessionDir: string;
	#started = false;
	#current: { sessionId: string; entries: OmpEntry[]; nextId: number } | undefined;
	#turn: ActiveTurn | undefined;
	#opCounter = 0;
	#model: string;
	#thinking = "medium";
	#fastMode: boolean;
	readonly #finalListeners = new Set<(final: OmpFinal) => void>();
	readonly #eventListeners = new Set<(event: OmpEvent) => void>();
	readonly #exitListeners = new Set<(info: OmpExitInfo) => void>();

	/** Recorded calls, for mailbox tests: "prompt:<text>", "steer:<text>", "abort", "newSession", "openSession", "setTodos". */
	readonly calls: string[] = [];
	/** Every `setTodos` payload, in order (a failed call too). */
	readonly todos: TodoPhase[][] = [];

	constructor(options: FakeOmpDriverOptions = {}) {
		this.#options = options;
		this.#store = options.store ?? new FakeSessionStore();
		this.#sessionDir = options.sessionDir ?? "fake-session-dir";
		this.#model = options.restoredModel ?? (options.models ?? FAKE_MODELS)[0] ?? "fake/alpha";
		this.#fastMode = options.fastMode ?? false;
	}

	get pid(): number | undefined {
		return this.#options.pid;
	}
	async start(): Promise<void> {
		if (this.#options.startError) throw this.#options.startError;
		if (this.#started) throw new OmpDriverError("already_started", "driver already started");
		this.#started = true;
		// Like real omp: `--session-dir` binds the newest session of the directory at startup.
		this.#store.open(this.#sessionDir);
		this.#current = this.#store.sessions.get(this.#sessionDir);
	}

	#require(): { sessionId: string; entries: OmpEntry[]; nextId: number } {
		if (!this.#started || !this.#current) throw new OmpDriverError("not_started", "driver not started");
		return this.#current;
	}

	#append(entry: Pick<OmpEntry, "type" | "message">): OmpEntry {
		const session = this.#require();
		const full: OmpEntry = { ...entry, id: `e${session.nextId++}`, parentId: session.entries.at(-1)?.id ?? null };
		session.entries.push(full);
		return full;
	}

	#emit(event: OmpEvent): void {
		for (const listener of this.#eventListeners) listener(event);
	}

	#emitFinal(final: OmpFinal): void {
		for (const listener of this.#finalListeners) listener(final);
	}

	async prompt(text: string): Promise<string> {
		this.#require();
		if (this.#turn) throw new OmpDriverError("rpc_error", "agent is already processing a prompt", { rpcCode: "busy" });
		this.calls.push(`prompt:${text}`);
		this.#opCounter += 1;
		const opRef = `fake_req_${this.#store.nextOpRefNumber()}`;
		this.#append({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
		const gate = Promise.withResolvers<"release" | "abort">();
		const turn: ActiveTurn = {
			opRef,
			prompt: text,
			steers: [],
			release: () => gate.resolve("release"),
			abort: () => gate.resolve("abort"),
			scripted: Promise.withResolvers<void>(),
		};
		this.#turn = turn;
		// Whether `agent_end` already went out for this turn; the `.catch` below reads it.
		let ended = false;
		void (async () => {
			// Never settle before `prompt()` has resolved (same guarantee as the real driver).
			await Promise.resolve();
			this.#emit({ type: "agent_start" });
			if (this.#options.events?.length) {
				// Same macrotask hop as the tool calls: the mailbox records the turn after `prompt()` resolves.
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
				for (const event of this.#options.events) this.#emit(event);
			}
			for (const [i, call] of (this.#options.toolCalls ?? []).entries()) {
				// The real child reports tool calls over the socket only after the prompt RPC round trip (and any
				// driver-wrapper continuations) has settled; a macrotask hop guarantees the mailbox recorded the turn.
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
				this.#emit({
					type: "tool_execution_start",
					toolCallId: `${opRef}-call-${i}`,
					toolName: call.name,
					...(call.args === undefined ? {} : { args: call.args }),
				});
			}
			let last: string | undefined;
			if (this.#options.script && this.#options.messageEvents) {
				// Same macrotask hop as the tool calls: the mailbox records the turn after `prompt()` resolves.
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
				last = this.#playScript(this.#options.script(text, turn.steers));
				turn.scripted.resolve();
			}
			const outcome = this.#options.holdTurns ? await gate.promise : "release";
			if (this.#turn !== turn) return;
			this.#turn = undefined;
			this.#emit({ type: "agent_end" });
			ended = true;
			if (outcome === "abort") return void this.#emitFinal({ opRef, status: "aborted", text: "" });
			if (this.#options.script) {
				last ??= this.#playScript(this.#options.script(text, turn.steers));
				return void this.#emitFinal({ opRef, status: "completed", text: last });
			}
			const reply = this.#options.respond?.(text, turn.steers) ?? `ECHO ${[text, ...turn.steers].join(" | ")}`;
			this.#append({
				type: "message",
				message: { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop" },
			});
			const usage = this.#options.turnUsage?.(text);
			this.#emitFinal({ opRef, status: "completed", text: reply, ...(usage === undefined ? {} : { usage }) });
		})().catch((error: unknown) => {
			// A throwing `respond`/`script`/`turnUsage` ends the turn `error` instead of wedging the
			// driver. `ended` tracks the `agent_end` already sent; a turn `stop()`/`crash()` took gets no final.
			turn.scripted.resolve();
			if (this.#turn !== turn && !ended) return;
			this.#turn = undefined;
			if (!ended) this.#emit({ type: "agent_end" });
			this.#emitFinal({ opRef, status: "error", text: "", error: String(error) });
		});
		return opRef;
	}

	async steer(text: string): Promise<void> {
		this.#require();
		this.calls.push(`steer:${text}`);
		// Real omp accepts steer while idle without error (probed 2026-10-19: it then starts a run that
		// makes the next `prompt` fail with "already processing"). The fake only records the message.
		this.#turn?.steers.push(text);
		this.#append({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
	}

	async abort(): Promise<void> {
		this.#require();
		this.calls.push("abort");
		this.#turn?.abort();
	}

	/** Like omp's `abort_and_restore_queue`: aborts the running turn, dropping the steers queued in it. */
	async abortAndClearQueue(): Promise<void> {
		this.#require();
		this.calls.push("abortAndClearQueue");
		this.#turn?.abort();
	}

	/** Appends the scripted messages (emitting `message_end` with `messageEvents`); returns the last assistant text. */
	#playScript(steps: readonly FakeTurnMessage[]): string {
		let last = "";
		for (const step of steps) {
			const content = [
				{ type: "text", text: step.text },
				...(step.toolCalls ?? []).map((call, i) =>
					typeof call === "string"
						? { type: "toolCall", id: `call-${i}`, name: call, arguments: {} }
						: { type: "toolCall", id: call.id ?? `call-${i}`, name: call.name, arguments: call.arguments ?? {} },
				),
			];
			const message = {
				role: step.role,
				content,
				...(step.stopReason === undefined ? {} : { stopReason: step.stopReason }),
				...(step.toolCallId === undefined ? {} : { toolCallId: step.toolCallId }),
			};
			this.#append({ type: "message", message });
			if (this.#options.messageEvents) this.#emit({ type: "message_end", message });
			if (step.role === "assistant" && step.text !== "") last = step.text;
		}
		return last;
	}

	/** Test control: finish a held turn normally. */
	release = (): void => this.#turn?.release();

	/** Test control: emit an event outside a turn (a queued steer omp started on its own while the lane is held). */
	emitTestEvent = (event: OmpEvent): void => this.#emit(event);

	/** Test control: resolves once the running `messageEvents` turn emitted all its scripted messages. */
	untilScripted(): Promise<void> {
		return this.#turn?.scripted.promise ?? Promise.reject(new OmpDriverError("rpc_error", "no running turn"));
	}

	#bind(call: string, dir: string, suffix?: string): OmpOpenResult {
		this.#require();
		this.calls.push(call);
		const opened = this.#store.open(dir, suffix);
		this.#current = this.#store.sessions.get(dir);
		return { resumed: opened.resumed, sessionId: opened.sessionId };
	}

	async newSession(): Promise<{ cancelled: boolean }> {
		this.#bind("newSession", this.#sessionDir, `-${this.#opCounter}`);
		return { cancelled: false };
	}

	async openSession(): Promise<OmpOpenResult> {
		return this.#bind("openSession", this.#sessionDir);
	}

	/** Like omp's `switch_session`: binds the session stored under that file path (created on first use). */
	async switchSession(sessionFile: string): Promise<{ cancelled: boolean }> {
		if (this.#options.switchError !== undefined) throw this.#options.switchError;
		this.#bind(`switchSession:${sessionFile}`, sessionFile);
		return { cancelled: false };
	}

	async availableModels(): Promise<string[]> {
		this.#require();
		return [...(this.#options.models ?? FAKE_MODELS)];
	}

	async setModel(model: string): Promise<string> {
		this.#require();
		if (!(this.#options.models ?? FAKE_MODELS).includes(model)) {
			throw new OmpDriverError("rpc_error", `Model not found: ${model}`);
		}
		this.calls.push(`setModel:${model}`);
		this.#model = model;
		this.#append({ type: "model_change" });
		return model;
	}

	async thinkingLevels(): Promise<string[]> {
		this.#require();
		return [...(this.#options.thinkingLevels ?? FAKE_THINKING_LEVELS)];
	}

	async availableCommands(): Promise<OmpCommand[]> {
		this.#require();
		return [...(this.#options.commands ?? FAKE_COMMANDS)];
	}

	async setThinking(level: string): Promise<void> {
		this.#require();
		if (!(this.#options.thinkingLevels ?? FAKE_THINKING_LEVELS).includes(level))
			throw new OmpDriverError("rpc_error", `Thinking level "${level}" is not offered`);
		this.calls.push(`setThinking:${level}`);
		this.#thinking = level;
		this.#append({ type: "thinking_level_change" });
	}

	async setFastMode(enabled: boolean): Promise<{ enabled: boolean; active: boolean }> {
		this.#require();
		this.calls.push(`setFastMode:${enabled}`);
		const active = enabled && this.#options.fastModeSupported !== false;
		if (enabled && !active) throw new OmpDriverError("rpc_error", "Fast mode is unavailable for the current model.");
		this.#fastMode = enabled;
		return { enabled, active };
	}

	async setTodos(phases: TodoPhase[]): Promise<void> {
		this.#require();
		this.calls.push("setTodos");
		this.todos.push(phases);
		if (this.#options.setTodosError) throw this.#options.setTodosError;
	}

	async compact(instructions?: string): Promise<OmpCompactResult> {
		const session = this.#require();
		if (this.#turn) throw new OmpDriverError("rpc_error", "cannot compact while streaming");
		this.calls.push(instructions === undefined ? "compact" : `compact:${instructions}`);
		const tokensBefore = session.entries.length * 100;
		this.#append({ type: "compaction" });
		return { tokensBefore, summary: `summary of ${session.entries.length - 1} entries` };
	}

	async state(): Promise<OmpState> {
		const session = this.#require();
		const busy = this.#turn !== undefined;
		return {
			sessionId: session.sessionId,
			idle: !busy,
			settled: !busy,
			queuedMessageCount: this.#turn?.steers.length ?? 0,
			messageCount: session.entries.length,
			model: this.#model,
			thinking: this.#thinking,
			fastModeEnabled: this.#fastMode,
			fastModeActive: this.#fastMode && this.#options.fastModeSupported !== false,
			...(this.#options.sessionFile === undefined ? {} : { sessionFile: this.#options.sessionFile }),
			...(this.#options.context === undefined ? {} : { context: this.#options.context }),
		};
	}

	async leafId(): Promise<string | null> {
		return (await this.entriesSince(undefined)).leafId;
	}

	async entriesSince(since?: string): Promise<OmpEntries> {
		const session = this.#require();
		const leafId = session.entries.at(-1)?.id ?? null;
		if (since === undefined) return { entries: [...session.entries], leafId };
		const index = session.entries.findIndex((entry) => entry.id === since);
		if (index === -1)
			throw new OmpDriverError("unknown_since", `Unknown entries cursor: ${since}`, { rpcCode: "unknown_since" });
		return { entries: session.entries.slice(index + 1), leafId };
	}

	onFinal(listener: (final: OmpFinal) => void): () => void {
		this.#finalListeners.add(listener);
		return () => this.#finalListeners.delete(listener);
	}

	onEvent(listener: (event: OmpEvent) => void): () => void {
		this.#eventListeners.add(listener);
		return () => this.#eventListeners.delete(listener);
	}

	onExit(listener: (info: OmpExitInfo) => void): () => void {
		this.#exitListeners.add(listener);
		return () => this.#exitListeners.delete(listener);
	}

	/** Test control: the child dies mid-turn; no final is ever emitted for the running turn. */
	crash(code = 1): void {
		this.#turn = undefined;
		this.#started = false;
		for (const listener of this.#exitListeners) listener({ code, expected: false, stderr: "fake crash" });
	}

	async stop(): Promise<void> {
		if (!this.#started) return;
		this.#started = false;
		this.#turn = undefined;
		for (const listener of this.#exitListeners) listener({ code: 0, expected: true, stderr: "" });
	}
}
