import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { type DispatchHostConfig, type DispatchPoolConfig, trimTrailing } from "../config";
import { profileExportLines } from "../core/remote-shell";
import { SSH_FAILURE, sshCommand } from "../lanes/host";
import { asFilePrompt } from "../omp/system-prompt-file";
import type { HostHealthCache } from "../ops/host-health";
import {
	DEFAULT_PROBE_TIMEOUT_MS,
	DEFAULT_PROBE_TTL_MS,
	defaultRemoteProbeCache,
	type RemoteProbeCache,
} from "../ops/remote-capacity";
import { redactThenClip } from "../redact";
import { escapeRegExp } from "../safety/handoff-remote-vcs";
import type { DiskView, HostLoadReader } from "../turn/host-resources";
import type { SessionCeilingGate } from "../turn/host-sessions";
import {
	type CandidateEval,
	compareCandidates,
	DEFAULT_LOCAL_PENALTY,
	evaluateLocal,
	evaluateRemote,
} from "./host-picker";
import {
	dispatchEnv,
	type OmpPrintOptions,
	type OmpPrintResult,
	ompPrintArgs,
	printResult,
	realProcessRunner,
	remoteShellQuote,
	runOmpPrint,
} from "./omp";
import { checkRemoteStart } from "./remote-preflight";
import { hostedOverlayLine } from "./ssh-omp-scripts";

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SPAWN_FAILED = "spawn failed: ";
/** ssh's lines that only report that the connection ended: what matters is the line before them. */
const TRAILING_DISCONNECT =
	/^(?:Connection (?:closed|reset) by .+ port \d+|Connection to .+ port \d+ timed out|Disconnected from .+)$/;
/** ssh's own messages for a failure to connect, exchange keys or authenticate, all before any remote command runs. */
const PRE_SHELL_FAILURES: readonly RegExp[] = [
	/^ssh: connect to host .+ port \d+: /,
	/^ssh: Could not resolve hostname /,
	/^\S+@\S+: Permission denied \([^)]*\)\./,
	/^Host key verification failed\./,
	/^kex_exchange_identification: /,
	/^Unable to negotiate with /,
	/^Connection timed out during banner exchange/,
	/^Received disconnect from .+Too many authentication failures/,
];

export interface SimpleOffloadContext {
	originKey: string;
	homeDir: string;
	workspaceDir: string;
	pinnedLocal: boolean;
	dispatchPool?: DispatchPoolConfig | undefined;
	dispatchHosts?: Record<string, DispatchHostConfig> | undefined;
	hostLoad?: Partial<HostLoadReader> | undefined;
	diskHeadroom?: ((path: string) => DiskView) | undefined;
	hostSessions?: SessionCeilingGate | undefined;
	probeCache?: RemoteProbeCache | undefined;
	extraForbiddenPaths?: readonly string[] | undefined;
	/** Host health cache for the preflight (absent: the daemon-wide cache). */
	healthCache?: HostHealthCache | undefined;
	now?: (() => number) | undefined;
	log: {
		info(event: string, fields?: Record<string, unknown>): void;
		warn(event: string, fields?: Record<string, unknown>): void;
	};
}

/**
 * Returns true when `task` explicitly mentions the local `workspaceDir` or `homeDir` path, absolute or, for a dir at or
 * under `userHome`, spelled `~/…`, `$HOME/…` or `${HOME}/…`.
 */
export function referencesLocalWorkspace(
	task: string,
	workspaceDir: string,
	homeDir: string,
	userHome: string = homedir(),
): boolean {
	const home = trimTrailing(userHome);
	for (const raw of [workspaceDir, homeDir]) {
		const dir = trimTrailing(raw);
		if (dir === "") continue;
		if (task.includes(dir)) return true;
		if (home === "" || (dir !== home && !dir.startsWith(`${home}/`))) continue;
		// The name must end here: `~/.app-workers` or `~/.app2` are other directories than `~/.app`.
		const prefix = `(?:~|(?:\\$HOME|\\$\\{HOME\\})["']?)`;
		const rel = escapeRegExp(dir.slice(home.length));
		if (new RegExp(`${prefix}${rel}(?![A-Za-z0-9_-]|\\.\\w)`).test(task)) return true;
	}
	return false;
}

