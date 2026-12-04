import { randomUUID } from "node:crypto";
import type { DispatchHostConfig } from "../config-dispatch-hosts";
import {
	dispatchEnv,
	type HerdrAgentStatusResult,
	type HerdrInterruptResult,
	type HerdrPromptResult,
	OWNER_NAME_PATTERN,
	type ProcessRunner,
	type RunProcessResult,
	readRemoteLastAssistant,
	realProcessRunner,
	remoteShellQuote,
	START_HERDR_TIMEOUT_MS,
} from "../dispatch/omp";
import { lastAnswerOf } from "../omp/session-tail";
import { redact, redactThenClip } from "../redact";
import { buildWorkerFloorsPrompt } from "../safety/prompt";
import type { PromptLanguage } from "../safety/prompt-language";
import { sshCommand } from "./host";
import type { TaskRow } from "./ledger";
import { withWorkerModel } from "./worker-tier";

const READ_TAIL_CHARS = 4_000;
const CUT_LOW_HALF = /^[\uDC00-\uDFFF]/;
const MEMORY_LIMIT_PATTERN = /^[1-9]\d*[KMG]$/;

/** A row `sshOmpRuntime` can start: a [TASK] row (with its branch, for the worker floors) or a plain dispatch row. */
export type SshOmpRow = Pick<TaskRow, "agent" | "worktree" | "workerModel"> & { branch?: string };

