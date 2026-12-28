import { captureTree, type ProcessTree, type ProcStat, signalTree } from "../core/terminate-tree";
import { redact, truncateUtf8 } from "../redact";
import { parseObject } from "./rpc-stream";
import { isRecord } from "./type-guards";

// The omp child the RPC client drives, and what the exit report keeps of it (`omp_exit` log, `rejectAll` message).

/** Bytes of the child's stderr kept for exit reports. */
const STDERR_TAIL_BYTES = 64 * 1024;
// A cut tail loses an orphaned low surrogate half, and the token run at its edge (its matched head is gone).
const CUT_LOW_HALF = /^[\uDC00-\uDFFF]/;
const CUT_TOKEN_RUN = /^[A-Za-z0-9_+/=.-]+/;
/** Characters of that tail an error message carries: it may end up in a chat reply. */
export const STDERR_REPORT_CHARS = 2_000;
/** Bytes of the last stdout line an exit report keeps. */
export const STDOUT_LAST_BYTES = 500;
/** Fields of a frame an exit report keeps (`error` as its message); each string at most this many bytes. */
const STDOUT_FIELDS = ["type", "id", "command", "status", "stopReason", "success", "error", "errorMessage"] as const;
const STDOUT_FIELD_BYTES = 160;

/** The child process as the client drives it; tests substitute an in-memory peer. */
export interface RpcChild {
	readonly pid: number;
	readonly stdout: ReadableStream<Uint8Array>;
	/** Writes one serialized line; throws when the pipe is gone. */
	write(line: string): void;
	/** The last `STDERR_TAIL_BYTES` of stderr. */
	stderr(): string;
	/** Exit code, null when a signal ended it. */
	readonly exited: Promise<number | null>;
	/** The signal that ended it (`SIGKILL`…), null when it exited by itself or still runs; absent where it cannot tell. */
	signalCode?: () => string | null;
	/** Signals the child and everything it started. */
	signal(signal: "SIGTERM" | "SIGKILL"): void;
}

export interface RpcSpawnOptions {
	cwd: string;
	env: Record<string, string>;
}

/** How an omp child ended, as the client reports it to its exit listeners (`readBytes`/`maxFrame`: stdout characters read, total/longest line). */
export interface RpcExit {
	code: number | null;
	/** The signal that ended it, null when it exited by itself (or the peer cannot tell). */
	signal: string | null;
	/** Milliseconds from spawn to the exit being seen. */
	uptimeMs: number;
	stderr: string;
	readBytes: number;
	maxFrame: number;
	sinceLastMs: number;
	/** The last stdout line read before the exit was seen, reduced by `stdoutLastOf`; absent when it wrote none. */
	stdoutLast?: string;
}

/** The last `max` characters of `text`; a cut tail loses the half pair and the token run at its edge. */
export function keepTail(text: string, max: number): string {
	return text.length <= max ? text : text.slice(-max).replace(CUT_LOW_HALF, "").replace(CUT_TOKEN_RUN, "");
}

/** Masks `text` whole before taking the trailing `max` characters, so a secret crossing the cut edge stays redacted. */
export function redactTail(text: string, max: number): string {
	return keepTail(redact(text), max);
}

/** The last stdout line an exit report keeps, at most `STDOUT_LAST_BYTES`: a frame's `STDOUT_FIELDS` only, else the whole line; masked, then cut. */
export function stdoutLastOf(line: string | undefined): string | undefined {
	if (line === undefined) return undefined;
	const frame = parseObject(line);
	if (frame === undefined) return truncateUtf8(redact(line), STDOUT_LAST_BYTES);
	const kept: Record<string, unknown> = {};
	for (const key of STDOUT_FIELDS) {
		const value = key === "error" && isRecord(frame.error) ? frame.error.message : frame[key];
		if (typeof value === "string") kept[key] = truncateUtf8(redact(value), STDOUT_FIELD_BYTES);
		else if (typeof value === "number" || typeof value === "boolean") kept[key] = value;
	}
	return truncateUtf8(JSON.stringify(kept), STDOUT_LAST_BYTES);
}

/** `omp exited (code 1): <stderr tail>`; with no stderr the signal and lifetime stand in (`no stderr, uptime 42s`). */
export function exitMessage(exit: Pick<RpcExit, "code" | "signal" | "uptimeMs" | "stderr">, when = ""): string {
	const signal = exit.signal === null ? "" : ` by ${exit.signal}`;
	const stderr = redactTail(exit.stderr, STDERR_REPORT_CHARS).trim();
	const detail = stderr === "" ? `no stderr, uptime ${Math.round(exit.uptimeMs / 1000)}s` : stderr;
	return `omp exited (code ${exit.code})${signal}${when}: ${detail}`;
}

/** Spawns `argv` as a new process group leader, so `signal` reaches the tools and subagents omp started. Those that left
 * the group (`setsid`, own `detached` spawn) are reached by pid: the tree is re-read from `/proc` before every signal. */
export function spawnProcessGroup(argv: string[], options: RpcSpawnOptions): RpcChild {
	const child = Bun.spawn(argv, {
		cwd: options.cwd,
		env: options.env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		detached: true,
	});
	let tail = "";
	let tree: ProcessTree | undefined;
	void (async () => {
		const decoder = new TextDecoder();
		try {
			for await (const chunk of child.stderr) {
				tail = keepTail(tail + decoder.decode(chunk, { stream: true }), STDERR_TAIL_BYTES);
			}
		} catch {
			// stderr closes with the child
		}
	})();
	return {
		pid: child.pid,
		stdout: child.stdout,
		write(line) {
			child.stdin.write(line);
			child.stdin.flush();
		},
		stderr: () => tail,
		exited: child.exited,
		signalCode: () => (child.signalCode == null ? null : String(child.signalCode)),
		signal(signal) {
			const fresh = captureTree(child.pid);
			const members = new Map<number, ProcStat>();
			for (const member of fresh.members) members.set(member.pid, member);
			for (const member of tree?.members ?? []) members.set(member.pid, member);
			tree = { leaderPid: child.pid, members: [...members.values()] };
			signalTree(tree, signal);
		},
	};
}
