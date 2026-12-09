import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { type DispatchHostConfig, type DispatchPoolConfig, MEMORY_LIMIT } from "../config-dispatch-hosts";
import type { LaneLandRepoConfig } from "../config-validate";
import { dispatchEnv, ompPrintArgs, realProcessRunner, remoteShellQuote } from "../dispatch/omp";
import { profileExportLines } from "../ops/host-health";
import { defaultRemoteProbeCache, type RemoteProbeCache } from "../ops/remote-capacity";
import { redactThenClip } from "../redact";
import { FULL_HASH, SSH_FAILURE, sshCommand } from "../tasks/host";
import { pickTaskHost } from "../tasks/host-picker";
import { isSshOmpHost } from "../tasks/ssh-omp-runtime";
import type { GateQaInput, LaneQaDeps } from "./qa";
import { type GateSubject, REVIEW_OVERLAY_YAML } from "./review";
import { argvForReceipt, overlayHash, receiptRuntime } from "./runtime";
import type { LaneQa, ReceiptRuntime } from "./status";
import { defaultGit, type GitRunner } from "./verify";

const OUTPUT_MAX = 64_000;
const SETUP_TIMEOUT_MS = 60_000;
const CLEANUP_TIMEOUT_MS = 30_000;
/** A QA run never lives this long (its `timeoutMs` caps it): older dirs/refs cannot belong to a running QA. */
const QA_SWEEP_MAX_AGE_MIN = 24 * 60;
const QA_SWEEP_MAX_AGE_S = 24 * 60 * 60;
const SWEEP_TIMEOUT_MS = 30_000;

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
		`exec ${remoteShellQuote(ompBin)} -p --no-session --config "$QA_DIR/isolation.omp.yml" --no-extensions --no-skills --no-rules --no-context-files --config "$QA_DIR/policy.omp.yml" --append-system-prompt "$(cat "$QA_DIR/appendix.txt")" --model ${remoteShellQuote(model)} -- "$(cat "$QA_DIR/prompt.txt")"`,
	].join("\n");
}

function buildSetupScript(input: {
	runKey: string;
	remoteRepo: string;
	remoteRef: string;
	policyOverlay: string;
	appendix: string;
	runnerScript: string;
}): string {
	const qRepo = remoteShellQuote(input.remoteRepo);
	const qRef = remoteShellQuote(input.remoteRef);
	return [
		"set -e",
		'export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"',
		`QA_DIR="$HOME/.jabbu-qa/${input.runKey}"`,
		'COPY="$QA_DIR/copy"',
		`REMOTE_REPO=${qRepo}
		case "$REMOTE_REPO" in "~") REMOTE_REPO="$HOME" ;; "~/"*) REMOTE_REPO="$HOME/\${REMOTE_REPO#~/}" ;; esac`,
		'mkdir -p "$QA_DIR" && chmod 700 "$QA_DIR"',
		`git -C "$REMOTE_REPO" worktree add --quiet --detach "$COPY" ${qRef}`,
		'HEAD=$(git -C "$COPY" rev-parse HEAD)',
		'if [ -d "$REMOTE_REPO/node_modules" ] && [ ! -e "$COPY/node_modules" ]; then ln -s "$REMOTE_REPO/node_modules" "$COPY/node_modules"; fi',
		`printf '%s' ${remoteShellQuote(b64(REVIEW_OVERLAY_YAML))} | base64 -d > "$QA_DIR/isolation.omp.yml" && chmod 600 "$QA_DIR/isolation.omp.yml"`,
		`printf '%s' ${remoteShellQuote(b64(input.policyOverlay))} | base64 -d > "$QA_DIR/policy.omp.yml" && chmod 600 "$QA_DIR/policy.omp.yml"`,
		`printf '%s' ${remoteShellQuote(b64(input.appendix))} | base64 -d > "$QA_DIR/appendix.txt" && chmod 600 "$QA_DIR/appendix.txt"`,
		`printf '%s' ${remoteShellQuote(b64(input.runnerScript))} | base64 -d > "$QA_DIR/run-qa.sh" && chmod 700 "$QA_DIR/run-qa.sh"`,
		'printf \'JABBU_QA_HEAD=%s\\nJABBU_QA_COPY=%s\\n\' "$HEAD" "$COPY"',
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
		"if command -v systemd-run >/dev/null 2>&1; then",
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
		`systemctl --user stop ${remoteShellQuote(input.unitName)} 2>/dev/null || true`,
		`systemctl --user reset-failed ${remoteShellQuote(input.unitName)} 2>/dev/null || true`,
		'git -C "$REMOTE_REPO" worktree remove --force "$COPY" 2>/dev/null || true',
		'rm -rf "$QA_DIR" 2>/dev/null || true',
		'git -C "$REMOTE_REPO" worktree prune 2>/dev/null || true',
		`git -C "$REMOTE_REPO" update-ref -d ${remoteShellQuote(input.remoteRef)} 2>/dev/null || true`,
	].join("\n");
	try {
		const run = input.deps.run ?? realProcessRunner;
		await run(sshCommand(input.sshTarget, ["bash", "-lc", remoteShellQuote(cleanScript)]), {
			timeoutMs: CLEANUP_TIMEOUT_MS,
			env: dispatchEnv(input.deps.inheritedEnv ?? process.env),
		});
	} catch (error) {
		input.deps.log?.warn("lane_qa_remote_cleanup_failed", {
			id: input.subjectId,
			host: input.hostName,
			qaDir: `~/.jabbu-qa/${input.runKey}`,
			remoteRef: input.remoteRef,
			error: String(error).slice(0, 200),
		});
	}
}

