// 원격 작업 레인 1단계(T-20261207-106): laneOffload·laneSessionRoot 설정 로드와 live reload, LaneMeta 원격 필드의
// 직렬화 호환, jabbu_work_start host 인자 전달, LaneManager의 1단계 원격 경계(시작 거부)와 hostOpsFor 추상화.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import type { DispatchPoolConfig } from "../src/config-dispatch-hosts";
import type { PauseCheck } from "../src/core/mailbox";
import { openBotStore } from "../src/core/origin";
import { LIVE_FIELDS, planReload } from "../src/daemon/reload";
import { DiscordChannel } from "../src/discord/channel";
import type { ProcessRunner } from "../src/dispatch/omp";
import { LaneManager } from "../src/lanes/manager";
import { laneBaseSha, preflightRemoteLaneStart, remoteLaneMeta, remoteLaneStartPaths } from "../src/lanes/manager-host";
import type { LaneSessionOps } from "../src/lanes/manager-session";
import type { LaneManagerDeps } from "../src/lanes/manager-types";
import type { LaneMeta } from "../src/lanes/status";
import { buildWorkStartTool } from "../src/lanes/tools";
import { createLogger } from "../src/log";
import type { HostHealth, HostHealthCache } from "../src/ops/host-health";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { worktreePathOf } from "../src/tasks/docs";
import type { TaskHostOps } from "../src/tasks/host";
import { CHANNEL, makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { git, makeRepo } from "./helpers/git-fixtures";
import { removeRepoAndWorktrees } from "./helpers/lane-harness";

const NOW = 1_800_000_000_000;
const SHA = "a".repeat(40);

describe("remote lane config (laneOffload·laneSessionRoot)", () => {
	const homes: Array<{ remove(): void }> = [];
	afterEach(() => {
		while (homes.length > 0) homes.pop()?.remove();
	});

	function writeRawConfig(patch: Record<string, unknown>): string {
		const home = makeHome("jabbu-lane-remote-cfg-");
		homes.push(home);
		const path = join(home.dir, "config.json");
		const base = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		writeFileSync(path, JSON.stringify({ ...base, ...patch }), { mode: 0o600 });
		return home.dir;
	}

	test("loads dispatchPool.laneOffload and dispatchHosts.<host>.laneSessionRoot, and live-reloads laneOffload", () => {
		const dir = writeRawConfig({
			dispatchPool: { laneOffload: true } satisfies DispatchPoolConfig,
			dispatchHosts: {
				node2: { ssh: "node2", runtime: "ssh-omp", workDir: "/srv/work", laneSessionRoot: "/srv/jabbu/lanes" },
			},
		});
		const loaded = loadConfig(dir);
		expect(loaded.dispatchPool?.laneOffload).toBe(true);
		expect(loaded.dispatchHosts?.node2?.laneSessionRoot).toBe("/srv/jabbu/lanes");

		expect(LIVE_FIELDS).toContain("dispatchPool");
		expect(LIVE_FIELDS).toContain("dispatchHosts");
		const plan = planReload(loaded, { ...loaded, dispatchPool: { ...loaded.dispatchPool, laneOffload: false } });
		expect(plan.changed).toEqual(["dispatchPool"]);
		expect(plan.restartRequired).toEqual([]);
		expect(plan.next.dispatchPool?.laneOffload).toBe(false);
	});

	test("laneSessionRoot must be an absolute path like recordsDir (relative, .. and ~ rejected)", () => {
		for (const root of ["lanes", "../lanes", "~/lanes", "/srv/../lanes"]) {
			const dir = writeRawConfig({
				dispatchHosts: { node2: { ssh: "node2", runtime: "ssh-omp", laneSessionRoot: root } },
			});
			expect(() => loadConfig(dir), root).toThrow("field=dispatchHosts.node2.laneSessionRoot");
		}
		const ok = writeRawConfig({
			dispatchHosts: { node2: { ssh: "node2", runtime: "ssh-omp", laneSessionRoot: "/srv/jabbu/lanes" } },
		});
		expect(loadConfig(ok).dispatchHosts?.node2?.laneSessionRoot).toBe("/srv/jabbu/lanes");
	});

	test("laneOffload on with no laneSessionRoot host warns at load; a host with one silences it", () => {
		const warned = loadConfig(
			writeRawConfig({
				dispatchPool: { laneOffload: true } satisfies DispatchPoolConfig,
				dispatchHosts: { node2: { ssh: "node2", runtime: "ssh-omp", workDir: "/srv/work" } },
			}),
		);
		expect(warned.warnings).toContainEqual({ field: "dispatchPool.laneOffload", reason: "lane_offload_no_host" });
		const silenced = loadConfig(
			writeRawConfig({
				dispatchPool: { laneOffload: true } satisfies DispatchPoolConfig,
				dispatchHosts: { node2: { ssh: "node2", runtime: "ssh-omp", laneSessionRoot: "/srv/jabbu/lanes" } },
			}),
		);
		expect(silenced.warnings ?? []).not.toContainEqual({
			field: "dispatchPool.laneOffload",
			reason: "lane_offload_no_host",
		});
		// The reverse is stage-2 preparation, not a misconfiguration: a laneSessionRoot host with the switch off
		// is not warned.
		const prep = loadConfig(
			writeRawConfig({
				dispatchHosts: { node2: { ssh: "node2", runtime: "ssh-omp", laneSessionRoot: "/srv/jabbu/lanes" } },
			}),
		);
		expect(prep.warnings ?? []).not.toContainEqual({
			field: "dispatchPool.laneOffload",
			reason: "lane_offload_no_host",
		});
	});

	test("laneOffload defaults to unset (off) and bad values stay rejected with their field path", () => {
		const loaded = loadConfig(writeRawConfig({}));
		expect(loaded.dispatchPool?.laneOffload).toBeUndefined();
		expect(loaded.dispatchHosts).toBeUndefined();

		const badCases: Array<[Record<string, unknown>, string]> = [
			[{ dispatchPool: { laneOffload: "yes" } }, "dispatchPool.laneOffload"],
			[
				{ dispatchHosts: { node2: { ssh: "node2", runtime: "ssh-omp", laneSessionRoot: 5 } } },
				"dispatchHosts.node2.laneSessionRoot",
			],
		];
		for (const [patch, field] of badCases) {
			const dir = writeRawConfig(patch);
			expect(() => loadConfig(dir), JSON.stringify(patch)).toThrow(`field=${field}`);
		}
	});
});

describe("LaneMeta remote fields", () => {
	test("round-trip keeps the optional remote fields and a local lane serializes without them", () => {
		const remote: LaneMeta = {
			startedAt: 1,
			lastProgressAt: 1,
			steerSeq: 0,
			laneId: "L-20261207-01",
			repo: "/srv/repo",
			worktree: "/srv/lanes/L-20261207-01",
			branch: "lane/L-20261207-01",
			host: "node2",
			remoteRepo: "/srv/work/repo",
			remoteWorktree: "/srv/jabbu/lanes/L-20261207-01",
			remoteSessionDir: "/srv/jabbu/sessions/jabbu/work/l-20261207-01",
		};
		const round = JSON.parse(JSON.stringify(remote)) as LaneMeta;
		expect(round.host).toBe("node2");
		expect(round.remoteRepo).toBe("/srv/work/repo");
		expect(round.remoteWorktree).toBe("/srv/jabbu/lanes/L-20261207-01");
		expect(round.remoteSessionDir).toBe("/srv/jabbu/sessions/jabbu/work/l-20261207-01");

		const local = JSON.stringify({
			startedAt: 1,
			lastProgressAt: 1,
			steerSeq: 0,
			laneId: "L-20261207-01",
			repo: "/srv/repo",
			worktree: "/srv/lanes/L-20261207-01",
			branch: "lane/L-20261207-01",
		});
		expect(local).not.toContain("remote");
		expect(local).not.toContain('"host"');
	});
});

describe("jabbu_work_start host parameter", () => {
	test("the schema offers an optional host and execute forwards it to LaneManager.start", async () => {
		const started: Array<Record<string, unknown>> = [];
		const manager = {
			store: { latestInboundThread: () => undefined },
			reserve: async () => {
				throw new Error("reserve not used in this test");
			},
			start: async (args: Record<string, unknown>) => {
				started.push(args);
				return { name: "demo", threadRef: "C:1", originKey: "jabbu/work/demo", meta: {} };
			},
			threadLink: async () => "https://discord.test/threads/1",
		} as unknown as LaneManager;
		const tool = buildWorkStartTool(manager, "C", "discord/ch/C");
		expect(tool.parameters.required).toEqual(["title", "cwd"]);
		expect(tool.parameters.properties).toHaveProperty("host");

		await tool.execute({ title: "t", cwd: "/tmp", host: "node2" }, { signal: new AbortController().signal });
		await tool.execute({ title: "t2", cwd: "/tmp" }, { signal: new AbortController().signal });
		expect(started).toHaveLength(2);
		expect(started[0]).toMatchObject({ host: "node2" });
		expect(started[1]?.host).toBeUndefined();
	});
});

describe("LaneManager remote-host boundary and hostOpsFor", () => {
	let home: TestHome;
	let store: Store;

	beforeEach(() => {
		home = makeHome("jabbu-lane-remote-mgr-");
		store = openBotStore(join(home.dir, "jabbu.db"), { now: () => NOW }, "Asia/Seoul");
	});

	afterEach(() => {
		store.close();
		home.remove();
	});

	function build(extra: Partial<LaneManagerDeps> = {}): LaneManager {
		return new LaneManager({
			store,
			timezone: "Asia/Seoul",
			channels: registryOf(new DiscordChannel(new WaitingDiscordTransport(), { ownerUserId: OWNER })),
			clock: { now: () => NOW },
			log: createLogger({ sink: () => {}, clock: { now: () => NOW }, redact }),
			// The start-capacity gate reads live host memory: pin it roomy so the tests never trip on this VM's load.
			hostLoad: {
				loadavg: () => [0, 0, 0],
				cpuCount: () => 4,
				meminfo: () => "MemTotal:       8000000 kB\nMemAvailable:   7000000 kB\n",
			},
			sessionsRoot: join(home.dir, "sessions"),
			route: async () => {},
			stopWhenIdle: async () => {},
			pauseTurn: async () => ({}) as unknown as PauseCheck,
			resumePending: async () => {},
			session: {} as unknown as LaneSessionOps,
			sessionDirFor: (originKey) => join(home.dir, "sessions", originKey, "e1"),
			...extra,
		});
	}

	const fakeOps = (): TaskHostOps => ({ headOf: async () => ({ sha: SHA, clean: true }) }) as unknown as TaskHostOps;

	/** A healthy host-health cache for remote-start tests: the preflight passes without touching ssh. */
	const healthyCache: HostHealthCache = {
		read: async () => ({
			host: "node2",
			ssh: "node2",
			checkedAt: NOW,
			reachable: true,
			ok: true,
			problems: [],
			ompVersion: "1.0",
			resolvedCwd: "/srv/repo",
		}),
		readMany: async () => new Map(),
		clear: () => {},
	};

	test('host omitted or "local" passes the boundary and fails later at the plain local start checks', async () => {
		const plain = mkdtempSync(join(tmpdir(), "jabbu-not-a-repo-"));
		try {
			const manager = build();
			const withoutHost = await manager
				.start({ title: "t", cwd: plain, channel: "C" })
				.catch((error: unknown) => (error as Error).message);
			const withLocal = await manager
				.start({ title: "t", cwd: plain, channel: "C", host: "local" })
				.catch((error: unknown) => (error as Error).message);
			expect(withoutHost).not.toContain("호스트");
			expect(withLocal).toBe(withoutHost);
		} finally {
			rmSync(plain, { recursive: true, force: true });
		}
	});

	test("a bad host type is refused as input", async () => {
		await expect(build().start({ title: "t", cwd: "/tmp", channel: "C", host: 5 })).rejects.toThrow(
			"host는 문자열이어야 합니다.",
		);
	});

	test("start refuses an unknown host before any side effect; a configured remote host passes the boundary", async () => {
		const manager = build({ remoteLane: { dispatchHosts: () => ({ node2: { ssh: "node2", runtime: "ssh-omp" } }) } });
		await expect(manager.start({ title: "t", cwd: "/tmp", channel: "C", host: "ghost" })).rejects.toThrow(
			"알 수 없는 호스트: ghost",
		);
		// The boundary moved: a configured host reaches the plain local start checks (here: not a repo).
		await expect(manager.start({ title: "t", cwd: "/tmp", channel: "C", host: "node2" })).rejects.toThrow(
			"git 저장소가 아닙니다",
		);
		expect(store.listLanes()).toHaveLength(0);
	});

	test("reserve refuses an unknown host; a configured remote host passes the boundary", async () => {
		const manager = build({ remoteLane: { dispatchHosts: () => ({ node2: { ssh: "node2", runtime: "ssh-omp" } }) } });
		await expect(
			manager.reserve({
				args: { title: "r", cwd: "/tmp", channel: "C", host: "ghost" },
				after: ["x"],
				originKey: "o",
				threadRef: "t",
			}),
		).rejects.toThrow("알 수 없는 호스트: ghost");
		// The boundary moved: a configured host reaches the repo check (here: not a repo).
		await expect(
			manager.reserve({
				args: { title: "r", cwd: "/tmp", channel: "C", host: "node2" },
				after: ["x"],
				originKey: "o",
				threadRef: "t",
			}),
		).rejects.toThrow("git 저장소가 아닙니다");
	});

	test("hostOpsFor(undefined) is the injected default ops, and an injected factory serves a remote host", () => {
		const localOps = fakeOps();
		const made = fakeOps();
		const seen: string[] = [];
		const manager = build({
			hostOps: localOps,
			remoteLane: {
				dispatchHosts: () => undefined,
				ops: (host: string) => {
					seen.push(host);
					return made;
				},
			},
		});
		expect(manager.hostOpsFor(undefined)).toBe(localOps);
		expect(manager.hostOpsFor("node2")).toBe(made);
		expect(seen).toEqual(["node2"]);
	});

	test("the default path builds sshTarget ops from dispatchHosts, and an unknown host throws", async () => {
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			calls.push(cmd);
			return { code: 0, stdout: `${SHA}\n`, timedOut: false };
		};
		const manager = build({
			remoteLane: {
				dispatchHosts: () => ({
					node2: { ssh: "user@node2", runtime: "ssh-omp", laneSessionRoot: "/srv/jabbu/lanes" },
				}),
				run,
			},
		});
		const head = await manager.hostOpsFor("node2").headOf("/srv/jabbu/lanes/L-20261207-01");
		expect(head.sha).toBe(SHA);
		expect(calls[0]?.[0]).toBe("ssh");
		expect(calls[0]).toContain("user@node2");
		expect(() => build().hostOpsFor("ghost")).toThrow("알 수 없는 호스트: ghost");
	});

	test("hostOpsFor refuses a host without laneSessionRoot and serves one with it", () => {
		const withoutRoot = build({
			remoteLane: { dispatchHosts: () => ({ node2: { ssh: "node2", runtime: "ssh-omp" } }) },
		});
		expect(() => withoutRoot.hostOpsFor("node2")).toThrow(
			"호스트 node2에 laneSessionRoot가 없어 레인을 둘 수 없습니다",
		);
		const withRoot = build({
			remoteLane: {
				dispatchHosts: () => ({
					node2: { ssh: "node2", runtime: "ssh-omp", laneSessionRoot: "/srv/jabbu/lanes" },
				}),
			},
		});
		expect(typeof withRoot.hostOpsFor("node2").headOf).toBe("function");
	});

	test("laneBaseSha reads the remote HEAD through host ops and the local HEAD through git", async () => {
		const repos: string[] = [];
		const repo = makeRepo(repos);
		try {
			const ops = { headOf: async () => ({ sha: SHA, clean: true }) } as unknown as TaskHostOps;
			const remote = remoteLaneStartPaths(
				{
					dispatchHosts: () => ({
						node2: {
							ssh: "node2",
							runtime: "ssh-omp" as const,
							laneSessionRoot: "/srv/jabbu/lanes",
							repos: { [repo]: "/srv/repo" },
						},
					}),
				},
				"node2",
				repo,
				"L-20261207-01",
			);
			expect(await laneBaseSha(ops, remote, repo)).toBe(SHA);
			expect(await laneBaseSha(ops, undefined, repo)).toBe(git(repo, "rev-parse", "HEAD"));
			await expect(laneBaseSha(ops, undefined, join(repo, "nope"))).rejects.toThrow("cannot read HEAD");
		} finally {
			for (const r of repos) removeRepoAndWorktrees(r);
		}
	});

	test("a remote start creates the worktree on the host, reads baseSha from the remote headOf and touches no local path", async () => {
		const repos: string[] = [];
		const repo = makeRepo(repos);
		try {
			const calls: Array<{ op: string; input: unknown }> = [];
			const ops = {
				createWorktree: async (input: unknown) => {
					calls.push({ op: "create", input });
					return { ok: true as const, value: null };
				},
				headOf: async (worktree: unknown) => {
					calls.push({ op: "head", input: worktree });
					return { sha: SHA, clean: true };
				},
				removeWorktree: async (input: unknown) => {
					calls.push({ op: "remove", input });
				},
			} as unknown as TaskHostOps;
			const manager = build({
				remoteLane: {
					dispatchHosts: () => ({
						node2: {
							ssh: "node2",
							runtime: "ssh-omp",
							laneSessionRoot: "/srv/jabbu/lanes",
							repos: { [repo]: "/srv/repo" },
						},
					}),
					ops: () => ops,
					healthCache: healthyCache,
				},
			});
			const lane = await manager.start({ title: "t", cwd: repo, channel: CHANNEL, host: "node2" });
			const laneId = lane.meta.laneId ?? "";
			const remoteWorktree = worktreePathOf("/srv/repo", laneId);
			expect(lane.meta).toMatchObject({
				host: "node2",
				remoteRepo: "/srv/repo",
				remoteWorktree,
				baseSha: SHA,
			});
			expect(lane.meta.remoteSessionDir).toBe(`/srv/jabbu/lanes/${encodeURIComponent(lane.originKey)}/e1`);
			expect(calls).toEqual([
				{ op: "create", input: { repo: "/srv/repo", worktree: remoteWorktree, branch: `lane/${laneId}` } },
				{ op: "head", input: remoteWorktree },
			]);
			expect(existsSync(worktreePathOf(repo, laneId))).toBe(false);
			expect(existsSync(lane.cwd)).toBe(false);
		} finally {
			for (const r of repos) removeRepoAndWorktrees(r);
		}
	});

	test("a remote start that fails reading HEAD removes the remote worktree through the host ops", async () => {
		const repos: string[] = [];
		const repo = makeRepo(repos);
		try {
			const calls: Array<{ op: string; input: unknown }> = [];
			const ops = {
				createWorktree: async (input: unknown) => {
					calls.push({ op: "create", input });
					return { ok: true as const, value: null };
				},
				headOf: async () => {
					throw new Error("cannot read HEAD of /srv/repo: boom");
				},
				removeWorktree: async (input: unknown) => {
					calls.push({ op: "remove", input });
				},
			} as unknown as TaskHostOps;
			const manager = build({
				remoteLane: {
					dispatchHosts: () => ({
						node2: {
							ssh: "node2",
							runtime: "ssh-omp",
							laneSessionRoot: "/srv/jabbu/lanes",
							repos: { [repo]: "/srv/repo" },
						},
					}),
					ops: () => ops,
					healthCache: healthyCache,
				},
			});
			await expect(manager.start({ title: "t", cwd: repo, channel: CHANNEL, host: "node2" })).rejects.toThrow(
				"cannot read HEAD",
			);
			expect(store.listLanes()).toHaveLength(0);
			const created = calls.find((call) => call.op === "create")?.input;
			const removed = calls.filter((call) => call.op === "remove").map((call) => call.input);
			expect(removed).toEqual([created]);
		} finally {
			for (const r of repos) removeRepoAndWorktrees(r);
		}
	});

	test("a remote start on an unhealthy host is refused before any worktree is made", async () => {
		const repos: string[] = [];
		const repo = makeRepo(repos);
		try {
			const calls: Array<{ op: string; input: unknown }> = [];
			const ops = {
				createWorktree: async (input: unknown) => {
					calls.push({ op: "create", input });
					return { ok: true as const, value: null };
				},
				headOf: async () => ({ sha: SHA, clean: true }),
				removeWorktree: async (input: unknown) => {
					calls.push({ op: "remove", input });
				},
			} as unknown as TaskHostOps;
			const manager = build({
				remoteLane: {
					dispatchHosts: () => ({
						node2: {
							ssh: "node2",
							runtime: "ssh-omp",
							laneSessionRoot: "/srv/jabbu/lanes",
							repos: { [repo]: "/srv/repo" },
						},
					}),
					ops: () => ops,
					healthCache: {
						read: async (): Promise<HostHealth> => ({
							host: "node2",
							ssh: "node2",
							checkedAt: NOW,
							reachable: false,
							ok: false,
							problems: ["ssh"],
							ompVersion: null,
							resolvedCwd: null,
							error: "no route",
						}),
						readMany: async () => new Map(),
						clear: () => {},
					},
				},
			});
			await expect(manager.start({ title: "t", cwd: repo, channel: CHANNEL, host: "node2" })).rejects.toThrow(
				"호스트 node2가 레인을 시작할 수 없습니다",
			);
			expect(calls).toEqual([]);
			expect(store.listLanes()).toHaveLength(0);
		} finally {
			for (const r of repos) removeRepoAndWorktrees(r);
		}
	});
});

