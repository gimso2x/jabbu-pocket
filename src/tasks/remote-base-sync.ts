import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dispatchEnv, realProcessRunner, remoteShellQuote } from "../dispatch/omp";
import type { GitRunner } from "../lanes/verify";
import type { ProcessRunner } from "../omp/process-runner-types";
import { redactThenClip } from "../redact";
import { FULL_HASH, sshCommand } from "./host";

const GIT_TIMEOUT_MS = 60_000;
const CLEANUP_TIMEOUT_MS = 20_000;
/** Delay before the cleanup's one retry: a flaky host at cleanup time must not leak a temp base ref. */
const CLEANUP_RETRY_DELAY_MS = 1_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface SyncLocalBaseInput {
	localRepo: string;
	remoteRepo: string;
	sshTarget: string;
	baseRef: string;
	git?: GitRunner;
	run?: ProcessRunner;
	address?: (ssh: string, remoteRepo: string) => string;
}

export type SyncLocalBaseResult =
	| { ok: true; syncedSha?: string; cleanup?: () => Promise<boolean> }
	| { ok: false; error: string };

/**
 * Pushes a local unpushed commit (`baseRef`) to a temporary remote ref (`refs/jabbu/base/<token>`) over SSH
 * before remote worktree creation so unpushed local base commits are available on the target worker node.
 */
export async function syncLocalBaseToRemote(input: SyncLocalBaseInput): Promise<SyncLocalBaseResult> {
	if (!existsSync(input.localRepo) || input.sshTarget.startsWith("-")) return { ok: true };
	const execGit: GitRunner =
		input.git ??
		(async (argv) => {
			const res = await (input.run ?? realProcessRunner)(["git", ...argv], {
				timeoutMs: GIT_TIMEOUT_MS,
				env: dispatchEnv(process.env),
			});
			return { code: res.timedOut ? 124 : (res.code ?? 1), stdout: res.stdout, stderr: res.stderr ?? "" };
		});

	if (input.baseRef.includes("/")) {
		const remotes = await execGit(["-C", input.localRepo, "remote"]);
		if (remotes.code === 0) {
			const names = remotes.stdout.split("\n").map((line) => line.trim());
			const hasRemotePrefix = names.some((name) => name !== "" && input.baseRef.startsWith(`${name}/`));
			if (hasRemotePrefix) {
				// A local branch literally named <remote>/<name> shadows the tracking ref: skip only when the ref really is the tracking ref.
				const full = await execGit(["-C", input.localRepo, "rev-parse", "--symbolic-full-name", input.baseRef]);
				if (full.code === 0 && full.stdout.trim() === `refs/remotes/${input.baseRef}`) return { ok: true };
			}
		}
	}

	const resolved = await execGit([
		"-C",
		input.localRepo,
		"rev-parse",
		"--verify",
		"--quiet",
		`${input.baseRef}^{commit}`,
	]);
	const localSha = resolved.stdout.trim().split("\n").pop() ?? "";
	if (resolved.code !== 0 || !FULL_HASH.test(localSha)) return { ok: true };

	const tempRef = `refs/jabbu/base/${randomUUID().slice(0, 12)}`;
	const address = (input.address ?? ((ssh, repo) => `${ssh}:${repo}`))(input.sshTarget, input.remoteRepo);
	const pushed = await execGit([
		"-c",
		"core.sshCommand=ssh -o BatchMode=yes -o ConnectTimeout=8",
		"-C",
		input.localRepo,
		"push",
		"--no-verify",
		"--force",
		"--",
		address,
		`+${localSha}:${tempRef}`,
	]);
	if (pushed.code !== 0) {
		const detail = redactThenClip(pushed.stderr.trim() || pushed.stdout.trim() || `exit ${pushed.code}`, 160);
		return { ok: false, error: `원격 베이스 커밋 동기화 실패: ${detail}` };
	}

	const cleanup = async (): Promise<boolean> => {
		// One attempt: true when the ref deletion ran (a local git call has no `timedOut` field).
		const attempt = async (): Promise<boolean> => {
			try {
				if (input.address !== undefined && input.run === undefined)
					return (await execGit(["-C", input.remoteRepo, "update-ref", "-d", tempRef])).code === 0;
				const run = input.run ?? realProcessRunner;
				const res = await run(
					sshCommand(input.sshTarget, [
						"git",
						"-C",
						remoteShellQuote(input.remoteRepo),
						"update-ref",
						"-d",
						remoteShellQuote(tempRef),
					]),
					{ timeoutMs: CLEANUP_TIMEOUT_MS, env: dispatchEnv(process.env) },
				);
				return !res.timedOut && res.code === 0;
			} catch {
				return false;
			}
		};
		// Catch-ok, best-effort cleanup of the temporary remote base ref: one retry covers a flaky host at
		// cleanup time. Returns whether the ref was deleted (false is logged by the caller); a leaked ref is
		// swept by the next dispatch to the host, since the QA sweep never reaches task-only hosts (r73 F3).
		if (await attempt()) return true;
		await sleep(CLEANUP_RETRY_DELAY_MS);
		return attempt();
	};

	return { ok: true, syncedSha: localSha, cleanup };
}
