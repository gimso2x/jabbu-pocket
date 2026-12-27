import { Database } from "bun:sqlite";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { attempt, errorMessage } from "../attempt";
import { loadConfig, SETTINGS_ONLY, timezoneOfHome } from "../config";
import { sessionToResume } from "../core/mailbox-types";
import { callDaemon, ipcErrorSuffix } from "../daemon/ipc";
import { escapeControl } from "../escape-control";
import { withOmpProfile } from "../omp/env";
import { readFileRange } from "../omp/tail-scan";
import { rec, str } from "../omp/type-guards";
import type { OriginRow } from "../store/db-rows";
import { CliExit, fail, out, warn, wholeNumber } from "./command";
import { isUnreadableDatabase } from "./db-error";
import { agentsCommand } from "./lanes-agents";
import { summarizeEntry, tailBacklog } from "./session-lines";
import { LANES_USAGE } from "./usage";

/** How often the followed file is re-stat'ed; new entries show well within 2 s. */
const POLL_MS = 250;
/** How long the daemon may take to name the open file before the rule-only choice is used. */
const DAEMON_ASK_MS = 3_000;
/** `lane_attach` without `--wait`: the abort and the child stop. */
const ATTACH_MS = 60_000;
/** `lane_attach --wait`: the running turn may take this long to end. */
const ATTACH_WAIT_MS = 60 * 60_000;
const DEFAULT_LINES = 10;

/** Test seam of `lanesCommand`. */
export interface LanesDeps {
	write?: (line: string) => void;
	error?: (line: string) => void;
	/** Stops the watch; absent = Ctrl-C / SIGTERM of this process. */
	signal?: AbortSignal;
	/** The file the daemon's running child of `originKey` has open; absent = the daemon socket of `homeDir`. */
	askDaemon?: (originKey: string) => Promise<DaemonAnswer>;
	/** The environment of the omp command `lanes attach` runs; absent = `process.env`. */
	env?: Record<string, string | undefined>;
	/** The omp command `lanes attach` runs (before `--resume …`); absent = the daemon's `ompExecutable` from config. */
	ompCommand?: string[];
}

/** Where the lines of a `lanes` command go. */
export const sinks = ({ write = out, error = warn }: LanesDeps): Required<Pick<LanesDeps, "write" | "error">> => ({
	write,
	error,
});

/** `open`: the running child's file; `none`: the daemon runs no child for it; `down`: no daemon answered; `error`: the daemon answered, but the lookup failed. */
export type DaemonAnswer =
	| { kind: "open"; file: string }
	| { kind: "none" }
	| { kind: "down"; reason: string }
	| { kind: "error"; reason: string };

async function askDaemonSocket(homeDir: string, originKey: string): Promise<DaemonAnswer> {
	const socket = join(homeDir, "jabbu.sock");
	if (!existsSync(socket)) return { kind: "down", reason: "no socket" };
	let response: Record<string, unknown>;
	try {
		response = rec(await callDaemon(socket, { op: "session_file", origin: originKey }, DAEMON_ASK_MS));
	} catch (error) {
		return { kind: "down", reason: errorMessage(error) };
	}
	if (response.ok !== true) return { kind: "error", reason: str(response.error) ?? "bad response" };
	const file = str(response.sessionFile);
	return file === undefined ? { kind: "none" } : { kind: "open", file };
}

/**
 * The origin `target` names: a lane name (`lanes.name`) first, else an origin key. Read from a read-only connection,
 * so watching never writes the ledger. Undefined when neither matches.
 */
export function resolveWatchTarget(homeDir: string, target: string): { origin: OriginRow; lane?: string } | undefined {
	const db = new Database(join(homeDir, "jabbu.db"), { readonly: true, strict: true });
	try {
		const lane = db.query("SELECT origin_key FROM lanes WHERE name = ?").get(target) as { origin_key: string } | null;
		const originKey = lane?.origin_key ?? target;
		const origin = db
			.query(
				"SELECT origin_key AS originKey, epoch, session_dir AS sessionDir, updated_at AS updatedAt, session_file AS sessionFile, model, thinking FROM origins WHERE origin_key = ?",
			)
			.get(originKey) as OriginRow | null;
		if (origin === null) return undefined;
		return lane === null ? { origin } : { origin, lane: target };
	} finally {
		db.close();
	}
}

/** The file `jabbu-pocket lanes watch` follows, how it names the target, and why that file. */
export type WatchPick = { file: string; label: string; source: string };

