// 원격 작업 레인의 host 조각: `LaneMeta`의 선택 원격 필드, 레인 host별 host ops(`dispatchHosts`의
// sshTarget 기반 `createTaskHostOps` 또는 주입 팩토리), 원격 git runner, 시작 때의 호스트 선택(laneHostPlan),
// 레인 worktree 제거와 파일 증거 보존의 host 라우팅. manager.ts의 줄 수 래칫 안에서 이 주제를 나눠 둔다.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { JabbuConfig } from "../config";
import type { DispatchHostConfig } from "../config-dispatch-hosts";
import type { LaneLandRepoConfig } from "../config-validate";
import { dispatchEnv, isSshErrorText, type ProcessRunner, realProcessRunner, remoteShellQuote } from "../dispatch/omp";
import { type FreezeState, frozenMessage } from "../ops/freeze";
import type { HostHealthCache } from "../ops/host-health";
import type { RemoteHostProbe } from "../ops/remote-capacity";
import { redactThenClip } from "../redact";
import type { ApprovalDetail, ApprovalOrigin, ApprovalResult } from "../safety/approval";
import { worktreePathOf } from "../tasks/docs";
import { resolveTaskHost, SSH_FAILURE, sshCommand, type TaskHostOps } from "../tasks/host";
import { type PickTaskHostInput, type PickTaskHostResult, pickTaskHost } from "../tasks/host-picker";
import { resolveRemoteRepo } from "../tasks/remote-repo";
import { isSshOmpHost } from "../tasks/ssh-omp-runtime";
import {
	type LaneArtifactDeps,
	laneLeftOfRow,
	preserveLaneArtifacts,
	removeRemoteSessionDirOf,
} from "./lane-artifacts";
import type { LaneTree } from "./lane-tree";
import { LaneInputError } from "./manager-constants";
import type { LaneLandMode } from "./pr-land-steps";
import { remoteFallbackNote } from "./remote-start-checks";
import { defaultGit, GitOutputCapError, type GitRunner, VerifyUnavailableError } from "./verify";

export { type LaneArtifactDeps, preserveLaneArtifacts } from "./lane-artifacts";
export type { GitRunner } from "./verify";
export { lanePathOpsOf } from "./verify-paths";

/** Fields of a lane that runs on a `dispatchHosts` host (`jabbu_work_start` `host`): the configured entry and its
 * remote `repo`, worktree and session dir. Every field is absent on a local lane, so serialization stays as before. */
export interface LaneRemoteFields {
	host?: string;
	remoteRepo?: string;
	remoteWorktree?: string;
	remoteSessionDir?: string;
}

/** The seams behind `hostOpsFor` for a lane that runs on a remote host: the live `dispatchHosts`, the live
 * `dispatchPool`/`lanes.land` (the auto host pick reads them), the remote ops' process runner, and the ops·git·host-pick
 * overrides (test seams; the defaults are sshTarget ops, the ssh target's git and `pickTaskHost`), plus the
 * lane-start preflight's health cache and workspace dir. */
export interface LaneRemoteLaneSeams {
	dispatchHosts: () => JabbuConfig["dispatchHosts"] | undefined;
	pool?: () => Pick<JabbuConfig, "dispatchPool" | "lanes">;
	run?: ProcessRunner;
	ops?: (host: string) => TaskHostOps;
	git?: (host: string) => GitRunner;
	pick?: (input: PickTaskHostInput) => Promise<PickTaskHostResult>;
	/** Test seams for the lane-start remote checks: the health cache the preflight reads, one host-capacity probe. */
	healthCache?: HostHealthCache;
	probe?: (host: string, entry: DispatchHostConfig) => Promise<RemoteHostProbe | undefined>;
	/** The bot's workspace dir for the preflight's secrets-directory rule (the daemon wires `config.workspaceDir`). */
	workspaceDir?: string;
}

/** The live remote-lane seams a daemon hands its LaneManager: `getConfig` is read on every use, so a reload that
 * replaces the daemon's config (`dispatchHosts`, `dispatchPool`, `lanes`) reaches the next lane start; the
 * preflight's secrets-directory rule reads `workspaceDir` once from that config. */
