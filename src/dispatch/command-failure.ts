import type { RunProcessResult } from "../omp/process-runner-types";
import { redactThenClip } from "../redact";

/**
 * Why a command failed, at most `max` chars: a timed-out, deadline-aborted or caller-aborted run by name (never
 * "exit null"), else `detail` when the caller parsed one out of the output, else the raw stderr/stdout, else the exit code.
 */
export function commandFailure(result: RunProcessResult, max = 160, detail?: string): string {
	if (result.timedOut) return "timed out";
	if (result.aborted === "deadline") return "deadline exceeded";
	if (result.aborted === "caller") return "aborted";
	const text = detail ?? (result.stderr?.trim() || result.stdout.trim() || `exit ${result.code}`);
	// Masked before the cut, like every other output of these runs: a secret cut short no longer matches its shape.
	return redactThenClip(text, max);
}
