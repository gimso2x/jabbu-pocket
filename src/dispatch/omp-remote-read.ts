// Remote session reads: the `python3 -` programs of `src/omp/session-tail-remote.ts` run over ssh, one call each —
// the host computes and only the match (or the newest path) comes back. A session jsonl is routinely megabytes,
// past the transport's stdout cap, so it is never fetched whole.
import type { ToolCallResult } from "../omp/session-tail";
import {
	newestSessionProgram,
	parseNewestSessionOutput,
	parseSummarizeSessionsOutput,
	parseToolCallOutput,
	type RemoteSessionTotals,
	type SummarizeSessionsOptions,
	summarizeSessionsProgram,
	toolCallProgram,
} from "../omp/session-tail-remote";
import { herdrFailure } from "./herdr-output";
import {
	herdrSshArgv,
	type ProcessRunner,
	realProcessRunner,
	SESSION_TAIL_STDOUT_CAP,
	SESSION_TAIL_TIMEOUT_MS,
} from "./omp";

/**
 * A remote lane's session target for the turn-cost and ledger readers: the ssh target and the host session dir the
 * lane's session file lives in. The file itself still comes from `driver.state()`; this seam only says it is a host
 * path, so no local reader ever opens it.
 */
export interface RemoteSessionTarget {
	sshTarget: string;
	sessionDir: string;
	/** ssh runner (tests inject a fake); absent = the real runner. */
	run?: ProcessRunner;
}

/**
 * {@link findToolCallResult} on a `dispatchHosts` machine: one ssh running `python3 -` with the lookup program (and
 * the path + id inside it) on stdin. Undefined when the session holds no `toolResult` with that id; throws when ssh
 * or the read fails.
 */
export async function readRemoteToolCallResult(
	sshTarget: string,
	path: string,
	toolCallId: string,
	run: ProcessRunner = realProcessRunner,
): Promise<ToolCallResult | undefined> {
	const result = await run(herdrSshArgv(sshTarget, "python3", ["-"]), {
		stdin: toolCallProgram(path, toolCallId),
		stdoutCap: SESSION_TAIL_STDOUT_CAP,
		timeoutMs: SESSION_TAIL_TIMEOUT_MS,
	});
	if (result.timedOut) throw new Error("session read timed out");
	if (result.code !== 0) throw new Error(`session read failed: ${herdrFailure(result, 120)}`);
	return parseToolCallOutput(result.stdout);
}

/**
 * The newest session jsonl of a remote session dir: one ssh running `python3 -` with the listing program (and the
 * dir inside it) on stdin. Undefined when the dir holds none, or is missing; throws when ssh or the read fails.
 */
export async function readRemoteNewestSessionFile(
	sshTarget: string,
	dir: string,
	run: ProcessRunner = realProcessRunner,
): Promise<string | undefined> {
	const result = await run(herdrSshArgv(sshTarget, "python3", ["-"]), {
		stdin: newestSessionProgram(dir),
		stdoutCap: SESSION_TAIL_STDOUT_CAP,
		timeoutMs: SESSION_TAIL_TIMEOUT_MS,
	});
	if (result.timedOut) throw new Error("session read timed out");
	if (result.code !== 0) throw new Error(`session read failed: ${herdrFailure(result, 120)}`);
	return parseNewestSessionOutput(result.stdout);
}

/**
 * {@link summarizeSessionFiles} on a `dispatchHosts` machine: one ssh running `python3 -` with the summarizer
 * program (and the dir + window inside it) on stdin. Throws when ssh or the read fails; an empty remote dir is true
 * zeros, not a failure.
 */
export async function readRemoteSessionTotals(
	sshTarget: string,
	dir: string,
	options: SummarizeSessionsOptions = {},
	run: ProcessRunner = realProcessRunner,
): Promise<RemoteSessionTotals> {
	const result = await run(herdrSshArgv(sshTarget, "python3", ["-"]), {
		stdin: summarizeSessionsProgram(dir, options),
		stdoutCap: SESSION_TAIL_STDOUT_CAP,
		timeoutMs: SESSION_TAIL_TIMEOUT_MS,
	});
	if (result.timedOut) throw new Error("session read timed out");
	if (result.code !== 0) throw new Error(`session read failed: ${herdrFailure(result, 120)}`);
	return parseSummarizeSessionsOutput(result.stdout);
}
