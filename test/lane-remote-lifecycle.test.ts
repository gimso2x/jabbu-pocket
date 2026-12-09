// 원격 작업 레인 3단계(T-20261208-103): 명시 host·laneOffload 자동 선택의 시작 경계(laneHostPlan), 원격
// worktree 생성·LaneMeta 원격 필드, 시작 실패·discard의 원격 정리, 원격 git runner 경유의 claim 검증, 원격
// PR 착지의 fetch·임시 ref·worktree 정리 연결. 원격 쪽은 fake host ops·git·pick seam으로 대체한다.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { DispatchHostConfig } from "../src/config-dispatch-hosts";
import type { ProcessRunner } from "../src/dispatch/omp";
import { LaneInputError } from "../src/lanes/manager-constants";
import { type LaneRemoteLaneSeams, laneHostPlan } from "../src/lanes/manager-host";
import type { LaneManagerDeps } from "../src/lanes/manager-types";
import { fetchLaneBranch, laneTempRefOf, remoteLaneLandOf, remoteLaneWorktree } from "../src/lanes/pr-land-remote";
import { laneRemoteTargetOf } from "../src/lanes/remote-lane-target";
import type { LaneRow } from "../src/lanes/status";
import { type GitResult, type GitRunner, SHA_PATTERN, VerifyUnavailableError } from "../src/lanes/verify";
import { laneBranchOf } from "../src/lanes/worktree";
import type { RemoteHostProbe } from "../src/ops/remote-capacity";
import type { TaskHostOps } from "../src/tasks/host";
import type { PickTaskHostInput, PickTaskHostResult } from "../src/tasks/host-picker";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { makeRepo } from "./helpers/git-fixtures";
import { type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

const REMOTE_REPO = "/srv/work/repo";

/** A healthy host probe for the fake remote host: 16GiB free, 100GiB disk, idle. */
const HEALTHY_PROBE: RemoteHostProbe = {
	host: "node2",
	ssh: "node2",
	reachable: true,
	probedAt: 0,
	freeMemBytes: 16 * 1024 ** 3,
	totalMemBytes: 32 * 1024 ** 3,
	freeMemRatio: 0.5,
	load15: 0.5,
	cpus: 4,
	freeDiskBytes: 100 * 1024 ** 3,
	totalDiskBytes: 200 * 1024 ** 3,
	freeDiskRatio: 0.5,
	activeWorkers: 0,
	load1: 0.5,
	load5: 0.5,
	swapTotalMb: 0,
	swapUsedMb: 0,
	ompSessions: 0,
};
const HOST_ENTRY = {
	ssh: "node2",
	runtime: "ssh-omp",
	laneSessionRoot: "/srv/jabbu/lanes",
	repos: { "/jabbu/repo": REMOTE_REPO },
} as unknown as DispatchHostConfig;
/** The live `dispatchHosts` the seams report: the lane test's local repo is mapped to its remote checkout. */
function hostsOf(repo: string): Record<string, DispatchHostConfig> {
	return { node2: { ...HOST_ENTRY, repos: { [repo]: REMOTE_REPO } } };
}
const SHA = "b".repeat(40);
const BASE = "c".repeat(40);
const FIRST_LANE_ID = "L-20270115-01";

interface Remote {
	seams: LaneRemoteLaneSeams;
	created: Array<{ repo: string; worktree: string; branch: string }>;
	removed: Array<{ repo: string; worktree: string; branch: string }>;
	/** Session dirs the ops removed (r65 F8: a close also removes the lane's remote session dir). */
	sessionsRemoved: string[];
	/** Every argv the remote git runner saw, and the ops' `runCheck` argvs. */
	gitArgv: string[][];
	checks: string[][];
	worktree(laneId: string): string;
	/** The remote worktree's HEAD the fake git runner reports; a test moves it before claiming. */
	head: { value: string };
}

/** Fake remote host: worktree creation/removal is recorded, the git runner answers the claim-verify probes. */
function remoteSeams(
	repo: string,
	gitAnswer?: (argv: string[], head: Remote["head"], gone: { value: boolean }) => GitResult,
): Remote {
	const created: Remote["created"] = [];
	const removed: Remote["removed"] = [];
	const sessionsRemoved: string[] = [];
	const gitArgv: string[][] = [];
	const checks: string[][] = [];
	const head = { value: BASE };
	const gone = { value: false };
	const ops = {
		pathExists: async () => ({ ok: true, value: !gone.value }),
		createWorktree: async (input: { repo: string; worktree: string; branch: string }) => {
			created.push(input);
			return { ok: true, value: null };
		},
		removeWorktree: async (input: { repo: string; worktree: string; branch: string }) => {
			removed.push(input);
			gone.value = true;
		},
		removeSessionDir: async (dir: string) => {
			sessionsRemoved.push(dir);
		},
		removeRecords: async () => undefined,
		commitOnTaskBranch: async () => "ok",
		commitDocs: async () => ({ ok: false, error: "read-only" }),
		writeFile: async () => ({ ok: false, error: "read-only" }),
		readFile: async () => ({ ok: true, value: undefined }),
		readBytes: async () => ({ ok: true, value: undefined }),
		readPlan: async () => ({ ok: true, value: undefined }),
		runCheck: async (input: { argv: string[] }) => {
			checks.push(input.argv);
			return { code: 0, output: "ok", timedOut: false };
		},
		headOf: async () => ({ sha: head.value, clean: true }),
		branchDiff: async () => ({ ok: false, error: "read-only" }),
	} as unknown as TaskHostOps;
	const git: GitRunner = async (argv) => {
		gitArgv.push(argv);
		if (gitAnswer !== undefined) return gitAnswer(argv, head, gone);
		// A lane branch existence probe: the branch is gone once the fake removal ran.
		if (argv.join(" ").includes("refs/heads/lane/")) return { code: gone.value ? 1 : 0, stdout: "", stderr: "" };
		return claimVerifyAnswer(argv, head);
	};
	// The lane-start preflight's health script: this host is up, omp/profile/cwd all fine.
	const run: ProcessRunner = async (cmd) => {
		const script = cmd.at(-1) ?? "";
		if (script.includes("PROFILE"))
			return { code: 0, stdout: "OMP /bin/omp\nVER 1.0\nSDRUN ok\nCWD /srv/work/repo\nPROFILE ok\n", timedOut: false };
		return { code: 0, stdout: "", timedOut: false };
	};
	const probe = async (): Promise<RemoteHostProbe> => HEALTHY_PROBE;
	return {
		seams: { dispatchHosts: () => hostsOf(repo), ops: () => ops, git: () => git, run, probe },
		created,
		removed,
		sessionsRemoved,
		gitArgv,
		checks,
		worktree: (laneId) => `${REMOTE_REPO}-${laneId.toLowerCase()}`,
		head,
	};
}

function gitOk(stdout = ""): GitResult {
	return { code: 0, stdout, stderr: "" };
}

/** Fake ssh `ProcessRunner` for `removeRemoteWorktree`: the ignored listing answers `ignored`, every removal step succeeds. */
function fakeSshRun(ignored: string, calls: string[]): ProcessRunner {
	return (async (argv: string[]) => {
		const line = argv.join(" ");
		calls.push(line);
		if (line.includes("'ls-files'")) return { code: 0, stdout: ignored, timedOut: false };
		return { code: 0, stdout: "", timedOut: false };
	}) as ProcessRunner;
}

/** Minimal git answers so a remote claim of `head.value` against `BASE` verifies as done (clean tree, one new commit). */
function claimVerifyAnswer(argv: string[], head: { value: string }): GitResult {
	const cmd = argv.join(" ");
	if (cmd.includes("rev-parse --show-toplevel")) return gitOk(argv[argv.indexOf("-C") + 1] ?? "");
	if (cmd.includes("status --porcelain") || cmd.includes("ls-files -v") || cmd.includes("cat-file -e")) return gitOk();
	if (cmd.includes("rev-parse")) return gitOk(SHA_PATTERN.test(cmd) ? SHA : head.value);
	if (cmd.includes("merge-base --is-ancestor"))
		return { code: argv.some((arg) => arg.startsWith("refs/heads/")) ? 1 : 0, stdout: "", stderr: "" };
	if (cmd.includes("branch --list")) return gitOk();
	if (cmd.includes("merge-base")) return gitOk(BASE);
	return gitOk();
}

function landMode(mode: "pr" | "ff"): LaneManagerDeps["landMode"] {
	return async () => ({ config: { mode } });
}

type HarnessExtra = Omit<Partial<LaneManagerDeps>, "remoteLane"> & {
	remoteLane?: Pick<LaneRemoteLaneSeams, "pick" | "pool" | "probe"> | undefined;
};

/** The live dispatch config a laneOffload start reads: lane offload on, the pr landing mapped. */
function poolOf(): NonNullable<LaneRemoteLaneSeams["pool"]> {
	return () => ({ dispatchPool: { laneOffload: true }, lanes: { land: { "/jabbu/repo": { mode: "pr" } } } });
}

function harness(extra: HarnessExtra, remotes: Remote): LaneHarness {
	return laneHarness(home.dir, {
		...extra,
		remoteLane: { ...remotes.seams, ...(extra.remoteLane ?? {}) },
	});
}

let home: TestHome;
let repos: string[] = [];

describe("remote lane lifecycle", () => {
	beforeEach(() => {
		home = makeHome("jabbu-lane-remote-lc-");
		repos = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	test("an explicit ssh-omp host starts a remote lane and records the remote LaneMeta fields", async () => {
		const repo = makeRepo(repos);
		const remotes = remoteSeams(repo);
		const h = harness({ landMode: landMode("pr") }, remotes);
		const lane = await h.manager.start({ title: "Demo task", cwd: repo, channel: CHANNEL, host: "node2" });
		expect(remotes.created).toEqual([
			{ repo: REMOTE_REPO, worktree: remotes.worktree(FIRST_LANE_ID), branch: laneBranchOf(FIRST_LANE_ID) },
		]);
		const row = h.store.getLane(lane.name);
		expect(row?.meta.host).toBe("node2");
		expect(row?.meta.remoteRepo).toBe(REMOTE_REPO);
		expect(row?.meta.remoteWorktree).toBe(remotes.worktree(FIRST_LANE_ID));
		expect(row?.meta.remoteSessionDir).toBe(`/srv/jabbu/lanes/jabbu/work/${lane.name}/e1`);
		// The session driver's target is the host worktree, not the local repository.
		const target = laneRemoteTargetOf(row, hostsOf(repo));
		expect(target?.remoteCwd).toBe(remotes.worktree(FIRST_LANE_ID));
		h.close();
	});

	test("laneOffload auto-selection picks a remote host through the pool's pick seam", async () => {
		const repo = makeRepo(repos);
		const remotes = remoteSeams(repo);
		const picks: PickTaskHostInput[] = [];
		const pick = async (input: PickTaskHostInput): Promise<PickTaskHostResult> => {
			picks.push(input);
			return { kind: "picked", host: "node2", repo: REMOTE_REPO, reason: "auto", auto: true, candidates: [] };
		};
		const h = harness({ landMode: landMode("pr"), remoteLane: { pick, pool: poolOf() } }, remotes);
		const lane = await h.manager.start({ title: "Demo task", cwd: repo, channel: CHANNEL });
		expect(picks).toHaveLength(1);
		expect(h.store.getLane(lane.name)?.meta.host).toBe("node2");
		expect(remotes.created).toHaveLength(1);
		h.close();
	});

	test("auto-selection falls back to local for a non-pr repository; an explicit remote host is refused there", async () => {
		const repo = makeRepo(repos);
		const remotes = remoteSeams(repo);
		const pick = async (): Promise<PickTaskHostResult> => ({
			kind: "picked",
			host: "node2",
			repo: REMOTE_REPO,
			reason: "auto",
			auto: true,
			candidates: [],
		});
		const h = harness({ landMode: landMode("ff"), remoteLane: { pick, pool: poolOf() } }, remotes);
		const lane = await h.manager.start({ title: "Demo task", cwd: repo, channel: CHANNEL });
		expect(remotes.created).toHaveLength(0);
		expect(h.store.getLane(lane.name)?.meta.host).toBeUndefined();
		h.close();

		const h2 = harness({ landMode: landMode("ff") }, remotes);
		await expect(h2.manager.start({ title: "Demo task", cwd: repo, channel: CHANNEL, host: "node2" })).rejects.toThrow(
			"착지 모드가 pr인 저장소만 시작할 수 있습니다",
		);
		expect(remotes.created).toHaveLength(0);
		h2.close();
	});

	test("a refused auto pick follows the tight-host flow: refusal, then force with approval on the local fallback", async () => {
		const repo = makeRepo(repos);
		const remotes = remoteSeams(repo);
		const pick = async (): Promise<PickTaskHostResult> => ({
			kind: "refused",
			reasons: ["node2: unreachable"],
			candidates: [],
			fallback: { host: null, repo },
		});
		const base: HarnessExtra = { landMode: landMode("pr"), remoteLane: { pick, pool: poolOf() } };
		const refused = harness(base, remotes);
		await expect(refused.manager.start({ title: "Demo task", cwd: repo, channel: CHANNEL })).rejects.toThrow(
			"시작 거부: node2: unreachable",
		);
		expect(refused.store.listLanes()).toHaveLength(0);
		refused.close();

		const forced = harness({ ...base, requestApproval: async () => "approved" }, remotes);
		const lane = await forced.manager.start({
			title: "Demo task",
			cwd: repo,
			channel: CHANNEL,
			force: true,
			parentOrigin: "jabbu/dm/owner",
		});
		expect(forced.store.getLane(lane.name)?.meta.host).toBeUndefined();
		forced.close();
	});

	test("a remote start with a full host refuses on capacity, then force with approval starts it", async () => {
		const repo = makeRepo(repos);
		const remotes = remoteSeams(repo);
		const fullProbe = async (): Promise<RemoteHostProbe> => ({ ...HEALTHY_PROBE, activeWorkers: 99 });
		const base: HarnessExtra = { landMode: landMode("pr"), remoteLane: { probe: fullProbe } };
		const h = harness(base, remotes);
		await expect(h.manager.start({ title: "Demo task", cwd: repo, channel: CHANNEL, host: "node2" })).rejects.toThrow(
			"node2: activeWorkers 99/3",
		);
		expect(h.store.listLanes()).toHaveLength(0);
		h.close();

		const forced = harness({ ...base, requestApproval: async () => "approved" }, remotes);
		const lane = await forced.manager.start({
			title: "Demo task",
			cwd: repo,
			channel: CHANNEL,
			host: "node2",
			force: true,
			parentOrigin: "jabbu/dm/owner",
		});
		expect(forced.store.getLane(lane.name)?.meta.host).toBe("node2");
		forced.close();
	});

	test("an auto pick that falls back to local only because every remote failed says so in startNote", async () => {
		const repo = makeRepo(repos);
		const remotes = remoteSeams(repo);
		const pick = async (): Promise<PickTaskHostResult> => ({
			kind: "picked",
			host: null,
			repo,
			reason: "auto",
			auto: true,
			candidates: [
				{ host: "node2", passed: false, weight: 0, activeWorkers: 0, freeMemGiB: null, reason: "node2: unreachable" },
				{ host: "local", passed: true, weight: 0, activeWorkers: 0, freeMemGiB: 16 },
			],
		});
		const h = harness({ landMode: landMode("pr"), remoteLane: { pick, pool: poolOf() } }, remotes);
		const lane = await h.manager.start({ title: "Demo task", cwd: repo, channel: CHANNEL });
		expect(lane.startNote).toContain("원격 호스트 전원 실패로 로컬로 시작합니다: node2: unreachable");
		expect(h.store.getLane(lane.name)?.meta.host).toBeUndefined();
		h.close();
	});

	test("an auto pick that wins locally while a remote passed carries no fallback note", async () => {
		const repo = makeRepo(repos);
		const remotes = remoteSeams(repo);
		const pick = async (): Promise<PickTaskHostResult> => ({
			kind: "picked",
			host: null,
			repo,
			reason: "auto",
			auto: true,
			candidates: [
				{ host: "node2", passed: true, weight: 0, activeWorkers: 0, freeMemGiB: 16 },
				{ host: "local", passed: true, weight: 0, activeWorkers: 0, freeMemGiB: 16 },
			],
		});
		const h = harness({ landMode: landMode("pr"), remoteLane: { pick, pool: poolOf() } }, remotes);
		const lane = await h.manager.start({ title: "Demo task", cwd: repo, channel: CHANNEL });
		expect(lane.startNote ?? "").not.toContain("원격 호스트 전원 실패");
		h.close();
	});

	test("a host that dies between preflight and the branch list refuses as input, not a raw ssh error", async () => {
		const repo = makeRepo(repos);
		const remotes = remoteSeams(repo, (argv, head) => {
			if (argv.join(" ").includes("branch --list")) throw new VerifyUnavailableError("host unreachable: boom");
			return claimVerifyAnswer(argv, head);
		});
		const h = harness({ landMode: landMode("pr") }, remotes);
		const error = await h.manager
			.start({ title: "Demo task", cwd: repo, channel: CHANNEL, host: "node2" })
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(LaneInputError);
		expect((error as Error).message).toContain("호스트 node2에 닿지 않아 레인을 시작할 수 없습니다");
		expect(h.store.listLanes()).toHaveLength(0);
		expect(remotes.created).toHaveLength(0);
		h.close();
	});

	test("laneRemoteTargetOf gives a herdr host lane no ssh-omp target", () => {
		const row: LaneRow = {
			name: "lane-1",
			title: "t",
			threadRef: "discord/ch/1/t",
			originKey: "jabbu/work/lane-1",
			cwd: "/srv/work/repo",
			sessionDir: "/tmp/s",
			status: "working",
			history: [],
			meta: {
				startedAt: 1,
				lastProgressAt: 1,
				steerSeq: 0,
				host: "node2",
				remoteSessionDir: "/srv/jabbu/lanes/jabbu/work/1",
			},
			createdAt: 1,
			updatedAt: 1,
		};
		const hosts: Record<string, DispatchHostConfig> = { node2: { ssh: "node2", runtime: "herdr" } };
		expect(laneRemoteTargetOf(row, hosts)).toBeUndefined();
	});

	test("a failed start removes the host worktree through the plan's host ops", async () => {
		const repo = makeRepo(repos);
		// Only the remote HEAD read fails the start; the runner still answers the branch-namespace probes.
		const remotes = remoteSeams(repo, (argv, _head, gone) => {
			if (argv.join(" ").includes("refs/heads/lane/")) return { code: gone.value ? 1 : 0, stdout: "", stderr: "" };
			return argv.some((arg) => arg.includes("HEAD"))
				? { code: 1, stdout: "", stderr: "" }
				: claimVerifyAnswer(argv, { value: BASE });
		});
		const h = harness({ landMode: landMode("pr") }, remotes);
		await expect(h.manager.start({ title: "Demo task", cwd: repo, channel: CHANNEL, host: "node2" })).rejects.toThrow(
			"cannot read HEAD",
		);
		expect(remotes.created).toEqual([
			{ repo: REMOTE_REPO, worktree: remotes.worktree(FIRST_LANE_ID), branch: laneBranchOf(FIRST_LANE_ID) },
		]);
		expect(remotes.removed).toEqual(remotes.created);
		expect(h.store.listLanes()).toHaveLength(0);
		h.close();
	});

	test("claim verification runs through the host's git runner, not local git", async () => {
		const repo = makeRepo(repos);
		const remotes = remoteSeams(repo);
		const h = harness({ landMode: landMode("pr"), integrity: () => [] }, remotes);
		// An acceptance check runs on the host's ops, not as a local process.
		const lane = await h.manager.start({
			title: "Demo task",
			cwd: repo,
			channel: CHANNEL,
			host: "node2",
			acceptance: ['동작 [check: command ["bun","test"]]' as unknown as string],
		});
		remotes.head.value = SHA; // the lane reports work on top of the starting commit
		const reply = await h.manager.claimDone(lane.originKey, {
			repo: remotes.worktree(FIRST_LANE_ID),
			commit: "HEAD",
			summary: "s",
		});
		expect(reply).toContain("검증 통과");
		await h.settle();
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
		expect(remotes.checks.length).toBeGreaterThan(0);
		expect(remotes.checks[0]).toEqual(["bun", "test"]);
		// Every remote git call addressed the host checkout (worktree or its repository); none the local repository.
		expect(remotes.gitArgv.length).toBeGreaterThan(0);
		for (const argv of remotes.gitArgv) {
			if (argv[0] === "-C") expect(argv[1] === remotes.worktree(FIRST_LANE_ID) || argv[1] === REMOTE_REPO).toBe(true);
		}
		h.close();
	});

	test("discard removes the remote worktree and branch through the host ops", async () => {
		const repo = makeRepo(repos);
		const remotes = remoteSeams(repo);
		const h = harness({ landMode: landMode("pr"), integrity: () => [] }, remotes);
		const lane = await h.manager.start({ title: "Demo task", cwd: repo, channel: CHANNEL, host: "node2" });
		remotes.head.value = SHA;
		await h.manager.claimDone(lane.originKey, {
			repo: remotes.worktree(FIRST_LANE_ID),
			commit: "HEAD",
			summary: "s",
		});
		await h.settle();
		const outcome = await h.manager.discard(lane.name);
		if (!outcome.handled) console.log("DEBUG discard:", outcome.text);
		expect(outcome.handled).toBe(true);
		await h.settle();
		expect(remotes.removed).toEqual([
			{ repo: REMOTE_REPO, worktree: remotes.worktree(FIRST_LANE_ID), branch: laneBranchOf(FIRST_LANE_ID) },
		]);
		expect(remotes.sessionsRemoved).toEqual([`/srv/jabbu/lanes/jabbu/work/${lane.name}/e1`]);
		h.close();
	});

	test("laneHostPlan: explicit host skips the pool probe; the pool path carries reasons and a fallback proceed", async () => {
		const repo = makeRepo(repos);
		const pool: LaneRemoteLaneSeams["pool"] = () => ({
			dispatchPool: { laneOffload: true },
			lanes: { land: { "/jabbu/repo": { mode: "pr" } } },
		});
		const pick = async (): Promise<PickTaskHostResult> => ({
			kind: "refused",
			reasons: ["node2: unreachable"],
			candidates: [],
			fallback: { host: null, repo },
		});
		const seams: LaneRemoteLaneSeams = {
			dispatchHosts: () => hostsOf(repo),
			pool,
			pick,
			// r62 F6 probes the mapped path with `rev-parse --git-dir` at plan time: answer it like a checkout.
			git: () => async () => gitOk(".git\n"),
		};
		const explicit = await laneHostPlan("node2", repo, seams, landMode("pr"));
		expect(explicit.kind).toBe("remote");
		expect(explicit.repo("/anywhere")).toBe(REMOTE_REPO);
		expect(explicit.worktree("/anywhere", FIRST_LANE_ID)).toBe(`${REMOTE_REPO}-${FIRST_LANE_ID.toLowerCase()}`);
		expect(explicit.fields(FIRST_LANE_ID, "jabbu/work/demo-task").remoteSessionDir).toBe(
			"/srv/jabbu/lanes/jabbu/work/demo-task/e1",
		);

		const refused = await laneHostPlan(undefined, repo, seams, landMode("pr"));
		expect(refused.kind).toBe("pool-refused");
		expect(refused.reasons).toEqual(["node2: unreachable"]);
		expect(refused.proceed().host).toBeUndefined(); // the fallback host null is local

		const local = await laneHostPlan(undefined, repo, { dispatchHosts: () => hostsOf(repo), pool }, landMode("ff"));
		expect(local.kind).toBe("local"); // the non-pr repository falls back to local
	});

	test("remoteLaneLandOf fetches the branch into the temp ref, refuses a moved head, and cleans up", async () => {
		const fetched: string[][] = [];
		const tools = {
			git: async (argv: string[]) => {
				fetched.push(argv);
				return { code: 0, stdout: "", stderr: "" };
			},
		};
		const refShas = new Map<string, string>([[laneTempRefOf(FIRST_LANE_ID), SHA]]);
		const localGit: GitRunner = async (argv) => {
			const cmd = argv.join(" ");
			const ref = [...refShas.keys()].find((r) => cmd.includes(r));
			if (cmd.includes("rev-parse")) {
				const sha = ref === undefined ? "" : (refShas.get(ref) ?? "");
				return { code: sha === "" ? 1 : 0, stdout: sha, stderr: "" };
			}
			if (cmd.includes("update-ref -d") && ref !== undefined) refShas.delete(ref);
			return gitOk();
		};
		const lane = {
			name: "demo-task",
			meta: { host: "node2", remoteRepo: REMOTE_REPO, laneId: FIRST_LANE_ID },
		} as unknown as LaneRow;
		const at = { repo: "/jabbu/repo", worktree: `${REMOTE_REPO}-l-x`, branch: "lane/x", sha: SHA };
		const preserved: TaskHostOps[] = [];
		const cleanupOps = {
			headOf: async () => ({ sha: SHA, clean: true }),
			removeWorktree: async (input: { repo: string; worktree: string; branch: string }) => {
				removed.push(input);
			},
		} as unknown as TaskHostOps;
		const sshCalls: string[] = [];
		const run: ProcessRunner = async (argv) => {
			sshCalls.push(argv.join(" "));
			return { code: 0, stdout: "", timedOut: false };
		};
		const landed = await remoteLaneLandOf({
			seams: { dispatchHosts: () => hostsOf("/jabbu/repo"), ops: () => cleanupOps, run },
			prTools: tools as never,
			git: localGit,
			lane,
			at,
			preserve: async (ops) => {
				preserved.push(ops);
			},
			opening: true,
		});
		expect(landed?.worktree).toBeDefined();
		// The fetch addressed the local clone and pushed the host branch into the temporary ref.
		const fetchCmd = fetched[0]?.join(" ") ?? "";
		expect(fetchCmd).toContain("node2:/srv/work/repo");
		expect(fetchCmd).toContain(`refs/heads/lane/x:${laneTempRefOf(FIRST_LANE_ID)}`);

		// A remote head that moved off the claimed commit aborts the opening.
		refShas.set(laneTempRefOf(FIRST_LANE_ID), "9".repeat(40));
		await expect(
			remoteLaneLandOf({
				seams: { dispatchHosts: () => hostsOf("/jabbu/repo"), ops: () => ({}) as TaskHostOps },
				prTools: tools as never,
				git: localGit,
				lane,
				at: { ...at, sha: SHA },
				preserve: async () => {},
				opening: true,
			}),
		).rejects.toThrow("클레임 커밋");
		refShas.set(laneTempRefOf(FIRST_LANE_ID), SHA);

		// cleanUp keeps the recorded evidence first, drops the temp ref, then removes the host worktree.
		const removed: Array<{ repo: string; worktree: string; branch: string }> = [];
		const notes = await landed?.worktree.cleanUp();
		expect(preserved).toHaveLength(1);
		expect(removed).toHaveLength(0); // the removal runs over ssh now, not through ops.removeWorktree
		expect(sshCalls.some((line) => line.includes("'ls-files'"))).toBe(true);
		expect(
			sshCalls.some((line) => line.includes("'worktree'") && line.includes("'remove'") && line.includes(at.worktree)),
		).toBe(true);
		expect(sshCalls.some((line) => line.includes("'branch'") && line.includes("'-D'"))).toBe(true);
		expect(notes).toBeUndefined();
		expect(refShas.size).toBe(0); // the temporary ref is dropped

		// A worktree whose head no longer matches the claim is left for the owner, not deleted.
		const dirtyCalls: string[] = [];
		const dirty = remoteLaneWorktree({
			ops: {
				headOf: async () => ({ sha: "9".repeat(40), clean: true }),
				removeWorktree: async (input: { repo: string; worktree: string; branch: string }) => {
					removed.push(input);
				},
			} as unknown as TaskHostOps,
			run: fakeSshRun("", dirtyCalls),
			ssh: "node2",
			localRepo: at.repo,
			remoteRepo: REMOTE_REPO,
			worktree: at.worktree,
			branch: at.branch,
			laneId: FIRST_LANE_ID,
			sha: SHA,
			git: localGit,
			preserve: async () => {},
		});
		const dirtyNotes = await dirty.cleanUp();
		expect(dirtyNotes).toContain("지우지 않았습니다");
		expect(removed).toHaveLength(0);
		expect(dirtyCalls).toHaveLength(0); // the drift return runs before any removal step
	});

	test("r65 remote-primitives F6: a worktree whose HEAD cannot be read is left alone, like the local twin", async () => {
		const removed: Array<{ repo: string; worktree: string; branch: string }> = [];
		const dropped: string[] = [];
		const git: GitRunner = async (argv) => {
			if (argv.join(" ").includes("update-ref -d")) dropped.push(argv.join(" "));
			return gitOk();
		};
		let preserved = 0;
		const unreadable = remoteLaneWorktree({
			ops: {
				headOf: async () => {
					throw new Error("ssh: connect to host node2 port 22: Connection refused");
				},
				removeWorktree: async (input: { repo: string; worktree: string; branch: string }) => {
					removed.push(input);
				},
			} as unknown as TaskHostOps,
			run: fakeSshRun("", []),
			ssh: "node2",
			localRepo: "/jabbu/repo",
			remoteRepo: REMOTE_REPO,
			worktree: `${REMOTE_REPO}-l-x`,
			branch: "lane/x",
			laneId: FIRST_LANE_ID,
			sha: SHA,
			git,
			preserve: async () => {
				preserved += 1;
			},
		});
		const note = await unreadable.cleanUp();
		expect(note).toContain("HEAD를 읽지 못했습니다");
		expect(note).toContain("지우지 않았습니다");
		expect(note).toContain("손으로 지우세요");
		// r70 F3: preserve is attempted even when HEAD cannot be read — the real preserve never throws
		// (a dead host just records artifact_copy_failed per file), so the count only proves the attempt.
		expect(preserved).toBe(1);
		expect(removed).toHaveLength(0);
		expect(dropped).toHaveLength(1); // the temporary ref is still dropped
	});

	test("r70 F3: cleanUp preserves evidence when HEAD is unreadable for git-local reasons", async () => {
		const removed: Array<{ repo: string; worktree: string; branch: string }> = [];
		const dropped: string[] = [];
		const git: GitRunner = async (argv) => {
			if (argv.join(" ").includes("update-ref -d")) dropped.push(argv.join(" "));
			return gitOk();
		};
		const copied: string[] = [];
		const corruptHead = remoteLaneWorktree({
			ops: {
				headOf: async () => {
					throw new Error("cannot read HEAD of /srv/wt: git rev-parse HEAD failed");
				},
				removeWorktree: async (input: { repo: string; worktree: string; branch: string }) => {
					removed.push(input);
				},
			} as unknown as TaskHostOps,
			run: fakeSshRun("", []),
			ssh: "node2",
			localRepo: "/jabbu/repo",
			remoteRepo: REMOTE_REPO,
			worktree: `${REMOTE_REPO}-l-x`,
			branch: "lane/x",
			laneId: FIRST_LANE_ID,
			sha: SHA,
			git,
			preserve: async () => {
				copied.push("evidence.txt");
			},
		});
		const note = await corruptHead.cleanUp();
		expect(note).toContain("HEAD를 읽지 못했습니다");
		expect(note).toContain("지우지 않았습니다");
		expect(note).toContain("손으로 지우세요");
		expect(copied).toEqual(["evidence.txt"]);
		expect(removed).toHaveLength(0);
		expect(dropped).toHaveLength(1); // the temporary ref is still dropped
	});

	test("r68 F7: cleanUp preserves evidence before refusing a drifted worktree", async () => {
		let preserved = 0;
		const calls: string[] = [];
		const git: GitRunner = async () => gitOk();
		const drifted = remoteLaneWorktree({
			ops: { headOf: async () => ({ sha: "9".repeat(40), clean: true }) } as unknown as TaskHostOps,
			run: fakeSshRun("", calls),
			ssh: "node2",
			localRepo: "/jabbu/repo",
			remoteRepo: REMOTE_REPO,
			worktree: `${REMOTE_REPO}-l-x`,
			branch: "lane/x",
			laneId: FIRST_LANE_ID,
			sha: SHA,
			git,
			preserve: async () => {
				preserved += 1;
			},
		});
		const note = await drifted.cleanUp();
		expect(note).toContain("지우지 않았습니다");
		expect(preserved).toBe(1);
		expect(calls).toHaveLength(0); // the drift return runs before any removal step
	});

	test("r68 F2: cleanUp leaves a worktree holding kept ignored files, and removes one holding only rebuilt output", async () => {
		const git: GitRunner = async () => gitOk();
		const base = {
			ops: { headOf: async () => ({ sha: SHA, clean: true }) } as unknown as TaskHostOps,
			ssh: "node2",
			localRepo: "/jabbu/repo",
			remoteRepo: REMOTE_REPO,
			worktree: `${REMOTE_REPO}-l-x`,
			branch: "lane/x",
			laneId: FIRST_LANE_ID,
			sha: SHA,
			git,
			preserve: async () => {},
		};
		const keptCalls: string[] = [];
		const kept = remoteLaneWorktree({ ...base, run: fakeSshRun(".env\nnotes.txt\n", keptCalls) });
		const keptNote = await kept.cleanUp();
		expect(keptNote).toContain(".env");
		expect(keptNote).toContain("지우지 않았습니다");
		expect(keptCalls.some((line) => line.includes("'worktree'") && line.includes("'remove'"))).toBe(false);
		expect(keptCalls.some((line) => line.includes("'branch'") && line.includes("'-D'"))).toBe(false);

		const rebuiltCalls: string[] = [];
		const rebuilt = remoteLaneWorktree({ ...base, run: fakeSshRun("node_modules/pkg/index.js\n", rebuiltCalls) });
		expect(await rebuilt.cleanUp()).toBeUndefined();
		expect(rebuiltCalls.some((line) => line.includes("'worktree'") && line.includes("'remove'"))).toBe(true);
		expect(rebuiltCalls.some((line) => line.includes("'branch'") && line.includes("'-D'"))).toBe(true);
	});

	test("fetchLaneBranch rejects an ssh value that looks like an option and a failed fetch", async () => {
		const base = { remoteRepo: REMOTE_REPO, branch: "lane/x", laneId: FIRST_LANE_ID, git: async () => gitOk() };
		await expect(fetchLaneBranch({ ...base, localRepo: "/jabbu/repo", ssh: "--upload-pack=x" })).rejects.toThrow(
			"옵션처럼 보임",
		);
		await expect(
			fetchLaneBranch({
				...base,
				localRepo: "/jabbu/repo",
				ssh: "node2",
				tools: { git: async () => ({ code: 255, stdout: "", stderr: "ssh fail" }) } as never,
			}),
		).rejects.toThrow("fetch 실패");
	});
});
