import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { attempt } from "../attempt";
import { errorText, oneLine } from "../channel/text";
import type { LiveView } from "../core/live-turn";
import { parseChatOrigin } from "../core/origin-key";
import { DEFAULT_APP_DATA_PREFIX } from "../omp/agy-account-pool";
import { readAgyPointer } from "../omp/agy-quota";
import { type Json, readTailJsonlRecordsUntil } from "../omp/jsonl";
import { isRecord, list, rec, str } from "../omp/type-guards";
import { readAgyAccountsBlock } from "../ops/usage-limits-agy";
import { maskPersonal, redact } from "../redact";
import { maskingReplacer } from "../redact-json";
import {
	type ConversationPage,
	type ConversationPart,
	type Dialog,
	mask,
	OUTPUT_CHARS,
	pageCovered,
	pageOf,
	SUMMARY_CHARS,
	type ToolPart,
	textPart,
	turnsOf,
} from "./conversation-page";
import { gatedLive } from "./live-gate";
import type { PeerInstall } from "./peers";

/**
 * Peer routing (`<peer>:<origin>`) and `agy` transcript fallback (`agy-conversation.json` -> `transcript.jsonl`)
 * for the dashboard's 대화 tab and live stream. Read-only, every string masked before truncation.
 */

const CONVERSATION_ID = /^[A-Za-z0-9_-]{8,}$/;
const ACCOUNT_NAME = /^[A-Za-z0-9_-]+$/;
const APP_DATA_PREFIX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
const PEER_LIVE_PREFIX = /^[^:/\s]{1,20}:/;
const LIVE_ORIGIN = /^(?:monitor\/[^/]+|jabbu\/task\/[^/]+|jabbu\/work\/[^/]+|review\/skills)$/;
const SUMMARY_KEYS = ["toolSummary", "Path", "CommandLine", "query", "Description", "Action", "i"] as const;

/**
 * Origins the dashboard subscribes to live (optionally `<peer>:`-prefixed): chat origins, `review/skills`,
 * and the daemon's `monitor/`, `jabbu/task/` and `jabbu/work/` keys with a single-segment tail.
 */
export function isLiveOrigin(key: string): boolean {
	const inner = key.replace(PEER_LIVE_PREFIX, "");
	return parseChatOrigin(inner) !== undefined || LIVE_ORIGIN.test(inner);
}

/** Where a peer install is: all the routing needs of it. */
type PeerPlace = Pick<PeerInstall, "name" | "home" | "ssh">;

export interface ThreadConversationOptions {
	peers?: readonly PeerPlace[];
	geminiDir?: string;
	appDataPrefix?: string;
}

const cut = (text: string, limit: number): string => {
	const masked = mask(text);
	return masked.length > limit ? masked.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "") : masked;
};

/**
 * Resolves `<peer>:<origin>` to `{ homeDir, originKey }`; returns `undefined` for an unknown peer prefix, and for a
 * remote (`ssh`) peer, whose home is a path on another host.
 */
export function resolvePeerOrigin(
	homeDir: string,
	originKey: string,
	peers: readonly PeerPlace[] = [],
): { homeDir: string; originKey: string } | undefined {
	const prefix = /^([^:/]*):/.exec(originKey)?.[1];
	const peer = prefix === undefined ? undefined : peers.find(({ name }) => name === prefix);
	if (peer?.ssh !== undefined) return undefined;
	if (peer !== undefined) return { homeDir: peer.home, originKey: originKey.slice(peer.name.length + 1) };
	return prefix !== undefined && peers.length > 0 ? undefined : { homeDir, originKey };
}

/** The dashboard's copy of a live view: personal data masked too (chat reads the same view without it). */
const maskLive = (view: LiveView): LiveView => ({
	...view,
	text: maskPersonal(view.text),
	thinking: maskPersonal(view.thinking),
	toolCalls: view.toolCalls.map((call) => ({ ...call, summary: maskPersonal(call.summary) })),
	running: view.running.map((tool) => ({
		...tool,
		summary: maskPersonal(tool.summary),
		outputTail: maskPersonal(tool.outputTail),
	})),
	done: view.done.map((tool) => ({ ...tool, summary: maskPersonal(tool.summary) })),
	...(view.retry === undefined ? {} : { retry: { ...view.retry, error: maskPersonal(view.retry.error) } }),
});

