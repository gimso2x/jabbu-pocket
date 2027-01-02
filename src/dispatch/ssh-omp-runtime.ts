import { randomUUID } from "node:crypto";
import { type DispatchHostConfig, MEMORY_LIMIT } from "../config";
import { sshCommand } from "../lanes/host";
import { withWorkerModel } from "../lanes/worker-tier";
import type { ProcessRunner, RunProcessResult } from "../omp/process-runner-types";
import { lastAnswerText } from "../omp/session-tail";
import { redact } from "../redact";
import { commandFailure } from "./command-failure";
import { CUT_LOW_HALF, dispatchEnv, OWNER_NAME_PATTERN, realProcessRunner, remoteShellQuote } from "./omp";
import { readRemoteLastAssistant } from "./remote-session-tail";
import {
	buildRunnerScript,
	forgetUnsentLine,
	lookLines,
	queueLine,
	recordLines,
	runnerWriteLines,
	START_PROMPT,
	startUndoLines,
	systemdLaunchLines,
} from "./ssh-omp-scripts";
import {
	WORKER_CALL_TIMEOUT_MS,
	type WorkerAgentStatusResult,
	type WorkerInterruptResult,
	type WorkerPromptResult,
} from "./worker-status";
import {
	lostInstruction,
	lostInstructionLine,
	mayHaveRun,
	refuseUnconfirmed,
	unconfirmedWorker,
	workerSeen,
} from "./worker-unconfirmed";

const READ_TAIL_CHARS = 4_000;

/** A row `sshOmpRuntime` can start: the worker's name, its working directory and an optional model override. */
export interface SshOmpRow {
	agent: string;
	worktree: string;
	workerModel: string | null;
}

export interface SshOmpOptions {
	sshTarget: string;
	ompBin?: string;
	/** Profile the runner exports as `OMP_PROFILE` (absent → the host account's own agent directory). */
	ompProfile?: string;
	ompArgs?: readonly string[];
	memoryHigh?: string;
	memoryMax?: string;
	timeoutMs?: number;
	run?: ProcessRunner;
}

/** Every configured `dispatchHosts` entry is an ssh-omp host. */
export const hasSshOmpHost = (hosts: Record<string, DispatchHostConfig> | undefined): boolean =>
	Object.keys(hosts ?? {}).length > 0;