export interface SshOmpOptions {
	sshTarget: string;
	ompBin?: string;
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

/** Appends `--append-system-prompt <floors>` unless the args already carry one (an owner-configured one wins). */
export function withWorkerFloors(args: readonly string[] | undefined, floors: string): string[] {
	return args?.includes("--append-system-prompt") ? [...args] : [...(args ?? []), "--append-system-prompt", floors];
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
	opts: { timeoutMs?: number; run?: ProcessRunner; secretsDir?: string; promptLanguage?: PromptLanguage } = {},
): SshOmpOptions {
	const memoryHigh = entry.memoryHigh ?? entry.pool?.memoryHigh;
	const memoryMax = entry.memoryMax ?? entry.pool?.memoryMax;
	return {
		sshTarget: entry.ssh,
		...(entry.ompBin === undefined ? {} : { ompBin: entry.ompBin }),
		...(entry.ompArgs === undefined ? {} : { ompArgs: entry.ompArgs }),
		...(opts.secretsDir === undefined ? {} : { secretsDir: opts.secretsDir }),
		...(opts.promptLanguage === undefined ? {} : { promptLanguage: opts.promptLanguage }),
		...(memoryHigh === undefined ? {} : { memoryHigh }),
		...(memoryMax === undefined ? {} : { memoryMax }),
		...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
		...(opts.run === undefined ? {} : { run: opts.run }),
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
): SshOmpOptions {
	const entry = host !== null && hosts !== undefined && Object.hasOwn(hosts, host) ? hosts[host] : undefined;
	if (entry === undefined) throw new Error(`알 수 없는 호스트: ${String(host)}`);
	return sshOmpHostOptions(entry, {
		...(run === undefined ? {} : { run }),
		...(timeoutMs === undefined ? {} : { timeoutMs }),
		...(secretsDir === undefined ? {} : { secretsDir }),
		...(promptLanguage === undefined ? {} : { promptLanguage }),
	});
}

function assertSafeAgent(agent: string): { unit: string; dirExpr: string } {
	if (!OWNER_NAME_PATTERN.test(agent)) throw new Error(`안전하지 않은 워커 이름: ${agent}`);
	return { unit: `jabbu-w-${agent}.service`, dirExpr: `$HOME/.jabbu-workers/${agent}` };
}

function sshFailure(result: RunProcessResult, max = 160): string {
	if (result.timedOut) return "timed out";
	return redactThenClip(result.stderr?.trim() || result.stdout.trim() || `exit ${result.code}`, max);
}

async function runRemoteBash(opts: SshOmpOptions, script: string, stdin?: string): Promise<RunProcessResult> {
	return (opts.run ?? realProcessRunner)(sshCommand(opts.sshTarget, ["bash", "-lc", remoteShellQuote(script)]), {
		timeoutMs: opts.timeoutMs ?? START_HERDR_TIMEOUT_MS,
		env: dispatchEnv(process.env),
		...(stdin === undefined ? {} : { stdin }),
	});
}

function workdirAndProps(worktree: string, opts: SshOmpOptions): { workdirExpr: string; props: string } {
	const qWork = remoteShellQuote(worktree);
	const workdirExpr = `RAW=${qWork}; case "$RAW" in "~") WD="$HOME" ;; "~/"*) WD="$HOME/\${RAW#~/}" ;; *) WD="$RAW" ;; esac`;
	const props: string[] = [];
	if (opts.memoryHigh !== undefined && MEMORY_LIMIT_PATTERN.test(opts.memoryHigh))
		props.push("-p", `MemoryHigh=${opts.memoryHigh}`);
	if (opts.memoryMax !== undefined && MEMORY_LIMIT_PATTERN.test(opts.memoryMax))
		props.push("-p", `MemoryMax=${opts.memoryMax}`);
	return { workdirExpr, props: props.join(" ") };
}

function buildRunnerScript(dirExpr: string, ompBin: string, agentArgs: readonly string[]): string {
	const qOmp = remoteShellQuote(ompBin);
	const qArgs = agentArgs.map(remoteShellQuote).join(" ");
	return [
		"#!/usr/bin/env bash",
		"set -u",
		'export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"',
		`DIR="${dirExpr}"`,
		`OMP_BIN=${qOmp}`,
		`OMP_ARGS=(${qArgs})`,
		'WD=$(cat "$DIR/workdir.txt")',
		"while true; do",
		'  exec 9>"$DIR/run.lock"',
		"  flock -n 9 || exit 0",
		"  while true; do",
		'    next=$(ls -1 "$DIR/pending"/*.txt 2>/dev/null | head -n 1 || true)',
		'    [ -z "$next" ] && break',
		'    prompt=$(cat "$next")',
		'    rm -f "$next"',
		"    extra=()",
		'    if [ -n "$(find "$DIR/session" -maxdepth 2 -name "*.jsonl" -print -quit 2>/dev/null)" ]; then',
		"      extra+=(--continue)",
		"    fi",
		'    out_json="$DIR/last-run.jsonl"',
		`    "$OMP_BIN" -p --mode json --session-dir "$DIR/session" "\${extra[@]}" "\${OMP_ARGS[@]}" -- "$prompt" >"$out_json" 2>"$DIR/last-stderr.txt"`,
		"    rc=$?",
		'    python3 - "$out_json" "$DIR/last-answer.txt" "$rc" <<\'PY\'',
		"import json, os, sys",
		"src, dst, rc = sys.argv[1], sys.argv[2], sys.argv[3]",
		'text = ""',
		"try:",
		'    with open(src, "r", encoding="utf-8", errors="replace") as f:',
		"        for line in f:",
		'            if not line.startswith(\'{"type":"message_end"\'):',
		"                continue",
		"            try:",
		"                ev = json.loads(line)",
		"            except Exception:",
		"                continue",
		'            msg = ev.get("message")',
		'            if not isinstance(msg, dict) or msg.get("role") != "assistant":',
		"                continue",
		'            parts = msg.get("content")',
		"            if isinstance(parts, list):",
		'                said = "".join(str(p.get("text", "")) for p in parts if isinstance(p, dict) and p.get("type") == "text")',
		"                if said.strip():",
		"                    text = said",
		"except Exception:",
		"    pass",
		"if not text.strip():",
		'    err = ""',
		"    try:",
		'        with open(os.path.join(os.path.dirname(dst), "last-stderr.txt"), "r", encoding="utf-8", errors="replace") as ef:',
		"            err = ef.read().strip()",
		"    except Exception:",
		"        pass",
		'    text = err or (f"(exit {rc})" if rc != "0" else "(빈 출력)")',
		'tmp = dst + ".tmp"',
		'with open(tmp, "w", encoding="utf-8") as out:',
		"    out.write(text)",
		"os.replace(tmp, dst)",
		"PY",
		"  done",
		"  flock -u 9",
		'  [ -n "$(ls -1 "$DIR/pending"/*.txt 2>/dev/null | head -n 1 || true)" ] || break',
		"done",
	].join("\n");
}

function systemdLaunchLines(unit: string, props: string): string {
	return [
		// Wait out a previous unit that is still shutting down, not just one that is active: `is-active` already
		// reports false while deactivating, and a `systemd-run` into that window fails with "unit already exists".
		`for _ in $(seq 1 20); do s=$(systemctl --user show "${unit}" -p ActiveState --value 2>/dev/null || echo inactive); case "$s" in active|activating|deactivating|reloading) sleep 0.1 ;; *) break ;; esac; done`,
		`systemctl --user reset-failed "${unit}" 2>/dev/null || true`,
		`systemd-run --user --unit="${unit}" --working-directory="$WD" -E OMP_WIKI_NOTE_DISABLE=1 ${props} -- /bin/bash "$DIR/runner.sh"`,
	].join("\n");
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
	return { ok: false, detail: `${sshFailure(res)} (warning only)` };
}

/** Dashboard/status convenience wrapper for reading a `ssh-omp` row's live unit status. */
export function sshOmpAgentStatus(
	hosts: Record<string, DispatchHostConfig> | undefined,
	row: TaskRow,
	run?: ProcessRunner,
): Promise<HerdrAgentStatusResult> {
	return sshOmpRuntime(() => sshOmpOptionsFromHost(hosts, row.host, run)).status(row);
}

/** `TaskRuntime` backed by `ssh` + `systemd-run --user` + `omp -p --mode json --session-dir --continue` (no `herdr`). */
export function sshOmpRuntime<Row extends SshOmpRow = TaskRow>(optionsOf: (row: Row) => SshOmpOptions) {
	return {
		async start(row: Row, prompt: string): Promise<{ ok: true; paneId: string } | { ok: false; error: string }> {
			const opts = optionsOf(row);
			const { unit, dirExpr } = assertSafeAgent(row.agent);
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
			const runner = buildRunnerScript(dirExpr, opts.ompBin ?? "omp", agentArgs);
			const { workdirExpr, props } = workdirAndProps(row.worktree, opts);
			const script = [
				"set -eu",
				`DIR="${dirExpr}"`,
				'mkdir -p "$DIR/session" "$DIR/pending"',
				'chmod 700 "$DIR" "$DIR/session" "$DIR/pending"',
				'rm -f "$DIR/pending/"*.txt',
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
			return { ok: false, error: `ssh-omp start failed: ${sshFailure(res)}` };
		},

		async exists(row: Row): Promise<{ ok: true; exists: boolean } | { ok: false; error: string }> {
			const opts = optionsOf(row);
			const { unit, dirExpr } = assertSafeAgent(row.agent);
			const script = `if [ -d "${dirExpr}/session" ] || systemctl --user is-active -q "${unit}"; then echo YES; else echo NO; fi`;
			const res = await runRemoteBash(opts, script);
			if (res.code !== 0 || res.timedOut) return { ok: false, error: `ssh-omp exists failed: ${sshFailure(res)}` };
			return { ok: true, exists: res.stdout.trim().split("\n").at(-1) === "YES" };
		},

		async status(row: Row): Promise<HerdrAgentStatusResult> {
			const opts = optionsOf(row);
			const { unit, dirExpr } = assertSafeAgent(row.agent);
			const script = [
				`DIR="${dirExpr}"`,
				`STATE=$(systemctl --user show "${unit}" -p ActiveState --value 2>/dev/null || echo inactive)`,
				"HAS_SESS=no",
				'[ -d "$DIR/session" ] && HAS_SESS=yes',
				'LATEST=$(ls -1t "$DIR/session"/*.jsonl "$DIR/session"/*/*.jsonl 2>/dev/null | head -n 1 || true)',
				'printf "%s\\n%s\\n%s\\n" "$STATE" "$HAS_SESS" "$LATEST"',
			].join("\n");
			const res = await runRemoteBash(opts, script);
			if (res.code !== 0 || res.timedOut) return { ok: false, error: `ssh-omp status failed: ${sshFailure(res)}` };
			const [state = "inactive", hasSess = "no", latest = ""] = res.stdout.trimEnd().split("\n");
			const running = state === "active" || state === "activating" || state === "reloading";
			const status = running ? "working" : hasSess === "yes" ? "idle" : "gone";
			return latest.startsWith("/") && latest.endsWith(".jsonl")
				? { ok: true, status, sessionPath: latest }
				: { ok: true, status };
		},

		async prompt(row: Row, text: string): Promise<HerdrPromptResult> {
			const opts = optionsOf(row);
			const { unit, dirExpr } = assertSafeAgent(row.agent);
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
					error: `ssh-omp prompt queued but relaunch failed: ${sshFailure(res)}`,
					unconfirmed: true,
				};
			return { ok: false, error: `ssh-omp prompt failed: ${sshFailure(res)}` };
		},

		async read(row: Row): Promise<{ ok: boolean; output?: string; error?: string }> {
			const opts = optionsOf(row);
			const { unit, dirExpr } = assertSafeAgent(row.agent);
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
			if (res.code !== 0 || res.timedOut) return { ok: false, error: `ssh-omp read failed: ${sshFailure(res)}` };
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

		async interrupt(row: Row): Promise<HerdrInterruptResult> {
			const opts = optionsOf(row);
			const { unit, dirExpr } = assertSafeAgent(row.agent);
			const script = [
				`DIR="${dirExpr}"`,
				// Clear queued prompts BEFORE the SIGINT: once it kills the current run, the runner would otherwise
				// pick the next stale prompt up and start a new run before the stop lands.
				'rm -f "$DIR/pending/"*.txt',
				`systemctl --user kill -s SIGINT "${unit}" 2>/dev/null || true`,
				`for _ in $(seq 1 25); do systemctl --user is-active -q "${unit}" || break; sleep 0.2; done`,
				// A synchronous stop waits up to systemd's stop timeout and outruns the caller's 20 s budget, so the
				// ssh call's own timeout would be reported as the interrupt's outcome. Stop detached and let the
				// state re-read below decide instead.
				`systemctl --user is-active -q "${unit}" && systemctl --user stop --no-block "${unit}" 2>/dev/null || true`,
				`for _ in $(seq 1 25); do systemctl --user is-active -q "${unit}" || break; sleep 0.2; done`,
				`systemctl --user show "${unit}" -p ActiveState --value 2>/dev/null || echo inactive`,
			].join("\n");
			const res = await runRemoteBash(opts, script);
			if (res.code !== 0 || res.timedOut)
				return { confirmed: false, text: `중단 요청 실패(ssh-omp): ${sshFailure(res)}` };
			const state = res.stdout.trim().split("\n").at(-1) ?? "inactive";
			const active = state === "active" || state === "activating" || state === "reloading";
			return {
				confirmed: !active,
				status: active ? "working" : "idle",
				text: active ? `중단을 보냈지만 아직 실행 중입니다(ssh-omp 상태: ${state})` : "워커를 멈췄습니다(ssh-omp)",
			};
		},

		async close(row: Row): Promise<{ ok: true } | { ok: false; error: string }> {
			const opts = optionsOf(row);
			const { unit, dirExpr } = assertSafeAgent(row.agent);
			// Queued prompts must not survive the close: the next launch would run them before any new prompt.
			const script = [
				`DIR="${dirExpr}"`,
				'rm -f "$DIR/pending/"*.txt',
				`systemctl --user stop "${unit}" 2>/dev/null || true`,
				`systemctl --user reset-failed "${unit}" 2>/dev/null || true`,
			].join("\n");
			const res = await runRemoteBash(opts, script);
			return res.code === 0 && !res.timedOut
				? { ok: true }
				: { ok: false, error: `ssh-omp close failed: ${sshFailure(res)}` };
		},
	};
}
