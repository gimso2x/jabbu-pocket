// What a child is started with (`buildRpcArgs`) and what its answers mean (`stateOf`, `runFailure`, the model cache).
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "../log";
import type { HostToolDef } from "../safety/host-tools";
import { type OmpDialogAnswerer, OmpDriverError, type OmpEntries, type OmpState } from "./driver";
import type { RpcChild, RpcSpawnOptions } from "./rpc-child";
import type { OmpRpcClient, PromptResultFrame, RpcState } from "./rpc-client";
import { fits, hasText, isBoolean, isString, oneOf, pick } from "./rpc-frames";
import { defined, isRecord } from "./type-guards";

/** Options of `RpcOmpDriver`. */
export interface RpcOmpDriverOptions {
	/** The omp executable (`JABBU_OMP_EXECUTABLE`): the package's `dist/cli.js` or the standalone binary. */
	ompExecutable: string;
	cwd: string;
	sessionDir: string;
	provider?: string;
	model?: string;
	thinking?: string;
	/** jabbu-owned `--config` overlay file, only when needed. */
	overlayConfig?: string;
	/**
	 * `--config` overlay read before `overlayConfig` (`hostedOmpOverlayPath`): the hosted defaults, which the owner's
	 * overlay may override since a later `--config` wins.
	 */
	baseOverlayConfig?: string;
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
	/** false (a monitor): that wait ends at the silence cap even while omp has work left; default true. */
	tailHold?: boolean;
	/** The clock that wait is measured with; default `Date.now`. */
	now?: () => number;
	/** `get_state` interval during that wait; default `TAIL_POLL_MS`. */
	tailPollMs?: number;
	/** How long an abort waits for the turn's end (tests); default `ABORT_END_GRACE_MS`. */
	abortGraceMs?: number;
	/**
	 * A child started earlier for the next conversation (`OmpStandby.claim`), asked once per start; `undefined` starts a
	 * new one. Synchronous: the driver listens for its exit before anything else runs.
	 */
	claimStandby?: () => OmpRpcClient | undefined;
	/** Where `omp_stream_unreadable` and `omp_tool_call_malformed` warnings go. */
	log?: Logger;
	/** Who hears about the child's `extension_error` frames (`OmpNotices`). */
	onExtensionError?: ((frame: Record<string, unknown>) => void) | undefined;
	/** Process launcher (tests: an in-memory RPC peer); default a new process group of the executable. */
	spawn?: (argv: string[], options: RpcSpawnOptions) => RpcChild;
	/** Settlement read retry delays and wait override for deterministic tests. */
	settlementRetryDelaysMs?: readonly number[];
	settlementWait?: (ms: number) => Promise<void>;
}

/** Builds CLI arguments for spawning `omp --mode rpc` / `rpc-ui` (`dialogs`: the child's dialogs reach the owner). */
export function buildRpcArgs(options: Omit<RpcOmpDriverOptions, "answerDialog">, dialogs: boolean): string[] {
	const flags: Array<[string, string | undefined]> = [
		["--provider", options.provider],
		["--model", options.model],
		["--session-dir", options.sessionDir],
		["--config", options.baseOverlayConfig],
		["--config", options.overlayConfig],
		["--thinking", options.thinking],
	];
	const given = flags.flatMap(([flag, value]) => (value || flag === "--session-dir" ? [flag, value ?? ""] : []));
	return ["--mode", dialogs ? "rpc-ui" : "rpc", "--no-title", ...given, ...(options.extraArgs ?? [])];
}

/** The arguments that append the system prompt in `file` (`writeSystemPromptFile`). */
export const systemPromptArgs = (file: string): string[] => ["--append-system-prompt", file];

/**
 * `leafId()` without moving the whole session through the pipe: reads `get_entries(since=cache.since)` so only the
 * entries after the last-seen cursor are serialized, and remembers the returned `leafId`. An `unknown_since` error
 * (cursor gone after a session switch or compaction) falls back to one full read and re-seeds the cache. A `null`
 * leafId (empty session) is never fed back as a cursor: omp only treats an absent `since` as "everything".
 */
export async function leafIdViaCursor(
	getEntries: (since?: string) => Promise<OmpEntries>,
	cache: { since?: string },
): Promise<string | null> {
	let slice: OmpEntries;
	try {
		slice = await getEntries(cache.since);
	} catch (error) {
		if (!(error instanceof OmpDriverError) || error.code !== "unknown_since") throw error;
		slice = await getEntries(undefined);
	}
	cache.since = slice.leafId ?? undefined;
	return slice.leafId;
}

const atLeast =
	(min: number) =>
	(value: unknown): boolean =>
		Number.isFinite(value) && (value as number) >= min;
const isCount = atLeast(0);

/**
 * `OmpState.context` from omp's `contextUsage`: nothing without a positive window (an unknown model), `tokens`/`percent`
 * null when omp sends no number (right after a compaction it does not know them yet).
 */
