import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Daemon } from "../src/daemon/daemon";
import { DRAIN_CONTROL_REFUSED_TEXT, DRAIN_DEFERRED_COMMAND_TEXT } from "../src/daemon/daemon-constants";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import {
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	OWNER_DM,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { makeRepo } from "./helpers/git-fixtures";
import { removeRepoAndWorktrees } from "./helpers/lane-harness";
import { until } from "./helpers/process-wait";
import { echoes } from "./helpers/turn-prompt";

const DRAIN_REFUSED_ROUTINE = "재시작 대기(drain) 중이라 실행하지 않았습니다.";

// qa-aj: a restart drain neither starts routines nor lets lane/[TASK] controls change state or reach omp after the restart.
describe("qa-aj drain boundary", () => {
	const DM_ORIGIN = `discord/dm/${OWNER_DM}`;
	const CH_ORIGIN = `discord/ch/${CHANNEL}`;
	let home: TestHome;
	let repos: string[];
	let daemon: Daemon | undefined;
	let transport: WaitingDiscordTransport;
	let routineDrivers: FakeOmpDriver[];
	let logCount: Map<string, number>;

	beforeEach(() => {
		home = makeHome("jabbu-qa-aj-drain-");
		repos = [];
		transport = new WaitingDiscordTransport();
		routineDrivers = [];
		logCount = new Map();
		daemon = undefined;
	});

	afterEach(async () => {
		for (const driver of routineDrivers) driver.release();
		await daemon?.stop();
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	async function startDaemon(withRoutine = false): Promise<Daemon> {
		const sessions = new FakeSessionStore();
		const clock = { now: () => Date.now() };
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		if (withRoutine)
			(home.config as { routines?: unknown }).routines = {
				selfRetro: { enabled: true, cron: "0 0 1 1 *", channel: CHANNEL },
			};
		const started: Daemon = testDaemon({
			config: home.config,
			channels: [discordBinding(transport)],
			log: createLogger({
				sink: (line) => {
					const event = /event=(\S+)/.exec(line)?.[1];
					if (event !== undefined) logCount.set(event, (logCount.get(event) ?? 0) + 1);
				},
				clock,
				redact,
			}),
			driverFactory: (originKey, sessionDir) => {
				started.cwdFor(originKey);
				const routine = originKey.startsWith("jabbu/routine/");
				const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: routine });
				if (routine) routineDrivers.push(driver);
				return driver;
			},
		});
		daemon = started;
		await started.start();
		return started;
	}

	const logged = (event: string): number => logCount.get(event) ?? 0;
	const notices = (text: string) => transport.posts((posted) => posted === text);

	/** Starts lane `ask` from the channel and returns its thread id. */
	async function startLane(d: Daemon): Promise<string> {
		const repo = makeRepo(repos);
		await d.inject({ origin: CH_ORIGIN, asOwner: true, text: `작업: ask @${repo}` });
		await transport.waitForPosts((text) => text.startsWith("ECHO 작업:"));
		const lane = d.store.getLane("ask");
		expect(lane?.status).toBe("working");
		return (lane?.threadRef ?? "").split(":")[1] ?? "";
	}

	const stateOf = (d: Daemon, text: string): string | undefined =>
		d.store
			.listInbound({})
			.reverse()
			.find((row) => row.textRef === text)?.state;

	describe("routine run (#27)", () => {
		test("is refused while draining; a running routine counts into drainCounts().turns", async () => {
			const d = await startDaemon(true);
			const running = d.routineRun("selfRetro");
			await until(() => d.drainCounts().turns === 1, "the held routine turn is counted");
			d.setDraining(true);
			expect(await d.routineRun("selfRetro")).toEqual({ ok: false, text: DRAIN_REFUSED_ROUTINE });
			expect(d.drainCounts().turns).toBe(1);
			for (const driver of routineDrivers) driver.release();
			expect((await running).ok).toBe(true);
			expect(d.drainCounts().turns).toBe(0);
		});

		test("control: outside a drain the routine starts", async () => {
			const d = await startDaemon(true);
			const running = d.routineRun("selfRetro");
			await until(() => routineDrivers.length === 1, "the routine driver exists");
			expect(d.drainCounts().turns).toBe(1);
			for (const driver of routineDrivers) driver.release();
			expect((await running).ok).toBe(true);
		});
	});

	describe("lane and [TASK] controls during a drain (#28)", () => {
		test("a working lane's 멈춰 and !prwatch are discarded at once, say so once, and never reach omp after the release", async () => {
			const d = await startDaemon();
			const thread = await startLane(d);
			d.setDraining(true);
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "멈춰", thread });
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "!prwatch off ask", thread });
			await until(() => logged("drain_control_refused") === 2, "both controls refused");
			expect(d.store.getLane("ask")?.status).toBe("working");
			expect([stateOf(d, "멈춰"), stateOf(d, "!prwatch off ask")]).toEqual(["discarded", "discarded"]);
			expect(d.store.listInbound({ state: "pending" })).toHaveLength(0);
			await transport.waitForPosts((text) => text === DRAIN_CONTROL_REFUSED_TEXT);
			// Release: an ordinary message after them is the barrier proving nothing earlier was delivered.
			d.setDraining(false);
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "마커 메시지", thread });
			await transport.waitForPosts((text) => text.includes("ECHO 마커 메시지"));
			expect(
				transport.posts((text) => text.includes("ECHO 멈춰") || text.includes("ECHO !prwatch off ask")),
			).toHaveLength(0);
			expect(notices(DRAIN_CONTROL_REFUSED_TEXT)).toHaveLength(1);
			expect(d.store.getLane("ask")?.status).toBe("working");
		});

		test("a paused lane's 계속 is discarded and the lane stays paused", async () => {
			const d = await startDaemon();
			const thread = await startLane(d);
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "멈춰", thread });
			await until(() => d.store.getLane("ask")?.status === "paused", "the lane pauses");
			d.setDraining(true);
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "계속", thread });
			await until(() => logged("drain_control_refused") === 1, "계속 refused");
			expect(d.store.getLane("ask")?.status).toBe("paused");
			expect(stateOf(d, "계속")).toBe("discarded");
			expect(d.store.listInbound({ state: "pending" })).toHaveLength(0);
		});

		test("control: outside a drain 계속 resumes the paused lane", async () => {
			const d = await startDaemon();
			const thread = await startLane(d);
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "멈춰", thread });
			await until(() => d.store.getLane("ask")?.status === "paused", "the lane pauses");
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "계속", thread });
			await until(() => d.store.getLane("ask")?.status === "working", "the lane resumes");
			expect(logged("drain_control_refused")).toBe(0);
		});

		test("a closed lane's !reopen is discarded and the lane stays closed", async () => {
			const d = await startDaemon();
			const thread = await startLane(d);
			d.store.transitionLane("ask", "done-claimed", { event: "claim" });
			d.store.transitionLane("ask", "closed", { event: "closed" });
			d.setDraining(true);
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "!reopen", thread });
			await until(() => logged("drain_control_refused") === 1, "!reopen refused");
			expect(d.store.getLane("ask")?.status).toBe("closed");
			expect(stateOf(d, "!reopen")).toBe("discarded");
			expect(d.store.listInbound({ state: "pending" })).toHaveLength(0);
		});

		test("a 작업: trigger is refused with the control notice and starts no lane", async () => {
			const d = await startDaemon();
			const repo = makeRepo(repos);
			d.setDraining(true);
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: `작업: other @${repo}` });
			await transport.waitForPosts((text) => text === DRAIN_CONTROL_REFUSED_TEXT);
			expect(d.store.getLane("other")).toBeUndefined();
			expect(d.store.listInbound({ state: "pending" })).toHaveLength(0);
		});
	});

	describe("ordinary conversation during a drain", () => {
		test("an ordinary message stays pending with one deferral notice and is processed after the release", async () => {
			const d = await startDaemon();
			const { threadRef } = await d.inject({ origin: DM_ORIGIN, asOwner: true, text: "첫 메시지" });
			await transport.waitForPosts(echoes("첫 메시지"));
			const thread = threadRef.split(":")[1] ?? "";
			d.setDraining(true);
			await d.inject({ origin: DM_ORIGIN, asOwner: true, text: "보류될 메시지", thread });
			await transport.waitForPosts((text) => text === DRAIN_DEFERRED_COMMAND_TEXT);
			expect(stateOf(d, "보류될 메시지")).toBe("pending");
			expect(notices(DRAIN_CONTROL_REFUSED_TEXT)).toHaveLength(0);
			d.setDraining(false);
			await transport.waitForPosts(echoes("보류될 메시지"));
			expect(stateOf(d, "보류될 메시지")).toBe("answered");
		});

		test("!new during a drain closes no follow-up wait and stays pending; outside a drain it closes them", async () => {
			const d = await startDaemon();
			const thread = "900000000000000002";
			const threadRef = `${CHANNEL}:${thread}`;
			transport.setChannel({ id: thread, type: 11, parentId: CHANNEL, guildId: GUILD });
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "첫 메시지", thread });
			await transport.waitForPosts(echoes("첫 메시지"));
			d.store.followups.arm({
				origin: `${CH_ORIGIN}/t/${thread}`,
				threadRef,
				label: "대기",
				now: Date.now(),
				ttlMs: 3_600_000,
			});
			d.setDraining(true);
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "!new", thread });
			await transport.waitForPosts((text) => text === DRAIN_DEFERRED_COMMAND_TEXT);
			expect(d.store.followups.openCount(threadRef)).toBe(1);
			expect(stateOf(d, "!new")).toBe("pending");
			// Control: the same command with no drain ends the thread's waiting.
			d.store.discard(d.store.listInbound({ state: "pending" })[0]?.platformMessageId ?? "");
			d.setDraining(false);
			await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "!new", thread });
			await until(() => d.store.followups.openCount(threadRef) === 0, "the wait closes without a drain");
		});
	});
});
