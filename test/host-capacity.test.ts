import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { sampleHostPressure } from "../src/daemon/host-pressure";
import { DiscordChannel } from "../src/discord/channel";
import { LaneInputError } from "../src/lanes/manager-constants";
import type { LaneManagerDeps } from "../src/lanes/manager-types";
import { buildWorkStartTool } from "../src/lanes/tools";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import type { FreezeState } from "../src/ops/freeze";
import type { ApprovalResult } from "../src/safety/approval";
import { startTask, type TaskDispatchDeps } from "../src/tasks/dispatch";
import type { TaskHostOps, TaskResumeOps } from "../src/tasks/host";
import { TaskLedger } from "../src/tasks/ledger";
import type { WorkerTier } from "../src/tasks/worker-tier";
import type { CgroupMemory } from "../src/turn/cgroup-memory";
import {
	DISK_MIN_FREE_BYTES,
	diskHeadroom,
	diskLow,
	formatHeadroom,
	type HostLoadReader,
	hostPressure,
	IDLE_HOST_LOAD,
	type StatfsReader,
} from "../src/turn/host-resources";
import {
	DEFAULT_HOST_SESSION_CEILING,
	ompRpcSessions,
	ompRpcSessionsByHome,
	type ProcCmdlineReader,
	type SessionCeilingGate,
} from "../src/turn/host-sessions";
import { startCapacity } from "../src/turn/start-capacity";
import { CHANNEL, makeHome, OWNER, type TestHome } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { makeRepo } from "./helpers/git-fixtures";
import { type LaneHarness, type LaneHarnessExtra, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

// T-20261121-06: a start-time host-capacity gate over `startCapacity` — memory
// (host MemAvailable and the visible cgroup budgets) and disk refuse a new lane, reservation or [TASK] with the
// measured reason, the owner's explicit `force` passes, and a busy load only warns.
describe("host-capacity-start", () => {
	const GIB = 1024 ** 3;
	/** 2026-10-26 15:00 KST: the task id of this harness's first [TASK] reads `T-20261026-01`. */
	const NOW = Date.parse("2026-10-26T06:00:00Z");

	/** A cgroup budget `pct`% free on a `v2` hierarchy (only `freePct` feeds the gate). */
	const budget = (pct: number) => ({
		path: "/cg/app.slice",
		limitBytes: 1000,
		currentBytes: 1000 - Math.round(10 * pct),
		reclaimableBytes: 0,
		chargedFreePct: pct,
		freePct: pct,
	});

	/** The readers of one host whose cgroup `memory.high` budget is 5% free only while `tight.value` is true. */
	const tighteningHost = (tight: { value: boolean }): Partial<HostLoadReader> => ({
		loadavg: () => [0, 0, 0],
		cpuCount: () => 4,
		meminfo: () => "MemTotal:       1000 kB\nMemAvailable:   500 kB\n",
		cgroup: (): CgroupMemory | undefined =>
			tight.value ? { version: 2, hard: budget(60), high: budget(5), incomplete: false } : undefined,
	});

	/** A fake /proc with exactly one running omp RPC session (T-20261122-07's ceiling gate input). */
	const oneSession: ProcCmdlineReader = () => [["omp", "--mode", "rpc", "--no-title"]];

	let home: TestHome;
	let repos: string[];

	beforeEach(() => {
		home = makeHome("jabbu-hostcap-home-");
		repos = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	/** Lane worktree directories beside `repo` (none when nothing was created). */
	const siblingWorktrees = (repo: string): string[] =>
		readdirSync(dirname(repo)).filter((entry) => entry.startsWith(`${basename(repo)}-l-`));

	describe("lane start capacity", () => {
		test("a tight cgroup budget refuses with the measured reason before anything is created", async () => {
			const repo = makeRepo(repos);
			const tight = { value: true };
			const h = laneHarness(home.dir, { hostLoad: tighteningHost(tight) });
			const refused = await h.manager
				.start({ title: "mem lane", cwd: repo, channel: CHANNEL })
				.catch((error: unknown) => error);
			expect(refused).toBeInstanceOf(LaneInputError);
			expect(String((refused as Error).message)).toBe("시작 거부: cgroup v2 high 여유 5.0% (기준 10%)");
			expect(h.store.listLanes()).toHaveLength(0);
			expect(h.transport.posts()).toEqual([]);
			expect(siblingWorktrees(repo)).toEqual([]);
			expect(h.logs.some((line) => line.includes("lane_start_refused_capacity"))).toBe(true);
			h.close();
		});

		test("a low disk on the lane's repository refuses the same way", async () => {
			const repo = makeRepo(repos);
			const statfs: StatfsReader = () => ({ bavail: 4n, blocks: 100n, bsize: 1073741824n });
			const h = laneHarness(home.dir, { statfs });
			const refused = await h.manager
				.start({ title: "disk lane", cwd: repo, channel: CHANNEL })
				.catch((error: unknown) => error);
			expect(refused).toBeInstanceOf(LaneInputError);
			expect(String((refused as Error).message)).toBe(
				`시작 거부: 디스크 여유 부족 (${repo} free_gib=4.0 pct=4, 기준 5GiB·10%)`,
			);
			expect(h.store.listLanes()).toHaveLength(0);
			expect(siblingWorktrees(repo)).toEqual([]);
			h.close();
		});

		test("the owner's explicit force passes the refusal", async () => {
			const repo = makeRepo(repos);
			const tight = { value: true };
			// The harness models an owner-confirmed force: the start passes its card.
			const h = laneHarness(home.dir, { hostLoad: tighteningHost(tight), requestApproval: async () => "approved" });
			const lane = await h.manager.start({
				title: "forced lane",
				cwd: repo,
				channel: CHANNEL,
				parentOrigin: "discord/dm/1",
				force: true,
			});
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).toBe("working");
			expect(h.logs.some((line) => line.includes("lane_start_forced"))).toBe(true);
			h.close();
		});

		test("a busy load never refuses: the start note only warns", async () => {
			const repo = makeRepo(repos);
			const h = laneHarness(home.dir, {
				hostLoad: {
					loadavg: () => [9, 9, 5],
					cpuCount: () => 4,
					meminfo: () => "MemTotal:       1000 kB\nMemAvailable:   500 kB\n",
					cgroup: () => undefined,
				},
			});
			const lane = await h.manager.start({ title: "busy lane", cwd: repo, channel: CHANNEL });
			await h.settle();
			expect(lane.startNote).toBe("주의: 호스트 부하 높음 (load15 5.0, 코어 4) — 시작은 계속합니다");
			h.close();
		});

		test("the work-start tool adds the force hint to the refusal and starts on force", async () => {
			const repo = makeRepo(repos);
			const tight = { value: true };
			// The force start passes its owner card (see the test above).
			const h = laneHarness(home.dir, { hostLoad: tighteningHost(tight), requestApproval: async () => "approved" });
			const tool = buildWorkStartTool(h.manager, CHANNEL, `discord/ch/${CHANNEL}`);
			const signal = new AbortController().signal;
			const refused = await tool.execute({ title: "via tool", cwd: repo }, { signal }).catch((e: unknown) => e);
			expect(refused).toBeInstanceOf(LaneInputError);
			expect(String((refused as Error).message)).toBe(
				"시작 거부: cgroup v2 high 여유 5.0% (기준 10%) — 오너가 강행한다고 명시하면 force: true로 다시 시작하세요",
			);
			const reply = await tool.execute({ title: "via tool", cwd: repo, force: true }, { signal });
			expect(reply).toContain("lane via-tool started");
			await h.settle();
			h.close();
		});
	});

	describe("reservation start held by capacity", () => {
		let h: LaneHarness;
		let repo: string;
		const tight = { value: true };

		beforeEach(() => {
			repo = makeRepo(repos);
			h = laneHarness(home.dir, { hostLoad: tighteningHost(tight) });
			tight.value = true;
		});

		afterEach(() => h.close());

		/** Puts the lane through claim and landing in the registry (what a landing leaves in `meta.land`). */
		const land = (name: string): void => {
			h.store.transitionLane(name, "done-claimed", { event: "claimed" });
			h.store.transitionLane(name, "closed", { event: "landed" }, { land: { state: "landed", attempts: 0 } });
		};

		test("a held ▶ stays ready with the reason and starts once the host has room", async () => {
			tight.value = false;
			const first = await h.manager.start({ title: "first", cwd: repo, channel: CHANNEL });
			await h.settle();
			// Reserving is never capacity-checked: nothing starts yet.
			tight.value = true;
			const reservation = await h.manager.reserve({
				args: { title: "next step", cwd: repo, channel: CHANNEL },
				after: ["first"],
				originKey: "discord/dm/1",
				threadRef: first.threadRef,
			});
			land("first");
			await h.manager.tick();
			await h.settle();
			expect(h.store.getLaneReservation(reservation.id)?.state).toBe("ready");

			// ▶ while tight: refused with the reason, the reservation stays ready.
			const held = await h.manager.startReservation(reservation.id);
			expect(held.handled).toBeFalse();
			expect(held.text).toContain("시작하지 못했습니다");
			expect(held.text).toContain("시작 거부: cgroup v2 high 여유 5.0% (기준 10%)");
			expect(h.store.getLaneReservation(reservation.id)?.state).toBe("ready");
			expect(h.store.listLanes().map((lane) => lane.name)).toEqual(["first"]);

			// The same ▶ once the host has room starts the lane.
			tight.value = false;
			const outcome = await h.manager.startReservation(reservation.id);
			await h.settle();
			expect(outcome.handled).toBeTrue();
			expect(h.store.getLaneReservation(reservation.id)?.state).toBe("started");
		});
	});

	describe("[TASK] dispatch capacity", () => {
		const SPEC = {
			title: "로그 회전",
			risk: "L2" as const,
			goal: "로그 회전을 넣는다",
			scope: ["src/log.ts"],
			exclusions: ["배포"],
			acceptance: ["회전 테스트가 통과한다"],
			repo: "/r/repo",
		};
		const WORKER: WorkerTier = { tier: "low", tierReason: "시작", model: null };

		/** `startTask` deps over an in-memory ledger, a fake host, a fake herdr runner and the given host readers. */
		function taskHarness(
			hostLoad: Partial<HostLoadReader>,
			hostSessions?: SessionCeilingGate,
			overrides?: {
				headOf?: TaskHostOps["headOf"];
				removeWorktree?: TaskHostOps["removeWorktree"];
			},
		): {
			deps: TaskDispatchDeps;
			ledger: TaskLedger;
			opsCalls: string[];
			herdr: string[][];
			logs: string[];
		} {
			const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
				timezone: "Asia/Seoul",
				clock: { now: () => NOW },
			});
			const transport = new FakeDiscordTransport();
			const logs: string[] = [];
			const opsCalls: string[] = [];
			const herdr: string[][] = [];
			const agents = new Set<string>();
			const ops: TaskHostOps & TaskResumeOps = {
				pathExists: async (path) => {
					opsCalls.push(`exists ${path}`);
					return { ok: true, value: false };
				},
				createWorktree: async (input) => {
					opsCalls.push(`worktree ${input.branch}`);
					return { ok: true, value: null };
				},
				removeWorktree: async (input) => {
					if (overrides?.removeWorktree !== undefined) return overrides.removeWorktree(input);
					opsCalls.push(`remove ${input.branch}`);
				},
				writeFile: async (path) => {
					opsCalls.push(`write ${path}`);
					return { ok: true, value: null };
				},
				readFile: async () => ({ ok: true, value: undefined }),
				readBytes: async () => ({ ok: true, value: undefined }),
				readPlan: async () => ({ ok: true, value: undefined }),
				removeRecords: async () => {},
				commitOnTaskBranch: async () => {
					throw new Error("not used by a start");
				},
				branchDiff: async () => ({ ok: true, value: "" }),
				progressLag: async () => {
					throw new Error("not used by a start");
				},
				commitDocs: async (input) => {
					opsCalls.push(`commit ${input.taskId}`);
					return { ok: true, value: "abc1234" };
				},
				runCheck: async () => {
					throw new Error("not used by a start");
				},
				// A start stores the new worktree's HEAD as the row's base.
				headOf: async (worktree) =>
					overrides?.headOf !== undefined ? overrides.headOf(worktree) : { sha: "e".repeat(40), clean: true },
			};
			const run: ProcessRunner = async (cmd) => {
				herdr.push(cmd);
				const ok = (stdout = "{}") => ({ code: 0, stdout, timedOut: false });
				if (cmd[1] === "agent" && cmd[2] === "list")
					return ok(JSON.stringify({ result: { agents: [...agents].map((name) => ({ name })) } }));
				if (cmd[1] === "workspace" && cmd[2] === "list") return ok(JSON.stringify({ result: { workspaces: [] } }));
				if ((cmd[1] === "workspace" || cmd[1] === "tab") && cmd[2] === "create")
					return ok(
						JSON.stringify({
							result: { workspace: { workspace_id: "W1" }, tab: { tab_id: "T1" }, root_pane: { pane_id: "P1" } },
						}),
					);
				if (cmd[1] === "agent" && cmd[2] === "start") agents.add(cmd[3] as string);
				return ok();
			};
			const deps: TaskDispatchDeps = {
				ledger,
				originKey: "discord/ch/111111111111111111/t/222222222222222222",
				threadRef: () => "111111111111111111:222222222222222222",
				rootText: () => "[TASK] L2 로그 회전\n목표: 회전",
				channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
				now: () => NOW,
				timezone: "Asia/Seoul",
				workspaceDir: "/ws",
				secretsDir: "/secrets",
				hostOps: () => ops,
				diskHeadroom: (path) => ({ path, freeBytes: 80 * GIB, totalBytes: 100 * GIB }),
				hostLoad,
				...(hostSessions === undefined ? {} : { hostSessions }),
				run,
				// The harness models an owner-confirmed force: the force test's start passes its card.
				confirmForce: async () => true,
				recordPrompt: () => undefined,
				log: {
					info: (event, fields) => logs.push(JSON.stringify({ event, fields })),
					warn: (event, fields) => logs.push(JSON.stringify({ event, fields })),
				},
			};
			return { deps, ledger, opsCalls, herdr, logs };
		}

		test("a tight host refuses before anything is registered, created or started", async () => {
			const { deps, ledger, opsCalls, herdr } = taskHarness(tighteningHost({ value: true }));
			const out = await startTask(deps, { spec: SPEC, task: "회전을 구현해", host: null, worker: WORKER });
			expect(out).toBe("시작 거부: cgroup v2 high 여유 5.0% (기준 10%)");
			expect(ledger.list()).toEqual([]);
			expect([opsCalls, herdr]).toEqual([[], []]);
		});

		test("the owner's explicit force registers and starts the task", async () => {
			const { deps, ledger } = taskHarness(tighteningHost({ value: true }));
			const out = await startTask(deps, {
				spec: SPEC,
				task: "회전을 구현해",
				host: null,
				worker: WORKER,
				force: true,
			});
			expect(out).toContain("T-20261026-01 등록·시작했습니다");
			expect(ledger.require("T-20261026-01").status).toBe("working");
		});

		test("a failed worktree cleanup is logged and named instead of claiming the rollback", async () => {
			let cleaned: string | undefined;
			const { deps, logs } = taskHarness(tighteningHost({ value: false }), undefined, {
				headOf: async () => {
					throw new Error("head boom");
				},
				removeWorktree: async (input) => {
					cleaned = input.worktree;
					throw new Error("worktree locked");
				},
			});
			const out = await startTask(deps, { spec: SPEC, task: "회전을 구현해", host: null, worker: WORKER });
			expect(out).toContain("head boom");
			expect(out).not.toContain("등록을 되돌렸습니다");
			expect(out).toContain("워크트리 정리 실패");
			expect(out).toContain("worktree locked");
			expect(cleaned).toBeDefined();
			expect(out).toContain(cleaned ?? "");
			expect(out).toContain("남아 있을 수 있습니다");
			expect(logs.some((line) => line.includes("task_worktree_cleanup_failed"))).toBe(true);
		});

		test("a host omp session at its ceiling refuses before anything is registered", async () => {
			const { deps, ledger, opsCalls, herdr } = taskHarness(tighteningHost({ value: false }), {
				ceiling: 1,
				list: oneSession,
			});
			const out = await startTask(deps, { spec: SPEC, task: "회전을 구현해", host: null, worker: WORKER });
			expect(out).toBe("시작 거부: 호스트 omp 세션 1개 (상한 1)");
			expect(ledger.list()).toEqual([]);
			expect([opsCalls, herdr]).toEqual([[], []]);
		});
	});

	describe("host-wide omp session ceiling", () => {
		// T-20261122-07: the /proc session count the ceiling gate judges reaches the
		// lane and [TASK] starts as the same refusal line, and the owner's `force` passes it like the other floors.

		test("a lane start refuses with the session reason and force passes", async () => {
			const repo = makeRepo(repos);
			const h = laneHarness(home.dir, {
				hostSessions: { ceiling: 1, list: oneSession },
				// The force start passes its owner card (see the cgroup test above).
				requestApproval: async () => "approved",
			});
			const refused = await h.manager
				.start({ title: "session lane", cwd: repo, channel: CHANNEL })
				.catch((error: unknown) => error);
			expect(refused).toBeInstanceOf(LaneInputError);
			expect(String((refused as Error).message)).toBe("시작 거부: 호스트 omp 세션 1개 (상한 1)");
			expect(h.store.listLanes()).toHaveLength(0);
			expect(siblingWorktrees(repo)).toEqual([]);
			expect(h.logs.some((line) => line.includes("lane_start_refused_capacity"))).toBe(true);

			const lane = await h.manager.start({
				title: "forced session lane",
				cwd: repo,
				channel: CHANNEL,
				parentOrigin: "discord/dm/1",
				force: true,
			});
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).toBe("working");
			h.close();
		});
	});

	describe("force:true capacity override asks the owner on a card", () => {
		type ForceAsk = Parameters<NonNullable<LaneManagerDeps["requestApproval"]>>[0];

		/** A tight-host harness whose force card answers `answer`; `onAsk` runs before the answer lands. */
		const forceHarness = (
			answer: ApprovalResult,
			onAsk?: () => void,
			extra: LaneHarnessExtra = {},
		): { h: LaneHarness; asks: ForceAsk[] } => {
			const tight = { value: true };
			const asks: ForceAsk[] = [];
			const h = laneHarness(home.dir, {
				hostLoad: tighteningHost(tight),
				...extra,
				requestApproval: async (request) => {
					asks.push(request);
					onAsk?.();
					return answer;
				},
			});
			return { h, asks };
		};

		const forcedStart = (h: LaneHarness, repo: string) =>
			h.manager.start({ title: "forced lane", cwd: repo, channel: CHANNEL, parentOrigin: "discord/dm/1", force: true });

		test("an approved force card starts past a cgroup refusal with the measured numbers", async () => {
			const repo = makeRepo(repos);
			const { h, asks } = forceHarness("approved");
			const lane = await forcedStart(h, repo);
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).toBe("working");
			expect(asks).toHaveLength(1);
			expect(asks[0]?.channel).toBe(CHANNEL);
			expect(asks[0]?.summary).toContain("강행");
			expect(asks[0]?.detail.action).toContain("cgroup v2 high 여유 5.0% (기준 10%)");
			expect(asks[0]?.origin.originKey).toBe("discord/dm/1");
			expect(h.logs.some((line) => line.includes("lane_start_forced"))).toBe(true);
			h.close();
		});

		test("a denied force card refuses the start and creates nothing", async () => {
			const repo = makeRepo(repos);
			const { h, asks } = forceHarness("denied");
			const refused = await forcedStart(h, repo).catch((error: unknown) => error);
			expect(refused).toBeInstanceOf(LaneInputError);
			expect(String((refused as Error).message)).toBe("시작 거부: cgroup v2 high 여유 5.0% (기준 10%)");
			expect(asks).toHaveLength(1);
			expect(h.store.listLanes()).toHaveLength(0);
			expect(siblingWorktrees(repo)).toEqual([]);
			expect(h.logs.some((line) => line.includes("lane_start_forced"))).toBe(false);
			h.close();
		});

		test("force:true with no approver refuses the start", async () => {
			const repo = makeRepo(repos);
			const tight = { value: true };
			const h = laneHarness(home.dir, { hostLoad: tighteningHost(tight) });
			const refused = await forcedStart(h, repo).catch((error: unknown) => error);
			expect(refused).toBeInstanceOf(LaneInputError);
			expect(String((refused as Error).message)).toBe("시작 거부: cgroup v2 high 여유 5.0% (기준 10%)");
			expect(h.store.listLanes()).toHaveLength(0);
			expect(siblingWorktrees(repo)).toEqual([]);
			h.close();
		});

		test("a free-text reply to the force card is not approval", async () => {
			const repo = makeRepo(repos);
			const { h, asks } = forceHarness({ replied: "강행해" });
			const refused = await forcedStart(h, repo).catch((error: unknown) => error);
			expect(refused).toBeInstanceOf(LaneInputError);
			expect(String((refused as Error).message)).toBe("시작 거부: cgroup v2 high 여유 5.0% (기준 10%)");
			expect(asks).toHaveLength(1);
			expect(h.store.listLanes()).toHaveLength(0);
			expect(siblingWorktrees(repo)).toEqual([]);
			h.close();
		});

		test("freeze after the card refuses the start", async () => {
			const repo = makeRepo(repos);
			let frozen: FreezeState | undefined;
			const { h, asks } = forceHarness(
				"approved",
				() => {
					frozen = { since: "2026-11-27T00:00:00.000Z", reason: "maintenance", by: "cli" };
				},
				{ frozen: () => frozen },
			);
			const refused = await forcedStart(h, repo).catch((error: unknown) => error);
			expect(refused).toBeInstanceOf(LaneInputError);
			expect(String((refused as Error).message)).toContain("동결 중입니다");
			expect(asks).toHaveLength(1);
			expect(h.store.listLanes()).toHaveLength(0);
			expect(siblingWorktrees(repo)).toEqual([]);
			h.close();
		});
	});
});

