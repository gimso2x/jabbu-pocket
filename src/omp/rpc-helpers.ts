// Pure helpers of `rpc-driver.ts` (kept apart so that file stays under its LOC baseline).
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "../log";
import type { HostToolDef } from "../safety/host-tools";
import { type OmpDialogAnswerer, OmpDriverError, type OmpEntries, type OmpState } from "./driver";
import type { RpcChild, RpcSpawnOptions } from "./rpc-child";
import { type OmpRpcClient, type PromptResultFrame, RpcCommandError, type RpcState } from "./rpc-client";
import { isRecord } from "./type-guards";

/** Options of `RpcOmpDriver` (kept here so `rpc-driver.ts` stays under its LOC baseline). */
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
	try {
		const slice = await getEntries(cache.since);
		cache.since = slice.leafId ?? undefined;
		return slice.leafId;
	} catch (error) {
		if (!(error instanceof OmpDriverError) || error.code !== "unknown_since") throw error;
		const full = await getEntries(undefined);
		cache.since = full.leafId ?? undefined;
		return full.leafId;
	}
}

export function listen<T>(s: Set<T>, f: T): () => void {
	s.add(f);
	return () => s.delete(f);
}

/** Coalesces concurrent async calls onto one in-flight promise and clears the slot once settled (or reset). */
export function singleFlight<T>(slot: { current?: Promise<T> }, start: () => Promise<T>): Promise<T> {
	if (slot.current !== undefined) return slot.current;
	const run = start().finally(() => {
		if (slot.current === run) slot.current = undefined;
	});
	slot.current = run;
	return run;
}

/** A finite number of at least `min`, else undefined. */
export function countOf(value: unknown, min: number): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= min ? value : undefined;
}

/**
 * `OmpState.context` from omp's `contextUsage`: nothing without a positive window (an unknown model), `tokens`/`percent`
 * null when omp sends no number (right after a compaction it does not know them yet).
 */
export function contextOf(usage: unknown): Pick<OmpState, "context"> {
	if (!isRecord(usage)) return {};
	const window = countOf(usage.contextWindow, 1);
	if (window === undefined) return {};
	const tokens = countOf(usage.tokens, 0) ?? null;
	return { context: { tokens, window, percent: tokens === null ? null : (countOf(usage.percent, 0) ?? null) } };
}

/**
 * `OmpState.todos` from omp's `todoPhases` (`TodoPhase[]`: phases of `{ content, status }` tasks): nothing for no list
 * or a list holding no task, so the status line stays silent instead of claiming 0/0.
 */
export function todosOf(phases: unknown): Pick<OmpState, "todos"> {
	if (!Array.isArray(phases)) return {};
	let done = 0;
	let total = 0;
	let current: string | undefined;
	for (const phase of phases) {
		if (!isRecord(phase) || !Array.isArray(phase.tasks)) continue;
		for (const task of phase.tasks) {
			if (!isRecord(task) || typeof task.content !== "string") continue;
			total += 1;
			if (task.status === "completed") done += 1;
			else if (current === undefined && task.status === "in_progress") current = task.content;
		}
	}
	if (total === 0) return {};
	return { todos: { done, total, ...(current === undefined ? {} : { current }) } };
}

function goalOf(raw: unknown): Pick<OmpState, "goal"> {
	if (!isRecord(raw) || raw.enabled === false) return {};
	if (!isRecord(raw.goal) || typeof raw.goal.status !== "string") return {};
	const mode = typeof raw.mode === "string" ? raw.mode : undefined;
	const objective =
		typeof raw.goal.objective === "string" && raw.goal.objective.trim() !== "" ? raw.goal.objective.trim() : undefined;
	return {
		goal: {
			status: raw.goal.status,
			...(mode === undefined ? {} : { mode }),
			...(objective === undefined ? {} : { objective }),
		},
	};
}

