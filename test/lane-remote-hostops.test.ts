// r59 remote-lane F2: the lane lifecycle's host ops go through `hostOpsFor(lane.meta.host)` — worktree creation at
// start, removal, the claim/check HEAD reads, the reviewer's HEAD read and the publish/accept HEAD reads — so a
// remote lane's git work happens on its host instead of silently on this machine. Local lanes (host undefined) keep
// the default ops.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { PauseCheck } from "../src/core/mailbox";
import { openBotStore } from "../src/core/origin";
import { DiscordChannel } from "../src/discord/channel";
import { LaneManager } from "../src/lanes/manager";
import type { LaneSessionOps } from "../src/lanes/manager-session";
import type { LaneManagerDeps } from "../src/lanes/manager-types";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import type { TaskHostOps } from "../src/tasks/host";
import { makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { makeRepo } from "./helpers/git-fixtures";
import { removeRepoAndWorktrees } from "./helpers/lane-harness";

const NOW = 1_800_000_000_000;
const SHA = "a".repeat(40);

describe("lane lifecycle host ops follow the lane host (r59 remote-lane F2)", () => {
	let home: TestHome;
	let store: Store;
	let repos: string[];

	beforeEach(() => {
		home = makeHome("jabbu-lane-remote-ops-");
		store = openBotStore(join(home.dir, "jabbu.db"), { now: () => NOW }, "Asia/Seoul");
		repos = [];
	});

	afterEach(() => {
		store.close();
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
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

	const throwingOps = (marker: string): TaskHostOps =>
		({
			headOf: async () => {
				throw new Error(marker);
			},
		}) as unknown as TaskHostOps;

	function seedLane(name: string, host: string | undefined): string {
		store.insertLane({
			name,
			title: name,
			threadRef: `C:${name}`,
			originKey: `jabbu/work/${name}`,
			cwd: "/tmp/demo",
			sessionDir: join(home.dir, "sessions", `jabbu/work/${name}`, "e1"),
			meta: {
				startedAt: NOW,
				lastProgressAt: NOW,
				steerSeq: 0,
				laneId: "L-20261207-01",
				repo: "/tmp/demo",
				worktree: "/tmp/demo-worktree",
				branch: "lane/L-20261207-01",
				...(host === undefined ? {} : { host }),
			},
		});
		store.transitionLane(name, "done-claimed", { event: "claimed", detail: "done" });
		store.transitionLane(
			name,
			"not-done",
			{ event: "checks", detail: "check failed" },
			{ checks: { head: SHA, results: [{ id: "c1", signal: "bun run check", ok: false, detail: "boom" }] } },
		);
		return name;
	}

	test("start creates the worktree through the injected default ops", async () => {
		const repo = makeRepo(repos);
		const manager = build({
			hostOps: {
				createWorktree: async () => ({ ok: false as const, error: "fake-create-marker" }),
			} as unknown as TaskHostOps,
		});
		await expect(manager.start({ title: "t", cwd: repo, channel: "C" })).rejects.toThrow(
			"레인 worktree를 만들지 못했습니다: fake-create-marker",
		);
	});

	test("acceptByOwner reads HEAD through the remote ops for a remote lane, the default ops for a local lane", async () => {
		const remoteLane = {
			dispatchHosts: () => ({
				node2: { ssh: "node2", runtime: "ssh-omp" as const, laneSessionRoot: "/srv/jabbu/lanes" },
			}),
			ops: () => throwingOps("remote-headOf-marker"),
		};
		const remoteName = seedLane("remote-demo", "node2");
		const remote = build({ remoteLane });
		const remoteOutcome = await remote.acceptByOwner(remoteName);
		expect(remoteOutcome.handled).toBe(false);
		expect(remoteOutcome.text).toContain("remote-headOf-marker");

		const localName = seedLane("local-demo", undefined);
		const local = build({ hostOps: throwingOps("local-headOf-marker") });
		const localOutcome = await local.acceptByOwner(localName);
		expect(localOutcome.handled).toBe(false);
		expect(localOutcome.text).toContain("local-headOf-marker");
		expect(localOutcome.text).not.toContain("remote-headOf-marker");
	});
});