/** Reads `live` view from the own or peer daemon socket; returns `null` for a peer {@link resolvePeerOrigin} refuses. */
export async function readThreadLive(
	homeDir: string,
	originKey: string,
	ask: (socketPath: string, request: unknown, timeoutMs?: number) => Promise<unknown>,
	peers: readonly PeerPlace[] = [],
): Promise<LiveView | null> {
	const target = resolvePeerOrigin(homeDir, originKey, peers);
	if (target === undefined) return null;
	const failed = (error: unknown, cause?: unknown): never => {
		const why = error === undefined ? "" : oneLine(errorText(error), 120);
		throw new Error(`daemon live op failed${why === "" && cause === undefined ? "" : `: ${why}`}`, { cause });
	};
	const view = await gatedLive(target.homeDir, target.originKey, async () => {
		const request = { op: "live", origin: target.originKey };
		const answer = await ask(join(target.homeDir, "jabbu.sock"), request, 800).catch((error) => failed(error, error));
		if (!isRecord(answer) || answer.ok !== true) return failed(str(rec(answer).error));
		// A daemon from before the running flag answers without it; that stays the old idle reading.
		return { live: (answer.live ?? null) as LiveView | null, running: answer.running === true };
	});
	return view === null ? null : maskLive(view);
}

/** Opens the own or peer `jabbu.db` read-only and returns `{ homeDir, sessionDir, sessionFile }` for `originKey`. */
export function lookupOriginSession(
	homeDir: string,
	originKey: string,
	peers?: readonly PeerPlace[],
):
	| { ok: true; homeDir: string; sessionDir: string; sessionFile: string | null }
	| { ok: false; error: "no_database" | "unknown_origin" } {
	const target = resolvePeerOrigin(homeDir, originKey, peers);
	if (target === undefined) return { ok: false, error: "unknown_origin" };
	const dbPath = join(target.homeDir, "jabbu.db");
	if (!existsSync(dbPath)) return { ok: false, error: "no_database" };
	using db = new Database(dbPath, { readonly: true, strict: true });
	const origin = db
		.query<{ sessionDir: string; sessionFile: string | null }, [string]>(
			"SELECT session_dir AS sessionDir, session_file AS sessionFile FROM origins WHERE origin_key = ?",
		)
		.get(target.originKey);
	return origin === null ? { ok: false, error: "unknown_origin" } : { ok: true, homeDir: target.homeDir, ...origin };
}

/** Resolves `<geminiDir>/<appDataDir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl` from `agy-conversation.json`. */
export function agyTranscriptFile(
	sessionDir: string,
	homeDir: string,
	options?: Pick<ThreadConversationOptions, "geminiDir" | "appDataPrefix">,
): string | undefined {
	const pointer = readAgyPointer(join(sessionDir, "agy-conversation.json"));
	if (pointer === undefined || !CONVERSATION_ID.test(pointer.conversationId)) return undefined;
	let appDataDir = "antigravity-cli";
	if (pointer.account !== undefined) {
		// Only a missing setting takes the default: a `null` one is a broken setting, like any other non-string.
		const { appDataPrefix: configured = DEFAULT_APP_DATA_PREFIX } = readAgyAccountsBlock(homeDir) ?? {};
		const prefix: unknown = options?.appDataPrefix ?? configured;
		if (typeof prefix !== "string" || !APP_DATA_PREFIX.test(prefix) || prefix.includes("..")) return undefined;
		if (!ACCOUNT_NAME.test(pointer.account)) return undefined;
		appDataDir = `${prefix}${pointer.account}`;
	}
	const geminiDir = options?.geminiDir ?? join(process.env.HOME ?? homedir(), ".gemini");
	const logs = join(geminiDir, appDataDir, "brain", pointer.conversationId, ".system_generated", "logs");
	const file = join(logs, "transcript.jsonl");
	return existsSync(file) ? file : undefined;
}