/** Best-effort sweep of stale (>1d) remote-QA dirs and refs on a host before the next QA run. */
export async function sweepStaleRemoteQa(input: {
	sshTarget: string;
	remoteRepo: string;
	hostName: string;
	deps: Pick<LaneQaDeps, "run" | "inheritedEnv" | "log">;
}): Promise<void> {
	const script = [
		'QA_ROOT="$HOME/.jabbu-qa"',
		`REMOTE_REPO=${remoteShellQuote(input.remoteRepo)}; case "$REMOTE_REPO" in "~") REMOTE_REPO="$HOME" ;; "~/"*) REMOTE_REPO="$HOME/\${REMOTE_REPO#~/}" ;; esac`,
		'[ -d "$QA_ROOT" ] || exit 0',
		`find "$QA_ROOT" -mindepth 1 -maxdepth 1 -type d -mmin +${QA_SWEEP_MAX_AGE_MIN} -print0 | while IFS= read -r -d '' dir; do key=$(basename "$dir"); rm -rf "$dir"; git -C "$REMOTE_REPO" update-ref -d "refs/jabbu/qa/$key" 2>/dev/null || true; printf 'SWEPT %s\\n' "$key"; done`,
		"NOW=$(date +%s)",
		`git -C "$REMOTE_REPO" for-each-ref --format='%(refname) %(creatordate:unix)' refs/jabbu/qa/ 2>/dev/null | while read -r ref created; do key=\${ref#refs/jabbu/qa/}; [ -d "$QA_ROOT/$key" ] && continue; [ $((NOW - created)) -gt ${QA_SWEEP_MAX_AGE_S} ] || continue; git -C "$REMOTE_REPO" update-ref -d "$ref" 2>/dev/null || true; printf 'SWEPT-REF %s\\n' "$key"; done`,
		// Stale temp base refs (`refs/jabbu/base/*`, #1655): the QA sweep is their only backstop on QA hosts,
		// and the dispatch-start sweep below is their backstop on task-only hosts (r73 F3).
		`git -C "$REMOTE_REPO" for-each-ref --format='%(refname) %(creatordate:unix)' refs/jabbu/base/ 2>/dev/null | while read -r ref created; do key=\${ref#refs/jabbu/base/}; [ $((NOW - created)) -gt ${QA_SWEEP_MAX_AGE_S} ] || continue; git -C "$REMOTE_REPO" update-ref -d "$ref" 2>/dev/null || true; printf 'SWEPT-REF %s\\n' "$key"; done`,
		// A removed worktree's HEAD keeps its commits pinned until prune runs (r73 F2).
		`git -C "$REMOTE_REPO" worktree prune 2>/dev/null || true`,
	].join("\n");
	try {
		const run = input.deps.run ?? realProcessRunner;
		const res = await run(sshCommand(input.sshTarget, ["bash", "-lc", remoteShellQuote(script)]), {
			timeoutMs: SWEEP_TIMEOUT_MS,
			env: dispatchEnv(input.deps.inheritedEnv ?? process.env),
		});
		if (res.code !== 0 || res.timedOut) throw new Error(`sweep ssh failed: ${shortErr(res)}`);
		const lines = res.stdout.split("\n").map((line) => line.trim());
		const dirs = lines.filter((line) => line.startsWith("SWEPT ")).map((line) => line.slice("SWEPT ".length));
		const refs = lines.filter((line) => line.startsWith("SWEPT-REF ")).map((line) => line.slice("SWEPT-REF ".length));
		if (dirs.length > 0 || refs.length > 0)
			input.deps.log?.info("lane_qa_remote_swept", { host: input.hostName, dirs, refs });
	} catch (error) {
		input.deps.log?.warn("lane_qa_remote_sweep_failed", {
			host: input.hostName,
			error: String(error).slice(0, 200),
		});
	}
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
			if (pool.qaFallbackLocal === true) {
				deps.log?.warn("lane_qa_remote_fallback", { id: subject.id, reasons });
				return undefined;
			}
			return inconclusive(`원격 QA 가용 호스트 없음: ${reasons.join(", ") || "사용 가능한 호스트 없음"}`);
		}

		const hostName = picked.host;
		const entry = hosts !== undefined && Object.hasOwn(hosts, hostName) ? hosts[hostName] : undefined;
		const remoteRepo = picked.repo;
		if (entry === undefined || !isSshOmpHost(entry) || entry.ssh.startsWith("-")) {
			return inconclusive(`안전하지 않은 원격 QA 호스트: ${hostName}`);
		}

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
			if (pool.qaFallbackLocal === true) {
				deps.log?.warn("lane_qa_remote_fallback", { id: subject.id, host: hostName, stage: "push" });
				return undefined;
			}
			return inconclusive(
				`원격 QA 커밋 푸시 실패(${hostName}): ${redactThenClip(pushed.stderr.trim() || pushed.stdout.trim(), 160)}`,
			);
		}

		try {
			const ompBin = entry.ompBin ?? "omp";
			const runnerScript = buildRunnerScript(runKey, ompBin, policy.model, entry.ompProfile ?? deps.ompProfile);
			const setupScript = buildSetupScript({
				runKey,
				remoteRepo,
				remoteRef,
				policyOverlay,
				appendix: deps.systemPromptAppendix,
				runnerScript,
			});
			const childEnv = dispatchEnv(deps.inheritedEnv ?? process.env);
			const setupRes = await run(sshCommand(entry.ssh, ["bash", "-lc", remoteShellQuote(setupScript)]), {
				timeoutMs: SETUP_TIMEOUT_MS,
				env: childEnv,
				...(input.signal === undefined ? {} : { signal: input.signal }),
			});
			if (aborted()) return inconclusive("중단됨");
			if ((setupRes.code === SSH_FAILURE || setupRes.code === null) && pool.qaFallbackLocal === true) {
				deps.log?.warn("lane_qa_remote_fallback", { id: subject.id, host: hostName, stage: "setup" });
				return undefined;
			}
			if (setupRes.code !== 0 || setupRes.timedOut) {
				return inconclusive(
					`원격 QA 사본 생성 실패(${hostName}): ${setupRes.timedOut ? "timed out" : shortErr(setupRes)}`,
				);
			}

			const head = /^JABBU_QA_HEAD=([0-9a-f]{40,64})/im.exec(setupRes.stdout)?.[1]?.trim() ?? "";
			const remoteCopy = /^JABBU_QA_COPY=(.+)$/m.exec(setupRes.stdout)?.[1]?.trim() ?? `~/.jabbu-qa/${runKey}/copy`;
			if (head !== sha) return inconclusive(`QA 사본 HEAD ${head.slice(0, 12)}가 클레임 커밋이 아님`);

			const baseTip =
				subject.baseBranch === undefined
					? undefined
					: await git(["-C", repo, "rev-parse", "--verify", "-q", `refs/heads/${subject.baseBranch}^{commit}`]);
			const remoteArgv = ompPrintArgs({
				ompBin,
				isolation: { configPath: "$QA_DIR/isolation.omp.yml" },
				overlayConfig: "$QA_DIR/policy.omp.yml",
				systemPromptAppendix: deps.systemPromptAppendix,
				model: policy.model,
			});
			held.runtime = receiptRuntime({
				head,
				...(baseTip?.code === 0 && baseTip.stdout.trim() !== "" ? { base: baseTip.stdout.trim() } : {}),
				overlay: overlayHash(REVIEW_OVERLAY_YAML, policyOverlay),
				argv: argvForReceipt(["ssh", entry.ssh, ...remoteArgv]),
			});

			(remoteQa.probeCache ?? defaultRemoteProbeCache).noteWorkerStarted(hostName);
			const execScript = buildExecScript(runKey, unitName, entry);
			const execRes = await run(sshCommand(entry.ssh, ["bash", "-lc", remoteShellQuote(execScript)]), {
				timeoutMs: policy.timeoutMs,
				stdoutCap: OUTPUT_MAX,
				env: childEnv,
				stdin: buildPrompt(subject, remoteCopy),
				...(input.signal === undefined ? {} : { signal: input.signal }),
			});
			if (aborted()) return inconclusive("중단됨");
			if (execRes.timedOut) return inconclusive("시간 초과");
			if ((execRes.code === SSH_FAILURE || execRes.code === null) && pool.qaFallbackLocal === true) {
				deps.log?.warn("lane_qa_remote_fallback", { id: subject.id, host: hostName, stage: "exec" });
				return undefined;
			}
			if (execRes.code === SSH_FAILURE || execRes.code === null) {
				return inconclusive(`원격 QA SSH 실패(${hostName}): ${shortErr(execRes)}`);
			}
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
	}
}
