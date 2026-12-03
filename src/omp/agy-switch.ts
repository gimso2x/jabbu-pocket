import type { AgyMcpServer } from "../config-agy";
import type { Logger } from "../log";
import type { AgyAccountEntry, AgyAccountPool } from "./agy-account-pool";
import { type AgyAcpClient, resolveAgyExecutable } from "./agy-acp-client";
import { toolOutputOf } from "./agy-acp-wire";
import type { NoticeScanState } from "./agy-notice";
import * as Quota from "./agy-quota";
import * as Resume from "./agy-resume";
import type { AgyToolKeepalive, AgyToolKeepaliveOptions } from "./agy-tool-keepalive";
import type { OmpEntry, OmpEvent, OmpFinal, OmpTurnUsage, OmpUsage } from "./driver";
import { OmpDriverError } from "./driver";
import { buildChildEnv } from "./env";

export { shouldKeepQueuedOnCancel } from "./agy-resume";

export interface AgyOmpDriverOptions {
	/** Path or name of the agy CLI; names resolve on the child PATH. */
	agyExecutable: string;
	cwd: string;
	/** jabbu-owned per-origin-epoch directory; holds the `agy-conversation.json` resume pointer. */
	sessionDir: string;
	/** agy model id without provider prefix; an effort suffix agy's options lack is cut and read as the thinking level. */
	model?: string;
	/** `thought_level` to set (`low|medium|high|xhigh`); other values are ignored. */
	thinking?: string;
	/** Extra child env; `SLACK_`/`JABBU_` keys are rejected like every driver. */
	env?: Record<string, string>;
	/** Floors + persona text, appended to agy's system prompt of every session. */
	systemPrompt?: string;
	/** MCP servers each `session/new|resume` passes; read at every start (a reload applies from the next one). */
	mcpServers?: () => readonly AgyMcpServer[] | undefined;
	/** Parent environment source (tests); default `process.env`. */
	baseEnv?: Record<string, string | undefined>;
	startupTimeoutMs?: number; // how long each start request (`initialize`, session, config) may take
	/** How long an abort waits for agy's `cancelled` reply before killing the child. */
	cancelTimeoutMs?: number;
	promptTimeoutMs?: number; // `session/prompt` silence bound (default 30 min; 0 disables).
	/** Where an unsupported `setTodos`, a rotation and the ACP lifecycle are reported; absent → not reported. */
	log?: Logger;
	/** Origin the driver serves; named in its log events. */
	originKey?: string;
	/** Tool-execution keepalive timer overrides (tests); defaults to 60 s interval up to 8 min. */
	toolKeepalive?: AgyToolKeepaliveOptions;
	/** `<homeDir>/media/inbound`: attached images under it go with the prompt as image blocks (`agy-images.ts`). */
	inboundRoot?: string;
	/** Shared account pool (`--app-data-dir` isolation + seamless pre-tool retry on 429). */
	accounts?: AgyAccountPool;
	/** Opt-in: resume once on the next account when a post-tool 429 occurs in a safe turn. */
	autoResumeMidTurn?: boolean | (() => boolean);
	/** Root for isolated `agy` conversation stores (tests); defaults to `$GEMINI_HOME` / `~/.gemini`. */
	geminiDir?: string;
	/** Provides thread/exchange context when switching to a fresh account session. */
	rotationContext?: () => string | null;
	timezone?: string;
	now?: () => number;
}

export interface PendingTurn extends NoticeScanState {
	opRef: string;
	originalPrompt: string;
	/** Steered text already sent as a follow-up leg (accumulated across legs). `originalPrompt` stays the
	 * prompt the turn started with, so a quota switch after a steered leg can still retry the whole task. */
	followupPrompt?: string;
	abortRequested: boolean;
	hadToolCall: boolean;
	quotaSwitches: number;
	entryStartIndex: number;
	midTurnResumes: number;
	/** Token sums over the turn's prompts (one model call each), steered follow-ups included. */
	usage: OmpTurnUsage;
	/** Resolves when the turn ended (its final went out, or its child died). */
	settled: PromiseWithResolvers<void>;
	/** Resolves when the current `session/prompt` reply arrives (so `#cancel` can hand off to retry). */
	promptReplied: PromiseWithResolvers<void>;
	finished: boolean;
	switching: boolean;
	switchingClient?: AgyAcpClient;
	/** The running `#cancel`, once one started. */
	cancelling?: Promise<void>;
	/** Set when agy reported a quota retry: the turn is cancelled and switches or ends as a 429. */
	rateLimit?: string;
	rateLimitDetail?: string;
	rateLimitResetMs?: number;
	promptFingerprinted?: boolean;
	promptRejected?: boolean;
	stepCursor?: number;
	droppedSteers?: number;
}