// T-20261122-07: the host-wide omp RPC session ceiling — the /proc argv count
// takes direct and bun-spawned omp sessions (`--mode rpc`·`rpc-ui`) only, a start refuses at or above the ceiling,
// 0 turns the gate off, and an unreadable process table warns instead of refusing.
/** A fake /proc: two real omp RPC sessions (one direct, one bun-spawned) and five that must not count. */
const HOST: readonly (readonly string[])[] = [
	["omp", "--mode", "rpc", "--no-title"], // direct omp RPC session
	["bun", "/home/me/.bun/bin/omp", "--mode", "rpc-ui", "--no-title"], // bun-spawned rpc-ui session
	["omp", "-p", "요약해 줘"], // a simple omp run, no rpc mode
	["agy", "--mode", "rpc"], // another program with the same flag
	["bun", "src/daemon/run.ts"], // the bot's own daemon
	["sh", "-c", "omp --mode rpc"], // a shell whose one argv word is the whole command text
	["systemd", "--user"], // unrelated
];
const hostList: ProcCmdlineReader = () => HOST;

describe("ompRpcSessions", () => {
	test("counts direct and bun-spawned omp rpc·rpc-ui sessions and nothing else", () => {
		expect(ompRpcSessions(hostList)).toBe(2);
	});

	test("a process table that cannot be listed reads as unknown", () => {
		expect(ompRpcSessions(() => undefined)).toBeUndefined();
	});
});

