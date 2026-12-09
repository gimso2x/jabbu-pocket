import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { errorText, oneLine } from "../channel/text";
import { callDaemon } from "../daemon/ipc";
import { herdrSshArgv, type ProcessRunner, realProcessRunner, SESSION_TAIL_TIMEOUT_MS } from "../dispatch/omp";
import { parseSessionLine, SESSION_TAIL_MAX_BYTES } from "../omp/session-tail";
import { isRecord } from "../omp/type-guards";
import { lookupOriginSession, resolvePeerOrigin, type ThreadConversationOptions } from "./agy-conversation";
import { type Json, TAIL_WINDOW_BYTES } from "./jsonl";
import {
	conversationFromRecords,
	conversationPageCovered,
	readThreadConversation,
	type ThreadConversation,
} from "./thread-conversation";

/**
 * The conversation tab for a remote lane: its session file lives on the `dispatchHosts` machine, so the tab reads the
 * file's tail over ssh with the established `python3 -` on-stdin pattern (no new host op: there is no remote list,
 * and the file is pinned or asked of the daemon instead). Read-only; nothing is cached.
 */

/**
 * A session file's tail on a remote host: the last `maxBytes` bytes as base64, whether that covers the whole file,
 * and whether the byte before the window is a newline (the first line is torn when it is not). Prints one JSON object:
 * `{"tail", "whole", "prevNewline"}` or `{"error": "..."}`. The path rides inside the program on stdin, never an argv
 * word (like `LAST_ASSISTANT_PY` in `session-tail.ts`).
 */
const REMOTE_TAIL_PY = `
import base64, json, os, sys
def tail(path, max_bytes):
    with open(path, "rb") as f:
        size = os.fstat(f.fileno()).st_size
        start = max(0, size - max_bytes)
        prev = True
        if start > 0:
            f.seek(start - 1)
            prev = f.read(1) == b"\\n"
        f.seek(start)
        return {"tail": base64.b64encode(f.read()).decode("ascii"), "whole": start == 0, "prevNewline": prev}
def main():
    args = json.loads(base64.b64decode(ARGS).decode("utf-8"))
    try:
        out = tail(args["path"], args["maxBytes"])
    except Exception as error:
        out = {"error": str(error)}
    sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode("utf-8"))
`;

/** Stdout kept for one remote tail read: the 4 MiB window as base64 (~5.6 MB) plus the JSON wrap. */
const REMOTE_TAIL_STDOUT_CAP = 6_000_000;

/** The whole `python3 -` program for one session path and byte window. */
function remoteTailProgram(path: string, maxBytes: number): string {
	const args = Buffer.from(JSON.stringify({ path, maxBytes }), "utf8").toString("base64");
	return `ARGS = "${args}"\n${REMOTE_TAIL_PY}\nmain()\n`;
}

interface RemoteTail {
	tail: string;
	whole: boolean;
	prevNewline: boolean;
}

/** One remote tail read: the last `maxBytes` of `path` on `sshTarget`; throws on an ssh, read, or output failure. */
async function readRemoteTail(
	sshTarget: string,
	path: string,
	maxBytes: number,
	run: ProcessRunner,
): Promise<RemoteTail> {
	const result = await run(herdrSshArgv(sshTarget, "python3", ["-"]), {
		stdin: remoteTailProgram(path, maxBytes),
		stdoutCap: REMOTE_TAIL_STDOUT_CAP,
		timeoutMs: SESSION_TAIL_TIMEOUT_MS,
	});
	if (result.timedOut) throw new Error("session read timed out");
	if (result.code !== 0) {
		const detail = oneLine(errorText(result.stderr ?? ""), 120);
		throw new Error(detail === "" ? "session read failed" : `session read failed: ${detail}`);
	}
	const parsed = parseSessionLine(result.stdout);
	if (parsed === undefined) throw new Error("session tail output is not JSON");
	if (typeof parsed.error === "string") throw new Error(parsed.error);
	if (typeof parsed.tail !== "string" || typeof parsed.whole !== "boolean" || typeof parsed.prevNewline !== "boolean")
		throw new Error("session tail output has no tail");
	return { tail: parsed.tail, whole: parsed.whole, prevNewline: parsed.prevNewline };
}

/** A remote tail as records: the first line dropped when the window starts mid-line, a torn last line skipped. */
function remoteTailRecords(tail: RemoteTail): Json[] {
	const lines = Buffer.from(tail.tail, "base64").toString("utf8").split("\n");
	if (!tail.whole && !tail.prevNewline) lines.shift();
	const records: Json[] = [];
	for (const line of lines) {
		const entry = parseSessionLine(line);
		if (entry !== undefined) records.push(entry);
	}
	return records;
}