export function remoteLaneSeams(getConfig: () => JabbuConfig): LaneRemoteLaneSeams {
	const workspaceDir = getConfig().workspaceDir;
	return { dispatchHosts: () => getConfig().dispatchHosts, pool: () => getConfig(), workspaceDir };
}

/** Host ops of the lane's host: `undefined` is the given default ops; a remote host resolves through `dispatchHosts`
 * to `createTaskHostOps` on its ssh target (or the injected factory). An unknown host, or a host that declared no
 * lane sessions (`laneSessionRoot` absent), is a `LaneInputError` — there is nowhere to put the lane. A vetted
 * entry (from the start's `LaneHostPlan`) is used as-is instead of re-reading the live config. */
export function hostOpsOfLane(
	seams: Pick<LaneRemoteLaneSeams, "dispatchHosts" | "ops" | "run"> | undefined,
	ops: TaskHostOps,
	host: string | undefined,
	vettedEntry?: DispatchHostConfig,
): TaskHostOps {
	if (host === undefined) return ops;
	if (seams?.ops !== undefined) return seams.ops(host);
	const hosts = seams?.dispatchHosts();
	const entry = vettedEntry ?? (hosts !== undefined && Object.hasOwn(hosts, host) ? hosts[host] : undefined);
	if (entry === undefined) throw new LaneInputError(`알 수 없는 호스트: ${host}`);
	if (entry.laneSessionRoot === undefined)
		throw new LaneInputError(`호스트 ${host}에 laneSessionRoot가 없어 레인을 둘 수 없습니다`);
	return resolveTaskHost(host, { [host]: entry }, { run: seams?.run });
}

/** Whether `error` is a host dropped from `dispatchHosts` (`resolveTaskHost`'s `알 수 없는 호스트`): terminal, not a
 * transient ssh failure — the call sites that catch it surface it once instead of retrying forever. */
export function isUnknownHostError(error: unknown): boolean {
	return error instanceof Error && error.message.startsWith("알 수 없는 호스트: ");
}

/** The reason a terminal outcome names for a host dropped from `dispatchHosts`. */
export function unknownHostReason(host: string | undefined): string {
	return `호스트 ${host ?? "(없음)"}가 dispatchHosts에 없습니다 — 호스트를 다시 등록하거나 레인을 로컬로 옮겨 주세요`;
}

const LANE_GIT_TIMEOUT_MS = 30_000;
/** The most git output one remote call keeps; a longer one is unavailable, like the local capped runners. */
const LANE_GIT_STDOUT_CAP = 512 * 1024;

/** A `GitRunner` over a host's ssh target: clean stdout/stderr; a timeout, a cut or an unreachable ssh ends as
 * `VerifyUnavailableError` (the claim stays pending), a git exit code comes back as data. */
function sshLaneGit(ssh: string, run: ProcessRunner | undefined, timeoutMs = LANE_GIT_TIMEOUT_MS): GitRunner {
	const env = dispatchEnv(process.env);
	return async (args) => {
		const cmd = sshCommand(ssh, ["git", "-c", "core.fsmonitor=false", ...args.map(remoteShellQuote)]);
		const result = await (run ?? realProcessRunner)(cmd, { timeoutMs, stdoutCap: LANE_GIT_STDOUT_CAP, env });
		if (result.timedOut) throw new VerifyUnavailableError(`git timed out after ${timeoutMs}ms`);
		if (result.truncated === true) throw new GitOutputCapError(LANE_GIT_STDOUT_CAP);
		if (result.code === null || (result.code === SSH_FAILURE && isSshErrorText(result.stderr)))
			throw new VerifyUnavailableError(`host unreachable: ${redactThenClip(result.stderr ?? result.stdout, 120)}`);
		return { code: result.code, stdout: result.stdout, stderr: result.stderr ?? "" };
	};
}

/** Git of a lane's host: `fallback` serves a local lane (it may be `undefined`, the reader's own default), a remote
 * host runs git over its ssh target (`seams.git` overrides). An unknown host is a `LaneInputError` — the lane's ops
 * would refuse it the same way. A vetted entry (from the start's `LaneHostPlan`) is used as-is instead of
 * re-reading the live config. */
