import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INTERRUPTED_NOTICE } from "../src/channel/failure-notice";
import { waitForDrain } from "../src/cli/drain";
import type { Daemon } from "../src/daemon/daemon";
import { DRAIN_DEFERRED_COMMAND_TEXT } from "../src/daemon/daemon-constants";
import { callDaemon } from "../src/daemon/ipc";
import {
	RESTART_NOTICE_FILE,
	RESTART_NOTICE_STALE_MS,
	RESTART_NOTICE_TEXT,
	writeRestartMarker,
} from "../src/daemon/restart-notice";
import { renderStatusText } from "../src/daemon/status-render";
import { IpcNoResponse } from "../src/ipc-errors";
import { createLogger } from "../src/log";
import { CONTINUE_NOTICE, CONTINUE_PROMPT, RESTART_CUT_FILE, type RestartCut } from "../src/ops/recovery-restart-cut";
import { redact } from "../src/redact";
import { RESTART_CUT_CARD_TEXT } from "../src/safety/approval";
import {
	BOT,
	CHANNEL,
	discordBinding,
	ownerMessage as dmMessage,
	GUILD,
	makeHome,
	OWNER_DM,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { killSpawned, runCliCapture, runMain } from "./helpers/daemon-process";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { echoes, turnPrompt } from "./helpers/turn-prompt";

describe("drain", () => {
	const DM = OWNER_DM;
	const ORIGIN = `discord/dm/${DM}`;
	/** A server thread (its id is the id of the message that opened it) under `CHANNEL`. */
	const THREAD = "1700000000000000001";
	const clock = { now: () => Date.now() };

	let home: TestHome;
	let transport: WaitingDiscordTransport;
	let daemon: Daemon;
	let drivers: FakeOmpDriver[];
	let logs: string[];
	let waiters: Array<() => void>;
	const sessions = new FakeSessionStore();

	/** Resolves once `count` log lines carry `event=<event>` (subscribed before the action that logs it). */
	function untilLog(event: string, count = 1): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const check = () => {
			if (logs.filter((line) => line.includes(`event=${event}`)).length < count) return;
			waiters = waiters.filter((w) => w !== check);
			resolve();
		};
		waiters.push(check);
		check();
		return promise;
	}

	async function boot(holdTurns: boolean): Promise<Daemon> {
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		transport.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD });
		const started = testDaemon({
			config: home.config,
			channels: [discordBinding(transport)],
			clock,
			log: createLogger({
				sink: (line) => {
					logs.push(line);
					for (const waiter of [...waiters]) waiter();
				},
				clock,
				redact,
			}),
			bootId: `boot-${drivers.length}`,
			sweepMs: 3_600_000, // sweeps are driven by the test
			gateSweepMs: 0,
			stopDrainMs: 250, // held fake turns must not outwait the afterEach hook at shutdown
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns });
				drivers.push(driver);
				return driver;
			},
		});
		await started.start();
		return started;
	}

	function say(id: string, text: string): Promise<unknown> {
		return transport.emitMessage(dmMessage(id, text));
	}

	/** A held first turn that is running when this resolves. */
	async function bootBusy(text = "first"): Promise<void> {
		daemon = await boot(true);
		const started = untilLog("turn_start");
		await say("1700000000000000001", text);
		await started;
	}

	const sock = () => join(home.dir, "jabbu.sock");
	const hello = async () => {
		await say("1700000000000000001", "hello");
		await transport.waitForPosts((text) => echoes("hello")(text));
	};
	const approvalTool = () => {
		const tool = daemon.hostToolsFor(ORIGIN).find((t) => t.name === "jabbu_request_approval");
		if (!tool) throw new Error("tool missing");
		return tool;
	};

	const inboundState = (ts: string) => daemon.store.getInbound(`${DM}:${ts}`)?.state;

	beforeEach(() => {
		home = makeHome("jabbu-drain-");
		drivers = [];
		logs = [];
		waiters = [];
	});

	afterEach(async () => {
		killSpawned();
		await daemon.stop();
		home.remove();
	});

	test("--wait exits 0 once the running turn ends; meanwhile inbound stays pending and no monitor fires; the next process answers it", async () => {
		await bootBusy();

		const draining = untilLog("drain_started");
		// Smoke: a real `bun src/main.ts drain` process over the socket; the other drain calls run in-process.
		// Its count poll is 10 ms instead of 1 s, so the turn's end shows up without a wall-clock second.
		const cli = runMain(home.dir, ["drain", "--wait", "--timeout", "1"], {
			JABBU_TEST_HOOKS: "1",
			JABBU_TEST_DRAIN_POLL_MS: "10",
		});
		await draining;

		const deferred = untilLog("drain_deferred");
		await say("1700000000000000002", "second");
		await deferred;
		expect(inboundState("1700000000000000002")).toBe("pending");
		const monitor = daemon.store.monitors.addMonitor({
			name: "due",
			trigger: { kind: "at", at: new Date(Date.now() - 60_000).toISOString() },
			instruction: "x",
			overlap: "queue",
			enabled: true,
		});
		await daemon.sweep();
		expect(daemon.store.monitors.listEvents({ monitorId: monitor.id })).toEqual([]);
		expect(daemon.status().drain).toEqual({ turns: 1, hostTools: 0, approvals: 0 });
		expect(renderStatusText(daemon.status())).toContain("재시작 대기(drain) 중 · 진행 턴 1");

		drivers[0]?.release();
		const done = await cli;
		expect(done.stdout).toContain("drain_done turns=0 hostTools=0 approvals=0");
		expect(done.code).toBe(0);
		// No steer and no new prompt while draining: the second message is still waiting for the restart.
		expect(drivers[0]?.calls.filter((c) => c.startsWith("steer:") || c.startsWith("prompt:"))).toEqual([
			`prompt:${turnPrompt(ORIGIN, "first")}`,
		]);
		expect(inboundState("1700000000000000002")).toBe("pending");

		await daemon.stop();
		daemon = await boot(false);
		await transport.waitForPosts((text) => echoes("second")(text));
		expect(inboundState("1700000000000000002")).toBe("answered");
		expect(daemon.status().drain).toBeUndefined();
	});

	test("AC-A1: a drain answers !status at once with the drain line while another command stays pending", async () => {
		await bootBusy();
		expect((await runCliCapture(home.dir, ["drain"])).code).toBe(0);

		const deferred = untilLog("drain_deferred");
		await say("1700000000000000002", "!queue");
		await deferred;
		await say("1700000000000000003", "!status");
		await transport.waitForPosts((text) => text.includes("재시작 대기(drain) 중"));
		expect(inboundState("1700000000000000003")).toBe("answered");
		expect(inboundState("1700000000000000002")).toBe("pending");
	});

	test("drain defers M1, then !stop, then M2: after restart M1 is discarded without prompting and M2 runs", async () => {
		await bootBusy();
		expect((await runCliCapture(home.dir, ["drain"])).code).toBe(0);

		const d1 = untilLog("drain_deferred");
		await say("1700000000000000002", "cancel-me");
		await d1;
		const d2 = untilLog("drain_deferred", 2);
		await say("1700000000000000003", "!stop");
		await d2;
		const d3 = untilLog("drain_deferred", 3);
		await say("1700000000000000004", "after-stop");
		await d3;

		drivers[0]?.release();
		await daemon.stop();
		const promptsBeforeRestart = drivers.flatMap((d) => d.calls.filter((c) => c.startsWith("prompt:")));
		expect(promptsBeforeRestart.every((p) => !p.includes("cancel-me"))).toBe(true);

		daemon = await boot(false);
		await transport.waitForPosts((text) => echoes("after-stop")(text));
		expect(inboundState("1700000000000000002")).toBe("discarded");
		expect(daemon.store.getInbound(`${DM}:1700000000000000002`)?.opRef).toBe(`stop:${DM}:1700000000000000003`);
		expect(inboundState("1700000000000000004")).toBe("answered");
		expect(drivers.flatMap((d) => d.calls.filter((c) => c.startsWith("prompt:") && c.includes("cancel-me")))).toEqual(
			[],
		);
	});

	test("drain defers M1, then !new: after restart M1 is discarded without prompting", async () => {
		await bootBusy();
		expect((await runCliCapture(home.dir, ["drain"])).code).toBe(0);

		const d1 = untilLog("drain_deferred");
		await say("1700000000000000002", "stale-before-new");
		await d1;
		const d2 = untilLog("drain_deferred", 2);
		await say("1700000000000000003", "!new");
		await d2;

		drivers[0]?.release();
		await daemon.stop();
		daemon = await boot(false);
		await transport.waitForPosts((text) => text.includes("새 대화를 시작했습니다"));
		expect(inboundState("1700000000000000002")).toBe("discarded");
		expect(daemon.store.getInbound(`${DM}:1700000000000000002`)?.opRef).toBe(`new:${DM}:1700000000000000003`);
		expect(
			drivers.flatMap((d) => d.calls.filter((c) => c.startsWith("prompt:") && c.includes("stale-before-new"))),
		).toEqual([]);
	});

	test("not_started failure while a pending !stop is recorded in DB skips retry and cancels M1", async () => {
		const { OmpDriverError } = await import("../src/omp/driver");
		const { OriginMailbox } = await import("../src/core/mailbox");
		const { openBotStore, sessionDirFor } = await import("../src/core/origin");
		const { discordSentAt } = await import("../src/discord/backfill");
		const { mkdtempSync, rmSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const dir = mkdtempSync(join(tmpdir(), "jabbu-not-started-stop-"));
		const store = openBotStore(join(dir, "jabbu.db"), clock);
		const localDrivers: FakeOmpDriver[] = [];
		const localSessions = new FakeSessionStore();
		const m1Id = `${DM}:1700000000000000010`;
		const stopId = `${DM}:1700000000000000011`;
		const localLogs: string[] = [];
		const mailbox = new OriginMailbox({
			originKey: ORIGIN,
			store,
			clock,
			timezone: "Asia/Seoul",
			log: createLogger({ sink: (line) => localLogs.push(line), clock, redact }),
			statusProvider: () => "ok" as const,
			sentAt: discordSentAt,
			sessionDirFor: (key, epoch) => sessionDirFor(join(dir, "sessions"), key, epoch),
			driverFactory: (_origin, sessionDir) => {
				const driver = new (class extends FakeOmpDriver {
					override async prompt(text: string): Promise<string> {
						if (localDrivers.length === 1) {
							// Record a pending !stop concurrently right before the live child fails with not_started.
							store.recordInbound({
								originKey: ORIGIN,
								platformMessageId: stopId,
								textRef: "!stop",
								threadRef: `${DM}:-`,
							});
							throw new OmpDriverError("not_started", "child died before prompt");
						}
						return super.prompt(text);
					}
				})({ sessionDir, store: localSessions });
				localDrivers.push(driver);
				return driver;
			},
		});
		try {
			await mailbox.enqueue({
				platformMessageId: m1Id,
				originKey: ORIGIN,
				ownerVerified: true,
				text: "do-not-retry",
				threadRef: `${DM}:-`,
			});
			expect(localDrivers).toHaveLength(1);
			expect(store.getInbound(m1Id)).toMatchObject({ state: "discarded", opRef: `stop:${stopId}` });
			expect(store.getInbound(stopId)?.state).toBe("answered");
			expect(localDrivers.flatMap((d) => d.calls.filter((c) => c.startsWith("prompt:")))).toEqual([]);
		} finally {
			await mailbox.close();
			store.close();
			rmSync(dir, { recursive: true, force: true });
		}
		// Keep afterEach satisfied with an initialized daemon reference.
		daemon = await boot(false);
	});

	test("a timeout cancels the drain and exits 1; what waited is dispatched", async () => {
		await bootBusy();
		expect((await runCliCapture(home.dir, ["drain"])).code).toBe(0);
		const deferred = untilLog("drain_deferred");
		await say("1700000000000000002", "second");
		await deferred;

		const steered = untilLog("steer_delivered");
		const timedOut = await runCliCapture(home.dir, ["drain", "--wait", "--timeout", "0"]);
		expect(timedOut.code).toBe(1);
		expect(timedOut.stderr).toContain("timed out after 0 min, drain cancelled turns=1");
		await steered;
		expect(inboundState("1700000000000000002")).toBe("dispatched");
		expect(daemon.status().drain).toBeUndefined();
	});

	test("--cancel ends the drain and the waiting message starts its turn", async () => {
		daemon = await boot(false);
		expect((await runCliCapture(home.dir, ["drain"])).code).toBe(0);
		const deferred = untilLog("drain_deferred");
		await say("1700000000000000001", "hello");
		await deferred;
		expect(inboundState("1700000000000000001")).toBe("pending");

		const cancelled = await runCliCapture(home.dir, ["drain", "--cancel"]);
		expect(cancelled.code).toBe(0);
		expect(cancelled.stdout).toContain("drain cancelled");
		await transport.waitForPosts((text) => echoes("hello")(text));
		expect(inboundState("1700000000000000001")).toBe("answered");
	});

	test("--timeout without --wait, and --cancel combined with --wait/--timeout, are usage errors", async () => {
		daemon = await boot(false);
		const stray = await runCliCapture(home.dir, ["drain", "--timeout", "5"]);
		expect(stray.code).toBe(2);
		expect(stray.stderr).toContain("used with --wait");
		const cancelWait = await runCliCapture(home.dir, ["drain", "--cancel", "--wait"]);
		expect(cancelWait.code).toBe(2);
		expect(cancelWait.stderr).toContain("--cancel cannot be combined");
		const cancelTimeout = await runCliCapture(home.dir, ["drain", "--cancel", "--timeout", "5"]);
		expect(cancelTimeout.code).toBe(2);
		expect(cancelTimeout.stderr).toContain("--cancel cannot be combined");
		// Nothing was drained or cancelled by the refused runs.
		expect(daemon.status().drain).toBeUndefined();
	});

	const notices = (text: string) =>
		transport.posts((t) => t === text).map((p) => p.messageReference?.messageId ?? p.channelId);

	test("drain tells the active conversation in its thread; the next process says it is back; the marker is consumed", async () => {
		daemon = await boot(false);
		await hello();

		expect((await runCliCapture(home.dir, ["drain"])).code).toBe(0);
		await transport.waitForPosts((text) => text === RESTART_NOTICE_TEXT.draining);
		expect(notices(RESTART_NOTICE_TEXT.draining)).toEqual(["1700000000000000001"]);
		expect(existsSync(join(home.dir, RESTART_NOTICE_FILE))).toBe(true);

		await daemon.stop();
		daemon = await boot(false);
		await transport.waitForPosts((text) => text === RESTART_NOTICE_TEXT.back);
		expect(notices(RESTART_NOTICE_TEXT.back)).toEqual(["1700000000000000001"]);
		expect(existsSync(join(home.dir, RESTART_NOTICE_FILE))).toBe(false);
		expect(notices(RESTART_NOTICE_TEXT.cancelled)).toEqual([]);
	});

	test("a cancelled drain says so instead; a plain restart without a drain says nothing", async () => {
		daemon = await boot(false);
		await hello();
		expect((await runCliCapture(home.dir, ["drain"])).code).toBe(0);
		expect((await runCliCapture(home.dir, ["drain", "--cancel"])).code).toBe(0);
		await transport.waitForPosts((text) => text === RESTART_NOTICE_TEXT.cancelled);
		expect(existsSync(join(home.dir, RESTART_NOTICE_FILE))).toBe(false);

		await daemon.stop();
		const ready = untilLog("daemon_ready", 2);
		daemon = await boot(false);
		await ready;
		expect(notices(RESTART_NOTICE_TEXT.back)).toEqual([]);
	});

	test("restartNotice=false posts nothing; a stale marker is dropped silently", async () => {
		home.config.restartNotice = false;
		daemon = await boot(false);
		await hello();
		expect((await runCliCapture(home.dir, ["drain"])).code).toBe(0);
		expect(notices(RESTART_NOTICE_TEXT.draining)).toEqual([]);
		expect(existsSync(join(home.dir, RESTART_NOTICE_FILE))).toBe(false);

		await daemon.stop();
		home.config.restartNotice = true;
		writeRestartMarker(home.dir, {
			at: Date.now() - RESTART_NOTICE_STALE_MS - 1,
			threads: [`${DM}:1700000000000000001`],
		});
		const dropped = untilLog("restart_notice_dropped");
		daemon = await boot(false);
		await dropped;
		expect(notices(RESTART_NOTICE_TEXT.back)).toEqual([]);
		expect(existsSync(join(home.dir, RESTART_NOTICE_FILE))).toBe(false);
	});

	test("with restartNotice=false an owner message held by the drain is still told once per thread", async () => {
		home.config.restartNotice = false;
		daemon = await boot(false);
		expect((await runCliCapture(home.dir, ["drain"])).code).toBe(0);
		const first = untilLog("drain_deferred");
		await transport.emitMessage(dmMessage(THREAD, `<@${BOT}> hello`, { channel_id: CHANNEL, guild_id: GUILD }));
		await first;
		await transport.waitForPosts((text) => text === DRAIN_DEFERRED_COMMAND_TEXT);
		const second = untilLog("drain_deferred", 2);
		await transport.emitMessage(
			dmMessage("1700000000000000002", `<@${BOT}> again`, { channel_id: THREAD, guild_id: GUILD }),
		);
		await second;
		expect(notices(DRAIN_DEFERRED_COMMAND_TEXT)).toHaveLength(1);
		expect(notices(RESTART_NOTICE_TEXT.draining)).toEqual([]);
	});

	test("a waiting approval counts as a running host tool and a pending approval", async () => {
		daemon = await boot(false);
		const tool = approvalTool();
		void tool.execute({ summary: "force push main" }, { signal: new AbortController().signal });
		await transport.waitForPosts((text) => text.startsWith("🔐 승인 요청"));
		expect(await callDaemon(sock(), { op: "drain" })).toEqual({
			ok: true,
			draining: true,
			turns: 0,
			hostTools: 1,
			approvals: 1,
		});
		expect((await runCliCapture(home.dir, ["drain", "--wait", "--timeout", "0"])).code).toBe(1);
		expect(await callDaemon(sock(), { op: "drain_status" })).toMatchObject({ draining: false });
	}, 30_000);

	const BUSY = { ok: true as const, draining: true, turns: 1, hostTools: 1, approvals: 1 };
	const IDLE = { ok: true as const, draining: true, turns: 0, hostTools: 0, approvals: 0 };

	/** A fake daemon that stays busy until `idleAt` (ms) and a clock moved only by the wait's own sleeps. */
	function fakeWait(idleAt: number) {
		let clock = 0;
		const ops: string[] = [];
		return {
			ops,
			options: {
				call: async (op: "drain" | "drain_status" | "drain_cancel") => {
					ops.push(op);
					if (op === "drain_cancel") return { ...BUSY, draining: false };
					return clock >= idleAt ? IDLE : BUSY;
				},
				now: () => clock,
				sleep: async (ms: number) => {
					clock += ms;
				},
			},
		};
	}

	test("still busy at the cut limit: ok with cut, the drain is kept (no cancel)", async () => {
		const fake = fakeWait(Number.POSITIVE_INFINITY);
		const result = await waitForDrain({ ...fake.options, timeoutMin: 60, cutAfterMin: 5 });
		expect(result).toEqual({ ok: true, cut: true, counts: BUSY });
		expect(fake.ops).not.toContain("drain_cancel");
		// One status read per poll second until the 5-minute limit, nothing after it.
		expect(fake.ops.filter((op) => op === "drain_status")).toHaveLength(300);
	});

	test("empty before the cut limit: ok without cut", async () => {
		const fake = fakeWait(2_000);
		const result = await waitForDrain({ ...fake.options, timeoutMin: 60, cutAfterMin: 5 });
		expect(result).toEqual({ ok: true, counts: IDLE });
		expect(fake.ops).toEqual(["drain", "drain_status", "drain_status"]);
	});

	test("without cutAfterMin the timeout still cancels the drain", async () => {
		const fake = fakeWait(Number.POSITIVE_INFINITY);
		const result = await waitForDrain({ ...fake.options, timeoutMin: 1 });
		expect(result).toEqual({ ok: false, reason: "timeout", counts: BUSY });
		expect(fake.ops.at(-1)).toBe("drain_cancel");
	});

	const STAMP = "20261112-210000";
	const cutCards = () =>
		transport.calls.filter((c) => c.method === "editMessage" && (c.content ?? "").includes(RESTART_CUT_CARD_TEXT));

	async function busyWithApprovals(summaries: string[]): Promise<void> {
		await bootBusy("long job");
		const tool = approvalTool();
		for (const [i, summary] of summaries.entries()) {
			void tool.execute({ summary }, { signal: new AbortController().signal });
			await transport.waitForPosts((text) => text.startsWith("🔐 승인 요청"), i + 1);
		}
	}

	test("a drain cancelled after a successful cut settles the cut approval waits as timeouts", async () => {
		await bootBusy("long job");
		const tool = approvalTool();
		const abort = new AbortController();
		const asked = tool.execute({ summary: "force push main" }, { signal: abort.signal });
		try {
			await transport.waitForPosts((text) => text.startsWith("🔐 승인 요청"), 1);
			expect(await callDaemon(sock(), { op: "drain" })).toMatchObject({ draining: true, turns: 1, approvals: 1 });
			expect(await callDaemon(sock(), { op: "drain_cut", applyStamp: STAMP })).toEqual({
				ok: true,
				opRefs: 1,
				approvals: 1,
			});
			expect(cutCards()).toHaveLength(1);

			// The cut cards are withdrawn and the wait is still open — cancelling the drain must settle it as a timeout,
			// not leave it unanswerable until the 30-minute approval timeout.
			expect(await callDaemon(sock(), { op: "drain_cancel" })).toMatchObject({ ok: true, draining: false });
			const settled = await Promise.race([
				asked,
				// sleep-ok: without the fix the wait never settles; the race bounds the failure instead of hanging the file
				new Promise<string>((resolve) => setTimeout(() => resolve("NOT_SETTLED"), 2_000)),
			]);
			expect(settled).toBe("denied (timeout)");
			// The card is rewritten with the timeout line, not left on the restart-cancelled text.
			expect(
				transport.calls.filter(
					(c) => c.method === "editMessage" && (c.content ?? "").includes("⌛ 시간 초과: 거절로 처리됨"),
				),
			).toHaveLength(1);
		} finally {
			// Without the fix the wait never settles and its 30-minute timer keeps the test process alive: abort the
			// ask (a no-op once settled) and release the held turn so the failure stays a failure, not a hang.
			abort.abort();
			drivers[0]?.release();
		}
	});

	test("records the dispatched turn atomically (0600, no temp file left) and withdraws each pending card once", async () => {
		await busyWithApprovals(["force push main", "delete branch x"]);
		expect(await callDaemon(sock(), { op: "drain" })).toMatchObject({ draining: true, turns: 1, approvals: 2 });
		const cut = await callDaemon(sock(), { op: "drain_cut", applyStamp: STAMP });
		expect(cut).toEqual({ ok: true, opRefs: 1, approvals: 2 });

		const path = join(home.dir, RESTART_CUT_FILE);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(readdirSync(home.dir).filter((name) => name.startsWith(`${RESTART_CUT_FILE}.tmp-`))).toEqual([]);
		const record = JSON.parse(readFileSync(path, "utf8")) as RestartCut;
		const row = daemon.store.getInbound(`${DM}:1700000000000000001`);
		expect(record.applyStamp).toBe(STAMP);
		expect(record.opRefs).toEqual([{ originKey: ORIGIN, opRef: row?.opRef ?? "missing", approval: "force push main" }]);
		// One cancellation per pending request, on its own card; the drain itself stays on for the restart.
		const cards = transport.posts((text) => text.startsWith("🔐 승인 요청")).map((p) => p.id);
		expect(cutCards().map((c) => (c.method === "editMessage" ? c.messageId : ""))).toEqual(cards);
		expect(logs.filter((line) => line.includes("event=drain_cut "))).toHaveLength(1);
		expect(await callDaemon(sock(), { op: "drain_status" })).toMatchObject({ draining: true });
	});

	test("a dispatched command-op row (lane:, task:, /compact) is not recorded as a cut turn", async () => {
		await busyWithApprovals([]);
		for (const [id, opRef] of [
			["L1", "lane:work:1"],
			["T1", "task:T-1"],
			["C1", "compact:C1"],
		] as const) {
			daemon.store.recordInbound({
				originKey: ORIGIN,
				platformMessageId: id,
				textRef: "x",
				threadRef: `${DM}:${id}`,
			});
			daemon.store.markDispatched(id, { opRef, entryCursor: null });
		}
		await callDaemon(sock(), { op: "drain" });
		expect(await callDaemon(sock(), { op: "drain_cut", applyStamp: STAMP })).toMatchObject({ ok: true, opRefs: 1 });
		const record = JSON.parse(readFileSync(join(home.dir, RESTART_CUT_FILE), "utf8")) as RestartCut;
		expect(record.opRefs.map((entry) => entry.opRef)).toEqual([
			daemon.store.getInbound(`${DM}:1700000000000000001`)?.opRef ?? "missing",
		]);
	});

	test("the next process resumes the cut turn once in the same thread instead of the interrupted notice", async () => {
		await busyWithApprovals([]);
		await callDaemon(sock(), { op: "drain" });
		expect(await callDaemon(sock(), { op: "drain_cut", applyStamp: STAMP })).toMatchObject({ ok: true, opRefs: 1 });
		await daemon.stop();

		const continued = untilLog("recovery_continued");
		daemon = await boot(false);
		await continued;
		await transport.waitForPosts((text) => echoes(CONTINUE_PROMPT)(text));
		expect(
			transport.posts((text) => text === CONTINUE_NOTICE).map((p) => p.messageReference?.messageId ?? p.channelId),
		).toEqual(["1700000000000000001"]);
		expect(transport.posts((text) => text === INTERRUPTED_NOTICE)).toEqual([]);
		expect(daemon.store.getInbound(`cut-${DM}:1700000000000000001`)?.state).toBe("answered");
		expect(logs.filter((line) => /event=recovery_done .* continued=1 unknown=0$/.test(line))).toHaveLength(1);
	});

	test("a failed write answers no ok and leaves the cards alone; no drain answers no ok either", async () => {
		await busyWithApprovals(["force push main"]);
		expect(await callDaemon(sock(), { op: "drain_cut", applyStamp: STAMP })).toEqual({
			ok: false,
			error: "not draining",
		});
		// A directory under the record's name makes the final rename fail.
		mkdirSync(join(home.dir, RESTART_CUT_FILE));
		writeFileSync(join(home.dir, RESTART_CUT_FILE, "keep"), "");
		expect(await callDaemon(sock(), { op: "drain" })).toMatchObject({ draining: true });
		expect(await callDaemon(sock(), { op: "drain_cut", applyStamp: STAMP })).toMatchObject({ ok: false });
		expect(cutCards()).toEqual([]);
		expect(readdirSync(home.dir).filter((name) => name.startsWith(`${RESTART_CUT_FILE}.tmp-`))).toEqual([]);
		expect(logs.filter((line) => line.includes("event=drain_cut_failed"))).toHaveLength(1);
		expect(daemon.status().drain?.approvals).toBe(1);
	});

	test("an omp install the omp_runtime gate opens on is listed by the daemon's own status", async () => {
		home.config.ompExecutable = join(home.dir, "no-such-omp");
		daemon = await boot(false);
		expect(daemon.status().openGates.map((gate) => gate.name)).toContain("omp_runtime");
	});
});

