import { join } from "node:path";
import type { JabbuConfig } from "../config";
import { type ProcessRunner, realProcessRunner } from "../dispatch/omp";
import { redactThenClip } from "../redact";
import type { TaskHostOps } from "../tasks/host";
import { resolveTaskHost } from "../tasks/host";
import { removeRemoteWorktree } from "../tasks/host-sync";
import type { LaneManagerDeps } from "./manager-types";
import type { PrTools } from "./pr";
import { defaultPrTools } from "./pr";
import { failureOf, type LaneLandMode, type PrLandDeps } from "./pr-land-steps";
import type { LanePrLand, PrLandOutcome } from "./pr-land-types";
import type { LaneRow } from "./status";
import { defaultGit, type GitRunner } from "./verify";

/** `<recordsRepo>/release/denylist.txt` — the leak-check denylist, as `LaneLandMode.denylistFile` carries it. */
export const denylistOf = (recordsRepo: string | undefined): Pick<LaneLandMode, "denylistFile"> =>
	recordsRepo === undefined ? {} : { denylistFile: join(recordsRepo, "release", "denylist.txt") };

/** How a [TASK] repository on a `dispatchHosts` host lands: the local repository's `lanes.land` entry, and the host to reach it. */
export interface RemoteLandMode extends LaneLandMode {
	mode: "ff" | "pr";
	/** The `lanes.land` key: the repository's path on this machine. */
	localRepo: string;
	/** The repository's path on `host` (`remotes[host]`). */
	remoteRepo: string;
	/** `dispatchHosts[host].ssh`. */
	ssh: string;
}

/**
 * The `lanes.land` entry whose `remotes[host]` is `repo` (the task's repository on that host); `undefined` when no
 * entry names it or the host is not configured.
 */
export function landModeOfRemote(
	config: Pick<JabbuConfig, "lanes" | "recordsRepo" | "dispatchHosts">,
	host: string,
	repo: string,
): RemoteLandMode | undefined {
	const ssh = config.dispatchHosts?.[host]?.ssh;
	if (ssh === undefined) return undefined;
	for (const [localRepo, entry] of Object.entries(config.lanes?.land ?? {})) {
		if (entry.remotes?.[host] !== repo) continue;
		return { mode: entry.mode, localRepo, remoteRepo: repo, ssh, config: entry, ...denylistOf(config.recordsRepo) };
	}
	return undefined;
}

const SSH_COMMAND = "ssh -o BatchMode=yes -o ConnectTimeout=8";

/** The local temporary ref a remote lane's branch is fetched into: the PR push's source, never a branch. */
export const laneTempRefOf = (laneId: string): string => `refs/jabbu/lane/${laneId}`;

/**
 * Fetches a remote lane's branch into the local clone's temporary ref and returns its tip: the PR landing pushes
 * `input.sha` from the local clone, which never has the remote branch's commits until this ran. Rejects when ssh or
 * git fails — the landing's caller counts it in its own error budget and retries.
 */
export async function fetchLaneBranch(input: {
	localRepo: string;
	remoteRepo: string;
	branch: string;
	laneId: string;
	ssh: string;
	tools?: PrTools | undefined;
	git?: GitRunner | undefined;
}): Promise<string> {
	if (input.ssh.startsWith("-")) throw new Error(`dispatchHosts ssh 값이 옵션처럼 보임: ${input.ssh}`);
	const ref = laneTempRefOf(input.laneId);
	const address = `${input.ssh}:${input.remoteRepo}`;
	const tools = input.tools ?? defaultPrTools;
	const fetched = await tools.git(
		[
			"-c",
			`core.sshCommand=${SSH_COMMAND}`,
			"-C",
			input.localRepo,
			"fetch",
			"--",
			address,
			`+refs/heads/${input.branch}:${ref}`,
		],
		{ cwd: input.localRepo, signal: new AbortController().signal },
	);
	if (fetched.code !== 0) throw new Error(`원격 브랜치 fetch 실패: ${failureOf(fetched)}`);
	const git = input.git ?? defaultGit;
	const sha = (await git(["-C", input.localRepo, "rev-parse", "--verify", "-q", `${ref}^{commit}`])).stdout.trim();
	if (sha === "") throw new Error(`fetch한 ${ref}를 읽을 수 없음`);
	return sha;
}