export function sshOmpHostOptions(
	entry: DispatchHostConfig,
	opts: {
		timeoutMs?: number;
		run?: ProcessRunner;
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

function assertSafeAgent(agent: string): { unit: string; dirExpr: string } {
	if (!OWNER_NAME_PATTERN.test(agent)) throw new Error(`안전하지 않은 워커 이름: ${agent}`);
	return { unit: `jabbu-w-${agent}.service`, dirExpr: `$HOME/.jabbu-workers/${agent}` };
}

/** Sorts by time, so follow-ups run in the order they were sent. */
const newInstructionId = (): string => `${Date.now()}-${randomUUID().slice(0, 8)}`;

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

/** The free-form remote worker runtime, backed by `ssh` + `systemd-run --user` + `omp -p --mode json --session-dir --continue`. */
export function sshOmpRuntime<Row extends SshOmpRow>(optionsOf: (row: Row) => SshOmpOptions) {
	/** The per-call setup every method starts with: resolved options plus the safe unit and directory. */
	const setupRow = (row: Row) => ({ opts: optionsOf(row), ...assertSafeAgent(row.agent) });
	/** `start` and a `prompt` relaunch install the same current runner, so an old one on the host does not live on. */
	const writeRunner = (row: Row, opts: SshOmpOptions, dirExpr: string): string =>
		runnerWriteLines(
			buildRunnerScript(
				dirExpr,
				opts.ompBin ?? "omp",
				withWorkerModel(opts.ompArgs, row.workerModel) ?? [],
				opts.ompProfile,
			),
		);
	return {
		/** Throws `UnconfirmedWorkerError` when the call was lost and the instruction may be running. */
		async start(row: Row, prompt: string): Promise<{ ok: true; paneId: string } | { ok: false; error: string }> {
			const { opts, unit, dirExpr } = setupRow(row);
			const { workdirExpr, props } = workdirAndProps(row.worktree, opts);
			const id = `start-${newInstructionId()}`;
			// No `rm -f` here (unlike interrupt/close): a prompt queued while the worker was dead was already
			// recorded as delivered-but-unstarted, and the runner drains it after the resume prompt — the new
			// `0000-start.txt` sorts first, so the queued prompt is never read before the resume.
			const script = [
				"set -eu",
				`DIR="${dirExpr}"`,
				startUndoLines(unit, id),
				'mkdir -p "$DIR/session" "$DIR/pending"',
				'chmod 700 "$DIR" "$DIR/session" "$DIR/pending"',
				workdirExpr,
				recordLines(id, prompt),
				`keep "$DIR/pending/${START_PROMPT}"`,
				'keep "$DIR/workdir.txt"',
				'keep "$DIR/runner.sh"',
				"STAGED=1",
				'printf "%s" "$WD" > "$DIR/workdir.txt"',
				'MINE=$(ls -i "$SAVED" | cut -d " " -f 1)',
				queueLine(id, START_PROMPT),
				writeRunner(row, opts, dirExpr),
				systemdLaunchLines(unit, props),
				"DONE=1",
			].join("\n");
			const res = await runRemoteBash(opts, script, prompt);
			if (res.code === 0 && !res.timedOut) return { ok: true, paneId: "" };
			if (mayHaveRun(res)) throw unconfirmedWorker("start", opts.sshTarget, row.agent, commandFailure(res), id);
			return { ok: false, error: `ssh-omp start failed: ${commandFailure(res)}` };
		},

		/**
		 * `askedCwd` (the directory the caller named for a follow-up) is compared on the host, in the same call, with the
		 * one the existing worker runs in; `otherCwd` is that actual directory when they differ. Asked before every
		 * instruction, so it throws `UnconfirmedWorkerError` while an earlier one to this worker is unconfirmed.
		 */
		async exists(
			row: Row,
			askedCwd?: string,
		): Promise<{ ok: true; exists: boolean; otherCwd?: string } | { ok: false; error: string }> {
			const { opts, unit, dirExpr } = setupRow(row);
			refuseUnconfirmed(opts.sshTarget, row.agent);
			// `runner.sh` starts in whatever `workdir.txt` says, so a follow-up cannot move the worker. Both sides go
			// through `realpath` so another spelling of the same directory is not refused.
			const compare =
				askedCwd === undefined
					? []
					: [
							workdirAndProps(askedCwd, opts).workdirExpr,
							`HAVE=$(cat "${dirExpr}/workdir.txt" 2>/dev/null || true)`,
							'if [ -n "$HAVE" ]; then',
							`  A=$(realpath -e -- "$WD" 2>/dev/null) || A=\${WD%/}`,
							`  B=$(realpath -e -- "$HAVE" 2>/dev/null) || B=\${HAVE%/}`,
							'  [ "$A" = "$B" ] || printf "OTHER-CWD %s\\n" "$HAVE"',
							"fi",
						];
			const script = [
				`if [ -d "${dirExpr}/session" ] || systemctl --user is-active -q "${unit}"; then`,
				...compare,
				"echo YES; else echo NO; fi",
			].join("\n");
			const res = await runRemoteBash(opts, script);
			if (res.code !== 0 || res.timedOut) return { ok: false, error: `ssh-omp exists failed: ${commandFailure(res)}` };
			const lines = res.stdout.trim().split("\n");
			const otherCwd = lines.find((line) => line.startsWith("OTHER-CWD "))?.slice("OTHER-CWD ".length);
			return { ok: true, exists: lines.at(-1) === "YES", ...(otherCwd === undefined ? {} : { otherCwd }) };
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

		/** Throws `UnconfirmedWorkerError` when the call was lost before the host said it queued the prompt. */
		async prompt(row: Row, text: string): Promise<WorkerPromptResult> {
			const { opts, unit, dirExpr } = setupRow(row);
			const id = newInstructionId();
			const { workdirExpr, props } = workdirAndProps(row.worktree, opts);
			// Queue first, launch second: the `mv` (`queueLine`) is the delivery, the `systemd-run` only starts the runner that
			// consumes it. A relaunch failure must not report the queued prompt as undelivered (a retry would queue
			// it twice); it returns `unconfirmed` instead, which the callers record as delivered-but-unstarted.
			const script = [
				"set -eu",
				`DIR="${dirExpr}"`,
				`trap '${forgetUnsentLine(id)}' EXIT`,
				'mkdir -p "$DIR/pending" "$DIR/session"',
				recordLines(id, text),
				queueLine(id, `${id}.txt`),
				'printf "QUEUED\\n"',
				'if flock -n "$DIR/run.lock" true 2>/dev/null; then',
				`  [ -s "$DIR/workdir.txt" ] && WD=$(cat "$DIR/workdir.txt") || { ${workdirExpr}; printf "%s" "$WD" > "$DIR/workdir.txt"; }`,
				writeRunner(row, opts, dirExpr),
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
			if (mayHaveRun(res)) throw unconfirmedWorker("followup", opts.sshTarget, row.agent, commandFailure(res), id);
			return { ok: false, error: `ssh-omp prompt failed: ${commandFailure(res)}` };
		},

		async read(row: Row): Promise<{ ok: boolean; output?: string; error?: string; missing?: true }> {
			const { opts, unit, dirExpr } = setupRow(row);
			const lost = lostInstruction(opts.sshTarget, row.agent);
			// `last-answer.txt` is the previous turn's answer: while a run is in flight it is stale, so the script
			// reports the unit state and the session path first, and the TEXT payload is only served when idle.
			const script = [
				`DIR="${dirExpr}"`,
				// Before the unit state, and what still waits before it too: a prompt gone from the queue by now is either
				// running in the state read next or finished, never about to start.
				...(lost === undefined
					? ["CAME=no"]
					: [lookLines(lost), 'WAITING=$(ls -1 "$DIR/pending"/*.txt 2>/dev/null | wc -l | tr -d " ")']),
				`STATE=$(systemctl --user show "${unit}" -p ActiveState --value 2>/dev/null || echo inactive)`,
				'printf "STATE %s\\n" "$STATE"',
				'LATEST=$(ls -1t "$DIR/session"/*.jsonl "$DIR/session"/*/*.jsonl 2>/dev/null | head -n 1 || true)',
				'printf "SESS-PATH %s\\n" "$LATEST"',
				// No session directory and no live unit: there is no such worker, which is not the same as no output yet.
				'if [ "$CAME" = no ] && [ ! -d "$DIR/session" ]; then case "$STATE" in active|activating|deactivating|reloading) ;; *) printf "MISSING\\n" ;; esac; fi',
				...(lost === undefined ? [] : ['printf "LOST %s %s\\n" "$WAITING" "$CAME"']),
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
			if (lines[2] === "MISSING") {
				workerSeen(opts.sshTarget, row.agent);
				return { ok: true, output: "", missing: true };
			}
			const [, waiting = "0", came = "unknown"] = /^LOST (\d+) (yes|no|unknown)$/.exec(lines[2] ?? "") ?? [];
			const textAt = res.stdout.indexOf("TEXT\n");
			// Stopped for good with nothing filed: the run ended before it could save an answer. Not said while
			// `deactivating` (it may still be writing), nor of a lost instruction, which has its own line.
			const unanswered = textAt === -1 && (state === "inactive" || state === "failed");
			// The state above belongs with whatever output follows: the last answer may be from before the lost instruction.
			const answered = (output: string): { ok: true; output: string } => {
				if (lost === undefined) {
					if (!unanswered) return { ok: true, output };
					const last = output === "" ? "" : `\n마지막으로 남은 글(앞 지시의 글일 수 있습니다):\n${output}`;
					return { ok: true, output: `답을 남기지 못하고 끝났습니다.${last}` };
				}
				workerSeen(opts.sshTarget, row.agent);
				return { ok: true, output: `${lostInstructionLine(came, running, Number(waiting))}\n${output}` };
			};
			if (textAt !== -1 && !running) {
				const tail = redact(res.stdout.slice(textAt + "TEXT\n".length))
					.slice(-READ_TAIL_CHARS)
					.replace(CUT_LOW_HALF, "");
				return answered(tail);
			}
			if (latest === "") return answered("");
			try {
				const found = await readRemoteLastAssistant(opts.sshTarget, latest, opts.run);
				const out =
					found === undefined ? "" : redact(lastAnswerText(found)).slice(-READ_TAIL_CHARS).replace(CUT_LOW_HALF, "");
				return answered(out);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				// What became of the lost instruction is known all the same: that is what was asked, and what frees the name.
				return lost === undefined ? { ok: false, error: reason } : answered(`(최근 출력을 읽지 못함: ${reason})`);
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