/** Allocates a fresh `PendingTurn` record for a new `prompt()` invocation. */
export function createPendingTurn(opRef: string, originalPrompt: string, entryStartIndex = 0): PendingTurn {
	return {
		opRef,
		originalPrompt,
		abortRequested: false,
		hadToolCall: false,
		quotaSwitches: 0,
		entryStartIndex,
		midTurnResumes: 0,
		usage: { calls: 0, input: 0, cacheRead: 0, output: 0, rotated: false },
		text: "",
		lastNewline: -1,
		quotaScanFrom: 0,
		quotaLineDead: false,
		settled: Promise.withResolvers<void>(),
		promptReplied: Promise.withResolvers<void>(),
		finished: false,
		switching: false,
	};
}

export interface QuotaSwitchHost {
	readonly options: AgyOmpDriverOptions;
	readonly started: () => boolean;
	readonly activeTurn: () => PendingTurn | undefined;
	readonly activeClient: () => AgyAcpClient | undefined;
	readonly currentAccount: () => AgyAccountEntry | undefined;
	readonly now: () => number;
	readonly dropSession: (markSwitched?: boolean) => void;
	readonly retireChild: () => void;
	readonly endClient: (client: AgyAcpClient) => Promise<void>;
	readonly launch: (executable: string, env: Record<string, string>) => Promise<void>;
	readonly sendPrompt: (client: AgyAcpClient, turn: PendingTurn, text: string, entry?: string) => void;
	readonly finish: (turn: PendingTurn, final: Omit<OmpFinal, "usage">) => void;
	readonly withRespawnLock: (fn: () => Promise<void>) => Promise<void>;
	readonly turnEntries?: (startIndex: number) => readonly OmpEntry[];
	readonly drainQueuedSteers?: () => string[];
	readonly emit?: (event: OmpEvent) => void;
}

/** Model and thinking inputs of {@link resolveAgyConfigTarget}. */
type AgyConfigTargetParams = {
	overrideModel?: string;
	userModel?: string;
	accountModel?: string;
	defaultModel?: string;
	userThinking?: string;
	defaultThinking?: string;
	modelValues: readonly string[];
};

/** Resolves effective model id and thinking level (`user` overrides `account`, which overrides `default`). */
export function resolveAgyConfigTarget(params: AgyConfigTargetParams): { modelId?: string; thinking?: string } {
	const { overrideModel, userModel, accountModel, defaultModel, userThinking, defaultThinking, modelValues } = params;
	let level = userThinking ?? defaultThinking;
	const configured = overrideModel ?? userModel ?? accountModel ?? defaultModel;
	if (configured === undefined) return { ...(level === undefined ? {} : { thinking: level }) };
	let id = configured;
	const bare = id.replace(Quota.EFFORT_SUFFIX, "");
	const fromAccount = overrideModel === undefined && userModel === undefined && accountModel !== undefined;
	if (!modelValues.includes(id) && bare !== id && modelValues.includes(bare)) {
		const suffix = Quota.EFFORT_SUFFIX.exec(id)?.[1];
		level = userThinking !== undefined ? userThinking : fromAccount ? (suffix ?? level) : (level ?? suffix);
		id = bare;
	}
	return { modelId: id, ...(level === undefined ? {} : { thinking: level }) };
}

/** Applies the resolved model and (when supported) thought_level onto the live session. */
export async function applyAgyConfig(
	params: AgyConfigTargetParams & {
		option: (id: string) => { currentValue?: string } | undefined;
		setOption: (configId: string, value: string) => Promise<void>;
		log?: Logger;
		originKey?: string;
	},
): Promise<void> {
	const target = resolveAgyConfigTarget(params);
	const previousModel = params.option("model")?.currentValue;
	if (target.modelId !== undefined) await params.setOption("model", target.modelId);
	if (target.thinking === undefined) return;
	if (params.option("thought_level") === undefined) {
		params.log?.info("agy.acp.thinking_unsupported", {
			origin: params.originKey,
			model: params.option("model")?.currentValue,
			level: target.thinking,
		});
		return;
	}
	await params.setOption("thought_level", target.thinking).catch(async (error: unknown) => {
		if (previousModel !== undefined && previousModel !== target.modelId)
			await params.setOption("model", previousModel).catch(() => {});
		throw error;
	});
}