describe("ompRpcSessionsByHome", () => {
	const installs = [
		{ name: "송박", home: "/home/u/.jabbu" },
		{ name: "뚱기", home: "/home/u/.jabbu-ttungi" },
	];
	const list: ProcCmdlineReader = () => [
		["omp", "--mode", "rpc", "--session-dir", "/home/u/.jabbu/workspace/sessions/x/e1"],
		["bun", "/home/u/.bun/bin/omp", "--mode", "rpc-ui", "--session-dir", "/home/u/.jabbu-ttungi/workspace/s/y"],
		["omp", "--mode", "rpc", "--session-dir=/home/u/.jabbu-ttungi/workspace/s/z"],
		["omp", "-p", "요약", "--session-dir", "/home/u/.jabbu/workspace/s/w"], // no rpc mode: not a session
		["omp", "--mode", "rpc", "--session-dir", "/home/other/s/e"], // under no install home
		["omp", "--mode", "rpc", "--session-dir", "/home/u2/s/e"], // not a path-component prefix
		["omp", "--mode", "rpc"], // no --session-dir
	];

	test("counts each install's omp rpc sessions by --session-dir under its home", () => {
		expect(ompRpcSessionsByHome(installs, list)).toEqual([
			{ name: "송박", count: 1 },
			{ name: "뚱기", count: 2 },
		]);
	});

	test("a nested home keeps the longest matching home", () => {
		const nested = [
			{ name: "송박", home: "/home/u" },
			{ name: "뚱기", home: "/home/u/.jabbu-ttungi" },
		];
		const sessions: ProcCmdlineReader = () => [
			["omp", "--mode", "rpc", "--session-dir", "/home/u/.jabbu-ttungi/s/e"], // under both: 뚱기 wins
			["omp", "--mode", "rpc", "--session-dir", "/home/u/workspace/s/e"], // 송박 only
		];
		expect(ompRpcSessionsByHome(nested, sessions)).toEqual([
			{ name: "송박", count: 1 },
			{ name: "뚱기", count: 1 },
		]);
	});

	test("an unreadable process table counts nobody", () => {
		expect(ompRpcSessionsByHome(installs, () => undefined)).toEqual([
			{ name: "송박", count: 0 },
			{ name: "뚱기", count: 0 },
		]);
	});
});

