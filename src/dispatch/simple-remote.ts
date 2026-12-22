import { readFileSync } from "node:fs";
import { type DispatchHostConfig, type DispatchPoolConfig, trimTrailing } from "../config-dispatch-hosts";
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

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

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

/** Returns true when `task` explicitly mentions the local `workspaceDir` or `homeDir` path. */
export function referencesLocalWorkspace(task: string, workspaceDir: string, homeDir: string): boolean {
	for (const raw of [workspaceDir, homeDir]) {
		const dir = trimTrailing(raw);
		if (dir !== "" && task.includes(dir)) return true;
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
		const { eval: remote } = evaluateRemote(host, entry, "", probes.get(host), localPenalty);
		if (remote.passed) candidates.push({ eval: remote, entry });
	}
	if (candidates.length === 0) return null;

	const local = await evaluateLocal(ctx, ctx.workspaceDir, localPenalty, "");
	if (local.passed) candidates.push({ eval: local });

	const winner = candidates.sort((a, b) => compareCandidates(a.eval, b.eval))[0];
	if (winner?.entry === undefined) return null;
	return { host: winner.eval.host, entry: winner.entry, score: winner.eval.score as number };
}

function buildRemotePrintScript(
	entry: DispatchHostConfig,
	options: OmpPrintOptions,
	overlayText: string | undefined,
): string {
	const ompBin = entry.ompBin ?? "omp";
	const printArgs = ompPrintArgs({
		ompBin,
		systemPromptAppendix: "",
		...(options.model === undefined ? {} : { model: options.model }),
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
		`case "$RAW" in ""|"~") WD="$HOME" ;; "~/"*) WD="$HOME/\${RAW#~/}" ;; *) WD="$RAW" ;; esac`,
		// A missing workdir fails the run instead of silently substituting $HOME: the preflight in
		// `runSimpleWithOffload` refuses it first, and this guards the dir vanishing between the check and the run.
		'[ -d "$WD" ] || exit 1',
		// stdin is the appendix's base64 on one line, then the task (`remotePrintStdin`): neither rides in this script,
		// which travels as one argv element (128 KiB on Linux) on both ends of ssh. `read` takes exactly that line.
		"IFS= read -r APPENDIX_B64 || exit 1",
		'printf \'%s\' "$APPENDIX_B64" | base64 -d > "$TMPDIR/appendix.txt" && chmod 600 "$TMPDIR/appendix.txt" || exit 1',
		'cat > "$TMPDIR/prompt.txt"',
		'chmod 600 "$TMPDIR/prompt.txt"',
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
		// omp's own 255 is the same byte as ssh's failure code on the wire: remap it so the caller only falls back
		// to a local run on a genuine ssh 255. The original code rides on stderr's last line (see runRemoteOmpPrint).
		'if [ "$rc" = 255 ]; then echo "omp exited 255 (remapped to 254: ssh failure is 255)" >&2; rc=254; fi',
		'exit "$rc"',
	].join("\n");
}

/** The remote print script's stdin: the appendix as it must sit in a file (`asFilePrompt`), as one base64 line (no newline inside), then the task verbatim. */
const remotePrintStdin = (appendix: string, task: string): string =>
	`${Buffer.from(asFilePrompt(appendix), "utf8").toString("base64")}\n${task}`;

async function runRemoteOmpPrint(entry: DispatchHostConfig, options: OmpPrintOptions): Promise<OmpPrintResult> {
	let overlayText: string | undefined;
	try {
		overlayText = options.overlayConfig === undefined ? undefined : readFileSync(options.overlayConfig, "utf8");
	} catch (error) {
		return {
			ok: false,
			output: "(빈 출력)",
			code: null,
			timedOut: false,
			failure: redactThenClip(`오버레이 읽기 실패: ${String(error)}`, 120),
		};
	}
	const script = buildRemotePrintScript(entry, options, overlayText);
	const result = await (options.run ?? realProcessRunner)(
		sshCommand(entry.ssh, ["bash", "-lc", remoteShellQuote(script)]),
		{
			timeoutMs: options.timeoutMs ?? 600_000,
			env: dispatchEnv(options.inheritedEnv ?? process.env),
			stdin: remotePrintStdin(options.systemPromptAppendix, options.task),
			...(options.signal === undefined ? {} : { signal: options.signal }),
		},
	);
	return printResult(result, options.maxChars ?? 8_000);
}

/**
 * Executes `mode: "simple"` (`omp -p --no-session`) on the best `ssh-omp` remote pool host when
 * `dispatchPool.simpleOffload` is enabled, falling back to local execution on SSH failures or local path references.
 * A picked host first passes the shared remote-start preflight (`checkRemoteStart`): a missing workdir (or a
 * missing omp/profile, or an unreachable host) refuses the offload and the run goes local instead of running in
 * the host's `$HOME` or failing on the host.
 */
export async function runSimpleWithOffload(
	options: OmpPrintOptions,
	ctx: SimpleOffloadContext,
): Promise<OmpPrintResult> {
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
			let remote: OmpPrintResult;
			try {
				remote = await runRemoteOmpPrint(picked.entry, options);
			} finally {
				cache.noteInflightEnded(picked.host);
			}
			// A 255 here is ssh's own failure: the wrapper remaps omp's own 255 to 254 (`buildRemotePrintScript`), so a
			// remote omp failure never falls back to a second, local run of the same task.
			if (!remote.timedOut && !options.signal?.aborted && (remote.code === SSH_FAILURE || remote.code === null)) {
				ctx.log.warn("dispatch_simple_remote_fallback", {
					origin: ctx.originKey,
					host: picked.host,
					error: remote.failure ?? "ssh_failed",
				});
			} else {
				ctx.log.info("dispatch_simple_done", { ok: remote.ok, code: remote.code, host: picked.host });
				return remote;
			}
		}
	} else {
		ctx.log.info("dispatch_simple", { origin: ctx.originKey });
	}
	const local = await runOmpPrint(options);
	ctx.log.info("dispatch_simple_done", { ok: local.ok, code: local.code });
	return local;
}