export function laneGitOf(
	seams: Partial<Pick<LaneRemoteLaneSeams, "dispatchHosts" | "git" | "run">> | undefined,
	host: string | undefined,
	fallback: GitRunner,
	vettedEntry?: DispatchHostConfig,
): GitRunner;
export function laneGitOf(
	seams: Partial<Pick<LaneRemoteLaneSeams, "dispatchHosts" | "git" | "run">> | undefined,
	host: string | undefined,
	fallback: GitRunner | undefined,
	vettedEntry?: DispatchHostConfig,
): GitRunner | undefined;
export function laneGitOf(
	seams: Partial<Pick<LaneRemoteLaneSeams, "dispatchHosts" | "git" | "run">> | undefined,
	host: string | undefined,
	fallback: GitRunner | undefined,
	vettedEntry?: DispatchHostConfig,
): GitRunner | undefined {
	if (host === undefined) return fallback;
	if (seams?.git !== undefined) return seams.git(host);
	const hosts = seams?.dispatchHosts?.();
	const entry = vettedEntry ?? (hosts !== undefined && Object.hasOwn(hosts, host) ? hosts[host] : undefined);
	if (entry === undefined) throw new LaneInputError(`알 수 없는 호스트: ${host}`);
	return sshLaneGit(entry.ssh, seams?.run);
}

/** Where a lane start places the work: this machine, or a picked `dispatchHosts` host. */
export interface LaneHostPlan {
	readonly kind: "local" | "remote" | "pool-refused";
	/** The lane's host; `undefined` is this machine (`hostOpsFor`'s argument). */
	readonly host: string | undefined;
	/** The vetted host entry and resolved remote repo of a remote plan; `note` is the auto-pick fallback line. */
	readonly entry?: DispatchHostConfig;
	readonly remoteRepo?: string;
	readonly note?: string;
	/** Why the auto pick refused every candidate (`pool-refused` only): the start's tight-host refusal joins them. */
	readonly reasons?: string[];
	/** The repository the lane's worktree is made in — a remote lane's host checkout, else the local one. */
	repo(repo: string): string;
	/** The worktree the lane runs in: `<repo>-l-<id>` on the plan's repository. */
	worktree(repo: string, laneId: string): string;
	/** The `LaneMeta` remote fields of a remote lane (`host`·`remoteRepo`·`remoteWorktree`·`remoteSessionDir`). */
	fields(laneId: string, originKey: string): LaneRemoteFields;
	/** What a start proceeds with: a force-confirmed pool refusal lands on its best fallback host (local when there
	 * was none), and a remote lane with an `externalPr` publish is refused — the publish pushes from the local clone,
	 * which never has the remote branch, and the landing would be a PR too. */
	proceed(externalPr?: unknown): LaneHostPlan;
}

function localPlan(note?: string): LaneHostPlan {
	return {
		kind: "local",
		host: undefined,
		...(note === undefined ? {} : { note }),
		repo: (repo) => repo,
		worktree: (repo, laneId) => worktreePathOf(repo, laneId),
		fields: () => ({}),
		proceed: () => localPlan(note),
	};
}

function remotePlanOf(host: string, remoteRepo: string, entry: DispatchHostConfig): LaneHostPlan {
	return {
		kind: "remote",
		host,
		entry,
		remoteRepo,
		repo: () => remoteRepo,
		worktree: (_repo, laneId) => worktreePathOf(remoteRepo, laneId),
		fields: (laneId, originKey) => ({
			host,
			remoteRepo,
			remoteWorktree: worktreePathOf(remoteRepo, laneId),
			remoteSessionDir: join(entry.laneSessionRoot ?? "", originKey, "e1"),
		}),
		proceed: (externalPr) => {
			if (externalPr !== undefined)
				throw new LaneInputError(
					"원격 레인은 externalPr 내보내기와 함께 시작할 수 없습니다 — 착지와 게시가 모두 PR이라 하나만 고르세요",
				);
			return remotePlanOf(host, remoteRepo, entry);
		},
	};
}

/** A pool whose candidates all failed: a start is refused with these reasons unless `force` is confirmed — then it
 * proceeds on the best fallback host (`fallback.host` null or unknown entry: local). */