describe("remote lane start paths (r61 remote-lane F1+F2)", () => {
	const seams = {
		dispatchHosts: () => ({
			node2: {
				ssh: "node2",
				runtime: "ssh-omp" as const,
				laneSessionRoot: "/srv/jabbu/lanes",
				repos: { "/home/me/jabbu-pocket": "/srv/jabbu-pocket" },
			},
		}),
	};

	test("a local lane has no remote paths and records no remote meta", () => {
		expect(remoteLaneStartPaths(seams, undefined, "/home/me/jabbu-pocket", "L-20261207-01")).toBeUndefined();
		expect(remoteLaneMeta(undefined, "jabbu/work/test")).toEqual({});
	});

	test("an unknown host, a host without laneSessionRoot and an unmapped repo are refused", () => {
		expect(() => remoteLaneStartPaths(seams, "ghost", "/home/me/jabbu-pocket", "L-20261207-01")).toThrow(
			"알 수 없는 호스트: ghost",
		);
		const noRoot = {
			dispatchHosts: () => ({ node2: { ssh: "node2", runtime: "ssh-omp" as const } }),
		};
		expect(() => remoteLaneStartPaths(noRoot, "node2", "/home/me/jabbu-pocket", "L-20261207-01")).toThrow(
			"호스트 node2에 laneSessionRoot가 없어 레인을 둘 수 없습니다",
		);
		expect(() => remoteLaneStartPaths(seams, "node2", "/home/me/other", "L-20261207-01")).toThrow(
			"호스트 node2에 저장소 /home/me/other의 원격 경로가 없습니다",
		);
	});

	test("a mapped repo resolves to the remote worktree and the session dir under laneSessionRoot", () => {
		const remote = remoteLaneStartPaths(seams, "node2", "/home/me/jabbu-pocket", "L-20261207-01");
		expect(remote).toMatchObject({
			host: "node2",
			remoteRepo: "/srv/jabbu-pocket",
			remoteWorktree: "/srv/jabbu-pocket-l-20261207-01",
		});
		expect(remoteLaneMeta(remote, "jabbu/work/test")).toEqual({
			host: "node2",
			remoteRepo: "/srv/jabbu-pocket",
			remoteWorktree: "/srv/jabbu-pocket-l-20261207-01",
			remoteSessionDir: "/srv/jabbu/lanes/jabbu%2Fwork%2Ftest/e1",
		});
	});

	test("preflightRemoteLaneStart refuses an unhealthy host at the remote repo and skips local lanes", async () => {
		const seen: (string | undefined)[] = [];
		const cache = (health: HostHealth): HostHealthCache => ({
			read: async (_host, _entry, opts) => {
				seen.push(opts?.cwd);
				return health;
			},
			readMany: async () => new Map(),
			clear: () => {},
		});
		const remote = remoteLaneStartPaths(seams, "node2", "/home/me/jabbu-pocket", "L-20261207-01");
		const unhealthy: HostHealth = {
			host: "node2",
			ssh: "node2",
			checkedAt: NOW,
			reachable: false,
			ok: false,
			problems: ["ssh"],
			ompVersion: null,
			resolvedCwd: null,
			error: "no route",
		};
		await expect(preflightRemoteLaneStart({ healthCache: cache(unhealthy) }, remote)).rejects.toThrow(
			"호스트 node2가 레인을 시작할 수 없습니다: ssh (no route)",
		);
		expect(seen).toEqual(["/srv/jabbu-pocket"]);
		const healthy: HostHealth = {
			...unhealthy,
			reachable: true,
			ok: true,
			problems: [],
			ompVersion: "1.0",
			resolvedCwd: "/srv/jabbu-pocket",
			error: undefined,
		};
		await preflightRemoteLaneStart({ healthCache: cache(healthy) }, remote);
		const never: HostHealthCache = {
			read: async () => {
				throw new Error("health check must not run for a local lane");
			},
			readMany: async () => new Map(),
			clear: () => {},
		};
		await preflightRemoteLaneStart({ healthCache: never }, undefined);
	});
});