describe("startCapacity session ceiling", () => {
	test("a session count at the ceiling refuses with the measured reason", () => {
		const capacity = startCapacity(IDLE_HOST_LOAD, [], { ceiling: 2, list: hostList });
		expect([...capacity.refusals]).toEqual(["호스트 omp 세션 2개 (상한 2)"]);
		expect(capacity.warning).toBeUndefined();
	});

	test("a count under the ceiling passes", () => {
		const capacity = startCapacity(IDLE_HOST_LOAD, [], { ceiling: 3, list: hostList });
		expect([...capacity.refusals]).toEqual([]);
		expect(capacity.warning).toBeUndefined();
	});

	test("without a gate list the host reader's process list is counted; the idle host has no sessions", () => {
		const busy = { ...IDLE_HOST_LOAD, procCmdlines: hostList };
		expect([...startCapacity(busy, [], { ceiling: 2 }).refusals]).toEqual(["호스트 omp 세션 2개 (상한 2)"]);
		expect([...startCapacity(IDLE_HOST_LOAD, [], { ceiling: 1 }).refusals]).toEqual([]);
		expect([...startCapacity(busy, [], { ceiling: 2, list: () => [] }).refusals]).toEqual([]);
	});

	test("a ceiling of 0 turns the gate off", () => {
		const capacity = startCapacity(IDLE_HOST_LOAD, [], { ceiling: 0, list: hostList });
		expect([...capacity.refusals]).toEqual([]);
		expect(capacity.warning).toBeUndefined();
	});

	test("an unreadable process table refuses nothing and only warns", () => {
		const capacity = startCapacity(IDLE_HOST_LOAD, [], { ceiling: 2, list: () => undefined });
		expect([...capacity.refusals]).toEqual([]);
		expect(capacity.warning).toBe("주의: 호스트 omp 세션 수를 읽지 못했습니다 — 세션 상한 검사를 건너뜁니다");
	});

	test("the skipped session check joins the busy-load warning lines", () => {
		const capacity = startCapacity(
			{
				loadavg: () => [9, 9, 5],
				cpuCount: () => 4,
				meminfo: () => "MemTotal:       1000 kB\nMemAvailable:   500 kB\n",
				cgroup: () => undefined,
			},
			undefined,
			{ ceiling: 2, list: () => undefined },
		);
		expect([...capacity.refusals]).toEqual([]);
		expect(capacity.warning).toBe(
			"주의: 호스트 부하 높음 (load15 5.0, 코어 4) — 시작은 계속합니다\n" +
				"주의: 호스트 omp 세션 수를 읽지 못했습니다 — 세션 상한 검사를 건너뜁니다",
		);
	});

	test("the ceiling is off by default at 8", () => {
		expect(DEFAULT_HOST_SESSION_CEILING).toBe(8);
	});
});