export async function pickOriginFile(homeDir: string, target: string, deps: LanesDeps): Promise<WatchPick> {
	const found = resolveWatchTarget(homeDir, target);
	if (found === undefined) fail(`no lane or origin named ${target}`);
	const { origin } = found;
	const answer = await (deps.askDaemon ?? ((key: string) => askDaemonSocket(homeDir, key)))(origin.originKey);
	if (answer.kind === "error") fail(`${target}: daemon session lookup failed (${answer.reason})`);
	const file = answer.kind === "open" ? answer.file : sessionToResume(origin);
	if (file === undefined || !existsSync(file)) fail(`${target} has no session file yet (${file ?? origin.sessionDir})`);
	const source =
		answer.kind === "open"
			? "open in the running child"
			: answer.kind === "none"
				? "no running child; the file the next child resumes"
				: `no answer from the daemon (${answer.reason}); the file the next child resumes`;
	const label = found.lane === undefined ? origin.originKey : `lane ${found.lane} (${origin.originKey})`;
	return { file, label, source };
}

function linesOf(chunk: string, timezone: string): string[] {
	const lines: string[] = [];
	for (const raw of chunk.split("\n")) {
		if (raw.trim() === "") continue;
		const record = attempt(
			() => ({ value: JSON.parse(raw) as unknown }),
			() => undefined,
		);
		if (record === undefined) lines.push(`(unreadable session line, ${raw.length} chars)`);
		else lines.push(...summarizeEntry(record.value, timezone));
	}
	return lines;
}

/**
 * Follows `file` from its current end: complete new lines are summarized and written as they land; a trailing partial line waits for its newline. Resolves when `signal` aborts, or when the file is deleted mid-watch (gc prunes previous-epoch session dirs): one line, then it stops instead of spewing the ENOENT stack every tick. Only ever opens the file read-only.
 */
function follow(
	file: string,
	start: number,
	timezone: string,
	write: (line: string) => void,
	signal: AbortSignal,
): Promise<void> {
	let offset = start;
	let pending = Buffer.alloc(0);
	const tick = () => {
		try {
			const size = statSync(file).size;
			if (size < offset) {
				// Rewritten shorter (not omp's append-only writing): start over from its new end.
				write(`(session file shrank ${offset} -> ${size} bytes; following from the new end)`);
				offset = size;
				pending = Buffer.alloc(0);
				return;
			}
			if (size === offset) return;
			const data = Buffer.concat([pending, readFileRange(file, offset, size)]);
			offset = size;
			const cut = data.lastIndexOf(0x0a);
			pending = cut === -1 ? data : data.subarray(cut + 1);
			if (cut === -1) return;
			for (const line of linesOf(data.subarray(0, cut).toString("utf8"), timezone)) write(line);
		} catch {
			write("(session file gone; stopping watch)");
			stop();
		}
	};
	const { promise, resolve } = Promise.withResolvers<void>();
	const timer = setInterval(tick, POLL_MS);
	const stop = () => {
		clearInterval(timer);
		resolve();
	};
	if (signal.aborted) stop();
	else signal.addEventListener("abort", stop, { once: true });
	return promise;
}

function processSignal(): AbortSignal {
	const controller = new AbortController();
	const stop = () => controller.abort();
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	return controller.signal;
}

async function watchCommand(args: string[], homeDir: string, deps: LanesDeps): Promise<number> {
	const { write } = sinks(deps);
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: { lines: { type: "string" } },
	});
	const [target, ...extra] = positionals;
	if (target === undefined || extra.length > 0) fail("one <lane|origin> expected (jabbu-pocket --help)", 2);
	const backlog = wholeNumber(values.lines, DEFAULT_LINES, "--lines must be a whole number >= 0", 0, Number.MAX_VALUE);
	if (!existsSync(join(homeDir, "jabbu.db"))) fail(`no jabbu.db in ${escapeControl(homeDir)}`);
	const picked = await pickOriginFile(homeDir, target, deps).catch((error) => {
		throw isUnreadableDatabase(error) ? new CliExit(1, `jabbu.db cannot be opened: ${error.message}`) : error;
	});
	const { file, label, source } = picked;
	const timezone = timezoneOfHome(homeDir);
	write(`watching ${label}`);
	write(`file ${file} — ${source}`);
	// A partial last line is left for `follow`: the backlog ends, and following starts, right after the last newline.
	// The backlog is read from the tail, never the whole file (a 300 MB session used to cost ~30 s before the
	// first line); `tailBacklog` returns no lines when the backlog is 0.
	const { lines, start } = tailBacklog(file, statSync(file).size, backlog, timezone);
	for (const line of lines) write(line);
	await follow(file, start, timezone, write, deps.signal ?? processSignal());
	return 0;
}

/** Why the daemon refused, with its next step. */
const refusal = (answer: unknown): string => `${str(rec(answer).error) ?? "bad response"}${ipcErrorSuffix(answer)}`;

/** The `*.jsonl` files of `dir` now (none for a missing dir). */
function sessionFilesIn(dir: string): Set<string> {
	if (!existsSync(dir)) return new Set();
	return new Set(
		readdirSync(dir)
			.filter((name) => name.endsWith(".jsonl"))
			.map((name) => join(dir, name)),
	);
}

