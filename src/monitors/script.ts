import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { killTree } from "../core/terminate-tree";
import { redact } from "../redact";
import { LastLineTracker, trimmedHash } from "./script-stream";
import { resolveScript, SCRIPT_TIMEOUT_MS } from "./spec";

export { trimmedHash } from "./script-stream";

/** The payload handed to the agent is cut to this many chars (the script is not killed for it). */
export const MAX_SCRIPT_OUTPUT_CHARS = 8000;
/** Memory bound for the head of the output kept for the payload; the hash still covers the whole stream. */
const MAX_SCRIPT_COLLECT_CHARS = 4 * 1024 * 1024;
/** The end of an output past the head bound kept for its last line (the wake gate) and the stderr tail. */
const SCRIPT_TAIL_CHARS = 64 * 1024;
/** The stderr tail attached to the monitor_script log event (stdout keeps the gate, the hash and the wake call). */
export const MAX_SCRIPT_STDERR_TAIL_CHARS = 2000;
/** How long the stdio streams may still take to close after "exit": a detached background child holding a pipe
 * end delays "close" to the timeout (a setsid daemon: forever, which would stall the monitor). */
const STREAM_CLOSE_GRACE_MS = 1000;
/** The run's two timers (time limit, close grace); a test seam, real `setTimeout` by default. */
export interface ScriptTimers {
	set(fn: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}
const REAL_TIMERS: ScriptTimers = {
	set: (fn, ms) => setTimeout(fn, ms),
	clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
const TRUNCATION_MARK = "\n...[truncated]...\n";
const CUT_HIGH_HALF = /[\uD800-\uDBFF]$/;
const CUT_LOW_HALF = /^[\uDC00-\uDFFF]/;
const EMPTY_HASH = createHash("sha256").update("").digest("hex");

export interface ScriptResult {
	/** Exit code 0: the watch condition holds and the monitor fires. */
	fired: boolean;
	exitCode: number | null;
	timedOut: boolean;
	/** Killed because `signal` aborted (daemon shutdown); `fired` is then false. */
	aborted?: boolean;
	/** Trimmed output cut to `MAX_SCRIPT_OUTPUT_CHARS` (the last line is kept). */
	stdout: string;
	/** Trimmed stderr cut to `MAX_SCRIPT_STDERR_TAIL_CHARS` (feeds only the monitor_script log tail). */
	stderr: string;
	/** sha256 of the whole trimmed output, not of the cut payload. */
	outputHash: string;
	/** The whole output's last non-empty line is `{"wakeAgent": false}`. */
	wakeOff: boolean;
	/** Why it did not run at all (path check or spawn failure). */
	error?: string;
}

/** The result of a check that never ran: no exit code, `error` says why (path check or spawn failure). */
function notRun(error: string): ScriptResult {
	return {
		fired: false,
		exitCode: null,
		timedOut: false,
		stdout: "",
		stderr: "",
		outputHash: EMPTY_HASH,
		wakeOff: false,
		error,
	};
}

/**
 * Runs a watch script once. The command is re-checked against the scripts root on every run (a symlink swapped
 * after `add` must not escape), it gets a minimal environment (`PATH`, `LANG`, `HOME`, `JABBU_HOME` = `homeDir`,
 * `JABBU_MONITOR_ID`, plus `JABBU_MONITOR_REFRESH=1` on a 새로고침 button fire), and the whole process tree is killed on timeout or when `signal` aborts.
 */
export async function runScript(
	command: readonly string[],
	options: {
		scriptsRoot: string;
		timeoutMs?: number;
		cwd: string;
		monitorId?: string;
		/** A 새로고침 button fire: the script gets `JABBU_MONITOR_REFRESH=1` and skips its own unchanged-output gate. */
		refresh?: boolean;
		homeDir?: string;
		signal?: AbortSignal;
		streamCloseGraceMs?: number;
		timers?: ScriptTimers | undefined;
	},
): Promise<ScriptResult> {
	const timers = options.timers ?? REAL_TIMERS;
	let real: string;
	try {
		real = resolveScript(command, options.scriptsRoot);
	} catch (error) {
		return notRun(String(error instanceof Error ? error.message : error));
	}
	let child: ChildProcess;
	try {
		child = spawn(real, command.slice(1), {
			cwd: options.cwd,
			// stderr is piped for the monitor_script log tail; it never touches the gate, the hash or the wake call.
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				LANG: process.env.LANG ?? "C.UTF-8",
				...(process.env.HOME === undefined ? {} : { HOME: process.env.HOME }),
				...(options.homeDir === undefined ? {} : { JABBU_HOME: options.homeDir }),
				...(options.monitorId === undefined ? {} : { JABBU_MONITOR_ID: options.monitorId }),
				...(options.refresh === true ? { JABBU_MONITOR_REFRESH: "1" } : {}),
			},
		});
	} catch (error) {
		// spawn throws synchronously for what it cannot take (a NUL byte in an argument): a run that did not happen.
		return notRun(error instanceof Error ? error.message : String(error));
	}
	// stdout: head (up to 4 MiB for payload), LastLineTracker (whole stream's actual last non-empty line), and raw-byte hash.
	let head = "";
	let headOverflow = false;
	const hash = trimmedHash();
	const stdoutDecoder = new StringDecoder("utf8");
	const lastLine = new LastLineTracker(SCRIPT_TAIL_CHARS);
	const pushStdoutText = (text: string): void => {
		if (text === "") return;
		lastLine.update(text);
		if (headOverflow) return;
		const room = MAX_SCRIPT_COLLECT_CHARS - head.length;
		if (text.length <= room) {
			head += text;
		} else {
			if (room > 0) head += text.slice(0, room);
			headOverflow = true;
		}
	};
	child.stdout?.on("data", (chunk: Buffer) => {
		hash.update(chunk);
		pushStdoutText(stdoutDecoder.write(chunk));
	});
	// Only the last `MAX_SCRIPT_STDERR_TAIL_CHARS` chars reach the log: a rolling tail is enough.
	let stderr = "";
	child.stderr?.setEncoding("utf8");
	child.stderr?.on("data", (chunk: string) => {
		stderr = `${stderr}${chunk}`.slice(-SCRIPT_TAIL_CHARS);
	});
	const done = Promise.withResolvers<{ code: number | null; spawnError?: string }>();
	child.once("error", (error) => done.resolve({ code: null, spawnError: error.message }));
	child.once("close", (code) => done.resolve({ code }));
	// "close" also waits for every stdio stream: a background child holding a pipe end delays it to the
	// timeout, so an "exit" seen takes the code after a short drain grace and drops the streams.
	let exitedCode: number | null | undefined;
	child.once("exit", (code) => {
		exitedCode = code;
		const drain = timers.set(() => {
			child.stdout?.destroy();
			child.stderr?.destroy();
			done.resolve({ code });
		}, options.streamCloseGraceMs ?? STREAM_CLOSE_GRACE_MS);
		child.once("close", () => timers.clear(drain));
	});
	const killGroup = () => {
		if (child.pid !== undefined) killTree(child.pid, "SIGKILL");
	};
	let timedOut = false;
	const timer = timers.set(() => {
		// An exit already seen: the drain timer settles the code, so a finished run must not turn timedOut.
		if (exitedCode !== undefined) return;
		timedOut = true;
		killGroup();
	}, options.timeoutMs ?? SCRIPT_TIMEOUT_MS);
	let abortRequested = false;
	const onAbort = () => {
		abortRequested = true;
		killGroup();
	};
	if (options.signal?.aborted) onAbort();
	else options.signal?.addEventListener("abort", onAbort, { once: true });
	const { code, spawnError } = await done.promise;
	timers.clear(timer);
	options.signal?.removeEventListener("abort", onAbort);
	// A script that already exited 0 when the abort came finished its work: only a killed run counts as aborted.
	const aborted = abortRequested && code !== 0;
	if (spawnError !== undefined) {
		return notRun(spawnError);
	}
	pushStdoutText(stdoutDecoder.end());
	const last = lastLine.finish();
	const headTrimmed = redact(head.trim());
	const lastLineRedacted = redact(last.line);
	const stdout = !headOverflow
		? capPayload(headTrimmed)
		: headTrimmed === ""
			? capPayload(lastLineRedacted)
			: capPayload(`${headTrimmed.slice(0, MAX_SCRIPT_OUTPUT_CHARS)}${TRUNCATION_MARK}${lastLineRedacted}`);
	return {
		fired: !timedOut && !aborted && code === 0,
		exitCode: code,
		timedOut,
		...(aborted ? { aborted } : {}),
		stdout,
		stderr: tailOf(redact(stderr.trim())),
		outputHash: hash.digest(),
		wakeOff: !last.overflow && isWakeGateOff(last.line),
	};
}

/** Cuts `text` to its last `MAX_SCRIPT_STDERR_TAIL_CHARS` chars (the failure reason sits at the end of stderr). */
function tailOf(text: string): string {
	if (text.length <= MAX_SCRIPT_STDERR_TAIL_CHARS) return text;
	return text.slice(-MAX_SCRIPT_STDERR_TAIL_CHARS).replace(CUT_LOW_HALF, "");
}

/** Cuts `text` to the payload cap but keeps its last non-empty line, so a trailing wake gate survives the cut. */
function capPayload(text: string): string {
	if (text.length <= MAX_SCRIPT_OUTPUT_CHARS) return text;
	const tail = text.slice(text.lastIndexOf("\n") + 1).trim();
	if (tail === "" || tail.length > MAX_SCRIPT_OUTPUT_CHARS / 2)
		return text.slice(0, MAX_SCRIPT_OUTPUT_CHARS).replace(CUT_HIGH_HALF, "");
	const keep = MAX_SCRIPT_OUTPUT_CHARS - tail.length - TRUNCATION_MARK.length;
	return `${text.slice(0, keep).replace(CUT_HIGH_HALF, "")}${TRUNCATION_MARK}${tail}`;
}

/**
 * Wake gate: the script's last non-empty stdout line being exactly `{"wakeAgent": false}`
 * means "the check ran, stay quiet" — the agent turn and the delivery are both skipped.
 */
export function isWakeGateOff(stdout: string): boolean {
	const lines = stdout
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "");
	const last = lines[lines.length - 1];
	if (last === undefined) return false;
	try {
		return (JSON.parse(last) as { wakeAgent?: unknown } | null)?.wakeAgent === false;
	} catch {
		return false;
	}
}