describe("host-resources", () => {
	const GIB = 1024 ** 3;
	const view = (freeGib: number, totalGib: number) => ({
		path: "/d",
		freeBytes: freeGib * GIB,
		totalBytes: totalGib * GIB,
	});
	const budget = (pct: number) => ({
		path: "/cg/app.slice",
		limitBytes: 1000,
		currentBytes: 1000 - Math.round(10 * pct),
		reclaimableBytes: 0,
		chargedFreePct: pct,
		freePct: pct,
	});

	describe("diskHeadroom / diskLow", () => {
		test("statfs blocks times block size; an unaskable path is null and never low", () => {
			const real = diskHeadroom(tmpdir());
			expect(real.freeBytes).toBeGreaterThan(0);
			expect(real.totalBytes).toBeGreaterThanOrEqual(real.freeBytes ?? 0);
			expect(diskHeadroom("/d", () => ({ bavail: 3n, blocks: 10n, bsize: 4096n }))).toEqual({
				path: "/d",
				freeBytes: 3 * 4096,
				totalBytes: 10 * 4096,
			});
			const missing = diskHeadroom("/no/such/path/for/jabbu");
			expect(missing).toEqual({ path: "/no/such/path/for/jabbu", freeBytes: null, totalBytes: null });
			expect(diskLow(missing)).toBe(false);
		});

		test("low under 5 GiB or under 10%: the boundaries themselves are not low", () => {
			expect(diskLow({ path: "/d", freeBytes: DISK_MIN_FREE_BYTES - 1, totalBytes: 1000 * GIB })).toBe(true);
			expect(diskLow(view(5, 50))).toBe(false);
			expect(diskLow(view(9.9, 100))).toBe(true);
			expect(diskLow(view(10, 100))).toBe(false);
			expect(formatHeadroom(view(9.96, 100))).toBe("free_gib=10.0 pct=9");
		});
	});

	describe("hostPressure", () => {
		const noCgroup = (): undefined => undefined;
		test("reads the 15-minute load and MemAvailable / MemTotal; an unreadable meminfo only drops that condition", () => {
			const meminfo = "MemTotal:       2000 kB\nMemAvailable:     99 kB\n";
			expect(
				hostPressure({ loadavg: () => [9, 9, 1], cpuCount: () => 2, meminfo: () => meminfo, cgroup: noCgroup }),
			).toEqual({
				load15: 1,
				cpus: 2,
				memAvailableRatio: 99 / 2000,
				cgroupHighFreeRatio: null,
				cgroupHardFreeRatio: null,
				cgroupVersion: undefined,
				cgroupIncomplete: false,
				open: true,
			});
			expect(
				hostPressure({ loadavg: () => [9, 9, 3.99], cpuCount: () => 2, meminfo: () => undefined, cgroup: noCgroup }),
			).toEqual({
				load15: 3.99,
				cpus: 2,
				memAvailableRatio: null,
				cgroupHighFreeRatio: null,
				cgroupHardFreeRatio: null,
				cgroupVersion: undefined,
				cgroupIncomplete: false,
				open: false,
			});
			expect(
				hostPressure({
					loadavg: () => [0, 0, 4],
					cpuCount: () => 2,
					meminfo: () => "MemTotal: 10 kB\n",
					cgroup: noCgroup,
				}).open,
			).toBe(true);
			const here = hostPressure();
			expect(here.cpus).toBeGreaterThan(0);
			expect(here.memAvailableRatio).not.toBeNull();
		});

		test("a cgroup budget under 10% free opens the gate; incomplete and no-hierarchy reads never do", () => {
			const calm = {
				loadavg: () => [0, 0, 0],
				cpuCount: () => 4,
				meminfo: () => "MemTotal: 2000 kB\nMemAvailable: 1000 kB\n",
			};
			const v2 = (high: number | null, hard: number | null, incomplete = false) => ({
				...calm,
				cgroup: (): CgroupMemory => ({
					version: 2,
					hard: hard === null ? null : budget(hard),
					high: high === null ? null : budget(high),
					incomplete,
				}),
			});
			expect(hostPressure(v2(null, 9.9)).open).toBe(true);
			expect(hostPressure(v2(9.9, 60)).open).toBe(true);
			// Exactly at the floor is not under it; an incomplete read alone is not pressure.
			expect(hostPressure(v2(10, 10)).open).toBe(false);
			expect(hostPressure(v2(null, null, true)).open).toBe(false);
			expect(hostPressure(v2(null, null, true)).cgroupIncomplete).toBe(true);
		});
	});

	describe("startCapacity", () => {
		const meminfo = (availableKb: number) => `MemTotal:       1000 kB\nMemAvailable:   ${availableKb} kB\n`;
		test("memory floors refuse (host and each cgroup budget), load only warns, disks join the refusal", () => {
			const calm = {
				loadavg: () => [0, 0, 0],
				cpuCount: () => 4,
				meminfo: () => meminfo(500),
				cgroup: (): undefined => undefined,
			};
			expect(startCapacity(calm, [view(50, 100)])).toEqual({
				refusals: [],
				warning: undefined,
				memoryLow: false,
				sessionFull: false,
			});
			// Host MemAvailable under 10% refuses with the measured number.
			expect(startCapacity({ ...calm, meminfo: () => meminfo(40) }).refusals).toEqual([
				"호스트 메모리 여유 4% (기준 10%)",
			]);
			// The tightest visible cgroup budget refuses (hard and high are separate budgets).
			expect(
				startCapacity({
					...calm,
					cgroup: () => ({ version: 2, hard: budget(60), high: budget(6.25), incomplete: false }),
				}).refusals,
			).toEqual(["cgroup v2 high 여유 6.2% (기준 10%)"]);
			// A low disk view adds its own line to the same refusal.
			expect(startCapacity(calm, [view(4, 100)]).refusals).toEqual([
				"디스크 여유 부족 (/d free_gib=4.0 pct=4, 기준 5GiB·10%)",
			]);
			// Busy load never refuses: it warns.
			const busy = startCapacity({ ...calm, loadavg: () => [9, 9, 5] });
			expect(busy.refusals).toEqual([]);
			expect(busy.warning).toBe("주의: 호스트 부하 높음 (load15 5.0, 코어 4) — 시작은 계속합니다");
			// An unreadable meminfo and an absent cgroup drop their own conditions instead of refusing.
			expect(startCapacity({ loadavg: () => [0, 0, 0], cpuCount: () => 4 }).refusals).toEqual([]);
		});
	});
});