/** A remote path inside the lane's remote session origin dir (any epoch); anything else is not the remote session file. */
function remoteSessionPath(file: string | null, originDir: string): string | undefined {
	return file?.startsWith(`${originDir}/`) ? file : undefined;
}

/** The `session_file` op's answer (the file the origin's running child has open); null when the daemon cannot say. */
async function daemonSessionFile(
	homeDir: string,
	originKey: string,
	ask: (socketPath: string, request: unknown, timeoutMs?: number) => Promise<unknown>,
): Promise<string | null> {
	let answer: unknown;
	try {
		// 800 ms bound, like the live op: a wedged daemon must not hold a read past the next tick.
		answer = await ask(join(homeDir, "jabbu.sock"), { op: "session_file", origin: originKey }, 800);
	} catch {
		return null;
	}
	if (!isRecord(answer) || answer.ok !== true) return null;
	return typeof answer.sessionFile === "string" ? answer.sessionFile : null;
}

/**
 * The `LaneMeta` remote fields of the lane behind `originKey` in `homeDir`'s db; undefined when it is not a remote
 * lane (no lane row, or no remote fields).
 */
function lookupLaneRemoteFields(
	homeDir: string,
	originKey: string,
): { host: string; remoteSessionDir: string } | undefined {
	const dbPath = join(homeDir, "jabbu.db");
	if (!existsSync(dbPath)) return undefined;
	const db = new Database(dbPath, { readonly: true, strict: true });
	try {
		const row = db.query<{ meta: string }, [string]>("SELECT meta FROM lanes WHERE origin_key = ?").get(originKey);
		if (row === null) return undefined;
		let meta: unknown;
		try {
			meta = JSON.parse(row.meta);
		} catch {
			return undefined;
		}
		if (!isRecord(meta) || typeof meta.host !== "string" || typeof meta.remoteSessionDir !== "string") return undefined;
		return { host: meta.host, remoteSessionDir: meta.remoteSessionDir };
	} finally {
		db.close();
	}
}

export interface RemoteConversationOptions extends ThreadConversationOptions {
	/** The live `dispatchHosts` (the ssh target of the lane's host); absent when the dashboard has no config. */
	dispatchHosts?: Record<string, { ssh: string }>;
	/** The process runner for the remote tail reads (test seam; the real runner by default). */
	run?: ProcessRunner;
	/** The daemon caller for the `session_file` op (test seam; `callDaemon` by default). */
	askDaemon?: (socketPath: string, request: unknown, timeoutMs?: number) => Promise<unknown>;
}

/**
 * Conversation of `originKey` (own or `<peer>:<origin>`): the local read first, and when it finds no session, a
 * remote lane's session read over ssh from its host — the pinned session file, else the file the daemon's running
 * child has open, else the distinct `remote_session` error. A remote lane's `task` calls render without the appended
 * sub-agent answers (its sub-agent files are on the host).
 */
export async function readThreadConversationAsync(
	homeDir: string,
	originKey: string,
	before?: string,
	opts?: RemoteConversationOptions,
): Promise<ThreadConversation> {
	const local = readThreadConversation(homeDir, originKey, before, opts);
	if (local.ok || local.error !== "no_session") return local;
	const target = resolvePeerOrigin(homeDir, originKey, opts?.peers);
	if (target === undefined) return { ok: false, error: "unknown_origin" };
	const found = lookupOriginSession(homeDir, originKey, opts?.peers);
	if (!found.ok) return found;
	const fields = lookupLaneRemoteFields(target.homeDir, target.originKey);
	if (fields === undefined) return { ok: false, error: "no_session" };
	const sshTarget = opts?.dispatchHosts?.[fields.host]?.ssh;
	if (sshTarget === undefined) return { ok: false, error: "remote_session" };
	// The meta dir is the frozen `e1` from the start: after a `/new` bump the pinned and live files live in `e2+`,
	// so containment is checked against the origin dir, which covers every epoch (r70 F2).
	const originDir = dirname(fields.remoteSessionDir);
	const sessionFile =
		remoteSessionPath(found.sessionFile, originDir) ??
		remoteSessionPath(
			await daemonSessionFile(target.homeDir, target.originKey, opts?.askDaemon ?? callDaemon),
			originDir,
		);
	if (sessionFile === undefined) return { ok: false, error: "remote_session" };
	const run = opts?.run ?? realProcessRunner;
	try {
		let windowBytes = TAIL_WINDOW_BYTES;
		for (;;) {
			const tail = await readRemoteTail(sshTarget, sessionFile, windowBytes, run);
			const records = remoteTailRecords(tail);
			if (tail.whole || conversationPageCovered(records, before) || windowBytes >= SESSION_TAIL_MAX_BYTES)
				return conversationFromRecords(records, tail.whole, before);
			windowBytes *= 2;
		}
	} catch {
		return { ok: false, error: "remote_session" };
	}
}
