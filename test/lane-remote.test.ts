// 원격 작업 레인 4단계(T-20261208-104) E2E: mock SSH(FakeOmpPeer spawn seam)로 원격 레인 세션을 구동해
// PR 착지·정리까지의 통합 흐름을 검증하고, 대시보드 pool-nodes의 호스트별 레인 워커 카운트·표시와
// `lanes attach`의 원격 수동 ssh 안내(로컬 attach 보존)를 확인한다. 원격 쪽은 fake host ops·git·pick·PR seams으로 대체한다.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lanesCommand } from "../src/cli/lanes";
import type { DispatchHostConfig } from "../src/config-dispatch-hosts";
import { openBotStore } from "../src/core/origin";
import { buildLanesSection } from "../src/dashboard/peer-work";
import { clearDispatchPoolCache, countLanesByHost, readDispatchPool } from "../src/dashboard/pool-nodes";
import { laneTraceInfo, readTraceLanes } from "../src/dashboard/trace-lanes";
import type { ProcessRunner } from "../src/dispatch/omp";
import type { LaneRemoteLaneSeams } from "../src/lanes/manager-host";
import type { LaneManagerDeps } from "../src/lanes/manager-types";
import type { ProcRunner } from "../src/lanes/pr";
import { PR_LAND_POLL_MS } from "../src/lanes/pr-land-steps";
import { laneRemoteTargetOf } from "../src/lanes/remote-lane-target";
import { type LaneMeta, type LaneRow, laneOriginKey } from "../src/lanes/status";
import { type GitResult, type GitRunner, SHA_PATTERN } from "../src/lanes/verify";
import { laneBranchOf } from "../src/lanes/worktree";
import { createLogger } from "../src/log";
import { FakeOmpDriver } from "../src/omp/fake-driver";
import { RpcOmpDriver } from "../src/omp/rpc-driver";
import { createSshRpcSpawn } from "../src/omp/ssh-rpc-spawn";
import type { RemoteHostProbe } from "../src/ops/remote-capacity";
import { redact } from "../src/redact";
import type { TaskHostOps } from "../src/tasks/host";
import type { PickTaskHostInput, PickTaskHostResult } from "../src/tasks/host-picker";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { FakeOmpPeer } from "./helpers/fake-omp-rpc";
import { makeRepo } from "./helpers/git-fixtures";
import { type LaneDriverFactory, type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { unquoteRemote } from "./helpers/ssh-words";

const REMOTE_REPO = "/srv/work/repo";
const HOST_ENTRY = {
	ssh: "node2",
	runtime: "ssh-omp",
	laneSessionRoot: "/srv/jabbu/lanes",
	repos: { "/jabbu/repo": REMOTE_REPO },
} as unknown as DispatchHostConfig;
function hostsOf(repo: string): Record<string, DispatchHostConfig> {
	return { node2: { ...HOST_ENTRY, repos: { [repo]: REMOTE_REPO } } };
}
const SHA = "b".repeat(40);
const BASE = "c".repeat(40);
const MERGED = "d".repeat(40);
const LOCAL_BASE = "e".repeat(40);
const FIRST_LANE_ID = "L-20270115-01";
const NOW = 1_800_000_000_000;

interface Remote {
	seams: LaneRemoteLaneSeams;
	created: Array<{ repo: string; worktree: string; branch: string }>;
	removed: Array<{ repo: string; worktree: string; branch: string }>;
	gitArgv: string[][];
	worktree(laneId: string): string;
	head: { value: string };
}

/** Fake remote host: worktree creation/removal is recorded, the git runner answers the claim-verify probes. */
function remoteSeams(repo: string): Remote {
	const created: Remote["created"] = [];
	const removed: Remote["removed"] = [];
	const gitArgv: string[][] = [];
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
		removeRecords: async () => undefined,
		commitOnTaskBranch: async () => "ok",
		commitDocs: async () => ({ ok: false, error: "read-only" }),
		writeFile: async () => ({ ok: false, error: "read-only" }),
		readFile: async () => ({ ok: true, value: undefined }),
		readBytes: async () => ({ ok: true, value: undefined }),
		readPlan: async () => ({ ok: true, value: undefined }),
		headOf: async () => ({ sha: head.value, clean: true }),
		branchDiff: async () => ({ ok: false, error: "read-only" }),
	} as unknown as TaskHostOps;
	const git: GitRunner = async (argv) => {
		gitArgv.push(argv);
		// A lane branch existence probe: the branch is gone once the fake removal ran.
		if (argv.join(" ").includes("refs/heads/lane/")) return { code: gone.value ? 1 : 0, stdout: "", stderr: "" };
		return claimVerifyAnswer(argv, head);
	};
	/**
	 * The ssh runner: the lane-start preflight's health script gets an "up" answer (omp/profile/cwd all fine); the
	 * lane cleanup's removals (`removeRemoteWorktree`) see an empty ignored listing, the worktree removal marks the
	 * worktree gone, and the branch deletion records the removed triple.
	 */
	let pendingWorktree: { repo: string; worktree: string } | undefined;
	const run: ProcessRunner = async (argv) => {
		const script = argv.at(-1) ?? "";
		if (script.includes("PROFILE"))
			return { code: 0, stdout: "OMP /bin/omp\nVER 1.0\nSDRUN ok\nCWD /srv/work/repo\nPROFILE ok\n", timedOut: false };
		const words = argv.map((word) => word.replace(/^'|'$/g, ""));
		if (words.includes("ls-files")) return { code: 0, stdout: "", timedOut: false };
		if (words.includes("worktree")) {
			pendingWorktree = { repo: words[words.indexOf("-C") + 1] ?? "", worktree: words.at(-2) ?? "" };
			gone.value = true;
			return { code: 0, stdout: "", timedOut: false };
		}
		if (words.includes("branch") && pendingWorktree !== undefined) {
			removed.push({ ...pendingWorktree, branch: words.at(-2) ?? "" });
			pendingWorktree = undefined;
		}
		return { code: 0, stdout: "", timedOut: false };
	};
	// The lane-start capacity probe: this host is idle (16GiB free, 100GiB disk, no workers).
	const probe = async (): Promise<RemoteHostProbe> => ({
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
	});
	return {
		seams: { dispatchHosts: () => hostsOf(repo), ops: () => ops, git: () => git, run, probe },
		created,
		removed,
		gitArgv,
		worktree: (laneId) => `${REMOTE_REPO}-${laneId.toLowerCase()}`,
		head,
	};
}

