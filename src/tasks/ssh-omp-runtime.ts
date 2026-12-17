import { randomUUID } from "node:crypto";
import { type DispatchHostConfig, MEMORY_LIMIT } from "../config-dispatch-hosts";
import { commandFailure } from "../dispatch/command-failure";
import { CUT_LOW_HALF, dispatchEnv, OWNER_NAME_PATTERN, realProcessRunner, remoteShellQuote } from "../dispatch/omp";
import { readRemoteLastAssistant } from "../dispatch/remote-session-tail";
import {
	WORKER_CALL_TIMEOUT_MS,
	type WorkerAgentStatusResult,
	type WorkerInterruptResult,
	type WorkerPromptResult,
} from "../dispatch/worker-status";
import type { ProcessRunner, RunProcessResult } from "../omp/process-runner-types";
import { lastAnswerOf } from "../omp/session-tail";
import type { PromptLanguage } from "../prompt-language";
import { redact } from "../redact";
import { buildWorkerFloorsPrompt } from "../safety/prompt";
import { sshCommand } from "./host";
import type { TaskRow } from "./ledger";
import { buildRunnerScript, systemdLaunchLines } from "./ssh-omp-scripts";
import { withWorkerModel } from "./worker-tier";

const READ_TAIL_CHARS = 4_000;

/** A row `sshOmpRuntime` can start: a [TASK] row (with its branch, for the worker floors) or a plain dispatch row. */
export type SshOmpRow = Pick<TaskRow, "agent" | "worktree" | "workerModel"> & { branch?: string };

export interface SshOmpOptions {
	sshTarget: string;
	ompBin?: string;
	/** Profile the runner exports as `OMP_PROFILE` (absent → the host account's own agent directory). */
	ompProfile?: string;
	ompArgs?: readonly string[];
	/** This bot home's secrets directory: the worker floors name it; absent → no floors (status-only callers). */
	secretsDir?: string;
	/** Config `promptLanguage` of the worker floors; absent → "both". */
	promptLanguage?: PromptLanguage;
	memoryHigh?: string;
	memoryMax?: string;
	timeoutMs?: number;
	run?: ProcessRunner;
}

export const isSshOmpHost = (entry: DispatchHostConfig | undefined): boolean => entry?.runtime === "ssh-omp";

/**
 * Appends `--append-system-prompt <floors>`; when the args already carry flags, the floors join the last one's
 * value instead of dropping them — a herdr start always applies the floors (#1445), so an ssh-omp
 * start must too. Joining the last flag is safe under either omp duplicate-flag semantic (concatenate or last-wins):
 * under last-wins the winning flag carries the floors, under concatenate they are still present.
 * A flag with no usable value (last, or followed by another flag) keeps its place and the floors ride a second
 * flag: the config is malformed there, and omp will say so.
 */
export function withWorkerFloors(args: readonly string[] | undefined, floors: string): string[] {
	const base = [...(args ?? [])];
	const at = base.findLastIndex((arg) => arg === "--append-system-prompt" || arg.startsWith("--append-system-prompt="));
	if (at === -1) return [...base, "--append-system-prompt", floors];
	const flag = base[at] as string;
	if (flag.includes("=")) {
		const combined = [...base];
		combined[at] = `${flag}\n\n${floors}`;
		return combined;
	}
	const owner = base[at + 1];
	if (owner === undefined || owner.startsWith("-")) return [...base, "--append-system-prompt", floors];
	const combined = [...base];
	combined[at + 1] = `${owner}\n\n${floors}`;
	return combined;
}

export const hasSshOmpHost = (hosts: Record<string, DispatchHostConfig> | undefined): boolean =>
	Object.values(hosts ?? {}).some(isSshOmpHost);

/** Picks a new [TASK]'s fixed `runtime` from host config and local headless availability. */
export function resolveRemoteRuntime(
	host: string | null,
	entry: DispatchHostConfig | undefined,
	headless: boolean,
): TaskRow["runtime"] {
	if (host === null) return headless ? "headless" : "herdr";
	return isSshOmpHost(entry) ? "ssh-omp" : "herdr";
}