describe("host-pressure", () => {
	const dirs: string[] = [];
	function fakeProc(files: Record<string, string>): string {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-host-pressure-"));
		dirs.push(dir);
		for (const [name, text] of Object.entries(files)) {
			mkdirSync(join(dir, name, ".."), { recursive: true });
			writeFileSync(join(dir, name), text);
		}
		return dir;
	}

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	describe("sampleHostPressure", () => {
		test("reads meminfo, the vmstat OOM-kill counter and memory/io PSI averages", () => {
			const proc = fakeProc({
				meminfo: "MemTotal:       24000000 kB\nMemFree:  100 kB\nMemAvailable:     150000 kB\nSwapFree:  0 kB\n",
				vmstat: "nr_free_pages 12\noom_kill 3\n",
				"pressure/memory":
					"some avg10=41.50 avg60=20.25 avg300=5.00 total=99\nfull avg10=30.00 avg60=12.00 avg300=3.00 total=77\n",
				"pressure/io":
					"some avg10=2.00 avg60=1.00 avg300=0.00 total=5\nfull avg10=0.50 avg60=0.25 avg300=0.00 total=3\n",
			});
			expect(sampleHostPressure(proc)).toEqual({
				mem_available_kb: 150_000,
				mem_total_kb: 24_000_000,
				swap_free_kb: 0,
				oom_kills: 3,
				psi_memory: { some_avg10: 41.5, some_avg60: 20.25, full_avg10: 30, full_avg60: 12 },
				psi_io: { some_avg10: 2, some_avg60: 1, full_avg10: 0.5, full_avg60: 0.25 },
			});
		});

		test("missing or unparsable files leave their fields out instead of failing", () => {
			const proc = fakeProc({ meminfo: "MemAvailable: 42 kB\n", "pressure/memory": "garbage\n" });
			expect(sampleHostPressure(proc)).toEqual({ mem_available_kb: 42 });
			expect(sampleHostPressure(join(proc, "absent"))).toEqual({});
		});
	});
});
