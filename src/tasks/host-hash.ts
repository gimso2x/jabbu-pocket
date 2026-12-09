// `TaskHostOps.hashFile`: the sha256 of a regular file on the host, hashed where the file lives instead of pulled
// over ssh — the evidence verifier's 10 MiB cap, not the read program's 64 KiB one. Kept out of `host.ts` (its
// line ratchet is full) and built from the same pieces the read path uses.
import { isSshErrorText } from "../dispatch/omp";
import type { ProcessRunner } from "../omp/process-runner-types";
import { redactThenClip } from "../redact";
import { TASK_PATH_PATTERN } from "../ref-safety";
import { hashRegularFile } from "./read-regular-file";
import { parseRemoteHash, remoteHashArgv } from "./remote-file-io";

/** What `hashFile` returns: the file's sha256, `undefined` for a missing file, or a reason. */
export type HashFileResult = { ok: true; value: string | undefined } | { ok: false; error: string };

const fail = (error: unknown): { ok: false; error: string } => ({
	ok: false,
	error: error instanceof Error ? error.message : String(error),
});

/**
 * Builds `hashFile` for one host: the local machine streams the file (`hashRegularFile`), a remote host runs
 * `REMOTE_HASH_PROGRAM` over ssh (`sshTarget` + `sshCommand` build its argv; no `sshTarget` is the local machine).
 * `maxBytes` caps the hashed size — a file past it is refused, never partially hashed — and defaults to no cap.
 */
export function hashFileOf(input: {
	run: ProcessRunner;
	sshTarget: string | undefined;
	sshCommand: (sshTarget: string, remote: string[]) => string[];
	timeoutMs: number;
}): (path: string, within: string, maxBytes?: number) => Promise<HashFileResult> {
	return async (path, within, maxBytes) => {
		// The read path's guard, same as `readBytes`: an unsafe path throws instead of reaching the host.
		if (!TASK_PATH_PATTERN.test(path) || path.includes("..")) throw new Error(`unsafe path: ${path}`);
		if (input.sshTarget === undefined) {
			try {
				return { ok: true, value: await hashRegularFile(path, within, maxBytes) };
			} catch (error) {
				return fail(error);
			}
		}
		const result = await input.run(
			input.sshCommand(input.sshTarget, remoteHashArgv(path, within, maxBytes ?? Number.MAX_SAFE_INTEGER)),
			{ timeoutMs: input.timeoutMs },
		);
		if (result.timedOut || result.code === null || (result.code === 255 && isSshErrorText(result.stderr ?? "")))
			return {
				ok: false,
				error: `host unreachable: ${redactThenClip(result.stderr?.trim() || result.stdout.trim(), 120)}`,
			};
		const parsed = parseRemoteHash(path, result);
		if (parsed.kind === "error") return fail(parsed.message);
		return { ok: true, value: parsed.kind === "missing" ? undefined : parsed.value };
	};
}