function refusedPlan(
	reasons: string[],
	fallback: { host: string | null; repo: string },
	entries: Record<string, DispatchHostConfig>,
): LaneHostPlan {
	const proceed = (): LaneHostPlan => {
		const host = fallback.host;
		const entry = host === null || host === undefined ? undefined : entries[host];
		return host === null || entry === undefined ? localPlan() : remotePlanOf(host, fallback.repo, entry);
	};
	return {
		kind: "pool-refused",
		host: undefined,
		reasons,
		repo: (repo) => repo,
		worktree: (repo, laneId) => worktreePathOf(repo, laneId),
		fields: () => ({}),
		proceed,
	};
}

/** One host a lane may run on: an `ssh-omp` host that also declared where lane sessions live. */
function laneHostsOf(hosts: Record<string, DispatchHostConfig> | undefined): Record<string, DispatchHostConfig> {
	const entries = Object.entries(hosts ?? {}).filter(([, e]) => isSshOmpHost(e) && e.laneSessionRoot !== undefined);
	return Object.fromEntries(entries);
}

/** The vetted explicit host of a start: registered, `ssh-omp`, with a `laneSessionRoot`. */
function explicitHostEntry(hosts: Record<string, DispatchHostConfig> | undefined, host: string): DispatchHostConfig {
	const entry = hosts !== undefined && Object.hasOwn(hosts, host) ? hosts[host] : undefined;
	if (entry === undefined) throw new LaneInputError(`알 수 없는 호스트: ${host}`);
	if (!isSshOmpHost(entry))
		throw new LaneInputError(`호스트(${host})는 ssh-omp 런타임이 아니어서 레인을 띄울 수 없습니다`);
	if (entry.laneSessionRoot === undefined)
		throw new LaneInputError(`호스트 ${host}에 laneSessionRoot가 없어 레인을 둘 수 없습니다`);
	return entry;
}

/** The auto pick (`host` omitted with `dispatchPool.laneOffload`, or `host: "auto"`): `pickTaskHost` over the
 * lane-capable hosts, the remote repository mapped like a `[TASK]`'s (`resolveRemoteRepo`). */
async function pickedHostPlan(
	repo: string,
	seams: LaneRemoteLaneSeams,
	pool: JabbuConfig["dispatchPool"],
	lanesLand: Record<string, LaneLandRepoConfig> | undefined,
): Promise<LaneHostPlan> {
	const entries = laneHostsOf(seams.dispatchHosts());
	const input: PickTaskHostInput = {
		requestedHost: "auto",
		specRepo: repo,
		herdrOn: false,
		localRunnable: true,
		dispatchPool: pool,
		dispatchHosts: entries,
		lanesLand,
		run: seams.run,
	};
	const picked = await (seams.pick !== undefined ? seams.pick(input) : pickTaskHost(input));
	if (picked.kind === "refused") return refusedPlan(picked.reasons, picked.fallback, entries);
	if (picked.host === null) return localPlan(remoteFallbackNote(picked.candidates));
	const entry = entries[picked.host];
	return entry === undefined ? localPlan() : remotePlanOf(picked.host, picked.repo, entry);
}

/**
 * Where a lane start runs (`LaneManager.start`): an explicit remote host is vetted here (registration, `ssh-omp`,
 * `laneSessionRoot`, a `lanes.land` pr repository, a repo mapping), the auto pick (`host` omitted with
 * `dispatchPool.laneOffload`, or `host: "auto"`) goes through `pickTaskHost` and falls back to local for a repository
 * whose landing mode is not `pr` (it lands as local FF). A refused pool comes back as `pool-refused` — the caller
 * folds `reasons` into the tight-host refusal (a forced start then uses the fallback host).
 */