/** The `fetchBranch` field a gate's deps get for a remote lane: fetching the lane branch into the local clone's
 * temporary ref, so the review diff and the local QA copy can read the claim commit — the local clone never has it
 * until this ran. `{}` for a local lane (or one without a recorded repo/branch: the gate's own guards answer then).
 * The fetch rejects when the host is gone from `dispatchHosts` or the fetched tip is not the claim commit
 * (`RemoteClaimMismatchError`, like the landing's fetch: the gates let it through for the manager's rework). */
export function remoteGateFetchField(
	deps: Pick<LaneManagerDeps, "remoteLane" | "prTools">,
	git: GitRunner | undefined,
	lane: LaneRow,
): { fetchBranch?: () => Promise<void> } {
	const { host, repo, branch, sha } = lane.meta;
	if (host === undefined || repo === undefined || branch === undefined || sha === undefined) return {};
	return {
		fetchBranch: async () => {
			const hosts = deps.remoteLane?.dispatchHosts();
			const entry = hosts !== undefined && Object.hasOwn(hosts, host) ? hosts[host] : undefined;
			if (entry === undefined) throw new Error(`원격 레인의 호스트 ${host} 설정을 읽을 수 없습니다(dispatchHosts)`);
			const fetched = await fetchLaneBranch({
				localRepo: repo,
				remoteRepo: lane.meta.remoteRepo ?? repo,
				branch,
				laneId: lane.meta.laneId ?? lane.name,
				ssh: entry.ssh,
				tools: deps.prTools,
				git,
			});
			if (fetched !== sha) throw new RemoteClaimMismatchError(fetched, sha);
		},
	};
}

/**
 * The remote half of `#closeIfLandedOutside`'s probe for a lane on a host: `fetchBranch` brings the lane's branch
 * into the local temporary ref (its tip) and `clean` reads the host worktree's cleanliness. `undefined` for a local
 * lane. The host lookup runs inside `fetchBranch`, so an unknown host throws where the probe's own try/catch logs
 * it instead of at the call site.
 */
export function remoteLandProbeOf(
	seams:
		| {
				dispatchHosts: () => JabbuConfig["dispatchHosts"] | undefined;
				ops?: (host: string) => TaskHostOps;
				run?: ProcessRunner;
		  }
		| undefined,
	hostOps: (host: string) => TaskHostOps,
	lane: LaneRow,
	at: { repo: string; worktree: string; branch: string },
	tools?: PrTools,
	git?: GitRunner,
): { fetchBranch: () => Promise<string>; clean: () => Promise<boolean> } | undefined {
	const host = lane.meta.host;
	if (host === undefined) return undefined;
	return {
		fetchBranch: async () => {
			const hosts = seams?.dispatchHosts();
			const entry = hosts !== undefined && Object.hasOwn(hosts, host) ? hosts[host] : undefined;
			if (entry === undefined) throw new Error(`원격 레인의 호스트 ${host} 설정을 읽을 수 없습니다(dispatchHosts)`);
			return fetchLaneBranch({
				localRepo: at.repo,
				remoteRepo: lane.meta.remoteRepo ?? at.repo,
				branch: at.branch,
				laneId: lane.meta.laneId ?? lane.name,
				ssh: entry.ssh,
				tools,
				git,
			});
		},
		clean: async () => (await hostOps(host).headOf(at.worktree)).clean,
	};
}

/** `PrLandDeps.worktree` of a remote lane: `drift` reads the host worktree's HEAD at the claim; `cleanUp` is the
 * close's order — the recorded file evidence first (`preserve`), then the temporary ref and the host's worktree and
 * branch — and returns what was not done (the owner's next note). A worktree that can be read and drifted is left
 * for the owner, like the local twin, but its evidence is preserved first: the drift case is exactly when the
 * evidence matters most. A worktree holding kept ignored files (a `.env`, a worker's notes — not rebuilt output)
 * is left too, like the local twin and the remote [TASK] twin (`removeRemoteWorktree`); one that cannot be read is
 * left as well — an unreadable HEAD proves nothing about the merged sha or the tree's cleanliness. */
