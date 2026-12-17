import { remoteSshArgv } from "../core/remote-shell";
import type { ProcessRunner } from "../omp/process-runner-types";
import { type AssistantTail, lastAssistantProgram, parseLastAssistantOutput } from "../omp/session-tail";
import { commandFailure } from "./command-failure";
import { realProcessRunner } from "./process-runner";

/** A remote session tail read: at most this long, and this much stdout kept (an assistant line reaches 1.5MB). */
export const SESSION_TAIL_TIMEOUT_MS = 20_000;
export const SESSION_TAIL_STDOUT_CAP = 5_000_000;

/**
 * {@link readLastAssistant} on a `dispatchHosts` machine: one ssh running `python3 -` with the reader program (and
 * the path inside it) on stdin. Undefined when no assistant message is within the byte cap; throws when ssh or the
 * read fails.
 */
export async function readRemoteLastAssistant(
	sshTarget: string,
	path: string,
	run: ProcessRunner = realProcessRunner,
): Promise<AssistantTail | undefined> {
	const result = await run(remoteSshArgv(sshTarget, "python3", ["-"]), {
		stdin: lastAssistantProgram(path),
		stdoutCap: SESSION_TAIL_STDOUT_CAP,
		timeoutMs: SESSION_TAIL_TIMEOUT_MS,
	});
	if (result.timedOut) throw new Error("session read timed out");
	if (result.code !== 0) throw new Error(`session read failed: ${commandFailure(result, 120)}`);
	return parseLastAssistantOutput(result.stdout);
}
