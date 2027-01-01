import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { monitorOrigin } from "../src/core/origin-prefixes";
import type { Daemon } from "../src/daemon/daemon";
import { createLogger } from "../src/log";
import { type MonitorLedger, openMonitorLedger, specOfRow } from "../src/monitors/ledger";
import type { MonitorSpec } from "../src/monitors/spec";
import { clearFreeze, writeFreeze } from "../src/ops/freeze";
import { QUOTA_RECOVERY_CURSOR } from "../src/ops/quota-recovery";
import { redact } from "../src/redact";
import { CHANNEL, discordBinding, GUILD, makeHome, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

const HOUR = 60 * 60_000;
/** The daemon's clock starts here: the monitors fire on January 1, and `liftQuota` jumps two days ahead. */
const START = Date.UTC(2026, 5, 15);

/** Turns the event loop until `done` holds; fails after a bounded wait. */
async function until(done: () => boolean, what: string): Promise<void> {
	const deadline = performance.now() + 3_000;
	while (!done()) {
		if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
	}
}

describe("turning a monitor off drops its unsent prompt", () => {
	let home: TestHome;
	let daemon: Daemon;
	let transport: WaitingDiscordTransport;
	let offset: number;
	let prompts: string[];
	let drivers: FakeOmpDriver[];
	let holdTurns: boolean;
	const sessions = new FakeSessionStore();
	const now = () => Date.now() + offset;

	const startDaemon = async () => {
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		daemon = testDaemon({
			config: home.config,
			channels: [discordBinding(transport)],
			clock: { now },
			log: createLogger({ sink: () => {}, clock: { now }, redact }),
			sweepMs: HOUR,
			gateSweepMs: 0,
			pendingRetryMs: 0,
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns });
				const prompt = driver.prompt.bind(driver);
				driver.prompt = (text) => {
					prompts.push(text);
					return prompt(text);
				};
				drivers.push(driver);
				return driver;
			},
		});
		await daemon.start();
	};

	beforeEach(async () => {
		home = makeHome("jabbu-monitor-off-");
		offset = START - Date.now();
		prompts = [];
		drivers = [];
		holdTurns = false;
		await startDaemon();
	});
	afterEach(async () => {
		for (const driver of drivers) driver.release();
		await daemon.stop();
		home.remove();
	});

	const ledger = (): MonitorLedger => daemon.store.monitors;
	const add = (name: string, extra: Partial<MonitorSpec> = {}) =>
		ledger().addMonitor({
			name,
			trigger: { kind: "cron", schedule: "0 0 1 1 *", timezone: "UTC" },
			instruction: `DO-${name}`,
			overlap: "queue",
			enabled: true,
			channel: CHANNEL,
			...extra,
		});
	const setEnabled = (id: string, enabled: boolean, on: MonitorLedger = ledger()) => {
		const row = on.getMonitor(id);
		if (row === undefined) throw new Error("monitor gone");
		on.updateMonitor(id, { ...specOfRow(row), enabled });
	};
	const eventOf = (id: string) => ledger().listEvents({ monitorId: id })[0];
	const stageOf = (id: string) => [eventOf(id)?.stage, eventOf(id)?.error];
	const rowOf = (id: string) => daemon.store.getInbound(eventOf(id)?.inboundId ?? "");
	const sent = (name: string) => prompts.filter((text) => text.includes(`DO-${name}`)).length;
	const pendingFor = (id: string) => daemon.store.listInbound({ originKey: monitorOrigin(id), state: "pending" });

	const holdQuota = (...ids: string[]) =>
		daemon.store.setCursor(
			QUOTA_RECOVERY_CURSOR,
			JSON.stringify([
				{
					provider: "*",
					reason: "usage limit reached",
					hitAt: now(),
					resetAt: now() + HOUR,
					origins: ids.map(monitorOrigin),
				},
			]),
		);
	const liftQuota = async () => {
		offset += 48 * HOUR;
		await daemon.sweep();
	};
	/** Fires `ids` by hand and waits for their prompts to sit unsent in the ledger. */
	const fireHeld = async (...ids: string[]) => {
		for (const id of ids) ledger().admitManual(id);
		await daemon.sweep();
		await until(() => ids.every((id) => pendingFor(id).length === 1), "held prompts");
	};
	/** Runs `act` at the moment `id`'s event is marked dispatched, before its prompt is recorded. */
	const onDispatched = (id: string, act: () => void) => {
		const off = ledger().subscribe((event) => {
			if (event.monitorId !== id || event.stage !== "dispatched") return;
			off();
			act();
		});
	};
	const expectDropped = (id: string, rowId: string) => {
		expect(daemon.store.getInbound(rowId)?.state).toBe("discarded");
		expect(stageOf(id)).toEqual(["skipped", "disabled"]);
	};

	test("held by the quota limit: no prompt after turning off; other rows wait and still go", async () => {
		const noisy = add("noisy");
		const keeper = add("keeper");
		holdQuota(noisy.id, keeper.id);
		await fireHeld(noisy.id, keeper.id);
		const owner = "discord/ch/300000000000000009";
		daemon.store.ensureOrigin(owner, join(home.dir, "sessions", "owner"));
		daemon.store.recordInbound({ originKey: owner, platformMessageId: "owner-1", textRef: "owner text" });
		const rowId = rowOf(noisy.id)?.platformMessageId ?? "";

		setEnabled(noisy.id, false);

		expectDropped(noisy.id, rowId);
		expect(daemon.store.getInbound("owner-1")?.state).toBe("pending");
		expect(pendingFor(keeper.id)).toHaveLength(1);
		await liftQuota();
		await until(() => sent("keeper") === 1, "the other monitor's prompt");
		expect(sent("noisy")).toBe(0);
	});

	test("held by freeze: no prompt after turning off and unfreezing", async () => {
		const noisy = add("noisy");
		const keeper = add("keeper");
		holdQuota(noisy.id, keeper.id);
		await fireHeld(noisy.id, keeper.id);
		const rowId = rowOf(noisy.id)?.platformMessageId ?? "";
		writeFreeze(home.dir, { by: "test", now: now() });
		offset += 48 * HOUR; // the quota hold ends; only the freeze holds the rows now
		await daemon.stop();
		await startDaemon();
		expect(pendingFor(noisy.id)).toHaveLength(1);

		setEnabled(noisy.id, false);
		expectDropped(noisy.id, rowId);
		await daemon.stop();
		clearFreeze(home.dir, now());
		await startDaemon();

		await until(() => sent("keeper") === 1, "the other monitor's prompt");
		expect(sent("noisy")).toBe(0);
	});

	test("held by a restart drain: no prompt after turning off and restarting", async () => {
		const noisy = add("noisy");
		const keeper = add("keeper");
		onDispatched(keeper.id, () => daemon.setDraining(true));
		await fireHeld(noisy.id, keeper.id);
		const rowId = rowOf(noisy.id)?.platformMessageId ?? "";

		setEnabled(noisy.id, false);
		expectDropped(noisy.id, rowId);
		await daemon.stop();
		await startDaemon();

		await until(() => sent("keeper") === 1, "the other monitor's prompt");
		expect(sent("noisy")).toBe(0);
	});

	test("turned off from another connection (the command line)", async () => {
		const noisy = add("noisy");
		holdQuota(noisy.id);
		await fireHeld(noisy.id);
		const rowId = rowOf(noisy.id)?.platformMessageId ?? "";

		const cli = openMonitorLedger(join(home.dir, "jabbu.db"), { now });
		setEnabled(noisy.id, false, cli);
		cli.close();

		expectDropped(noisy.id, rowId);
		await liftQuota();
		expect(sent("noisy")).toBe(0);
	});

	test("turned off (and on again) between the dispatch mark and the prompt insert", async () => {
		const noisy = add("noisy");
		const flapping = add("flapping");
		onDispatched(noisy.id, () => setEnabled(noisy.id, false));
		onDispatched(flapping.id, () => {
			setEnabled(flapping.id, false);
			setEnabled(flapping.id, true);
		});

		ledger().admitManual(noisy.id);
		ledger().admitManual(flapping.id);
		await daemon.sweep();
		await until(() => eventOf(noisy.id)?.stage === "skipped" && eventOf(flapping.id)?.stage === "skipped", "skip");

		expect(stageOf(flapping.id)).toEqual(["skipped", "disabled"]);
		expect([rowOf(noisy.id), rowOf(flapping.id)]).toEqual([undefined, undefined]);
		expect(prompts).toEqual([]);
	});

	test("a removed monitor's unsent prompt never runs", async () => {
		const noisy = add("noisy");
		const keeper = add("keeper");
		holdQuota(noisy.id, keeper.id);
		await fireHeld(noisy.id, keeper.id);
		const rowId = rowOf(noisy.id)?.platformMessageId ?? "";

		ledger().removeMonitor(noisy.id);

		expect(daemon.store.getInbound(rowId)?.state).toBe("discarded");
		await liftQuota();
		await until(() => sent("keeper") === 1, "the other monitor's prompt");
		expect(sent("noisy")).toBe(0);
	});

	test("a monitor removed between the dispatch mark and the insert records no prompt", async () => {
		const noisy = add("noisy");
		onDispatched(noisy.id, () => ledger().removeMonitor(noisy.id));

		ledger().admitManual(noisy.id);
		await daemon.sweep();
		await daemon.sweep();

		expect(daemon.store.listInbound({ originKey: monitorOrigin(noisy.id) })).toEqual([]);
		expect(prompts).toEqual([]);
	});

	test("turning the monitor on again does not revive the dropped event", async () => {
		const noisy = add("noisy");
		holdQuota(noisy.id);
		await fireHeld(noisy.id);
		const rowId = rowOf(noisy.id)?.platformMessageId ?? "";

		setEnabled(noisy.id, false);
		setEnabled(noisy.id, true);
		await liftQuota();

		expectDropped(noisy.id, rowId);
		expect(sent("noisy")).toBe(0);
	});

	test("a turn already sent finishes and delivers", async () => {
		holdTurns = true;
		const noisy = add("noisy");
		ledger().admitManual(noisy.id);
		await daemon.sweep();
		await until(() => rowOf(noisy.id)?.state === "dispatched", "the sent turn");

		setEnabled(noisy.id, false);
		for (const driver of drivers) driver.release();

		await transport.waitForPosts((text) => text.includes("DO-noisy"));
		expect(sent("noisy")).toBe(1);
		expect(["authored", "delivered"]).toContain(eventOf(noisy.id)?.stage ?? "");
	});

	test("a one-shot switched off by its own fire still runs once the hold lifts", async () => {
		const once = add("once", { trigger: { kind: "at", at: new Date(now()).toISOString() } });
		holdQuota(once.id);
		await daemon.sweep();
		await until(() => pendingFor(once.id).length === 1, "held prompt");
		expect(ledger().getMonitor(once.id)?.enabled).toBe(false);

		await liftQuota();

		await until(() => sent("once") === 1, "the one-shot's prompt");
	});

	test("a fire by hand on a switched-off monitor still runs", async () => {
		const off = add("off", { enabled: false });
		ledger().admitManual(off.id);

		await daemon.sweep();

		await until(() => sent("off") === 1, "the manual prompt");
	});

	test("turning off and removing work on a database with no message ledger", () => {
		const dirs: string[] = [];
		const cli = openMonitorLedger(join(trackedTempDir(dirs, "jabbu-monitor-bare-"), "jabbu.db"));
		const spec = specOfRow(add("bare"));
		const bare = cli.addMonitor(spec);
		cli.admitManual(bare.id);

		setEnabled(bare.id, false, cli);
		expect(cli.listEvents({ monitorId: bare.id })[0]?.stage).toBe("skipped");
		expect(cli.removeMonitor(bare.id)).toBe(true);

		cli.close();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});
});