function gitOk(stdout = ""): GitResult {
	return { code: 0, stdout, stderr: "" };
}

/** Minimal git answers so a remote claim of `head.value` against `BASE` verifies as done. */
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

const okProc = (stdout: string) => ({ code: 0, stdout, stderr: "" });

type HarnessExtra = Omit<Partial<LaneManagerDeps>, "remoteLane"> & {
	remoteLane?: Pick<LaneRemoteLaneSeams, "pick" | "pool"> | undefined;
};

/** The live dispatch config a laneOffload start reads: lane offload on, the pr landing mapped for `repo`. */
function poolOf(repo: string): NonNullable<LaneRemoteLaneSeams["pool"]> {
	return () => ({ dispatchPool: { laneOffload: true }, lanes: { land: { [repo]: { mode: "pr" } } } });
}

function harness(extra: HarnessExtra, remotes: Remote, driver?: LaneDriverFactory): LaneHarness {
	return laneHarness(home.dir, {
		...extra,
		...(driver === undefined ? {} : { driver }),
		remoteLane: { ...remotes.seams, ...(extra.remoteLane ?? {}) },
	});
}

let home: TestHome;
let repos: string[] = [];

describe("remote lane 4단계 E2E", () => {
	beforeEach(() => {
		home = makeHome("jabbu-lane-remote4-");
		repos = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	test("(a) 원격 레인이 mock ssh 위에서 세션을 구동하고 PR 착지·원격 정리까지 간다", async () => {
		const repo = makeRepo(repos);
		const remotes = remoteSeams(repo);
		const peer = new FakeOmpPeer();
		const log = createLogger({ sink: () => {}, clock: { now: () => NOW }, redact });
		const prGh: string[][] = [];
		const prGit: string[][] = [];
		const merged = { value: false };
		const prTools = {
			git: (async (argv: string[]) => {
				prGit.push(argv);
				return okProc("");
			}) as ProcRunner,
			gh: (async (argv: string[]) => {
				prGh.push(argv);
				const cmd = argv.join(" ");
				if (cmd.includes("pr list")) return okProc("[]");
				if (cmd.includes("pr create")) return okProc("https://github.com/acme/widgets/pull/71\n");
				if (cmd.includes("check-runs"))
					return okProc(
						JSON.stringify({
							total_count: 1,
							check_runs: [
								{ id: 1, name: "test", status: "completed", conclusion: "success", head_sha: SHA, app: { id: 15368 } },
							],
						}),
					);
				if (cmd.includes("actions/runs")) return okProc(JSON.stringify({ total_count: 0, workflow_runs: [] }));
				if (cmd.includes("pr view"))
					return okProc(
						JSON.stringify(
							merged.value
								? { state: "MERGED", headRefOid: SHA, mergeCommit: { oid: MERGED }, title: "t", body: "" }
								: { state: "OPEN", headRefOid: SHA, mergeCommit: null, title: "t", body: "" },
						),
					);
				if (cmd.includes("pr merge")) {
					merged.value = true;
					return okProc("");
				}
				return okProc("");
			}) as ProcRunner,
		};
		const landingCalls: string[] = [];
		const landingGit: GitRunner = async (argv) => {
			const cmd = argv.join(" ");
			landingCalls.push(cmd);
			if (cmd.includes("remote.origin.url")) return gitOk("https://github.com/acme/widgets.git\n");
			if (cmd.includes("refs/jabbu/lane/")) return gitOk(`${SHA}\n`);
			if (cmd.includes("origin/main")) return gitOk(`${MERGED}\n`);
			if (cmd.includes("refs/heads/main")) return gitOk(`${LOCAL_BASE}\n`);
			if (cmd.includes("merge-base") || cmd.includes("update-ref") || cmd.includes("worktree list")) return gitOk();
			return gitOk();
		};
		const pick = async (_input: PickTaskHostInput): Promise<PickTaskHostResult> => ({
			kind: "picked",
			host: "node2",
			repo: REMOTE_REPO,
			reason: "auto",
			auto: true,
			candidates: [],
		});
		let h: LaneHarness | undefined;
		const driver: LaneDriverFactory = (origin, sessionDir) => {
			const target = laneRemoteTargetOf(h?.store.getLaneByOrigin(origin), hostsOf(repo));
			if (target === undefined) return new FakeOmpDriver({ sessionDir, holdTurns: true });
			return new RpcOmpDriver({
				ompExecutable: "omp",
				cwd: sessionDir,
				sessionDir: target.remoteSessionDir,
				env: { OMP_HOST_DRIVER: "jabbu-pocket" },
				hostTools: [],
				log,
				remoteHost: true,
				spawn: createSshRpcSpawn({
					sshTarget: target.sshTarget,
					remoteCwd: target.remoteCwd,
					remoteSessionDir: target.remoteSessionDir,
					spawnChild: peer.spawn,
					stopUnit: async () => {},
					log,
				}),
			});
		};
		h = harness(
			{
				landMode: async () => ({
					config: { mode: "pr", requiredChecks: ["test"] },
					denylistFile: join(home.dir, "denylist.txt"),
				}),
				integrity: () => [],
				prTools,
				prLandSeams: { git: landingGit, checkLeaks: async () => ({ ok: true }) },
				remoteLane: { pick, pool: poolOf(repo) },
			},
			remotes,
			driver,
		);
		const started = await h.manager.start({ title: "데모 작업", cwd: repo, channel: CHANNEL });
		const row = h.store.getLane(started.name);
		expect(row?.meta.host).toBe("node2");

		// The lane's first turn runs over the mock ssh transport: the child argv is the ssh script.
		const promptCommand = await peer.command((c) => c.type === "prompt");
		expect(peer.spawned.length).toBeGreaterThan(0);
		const spawnArgv = peer.spawned[0]?.argv ?? [];
		expect(spawnArgv[0]).toBe("ssh");
		expect(spawnArgv).toContain("node2");
		const script = unquoteRemote(spawnArgv[spawnArgv.length - 1] ?? "");
		expect(script).toContain(`cd '${remotes.worktree(row?.meta.laneId ?? FIRST_LANE_ID)}'`);
		expect(script).toContain("'--session-dir' '/srv/jabbu/lanes/jabbu/work/");
		peer.push({ type: "prompt_result", id: promptCommand.id, status: "completed", sessionSettled: true });
		await h.settle();

		// The worker claims done through the host's verification, the lane closes and lands as a PR.
		remotes.head.value = SHA;
		const reply = await h.manager.claimDone(started.originKey, {
			repo: remotes.worktree(FIRST_LANE_ID),
			commit: "HEAD",
			summary: "데모 요약",
		});
		expect(reply).toContain("검증 통과");
		await h.settle();
		await h.manager.requestLand(started.name, "owner");
		await h.settle();
		const opened = h.store.getLane(started.name);
		expect(opened?.meta.land?.state).toBe("pr-open");
		expect(prGh.some((argv) => argv.join(" ").includes("pr create"))).toBe(true);

		// The next poll merges the PR and cleans the host worktree through the host ops.
		h.advance(PR_LAND_POLL_MS + 1);
		await h.manager.tick();
		await h.settle();
		const landed = h.store.getLane(started.name);
		expect(landed?.meta.land?.state).toBe("landed");
		expect(remotes.removed).toEqual([
			{ repo: REMOTE_REPO, worktree: remotes.worktree(FIRST_LANE_ID), branch: laneBranchOf(FIRST_LANE_ID) },
		]);
		// The fetch addressed the host checkout over ssh (prTools.git); the temporary ref is gone again.
		expect(prGit.some((argv) => argv.join(" ").includes("node2:/srv/work/repo"))).toBe(true);
		expect(landingCalls.some((cmd) => cmd.includes("refs/jabbu/lane/"))).toBe(true);
		h.close();
	});

	test("(b) 풀 노드 워커 카운트와 레인 표시가 meta.host 기준으로 나뉜다", async () => {
		clearDispatchPoolCache();
		const db = dashboardDb();
		insertLaneRow(db, "remote-lane", {
			startedAt: NOW,
			lastProgressAt: NOW,
			steerSeq: 0,
			laneId: FIRST_LANE_ID,
			host: "node2",
		});
		insertLaneRow(db, "own-lane", { startedAt: NOW, lastProgressAt: NOW, steerSeq: 0, laneId: "L-20270115-02" });
		insertLaneRow(
			db,
			"paused-remote",
			{ startedAt: NOW, lastProgressAt: NOW, steerSeq: 0, laneId: "L-20270115-03", host: "node2" },
			"paused",
		);
		db.query(
			"INSERT INTO lanes (name, title, thread_ref, origin_key, cwd, session_dir, status, history, meta, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		).run(
			"corrupt-lane",
			"t",
			"c",
			laneOriginKey("corrupt-lane"),
			"/srv/work",
			"/srv/sessions",
			"working",
			"[]",
			JSON.stringify({ startedAt: NOW, lastProgressAt: NOW, steerSeq: 0, laneId: FIRST_LANE_ID, host: 123 }),
			NOW,
			NOW,
		);
		db.query("INSERT INTO tasks (task_id, host, status) VALUES (?, ?, ?)").run("T-1", null, "working");

		expect(countLanesByHost(db)).toEqual({ local: 1, byHost: { node2: 1 } });
		const run: ProcessRunner = async (cmd) => {
			const script = cmd.at(-1) ?? "";
			if (script.includes("--version"))
				return { ...okProc("OMP /bin/omp\nVER omp/3\nSDRUN ok\nCWD /srv/work\nPROFILE skip\n"), timedOut: false };
			return {
				...okProc(
					"MEM MemTotal: 1000000\nMEM MemAvailable: 500000\nLOAD 0.1\nCPUS 2\nDISK 1000 2000\nWORKERS 2\nSESSIONS 5\n",
				),
				timedOut: false,
			};
		};
		const section = await readDispatchPool(
			{ dispatchHosts: { node2: { ssh: "node2", runtime: "ssh-omp", pool: { enabled: true } } } },
			run,
			() => NOW,
			home.dir,
			db,
		);
		expect(section.ok).toBe(true);
		const nodes = section.ok ? section.nodes : [];
		const by = Object.fromEntries(nodes.map((n) => [n.host, n]));
		// 로컬 노드: 로컬 TASK 1 + 로컬 레인 1. node2: probe WORKERS 2 — TASK 1 + 원격 레인 1(프로브가 레인 단위까지
		// 세므로 대시보드는 원장 레인 수를 더하지 않는다 — 더하면 한 레인이 두 번 세진다).
		expect(by.local?.activeWorkers).toBe(2);
		expect(by.node2?.activeWorkers).toBe(2);
		expect(by.node2?.ompSessions).toBe(5);

		const lanes = buildLanesSection(db, { now: NOW, iso: (ms) => new Date(ms).toISOString() });
		const lanesByName = Object.fromEntries(lanes.items.map((lane) => [lane.name, lane]));
		expect(lanesByName["remote-lane"]?.host).toBe("node2");
		expect(lanesByName["own-lane"]?.host).toBeUndefined();

		// trace는 meta.host를 읽고(문자열만), 숫자 host 행도 리스트에 남고 host만 비워진다(r66 F4).
		const trace = readTraceLanes(db, 0, NOW + 1);
		const remoteLane = trace.lanes.find((lane) => lane.name === "remote-lane");
		const ownLane = trace.lanes.find((lane) => lane.name === "own-lane");
		const corruptLane = trace.lanes.find((lane) => lane.name === "corrupt-lane");
		expect(laneTraceInfo(remoteLane?.meta ?? { startedAt: 0, lastProgressAt: 0, steerSeq: 0 }).host).toBe("node2");
		expect(laneTraceInfo(ownLane?.meta ?? { startedAt: 0, lastProgressAt: 0, steerSeq: 0 }).host).toBeUndefined();
		expect(corruptLane).toBeDefined();
		expect(laneTraceInfo(corruptLane?.meta ?? { startedAt: 0, lastProgressAt: 0, steerSeq: 0 }).host).toBeUndefined();
		expect(trace.skipped).toBe(0);
		db.close();
	});

	test("(c) 원격 레인 attach는 수동 ssh 안내로 끝나고 로컬 attach는 데몬 경로를 유지한다", async () => {
		const configPath = join(home.dir, "config.json");
		const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
		writeFileSync(
			configPath,
			JSON.stringify({
				...config,
				dispatchHosts: {
					node2: { ssh: "worker@node2", runtime: "ssh-omp", laneSessionRoot: "/srv/jabbu/lanes" },
				},
			}),
			{ mode: 0o600 },
		);
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => NOW }, "Asia/Seoul");
		store.insertLane({
			name: "demo-task",
			title: "데모 작업",
			threadRef: "thread-1",
			originKey: laneOriginKey("demo-task"),
			cwd: `${REMOTE_REPO}-l-20270115-01`,
			sessionDir: "/srv/sessions",
			meta: remoteMeta(),
		});
		store.insertLane({
			name: "own-task",
			title: "로컬 작업",
			threadRef: "thread-2",
			originKey: laneOriginKey("own-task"),
			cwd: repoWorktree(),
			sessionDir: "/srv/sessions",
			meta: { startedAt: NOW, lastProgressAt: NOW, steerSeq: 0, laneId: FIRST_LANE_ID },
		});
		store.close();
		expect(existsSync(join(home.dir, "jabbu.sock"))).toBe(false);

		const lines: string[] = [];
		const code = await lanesCommand(["attach", "demo-task"], home.dir, { write: (line) => lines.push(line) });
		expect(code).toBe(0);
		const printed = lines.join("\n");
		expect(printed).toContain("node2");
		expect(printed).toContain("ssh -t worker@node2");
		expect(printed).toContain(
			`'cd ${REMOTE_REPO}-l-20270115-01 && omp --session-dir /srv/jabbu/lanes/jabbu/work/demo-task/e1 --continue'`,
		);

		// 로컬 레인은 기존 경로 그대로: 소켓이 없으면 데몬 부재 오류(안내 문구도 ssh 명령도 없음).
		const errors: string[] = [];
		const localCode = await lanesCommand(["attach", "own-task"], home.dir, { error: (line) => errors.push(line) });
		expect(localCode).toBe(1);
		const printedError = errors.join("\n");
		expect(printedError).toContain("the daemon is not running");
		expect(printedError).not.toContain("ssh -t");
	});

	test("(c2) 설정에 없는 호스트는 명령 없이 다시 등록하라고 알린다", async () => {
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => NOW }, "Asia/Seoul");
		store.insertLane({
			name: "demo-task",
			title: "데모 작업",
			threadRef: "thread-1",
			originKey: laneOriginKey("demo-task"),
			cwd: `${REMOTE_REPO}-l-20270115-01`,
			sessionDir: "/srv/sessions",
			meta: remoteMeta(),
		});
		store.close();
		const lines: string[] = [];
		const code = await lanesCommand(["attach", "demo-task"], home.dir, { write: (line) => lines.push(line) });
		expect(code).toBe(0);
		// The host key is not an ssh target: no guessed `ssh -t` command is printed, only the re-register note.
		expect(lines.join("\n")).toContain("다시 등록");
		expect(lines.join("\n")).not.toContain("ssh -t");
	});
});