function loopOf(raw: unknown): Pick<OmpState, "loop"> {
	if (!isRecord(raw)) return {};
	if (raw.state !== "waiting" && raw.state !== "running" && raw.state !== "paused") return {};
	let limit: NonNullable<OmpState["loop"]>["limit"];
	if (isRecord(raw.limit)) {
		if (raw.limit.kind === "iterations") {
			const initial = countOf(raw.limit.initial, 0);
			const remaining = countOf(raw.limit.remaining, 0);
			if (initial !== undefined && remaining !== undefined) limit = { kind: "iterations", initial, remaining };
		} else if (raw.limit.kind === "duration") {
			const durationMs = countOf(raw.limit.durationMs, 0);
			const deadlineMs = countOf(raw.limit.deadlineMs, 0);
			if (durationMs !== undefined && deadlineMs !== undefined) limit = { kind: "duration", durationMs, deadlineMs };
		}
	}
	const condition =
		isRecord(raw.condition) &&
		typeof raw.condition.command === "string" &&
		raw.condition.command.trim() !== "" &&
		typeof raw.condition.until === "boolean"
			? { command: raw.condition.command, until: raw.condition.until }
			: undefined;
	return {
		loop: {
			state: raw.state,
			...(limit === undefined ? {} : { limit }),
			...(condition === undefined ? {} : { condition }),
		},
	};
}

/** Builds CLI arguments for spawning `omp --mode rpc` / `rpc-ui` (`dialogs`: the child's dialogs reach the owner). */
export function buildRpcArgs(options: Omit<RpcOmpDriverOptions, "answerDialog">, dialogs: boolean): string[] {
	const args = ["--mode", dialogs ? "rpc-ui" : "rpc", "--no-title"];
	if (options.provider) args.push("--provider", options.provider);
	if (options.model) args.push("--model", options.model);
	args.push("--session-dir", options.sessionDir);
	if (options.baseOverlayConfig) args.push("--config", options.baseOverlayConfig);
	if (options.overlayConfig) args.push("--config", options.overlayConfig);
	if (options.thinking) args.push("--thinking", options.thinking);
	args.push(...(options.extraArgs ?? []));
	return args;
}

/** The arguments that append the system prompt in `file` (`writeSystemPromptFile`). */
export const systemPromptArgs = (file: string): string[] => ["--append-system-prompt", file];

/** Switches the active RPC session's model (`provider/id`) and returns the applied `provider/id`. */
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

export type ModelsCacheOptions = Pick<
	RpcOmpDriverOptions,
	"ompExecutable" | "overlayConfig" | "env" | "baseEnv" | "spawn"
>;

const envOf = (options: ModelsCacheOptions, key: string): string =>
	options.env?.[key] ?? options.baseEnv?.[key] ?? process.env[key] ?? "";

/** The `agent/` directory of the omp profile a child under this environment uses; "" when it names none. */
export function ompAgentDir(env: (key: string) => string | undefined): string {
	const agentDir = env("PI_CODING_AGENT_DIR") || env("OMP_CODING_AGENT_DIR");
	if (agentDir) return agentDir;
	const home = env("HOME");
	const profile = env("OMP_PROFILE");
	return home ? join(home, ".omp", ...(profile ? ["profiles", profile] : []), "agent") : "";
}

