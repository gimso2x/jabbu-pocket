import { captureTree, type ProcessTree, type ProcStat, signalTree } from "../core/terminate-tree";
import { redact, truncateUtf8 } from "../redact";
import { parseObject } from "./rpc-stream";
import { isRecord } from "./type-guards";

/*
 * The omp child process the RPC client drives, and what is kept of it for the exit report: the exit code and signal,
 * how long it lived, its stderr tail and the last stdout line it wrote (`omp_exit` log, `rejectAll` message).
 */

/** Bytes of the child's stderr kept for exit reports. */
const STDERR_TAIL_BYTES = 64 * 1024;
// A kept tail can start mid-pair; the orphaned low half at the window edge goes.
const CUT_LOW_HALF = /^[\uDC00-\uDFFF]/;
// A kept tail can also start inside a token: a key cut there has lost the head its shape is matched by, so the run
// of token characters at the cut edge goes too.
const CUT_TOKEN_RUN = /^[A-Za-z0-9_+/=.-]+/;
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
	/** Optional teardown the driver runs on stop (e.g. stops a remote systemd unit). */
	cleanup?: () => Promise<void>;
}

export interface RpcSpawnOptions {
	cwd: string;
	env: Record<string, string>;
}

/** How an omp child ended, as the client reports it to its exit listeners. */
export interface RpcExit {
	code: number | null;
	/** The signal that ended it, null when it exited by itself (or the peer cannot tell). */
	signal: string | null;
	/** Milliseconds from spawn to the exit being seen. */
	uptimeMs: number;
	stderr: string;
	/** The last stdout line read before the exit was seen, reduced by `stdoutLastOf`; absent when it wrote none. */
	stdoutLast?: string;
}

/** The last `max` characters of `text`; a cut tail loses the half pair and the token run at its edge. */
export function keepTail(text: string, max: number): string {
	return text.length <= max ? text : text.slice(-max).replace(CUT_LOW_HALF, "").replace(CUT_TOKEN_RUN, "");
}

/**
 * The last stdout line as an exit report keeps it, at most `STDOUT_LAST_BYTES`: of a frame only `STDOUT_FIELDS`
 * (strings masked, then cut), of anything else (a crash print) the whole line masked first, then cut.
 */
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

/**
 * `omp exited (code 1): <stderr tail>`. With no stderr the signal and lifetime stand in for the blank
 * (`omp exited (code 1): no stderr, uptime 42s`), so a log line never ends on an empty reason.
 */
export function exitMessage(exit: RpcExit, when = ""): string {
	const signal = exit.signal === null ? "" : ` by ${exit.signal}`;
	const stderr = keepTail(exit.stderr, 2_000).trim();
	const detail = stderr === "" ? `no stderr, uptime ${Math.round(exit.uptimeMs / 1000)}s` : stderr;
	return `omp exited (code ${exit.code})${signal}${when}: ${detail}`;
}

/** Spawns `argv` as the leader of a new process group (`detached`), so `signal` reaches the tools and subagents omp
 * started as well. What of them left the group (`setsid`, its own `detached` spawn) is reached by pid: the tree is
 * re-read from `/proc` before every signal and unioned with the members already recorded (the leader may be gone by then). */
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
