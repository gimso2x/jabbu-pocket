import { killTree } from "../core/terminate-tree";
import type { ProcResult } from "./pr";

/** How long after the kill a pipe-holder gets to drain before its readers are cancelled. */
const STREAM_CLOSE_GRACE_MS = 2_000;

/** All of a pipe as text; a cancelled reader ends it early with what was read so far. */
async function readPipeText(reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> }): Promise<string> {
	const decoder = new TextDecoder();
	let text = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return text + decoder.decode();
		text += decoder.decode(value, { stream: true });
	}
}

/**
 * Runs `command` in its own process group; timeout/abort SIGKILLs the whole process tree and cancels the pipe
 * readers after a short grace, so the run is bounded even if a pipe-holder survives. Returns `cause` naming a
 * timeout/abort kill when one fired; the caller decides whether that throws. No pre-abort check: a signal that is
 * already aborted when the run starts simply never fires its listener, and the run proceeds.
 */
export async function runTreeProc(
	command: string[],
	options: {
		cwd: string;
		env: Record<string, string | undefined>;
		signal: AbortSignal;
		timeoutMs: number;
		program: string;
	},
): Promise<ProcResult & { cause?: string }> {
	const { cwd, env, signal, timeoutMs } = options;
	const proc = Bun.spawn(command, {
		cwd,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env,
		// Its own process group: the kill reaches the leader and what it started, and `killTree` also reaches a
		// descendant that left the group (`setsid`, its own `detached` spawn) by pid.
		detached: true,
	});
	const out = proc.stdout.getReader();
	const err = proc.stderr.getReader();
	let cause: string | undefined;
	let cancelTimer: Timer | undefined;
	const kill = (why: string) => {
		cause ??= why;
		killTree(proc.pid, "SIGKILL");
		// One grace for the first kill only: a second kill does not push the readers' deadline out.
		cancelTimer ??= setTimeout(() => {
			for (const reader of [out, err]) reader.cancel().catch(() => undefined);
		}, STREAM_CLOSE_GRACE_MS);
	};
	const onAbort = () => kill("aborted");
	signal.addEventListener("abort", onAbort, { once: true });
	const timer = setTimeout(() => kill(`timed out after ${timeoutMs}ms`), timeoutMs);
	try {
		const [stdout, stderr, code] = await Promise.all([readPipeText(out), readPipeText(err), proc.exited]);
		return { code, stdout, stderr, ...(cause === undefined ? {} : { cause }) };
	} finally {
		clearTimeout(timer);
		clearTimeout(cancelTimer);
		signal.removeEventListener("abort", onAbort);
	}
}