export function remoteLaneWorktree(input: {
	ops: TaskHostOps;
	/** The ssh runner the kept-ignored check and the removal run over (the [TASK] twin's `removeRemoteWorktree`). */
	run: ProcessRunner;
	/** `dispatchHosts[host].ssh`. */
	ssh: string;
	localRepo: string;
	remoteRepo: string;
	worktree: string;
	branch: string;
	laneId: string;
	sha: string;
	git?: GitRunner | undefined;
	preserve: (ops: TaskHostOps) => Promise<void>;
}): NonNullable<PrLandDeps["worktree"]> {
	const git = input.git ?? defaultGit;
	const readHead = async (): Promise<{ sha: string; clean: boolean } | { failed: string }> => {
		try {
			return await input.ops.headOf(input.worktree);
		} catch (error) {
			return { failed: redactThenClip(error instanceof Error ? error.message : String(error), 200) };
		}
	};
	const dropRef = async (): Promise<string | undefined> => {
		const dropped = await git(["-C", input.localRepo, "update-ref", "-d", laneTempRefOf(input.laneId)]);
		return dropped.code === 0
			? undefined
			: `임시 ref ${laneTempRefOf(input.laneId)} 삭제 실패: ${dropped.stderr.trim().slice(0, 120)}`;
	};
	return {
		drift: async () => {
			const head = await readHead();
			if ("failed" in head) return head;
			if (!head.clean) return { failed: "원격 worktree에 미커밋 변경이 있습니다." };
			return head.sha === input.sha ? undefined : { head: head.sha };
		},
		cleanUp: async () => {
			const head = await readHead();
			if ("failed" in head) {
				await dropRef().catch(() => undefined);
				return `원격 worktree HEAD를 읽지 못했습니다: ${head.failed} — 원격 worktree를 지우지 않았습니다: ${input.worktree}. 확인 뒤 손으로 지우세요`;
			}
			if (!head.clean || head.sha !== input.sha) {
				// The drift refuses the deletion, not the evidence: preserve first, so the drifted worktree's
				// evidence is on record before the owner is told to look at it by hand.
				await input.preserve(input.ops);
				await dropRef().catch(() => undefined);
				return head.clean
					? `원격 worktree HEAD(${head.sha.slice(0, 12)})가 착지한 커밋이 아니어서 지우지 않았습니다: ${input.worktree} — 확인 뒤 손으로 지우세요`
					: `원격 worktree에 미커밋 변경이 있습니다. — 원격 worktree를 지우지 않았습니다: ${input.worktree}. 확인 뒤 손으로 지우세요`;
			}
			await input.preserve(input.ops);
			const notes: string[] = [];
			const refNote = await dropRef();
			if (refNote !== undefined) notes.push(refNote);
			try {
				// The kept-ignored guard lives here, not in `ops.removeWorktree`: a worktree holding a `.env` or a
				// worker's notes stays, with the note naming what kept it — the local twin's `keptIgnoredNote`.
				const removed = await removeRemoteWorktree(input.run, input.ssh, {
					repo: input.remoteRepo,
					worktree: input.worktree,
					branch: input.branch,
				});
				if (removed !== undefined) notes.push(removed);
			} catch (error) {
				notes.push(
					`원격 worktree·브랜치 정리 실패: ${redactThenClip(error instanceof Error ? error.message : String(error), 160)}` +
						` — 손으로: git -C ${input.remoteRepo} worktree remove --force ${input.worktree}; git -C ${input.remoteRepo} branch -D ${input.branch}`,
				);
			}
			return notes.length === 0 ? undefined : notes.join(" · ");
		},
	};
}

/** The remote branch tip is not the claim commit: the lane must claim completion again — a re-claim, not a
 * landing failure, so the caller must not count it in the landing error budget. */
