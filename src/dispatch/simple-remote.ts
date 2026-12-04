import { readFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import type { DispatchHostConfig, DispatchPoolConfig } from "../config-dispatch-hosts";
import {
	DISK_MIN_FREE_RATIO,
	type DiskView,
	diskHeadroom,
	type HostLoadReader,
	START_MEM_AVAILABLE_MIN_RATIO,
} from "../ops/host-resources";
import type { SessionCeilingGate } from "../ops/host-sessions";
import {
	DEFAULT_MAX_WORKERS,
	DEFAULT_MIN_FREE_DISK_GIB,
	DEFAULT_MIN_FREE_MEM_GIB,
	DEFAULT_PROBE_TIMEOUT_MS,
	DEFAULT_PROBE_TTL_MS,
	defaultRemoteProbeCache,
	GIB,
	type RemoteHostProbe,
	type RemoteProbeCache,
} from "../ops/remote-capacity";
import { startCapacity } from "../ops/start-capacity";
import { redactThenClip } from "../redact";
import { sshCommand } from "../tasks/host";
import { DEFAULT_LOCAL_PENALTY, localFreeMemGiB, scoreHost } from "../tasks/host-picker";
import { isSshOmpHost } from "../tasks/ssh-omp-runtime";
import {
	dispatchEnv,
	type OmpPrintOptions,
	type OmpPrintResult,
	ompPrintArgs,
	realProcessRunner,
	remoteShellQuote,
	runOmpPrint,
} from "./omp";

const SSH_FAILURE = 255;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const trimTrailing = (path: string): string => path.replace(/(?<=.)\/+$/, "");

export interface SimpleOffloadContext {
	originKey: string;
	homeDir: string;
	workspaceDir: string;
	pinnedLocal: boolean;
	dispatchPool?: DispatchPoolConfig | undefined;
	dispatchHosts?: Record<string, DispatchHostConfig> | undefined;
	localActiveWorkers?: number;
	hostLoad?: Partial<HostLoadReader> | undefined;
	diskHeadroom?: ((path: string) => DiskView) | undefined;
	hostSessions?: SessionCeilingGate | undefined;
	probeCache?: RemoteProbeCache | undefined;
	now?: (() => number) | undefined;
	log: {
		info(event: string, fields?: Record<string, unknown>): void;
		warn(event: string, fields?: Record<string, unknown>): void;
	};
}

interface SimpleCandidate {
	host: string;
	isLocal: boolean;
	entry?: DispatchHostConfig;
	score: number;
	weight: number;
	activeWorkers: number;
	freeMemGiB: number | null;
}

/** Returns true when `task` explicitly mentions the local `workspaceDir` or `homeDir` path. */
export function referencesLocalWorkspace(task: string, workspaceDir: string, homeDir: string): boolean {
	for (const raw of [workspaceDir, homeDir]) {
		const dir = trimTrailing(raw);
		if (dir !== "" && task.includes(dir)) return true;
	}
	return false;
}

function remotePasses(entry: DispatchHostConfig, probe: RemoteHostProbe | undefined): boolean {
	if (probe === undefined || !probe.reachable || probe.freeMemBytes === null || probe.freeMemRatio === null) {
		return false;
	}
	const freeMemGiB = probe.freeMemBytes / GIB;
	const freeDiskGiB = probe.freeDiskBytes === null ? null : probe.freeDiskBytes / GIB;
	const maxWorkers = entry.pool?.maxWorkers ?? DEFAULT_MAX_WORKERS;
	const minFreeMemGiB = entry.pool?.minFreeMemGiB ?? DEFAULT_MIN_FREE_MEM_GIB;
	const minFreeDiskGiB = entry.pool?.minFreeDiskGiB ?? DEFAULT_MIN_FREE_DISK_GIB;
	if (freeMemGiB < minFreeMemGiB || probe.freeMemRatio < START_MEM_AVAILABLE_MIN_RATIO) return false;
	if (freeDiskGiB !== null && freeDiskGiB < minFreeDiskGiB) return false;
	if (probe.freeDiskRatio !== null && probe.freeDiskRatio < DISK_MIN_FREE_RATIO) return false;
	return probe.activeWorkers < maxWorkers;
}

function compareCandidates(a: SimpleCandidate, b: SimpleCandidate): number {
	return (
		b.score - a.score ||
		b.weight - a.weight ||
		a.activeWorkers - b.activeWorkers ||
		(b.freeMemGiB ?? Number.NEGATIVE_INFINITY) - (a.freeMemGiB ?? Number.NEGATIVE_INFINITY) ||
		a.host.localeCompare(b.host)
	);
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
		([, entry]) => entry.pool?.enabled === true && isSshOmpHost(entry) && !entry.ssh.startsWith("-"),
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
	const candidates: SimpleCandidate[] = [];
	for (const [host, entry] of remoteEntries) {
		const probe = probes.get(host);
		if (!remotePasses(entry, probe) || probe === undefined || probe.freeMemBytes === null) continue;
		const freeMemGiB = probe.freeMemBytes / GIB;
		const weight = entry.pool?.weight ?? 0;
		candidates.push({
			host,
			isLocal: false,
			entry,
			weight,
			activeWorkers: probe.activeWorkers,
			freeMemGiB,
			score: scoreHost({
				freeMemGiB,
				activeWorkers: probe.activeWorkers,
				load15: probe.load15 ?? 0,
				cpus: probe.cpus ?? 1,
				weight,
				isLocal: false,
				localPenalty,
			}),
		});
	}
	if (candidates.length === 0) return null;

	const disk = (ctx.diskHeadroom ?? diskHeadroom)(ctx.workspaceDir);
	const cap = startCapacity(ctx.hostLoad, [disk], ctx.hostSessions);
	if (cap.refusals.length === 0) {
		const freeMemGiB = localFreeMemGiB(ctx.hostLoad);
		const localActive = ctx.localActiveWorkers ?? 0;
		const l15 = (ctx.hostLoad?.loadavg ?? loadavg)()[2] ?? 0;
		const cpuCount = Math.max(1, (ctx.hostLoad?.cpuCount ?? (() => cpus().length))());
		candidates.push({
			host: "local",
			isLocal: true,
			weight: 0,
			activeWorkers: localActive,
			freeMemGiB,
			score: scoreHost({
				freeMemGiB: freeMemGiB ?? 0,
				activeWorkers: localActive,
				load15: l15,
				cpus: cpuCount,
				weight: 0,
				isLocal: true,
				localPenalty,
			}),
		});
	}

	const winner = candidates.sort(compareCandidates)[0];
	if (winner === undefined || winner.isLocal || winner.entry === undefined) return null;
	return { host: winner.host, entry: winner.entry, score: winner.score };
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
		...(options.ompProfile === undefined
			? []
			: ["unset PI_CODING_AGENT_DIR", `export OMP_PROFILE=${remoteShellQuote(options.ompProfile)}`]),
		...envLines,
		`TMPDIR=$(mktemp -d "\${TMPDIR:-/tmp}/jabbu-simple-XXXXXX")`,
		'chmod 700 "$TMPDIR"',
		"trap 'rm -rf \"$TMPDIR\"' EXIT HUP INT TERM",
		`RAW=${remoteShellQuote(entry.workDir ?? "~")}`,
		`case "$RAW" in ""|"~") WD="$HOME" ;; "~/"*) WD="$HOME/\${RAW#~/}" ;; *) WD="$RAW" ;; esac`,
		'[ -d "$WD" ] || WD="$HOME"',
		'cat > "$TMPDIR/prompt.txt"',
		'chmod 600 "$TMPDIR/prompt.txt"',
		`printf '%s' ${remoteShellQuote(b64(options.systemPromptAppendix))} | base64 -d > "$TMPDIR/appendix.txt" && chmod 600 "$TMPDIR/appendix.txt"`,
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
			"--append-system-prompt",
			'"$(cat "$TMPDIR/appendix.txt")"',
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

async function runRemoteOmpPrint(entry: DispatchHostConfig, options: OmpPrintOptions): Promise<OmpPrintResult> {
	let overlayText: string | undefined;
	if (options.overlayConfig !== undefined) {
		try {
			overlayText = readFileSync(options.overlayConfig, "utf8");
		} catch (error) {
			return {
				ok: false,
				output: "(빈 출력)",
				code: null,
				timedOut: false,
				failure: `오버레이 읽기 실패: ${String(error).slice(0, 120)}`,
			};
		}
	}
	const script = buildRemotePrintScript(entry, options, overlayText);
	const result = await (options.run ?? realProcessRunner)(
		sshCommand(entry.ssh, ["bash", "-lc", remoteShellQuote(script)]),
		{
			timeoutMs: options.timeoutMs ?? 600_000,
			env: dispatchEnv(options.inheritedEnv ?? process.env),
			stdin: options.task,
			...(options.signal === undefined ? {} : { signal: options.signal }),
		},
	);
	const maxChars = options.maxChars ?? 8_000;
	const suffix = result.timedOut ? "\n\n[시간 초과로 중단됨 — 출력 일부만 수집]" : "";
	const output = `${redactThenClip(result.stdout.trim(), maxChars)}${suffix}`.trim();
	const said = redactThenClip(result.stderr?.trim().split("\n").at(-1) ?? "", 160);
	const failure = `종료 코드 ${result.code ?? "없음"}${said === "" ? "" : `: ${said}`}`;
	return {
		ok: !result.timedOut && result.code === 0,
		output: output === "" ? "(빈 출력)" : output,
		code: result.code,
		timedOut: result.timedOut,
		...(result.code === 0 ? {} : { failure }),
	};
}

/**
 * Executes `mode: "simple"` (`omp -p --no-session`) on the best `ssh-omp` remote pool host when
 * `dispatchPool.simpleOffload` is enabled, falling back to local execution on SSH failures or local path references.
 */
export async function runSimpleWithOffload(
	options: OmpPrintOptions,
	ctx: SimpleOffloadContext,
): Promise<OmpPrintResult> {
	const picked = await pickSimpleHost(options, ctx);
	if (picked !== null) {
		ctx.log.info("dispatch_simple", { origin: ctx.originKey, host: picked.host, score: picked.score });
		// A simple run is a real worker on the host: reserve capacity until it ends, so the next pick sees it
		// (the probe only counts `jabbu-w-*` task units). Released before any local fallback runs.
		const cache = ctx.probeCache ?? defaultRemoteProbeCache;
		cache.noteSimpleStarted(picked.host);
		let remote: OmpPrintResult;
		try {
			remote = await runRemoteOmpPrint(picked.entry, options);
		} finally {
			cache.noteSimpleEnded(picked.host);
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
	} else {
		ctx.log.info("dispatch_simple", { origin: ctx.originKey });
	}
	const local = await runOmpPrint(options);
	ctx.log.info("dispatch_simple_done", { ok: local.ok, code: local.code });
	return local;
}