async function pickSimpleHost(
	options: Pick<OmpPrintOptions, "task" | "run">,
	ctx: SimpleOffloadContext,
): Promise<{ host: string; entry: DispatchHostConfig; score: number } | null> {
	const pool = ctx.dispatchPool;
	if (
		pool?.simpleOffload !== true ||
		ctx.pinnedLocal ||
		referencesLocalWorkspace(options.task, ctx.workspaceDir, ctx.homeDir)
	) {
		return null;
	}
	const remoteEntries = Object.entries(ctx.dispatchHosts ?? {}).filter(
		([, entry]) => entry.pool?.enabled === true && !entry.ssh.startsWith("-"),
	);
	if (remoteEntries.length === 0) return null;

	const cache = ctx.probeCache ?? defaultRemoteProbeCache;
	const probes = await cache.probeMany(
		remoteEntries.map(([host, entry]) => [host, entry] as const),
		{
			timeoutMs: pool.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
			ttlMs: pool.probeTtlMs ?? DEFAULT_PROBE_TTL_MS,
			...(options.run === undefined ? {} : { run: options.run }),
			...(ctx.now === undefined ? {} : { now: ctx.now }),
		},
	);

	const localPenalty = pool.localPenalty ?? DEFAULT_LOCAL_PENALTY;
	const candidates: { eval: CandidateEval; entry?: DispatchHostConfig }[] = [];
	for (const [host, entry] of remoteEntries) {
		const remote = evaluateRemote(host, entry, probes.get(host), localPenalty);
		if (remote.passed) candidates.push({ eval: remote, entry });
	}
	if (candidates.length === 0) return null;

	const local = await evaluateLocal(ctx, ctx.workspaceDir, localPenalty);
	if (local.passed) candidates.push({ eval: local });

	const winner = candidates.sort((a, b) => compareCandidates(a.eval, b.eval))[0];
	if (winner?.entry === undefined) return null;
	return { host: winner.eval.host, entry: winner.entry, score: winner.eval.score as number };
}

function buildRemotePrintScript(
	entry: DispatchHostConfig,
	options: OmpPrintOptions,
	overlayText: string | undefined,
	marker: string,
): string {
	const ompBin = entry.ompBin ?? "omp";
	const printArgs = ompPrintArgs({
		ompBin,
		systemPromptAppendix: "",
		...(options.model === undefined ? {} : { model: options.model }),
		...(options.thinking === undefined ? {} : { thinking: options.thinking }),
		...(options.tools === undefined ? {} : { tools: options.tools }),
	});
	// Exclude `-p --no-session --append-system-prompt <appendix>` tail to inject remote `$TMPDIR` paths.
	const tailStart = printArgs.indexOf("--append-system-prompt");
	const extraFlags = tailStart === -1 ? [] : printArgs.slice(tailStart + 2);
	const envLines = Object.entries(options.env ?? {})
		.filter(([k, v]) => ENV_KEY.test(k) && typeof v === "string")
		.map(([k, v]) => `export ${k}=${remoteShellQuote(v)}`);
	const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
	return [
		// Before anything else: seeing it on stdout proves the remote shell ran, so the task may have run too.
		`printf '%s\\n' ${remoteShellQuote(marker)}`,
		"set -u",
		'export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"',
		`export LC_ALL="\${LC_ALL:-C.UTF-8}"`,
		"export OMP_NONINTERACTIVE=1",
		...profileExportLines(entry.ompProfile ?? options.ompProfile),
		...envLines,
		`TMPDIR=$(mktemp -d "\${TMPDIR:-/tmp}/jabbu-simple-XXXXXX")`,
		'chmod 700 "$TMPDIR"',
		"trap 'rm -rf \"$TMPDIR\"' EXIT HUP INT TERM",
		`RAW=${remoteShellQuote(entry.workDir ?? "~")}`,
		`case "$RAW" in ""|"~") WD="$HOME" ;; "~/"*) WD="$HOME/\${RAW#"~/"}" ;; *) WD="$RAW" ;; esac`,
		// A missing workdir fails the run instead of silently substituting $HOME: the preflight in
		// `runSimpleWithOffload` refuses it first, and this guards the dir vanishing between the check and the run.
		'[ -d "$WD" ] || exit 1',
		// stdin is the appendix's base64 on one line, then the task (`remotePrintStdin`): neither rides in this script,
		// which travels as one argv element (128 KiB on Linux) on both ends of ssh. `read` takes exactly that line.
		"IFS= read -r APPENDIX_B64 || exit 1",
		'printf \'%s\' "$APPENDIX_B64" | base64 -d > "$TMPDIR/appendix.txt" && chmod 600 "$TMPDIR/appendix.txt" || exit 1',
		'cat > "$TMPDIR/prompt.txt"',
		'chmod 600 "$TMPDIR/prompt.txt"',
		`${hostedOverlayLine('"$TMPDIR/hosted.yml"')} && chmod 600 "$TMPDIR/hosted.yml" || exit 1`,
		...(overlayText === undefined
			? []
			: [
					`printf '%s' ${remoteShellQuote(b64(overlayText))} | base64 -d > "$TMPDIR/overlay.yml" && chmod 600 "$TMPDIR/overlay.yml"`,
				]),
		'cd "$WD" || exit 1',
		[
			remoteShellQuote(ompBin),
			"-p",
			"--no-session",
			// The hosted defaults first: the owner's overlay after them wins, as in the local `runOmpPrint`.
			"--config",
			'"$TMPDIR/hosted.yml"',
			...(overlayText === undefined ? [] : ["--config", '"$TMPDIR/overlay.yml"']),
			// A path without a newline: omp reads the file the script wrote from stdin (`remotePrintStdin`, imports
			// defused by `asFilePrompt`), so the appendix never rides in argv.
			"--append-system-prompt",
			'"$TMPDIR/appendix.txt"',
			...extraFlags.map(remoteShellQuote),
			"--",
			'"$(cat "$TMPDIR/prompt.txt")"',
		].join(" "),
		"rc=$?",
		// omp's own 255 is the same byte as ssh's failure code on the wire: remap it so a 255 the caller sees is always
		// ssh's own. The original code rides on stderr's last line (see runRemoteOmpPrint).
		'if [ "$rc" = 255 ]; then echo "omp exited 255 (remapped to 254: ssh failure is 255)" >&2; rc=254; fi',
		'exit "$rc"',
	].join("\n");
}