const BUSY = { ok: true as const, draining: true, turns: 1, hostTools: 0, approvals: 0 };
const QUIET = { timeoutMin: 60, now: () => 0, sleep: async () => undefined };

describe("waitForDrain", () => {
	test("a status read that throws after the drain was accepted cancels the drain", async () => {
		const ops: string[] = [];
		const result = await waitForDrain({
			call: async (op) => {
				ops.push(op);
				if (op === "drain_status") throw new Error("ipc timeout after 10000ms");
				return op === "drain_cancel" ? { ...BUSY, draining: false } : BUSY;
			},
			...QUIET,
		});
		expect(ops).toEqual(["drain", "drain_status", "drain_cancel"]);
		expect(result).toEqual({
			ok: false,
			reason: "unreachable",
			error: "ipc timeout after 10000ms; drain cancelled",
		});
	});

	test("a failing cancel is reported with the original error", async () => {
		const result = await waitForDrain({
			call: async (op) => {
				if (op === "drain") return BUSY;
				throw new Error(op === "drain_status" ? "socket gone" : "still gone");
			},
			...QUIET,
		});
		expect(result).toEqual({
			ok: false,
			reason: "unreachable",
			error: "socket gone; drain cancel failed: still gone",
		});
	});

	test("a drain request lost to a timeout (IpcNoResponse) cancels the drain it may hold", async () => {
		const ops: string[] = [];
		const result = await waitForDrain({
			call: async (op) => {
				ops.push(op);
				if (op === "drain") throw new IpcNoResponse("ipc timeout after 10000ms");
				return { ...BUSY, draining: false };
			},
			...QUIET,
		});
		expect(ops).toEqual(["drain", "drain_cancel"]);
		expect(result).toEqual({
			ok: false,
			reason: "unreachable",
			error: "ipc timeout after 10000ms; drain cancelled",
		});
	});

	test("a drain request that itself fails sends no cancel", async () => {
		const ops: string[] = [];
		const result = await waitForDrain({
			call: async (op) => {
				ops.push(op);
				throw new Error("ENOENT");
			},
			timeoutMin: 60,
		});
		expect(ops).toEqual(["drain"]);
		expect(result).toEqual({ ok: false, reason: "unreachable", error: "ENOENT" });
	});
});