export function sshOmpHostOptions(
	entry: DispatchHostConfig,
	opts: {
		timeoutMs?: number;
		run?: ProcessRunner;
		secretsDir?: string;
		promptLanguage?: PromptLanguage;
		/** The bot's `ompProfile`: the runner's profile when the host sets none (`entry.ompProfile` wins). */
		botOmpProfile?: string;
	} = {},
): SshOmpOptions {
	const memoryHigh = entry.memoryHigh ?? entry.pool?.memoryHigh;
	const memoryMax = entry.memoryMax ?? entry.pool?.memoryMax;
	const { botOmpProfile, ...rest } = opts;
	const ompProfile = entry.ompProfile ?? botOmpProfile;
	return {
		sshTarget: entry.ssh,
		...(entry.ompBin === undefined ? {} : { ompBin: entry.ompBin }),
		...(ompProfile === undefined ? {} : { ompProfile }),
		...(entry.ompArgs === undefined ? {} : { ompArgs: entry.ompArgs }),
		...(memoryHigh === undefined ? {} : { memoryHigh }),
		...(memoryMax === undefined ? {} : { memoryMax }),
		...rest,
	};
}

/** Resolves `SshOmpOptions` for a task row's `host`; throws when the host is missing from `dispatchHosts`. */
export function sshOmpOptionsFromHost(
	hosts: Record<string, DispatchHostConfig> | undefined,
	host: string | null,
	run?: ProcessRunner,
	secretsDir?: string,
	promptLanguage?: PromptLanguage,
	timeoutMs?: number,
	botOmpProfile?: string,
): SshOmpOptions {
	const entry = host !== null && hosts !== undefined && Object.hasOwn(hosts, host) ? hosts[host] : undefined;
	if (entry === undefined) throw new Error(`알 수 없는 호스트: ${String(host)}`);
	return sshOmpHostOptions(entry, {
		...(run === undefined ? {} : { run }),
		...(timeoutMs === undefined ? {} : { timeoutMs }),
		...(secretsDir === undefined ? {} : { secretsDir }),
		...(promptLanguage === undefined ? {} : { promptLanguage }),
		...(botOmpProfile === undefined ? {} : { botOmpProfile }),
	});
}

function assertSafeAgent(agent: string): { unit: string; dirExpr: string } {
	if (!OWNER_NAME_PATTERN.test(agent)) throw new Error(`안전하지 않은 워커 이름: ${agent}`);
	return { unit: `jabbu-w-${agent}.service`, dirExpr: `$HOME/.jabbu-workers/${agent}` };
}

async function runRemoteBash(opts: SshOmpOptions, script: string, stdin?: string): Promise<RunProcessResult> {
	return (opts.run ?? realProcessRunner)(sshCommand(opts.sshTarget, ["bash", "-lc", remoteShellQuote(script)]), {
		timeoutMs: opts.timeoutMs ?? WORKER_CALL_TIMEOUT_MS,
		env: dispatchEnv(process.env),
		...(stdin === undefined ? {} : { stdin }),
	});
}

function workdirAndProps(worktree: string, opts: SshOmpOptions): { workdirExpr: string; props: string } {
	const qWork = remoteShellQuote(worktree);
	const workdirExpr = `RAW=${qWork}; case "$RAW" in "~") WD="$HOME" ;; "~/"*) WD="$HOME/\${RAW#"~/"}" ;; *) WD="$RAW" ;; esac`;
	const props: string[] = [];
	if (opts.memoryHigh !== undefined && MEMORY_LIMIT.test(opts.memoryHigh))
		props.push("-p", `MemoryHigh=${opts.memoryHigh}`);
	if (opts.memoryMax !== undefined && MEMORY_LIMIT.test(opts.memoryMax))
		props.push("-p", `MemoryMax=${opts.memoryMax}`);
	return { workdirExpr, props: props.join(" ") };
}

/** Checks that `omp` and `systemd-run` exist on an `ssh-omp` host (`jabbu-pocket doctor`). */
export async function sshOmpCheckHost(
	sshTarget: string,
	ompBin: string,
	run: ProcessRunner,
	timeoutMs: number,
): Promise<{ ok: boolean; detail: string }> {
	const script = [
		'export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"',
		`command -v ${remoteShellQuote(ompBin)} >/dev/null 2>&1 || { echo "missing omp"; exit 1; }`,
		'command -v systemd-run >/dev/null 2>&1 || { echo "missing systemd-run"; exit 1; }',
		'echo "omp+systemd-run ready"',
	].join("; ");
	const res = await runRemoteBash({ sshTarget, timeoutMs, run }, script);
	if (res.code === 0 && !res.timedOut) return { ok: true, detail: res.stdout.trim() || "omp+systemd-run ready" };
	return { ok: false, detail: `${commandFailure(res)} (warning only)` };
}

