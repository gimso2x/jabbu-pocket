export interface RunProcessResult {
	code: number | null;
	stdout: string;
	/** Tail of stderr. Fakes may leave it out. */
	stderr?: string;
	timedOut: boolean;
	/** Killed by an abort signal: "deadline" when the aborting signal timed out, "caller" otherwise. Fakes may leave it out. */
	aborted?: "deadline" | "caller";
	/** Stdout hit the collection cap and output was dropped (`stdout` is a prefix in `"head"` mode, or head + tail in `"head-tail"` mode). Fakes may leave it out. */
	truncated?: boolean;
}

export interface RunProcessOptions {
	cwd?: string;
	timeoutMs?: number;
	/** Collects up to this many stdout characters; a longer tail is cut, the run still succeeds. */
	stdoutCap?: number;
	/** `"head"` (default) keeps the first `stdoutCap` chars; `"head-tail"` keeps both ends with a newline-delimited cut marker so trailing summaries/verdicts survive. */
	stdoutMode?: "head" | "head-tail";
	/** Drops Slack and bot credential prefixes plus inherited git overrides, like every other child jabbu spawns. */
	env?: Record<string, string>;
	/** Aborting it kills the whole process tree like the timeout does (`timedOut` stays false); the run still resolves. */
	signal?: AbortSignal;
	/** Written to the child's stdin, which is then closed (absent: stdin is not connected). */
	stdin?: string;
	/** After a timeout's or abort's SIGTERM, how long the tree gets before SIGKILL (default 5 s; tests shorten it). */
	termGraceMs?: number;
	/** After the child exits without a kill, how long its pipes get to drain before the run settles with the exit code anyway (default 250 ms; a grandchild holding stdout must not stall it until the timeout). */
	exitGraceMs?: number;
}

export type ProcessRunner = (cmd: string[], opts: RunProcessOptions) => Promise<RunProcessResult>;