/** The remote print script's stdin: the appendix as it must sit in a file (`asFilePrompt`), as one base64 line (no newline inside), then the task verbatim. */
const remotePrintStdin = (appendix: string, task: string): string =>
	`${Buffer.from(asFilePrompt(appendix), "utf8").toString("base64")}\n${task}`;

/** True when ssh's own last words say it failed before reaching the remote shell. */
function failedBeforeShell(stderr: string): boolean {
	const last = stderr
		.split("\n")
		.map((line) => line.trimEnd())
		.filter((line) => line !== "" && !TRAILING_DISCONNECT.test(line))
		.at(-1);
	return last !== undefined && PRE_SHELL_FAILURES.some((pattern) => pattern.test(last));
}

/** A remote attempt's end: a result to hand back, or proof the task never started there, so it may run locally. */
type RemoteAttempt = { done: OmpPrintResult; uncertain: boolean } | { runLocal: string };

async function runRemoteOmpPrint(
	host: string,
	entry: DispatchHostConfig,
	options: OmpPrintOptions,
	timeoutMs: number,
): Promise<RemoteAttempt> {
	const marker = `jabbu-simple-shell-${randomUUID()}`;
	let script: string;
	try {
		const overlayText = options.overlayConfig === undefined ? undefined : readFileSync(options.overlayConfig, "utf8");
		script = buildRemotePrintScript(entry, options, overlayText, marker);
	} catch (error) {
		return { runLocal: redactThenClip(`오버레이 읽기 실패: ${String(error)}`, 120) };
	}
	const result = await (options.run ?? realProcessRunner)(
		sshCommand(entry.ssh, ["bash", "-lc", remoteShellQuote(script)]),
		{
			timeoutMs,
			env: dispatchEnv(options.inheritedEnv ?? process.env),
			stdin: remotePrintStdin(options.systemPromptAppendix, options.task),
			...(options.signal === undefined ? {} : { signal: options.signal }),
		},
	);
	// A login profile may print ahead of the marker: drop the marker's line wherever it sits.
	const at = result.stdout.indexOf(marker);
	const entered = at !== -1;
	const stdout = entered
		? result.stdout.slice(0, at) + result.stdout.slice(at + marker.length).replace(/^\r?\n/, "")
		: result.stdout;
	const printed = printResult({ ...result, stdout }, options.maxChars ?? 8_000);
	const lost = result.code === SSH_FAILURE || result.code === null;
	if (result.timedOut || options.signal?.aborted || !lost) return { done: printed, uncertain: false };
	const stderr = result.stderr ?? "";
	// ssh never started (`realProcessRunner` answers a refused spawn this way).
	const unspawned = result.code === null && stderr === "" && result.stdout.startsWith(SPAWN_FAILED);
	if (unspawned || (!entered && result.code === SSH_FAILURE && failedBeforeShell(stderr))) {
		return { runLocal: printed.failure ?? "ssh_failed" };
	}
	const said = redactThenClip(stderr.trim().split("\n").at(-1) ?? "", 160);
	const failure =
		`종료 코드 ${result.code ?? "없음"}: ${host}와의 연결이 끊겨 결과가 불확실합니다. ` +
		"지시가 그쪽에서 이미 실행됐거나 아직 실행 중일 수 있어 다시 실행하지 않았습니다. " +
		`다시 시도하기 전에 해당 호스트를 확인하세요.${said === "" ? "" : ` (ssh: ${said})`}`;
	return { done: { ...printed, ok: false, failure }, uncertain: true };
}

