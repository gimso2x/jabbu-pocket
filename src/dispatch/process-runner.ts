import { type ChildProcess, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { treeSignaller } from "../core/terminate-tree";
import type { ProcessRunner, RunProcessResult } from "../omp/process-runner-types";
import { joinHeadTail } from "../redact";

import { recordProcessCall } from "./audit";

/** Default stdout collection cap; callers that legitimately need more pass `stdoutCap`. */
export const DEFAULT_STDOUT_CAP = 64_000;

/** After a timeout or abort kills the tree, how long a child that has not exited yet gets before the run ends anyway. */
const KILL_GRACE_MS = 2_000;
// After SIGTERM, how long the tree gets to exit before SIGKILL follows: 5 s, like `spawnRunner` (the local RPC's 15 s belongs to a long-lived session; this runner covers short calls, some with 20 s budgets).
/** After a child exits on its own, how long its pipes get to drain before the run settles with the exit code (a grandchild may hold them open). */
const EXIT_GRACE_MS = 250;
const TERM_GRACE_MS = 5_000;

const CUT_HIGH_HALF = /[\uD800-\uDBFF]$/; // a head cut never keeps the high half of a split pair
/** A tail cut never starts on its low half. */
export const CUT_LOW_HALF = /^[\uDC00-\uDFFF]/;

/** "deadline" when an abort reason is a timeout (an `AbortSignal.timeout` deadline), else "caller". */
const abortSourceOf = (reason: unknown): "deadline" | "caller" =>
	typeof reason === "object" && reason !== null && (reason as { name?: unknown }).name === "TimeoutError"
		? "deadline"
		: "caller";

const spawnProcess: ProcessRunner = (cmd, opts) => {
	if (opts.signal?.aborted) {
		const aborted = abortSourceOf(opts.signal.reason);
		return Promise.resolve({ code: null, stdout: "", stderr: "", timedOut: false, aborted });
	}
	let child: ChildProcess;
	try {
		child = spawn(cmd[0] as string, cmd.slice(1), {
			cwd: opts.cwd,
			stdio: [opts.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
			detached: true,
			env: opts.env,
		});
	} catch (error) {
		// An argument node refuses (a NUL byte) or the kernel (E2BIG) throws here, not as an `error` event: same result shape.
		return Promise.resolve({
			code: null,
			stdout: `spawn failed: ${error instanceof Error ? error.message : String(error)}`,
			timedOut: false,
		});
	}
	if (opts.stdin !== undefined) {
		// A child that exits before reading all of it closes the pipe: that is its exit to report, not a crash here.
		child.stdin?.on("error", () => {});
		child.stdin?.end(opts.stdin);
	}
	let stdout = "";
	let tail = "";
	let totalStdoutChars = 0;
	let timedOut = false,
		truncated = false,
		abortSource: "deadline" | "caller" | undefined;
	let stdoutCap = opts.stdoutCap ?? DEFAULT_STDOUT_CAP;
	const stdoutMode = opts.stdoutMode ?? "head";
	// Decoded here, not with `setEncoding`: on bun 1.4.5 a pipe read that ends mid-sequence sometimes swallows the rest and never emits `end`, so `close` never fires.
	const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
	const collectStdout = (text: string) => {
		if (stdoutMode === "head") {
			if (stdout.length + text.length > stdoutCap) truncated = true; // one read can cross the cap by itself
			if (stdout.length < stdoutCap) {
				const room = stdoutCap - stdout.length;
				stdout += room >= text.length ? text : text.slice(0, room).replace(CUT_HIGH_HALF, "");
				if (room < text.length) stdoutCap = stdout.length; // a clipped pair's slot stays spent: no refill
			}
			return;
		}
		if (text.length === 0) return;
		totalStdoutChars += text.length;
		const cap = Math.max(0, stdoutCap);
		const headCap = Math.ceil(cap / 2);
		const tailCap = Math.floor(cap / 2);
		if (!truncated) {
			if (stdout.length + text.length <= cap) {
				stdout += text;
				return;
			}
			truncated = true;
			if (cap === 0) {
				stdout = "";
				tail = "";
				return;
			}
			// Capture the tail from `stdout + text` before slicing `stdout` to `headCap` so intermediate chars are not lost.
			if (tailCap > 0) {
				tail = text.length >= tailCap ? text.slice(-tailCap) : `${stdout.slice(-(tailCap - text.length))}${text}`;
			}
			stdout =
				stdout.length >= headCap ? stdout.slice(0, headCap) : `${stdout}${text.slice(0, headCap - stdout.length)}`;
			return;
		}
		if (tailCap > 0) {
			tail = text.length >= tailCap ? text.slice(-tailCap) : `${tail.slice(-(tailCap - text.length))}${text}`;
		}
	};
	child.stdout?.on("data", (chunk: Buffer) => collectStdout(decoders.stdout.write(chunk)));
	let stderr = "";
	const collectStderr = (text: string) => {
		const combined = `${stderr}${text}`;
		stderr = combined.length > 4_000 ? combined.slice(-4_000).replace(CUT_LOW_HALF, "") : combined;
	};
	child.stderr?.on("data", (chunk: Buffer) => collectStderr(decoders.stderr.write(chunk)));
	const done = Promise.withResolvers<{ code: number | null; spawnError?: string }>();
	child.once("error", (error) => done.resolve({ code: null, spawnError: error.message }));
	child.once("close", (code) => {
		clearTimeout(exitGrace);
		done.resolve({ code });
	});
	// A killed run ends at its child's exit (or after a grace): a grandchild that left the group (`setsid`) may still
	// hold stdout/stderr, and `close` would wait for it. A run that ends on its own still collects until `close`.
	let exited = false;
	let killed = false;
	let grace: NodeJS.Timeout | undefined;
	let exitGrace: NodeJS.Timeout | undefined;
	const endKilled = () => {
		child.stdout?.destroy();
		child.stderr?.destroy();
		done.resolve({ code: child.exitCode });
	};
	child.once("exit", () => {
		exited = true;
		if (killed) endKilled();
		// A run that ended on its own gets a short window for the pipes' leftover bytes; a grandchild that inherited stdout must not hold `close` (and the run) until the timeout.
		else exitGrace = setTimeout(endKilled, opts.exitGraceMs ?? EXIT_GRACE_MS);
	});
	const killProcessTree = () => {
		if (killed) return;
		killed = true;
		// Two waves, like `spawnRunner`: SIGTERM first so the tree can flush and exit; SIGKILL only after the grace (the signaller re-reads the tree before each wave, so a descendant spawned between the waves is caught, and one recorded earlier is still signalled by pid even after the leader died on SIGTERM).
		const signal = child.pid === undefined ? undefined : treeSignaller(child.pid);
		const wave = (sig: NodeJS.Signals, waitMs: number, next?: () => void): void => {
			if (signal === undefined) child.kill(sig);
			else signal(sig);
			if (exited) endKilled();
			else grace = setTimeout(next ?? endKilled, waitMs);
		};
		wave("SIGTERM", opts.termGraceMs ?? TERM_GRACE_MS, () => wave("SIGKILL", KILL_GRACE_MS));
	};
	const timer = setTimeout(() => {
		if (killed) return; // a signal kill already ended it: the timeout did not fire
		timedOut = true;
		killProcessTree();
	}, opts.timeoutMs ?? 600_000);
	const { signal } = opts;
	const onAbort = () => {
		// Only the abort that ends the run names its source; a later abort (or one after the exit) changes nothing.
		if (!exited && !killed) abortSource = abortSourceOf(signal?.reason);
		killProcessTree();
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	return done.promise.then(({ code, spawnError }) => {
		clearTimeout(timer);
		clearTimeout(grace);
		clearTimeout(exitGrace);
		collectStdout(decoders.stdout.end());
		collectStderr(decoders.stderr.end());
		signal?.removeEventListener("abort", onAbort);
		if (spawnError !== undefined) return { code: null, stdout: `spawn failed: ${spawnError}`, timedOut };
		const finalStdout =
			stdoutMode === "head-tail" && truncated
				? joinHeadTail(stdout, tail, totalStdoutChars, Math.max(0, stdoutCap))
				: stdout;
		const result: RunProcessResult = { code, stdout: finalStdout, stderr, timedOut };
		if (abortSource !== undefined) result.aborted = abortSource;
		if (truncated) result.truncated = true;
		return result;
	});
};

/** One process with a hard timeout: the whole process tree is killed, stdout is capped by the collector. Every external call of the bot passes here (ssh, git), so this is where the dispatch audit line is written. */
export const realProcessRunner: ProcessRunner = async (cmd, opts) => {
	const startedAt = Date.now();
	const result = await spawnProcess(cmd, opts);
	recordProcessCall(cmd, result, Date.now() - startedAt);
	return result;
};