export async function laneHostPlan(
	host: string | undefined,
	repo: string,
	seams: LaneRemoteLaneSeams | undefined,
	landMode: ((repo: string) => Promise<LaneLandMode | undefined>) | undefined,
): Promise<LaneHostPlan> {
	const config = seams?.pool?.();
	const land = landMode === undefined ? undefined : await landMode(repo);
	if (host !== undefined && host !== "auto") {
		const entry = explicitHostEntry(seams?.dispatchHosts(), host);
		if (land?.config.mode !== "pr")
			throw new LaneInputError(
				`원격 레인은 lanes.land의 착지 모드가 pr인 저장소만 시작할 수 있습니다(${host}) — 이 저장소를 pr 착지로 바꾸거나 host를 빼세요`,
			);
		const remoteRepo = resolveRemoteRepo(repo, host, entry, config?.lanes?.land);
		if (remoteRepo === undefined)
			throw new LaneInputError(`호스트 ${host}에 이 저장소의 매핑이 없습니다(dispatchHosts repos·lanes.land.remotes)`);
		// A configured mapping is not a git checkout until `rev-parse --git-dir` says so: a non-zero exit is
		// a bad mapping, refused here before the owner is asked to force anything. An unreachable host throws
		// VerifyUnavailableError from the runner instead, as it would later anyway.
		const probe = await laneGitOf(seams, host, defaultGit)(["-C", remoteRepo, "rev-parse", "--git-dir"]);
		if (probe.code !== 0)
			throw new LaneInputError(
				`호스트 ${host}의 ${remoteRepo}은(는) git 저장소가 아닙니다 — repos·lanes.land.remotes 매핑을 확인하세요`,
			);
		return remotePlanOf(host, remoteRepo, entry);
	}
	const pool = config?.dispatchPool;
	if (seams === undefined || pool === undefined) return localPlan();
	if (host !== "auto" && pool.laneOffload !== true) return localPlan();
	if (land?.config.mode !== "pr") return localPlan();
	return pickedHostPlan(repo, seams, pool, config?.lanes?.land);
}

/** A leftover worktree directory already occupies `laneId`, on the lane's own machine: the local filesystem for a
 * local lane. A remote lane's directory lives on its host, out of reach of this synchronous predicate — its host
 * branch ids (`laneBranchIdsChecked`) still guard the id, and a leftover host directory fails loudly at worktree
 * creation. */
export function laneWorktreeDirTaken(plan: LaneHostPlan, repo: string, laneId: string): boolean {
	return plan.host === undefined && existsSync(worktreePathOf(repo, laneId));
}

/**
 * The one way a lane's worktree goes (landing, discard, a refused launch, a merge made outside): its recorded file
 * evidence is kept first (`preserveLaneArtifacts`), then the worktree and branch are removed on the lane's host —
 * a remote lane's branch lives in its host's checkout (`remoteRepo` of the row), not in the local repository. A
 * removal that fails is logged here and left to the caller, never thrown — the lane already landed or closed.
 * Returns what is still there, so the caller can say what survived.
 */
export async function removeLaneWorktreeOf(
	deps: LaneArtifactDeps,
	seams: LaneRemoteLaneSeams | undefined,
	opsOf: (host: string | undefined) => TaskHostOps,
	name: string,
	input: LaneTree,
	host?: string,
): Promise<string[]> {
	const lane = deps.store.getLane(name);
	const laneHost = host ?? lane?.meta.host;
	const at = lane?.meta.remoteRepo === undefined ? input : { ...input, repo: lane.meta.remoteRepo };
	// "Never thrown" covers the resolution too: a host dropped from the config after the lane started throws out
	// of `opsOf`/`laneGitOf` ("알 수 없는 호스트"), so both are resolved here — the worktree and branch are then
	// reported as left, unremovable, instead of the throw reaching discard/failLaunch.
	const warn = (e: unknown) => deps.log.warn("lane_worktree_cleanup_failed", { lane: name, ...at, error: String(e) });
	let ops: TaskHostOps;
	let git: GitRunner;
	try {
		ops = opsOf(laneHost);
		git = laneGitOf(seams, laneHost, defaultGit);
	} catch (error) {
		warn(error);
		return [`worktree ${at.worktree}`, `브랜치 ${at.branch}`];
	}
	await preserveLaneArtifacts(deps, name, input.worktree, ops);
	await ops.removeWorktree(at).catch(warn);
	const left = await laneLeftOfRow({ meta: { host: laneHost, remoteRepo: lane?.meta.remoteRepo } }, ops, git, at);
	// A remote lane's session dir is not the worktree: it leaked on every close (r65 F8). Same never-thrown rule.
	const dir = lane?.meta.remoteSessionDir;
	if (dir === undefined) return left;
	if (!(await removeRemoteSessionDirOf(deps, name, at, ops, dir))) left.push(`세션 디렉터리 ${dir}`);
	return left;
}