function contextOf(usage: unknown): OmpState["context"] {
	type Usage = { contextWindow: number; tokens?: number; percent?: number };
	const known = pick<Usage>(usage, { contextWindow: atLeast(1) }, { tokens: isCount, percent: isCount });
	if (known === undefined) return undefined;
	const { contextWindow: window, tokens = null, percent = null } = known;
	return { tokens, window, percent: tokens === null ? null : percent };
}

/**
 * `OmpState.todos` from omp's `todoPhases` (`TodoPhase[]`: phases of `{ content, status }` tasks): nothing for no list
 * or a list holding no task, so the status line stays silent instead of claiming 0/0.
 */
function todosOf(phases: unknown): OmpState["todos"] {
	const tasks = (Array.isArray(phases) ? phases : [])
		.flatMap((phase) => (isRecord(phase) && Array.isArray(phase.tasks) ? phase.tasks : []))
		.filter((task) => fits(task, { content: isString })) as Array<{ content: string; status: unknown }>;
	if (tasks.length === 0) return undefined;
	const done = tasks.filter(({ status }) => status === "completed").length;
	const current = tasks.find(({ status }) => status === "in_progress")?.content;
	return { done, total: tasks.length, ...(current === undefined ? {} : { current }) };
}

function goalOf(raw: unknown): OmpState["goal"] {
	const active = pick<{ goal: unknown; mode?: string }>(raw, { goal: isRecord }, { mode: isString });
	if (active === undefined || !isRecord(raw) || raw.enabled === false) return undefined;
	const { goal, ...mode } = active;
	const named = pick<{ status: string; objective?: string }>(goal, { status: isString }, { objective: hasText });
	if (named === undefined) return undefined;
	const { status, objective } = named;
	return { status, ...mode, ...(objective && { objective: objective.trim() }) };
}

type Loop = NonNullable<OmpState["loop"]>;

function loopOf(raw: unknown): OmpState["loop"] {
	const loop = pick<Loop>(raw, { state: oneOf("waiting", "running", "paused") });
	if (loop === undefined || !isRecord(raw)) return undefined;
	const limit =
		pick<Loop["limit"]>(raw.limit, { kind: oneOf("iterations"), initial: isCount, remaining: isCount }) ??
		pick<Loop["limit"]>(raw.limit, { kind: oneOf("duration"), durationMs: isCount, deadlineMs: isCount });
	const condition = pick<Loop["condition"]>(raw.condition, { command: hasText, until: isBoolean });
	return { ...loop, ...(limit && { limit }), ...(condition && { condition }) };
}

function reviewingAdvisorsOf(raw: unknown): OmpState["reviewingAdvisors"] {
	if (!Array.isArray(raw)) return undefined;
	const names = raw
		.filter((entry) => fits(entry, { name: hasText, reviewing: (value) => value === true }))
		.map((entry) => (entry as { name: string }).name.trim());
	return names.length === 0 ? undefined : names;
}

/** Maps raw `get_state` RPC data into normalized `OmpState`. */
export function stateOf(raw: RpcState): OmpState {
	const { configuredThinkingLevel: configured, thinkingLevel: thinking } = raw;
	const pendingWork = typeof raw.hasPendingAsyncWork === "boolean" ? raw.hasPendingAsyncWork : undefined;
	const optional = {
		thinking,
		configuredThinking: typeof configured === "string" && configured !== thinking ? configured : undefined,
		context: contextOf(raw.contextUsage),
		todos: todosOf(raw.todoPhases),
		goal: goalOf(raw.goal),
		loop: loopOf(raw.loop),
		fastModeEnabled: typeof raw.fastModeEnabled === "boolean" ? raw.fastModeEnabled : undefined,
		paused: raw.paused === true ? true : undefined,
		reviewingAdvisors: reviewingAdvisorsOf(raw.advisors),
	};
	return {
		sessionId: raw.sessionId,
		sessionFile: raw.sessionFile,
		idle: !raw.isStreaming && !raw.isCompacting,
		settled: raw.isSettled,
		...defined({ pendingWork }),
		queuedMessageCount: raw.queuedMessageCount,
		messageCount: raw.messageCount,
		model: raw.model?.id === undefined ? undefined : `${raw.model.provider ?? "?"}/${raw.model.id}`,
		...defined(optional),
	};
}

const MODELS_CACHE_TTL_MS = 5 * 60_000;
const modelsCache = new Map<string, { models: string[]; expiresAt: number }>();

/** `path`'s inode, mtime and size: another file under the same name differs; "" when there is none. */
const fileStamp = (path: string | undefined): string => {
	if (!path) return "";
	try {
		const s = statSync(path);
		return `${s.ino}:${s.mtimeMs}:${s.size}`;
	} catch {
		return "";
	}
};

