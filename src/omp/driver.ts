/**
 * Boundary between jabbu and one `omp --mode rpc` child process. One driver instance owns at most one child process
 * and one conversation (`sessionDir`). Implementations: `RpcOmpDriver` (real omp), `AgyOmpDriver` (Antigravity CLI as
 * the child) and `FakeOmpDriver` (tests; mirrors the real semantics listed below).
 *
 * Semantics every implementation MUST keep:
 * - `entriesSince(since)` returns the entries strictly after the entry whose id is `since`, plus the current
 *   `leafId`; an unknown `since` rejects with `OmpDriverError.code === "unknown_since"` (never "all entries").
 * - `entriesSince()` with no cursor returns every entry in append order.
 * - `leafId()` is `null` for a session without entries.
 * - `prompt` resolves with an `opRef` once the prompt is admitted; the turn's outcome arrives later through `onFinal`
 *   carrying the same `opRef`, and never before `prompt` has resolved.
 */

import type { FormModel, FormSubmission } from "./form";

export type OmpDriverErrorCode =
	| "omp_executable_missing"
	| "omp_rpc_unsupported"
	| "agy_executable_missing"
	| "invalid_env"
	| "already_started"
	| "not_started"
	| "unknown_since"
	| "request_timeout"
	| "rpc_error";

export class OmpDriverError extends Error {
	readonly code: OmpDriverErrorCode;
	/** Machine code reported by omp's RPC server (`error.code`), when the failure came from a command. */
	readonly rpcCode: string | undefined;

	constructor(code: OmpDriverErrorCode, message: string, options?: { rpcCode?: string; cause?: unknown }) {
		super(message, options?.cause === undefined ? undefined : { cause: options.cause });
		this.name = "OmpDriverError";
		this.code = code;
		this.rpcCode = options?.rpcCode;
	}
}

/** One session entry as returned by `get_entries` (only the fields jabbu relies on are typed). */
export interface OmpEntry {
	id: string;
	parentId?: string | null;
	type: string;
	message?: {
		role?: string;
		content?: unknown;
		stopReason?: string;
		/** Assistant messages: the call's token counts and cost, as omp reports them. */
		usage?: OmpUsage;
		/** Assistant messages: the provider and model that answered. */
		provider?: string;
		model?: string;
	};
	[key: string]: unknown;
}

/** Token counts (and cost in dollars) of one assistant call (omp `Usage`; only the fields jabbu reads are typed). */
export interface OmpUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: { cacheWrite?: number; total?: number };
}

export interface OmpEntries {
	entries: OmpEntry[];
	leafId: string | null;
}

/** Plain text of a message entry (text parts joined); `""` for entries without text. */
export function entryText(entry: OmpEntry): string {
	const content = entry.message?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	let text = "";
	for (const part of content) {
		if (typeof part === "object" && part !== null && "type" in part && part.type === "text" && "text" in part) {
			text += String(part.text ?? "");
		}
	}
	return text;
}

/** Event forwarded from the child: omp agent events plus `extension_ui_request` frames seen on the wire. */
export interface OmpEvent {
	type: string;
	[key: string]: unknown;
}

/** One question of an omp `ask` dialog (`RpcAskDialogQuestion`, omp 18.16 rpc-types.ts). */
export interface OmpAskQuestion {
	id: string;
	question: string;
	header?: string;
	options: Array<{ label: string; description?: string }>;
	multi?: boolean;
	/** Index of the option omp answers with when the dialog times out. */
	recommended?: number;
}

/** A dialog omp asks the host to answer (`extension_ui_request` with an owner-answerable method). */
export type OmpDialogRequest =
	| {
			method: "select";
			id: string;
			title: string;
			options: string[];
			timeout?: number;
			/** omp's `selectionMarker`: "checkbox" is a multi-select (rows toggle), "radio" a single choice. */
			selectionMarker?: string;
			/** omp's `optionDetails`, aligned with `options`: the description of each row (undefined where it has none). */
			descriptions?: Array<string | undefined>;
			/** Checkbox select: the rows omp already shows as checked. */
			checkedIndices?: number[];
			/** Checkbox select: how many leading rows are markable; the rest are action rows (Done, Other). */
			markableCount?: number;
	  }
	| { method: "confirm"; id: string; title: string; message: string; timeout?: number }
	| { method: "input"; id: string; title: string; placeholder?: string; timeout?: number; secret?: boolean }
	| { method: "editor"; id: string; title: string; prefill?: string }
	| { method: "ask"; id: string; questions: OmpAskQuestion[]; timeout?: number }
	/** omp 19.1 `ask`: one HTML form, parsed (`parseForm`); the raw html is not carried. */
	| { method: "form"; id: string; form: FormModel; timeout?: number };

