import type { DispatchHostConfig } from "../config-dispatch-hosts";
import {
	defaultHostHealthCache,
	type HostHealth,
	type HostHealthCache,
	type HostHealthProblem,
} from "../ops/host-health";
import type { SshOmpRow } from "../tasks/ssh-omp-runtime";
import { dispatchEnv, herdrRemoteStart, type ProcessRunner, realProcessRunner, remoteShellQuote } from "./omp";
import { secretsCwdProblem } from "./secrets-cwd";

type StartResult = { ok: true; paneId: string } | { ok: false; error: string };

export interface PreflightedStart {
	host: string;
	entry: DispatchHostConfig;
	name: string;
	task: string;
	/** The requested directory, as given (`~`, `~/…` or absolute); the host resolves it. */
	cwd: string;
	signal: AbortSignal;
	workspaceDir: string;
	run?: ProcessRunner | undefined;
	now?: (() => number) | undefined;
	cache?: HostHealthCache;
	/** The `ssh-omp` runtime of an `ssh-omp` host (absent: herdr). */
	sshRt?: { start(row: SshOmpRow, prompt: string): Promise<StartResult> } | undefined;
	sshRow: SshOmpRow;
	herdrOptions: NonNullable<Parameters<typeof herdrRemoteStart>[0]["options"]>;
}

/** A herdr host only starts a pane in `cwd`: omp, systemd-run and profile are the `ssh-omp` runner's business. */
const HERDR_PROBLEMS: readonly HostHealthProblem[] = ["ssh", "cwd_missing", "cwd_not_dir"];

function problemText(
	problem: Exclude<HostHealthProblem, "unparsable">,
	health: HostHealth,
	entry: DispatchHostConfig,
	cwd: string,
): string {
	switch (problem) {
		case "ssh":
			return `호스트에 닿지 않습니다: ${health.error ?? "unknown"}`;
		case "omp_missing":
			return "omp를 찾지 못했습니다";
		case "systemd_run_missing":
			return "systemd-run을 찾지 못했습니다";
		case "cwd_missing":
			return `작업 디렉터리가 없습니다: ${cwd}`;
		case "cwd_not_dir":
			return `작업 디렉터리가 디렉터리가 아닙니다: ${cwd}`;
		case "profile_missing":
			return `프로필 ${entry.ompProfile}이 호스트에 없습니다(omp sync 필요)`;
	}
}

const RESOLVE_CWD_TIMEOUT_MS = 3_000;

/**
 * The host's own resolution of `cwd` (the same `realpath` with a `cd -P` fallback the health script uses):
 * an absolute path, or `undefined` when the host cannot resolve it.
 */
async function resolveRemoteCwd(sshTarget: string, cwd: string, run?: ProcessRunner): Promise<string | undefined> {
	const script = `RAW=${remoteShellQuote(cwd)}; R=$(realpath -- "$RAW" 2>/dev/null || (cd -P -- "$RAW" && pwd -P)); printf "%s" "$R"`;
	const argv = [
		"ssh",
		"-o",
		"BatchMode=yes",
		"-o",
		`ConnectTimeout=${Math.max(1, Math.ceil(RESOLVE_CWD_TIMEOUT_MS / 1000))}`,
		"--",
		sshTarget,
		"bash",
		"-lc",
		remoteShellQuote(script),
	];
	try {
		const res = await (run ?? realProcessRunner)(argv, {
			timeoutMs: RESOLVE_CWD_TIMEOUT_MS,
			env: dispatchEnv(process.env),
		});
		if (res.timedOut || res.code !== 0) return undefined;
		const resolved = res.stdout.trim();
		return resolved.startsWith("/") ? resolved : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Starts a new remote worker only in a directory the host confirmed: the cached light check (one ssh at most per
 * TTL, never a silent fallback to `$HOME`) must pass, and the host's own `realpath` — not the typed path — is what
 * the worker starts in and what the secrets-directory rule judges. When the check's answer cannot be read
 * (`unparsable`) and it gave no resolved path, the typed path is resolved on the host with one `realpath` call
 * before anything starts, so a symlink into a secrets directory cannot slip past the lexical check. A refusal is
 * `시작 거부: <host> <사유>`.
 */
export async function preflightedStart(
	input: PreflightedStart,
): Promise<{ ok: true; paneId: string; cwd: string } | { ok: false; error: string }> {
	const { host, entry, cwd } = input;
	const sshOmp = entry.runtime === "ssh-omp";
	const health = await (input.cache ?? defaultHostHealthCache).read(
		host,
		sshOmp ? entry : { ssh: entry.ssh, ...(entry.runtime === undefined ? {} : { runtime: entry.runtime }) },
		{
			cwd,
			...(input.run === undefined ? {} : { run: input.run }),
			...(input.now === undefined ? {} : { now: input.now }),
		},
	);
	// An answer the check cannot read (`unparsable`) is no evidence against the host, but it is also no resolved
	// path to trust: resolve the typed path on the host before starting (a missing/non-directory cwd already
	// refused above, so this runs only on the garbled-answer path).
	const reasons = health.problems.flatMap((problem) =>
		problem === "unparsable" || !(sshOmp || HERDR_PROBLEMS.includes(problem))
			? []
			: [problemText(problem, health, entry, cwd)],
	);
	let resolved = health.resolvedCwd ?? cwd;
	if (health.resolvedCwd === null && health.problems.includes("unparsable") && reasons.length === 0) {
		const real = await resolveRemoteCwd(entry.ssh, cwd, input.run);
		if (real === undefined)
			return { ok: false, error: `시작 거부: ${host} 작업 디렉터리를 확인할 수 없습니다: ${cwd}` };
		resolved = real;
	}
	const secret = secretsCwdProblem(resolved, true, input.workspaceDir);
	if (secret !== undefined) reasons.push(secret);
	if (reasons.length > 0) return { ok: false, error: `시작 거부: ${host} ${reasons.join(", ")}` };
	const start = input.sshRt
		? await input.sshRt.start({ ...input.sshRow, worktree: resolved }, input.task)
		: await herdrRemoteStart({
				sshTarget: entry.ssh,
				name: input.name,
				task: input.task,
				cwd: resolved,
				...(entry.ompArgs === undefined ? {} : { agentArgs: entry.ompArgs }),
				closeOnPromptFailure: true,
				options: input.herdrOptions,
			});
	return start.ok
		? { ok: true, paneId: start.paneId, cwd: resolved }
		: { ok: false, error: `시작 실패: ${start.error}` };
}
