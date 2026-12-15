import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { type DispatchHostConfig, type DispatchPoolConfig, MEMORY_LIMIT } from "../config-dispatch-hosts";
import type { LaneLandRepoConfig } from "../config-validate";
import { dispatchEnv, ompPrintArgs, realProcessRunner, remoteShellQuote } from "../dispatch/omp";
import { asFilePrompt } from "../omp/system-prompt-file";
import { profileExportLines } from "../ops/host-health";
import { defaultRemoteProbeCache, type RemoteProbeCache } from "../ops/remote-capacity";
import { redactThenClip } from "../redact";
import type { LaneQa, ReceiptRuntime, RuntimeIdentity } from "../store/lane-meta";
import { FULL_HASH, SSH_FAILURE, sshCommand } from "../tasks/host";
import { pickTaskHost } from "../tasks/host-picker";
import { isSshOmpHost } from "../tasks/ssh-omp-runtime";
import type { GateQaInput, LaneQaDeps } from "./qa";
import { sweepStaleRemoteQa } from "./qa-remote-sweep";
import { type GateSubject, REVIEW_OVERLAY_YAML } from "./review";
import { argvForReceipt, currentRuntime, overlayHash, receiptRuntime } from "./runtime";
import { defaultGit, type GitRunner } from "./verify";

const OUTPUT_MAX = 64_000;
const SETUP_TIMEOUT_MS = 60_000;
const CLEANUP_TIMEOUT_MS = 30_000;
/** Delay before the cleanup's one retry: a flaky host at cleanup time must not leak a whole QA checkout. */
const CLEANUP_RETRY_DELAY_MS = 1_000;
/** `uname -m` of the usual Linux/macOS machines as `process.arch` writes it. */
const ARCH_ALIASES: Record<string, string> = { x86_64: "x64", amd64: "x64", aarch64: "arm64" };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface RemoteQaDeps {
	dispatchPool: () => DispatchPoolConfig | undefined;
	dispatchHosts: () => Record<string, DispatchHostConfig> | undefined;
	laneLand?: () => Record<string, LaneLandRepoConfig> | undefined;
	probeCache?: RemoteProbeCache;
	address?: (ssh: string, remoteRepo: string) => string;
}

const remoteQaRegistry = new WeakMap<object, RemoteQaDeps>();

/** Attaches live-reloadable remote QA offload dependencies without expanding `LaneReviewDeps` fields. */
export function attachRemoteQa<T extends object>(target: T, remoteQa: RemoteQaDeps): T {
	remoteQaRegistry.set(target, remoteQa);
	return target;
}

/** Returns `{ remoteQa }` when `target` was annotated by {@link attachRemoteQa}, else `{}`. */
export function remoteQaField(target: object): { remoteQa?: RemoteQaDeps } {
	const remoteQa = remoteQaRegistry.get(target);
	return remoteQa === undefined ? {} : { remoteQa };
}

type VerdictParser = (output: string) => { verdict: "PASS" | "FAIL"; findings: string[] } | { reason: string };

const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");
const shortErr = (res: { stdout: string; stderr?: string; code: number | null }): string =>
	redactThenClip(res.stderr?.trim() || res.stdout.trim() || `exit ${res.code ?? "null"}`, 160);

function buildRunnerScript(runKey: string, ompBin: string, model: string, ompProfile: string | undefined): string {
	return [
		"#!/usr/bin/env bash",
		"set -u",
		'export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"',
		`export LC_ALL="\${LC_ALL:-C.UTF-8}"`,
		"export OMP_NONINTERACTIVE=1",
		...profileExportLines(ompProfile),
		`QA_DIR="$HOME/.jabbu-qa/${runKey}"`,
		'cd "$QA_DIR/copy" || exit 1',
		// omp's own 255 is the same byte as ssh's failure code on the wire: remap it so the caller only falls back to a local run on a genuine ssh 255 (simple-remote r51 F3 does the same in its wrapper).
		`${remoteShellQuote(ompBin)} -p --no-session --config "$QA_DIR/isolation.omp.yml" --no-extensions --no-skills --no-rules --no-context-files --config "$QA_DIR/policy.omp.yml" --append-system-prompt "$QA_DIR/appendix.txt" --model ${remoteShellQuote(model)} -- "$(cat "$QA_DIR/prompt.txt")"; rc=$?; if [ "$rc" = 255 ]; then echo "omp exited 255 (remapped to 254: ssh failure is 255)" >&2; rc=254; fi; exit "$rc"`,
	].join("\n");
}

