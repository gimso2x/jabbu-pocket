import type { ScriptResult } from "./script";

/** The owner-facing reason of a failed cron command: timeout, then first stdout line, last stderr line, else error. */
export function commandFailure(result: ScriptResult, timeoutMs: number): string {
	const lines = (text: string) =>
		text
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line !== "");
	const detail = lines(result.stdout)[0] ?? lines(result.stderr).at(-1) ?? result.error;
	if (result.timedOut) return `timed out after ${timeoutMs / 1000}s${detail === undefined ? "" : `: ${detail}`}`;
	return detail ?? `exit=${result.exitCode}`;
}