/** The body of the `extension_ui_response` frame that answers an `OmpDialogRequest`. */
export type OmpDialogResponse =
	| { value: string }
	| { confirmed: boolean }
	| { cancelled: true; timedOut?: boolean }
	| { answers: Array<{ id: string; selectedOptions: string[]; customInput?: string }> }
	| { data: FormSubmission };

/**
 * Answers one omp dialog for the owner; `signal` aborts when omp withdraws it, and `undefined` or a throw is `cancelled`.
 */
export type OmpDialogAnswerer = (
	request: OmpDialogRequest,
	signal: AbortSignal,
) => Promise<OmpDialogResponse | undefined>;

export interface OmpFinal {
	/** Id returned by the `prompt` call that started the turn. */
	opRef: string;
	status: "completed" | "aborted" | "error";
	/** Final assistant text of the session at turn end; `""` when there is none. */
	text: string;
	error?: string;
	/** Steered messages this final dropped undelivered (agy-print's queue at abort/error); unset or 0: none. */
	droppedSteers?: number;
	/** What the turn spent, from a driver without a priced session file (agy); omp leaves it unset. */
	usage?: OmpTurnUsage;
}

/** Token spend of one turn as the agent CLI reported it per model call; no price (agy reports none). */
export interface OmpTurnUsage {
	/** Model calls the turn made. */
	calls: number;
	input: number;
	cacheRead: number;
	output: number;
	/** Context size of the turn's last call (its input + cacheRead); unset when no call reported usage. */
	contextTokens?: number;
	/** The conversation was full and was dropped after this turn: the next turn starts a new one. */
	rotated: boolean;
}

export interface OmpState {
	sessionId: string;
	sessionFile?: string;
	idle: boolean;
	/** Idle and nothing queued or pending (omp `isSettled`). */
	settled: boolean;
	/** Background work (a job, a sub-agent) outlives the run (omp `hasPendingAsyncWork`); undefined when not reported. */
	pendingWork?: boolean;
	idleVersion?: number; // sampled before this read: equal values across two reads saw no goal/dialog/run arrive
	queuedMessageCount: number;
	messageCount: number;
	/** `provider/id` of the active model. */
	model?: string;
	/** The effort omp actually runs with. */
	thinking?: string;
	/** The configured selector when omp reports one that differs from `thinking` (e.g. `auto`); absent otherwise. */
	configuredThinking?: string;
	/** Context use (`get_state.contextUsage`); tokens/percent are null when omp does not know them yet. */
	context?: { tokens: number | null; window: number; percent: number | null };
	/** The session's task list (`get_state.todoPhases`); undefined without a list, so the status line leaves it out. */
	todos?: { done: number; total: number; current?: string };
	/** Active goal mode (`get_state.goal`); undefined when the session has no goal. */
	goal?: { status: string; mode?: string; objective?: string };
	/** Active loop mode (`get_state.loop`); undefined when loop mode is off. */
	loop?: {
		state: "waiting" | "running" | "paused";
		limit?:
			| { kind: "iterations"; initial: number; remaining: number }
			| { kind: "duration"; durationMs: number; deadlineMs: number };
		condition?: { command: string; until: boolean };
	};
	fastModeEnabled?: boolean;
	/** Process-wide user pause (`get_state.paused`, omp 19.9.2+ `set_paused`); absent when not paused or unsupported. */
	paused?: boolean;
	/** Advisors actively reviewing (`get_state.advisors[].reviewing`, omp 19.9.2+); absent when none are reviewing or unsupported. */
	reviewingAdvisors?: string[];
}

