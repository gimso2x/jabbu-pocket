import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { attempt } from "../attempt";
import { skipsLine } from "../omp/session-line-gate";
import { num, rec } from "../omp/type-guards";
import { USAGE_NEEDLE, usageOf } from "../turn/usage";
import { agyTranscriptFile } from "./agy-conversation";
import { CACHE_ENTRIES, fileCache, tailLines } from "./file-tail";
import { rows } from "./read-db";
import { sessionFileOf } from "./session-model";
import type { SnapshotDeps } from "./snapshot";
import type { ThreadInfo } from "./turn-board";

/**
 * The turn board's context bar (from modulor `Panel Load`): how full a conversation's omp session context is.
 * A running turn's numbers come from the daemon's `live` op (the last `OmpState.context` its mailbox heard, no new omp
 * call); an idle conversation's tokens from the session file's last assistant `usage` (input + cache read + cache
 * write), or a peer `agy` session's `transcript.jsonl`. When the window size is unknown on a peer thread, `tokensOnly`
 * keeps raw token counts without fabricating a percentage bar.
 */
export interface ContextLoad {
	/** Share of the window in use, 0-100 (unrounded; the bar rounds). */
	percent: number;
	/** Tokens in use, for the `200k+` mark. */
	tokens: number;
	/** True when window size is unknown (peer fallback): show token count badge without percentage bar. */
	tokensOnly?: true;
}

/** The daemon's `live` op ({@link SnapshotDeps.callDaemon}): bounded so a wedged daemon cannot hold a snapshot. */
const LIVE_TIMEOUT_MS = 800;

/** Window per origin as its last `live` answer said, with the model it ran then (a changed model forgets it). */
const windows = new Map<string, { window: number; model: string | undefined }>();
const usageCache = fileCache<number | undefined>();

const count = (value: unknown): number | undefined => {
	const n = num(value);
	return n !== undefined && n >= 0 ? n : undefined;
};
const sum = (...values: unknown[]): number => values.reduce<number>((total, value) => total + (count(value) ?? 0), 0);

/** Test seam: module-level learned windows and read usage persist across tests with no TTL, so each test must start empty. */
export function clearContextLoad(): void {
	windows.clear();
	usageCache.clear();
}

/**
 * First positive `pick(record)` walking the JSONL tail newest-first (unparseable lines skipped); undefined when none.
 * A long, closed line holding none of `needles` cannot carry a record `pick` counts, so it is not parsed.
 */
function newestTokens(
	file: string,
	pick: (record: Record<string, unknown>) => number,
	needles: readonly string[],
): number | undefined {
	return usageCache.get(file, (size) => {
		for (const line of tailLines(file, size).reverse()) {
			if (skipsLine(line, needles)) continue;
			const parse = (): unknown => JSON.parse(line);
			const total = pick(rec(attempt(parse, () => undefined)));
			if (total > 0) return total;
		}
		return undefined;
	});
}

/** Context tokens of the newest assistant message with usage in the tail of `file`; undefined when it has none. */
const lastUsageTokens = (file: string): number | undefined =>
	newestTokens(
		file,
		(record) => {
			const usage = record.type === "message" ? usageOf(record) : undefined;
			return sum(usage?.input, usage?.cacheRead, usage?.cacheWrite);
		},
		USAGE_NEEDLE,
	);

/** Context tokens of the newest `PLANNER_RESPONSE` in an `agy` `transcript.jsonl` (`input_tokens + cache_read_tokens`). */
const lastAgyUsageTokens = (file: string): number | undefined =>
	newestTokens(
		file,
		({ type, input_tokens, cache_read_tokens, cache_write_tokens }) =>
			type === "PLANNER_RESPONSE" ? sum(input_tokens, cache_read_tokens, cache_write_tokens) : 0,
		['"PLANNER_RESPONSE"'],
	);

/** The install a thread belongs to (this one or a peer): its home, its ledger, and how to ask its daemon. */
interface Install {
	homeDir: string;
	db: () => Database | undefined;
	isPeer: boolean;
}

