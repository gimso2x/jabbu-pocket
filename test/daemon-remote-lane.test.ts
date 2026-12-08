// r59 remote-lane F1: the daemon injects its live `dispatchHosts` into the LaneManager, so a configured remote host
// reaches the 1단계 boundary ("not yet supported") instead of being refused as an unknown host.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Daemon } from "../src/daemon/daemon";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { CHANNEL as CH, discordBinding, makeHome, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { makeRepo } from "./helpers/git-fixtures";
import { removeRepoAndWorktrees } from "./helpers/lane-harness";

let home: TestHome;
let daemon: Daemon | undefined;

beforeEach(() => {
	home = makeHome("jabbu-daemon-remote-lane-");
	daemon = undefined;
});

afterEach(async () => {
	await daemon?.stop();
	home.remove();
});

async function boot(dispatchHosts: Record<string, { ssh: string; runtime: "ssh-omp" }> | undefined): Promise<Daemon> {
	const transport = new WaitingDiscordTransport();
	const sessions = new FakeSessionStore();
	const clock = { now: () => Date.now() };
	daemon = new Daemon({
		config: { ...home.config, ...(dispatchHosts === undefined ? {} : { dispatchHosts }), hostSessionCeiling: 0 },
		channels: [discordBinding(transport)],
		clock,
		log: createLogger({ sink: () => undefined, clock, redact }),
		ompVersion: "omp-test 0",
		bootId: "boot-remote-lane",
		stopDrainMs: 0,
		sweepMs: 3_600_000,
		gateSweepMs: 0,
		taskSweepMs: 0,
		driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
	});
	await daemon.start();
	return daemon;
}

function workStartTool(started: Daemon) {
	const tool = started.hostToolsFor(`discord/ch/${CH}`).find((candidate) => candidate.name === "jabbu_work_start");
	expect(tool).toBeDefined();
	return tool;
}

describe("daemon injects dispatchHosts into the lane manager (r59 remote-lane F1)", () => {
	let repos: string[] = [];

	beforeEach(() => {
		repos = [];
	});

	afterEach(() => {
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	test("a configured host without lane sessions is refused, an unknown host as unknown", async () => {
		const repo = makeRepo(repos);
		const started = await boot({ node2: { ssh: "node2", runtime: "ssh-omp" } });
		const tool = workStartTool(started);
		const signal = new AbortController().signal;
		await expect(tool?.execute({ title: "t", cwd: repo, host: "node2" }, { signal })).rejects.toThrow(
			"laneSessionRoot가 없어 레인을 둘 수 없습니다",
		);
		await expect(tool?.execute({ title: "t", cwd: repo, host: "ghost" }, { signal })).rejects.toThrow(
			"알 수 없는 호스트: ghost",
		);
	});

	test("without dispatchHosts the same host is unknown — the injection is what makes the difference", async () => {
		const repo = makeRepo(repos);
		const started = await boot(undefined);
		const tool = workStartTool(started);
		await expect(
			tool?.execute({ title: "t", cwd: repo, host: "node2" }, { signal: new AbortController().signal }),
		).rejects.toThrow("알 수 없는 호스트: node2");
	});
});