function buildSetupScript(input: {
	runKey: string;
	remoteRepo: string;
	/** The claim commit: the worktree is built from the sha, never the ref name — a sweep deleting the ref between push and setup cannot break it (exit 128). */
	sha: string;
	policyOverlay: string;
	runnerScript: string;
	/** The host's `omp` binary: the receipt records the version it printed. */
	ompBin: string;
}): string {
	const qRepo = remoteShellQuote(input.remoteRepo);
	const qSha = remoteShellQuote(input.sha);
	return [
		"set -e",
		'export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"',
		`QA_DIR="$HOME/.jabbu-qa/${input.runKey}"`,
		'COPY="$QA_DIR/copy"',
		`REMOTE_REPO=${qRepo}
		case "$REMOTE_REPO" in "~") REMOTE_REPO="$HOME" ;; "~/"*) REMOTE_REPO="$HOME/\${REMOTE_REPO#~/}" ;; esac`,
		'mkdir -p "$QA_DIR" && chmod 700 "$QA_DIR"',
		`git -C "$REMOTE_REPO" worktree add --quiet --detach "$COPY" ${qSha}`,
		'HEAD=$(git -C "$COPY" rev-parse HEAD)',
		'if [ -d "$REMOTE_REPO/node_modules" ] && [ ! -e "$COPY/node_modules" ]; then ln -s "$REMOTE_REPO/node_modules" "$COPY/node_modules"; fi',
		`printf '%s' ${remoteShellQuote(b64(REVIEW_OVERLAY_YAML))} | base64 -d > "$QA_DIR/isolation.omp.yml" && chmod 600 "$QA_DIR/isolation.omp.yml"`,
		`printf '%s' ${remoteShellQuote(b64(input.policyOverlay))} | base64 -d > "$QA_DIR/policy.omp.yml" && chmod 600 "$QA_DIR/policy.omp.yml"`,
		// The appendix comes on stdin, not in this script (one argv element, 128 KiB on Linux); omp reads the file by path.
		'cat > "$QA_DIR/appendix.txt" && chmod 600 "$QA_DIR/appendix.txt"',
		`printf '%s' ${remoteShellQuote(b64(input.runnerScript))} | base64 -d > "$QA_DIR/run-qa.sh" && chmod 700 "$QA_DIR/run-qa.sh"`,
		'printf \'JABBU_QA_HEAD=%s\\nJABBU_QA_COPY=%s\\n\' "$HEAD" "$COPY"',
		// The receipt records the host it ran on: its own OS, machine type and omp, not this daemon's (`receiptStale`).
		"printf 'JABBU_QA_OS=%s\\n' \"$(uname -s)\"",
		"printf 'JABBU_QA_ARCH=%s\\n' \"$(uname -m)\"",
		`printf 'JABBU_QA_OMP=%s\\n' "$(${remoteShellQuote(input.ompBin)} --version 2>/dev/null | head -1)"`,
	].join("\n");
}

function buildExecScript(runKey: string, unitName: string, entry: DispatchHostConfig): string {
	const memoryHigh = entry.memoryHigh ?? entry.pool?.memoryHigh;
	const memoryMax = entry.memoryMax ?? entry.pool?.memoryMax;
	const props: string[] = [];
	if (memoryHigh !== undefined && MEMORY_LIMIT.test(memoryHigh)) props.push("-p", `MemoryHigh=${memoryHigh}`);
	if (memoryMax !== undefined && MEMORY_LIMIT.test(memoryMax)) props.push("-p", `MemoryMax=${memoryMax}`);
	const propFlags = props.map(remoteShellQuote).join(" ");
	return [
		"set -e",
		`QA_DIR="$HOME/.jabbu-qa/${runKey}"`,
		'cat > "$QA_DIR/prompt.txt"',
		'chmod 600 "$QA_DIR/prompt.txt"',
		// Probe systemd-run with a trivial run first: a present-but-broken one (no user bus) must fall through to the direct run below, and a bare `systemd-run … || exec …` would re-run the QA whenever omp itself failed (`--wait` returns the payload's code).
		`if command -v systemd-run >/dev/null 2>&1 && systemd-run --user --quiet --wait --pipe --collect --unit=${remoteShellQuote(unitName.replace(/\.service$/, "-probe.service"))} -- /bin/true; then`,
		`  exec systemd-run --user --quiet --wait --pipe --collect --unit=${remoteShellQuote(unitName)}${propFlags === "" ? "" : ` ${propFlags}`} -- "$QA_DIR/run-qa.sh"`,
		"fi",
		'exec "$QA_DIR/run-qa.sh"',
	].join("\n");
}