/** Selects the account for a new ACP launch (pool off = no account; throws when every account is blocked or the pool is configured but broken). */
export function selectLaunchAccount(
	options: AgyOmpDriverOptions,
	now: number,
): { account?: AgyAccountEntry; appDataDir?: string } {
	const accounts = options.accounts;
	if (accounts === undefined) return {};
	const picked = accounts.selectAvailable(now);
	if (picked === null) throw Quota.allAccountsExhaustedError(accounts, now, options.timezone);
	if (picked === undefined) {
		const err = accounts.status(now)?.error;
		if (err !== undefined) throw new OmpDriverError("rpc_error", `agy account pool unavailable: ${err}`);
		return {};
	}
	return { account: picked, appDataDir: accounts.prepareAccountDir(picked) };
}

/** True when a live idle child should switch to `wanted` (current blocked, or primary unblocked over fallback). */
export function shouldSwitchAgyAccount(
	current: AgyAccountEntry | undefined,
	wanted: AgyAccountEntry | undefined,
	accounts: AgyAccountPool,
	now: number,
): boolean {
	return (
		current !== undefined &&
		wanted !== undefined &&
		current.name !== wanted.name &&
		(accounts.isBlocked(current.name, now) || (wanted.tier === "primary" && current.tier === "fallback"))
	);
}

/** Records tool start/end entries and events for one `tool_call`/`tool_call_update` frame. */
export function applyAgyToolUpdate(params: {
	update: Record<string, unknown>;
	entries: OmpEntry[];
	nextSeq: () => number;
	tools: Map<string, "open" | "done">;
	toolKeepalive: AgyToolKeepalive;
	model: string | undefined;
	provider: string;
	emit: (event: OmpEvent) => void;
}): void {
	const { update, entries, nextSeq, tools, toolKeepalive, model, provider, emit } = params;
	const callId = typeof update.toolCallId === "string" ? update.toolCallId : `agy-tool-${nextSeq()}`;
	const name = typeof update.name === "string" ? update.name : typeof update.title === "string" ? update.title : "tool";
	const args = update.rawInput ?? update.args ?? {};
	if (!tools.has(callId)) {
		tools.set(callId, "open");
		entries.push({
			id: `ag-${nextSeq()}`,
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: callId, name, arguments: args }],
				stopReason: "toolUse",
				provider,
				...(model === undefined ? {} : { model }),
			},
		});
		toolKeepalive.start(callId, name);
		emit({ type: "tool_execution_start", toolCallId: callId, toolName: name, args });
	}
	const status = update.status;
	if (tools.get(callId) !== "open" || (status !== "completed" && status !== "failed")) return;
	tools.set(callId, "done");
	const output = toolOutputOf(update);
	entries.push({
		id: `ag-${nextSeq()}`,
		type: "message",
		toolCallId: callId,
		toolName: name,
		message: { role: "toolResult", content: [{ type: "text", text: output ?? "" }] },
	});
	toolKeepalive.end(callId);
	emit({
		type: "tool_execution_end",
		toolCallId: callId,
		toolName: name,
		result: output,
		...(status === "failed" ? { isError: true } : {}),
	});
}

/** The final's `usage`: absent when the turn neither called the model nor rotated. */
export const usageField = (turn: PendingTurn): { usage?: OmpTurnUsage } =>
	turn.usage.calls === 0 && !turn.usage.rotated ? {} : { usage: { ...turn.usage } };

/** Accumulates one prompt reply's token usage into the turn summary. */
export function addAgyUsage(target: OmpTurnUsage, usage: OmpUsage | undefined): void {
	if (usage === undefined) return;
	// No numeric field means no model call (e.g. `usage: {}`): counting it inflates call counts and blocks quota-switch retries.
	if (!Object.values(usage).some((value) => typeof value === "number")) return;
	target.calls += 1;
	target.input += usage.input ?? 0;
	target.cacheRead += usage.cacheRead ?? 0;
	target.output += usage.output ?? 0;
}