/** Dashboard/status convenience wrapper for reading a `ssh-omp` row's live unit status. */
export function sshOmpAgentStatus(
	hosts: Record<string, DispatchHostConfig> | undefined,
	row: TaskRow,
	run?: ProcessRunner,
): Promise<WorkerAgentStatusResult> {
	return sshOmpRuntime(() => sshOmpOptionsFromHost(hosts, row.host, run)).status(row);
}

/** `TaskRuntime` backed by `ssh` + `systemd-run --user` + `omp -p --mode json --session-dir --continue` (no `herdr`). */
export function sshOmpRuntime<Row extends SshOmpRow = TaskRow>(optionsOf: (row: Row) => SshOmpOptions) {
	/** The per-call setup every method starts with: resolved options plus the safe unit and directory. */
	const setupRow = (row: Row) => ({ opts: optionsOf(row), ...assertSafeAgent(row.agent) });
	return {
		async start(row: Row, prompt: string): Promise<{ ok: true; paneId: string } | { ok: false; error: string }> {
			const { opts, unit, dirExpr } = setupRow(row);
			// The ssh-omp worker gets the same floors as a herdr omp worker, via `--append-system-prompt`;
			// without `secretsDir` (status-only callers) or a branch (a plain dispatch, not a [TASK]) there
			// is nothing to name, so no flag.
			const modeled = withWorkerModel(opts.ompArgs, row.workerModel) ?? [];
			const agentArgs =
				opts.secretsDir === undefined || row.branch === undefined
					? modeled
					: withWorkerFloors(
							modeled,
							buildWorkerFloorsPrompt(
								opts.secretsDir,
								{ branch: row.branch, worktree: row.worktree },
								opts.promptLanguage,
							),
						);
			const runner = buildRunnerScript(dirExpr, opts.ompBin ?? "omp", agentArgs, opts.ompProfile);
			const { workdirExpr, props } = workdirAndProps(row.worktree, opts);
			// No `rm -f` here (unlike interrupt/close): a prompt queued while the worker was dead was already
			// recorded as delivered-but-unstarted, and the runner drains it after the resume prompt — the new
			// `0000-start.txt` sorts first, so the queued prompt is never read before the resume.
			const script = [
				"set -eu",
				`DIR="${dirExpr}"`,
				'mkdir -p "$DIR/session" "$DIR/pending"',
				'chmod 700 "$DIR" "$DIR/session" "$DIR/pending"',
				workdirExpr,
				'printf "%s" "$WD" > "$DIR/workdir.txt"',
				'cat > "$DIR/pending/0000-start.txt.tmp"',
				'mv "$DIR/pending/0000-start.txt.tmp" "$DIR/pending/0000-start.txt"',
				`cat <<'__JABBU_RUNNER__' > "$DIR/runner.sh"\n${runner}\n__JABBU_RUNNER__`,
				'chmod 700 "$DIR/runner.sh"',
				systemdLaunchLines(unit, props),
			].join("\n");
			const res = await runRemoteBash(opts, script, prompt);
			if (res.code === 0 && !res.timedOut) return { ok: true, paneId: "" };
			return { ok: false, error: `ssh-omp start failed: ${commandFailure(res)}` };
		},

		async exists(row: Row): Promise<{ ok: true; exists: boolean } | { ok: false; error: string }> {
			const { opts, unit, dirExpr } = setupRow(row);
			const script = `if [ -d "${dirExpr}/session" ] || systemctl --user is-active -q "${unit}"; then echo YES; else echo NO; fi`;
			const res = await runRemoteBash(opts, script);
			if (res.code !== 0 || res.timedOut) return { ok: false, error: `ssh-omp exists failed: ${commandFailure(res)}` };
			return { ok: true, exists: res.stdout.trim().split("\n").at(-1) === "YES" };
		},

		async status(row: Row): Promise<WorkerAgentStatusResult> {
			const { opts, unit, dirExpr } = setupRow(row);
			const script = [
				`DIR="${dirExpr}"`,
				`STATE=$(systemctl --user show "${unit}" -p ActiveState --value 2>/dev/null || echo inactive)`,
				"HAS_SESS=no",
				'[ -d "$DIR/session" ] && HAS_SESS=yes',
				'LATEST=$(ls -1t "$DIR/session"/*.jsonl "$DIR/session"/*/*.jsonl 2>/dev/null | head -n 1 || true)',
				'printf "%s\\n%s\\n%s\\n" "$STATE" "$HAS_SESS" "$LATEST"',
			].join("\n");
			const res = await runRemoteBash(opts, script);
			if (res.code !== 0 || res.timedOut) return { ok: false, error: `ssh-omp status failed: ${commandFailure(res)}` };
			const [state = "inactive", hasSess = "no", latest = ""] = res.stdout.trimEnd().split("\n");
			const running = state === "active" || state === "activating" || state === "reloading";
			const status = running ? "working" : hasSess === "yes" ? "idle" : "gone";
			return latest.startsWith("/") && latest.endsWith(".jsonl")
				? { ok: true, status, sessionPath: latest }
				: { ok: true, status };
		},

		async prompt(row: Row, text: string): Promise<WorkerPromptResult> {
			const { opts, unit, dirExpr } = setupRow(row);
			const fname = `${Date.now()}-${randomUUID().slice(0, 8)}.txt`;
			const { workdirExpr, props } = workdirAndProps(row.worktree, opts);
			// Queue first, launch second: the `mv` is the delivery, the `systemd-run` only starts the runner that
			// consumes it. A relaunch failure must not report the queued prompt as undelivered (a retry would queue
			// it twice); it returns `unconfirmed` instead, which the callers record as delivered-but-unstarted.
			const script = [
				"set -eu",
				`DIR="${dirExpr}"`,
				'mkdir -p "$DIR/pending" "$DIR/session"',
				`cat > "$DIR/pending/${fname}.tmp"`,
				`mv "$DIR/pending/${fname}.tmp" "$DIR/pending/${fname}"`,
				'printf "QUEUED\\n"',
				'if flock -n "$DIR/run.lock" true 2>/dev/null; then',
				`  [ -s "$DIR/workdir.txt" ] && WD=$(cat "$DIR/workdir.txt") || { ${workdirExpr}; printf "%s" "$WD" > "$DIR/workdir.txt"; }`,
				systemdLaunchLines(unit, props),
				"fi",
			].join("\n");
			const res = await runRemoteBash(opts, script, text);
			if (res.code === 0 && !res.timedOut) return { ok: true };
			if (res.stdout.includes("QUEUED"))
				return {
					ok: false,
					error: `ssh-omp prompt queued but relaunch failed: ${commandFailure(res)}`,
					unconfirmed: true,
				};
			return { ok: false, error: `ssh-omp prompt failed: ${commandFailure(res)}` };
		},

		async read(row: Row): Promise<{ ok: boolean; output?: string; error?: string }> {
			const { opts, unit, dirExpr } = setupRow(row);
			// `last-answer.txt` is the previous turn's answer: while a run is in flight it is stale, so the script
			// reports the unit state and the session path first, and the TEXT payload is only served when idle.
			const script = [
				`DIR="${dirExpr}"`,
				`STATE=$(systemctl --user show "${unit}" -p ActiveState --value 2>/dev/null || echo inactive)`,
				'printf "STATE %s\\n" "$STATE"',
				'LATEST=$(ls -1t "$DIR/session"/*.jsonl "$DIR/session"/*/*.jsonl 2>/dev/null | head -n 1 || true)',
				'printf "SESS-PATH %s\\n" "$LATEST"',
				'if [ -s "$DIR/last-answer.txt" ]; then',
				'  printf "TEXT\\n"',
				'  python3 -c \'import sys; sys.stdout.write(open(sys.argv[1], encoding="utf-8", errors="replace").read()[-16000:])\' "$DIR/last-answer.txt"',
				"fi",
			].join("\n");
			const res = await runRemoteBash(opts, script);
			if (res.code !== 0 || res.timedOut) return { ok: false, error: `ssh-omp read failed: ${commandFailure(res)}` };
			const lines = res.stdout.split("\n");
			const state = (lines[0] ?? "").startsWith("STATE ") ? (lines[0] ?? "").slice("STATE ".length).trim() : "inactive";
			const running = state === "active" || state === "activating" || state === "reloading";
			const latest = (lines[1] ?? "").startsWith("SESS-PATH ")
				? (lines[1] ?? "").slice("SESS-PATH ".length).trim()
				: "";
			const textAt = res.stdout.indexOf("TEXT\n");
			if (textAt !== -1 && !running) {
				const tail = redact(res.stdout.slice(textAt + "TEXT\n".length))
					.slice(-READ_TAIL_CHARS)
					.replace(CUT_LOW_HALF, "");
				return { ok: true, output: tail };
			}
			if (latest === "") return { ok: true, output: "" };
			try {
				const found = await readRemoteLastAssistant(opts.sshTarget, latest, opts.run);
				const out =
					found === undefined ? "" : redact(lastAnswerOf(found).text).slice(-READ_TAIL_CHARS).replace(CUT_LOW_HALF, "");
				return { ok: true, output: out };
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		},

		async interrupt(row: Row): Promise<WorkerInterruptResult> {
			const { opts, unit, dirExpr } = setupRow(row);
			const script = [
				`DIR="${dirExpr}"`,
				// Clear queued prompts BEFORE the SIGINT: once it kills the current run, the runner would otherwise
				// pick the next stale prompt up and start a new run before the stop lands.
				'rm -f "$DIR/pending/"*.txt',
				`systemctl --user kill -s SIGINT "${unit}" 2>/dev/null || true`,
				// `is-active` is already false while deactivating, so wait on `ActiveState` until `inactive` (10 s + 5 s = 15 s, inside the 20 s budget).
				`for _ in $(seq 1 50); do s=$(systemctl --user show "${unit}" -p ActiveState --value 2>/dev/null || echo inactive); case "$s" in inactive|failed) break ;; *) sleep 0.2 ;; esac; done`,
				// A synchronous stop waits up to systemd's stop timeout and outruns the caller's 20 s budget, so the
				// ssh call's own timeout would be reported as the interrupt's outcome. Stop detached and let the
				// state re-read below decide instead.
				`systemctl --user is-active -q "${unit}" && systemctl --user stop --no-block "${unit}" 2>/dev/null || true`,
				`for _ in $(seq 1 25); do s=$(systemctl --user show "${unit}" -p ActiveState --value 2>/dev/null || echo inactive); case "$s" in inactive|failed) break ;; *) sleep 0.2 ;; esac; done`,
				`systemctl --user show "${unit}" -p ActiveState --value 2>/dev/null || echo inactive`,
			].join("\n");
			const res = await runRemoteBash(opts, script);
			if (res.code !== 0 || res.timedOut)
				return { confirmed: false, text: `중단 요청 실패(ssh-omp): ${commandFailure(res)}` };
			const state = res.stdout.trim().split("\n").at(-1) ?? "inactive";
			const active = state === "active" || state === "activating" || state === "deactivating" || state === "reloading";
			return {
				confirmed: !active,
				status: active ? "working" : "idle",
				text: active ? `중단을 보냈지만 아직 실행 중입니다(ssh-omp 상태: ${state})` : "워커를 멈췄습니다(ssh-omp)",
			};
		},

		async close(row: Row): Promise<{ ok: true } | { ok: false; error: string }> {
			const { opts, unit, dirExpr } = setupRow(row);
			// Queued prompts must not survive the close: the next launch would run them before any new prompt.
			const script = [
				`DIR="${dirExpr}"`,
				'rm -f "$DIR/pending/"*.txt',
				// A synchronous stop waits up to systemd's stop timeout and outruns the caller's 20 s budget, so the
				// ssh call's own timeout would be reported as the close's outcome. Stop detached and let the
				// state re-read below decide instead (same shape as interrupt(): the wait reads `ActiveState`, not `is-active`).
				`systemctl --user stop --no-block "${unit}" 2>/dev/null || true`,
				`for _ in $(seq 1 75); do s=$(systemctl --user show "${unit}" -p ActiveState --value 2>/dev/null || echo inactive); case "$s" in inactive|failed) break ;; *) sleep 0.2 ;; esac; done`,
				`systemctl --user reset-failed "${unit}" 2>/dev/null || true`,
				`systemctl --user show "${unit}" -p ActiveState --value 2>/dev/null || echo inactive`,
			].join("\n");
			const res = await runRemoteBash(opts, script);
			if (res.code !== 0 || res.timedOut) return { ok: false, error: `ssh-omp close failed: ${commandFailure(res)}` };
			const state = res.stdout.trim().split("\n").at(-1) ?? "inactive";
			const active = state === "active" || state === "activating" || state === "deactivating" || state === "reloading";
			return active ? { ok: false, error: `ssh-omp close failed: still ${state}` } : { ok: true };
		},
	};
}