async function cleanupRemoteQa(input: {
	sshTarget: string;
	remoteRepo: string;
	remoteRef: string;
	runKey: string;
	unitName: string;
	subjectId: string;
	hostName: string;
	deps: LaneQaDeps;
}): Promise<void> {
	const cleanScript = [
		`QA_DIR="$HOME/.jabbu-qa/${input.runKey}"`,
		'COPY="$QA_DIR/copy"',
		`REMOTE_REPO=${remoteShellQuote(input.remoteRepo)}; case "$REMOTE_REPO" in "~") REMOTE_REPO="$HOME" ;; "~/"*) REMOTE_REPO="$HOME/\${REMOTE_REPO#~/}" ;; esac`,
		`systemctl --user stop ${remoteShellQuote(input.unitName)} 2>/dev/null || true; systemctl --user reset-failed ${remoteShellQuote(input.unitName)} 2>/dev/null || true`,
		`git -C "$REMOTE_REPO" worktree remove --force "$COPY" 2>/dev/null || true; git -C "$REMOTE_REPO" worktree prune 2>/dev/null || true`,
		'rm -rf "$QA_DIR" 2>/dev/null || true',
		`git -C "$REMOTE_REPO" update-ref -d ${remoteShellQuote(input.remoteRef)} 2>/dev/null || true`,
	].join("\n");
	// The cleanup script exits 0 whenever ssh reaches the host (every step is `|| true`), so any other outcome
	// means the cleanup never ran: retry once after a short delay, then log. Whatever still survives is
	// collected by the next QA run's stale-artifact sweep (`sweepStaleRemoteQa`).
	const run = input.deps.run ?? realProcessRunner;
	let lastError = "";
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const res = await run(sshCommand(input.sshTarget, ["bash", "-lc", remoteShellQuote(cleanScript)]), {
				timeoutMs: CLEANUP_TIMEOUT_MS,
				env: dispatchEnv(input.deps.inheritedEnv ?? process.env),
			});
			if (!res.timedOut && res.code === 0) return;
			lastError = res.timedOut ? "timed out" : `exit ${res.code ?? "null"}`;
		} catch (error) {
			lastError = String(error).slice(0, 200);
		}
		if (attempt === 0) await sleep(CLEANUP_RETRY_DELAY_MS);
	}
	input.deps.log?.warn("lane_qa_remote_cleanup_failed", {
		id: input.subjectId,
		host: input.hostName,
		qaDir: `~/.jabbu-qa/${input.runKey}`,
		remoteRef: input.remoteRef,
		error: lastError,
	});
}

/**
 * The remote host's own runtime, out of the `JABBU_QA_OS`·`JABBU_QA_ARCH`·`JABBU_QA_OMP` lines its setup script prints:
 * its OS as `process.platform` writes it, its machine type as `process.arch` does (`x86_64`→`x64`), its `omp --version`
 * first line; `unknown` where the host said nothing. The source commit stays this checkout's: the gate code is ours.
 */
export function remoteIdentityOf(stdout: string): RuntimeIdentity {
	const field = (name: string): string | undefined => new RegExp(`^${name}=(.+)$`, "m").exec(stdout)?.[1]?.trim();
	const machine = field("JABBU_QA_ARCH") ?? "";
	return {
		omp: field("JABBU_QA_OMP") || "unknown",
		source: currentRuntime().source,
		os: (field("JABBU_QA_OS") ?? "").toLowerCase() || "unknown",
		arch: ARCH_ALIASES[machine] || machine || "unknown",
	};
}

/** Builds the receipt constructors of one QA run; assign `held.runtime` once the worker runtime is known. */
export function receiptBuilders(sha: string, model: string, now: () => number) {
	const held: { runtime?: ReceiptRuntime } = {};
	const receipt = (verdict: LaneQa["verdict"], findings: string[], reason?: string): LaneQa => ({
		sha,
		verdict,
		findings,
		model,
		at: now(),
		...(reason === undefined ? {} : { reason }),
		...(held.runtime === undefined ? {} : { runtime: held.runtime }),
	});
	return { receipt, inconclusive: (reason: string): LaneQa => receipt("inconclusive", [], reason), held };
}