/** omp runs, or left background work running: ending what waits on it now would cut that work off. */
export const hasWorkLeft = (state: Pick<OmpState, "idle" | "pendingWork">): boolean =>
	!state.idle || state.pendingWork === true;

export interface OmpCompactResult {
	tokensBefore: number;
	summary: string;
}

export interface OmpOpenResult {
	resumed: boolean;
	sessionId: string;
}

/** One task of an omp task list (omp wire `TodoItem`: `content` and `status` are both required). */
export interface TodoItem {
	content: string;
	status: "pending" | "in_progress" | "completed" | "abandoned" | "blocked";
}

/** One phase of an omp task list (omp wire `TodoPhase`, the `set_todos` RPC payload). */
export interface TodoPhase {
	name: string;
	tasks: TodoItem[];
}

export interface OmpExitInfo {
	code: number | null;
	/** True when `stop()` was requested; false means the child died on its own. */
	expected: boolean;
	stderr: string;
	/** These three only where the runtime reports them (the omp RPC child: `RpcExit` in `rpc-child.ts`). */
	signal?: string | null;
	uptimeMs?: number;
	stdoutLast?: string;
	readBytes?: number;
	maxFrame?: number;
	sinceLastMs?: number;
}

/** One entry of omp's `get_available_commands`: `source` is where it comes from (`extension`, `prompt`, `skill`…). */
export interface OmpCommand {
	name: string;
	source?: string;
	description?: string;
}

export interface OmpSessionDriver {
	/** Spawn the child. Fails fast with `omp_executable_missing` / `omp_rpc_unsupported`. */
	start(): Promise<void>;
	/** Admit a prompt while idle. Returns the `opRef` that `onFinal` will carry. */
	prompt(text: string): Promise<string>;
	/** Queue a steering message into the running turn. */
	steer(text: string): Promise<void>;
	abort(): Promise<void>;
	/** Abort and empty omp's steer/follow-up queue (`abort_and_restore_queue`); absent on drivers without it. */
	abortAndClearQueue?(): Promise<void>;
	newSession(): Promise<{ cancelled: boolean }>;
	/** Continue the newest session in this driver's `sessionDir` (or start a fresh one). */
	openSession(): Promise<OmpOpenResult>;
	/** Materialize an unpersisted fresh session onto disk before its first prompt; returns its path when written. */
	ensureSessionOnDisk?(): Promise<string | undefined>;
	/** Open a specific session file (`/resume-jabbu`). `resumed` reports whether the requested session was
	 * actually resumed: false when the driver fell back to a fresh session (drivers that cannot tell omit it). */
	switchSession(sessionFile: string): Promise<{ cancelled: boolean; resumed?: boolean }>;
	/** Models omp can use (`provider/id`). */
	availableModels(): Promise<string[]>;
	/** Switch the session's model (not persisted to omp settings). Rejects for an unknown model. Returns `provider/id`. */
	setModel(model: string): Promise<string>;
	/** Thinking levels the active model accepts. */
	thinkingLevels(): Promise<string[]>;
	/** Slash commands the omp session offers (omp RPC `get_available_commands`); drivers without any report none. */
	availableCommands(): Promise<OmpCommand[]>;
	setThinking(level: string): Promise<void>;
	/** Replaces the session's task list (omp RPC `set_todos`); drivers without todos log `set_todos_unsupported`. */
	setTodos(phases: TodoPhase[]): Promise<void>;
	/** Summarize older context while idle. */
	compact(instructions?: string): Promise<OmpCompactResult>;
	/** Pid of the omp child when the driver runs one (`RpcOmpDriver`/`AgyDriver`); absent otherwise (agy print). */
	pid?: number;
	/** The last `start()` took over an omp child that was already up (`standbyOmp`); absent or false: it started one. */
	readonly adopted?: boolean;
	state(): Promise<OmpState>;
	/** Current cursor (`get_entries.leafId`); `null` for an empty session. */
	leafId(): Promise<string | null>;
	entriesSince(since?: string): Promise<OmpEntries>;
	onFinal(listener: (final: OmpFinal) => void): () => void;
	onEvent(listener: (event: OmpEvent) => void): () => void;
	onExit(listener: (info: OmpExitInfo) => void): () => void;
	stop(): Promise<void>;
}