const extractUserRequest = (raw: string): string =>
	(/<USER_REQUEST>([\s\S]*)<\/USER_REQUEST>/.exec(raw)?.[1] ?? raw).trim();

/** agy may hand a string over already JSON-quoted: the text inside; the raw string when it is not. */
function unquoteArg(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length < 2 || !value.startsWith('"') || !value.endsWith('"'))
		return str(value);
	const parse = (): unknown => JSON.parse(value);
	return str(attempt(parse, () => undefined)) ?? value;
}

function toolSummaryOf(args: unknown): string {
	if (!isRecord(args)) return "";
	const named = SUMMARY_KEYS.map((key) => unquoteArg(args[key])?.trim()).find(Boolean);
	if (named !== undefined) return named;
	if (Object.keys(args).length === 0) return "";
	// agy may hand a value over already JSON-quoted: a secret inside one is found on the unquoted text.
	const plain = Object.fromEntries(
		Object.entries(args).map(([key, value]) => {
			const inner = unquoteArg(value);
			const hidden = inner !== undefined && inner !== value && redact(inner) !== inner;
			return [key, hidden ? JSON.stringify(redact(inner)) : value];
		}),
	);
	return JSON.stringify(plain, maskingReplacer()).replace(/\s+/g, " ");
}

/** An `agy` transcript's dialogs, in file order. */
function buildAgyDialogs(entries: Json[]): Dialog<{ at: number; parts: ConversationPart[] }>[] {
	const dialogs: Dialog<{ at: number; parts: ConversationPart[] }>[] = [];
	let pendingTools: ToolPart[] = [];
	entries.forEach((entry, index) => {
		const at = Date.parse(str(entry.created_at) ?? "");
		if (Number.isNaN(at)) return;
		const firstId = typeof entry.step_index === "number" ? `s${entry.step_index}` : `#${index}`;
		const [content, error] = [str(entry.content) ?? "", str(entry.error) ?? ""];
		if (entry.type === "USER_INPUT") {
			pendingTools = [];
			dialogs.push({ firstId, user: { at, text: extractUserRequest(content) }, rest: [] });
		} else if (entry.type === "PLANNER_RESPONSE") {
			if (dialogs.length === 0) dialogs.push({ firstId, rest: [] });
			pendingTools = list(entry.tool_calls)
				.filter(isRecord)
				.map((call) => ({
					kind: "tool",
					name: mask(str(call.name) ?? "tool"),
					summary: cut(toolSummaryOf(call.args), SUMMARY_CHARS),
					output: "",
					error: false,
					running: true,
				}));
			const said = content.trim() === "" && entry.status === "ERROR" ? error : content;
			const parts = [...textPart("thinking", entry.thinking), ...textPart("text", said), ...pendingTools];
			dialogs.at(-1)?.rest.push({ at, parts });
		} else if (entry.type === "GENERIC") {
			const tool = pendingTools.shift();
			if (tool === undefined) return;
			tool.output = cut(content || error, OUTPUT_CHARS);
			tool.running = entry.status === "RUNNING" || undefined;
			tool.error = entry.status === "ERROR";
		}
	});
	return dialogs;
}

/** Reads an `agy` `transcript.jsonl` into masked dialog turns matching `readSessionConversation`. */
export function readAgyConversation(file: string, before?: string): ConversationPage {
	// The page is the last turns: read the transcript's tail and widen the window until the page (plus one guard
	// dialog the window may have cut mid-turn) is covered; a small transcript reads whole at the first window.
	const { records, wholeFile } = readTailJsonlRecordsUntil(file, (found) =>
		pageCovered(buildAgyDialogs(found), before),
	);
	const { page, cursor } = pageOf(buildAgyDialogs(records), wholeFile, before);
	const turns = page.flatMap((dialog) =>
		turnsOf(dialog, { at: dialog.rest[0]?.at, parts: dialog.rest.flatMap(({ parts }) => parts) }),
	);
	return { ok: true, turns, cursor };
}
