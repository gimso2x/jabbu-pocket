import type { DispatchHostConfig } from "../config-dispatch-hosts";
import type { ProcessRunner } from "../omp/process-runner-types";
import {
	defaultHostHealthCache,
	type HostHealth,
	type HostHealthCache,
	type HostHealthProblem,
} from "../ops/host-health";
import type { SshOmpRow } from "../tasks/ssh-omp-runtime";
import { dispatchEnv, herdrRemoteStart, realProcessRunner, remoteShellQuote } from "./omp";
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
	/** The bot's `ompProfile`: the health check verifies the host profile, else this one. */
	botOmpProfile?: string;
	run?: ProcessRunner | undefined;
	now?: (() => number) | undefined;
	cache?: HostHealthCache;
	/** The `ssh-omp` runtime of an `ssh-omp` host (absent: herdr). */
	sshRt?: { start(row: SshOmpRow, prompt: string): Promise<StartResult> } | undefined;
	sshRow: SshOmpRow;
	herdrOptions: NonNullable<Parameters<typeof herdrRemoteStart>[0]["options"]>;
}

export interface RemoteStartCheck {
	host: string;
	entry: DispatchHostConfig;
	/** The requested directory, as given (`~`, `~/…` or absolute); the host resolves it. */
	cwd: string;
	workspaceDir: string;
	/** The bot's `ompProfile`: the health check verifies the host profile, else this one. */
	botOmpProfile?: string;
	run?: ProcessRunner | undefined;
	now?: (() => number) | undefined;
	cache?: HostHealthCache;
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
 * The check every remote start shares — free-form dispatch and [TASK] start/resume alike: the cached light check
 * (one ssh at most per TTL, never a silent fallback to `$HOME`) must pass, the health read verifies the effective
 * omp profile (the host's, else the bot's), and the host-resolved directory (or a direct `realpath` when the check
 * is `unparsable`) must clear the secrets-directory rule. Returns the directory or `시작 거부: <host> <사유>`.
 */
export async function checkRemoteStart(
	input: RemoteStartCheck,
): Promise<{ ok: true; cwd: string } | { ok: false; error: string }> {
	const { host, entry, cwd } = input;
	const sshOmp = entry.runtime === "ssh-omp";
	const effectiveProfile = entry.ompProfile ?? input.botOmpProfile;
	const profiled = { ...entry, ...(effectiveProfile === undefined ? {} : { ompProfile: effectiveProfile }) };
	const health = await (input.cache ?? defaultHostHealthCache).read(
		host,
		sshOmp ? profiled : { ssh: entry.ssh, ...(entry.runtime === undefined ? {} : { runtime: entry.runtime }) },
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
			: [problemText(problem, health, profiled, cwd)],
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
	return { ok: true, cwd: resolved };
}

/**
 * Starts a new remote worker only in a directory the host confirmed: the cached light check (one ssh at most per
 * TTL, never a silent fallback to `$HOME`) must pass, and the host's own `realpath` — not the typed path — is what
 * the worker starts in and what the secrets-directory rule judges. A refusal is `시작 거부: <host> <사유>`.
 */
export async function preflightedStart(
	input: PreflightedStart,
): Promise<{ ok: true; paneId: string; cwd: string } | { ok: false; error: string }> {
	const { host, entry } = input;
	const checked = await checkRemoteStart({
		host,
		entry,
		cwd: input.cwd,
		workspaceDir: input.workspaceDir,
		...(input.botOmpProfile === undefined ? {} : { botOmpProfile: input.botOmpProfile }),
		...(input.run === undefined ? {} : { run: input.run }),
		...(input.now === undefined ? {} : { now: input.now }),
		...(input.cache === undefined ? {} : { cache: input.cache }),
	});
	if (!checked.ok) return checked;
	const resolved = checked.cwd;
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