/** The context the thread's daemon reports for its running turn (`{ ok, live: { context } }`), and its window size. */
async function liveContext(
	origin: string,
	homeDir: string,
	callDaemon: SnapshotDeps["callDaemon"],
): Promise<{ load: ContextLoad | undefined; window: number } | undefined> {
	// A daemon that cannot answer leaves the session file's reading; the status card already says the daemon is down.
	const socket = join(homeDir, "jabbu.sock");
	const answer = rec(await callDaemon(socket, { op: "live", origin }, LIVE_TIMEOUT_MS).catch(() => undefined));
	const context = rec(rec(answer.ok === true ? answer.live : undefined).context);
	const [window, tokens] = [count(context.window), count(context.tokens)];
	if (window === undefined || window === 0) return undefined;
	const load =
		tokens === undefined ? undefined : { tokens, percent: count(context.percent) ?? (tokens / window) * 100 };
	return { window, load };
}

/** Tokens in the context of an idle conversation, from its session file. */
function idleTokens(origin: string, { homeDir, db: open, isPeer }: Install): number | undefined {
	const db = open();
	if (db === undefined) return undefined;
	const [row] = rows<{ sessionDir: string; sessionFile: string | null }>(
		db,
		"SELECT session_dir AS sessionDir, session_file AS sessionFile FROM origins WHERE origin_key = ?",
		origin,
	);
	if (row === undefined) return undefined;
	const file = sessionFileOf(row);
	const tokens = file === undefined ? undefined : lastUsageTokens(file);
	if (tokens !== undefined || !isPeer) return tokens;
	const agyFile = agyTranscriptFile(row.sessionDir, homeDir);
	return agyFile === undefined ? undefined : lastAgyUsageTokens(agyFile);
}

async function loadOf(
	thread: ThreadInfo,
	install: Install,
	callDaemon: SnapshotDeps["callDaemon"] | undefined,
): Promise<ContextLoad | undefined> {
	const key = thread.originKey;
	const origin = thread.install === undefined ? key : key.slice(thread.install.length + 1);
	const model = thread.model?.model;
	const context =
		callDaemon !== undefined && thread.openCount > 0
			? await liveContext(origin, install.homeDir, callDaemon)
			: undefined;
	if (context !== undefined) {
		const [oldest] = windows.keys();
		if (!windows.has(key) && windows.size >= CACHE_ENTRIES && oldest !== undefined) windows.delete(oldest);
		windows.set(key, { window: context.window, model });
		return context.load;
	}
	const known = windows.get(key);
	const window = known?.model === model ? known?.window : undefined;
	if (!install.isPeer && window === undefined) return undefined;
	const tokens = idleTokens(origin, install);
	if (tokens === undefined) return undefined;
	return window === undefined ? { tokens, percent: 0, tokensOnly: true } : { tokens, percent: (tokens / window) * 100 };
}

/**
 * `section` with a {@link ContextLoad} on own and peer threads that have one. Display only: a thread whose session file
 * cannot be read simply has no bar. The daemon is asked only with `deps.usageLimits`.
 */
export async function withContextLoad<T extends { threads: ThreadInfo[] }>(
	section: T,
	db: Database,
	deps: Pick<SnapshotDeps, "callDaemon" | "homeDir" | "usageLimits" | "peers">,
): Promise<T> {
	const opened = new Map<string, Database | undefined>();
	const openPeer = (home: string): Database | undefined => {
		if (!opened.has(home)) {
			const dbPath = join(home, "jabbu.db");
			const open = () => (existsSync(dbPath) ? new Database(dbPath, { readonly: true, strict: true }) : undefined);
			opened.set(
				home,
				attempt(open, () => undefined),
			);
		}
		return opened.get(home);
	};
	const installs = new Map<string | undefined, Install>([
		[undefined, { homeDir: deps.homeDir, db: () => db, isPeer: false }],
		...(deps.peers ?? []).map(({ name, home }): [string, Install] => [
			name,
			{ homeDir: home, db: () => openPeer(home), isPeer: true },
		]),
	]);
	const callDaemon = deps.usageLimits === true ? deps.callDaemon : undefined;
	try {
		const threads = await Promise.all(
			section.threads.map(async (thread) => {
				const install = installs.get(thread.install);
				const context =
					install === undefined ? undefined : await loadOf(thread, install, callDaemon).catch(() => undefined);
				return context === undefined ? thread : { ...thread, context };
			}),
		);
		return { ...section, threads };
	} finally {
		for (const handle of opened.values()) handle?.close();
	}
}