const modelsCacheKey = (options: ModelsCacheOptions): string | undefined => {
	if (options.spawn !== undefined) return undefined;
	const agentDir = ompAgentDir((key) => envOf(options, key));
	return JSON.stringify([
		options.ompExecutable,
		fileStamp(options.ompExecutable),
		options.overlayConfig ?? "",
		fileStamp(options.overlayConfig),
		agentDir,
		fileStamp(agentDir && join(agentDir, "models.yml")),
	]);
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

export async function setRpcModel(
	client: Pick<OmpRpcClient, "setModel">,
	model: string,
	cacheOptions?: ModelsCacheOptions,
): Promise<string> {
	const slash = model.indexOf("/");
	if (slash <= 0 || slash === model.length - 1)
		throw new OmpDriverError("rpc_error", `model must be provider/id: ${model}`);
	try {
		const set = await client.setModel(model.slice(0, slash), model.slice(slash + 1));
		return `${set.provider}/${set.id}`;
	} catch (error) {
		const key = cacheOptions ? modelsCacheKey(cacheOptions) : undefined;
		if (key !== undefined) modelsCache.delete(key);
		throw error;
	}
}

type FreshSessionClient = Pick<
	OmpRpcClient,
	"getState" | "newSession" | "setModel" | "setThinkingLevel" | "setFastMode"
>;

/**
 * Materializes an unpersisted RPC session onto disk via `new_session` (`ensureOnDisk()` in stock omp) while
 * restoring any model, thinking level, or fast-mode setting that `new_session` reset.
 */
export async function persistFreshRpcSession(client: FreshSessionClient): Promise<string | undefined> {
	const before = stateOf(await client.getState());
	if (before.sessionFile !== undefined && existsSync(before.sessionFile)) return before.sessionFile;
	const { cancelled } = await client.newSession();
	if (cancelled) return undefined;
	let after = stateOf(await client.getState());
	if (before.model !== undefined && after.model !== before.model && !before.model.startsWith("?/")) {
		await setRpcModel(client, before.model);
		after = stateOf(await client.getState());
	}
	const wantThinking = before.configuredThinking ?? before.thinking;
	const gotThinking = after.configuredThinking ?? after.thinking;
	if (wantThinking !== undefined && gotThinking !== wantThinking) {
		await client.setThinkingLevel(wantThinking);
	}
	if (before.fastModeEnabled !== undefined && after.fastModeEnabled !== before.fastModeEnabled) {
		await client.setFastMode(before.fastModeEnabled);
	}
	return after.sessionFile;
}

/** Builds the initial `set_ask_dialog` control frame sent right after RPC startup. */
export function askDialogFrame(enabled: boolean): Record<string, unknown> {
	return { type: "set_ask_dialog", id: `jabbu-ask-dialog-${enabled ? "on" : "off"}`, enabled };
}

/**
 * `stateOf`, stamped with the native activity count sampled before the read: the caller passes the count as an
 * argument, so it is taken before `read()` runs and a goal/dialog arriving during the read shows in the next sample.
 */
export async function stateWithIdleVersion(read: () => Promise<RpcState>, idleVersion: number): Promise<OmpState> {
	return { ...stateOf(await read()), idleVersion };
}

/** Maps raw `get_state` RPC data into normalized `OmpState`. */
export function stateOf(raw: RpcState): OmpState {
	const configured = raw.configuredThinkingLevel;
	return {
		sessionId: raw.sessionId,
		sessionFile: raw.sessionFile,
		idle: !raw.isStreaming && !raw.isCompacting,
		settled: raw.isSettled,
		...(typeof raw.hasPendingAsyncWork === "boolean" ? { pendingWork: raw.hasPendingAsyncWork } : {}),
		queuedMessageCount: raw.queuedMessageCount,
		messageCount: raw.messageCount,
		model: raw.model?.id === undefined ? undefined : `${raw.model.provider ?? "?"}/${raw.model.id}`,
		...(raw.thinkingLevel === undefined ? {} : { thinking: raw.thinkingLevel }),
		...(typeof configured === "string" && configured !== raw.thinkingLevel ? { configuredThinking: configured } : {}),
		...contextOf(raw.contextUsage),
		...todosOf(raw.todoPhases),
		...goalOf(raw.goal),
		...loopOf(raw.loop),
		...(typeof raw.fastModeEnabled === "boolean" ? { fastModeEnabled: raw.fastModeEnabled } : {}),
	};
}

export function toDriverError(error: unknown): unknown {
	if (!(error instanceof RpcCommandError)) return error;
	const code = error.code === "unknown_since" ? "unknown_since" : "rpc_error";
	return new OmpDriverError(code, error.message, { rpcCode: error.code, cause: error });
}

/** A turn's end as `#finalize` reads it (a `prompt_result`, or the end of the wait for an unsettled session). */
export type TurnEnd = Pick<PromptResultFrame, "status" | "error">;

const INCOMPLETE_STOP_REASONS: ReadonlySet<string> = new Set([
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
export function runFailure(messages: unknown): TurnEnd | undefined {
	if (!Array.isArray(messages)) return undefined;
	const last = messages.findLast((message) => isRecord(message) && message.role === "assistant");
	if (!isRecord(last)) return undefined;
	if (last.stopReason === "aborted" || last.stopReason === "cancelled") return { status: "aborted" };
	if (last.stopReason === "error") {
		const message =
			typeof last.errorMessage === "string" && last.errorMessage !== "" ? last.errorMessage : "omp run failed";
		return { status: "error", error: { message } };
	}
	if (typeof last.stopReason === "string" && INCOMPLETE_STOP_REASONS.has(last.stopReason)) {
		const message =
			typeof last.errorMessage === "string" && last.errorMessage !== ""
				? last.errorMessage
				: `omp run ended with stopReason ${last.stopReason}`;
		return { status: "error", error: { message } };
	}
	return undefined;
}
