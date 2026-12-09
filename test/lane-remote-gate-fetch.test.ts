// r66 remote-gate F5: a remote lane's review diff and local QA copy read the claim commit from the local clone,
// which never has it until the lane branch is fetched there — so both gates were inconclusive forever. The fetch
// (`fetchBranch`, built by `remoteGateFetchField` from `fetchLaneBranch`) runs before the review's `merge-base`
// and before the QA's `worktree add`; a local lane fetches nothing.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProcessRunner } from "../src/dispatch/process-runner";
import type { LaneRemoteLaneSeams } from "../src/lanes/manager-host";
import type { LaneManagerDeps } from "../src/lanes/manager-types";
import type { PrTools } from "../src/lanes/pr";
import { RemoteClaimMismatchError, remoteGateFetchField } from "../src/lanes/pr-land-remote";
import { type LaneQaDeps, runQa } from "../src/lanes/qa";
import { type GateSubject, type LaneReviewDeps, reviewSubject } from "../src/lanes/review";
import type { LaneRow } from "../src/lanes/status";
import type { GitResult, GitRunner } from "../src/lanes/verify";
import type { AutoLandPolicy } from "../src/tasks/auto-land-policy";
import type { TaskHostOps } from "../src/tasks/host";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { commitIn, makeRepo } from "./helpers/git-fixtures";
import { LANE_START, type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

const CHECK_A = 'a.txt가 있다 [check: command ["sh","-c","test -f a.txt"]]';
const SHA = "a".repeat(40);
const BASE = "b".repeat(40);
const LANE_ID = "L-20261207-01";
const BRANCH = `lane/${LANE_ID}`;

function remoteRow(repo: string, sha: string): LaneRow {
	return {
		name: "remote-demo",
		title: "remote-demo",
		threadRef: "C:remote-demo",
		originKey: "jabbu/work/remote-demo",
		cwd: "/tmp/demo",
		sessionDir: "/tmp/demo-sessions",
		status: "closed",
		history: [],
		createdAt: LANE_START,
		updatedAt: LANE_START,
		meta: {
			startedAt: LANE_START,
			lastProgressAt: LANE_START,
			steerSeq: 0,
			laneId: LANE_ID,
			repo,
			remoteRepo: "/remote/node2/repo",
			worktree: "/remote/node2/worktrees/L-20261207-01",
			branch: BRANCH,
			baseBranch: "main",
			host: "node2",
			sha,
		},
	};
}

function localRow(repo: string, sha: string): LaneRow {
	const row = remoteRow(repo, sha);
	return { ...row, meta: { ...row.meta, host: undefined, remoteRepo: undefined } };
}

const ok = (stdout = ""): GitResult => ({ code: 0, stdout, stderr: "" });
const fail = (): GitResult => ({ code: 1, stdout: "", stderr: "not here yet" });

describe("remoteGateFetchField (r66 F5)", () => {
	test("a local lane gets no fetch", () => {
		const field = remoteGateFetchField({} as LaneManagerDeps, undefined, localRow("/tmp/demo", SHA));
		expect(field.fetchBranch).toBeUndefined();
	});

	test("a remote lane's fetch runs fetchLaneBranch and checks the tip is the claim", async () => {
		const fetchArgv: string[][] = [];
		const prTools = {
			git: async (argv: string[]) => {
				fetchArgv.push(argv);
				return { code: 0, stdout: "", stderr: "" };
			},
			gh: async () => ({ code: 0, stdout: "", stderr: "" }),
		} as unknown as PrTools;
		const git: GitRunner = async (argv) => (argv.includes("rev-parse") ? ok(`${SHA}\n`) : fail());
		const seams: Pick<LaneRemoteLaneSeams, "dispatchHosts"> = {
			dispatchHosts: () => ({ node2: { ssh: "node2", runtime: "ssh-omp", laneSessionRoot: "/srv/jabbu/lanes" } }),
		};
		const deps = { remoteLane: seams, prTools } as unknown as LaneManagerDeps;
		const field = remoteGateFetchField(deps, git, remoteRow("/tmp/demo", SHA));
		await field.fetchBranch?.();
		expect(fetchArgv).toHaveLength(1);
		expect(fetchArgv[0]).toContain("node2:/remote/node2/repo");
		expect(fetchArgv[0]).toContain(`+refs/heads/${BRANCH}:refs/jabbu/lane/${LANE_ID}`);
	});

	test("a fetched tip that is not the claim rejects, and a host gone from dispatchHosts rejects", async () => {
		const prTools = {
			git: async () => ({ code: 0, stdout: "", stderr: "" }),
			gh: async () => ({ code: 0, stdout: "", stderr: "" }),
		} as unknown as PrTools;
		const moved: GitRunner = async () => ok(`${"c".repeat(40)}\n`);
		const seams: Pick<LaneRemoteLaneSeams, "dispatchHosts"> = {
			dispatchHosts: () => ({ node2: { ssh: "node2", runtime: "ssh-omp", laneSessionRoot: "/srv/jabbu/lanes" } }),
		};
		const deps = { remoteLane: seams, prTools } as unknown as LaneManagerDeps;
		const field = remoteGateFetchField(deps, moved, remoteRow("/tmp/demo", SHA));
		await expect(field.fetchBranch?.()).rejects.toThrow("클레임 커밋");
		const gone = remoteGateFetchField(
			{ remoteLane: { dispatchHosts: () => ({}) } } as unknown as LaneManagerDeps,
			moved,
			remoteRow("/tmp/demo", SHA),
		);
		await expect(gone.fetchBranch?.()).rejects.toThrow("설정을 읽을 수 없습니다");
	});
});

describe("the gates fetch before they read the local clone (r66 F5)", () => {
	test("review: merge-base fails until the fetch, then CLEAR", async () => {
		const dir = makeRepo([]);
		const sha = commitIn(dir, "a.txt");
		let fetched = false;
		const git: GitRunner = async (argv) => {
			if (argv.includes("merge-base") || argv.includes("diff")) return fetched ? ok("diff --git a/a.txt\n") : fail();
			if (argv.includes("rev-parse")) return ok(`${BASE}\n`);
			return fail();
		};
		const run: ProcessRunner = async () => ({
			code: 0,
			stdout: "좋다\nCONFIDENCE: 0.90\nVERDICT: CLEAR",
			stderr: "",
			timedOut: false,
		});
		const subject: GateSubject = {
			id: LANE_ID,
			title: "review",
			brief: "a.txt를 만든다",
			acceptance: [{ id: "AC-1", text: CHECK_A }],
			sha,
			baseBranch: "main",
			repo: dir,
			worktree: dir,
			claim: undefined,
			checks: [],
		};
		let fetchCalls = 0;
		const deps: LaneReviewDeps = {
			ompBin: "/bin/omp-fake",
			systemPromptAppendix: "FLOORS",
			reviewsDir: join(dir, "reviews"),
			headOf: async () => ({ sha, clean: true }),
			fetchBranch: async () => {
				fetchCalls += 1;
				fetched = true;
			},
			now: () => LANE_START,
			run,
			git,
		};
		const receipt = await reviewSubject({ subject, model: "test/reviewer", timeoutMs: 60_000 }, deps);
		expect(fetchCalls).toBe(1);
		expect(receipt.verdict).toBe("CLEAR");
		removeRepoAndWorktrees(dir);
	});

	test("review: a failing fetch is inconclusive with the reason, never a throw", async () => {
		const dir = makeRepo([]);
		const sha = commitIn(dir, "a.txt");
		const subject: GateSubject = {
			id: LANE_ID,
			title: "review",
			brief: "a.txt를 만든다",
			acceptance: [{ id: "AC-1", text: CHECK_A }],
			sha,
			baseBranch: "main",
			repo: dir,
			worktree: dir,
			claim: undefined,
			checks: [],
		};
		const deps: LaneReviewDeps = {
			ompBin: "/bin/omp-fake",
			systemPromptAppendix: "FLOORS",
			reviewsDir: join(dir, "reviews"),
			headOf: async () => ({ sha, clean: true }),
			fetchBranch: async () => {
				throw new Error("원격 브랜치 fetch 실패: ssh down");
			},
			now: () => LANE_START,
		};
		const receipt = await reviewSubject({ subject, model: "test/reviewer", timeoutMs: 60_000 }, deps);
		expect(receipt.verdict).toBe("inconclusive");
		expect(receipt.reason).toContain("fetch 실패");
		removeRepoAndWorktrees(dir);
	});

	test("review: a claim-mismatch fetch propagates instead of an inconclusive receipt (r70 F3)", async () => {
		const dir = makeRepo([]);
		const sha = commitIn(dir, "a.txt");
		const subject: GateSubject = {
			id: LANE_ID,
			title: "review",
			brief: "a.txt를 만든다",
			acceptance: [{ id: "AC-1", text: CHECK_A }],
			sha,
			baseBranch: "main",
			repo: dir,
			worktree: dir,
			claim: undefined,
			checks: [],
		};
		const deps: LaneReviewDeps = {
			ompBin: "/bin/omp-fake",
			systemPromptAppendix: "FLOORS",
			reviewsDir: join(dir, "reviews"),
			headOf: async () => ({ sha, clean: true }),
			fetchBranch: async () => {
				throw new RemoteClaimMismatchError("c".repeat(40), sha);
			},
			now: () => LANE_START,
		};
		await expect(reviewSubject({ subject, model: "test/reviewer", timeoutMs: 60_000 }, deps)).rejects.toBeInstanceOf(
			RemoteClaimMismatchError,
		);
		removeRepoAndWorktrees(dir);
	});

	test("QA: worktree add fails until the fetch, then PASS", async () => {
		const dir = makeRepo([]);
		const sha = commitIn(dir, "a.txt");
		const overlay = join(dir, "qa.omp.yml");
		writeFileSync(overlay, "modelRoles:\n  default: zai/qa\n");
		let fetched = false;
		const git: GitRunner = async (argv) => {
			if (argv.includes("worktree") && argv.includes("add")) return fetched ? ok("") : fail();
			if (argv.includes("rev-parse")) return ok(`${sha}\n`);
			return ok("");
		};
		const run: ProcessRunner = async () => ({
			code: 0,
			stdout: '{"verdict":"PASS","findings":[]}',
			stderr: "",
			timedOut: false,
		});
		const subject: GateSubject = {
			id: LANE_ID,
			title: "qa",
			brief: "a.txt를 만든다",
			acceptance: [{ id: "AC-1", text: CHECK_A }],
			sha,
			baseBranch: "main",
			repo: dir,
			worktree: dir,
			claim: undefined,
			checks: [],
		};
		const policy: AutoLandPolicy["qa"] & {} = { minRisk: "L3", overlay, model: "zai/qa", timeoutMs: 30_000 };
		let fetchCalls = 0;
		const deps: LaneQaDeps = {
			ompBin: "/bin/omp-fake",
			systemPromptAppendix: "FLOORS",
			worktreesDir: join(dir, "qa-worktrees"),
			overlaysDir: join(dir, "reviews"),
			now: () => LANE_START,
			fetchBranch: async () => {
				fetchCalls += 1;
				fetched = true;
			},
			run,
			git,
		};
		const receipt = await runQa({ subject, policy }, deps);
		expect(fetchCalls).toBe(1);
		expect(receipt.verdict).toBe("PASS");
		removeRepoAndWorktrees(dir);
	});

	test("QA: a claim-mismatch fetch propagates instead of an inconclusive receipt (r70 F3)", async () => {
		const dir = makeRepo([]);
		const sha = commitIn(dir, "a.txt");
		const overlay = join(dir, "qa.omp.yml");
		writeFileSync(overlay, "modelRoles:\n  default: zai/qa\n");
		const git: GitRunner = async (argv) => {
			if (argv.includes("rev-parse")) return ok(`${sha}\n`);
			return ok("");
		};
		const run: ProcessRunner = async () => ({
			code: 0,
			stdout: '{"verdict":"PASS","findings":[]}',
			stderr: "",
			timedOut: false,
		});
		const subject: GateSubject = {
			id: LANE_ID,
			title: "qa",
			brief: "a.txt를 만든다",
			acceptance: [{ id: "AC-1", text: CHECK_A }],
			sha,
			baseBranch: "main",
			repo: dir,
			worktree: dir,
			claim: undefined,
			checks: [],
		};
		const policy: AutoLandPolicy["qa"] & {} = { minRisk: "L3", overlay, model: "zai/qa", timeoutMs: 30_000 };
		const deps: LaneQaDeps = {
			ompBin: "/bin/omp-fake",
			systemPromptAppendix: "FLOORS",
			worktreesDir: join(dir, "qa-worktrees"),
			overlaysDir: join(dir, "reviews"),
			now: () => LANE_START,
			fetchBranch: async () => {
				throw new RemoteClaimMismatchError("c".repeat(40), sha);
			},
			run,
			git,
		};
		await expect(runQa({ subject, policy }, deps)).rejects.toBeInstanceOf(RemoteClaimMismatchError);
		removeRepoAndWorktrees(dir);
	});
});

describe("the manager fetches for a remote lane, never for a local one (r66 F5)", () => {
	let home: TestHome;
	let repos: string[];

	beforeEach(() => {
		home = makeHome("jabbu-lane-remote-gate-");
		repos = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	function harness(
		run: ProcessRunner,
		git: GitRunner,
		extra: {
			policy?: AutoLandPolicy;
			autoLandPolicy?: () => AutoLandPolicy;
			prTools?: PrTools;
			remoteLane?: LaneRemoteLaneSeams;
		} = {},
	): LaneHarness {
		const autoLandPolicy = extra.autoLandPolicy ?? (extra.policy === undefined ? undefined : () => extra.policy);
		return laneHarness(home.dir, {
			...(autoLandPolicy === undefined ? {} : { autoLandPolicy }),
			...(extra.prTools === undefined ? {} : { prTools: extra.prTools }),
			...(extra.remoteLane === undefined ? {} : { remoteLane: extra.remoteLane }),
			qaWorktreesDir: join(home.dir, "qa-worktrees"),
			reviewer: {
				ompBin: "/bin/omp-fake",
				systemPromptAppendix: "FLOORS",
				reviewsDir: join(home.dir, "reviews"),
				run,
				git,
			},
		});
	}

	/** Starts a lane, commits `a.txt` and claims it; the review/QA run during the settle that follows. */
	async function closeLane(h: LaneHarness, repo: string): Promise<{ lane: LaneRow; sha: string }> {
		const started = await h.manager.start({
			title: "review",
			cwd: repo,
			channel: CHANNEL,
			brief: "a.txt를 만든다",
			acceptance: [CHECK_A],
			risk: "L2",
		});
		await h.settle();
		const sha = commitIn(started.cwd, "a.txt");
		expect(
			await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "a.txt 추가" }),
		).toContain("검증 통과");
		return { lane: h.store.getLane(started.name) as LaneRow, sha };
	}

	test("review of a remote lane fetches its branch, then CLEAR", async () => {
		const repo = makeRepo(repos);
		let fetched = false;
		const fetchArgv: string[][] = [];
		const prTools = {
			git: async (argv: string[]) => {
				fetchArgv.push(argv);
				fetched = true;
				return { code: 0, stdout: "", stderr: "" };
			},
			gh: async () => ({ code: 0, stdout: "", stderr: "" }),
		} as unknown as PrTools;
		let claimSha = "";
		const git: GitRunner = async (argv) => {
			if (argv.includes("rev-parse") && argv.some((part) => part.startsWith("refs/jabbu/lane/")))
				return ok(`${claimSha}\n`);
			if (argv.includes("merge-base") || argv.includes("diff")) return fetched ? ok("diff --git a/a.txt\n") : fail();
			if (argv.includes("rev-parse")) return ok(`${BASE}\n`);
			return fail();
		};
		const run: ProcessRunner = async () => ({
			code: 0,
			stdout: "좋다\nCONFIDENCE: 0.90\nVERDICT: CLEAR",
			stderr: "",
			timedOut: false,
		});
		const ops = {
			headOf: async () => ({ sha: claimSha, clean: true }),
		} as unknown as TaskHostOps;
		const remoteLane: LaneRemoteLaneSeams = {
			dispatchHosts: () => ({ node2: { ssh: "node2", runtime: "ssh-omp", laneSessionRoot: "/srv/jabbu/lanes" } }),
			ops: () => ops,
		};
		let flipped = false;
		const policy: AutoLandPolicy = {
			repos: [repo],
			maxRisk: "L2",
			review: { model: "test/reviewer", timeoutMs: 60_000 },
		};
		const flippingPolicy = (): AutoLandPolicy => {
			if (!flipped) {
				flipped = true;
				for (const row of h.store.listLanes())
					h.store.patchLane(row.name, undefined, { host: "node2", remoteRepo: repo });
			}
			return policy;
		};
		const h = harness(run, git, { autoLandPolicy: flippingPolicy, prTools, remoteLane });
		const { lane, sha } = await closeLane(h, repo);
		claimSha = sha;
		await h.settle();
		const after = h.store.getLane(lane.name);
		expect(fetchArgv).toHaveLength(1);
		expect(fetchArgv[0]).toContain(`+refs/heads/${lane.meta.branch}:refs/jabbu/lane/${lane.meta.laneId}`);
		expect(after?.meta.review?.verdict).toBe("CLEAR");
		expect(after?.meta.review?.reason).toBeUndefined();
		h.close();
	});

	test("review of a remote lane with a moved tip reworks the lane instead of an inconclusive receipt (r70 F3)", async () => {
		const repo = makeRepo(repos);
		let fetched = false;
		const fetchArgv: string[][] = [];
		const prTools = {
			git: async (argv: string[]) => {
				fetchArgv.push(argv);
				fetched = true;
				return { code: 0, stdout: "", stderr: "" };
			},
			gh: async () => ({ code: 0, stdout: "", stderr: "" }),
		} as unknown as PrTools;
		let claimSha = "";
		const moved = "c".repeat(40);
		const git: GitRunner = async (argv) => {
			if (argv.includes("rev-parse") && argv.some((part) => part.startsWith("refs/jabbu/lane/")))
				return ok(`${moved}\n`);
			if (argv.includes("merge-base") || argv.includes("diff")) return fetched ? ok("diff --git a/a.txt\n") : fail();
			if (argv.includes("rev-parse")) return ok(`${BASE}\n`);
			return fail();
		};
		const run: ProcessRunner = async () => ({
			code: 0,
			stdout: "좋다\nCONFIDENCE: 0.90\nVERDICT: CLEAR",
			stderr: "",
			timedOut: false,
		});
		const ops = {
			headOf: async () => ({ sha: claimSha, clean: true }),
		} as unknown as TaskHostOps;
		const remoteLane: LaneRemoteLaneSeams = {
			dispatchHosts: () => ({ node2: { ssh: "node2", runtime: "ssh-omp", laneSessionRoot: "/srv/jabbu/lanes" } }),
			ops: () => ops,
		};
		let flipped = false;
		const policy: AutoLandPolicy = {
			repos: [repo],
			maxRisk: "L2",
			review: { model: "test/reviewer", timeoutMs: 60_000 },
		};
		const flippingPolicy = (): AutoLandPolicy => {
			if (!flipped) {
				flipped = true;
				for (const row of h.store.listLanes())
					h.store.patchLane(row.name, undefined, { host: "node2", remoteRepo: repo });
			}
			return policy;
		};
		const h = harness(run, git, { autoLandPolicy: flippingPolicy, prTools, remoteLane });
		const { lane, sha } = await closeLane(h, repo);
		claimSha = sha;
		await h.settle();
		const after = h.store.getLane(lane.name);
		expect(fetchArgv).toHaveLength(1);
		expect(after?.status).toBe("working");
		expect(after?.meta.review).toBeUndefined();
		expect(after?.meta.sha).toBeUndefined();
		expect(after?.history.some((event) => event.event === "pr_land_rework")).toBe(true);
		h.close();
	});

	test("QA of a remote lane with a moved tip reworks the lane (r70 F3)", async () => {
		const repo = makeRepo(repos);
		const overlay = join(repo, "qa.omp.yml");
		writeFileSync(overlay, "modelRoles:\n  default: zai/qa\n");
		const fetchArgv: string[][] = [];
		const prTools = {
			git: async (argv: string[]) => {
				fetchArgv.push(argv);
				return { code: 0, stdout: "", stderr: "" };
			},
			gh: async () => ({ code: 0, stdout: "", stderr: "" }),
		} as unknown as PrTools;
		let claimSha = "";
		const moved = "c".repeat(40);
		const git: GitRunner = async (argv) => {
			if (argv.includes("rev-parse") && argv.some((part) => part.startsWith("refs/jabbu/lane/")))
				return ok(`${moved}\n`);
			if (argv.includes("worktree") && argv.includes("add")) return fail();
			if (argv.includes("rev-parse")) return ok(`${BASE}\n`);
			return ok("");
		};
		const run: ProcessRunner = async () => ({
			code: 0,
			stdout: '{"verdict":"PASS","findings":[]}',
			stderr: "",
			timedOut: false,
		});
		const ops = {
			headOf: async () => ({ sha: claimSha, clean: true }),
		} as unknown as TaskHostOps;
		const remoteLane: LaneRemoteLaneSeams = {
			dispatchHosts: () => ({ node2: { ssh: "node2", runtime: "ssh-omp", laneSessionRoot: "/srv/jabbu/lanes" } }),
			ops: () => ops,
		};
		let flipped = false;
		const policy: AutoLandPolicy = {
			repos: [repo],
			maxRisk: "L2",
			qa: { minRisk: "L2", overlay, model: "zai/qa", timeoutMs: 30_000 },
		};
		const flippingPolicy = (): AutoLandPolicy => {
			if (!flipped) {
				flipped = true;
				for (const row of h.store.listLanes())
					h.store.patchLane(row.name, undefined, { host: "node2", remoteRepo: repo });
			}
			return policy;
		};
		const h = harness(run, git, { autoLandPolicy: flippingPolicy, prTools, remoteLane });
		const { lane, sha } = await closeLane(h, repo);
		claimSha = sha;
		await h.settle();
		const after = h.store.getLane(lane.name);
		expect(fetchArgv).toHaveLength(1);
		expect(after?.status).toBe("working");
		expect(after?.meta.qa).toBeUndefined();
		expect(after?.meta.sha).toBeUndefined();
		expect(after?.history.some((event) => event.event === "pr_land_rework")).toBe(true);
		h.close();
	});

	test("review of a local lane never fetches", async () => {
		const repo = makeRepo(repos);
		const fetchArgv: string[][] = [];
		const prTools = {
			git: async (argv: string[]) => {
				fetchArgv.push(argv);
				return { code: 0, stdout: "", stderr: "" };
			},
			gh: async () => ({ code: 0, stdout: "", stderr: "" }),
		} as unknown as PrTools;
		const git: GitRunner = async (argv) => {
			if (argv.includes("rev-parse")) return ok(`${BASE}\n`);
			return ok("diff --git a/a.txt\n");
		};
		const run: ProcessRunner = async () => ({
			code: 0,
			stdout: "좋다\nCONFIDENCE: 0.90\nVERDICT: CLEAR",
			stderr: "",
			timedOut: false,
		});
		const policy: AutoLandPolicy = {
			repos: [repo],
			maxRisk: "L2",
			review: { model: "test/reviewer", timeoutMs: 60_000 },
		};
		const h = harness(run, git, { policy, prTools });
		const { lane } = await closeLane(h, repo);
		await h.settle();
		expect(fetchArgv).toHaveLength(0);
		expect(h.store.getLane(lane.name)?.meta.review?.verdict).toBe("CLEAR");
		h.close();
	});
});
