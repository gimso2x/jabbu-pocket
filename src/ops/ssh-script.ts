import { dispatchEnv, realProcessRunner, remoteShellQuote } from "../dispatch/omp";
import type { ProcessRunner } from "../omp/process-runner-types";
import { redactThenClip } from "../redact";

/** One batch-mode ssh round trip of a single-shot remote `script`: its stdout, or a masked failure reason. */
export type SshScriptResult = { stdout: string } | { error: string };

/** Runs `script` on `ssh` through `bash -lc`; a timeout, a non-zero exit, or a throw becomes `error` (clipped to `errorChars`), never a throw. */
export async function runSshScript(
	ssh: string,
	script: string,
	opts: { timeoutMs: number; errorChars: number; run?: ProcessRunner },
): Promise<SshScriptResult> {
	const argv = [
		"ssh",
		"-o",
		"BatchMode=yes",
		"-o",
		`ConnectTimeout=${Math.max(1, Math.ceil(opts.timeoutMs / 1000))}`,
		"--",
		ssh,
		"bash",
		"-lc",
		remoteShellQuote(script),
	];
	try {
		const res = await (opts.run ?? realProcessRunner)(argv, {
			timeoutMs: opts.timeoutMs,
			env: dispatchEnv(process.env),
		});
		if (res.timedOut) return { error: "timed out" };
		if (res.code !== 0) {
			return { error: redactThenClip(res.stderr?.trim() || res.stdout.trim() || `exit ${res.code}`, opts.errorChars) };
		}
		return { stdout: res.stdout };
	} catch (error) {
		return { error: redactThenClip(error instanceof Error ? error.message : String(error), opts.errorChars) };
	}
}