/** Why a refused start left something behind: the removal is retried once after a worktree prune (the lane's git on
 * the checkout it was placed in — a stale admin entry can keep `branch -D` from deleting the branch), and what
 * still stands is logged with the lane id. A failed start leaves no row to carry `land.cleanup`, so this logs instead. */
export async function cleanupStartLeftovers(
	deps: LaneArtifactDeps,
	seams: LaneRemoteLaneSeams | undefined,
	opsOf: (host: string | undefined) => TaskHostOps,
	input: { placed: LaneHostPlan; repo: string; worktree: string; branch: string; laneId: string },
): Promise<void> {
	const tree = { repo: input.placed.repo(input.repo), worktree: input.worktree, branch: input.branch };
	let left = await removeLaneWorktreeOf(deps, seams, opsOf, input.laneId, tree, input.placed.host);
	if (left.length === 0) return;
	// The stale entry lives in the placed checkout (the host's, for a remote lane): prune through the lane's git.
	// A prune that cannot run (unknown host, unreachable ssh) changes nothing — the retry reports what stands.
	try {
		await laneGitOf(seams, input.placed.host, defaultGit)(["-C", input.placed.repo(input.repo), "worktree", "prune"]);
	} catch {
		// The retry below reports what still stands.
	}
	left = await removeLaneWorktreeOf(deps, seams, opsOf, input.laneId, tree, input.placed.host);
	if (left.length > 0) deps.log.warn("lane_worktree_cleanup_left", { lane: input.laneId, left: left.join(", ") });
}

/** `laneLeftOfRow` of a registry lane with its host's ops and git resolved from the manager's seams. */
export function laneLeftOfLane(
	seams: LaneRemoteLaneSeams | undefined,
	opsOf: (host: string | undefined) => TaskHostOps,
	lane: { meta: { host?: string; remoteRepo?: string } },
	tree: LaneTree,
): Promise<string[]> {
	return laneLeftOfRow(lane, opsOf(lane.meta.host), laneGitOf(seams, lane.meta.host, defaultGit), tree);
}

/** What a forced lane start asks of the manager: the approval card and the freeze switch (`LaneManagerDeps` slices). */
export interface LaneForceSeams {
	requestApproval?(request: {
		channel: string;
		summary: string;
		detail: ApprovalDetail;
		origin: ApprovalOrigin;
		signal: AbortSignal;
	}): Promise<ApprovalResult>;
	frozen?: () => FreezeState | undefined;
}

const FORCE_START_SUMMARY = "시작 거부 사유를 무시하고 레인을 강행 시작합니다";
const FORCE_START_IMPACT = "승인하면 거부 사유를 무시하고 레인의 worktree와 워커를 시작합니다(중간에 실패할 수 있음)";

/** A forced lane start past a capacity/quota/pool refusal asks the owner on a card; only an explicit 승인 counts,
 * and a freeze that began while the card was up stops the start. */
export async function confirmLaneForce(
	deps: LaneForceSeams,
	input: { force?: boolean; parentOrigin?: string; channel: string; borrowThread?: { threadId: string } },
	reasons: readonly string[],
): Promise<boolean> {
	if (input.force !== true || deps.requestApproval === undefined || input.parentOrigin === undefined) return false;
	const answer = await deps.requestApproval({
		channel: input.channel,
		summary: FORCE_START_SUMMARY,
		detail: { action: reasons.join("\n"), impact: FORCE_START_IMPACT },
		origin: {
			originKey: input.parentOrigin,
			channel: input.channel,
			...(input.borrowThread === undefined ? {} : { threadTs: input.borrowThread.threadId }),
		},
		// No external abort source: the card still ends on the broker's own timeout.
		signal: new AbortController().signal,
	});
	if (answer !== "approved") return false;
	const frozenNow = deps.frozen?.();
	if (frozenNow !== undefined) throw new LaneInputError(frozenMessage(frozenNow));
	return true;
}