/** A remote lane's LaneMeta: the fields a manager start records for `node2`. */
function remoteMeta(): LaneMeta {
	return {
		startedAt: NOW,
		lastProgressAt: NOW,
		steerSeq: 0,
		laneId: FIRST_LANE_ID,
		host: "node2",
		remoteRepo: REMOTE_REPO,
		remoteWorktree: `${REMOTE_REPO}-l-20270115-01`,
		remoteSessionDir: "/srv/jabbu/lanes/jabbu/work/demo-task/e1",
	};
}

const repoWorktree = (): string => "/jabbu/repo-l-20270115-01";

/** A minimal `lanes` row for the dashboard queries (no store, no origin rows needed). */
function insertLaneRow(db: Database, name: string, meta: LaneMeta, status = "working"): void {
	db.query(
		"INSERT INTO lanes (name, title, thread_ref, origin_key, cwd, session_dir, status, history, meta, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
	).run(
		name,
		"t",
		"c",
		laneOriginKey(name),
		"/srv/work",
		"/srv/sessions",
		status,
		"[]",
		JSON.stringify(meta),
		NOW,
		NOW,
	);
}

/** In-memory ledger with the columns the dashboard's lane/pool queries read. */
function dashboardDb(): Database {
	const db = new Database(":memory:");
	db.exec(`
		CREATE TABLE lanes (name TEXT PRIMARY KEY, title TEXT, thread_ref TEXT, origin_key TEXT, cwd TEXT, session_dir TEXT, status TEXT, history TEXT, meta TEXT, created_at INTEGER, updated_at INTEGER);
		CREATE TABLE tasks (task_id TEXT PRIMARY KEY, host TEXT, status TEXT);
		CREATE TABLE inbound (origin_key TEXT, state TEXT);`);
	return db;
}