/**
 * `jabbu-pocket lanes attach <lane>`: asks the daemon (`lane_attach`) to release the lane, runs `omp --resume <file>` in this
 * terminal in the lane's worktree, then gives the lane back (`lane_detach`) with the session files omp created
 * meanwhile. The daemon's answer is the only signal: nothing is guessed from files or mtimes.
 */
async function attachCommand(args: string[], homeDir: string, deps: LanesDeps): Promise<number> {
	const { write, error } = sinks(deps);
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: { wait: { type: "boolean" }, "keep-paused": { type: "boolean" } },
	});
	const [lane, ...extra] = positionals;
	if (lane === undefined || extra.length > 0) fail("one <lane> expected (jabbu-pocket --help)", 2);
	const wait = values.wait === true;
	const config = loadConfig(homeDir, SETTINGS_ONLY);
	const socket = join(homeDir, "jabbu.sock");
	if (!existsSync(socket)) fail("the daemon is not running (no jabbu.sock); attach needs it to release the lane");
	const ompCommand = deps.ompCommand ?? [config.ompExecutable];
	const env =
		deps.ompCommand === undefined
			? withOmpProfile(deps.env ?? process.env, config.ompProfile)
			: (deps.env ?? process.env);
	const answer = await callDaemon(
		socket,
		{ op: "lane_attach", lane, pid: process.pid, wait, keepPaused: values["keep-paused"] === true },
		wait ? ATTACH_WAIT_MS : ATTACH_MS,
	).catch((cause) => fail(`no answer from the daemon (${errorMessage(cause)})`));
	const { ok, ...released } = rec(answer);
	const [sessionFile, cwd, sessionDir] = [str(released.sessionFile), str(released.cwd), str(released.sessionDir)];
	if (ok !== true || sessionFile === undefined || cwd === undefined || sessionDir === undefined) fail(refusal(answer));
	write(`attached lane ${lane}: ${sessionFile}`);
	write("the lane is paused; quit omp to hand it back");
	const before = sessionFilesIn(sessionDir);
	// Ctrl-C belongs to omp in this terminal: this process must live on to hand the lane back.
	const ignore = () => {};
	process.on("SIGINT", ignore);
	let code: number;
	try {
		const child = Bun.spawn([...ompCommand, "--resume", sessionFile, "--session-dir", sessionDir], {
			cwd,
			env,
			stdio: ["inherit", "inherit", "inherit"],
		});
		code = await child.exited;
	} catch (cause) {
		error(`lanes attach: omp did not start (${errorMessage(cause)})`);
		code = -1;
	} finally {
		process.off("SIGINT", ignore);
	}
	const newFiles = [...sessionFilesIn(sessionDir)].filter((file) => !before.has(file)).sort();
	const answered = await callDaemon(socket, { op: "lane_detach", lane, sessionFile, newFiles }, ATTACH_MS).catch(
		(cause) =>
			fail(
				`could not hand the lane back (${errorMessage(cause)}); the daemon takes it back within a minute after this process exits`,
			),
	);
	const back = rec(answered);
	if (back.ok !== true) fail(`hand-back refused: ${refusal(answered)}`);
	write(`handed lane ${lane} back${newFiles.length > 0 ? ` (new session files: ${newFiles.join(", ")})` : ""}`);
	if (typeof back.text === "string") write(back.text);
	if (code > 0) error(`lanes attach: omp exited ${code}`);
	return code === 0 ? 0 : 1;
}

/** Each `lanes` verb; what it `fail`s with is printed after `lanes <sub>: `. */
const LANE_COMMANDS: Record<string, (args: string[], homeDir: string, deps: LanesDeps) => Promise<number>> = {
	watch: watchCommand,
	attach: attachCommand,
	agents: (args, homeDir, deps) =>
		agentsCommand(args, homeDir, sinks(deps), (target) => pickOriginFile(homeDir, target, deps)),
};

/** `jabbu-pocket lanes <sub>`: `watch`, `attach` and `agents`. */
export async function lanesCommand(args: string[], homeDir: string, deps: LanesDeps = {}): Promise<number> {
	const [sub, ...rest] = args;
	const run = sub !== undefined && Object.hasOwn(LANE_COMMANDS, sub) ? LANE_COMMANDS[sub] : undefined;
	if (run !== undefined)
		return await run(rest, homeDir, deps).catch((stopped) => {
			if (!(stopped instanceof CliExit)) throw stopped;
			sinks(deps).error(`lanes ${sub}: ${stopped.message}`);
			return stopped.code;
		});
	// No subcommand (or `--help`) prints usage; an unknown one is a one-line usage error like every other command.
	if (sub === undefined || sub === "--help") {
		process.stderr.write(`usage: jabbu-pocket lanes\n${LANES_USAGE}`);
		return 0;
	}
	warn(`lanes: unknown subcommand ${sub} (jabbu-pocket --help)`);
	return 2;
}