/** Appends an assistant message entry when a prompt reply produced text or usage, and emits `message_end`. */
export function pushAgyAssistantEntry(params: {
	entries: OmpEntry[];
	nextSeq: () => number;
	text: string;
	succeeded: boolean;
	provider: string;
	model: string | undefined;
	usage: OmpUsage | undefined;
	emit?: (event: OmpEvent) => void;
}): void {
	const { entries, nextSeq, text, succeeded, provider, model, usage, emit } = params;
	if (text.trim() === "" && usage === undefined) return;
	const message = {
		role: "assistant",
		content: [{ type: "text", text }],
		stopReason: succeeded ? "stop" : "error",
		provider,
		...(model === undefined ? {} : { model }),
		...(usage === undefined ? {} : { usage }),
	};
	entries.push({ id: `ag-${nextSeq()}`, type: "message", message });
	emit?.({ type: "message_end", message });
}

/** Handles a 429 rate-limit: marks exhausted, retries pre-tool on next account, or fails safely after tools. */
export async function handleAgyQuotaSwitch(
	host: QuotaSwitchHost,
	turn: PendingTurn,
	client: AgyAcpClient,
): Promise<void> {
	if (host.activeTurn() !== turn || turn.finished || turn.switchingClient === client) return;
	turn.switchingClient = client;
	const fail = (error?: string) => host.finish(turn, { opRef: turn.opRef, status: "error", text: "", error });
	const accounts = host.options.accounts;
	const current = host.currentAccount();
	if (turn.promptRejected) {
		host.options.log?.warn("agy.acp.prompt_rejected", {
			origin: host.options.originKey,
			account: current?.name,
			detail: turn.rateLimitDetail,
		});
		return fail(turn.rateLimit);
	}
	if (accounts === undefined || current === undefined) return fail(turn.rateLimit);
	const now = host.now();
	const resetMs = turn.rateLimitResetMs ?? Quota.DEFAULT_QUOTA_BLOCK_MS + Quota.QUOTA_RESET_BUFFER_MS;
	accounts.markExhausted(current.name, now + resetMs, turn.rateLimitDetail);
	if (turn.abortRequested || !host.started()) {
		host.dropSession(true);
		host.retireChild();
		turn.usage.rotated = true;
		host.finish(turn, { opRef: turn.opRef, status: "aborted", text: "", error: "cancelled" });
		return;
	}
	const next = accounts.selectAvailable(now);
	const plan = Resume.planAgyQuotaSwitch(host, turn, current, next, accounts, now);
	if (plan.action === "fail") {
		host.dropSession(true);
		host.retireChild();
		turn.usage.rotated = true;
		host.options.log?.warn("agy.account.switched", {
			origin: host.options.originKey,
			from: current.name,
			to: next?.name ?? "none",
			retry: false,
			hadToolCall: turn.hadToolCall,
		});
		host.finish(turn, { opRef: turn.opRef, status: "error", text: "", error: plan.error });
		return;
	}
	Resume.prepareTurnForSwitch(turn, plan.mode, host.emit);
	turn.promptReplied = Promise.withResolvers<void>();
	host.dropSession(false);
	const abortSwitch = (): void => {
		if (plan.drainedSteers > 0) turn.droppedSteers = (turn.droppedSteers ?? 0) + plan.drainedSteers;
		turn.usage.rotated = true;
		host.dropSession(true);
		host.finish(turn, { opRef: turn.opRef, status: "aborted", text: "", error: "cancelled" });
	};
	await host.withRespawnLock(async () => {
		try {
			if (host.activeClient() === client) await host.endClient(client);
			if (!host.started() || turn.abortRequested) return abortSwitch();
			const env = buildChildEnv(host.options.env, host.options.baseEnv);
			const executable = resolveAgyExecutable(host.options.agyExecutable, env);
			await host.launch(executable, env);
			const nextClient = host.activeClient();
			if (!host.started() || turn.abortRequested || !nextClient) {
				if (nextClient !== undefined) await host.endClient(nextClient);
				return abortSwitch();
			}
			host.options.log?.info("agy.account.switched", {
				origin: host.options.originKey,
				from: current.name,
				to: host.currentAccount()?.name,
				retry: true,
				attempt: turn.quotaSwitches,
				...(plan.mode === "midturn_resume" ? { mode: "midturn_resume" } : {}),
			});
			turn.switching = false;
			host.sendPrompt(nextClient, turn, plan.nextPrompt, plan.entryText);
		} catch (error) {
			if (plan.drainedSteers > 0) turn.droppedSteers = (turn.droppedSteers ?? 0) + plan.drainedSteers;
			host.dropSession(true);
			turn.usage.rotated = true;
			const msg = error instanceof Error ? error.message : String(error);
			host.finish(turn, { opRef: turn.opRef, status: "error", text: "", error: msg });
		} finally {
			turn.switching = false;
		}
	});
}
