// 원격 작업 레인 1단계(T-20261207-106): laneOffload·laneSessionRoot 설정 로드와 live reload, LaneMeta 원격 필드의
// 직렬화 호환, jabbu_work_start host 인자 전달, LaneManager의 1단계 원격 경계(시작 거부)와 hostOpsFor 추상화.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { LaneInputError } from "../src/lanes/manager-constants";
import { type LaneRemoteLaneSeams, laneGitOf, remoteLaneSeams } from "../src/lanes/manager-host";
import type { LaneSessionOps } from "../src/lanes/manager-session";
import type { LaneManagerDeps } from "../src/lanes/manager-types";
import type { LaneMeta } from "../src/lanes/status";
import { buildWorkStartTool } from "../src/lanes/tools";
import { defaultGit } from "../src/lanes/verify";
import { createLogger } from "../src/log";
import { createHostHealthCache } from "../src/ops/host-health";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import type { TaskHostOps } from "../src/tasks/host";
import { CHANNEL, makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { makeRepo } from "./helpers/git-fixtures";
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

	test("remoteLaneSeams reads the config the daemon holds now, so a reload that replaces it reaches the seams", () => {
		const loaded = loadConfig(writeRawConfig({}));
		let current = loaded;
		const seams = remoteLaneSeams(() => current);
		expect(seams.dispatchHosts?.()?.node2).toBeUndefined();

		const plan = planReload(loaded, {
			...loaded,
			dispatchHosts: { node2: { ssh: "node2", runtime: "ssh-omp", workDir: "/srv/work" } },
			dispatchPool: { laneOffload: true },
		});
		current = plan.next; // the daemon's reload swaps the whole config object
		expect(seams.dispatchHosts?.()?.node2?.ssh).toBe("node2");
		expect(seams.pool?.().dispatchPool?.laneOffload).toBe(true);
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
	let repos: string[] = [];

	beforeEach(() => {
		home = makeHome("jabbu-lane-remote-mgr-");
		store = openBotStore(join(home.dir, "jabbu.db"), { now: () => NOW }, "Asia/Seoul");
		repos = [];
	});

	afterEach(() => {
		store.close();
		for (const repo of repos) removeRepoAndWorktrees(repo);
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

	test("start vetts the host: unknown, non-ssh-omp, no lane sessions, no repo mapping — no row either way", async () => {
		const repo = makeRepo(repos);
		const noRoot = build({
			remoteLane: { dispatchHosts: () => ({ node2: { ssh: "node2", runtime: "ssh-omp" } }) },
		});
		await expect(noRoot.start({ title: "t", cwd: repo, channel: "C", host: "ghost" })).rejects.toThrow(
			"알 수 없는 호스트: ghost",
		);
		await expect(noRoot.start({ title: "t", cwd: repo, channel: "C", host: "node2" })).rejects.toThrow(
			"laneSessionRoot가 없어 레인을 둘 수 없습니다",
		);
		const herdrOnly = build({
			remoteLane: {
				dispatchHosts: () => ({
					node2: {
						ssh: "node2",
						runtime: "herdr",
						laneSessionRoot: "/srv/jabbu/lanes",
						repos: { [repo]: "/srv/work/repo" },
					},
				}),
			},
		});
		await expect(herdrOnly.start({ title: "t", cwd: repo, channel: "C", host: "node2" })).rejects.toThrow(
			"ssh-omp 런타임이 아니어서",
		);
		const mapped = build({
			landMode: async () => ({ config: { mode: "pr" } }),
			remoteLane: {
				dispatchHosts: () => ({
					node2: { ssh: "node2", runtime: "ssh-omp", laneSessionRoot: "/srv/jabbu/lanes", repos: {} },
				}),
			},
		});
		await expect(mapped.start({ title: "t", cwd: repo, channel: "C", host: "node2" })).rejects.toThrow(
			"매핑이 없습니다",
		);
		expect(store.listLanes()).toHaveLength(0);
	});

	/** A remote lane start whose host answers the preflight health script with `health` (`"fail"` = ssh fails). */
	function preflightSeams(repo: string, health: string | "fail"): LaneRemoteLaneSeams {
		const run: ProcessRunner = async (cmd) => {
			const script = cmd.at(-1) ?? "";
			if (script.includes("PROFILE"))
				return health === "fail"
					? { code: 255, stdout: "", stderr: "ssh: connect to host node2 port 22: Connection refused", timedOut: false }
					: { code: 0, stdout: health, timedOut: false };
			return { code: 0, stdout: "", timedOut: false };
		};
		return {
			dispatchHosts: () => ({
				node2: {
					ssh: "node2",
					runtime: "ssh-omp",
					laneSessionRoot: "/srv/jabbu/lanes",
					repos: { [repo]: "/srv/work/repo" },
				},
			}),
			run,
			healthCache: createHostHealthCache(),
			workspaceDir: home.dir,
		};
	}

	test("a remote start is preflighted: unreachable host, missing omp, missing cwd and secrets cwd refuse", async () => {
		const repo = makeRepo(repos);
		const cases: Array<{ health: string | "fail"; match: string }> = [
			{ health: "fail", match: "호스트에 닿지 않습니다" },
			{
				health: "OMP missing\nVER none\nSDRUN ok\nCWD /srv/work/repo\nPROFILE skip\n",
				match: "omp를 찾지 못했습니다",
			},
			{
				health: "OMP /bin/omp\nVER v\nSDRUN ok\nCWD missing\nPROFILE skip\n",
				match: "작업 디렉터리가 없습니다",
			},
			{
				health: "OMP /bin/omp\nVER v\nSDRUN ok\nCWD /srv/work/secrets/repo\nPROFILE skip\n",
				match: "비밀 디렉터리",
			},
		];
		for (const { health, match } of cases) {
			const manager = build({
				landMode: async () => ({ config: { mode: "pr" } }),
				remoteLane: preflightSeams(repo, health),
			});
			const error = await manager
				.start({ title: "t", cwd: repo, channel: "C", host: "node2" })
				.catch((e: unknown) => (e as Error).message);
			expect(error).toContain("시작 거부: node2");
			expect(error).toContain(match);
		}
		expect(store.listLanes()).toHaveLength(0);
	});

	test("hostOpsFor and laneGitOf refuse an unknown host as LaneInputError, not a raw Error", () => {
		expect(() => build().hostOpsFor("ghost")).toThrow(LaneInputError);
		expect(() => laneGitOf({ dispatchHosts: () => ({}) }, "ghost", defaultGit)).toThrow(LaneInputError);
	});

	test("a reserved start vetts the host when it runs: a bad host stores no lane", async () => {
		const repo = makeRepo(repos);
		const transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: "G" });
		const manager = build({
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			remoteLane: { dispatchHosts: () => ({ node2: { ssh: "node2", runtime: "ssh-omp" } }) },
		});
		const first = await manager.start({ title: "first", cwd: repo, channel: CHANNEL });
		const reservation = await manager.reserve({
			args: { title: "r", cwd: repo, channel: CHANNEL, host: "node2" },
			after: [first.name],
			originKey: "o",
			threadRef: "t",
		});
		expect(reservation.id).toBeTruthy();
		// The vetting happens at start time, not when the reservation is stored.
		await expect(manager.start({ title: "t", cwd: repo, channel: CHANNEL, host: "node2" })).rejects.toThrow(
			"laneSessionRoot가 없어 레인을 둘 수 없습니다",
		);
		expect(store.listLanes()).toHaveLength(1);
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
});