describe("laneRemoteTargetOf memory limits", () => {
	/** A lane row on host node2 with a remote session dir; only the fields the target reads. */
	const lane = (): LaneRow =>
		({
			name: "L-20270115-01",
			cwd: "/srv/work/repo",
			meta: { host: "node2", remoteSessionDir: "/srv/jabbu/lanes/l-1", startedAt: NOW, lastProgressAt: NOW },
		}) as unknown as LaneRow;
	const hosts = (entry: Partial<DispatchHostConfig>): Record<string, DispatchHostConfig> => ({
		node2: { ssh: "node2", ...entry } as DispatchHostConfig,
	});

	test("pool-level limits bound the lane when the entry sets none (r68 F4)", () => {
		const target = laneRemoteTargetOf(lane(), hosts({ pool: { enabled: true, memoryHigh: "2G", memoryMax: "3G" } }));
		expect(target?.systemd?.memoryHigh).toBe("2G");
		expect(target?.systemd?.memoryMax).toBe("3G");
	});

	test("entry-level limits win over pool limits, per field", () => {
		const target = laneRemoteTargetOf(
			lane(),
			hosts({ memoryHigh: "1G", pool: { enabled: true, memoryHigh: "2G", memoryMax: "3G" } }),
		);
		expect(target?.systemd?.memoryHigh).toBe("1G");
		expect(target?.systemd?.memoryMax).toBe("3G");
	});

	test("no limits anywhere leaves the systemd unit without memory bounds", () => {
		const target = laneRemoteTargetOf(lane(), hosts({}));
		expect(target?.systemd?.unit).toBeDefined();
		expect(target?.systemd?.memoryHigh).toBeUndefined();
		expect(target?.systemd?.memoryMax).toBeUndefined();
	});
});