/** The `agent/` directory of the omp profile a child under this environment uses; "" when it names none. */
export function ompAgentDir(env: (key: string) => string | undefined): string {
	const agentDir = env("PI_CODING_AGENT_DIR") || env("OMP_CODING_AGENT_DIR");
	if (agentDir) return agentDir;
	const home = env("HOME");
	const profile = env("OMP_PROFILE");
	return home ? join(home, ".omp", ...(profile ? ["profiles", profile] : []), "agent") : "";
}

type ModelsCacheOptions = Pick<RpcOmpDriverOptions, "ompExecutable" | "overlayConfig" | "env" | "baseEnv" | "spawn">;

/** What the model list depends on; undefined (no caching) for injected test spawns. */
const modelsCacheKey = (options: ModelsCacheOptions): string | undefined => {
	if (options.spawn !== undefined) return undefined;
	const agentDir = ompAgentDir((key) => options.env?.[key] ?? options.baseEnv?.[key] ?? process.env[key]);
	const files = [options.ompExecutable, options.overlayConfig, agentDir && join(agentDir, "models.yml")];
	return JSON.stringify(files.flatMap((file) => [file ?? "", fileStamp(file)]));
};

/** Caches real omp get_available_models across spawns for 5m (skipped for injected test spawns). */
export async function cachedAvailableModels(
	options: ModelsCacheOptions,
	fetch: () => Promise<Array<{ provider: string; id: string }>>,
	now = performance.now(),
): Promise<string[]> {
	const key = modelsCacheKey(options);
	const load = async () => (await fetch()).map((m) => `${m.provider}/${m.id}`);
	if (key === undefined) return load();
	const hit = modelsCache.get(key);
	if (hit !== undefined && hit.expiresAt > now) return [...hit.models];
	const models = await load();
	if (models.length > 0) modelsCache.set(key, { models: [...models], expiresAt: now + MODELS_CACHE_TTL_MS });
	return models;
}

export function clearAvailableModelsCache(): void {
	modelsCache.clear();
}

/** Switches the active RPC session's model (`provider/id`) and returns the applied `provider/id`. */
export async function setRpcModel(
	client: Pick<OmpRpcClient, "setModel">,
	model: string,
	cacheOptions?: ModelsCacheOptions,
): Promise<string> {
	const [, provider, id] = /^([^/]+)\/(.+)$/s.exec(model) ?? [];
	if (provider === undefined || id === undefined)
		throw new OmpDriverError("rpc_error", `model must be provider/id: ${model}`);
	try {
		const set = await client.setModel(provider, id);
		return `${set.provider}/${set.id}`;
	} catch (error) {
		modelsCache.delete((cacheOptions && modelsCacheKey(cacheOptions)) ?? "");
		throw error;
	}
}

/**
 * Materializes an unpersisted RPC session onto disk via `new_session` (`ensureOnDisk()` in stock omp) while
 * restoring any model, thinking level, or fast-mode setting that `new_session` reset.
 */
export async function persistFreshRpcSession(client: OmpRpcClient): Promise<string | undefined> {
	const before = stateOf(await client.getState());
	if (before.sessionFile !== undefined && existsSync(before.sessionFile)) return before.sessionFile;
	if ((await client.newSession()).cancelled) return undefined;
	let after = stateOf(await client.getState());
	if (before.model !== undefined && after.model !== before.model && !before.model.startsWith("?/")) {
		await setRpcModel(client, before.model);
		after = stateOf(await client.getState());
	}
	const thinking = before.configuredThinking ?? before.thinking;
	if (thinking !== undefined && (after.configuredThinking ?? after.thinking) !== thinking)
		await client.setThinkingLevel(thinking);
	if (before.fastModeEnabled !== undefined && after.fastModeEnabled !== before.fastModeEnabled)
		await client.setFastMode(before.fastModeEnabled);
	return after.sessionFile;
}

const INCOMPLETE_STOP_REASONS: ReadonlySet<unknown> = new Set([
	"refusal",
	"content_filter",
	"length",
	"max_tokens",
	"schema_enforcement_failed",
]);

/**
 * The failure of a run that ended with `agent_end`, read from its last assistant message like omp's own prompt
 * outcome (`error`, `aborted`/`cancelled`, or incomplete `stopReason` such as `refusal`/`content_filter`/`length`/
 * `max_tokens`/`schema_enforcement_failed`); undefined when it completed normally.
 */
export function runFailure(messages: unknown): PromptResultFrame | undefined {
	if (!Array.isArray(messages)) return undefined;
	const last: unknown = messages.findLast((message) => isRecord(message) && message.role === "assistant");
	if (!isRecord(last)) return undefined;
	const { stopReason, errorMessage } = last;
	if (stopReason === "aborted" || stopReason === "cancelled") return { status: "aborted" };
	if (stopReason !== "error" && !INCOMPLETE_STOP_REASONS.has(stopReason)) return undefined;
	const fallback = stopReason === "error" ? "omp run failed" : `omp run ended with stopReason ${stopReason}`;
	const message = typeof errorMessage === "string" && errorMessage !== "" ? errorMessage : fallback;
	return { status: "error", error: { message } };
}