export class RemoteClaimMismatchError extends Error {
	readonly fetched: string;
	readonly claimed: string;
	constructor(fetched: string, claimed: string) {
		super(
			`원격 브랜치 끝(${fetched.slice(0, 12)})이 클레임 커밋(${claimed.slice(0, 12)})이 아닙니다 — 레인이 다시 완료를 주장해야 합니다`,
		);
		this.name = "RemoteClaimMismatchError";
		this.fetched = fetched;
		this.claimed = claimed;
	}
}

/** The landing's rework outcome for a claim mismatch: the lane goes back to work on the same branch with the
 * re-claim notice. The landing and the review/QA gates build the same outcome, so a mismatch reworks the lane
 * no matter which step finds it first. */
export function claimMismatchRework(
	error: RemoteClaimMismatchError,
	prLand: LanePrLand,
): Extract<PrLandOutcome, { kind: "rework" }> {
	return {
		kind: "rework",
		reason: "원격 브랜치 끝이 클레임 커밋이 아닙니다",
		notice: `원격 브랜치 끝(${error.fetched.slice(0, 12)})이 클레임 커밋(${error.claimed.slice(0, 12)})이 아닙니다. 같은 브랜치에 새 커밋을 쌓은 뒤 다시 완료를 주장하세요.`,
		prLand,
	};
}

/** The remote half of a remote lane's PR landing (`manager-pr-land`): the branch fetched into the local clone's
 * temporary ref (opening runs only — a poll reads GitHub only) and the `PrLandDeps.worktree` of the host worktree.
 * `undefined` when the lane is local. Throws when the host or its mapping is unknown, when the branch cannot be
 * fetched (the landing never ran: the caller holds it as waiting, not a landing failure), and
 * `RemoteClaimMismatchError` when the fetched tip is not the claim commit (the lane must claim again). */
export async function remoteLaneLandOf(input: {
	seams:
		| {
				dispatchHosts: () => JabbuConfig["dispatchHosts"] | undefined;
				ops?: (host: string) => TaskHostOps;
				run?: ProcessRunner;
		  }
		| undefined;
	prTools?: PrTools | undefined;
	git?: GitRunner | undefined;
	lane: LaneRow;
	at: { repo: string; worktree: string; branch: string; sha: string };
	preserve: (ops: TaskHostOps) => Promise<void>;
	opening: boolean;
}): Promise<{ worktree: NonNullable<PrLandDeps["worktree"]> } | undefined> {
	const host = input.lane.meta.host;
	if (host === undefined) return undefined;
	const hosts = input.seams?.dispatchHosts();
	const entry = hosts !== undefined && Object.hasOwn(hosts, host) ? hosts[host] : undefined;
	if (entry === undefined) throw new Error(`원격 레인의 호스트 ${host} 설정을 읽을 수 없습니다(dispatchHosts)`);
	const ops =
		input.seams?.ops !== undefined ? input.seams.ops(host) : resolveTaskHost(host, hosts, { run: input.seams?.run });
	if (input.opening) {
		const fetched = await fetchLaneBranch({
			localRepo: input.at.repo,
			remoteRepo: input.lane.meta.remoteRepo ?? input.at.repo,
			branch: input.at.branch,
			laneId: input.lane.meta.laneId ?? input.lane.name,
			ssh: entry.ssh,
			tools: input.prTools,
			git: input.git,
		});
		if (fetched !== input.at.sha) throw new RemoteClaimMismatchError(fetched, input.at.sha);
	}
	return {
		worktree: remoteLaneWorktree({
			ops,
			run: input.seams?.run ?? realProcessRunner,
			ssh: entry.ssh,
			localRepo: input.at.repo,
			remoteRepo: input.lane.meta.remoteRepo ?? input.at.repo,
			worktree: input.at.worktree,
			branch: input.at.branch,
			laneId: input.lane.meta.laneId ?? input.lane.name,
			sha: input.at.sha,
			git: input.git,
			preserve: input.preserve,
		}),
	};
}