/** Runs `taskAutoLand.qa` on a remote `ssh-omp` node when `qaOffload` is enabled; `undefined` falls back locally. */
export async function runRemoteQa(
	input: GateQaInput,
	deps: LaneQaDeps,
	buildPrompt: (subject: GateSubject, copy: string) => string,
	parseVerdict: VerdictParser,
): Promise<LaneQa | undefined> {
	const remoteQa = deps.remoteQa ?? remoteQaField(deps).remoteQa;
	const pool = remoteQa?.dispatchPool();
	if (remoteQa === undefined || pool?.qaOffload !== true) return undefined;

	const { subject, policy } = input;
	const { sha, repo } = subject;
	const { receipt, inconclusive, held } = receiptBuilders(sha, policy.model, deps.now);
	const aborted = (): boolean => input.signal?.aborted === true;

	if (sha === "" || repo === undefined) return inconclusive("레인에 저장소나 클레임 커밋이 없음");
	if (!FULL_HASH.test(sha)) return inconclusive("안전하지 않은 커밋 SHA");

	let policyOverlay: string;
	try {
		policyOverlay = readFileSync(policy.overlay, "utf8");
	} catch {
		return inconclusive("QA 오버레이 읽기 실패");
	}
	if (aborted()) return inconclusive("중단됨");

	// Pick-time reservation (r74 F3): a second QA (or [TASK]) pick during sweep+push+setup must see this worker.
	// Released on every non-start exit (outer finally); converted to a started-worker bump just before exec.
	const probeCache = remoteQa.probeCache ?? defaultRemoteProbeCache;
	let reservedHost: string | null = null;
	const fallbackLocal = (fields: { stage: string; host: string } | { reasons: string[] }): boolean => {
		if (pool.qaFallbackLocal !== true) return false;
		deps.log?.warn("lane_qa_remote_fallback", { id: subject.id, ...fields });
		return true;
	};
	try {
		const hosts = remoteQa.dispatchHosts();
		const picked = await pickTaskHost({
			requestedHost: "auto",
			specRepo: repo,
			herdrOn: false,
			localRunnable: false,
			dispatchPool: pool,
			dispatchHosts: hosts,
			lanesLand: remoteQa.laneLand?.(),
			probeCache: remoteQa.probeCache,
			run: deps.run,
			now: deps.now,
		});
		if (picked.kind === "refused" || picked.host === null) {
			const reasons =
				picked.kind === "refused" ? picked.reasons.filter((r) => !r.startsWith("local:")) : ["원격 호스트 선택 실패"];
			if (fallbackLocal({ reasons })) return undefined;
			return inconclusive(`원격 QA 가용 호스트 없음: ${reasons.join(", ") || "사용 가능한 호스트 없음"}`);
		}

		const hostName = picked.host;
		const entry = hosts !== undefined && Object.hasOwn(hosts, hostName) ? hosts[hostName] : undefined;
		const remoteRepo = picked.repo;
		if (entry === undefined || !isSshOmpHost(entry) || entry.ssh.startsWith("-")) {
			return inconclusive(`안전하지 않은 원격 QA 호스트: ${hostName}`);
		}
		reservedHost = hostName;
		probeCache.noteInflightStarted(hostName);

		// Best-effort sweep of stale (>1d) remote-QA leftovers on this host.
		await sweepStaleRemoteQa({ sshTarget: entry.ssh, remoteRepo, hostName, deps });

		const safeId = subject.id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40) || "qa";
		const runKey = `${safeId}-${sha.slice(0, 12)}-${randomUUID().slice(0, 8)}`;
		const remoteRef = `refs/jabbu/qa/${runKey}`;
		const unitName = `jabbu-w-qa-${runKey.toLowerCase().replace(/[^a-z0-9_-]/g, "-")}.service`;
		const address = (remoteQa.address ?? ((ssh, r) => `${ssh}:${r}`))(entry.ssh, remoteRepo);
		const git: GitRunner = deps.git ?? defaultGit;
		const run = deps.run ?? realProcessRunner;

		// Drop pushed ref and QA dir on every exit past the push (finally + abort return).
		const cleanup = (): Promise<void> =>
			cleanupRemoteQa({
				sshTarget: entry.ssh,
				remoteRepo,
				remoteRef,
				runKey,
				unitName,
				subjectId: subject.id,
				hostName,
				deps,
			});

		const pushed = await git([
			"-c",
			"core.sshCommand=ssh -o BatchMode=yes -o ConnectTimeout=8",
			"-C",
			repo,
			"push",
			"--no-verify",
			"--force",
			"--",
			address,
			`+${sha}:${remoteRef}`,
		]);
		if (aborted()) {
			await cleanup();
			return inconclusive("중단됨");
		}
		if (pushed.code !== 0) {
			if (fallbackLocal({ stage: "push", host: hostName })) return undefined;
			const pushErr = redactThenClip(pushed.stderr.trim() || pushed.stdout.trim(), 160);
			return inconclusive(`원격 QA 커밋 푸시 실패(${hostName}): ${pushErr}`);
		}

		try {
			const ompBin = entry.ompBin ?? "omp";
			const runnerScript = buildRunnerScript(runKey, ompBin, policy.model, entry.ompProfile ?? deps.ompProfile);
			const setupScript = buildSetupScript({
				runKey,
				remoteRepo,
				sha,
				policyOverlay,
				runnerScript,
				ompBin,
			});
			const childEnv = dispatchEnv(deps.inheritedEnv ?? process.env);
			const setupRes = await run(sshCommand(entry.ssh, ["bash", "-lc", remoteShellQuote(setupScript)]), {
				timeoutMs: SETUP_TIMEOUT_MS,
				env: childEnv,
				stdin: asFilePrompt(deps.systemPromptAppendix),
				...(input.signal === undefined ? {} : { signal: input.signal }),
			});
			const setupSshFailed = setupRes.code === SSH_FAILURE || setupRes.code === null;
			if (aborted()) return inconclusive("중단됨");
			if (setupSshFailed && fallbackLocal({ stage: "setup", host: hostName })) return undefined;
			if (setupRes.code !== 0 || setupRes.timedOut) {
				const setupErr = setupRes.timedOut ? "timed out" : shortErr(setupRes);
				return inconclusive(`원격 QA 사본 생성 실패(${hostName}): ${setupErr}`);
			}

			const head = /^JABBU_QA_HEAD=([0-9a-f]{40,64})/im.exec(setupRes.stdout)?.[1]?.trim() ?? "";
			const remoteCopy = /^JABBU_QA_COPY=(.+)$/m.exec(setupRes.stdout)?.[1]?.trim() ?? `~/.jabbu-qa/${runKey}/copy`;
			if (head !== sha) return inconclusive(`QA 사본 HEAD ${head.slice(0, 12)}가 클레임 커밋이 아님`);

			const baseRef = subject.baseBranch === undefined ? undefined : `refs/heads/${subject.baseBranch}^{commit}`;
			const baseTip =
				baseRef === undefined ? undefined : await git(["-C", repo, "rev-parse", "--verify", "-q", baseRef]);
			const remoteArgv = ompPrintArgs({
				ompBin,
				isolation: { configPath: "$QA_DIR/isolation.omp.yml" },
				overlayConfig: "$QA_DIR/policy.omp.yml",
				systemPromptAppendix: deps.systemPromptAppendix,
				model: policy.model,
			});
			held.runtime = receiptRuntime(
				{
					head,
					...(baseTip?.code === 0 && baseTip.stdout.trim() !== "" ? { base: baseTip.stdout.trim() } : {}),
					overlay: overlayHash(REVIEW_OVERLAY_YAML, policyOverlay),
					argv: argvForReceipt(["ssh", entry.ssh, ...remoteArgv]),
					host: hostName,
				},
				remoteIdentityOf(setupRes.stdout),
			);

			if (reservedHost !== null) probeCache.noteInflightEnded(reservedHost);
			reservedHost = null;
			probeCache.noteWorkerStarted(hostName);
			const execScript = buildExecScript(runKey, unitName, entry);
			const execRes = await run(sshCommand(entry.ssh, ["bash", "-lc", remoteShellQuote(execScript)]), {
				timeoutMs: policy.timeoutMs,
				stdoutCap: OUTPUT_MAX,
				env: childEnv,
				stdin: buildPrompt(subject, remoteCopy),
				...(input.signal === undefined ? {} : { signal: input.signal }),
			});
			const execSshFailed = execRes.code === SSH_FAILURE || execRes.code === null;
			if (aborted()) return inconclusive("중단됨");
			if (execRes.timedOut) return inconclusive("시간 초과");
			if (execSshFailed && fallbackLocal({ stage: "exec", host: hostName })) return undefined;
			if (execSshFailed) return inconclusive(`원격 QA SSH 실패(${hostName}): ${shortErr(execRes)}`);
			if (execRes.code !== 0) {
				const said = redactThenClip(execRes.stderr?.trim().split("\n").at(-1) ?? "", 160);
				return inconclusive(`종료 코드 ${execRes.code}${said === "" ? "" : `: ${said}`}`);
			}
			const parsed = parseVerdict(redactThenClip(execRes.stdout.trim(), OUTPUT_MAX));
			if ("reason" in parsed) return inconclusive(parsed.reason);
			return receipt(parsed.verdict, parsed.findings);
		} finally {
			await cleanup();
		}
	} catch (error) {
		return inconclusive(`원격 QA 실행 실패: ${String(error).slice(0, 200)}`);
	} finally {
		if (reservedHost !== null) probeCache.noteInflightEnded(reservedHost);
	}
}