/**
 * Executes `mode: "simple"` (`omp -p --no-session`) on the best `ssh-omp` remote pool host when
 * `dispatchPool.simpleOffload` is enabled; a task naming local paths stays local.
 * A picked host first passes the shared remote-start preflight (`checkRemoteStart`): a missing workdir (or a
 * missing omp/profile, or an unreachable host) refuses the offload and the run goes local instead of running in
 * the host's `$HOME` or failing on the host.
 * Once a remote run is attempted, it is repeated locally only when the task provably never started there (ssh could
 * not be spawned, connect or authenticate); any other lost connection is reported as uncertain, not run twice. The
 * remote attempt and that fallback share one time limit.
 */
export async function runSimpleWithOffload(
	options: OmpPrintOptions,
	ctx: SimpleOffloadContext,
): Promise<OmpPrintResult> {
	let localOptions = options;
	const picked = await pickSimpleHost(options, ctx);
	if (picked !== null) {
		ctx.log.info("dispatch_simple", { origin: ctx.originKey, host: picked.host, score: picked.score });
		const checked = await checkRemoteStart({
			host: picked.host,
			entry: picked.entry,
			cwd: picked.entry.workDir ?? "~",
			workspaceDir: ctx.workspaceDir,
			...(options.ompProfile === undefined ? {} : { botOmpProfile: options.ompProfile }),
			...(ctx.extraForbiddenPaths === undefined ? {} : { extraForbiddenPaths: ctx.extraForbiddenPaths }),
			...(options.run === undefined ? {} : { run: options.run }),
			...(ctx.now === undefined ? {} : { now: ctx.now }),
			...(ctx.healthCache === undefined ? {} : { cache: ctx.healthCache }),
		});
		if (!checked.ok) {
			ctx.log.warn("dispatch_simple_remote_refused", {
				origin: ctx.originKey,
				host: picked.host,
				error: checked.error,
			});
		} else {
			// A simple run is a real worker on the host: reserve capacity until it ends, so the next pick sees it
			// (the probe only counts `jabbu-w-*` worker and `jabbu-lane-*` units). Released before any local fallback runs.
			const cache = ctx.probeCache ?? defaultRemoteProbeCache;
			cache.noteInflightStarted(picked.host);
			const limitMs = options.timeoutMs ?? 600_000;
			const now = ctx.now ?? Date.now;
			const startedAt = now();
			let remote: RemoteAttempt;
			try {
				remote = await runRemoteOmpPrint(picked.host, picked.entry, options, limitMs);
			} finally {
				cache.noteInflightEnded(picked.host);
			}
			if ("done" in remote) {
				const { done } = remote;
				if (remote.uncertain) {
					ctx.log.warn("dispatch_simple_remote_uncertain", {
						origin: ctx.originKey,
						host: picked.host,
						error: done.failure,
					});
				}
				ctx.log.info("dispatch_simple_done", { ok: done.ok, code: done.code, host: picked.host });
				return done;
			}
			ctx.log.warn("dispatch_simple_remote_fallback", {
				origin: ctx.originKey,
				host: picked.host,
				error: remote.runLocal,
			});
			const elapsedMs = Math.max(0, now() - startedAt);
			localOptions = { ...options, timeoutMs: Math.max(1, limitMs - elapsedMs) };
		}
	} else {
		ctx.log.info("dispatch_simple", { origin: ctx.originKey });
	}
	const local = await runOmpPrint(localOptions);
	ctx.log.info("dispatch_simple_done", { ok: local.ok, code: local.code });
	return local;
}
