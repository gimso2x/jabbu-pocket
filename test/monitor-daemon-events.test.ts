import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { monitorOrigin } from "../src/core/origin-prefixes";
import type { InboundRecord } from "../src/core/types";
import type { Daemon } from "../src/daemon/daemon";
import { createLogger } from "../src/log";
import { type MonitorEventRow, specOfRow } from "../src/monitors/ledger";
import type { MonitorSchedulerDeps } from "../src/monitors/scheduler";
import type { MonitorSpec, MonitorTrigger } from "../src/monitors/spec";
import { redact } from "../src/redact";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { type MonitorRig, makeMonitorRig } from "./helpers/monitor-rig";
import { within } from "./helpers/within";
import { writeExecScript } from "./helpers/write-exec-script";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const CHANNEL_ID = "300000000000000001";
const OWNER_CHANNEL = "300000000000000009";
const BACKOFFS = [10 * MINUTE, HOUR, 4 * HOUR];

/** A script that logs one line per run, signals that it started, then exits with the code written to its gate. */
function gatedScript(dir: string, scriptsRoot: string, name: string) {
	const runs = join(dir, `${name}.runs`);
	const started = join(dir, `${name}.started`);
	const gate = join(dir, `${name}.gate`);
	execFileSync("mkfifo", [started, gate]);
	const path = writeExecScript(
		scriptsRoot,
		`${name}.sh`,
		`#!/bin/sh\necho run >> "${runs}"\necho up > "${started}"\nread code < "${gate}"\necho out\nexit "$code"\n`,
	);
	return {
		path,
		runs: () => lineCount(runs),
		started: () => within(readFile(started, "utf8"), 5_000, `${name} to start`),
		finish: (code = 0) => within(writeFile(gate, `${code}\n`), 5_000, `${name} to read its gate`),
	};
}

const lineCount = (path: string): number => (existsSync(path) ? readFileSync(path, "utf8").split("\n").length - 1 : 0);

describe("monitor events: retries, disable, drain", () => {
	let rig: MonitorRig;
	let routed: InboundRecord[];

	beforeEach(() => {
		rig = makeMonitorRig("jabbu-monitor-events-");
		rig.store.setOwnerHome({ platform: "discord", conversationId: OWNER_CHANNEL });
		routed = [];
	});
	afterEach(() => rig.cleanup());

	const add = (name: string, trigger: MonitorTrigger, extra: Partial<MonitorSpec> = {}) =>
		rig.store.monitors.addMonitor({
			name,
			trigger,
			instruction: "x",
			overlap: "queue",
			enabled: true,
			channel: CHANNEL_ID,
			...extra,
		});
	/** A verbatim cron command that never comes due by itself. */
	const commandMonitor = (name: string, command: string) =>
		add(name, { kind: "cron", schedule: "0 0 1 1 *", timezone: "UTC", command: [command] }, { deliver: "verbatim" });
	const turnMonitor = (name: string) => add(name, { kind: "cron", schedule: "0 0 1 1 *", timezone: "UTC" });
	const loggedCommand = (name: string, body = "echo out") => {
		const runs = join(rig.dir, `${name}.runs`);
		const path = rig.writeScript(`${name}.sh`, `#!/bin/sh\necho run >> "${runs}"\n${body}\n`);
		return { path, runs: () => lineCount(runs) };
	};
	const gated = (name: string) => gatedScript(rig.dir, join(rig.dir, "scripts"), name);

	/** A router that records the prompt in the ledger and leaves the turn running (`dispatched`) or unsent (`pending`). */
	const ledgerRouter = (state: "dispatched" | "pending"): MonitorSchedulerDeps["router"] => ({
		route: async (record) => {
			routed.push(record);
			rig.store.ensureOrigin(record.originKey, "sessions/e1");
			rig.store.recordInbound({
				originKey: record.originKey,
				platformMessageId: record.platformMessageId,
				textRef: record.text,
				...(record.threadRef === undefined ? {} : { threadRef: record.threadRef }),
			});
			if (state === "dispatched")
				rig.store.markDispatched(record.platformMessageId, { opRef: record.platformMessageId, entryCursor: null });
		},
		newEpochIfIdle: async () => false,
	});
	const answer = (record: InboundRecord | undefined, text: string) => {
		if (record === undefined) throw new Error("no routed turn");
		rig.store.recordAnswer({
			originKey: record.originKey,
			opRef: record.platformMessageId,
			threadRef: record.threadRef ?? "",
			parts: [text],
		});
	};

	const only = (monitorId: string): MonitorEventRow => {
		const events = rig.store.monitors.listEvents({ monitorId });
		expect(events).toHaveLength(1);
		return events[0] as MonitorEventRow;
	};
	const setEnabledByOwner = (monitorId: string, enabled: boolean) => {
		const row = rig.store.monitors.getMonitor(monitorId);
		if (row === undefined) throw new Error("monitor gone");
		rig.store.monitors.updateMonitor(monitorId, { ...specOfRow(row), enabled });
	};
	const deliveries = (monitorId: string) => rig.store.listDeliveries({ originKey: monitorOrigin(monitorId) });
	const notices = (monitorId: string) =>
		deliveries(monitorId).filter((row) => row.body.includes("재시도를 멈췄습니다"));
	/** Lets every pending report expire, then runs the tick that settles it. */
	const expireReports = async () => {
		rig.clock.advance(25 * HOUR);
		rig.store.sweepExpired();
		await rig.tick();
	};
	const passBackoffs = async () => {
		for (const backoff of BACKOFFS) {
			rig.clock.advance(backoff);
			await rig.tick();
		}
	};

	describe("expired publication", () => {
		test("a cron command whose report expired is not run again; one notice goes out", async () => {
			const command = loggedCommand("report");
			const monitor = commandMonitor("report", command.path);
			rig.store.monitors.admitManual(monitor.id);
			await rig.tick();
			expect(only(monitor.id).stage).toBe("authored");

			await expireReports();
			await passBackoffs();

			expect(command.runs()).toBe(1);
			expect([only(monitor.id).stage, only(monitor.id).error]).toEqual(["failed_no_retry", "delivery_expired"]);
			expect(notices(monitor.id)).toHaveLength(1);
		});

		test("script verbatim and turn reports keep their retry", async () => {
			rig.makeScheduler({ router: ledgerRouter("dispatched") });
			const script = add(
				"watch",
				{ kind: "script", command: [rig.writeScript("never.sh", "#!/bin/sh\nexit 1\n")], intervalMs: 1000 * HOUR },
				{ deliver: "verbatim" },
			);
			const turn = turnMonitor("turn");
			rig.store.monitors.admitManual(script.id, "payload");
			rig.store.monitors.admitManual(turn.id);
			await rig.tick();
			answer(routed[0], "report");
			expect([only(script.id).stage, only(turn.id).stage]).toEqual(["authored", "authored"]);

			await expireReports();

			expect([only(script.id).stage, only(turn.id).stage]).toEqual(["failed", "failed"]);
		});
	});

	describe("turning a monitor off", () => {
		test("editing a spent one-shot keeps its pending retry", async () => {
			let calls = 0;
			rig.makeScheduler({
				router: {
					route: async () => {
						calls += 1;
						throw new Error("boom");
					},
					newEpochIfIdle: async () => false,
				},
			});
			const monitor = add("once", { kind: "at", at: new Date(rig.clock.now()).toISOString() });
			await rig.tick();
			expect([rig.store.monitors.getMonitor(monitor.id)?.enabled, only(monitor.id).stage]).toEqual([false, "failed"]);

			const row = rig.store.monitors.getMonitor(monitor.id);
			if (row === undefined) throw new Error("monitor gone");
			rig.store.monitors.updateMonitor(monitor.id, { ...specOfRow(row), instruction: "y" });
			expect(only(monitor.id).stage).toBe("failed");
			rig.clock.advance(BACKOFFS[0] as number);
			await rig.tick();

			expect(calls).toBe(2);
		});

		test("turning off an enabled monitor drops its queued retry", async () => {
			rig.makeScheduler({ router: ledgerRouter("dispatched") });
			const monitor = turnMonitor("turn");
			rig.store.monitors.admitManual(monitor.id);
			await rig.tick();
			rig.store.failMonitorEvent(only(monitor.id).eventId, "[turn failed] boom");

			setEnabledByOwner(monitor.id, false);

			expect([only(monitor.id).stage, only(monitor.id).error]).toEqual(["skipped", "disabled"]);
		});

		test("a command running while turned off still posts its success", async () => {
			const command = gated("slow");
			const monitor = commandMonitor("slow", command.path);
			rig.store.monitors.admitManual(monitor.id);
			rig.scheduler.kick();
			await command.started();
			setEnabledByOwner(monitor.id, false);
			await command.finish();
			await rig.scheduler.idle();

			expect(command.runs()).toBe(1);
			expect([only(monitor.id).stage, only(monitor.id).error]).toEqual(["authored", "disabled"]);
			expect(deliveries(monitor.id).map((row) => row.body)).toEqual(["⏰ slow\nout"]);
		});

		test("a turn failing after it was turned off is not retried, also after turning it on again", async () => {
			rig.makeScheduler({ router: ledgerRouter("dispatched") });
			const monitor = turnMonitor("turn");
			rig.store.monitors.admitManual(monitor.id);
			await rig.tick();

			setEnabledByOwner(monitor.id, false);
			rig.store.failMonitorEvent(only(monitor.id).eventId, "[turn failed] boom");
			setEnabledByOwner(monitor.id, true);
			await passBackoffs();

			expect(routed).toHaveLength(1);
			expect([only(monitor.id).stage, only(monitor.id).error, only(monitor.id).nextAttemptAt]).toEqual([
				"skipped",
				"disabled",
				null,
			]);
			expect(notices(monitor.id)).toHaveLength(0);
		});

		test("a turn answered after it was turned off is not re-run when its report expires", async () => {
			rig.makeScheduler({ router: ledgerRouter("dispatched") });
			const monitor = turnMonitor("turn");
			rig.store.monitors.admitManual(monitor.id);
			await rig.tick();

			setEnabledByOwner(monitor.id, false);
			answer(routed[0], "report");
			expect(only(monitor.id).stage).toBe("authored");
			setEnabledByOwner(monitor.id, true);
			await expireReports();
			await passBackoffs();

			expect(routed).toHaveLength(1);
			expect([only(monitor.id).stage, only(monitor.id).error]).toEqual(["skipped", "disabled"]);
		});

		test("a script report waiting to be posted is not retried once the monitor is off", async () => {
			const script = add(
				"watch",
				{ kind: "script", command: [rig.writeScript("never.sh", "#!/bin/sh\nexit 1\n")], intervalMs: 1000 * HOUR },
				{ deliver: "verbatim" },
			);
			rig.store.monitors.admitManual(script.id, "payload");
			await rig.tick();

			setEnabledByOwner(script.id, false);
			await expireReports();
			setEnabledByOwner(script.id, true);
			await passBackoffs();

			expect([only(script.id).stage, only(script.id).error]).toEqual(["skipped", "disabled"]);
			expect(deliveries(script.id)).toHaveLength(1);
		});

		for (const reenable of [false, true])
			test(`a command cut off by a restart is not run again once turned off${reenable ? " and on again" : ""}`, async () => {
				const command = gated("cut");
				const monitor = commandMonitor("cut", command.path);
				rig.store.monitors.admitManual(monitor.id);
				rig.scheduler.kick();
				await command.started();
				setEnabledByOwner(monitor.id, false);
				rig.scheduler.stop();
				await rig.scheduler.idle();
				if (reenable) setEnabledByOwner(monitor.id, true);

				const next = rig.makeScheduler({}, false);
				expect(next.start()).toBe(0);
				await rig.tick();

				expect(command.runs()).toBe(1);
				expect([only(monitor.id).stage, only(monitor.id).error]).toEqual(["skipped", "disabled"]);
			});

		test("a command cut off by a restart of a monitor left on runs again", async () => {
			const command = gated("cut");
			const monitor = commandMonitor("cut", command.path);
			rig.store.monitors.admitManual(monitor.id);
			rig.scheduler.kick();
			await command.started();
			rig.scheduler.stop();
			await rig.scheduler.idle();

			const next = rig.makeScheduler({}, false);
			expect(next.start()).toBe(1);
			next.kick();
			await command.started();
			await command.finish();
			await next.idle();

			expect(command.runs()).toBe(2);
			expect(only(monitor.id).stage).toBe("authored");
		});

		test("a prompt still unsent at restart is discarded when the monitor was turned off", async () => {
			rig.makeScheduler({ router: ledgerRouter("pending") });
			const monitor = turnMonitor("turn");
			rig.store.monitors.admitManual(monitor.id);
			await rig.tick();
			setEnabledByOwner(monitor.id, false);

			rig.makeScheduler();

			expect(rig.store.listInbound({ state: "pending" })).toEqual([]);
			expect(rig.store.getInbound(routed[0]?.platformMessageId ?? "")?.state).toBe("discarded");
			expect([only(monitor.id).stage, only(monitor.id).error]).toEqual(["skipped", "disabled"]);
		});
	});

	describe("drain", () => {
		test("queued commands and the refresh button wait out the drain and run once after a restart", async () => {
			let draining = false;
			rig.makeScheduler({ draining: () => draining });
			const command = gated("queue");
			const monitor = commandMonitor("queue", command.path);
			const button = loggedCommand("button");
			const refreshable = add(
				"button",
				{ kind: "cron", schedule: "0 0 1 1 *", timezone: "UTC", command: [button.path] },
				{ deliver: "verbatim", refreshButton: true },
			);
			rig.store.monitors.admitManual(monitor.id);
			rig.store.monitors.admitManual(monitor.id);
			rig.scheduler.kick();
			await command.started();

			draining = true;
			await command.finish();
			await rig.scheduler.idle();
			expect(await rig.scheduler.refresh(refreshable.id)).toEqual({ kind: "restarting" });
			await rig.tick();
			expect(command.runs()).toBe(1);
			expect(button.runs()).toBe(0);
			expect(rig.store.monitors.listEvents({ monitorId: refreshable.id })).toEqual([]);
			expect(rig.store.monitors.listEvents({ monitorId: monitor.id }).map((event) => event.stage)).toEqual([
				"authored",
				"admitted",
			]);

			const next = rig.makeScheduler();
			next.kick();
			await command.started();
			await command.finish();
			await next.idle();
			await rig.tick();
			expect(command.runs()).toBe(2);
		});

		test("a cancelled drain lets the next tick run what waited", async () => {
			let draining = true;
			rig.makeScheduler({ draining: () => draining });
			const command = loggedCommand("waited");
			const monitor = commandMonitor("waited", command.path);
			rig.store.monitors.admitManual(monitor.id);
			await rig.tick();
			expect(command.runs()).toBe(0);

			draining = false;
			await rig.tick();

			expect(command.runs()).toBe(1);
		});

		test("a check finishing during a drain records its event and leaves it queued", async () => {
			let draining = false;
			rig.makeScheduler({ draining: () => draining });
			const check = gated("check");
			const monitor = add(
				"check",
				{ kind: "script", command: [check.path], intervalMs: MINUTE },
				{ deliver: "verbatim" },
			);
			rig.clock.advance(MINUTE);
			await rig.scheduler.tick();
			await check.started();
			draining = true;
			await check.finish();
			await rig.scheduler.idle();

			expect(only(monitor.id).stage).toBe("admitted");
			expect(deliveries(monitor.id)).toEqual([]);
		});
	});

	describe("failure notice reason", () => {
		test("a command's output is shown whole; a turn failure drops its dash tail", async () => {
			const command = loggedCommand("backup", "echo 'ERROR — database backup FAILED, disk full'\nexit 1");
			const failing = commandMonitor("backup", command.path);
			rig.store.monitors.admitManual(failing.id);
			await rig.tick();
			expect(notices(failing.id)[0]?.body).toContain("ERROR — database backup FAILED, disk full");

			rig.makeScheduler({ router: ledgerRouter("dispatched") });
			const turn = turnMonitor("turn");
			rig.store.monitors.admitManual(turn.id);
			await rig.tick();
			rig.store.failMonitorEvent(only(turn.id).eventId, "[turn failed] refused — see transcript", { retry: false });

			const body = notices(turn.id)[0]?.body ?? "";
			expect(body).toContain("refused");
			expect(body).not.toContain("see transcript");
		});
	});
});

describe("monitor events: the daemon's drain", () => {
	let home: TestHome;
	let daemon: Daemon | undefined;

	beforeEach(() => {
		home = makeHome("jabbu-monitor-drain-");
		mkdirSync(join(home.dir, "scripts"));
	});
	afterEach(async () => {
		await daemon?.stop();
		daemon = undefined;
		home.remove();
	});

	test("a command finishing during a drain does not start the queued one", async () => {
		const logged = Promise.withResolvers<void>();
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			config: home.config,
			channels: [],
			log: createLogger({
				sink: (line) => {
					if (line.includes("monitor_verbatim")) logged.resolve();
				},
				clock: { now: () => Date.now() },
				redact,
			}),
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
		const store = daemon.store;
		store.setOwnerHome({ platform: "discord", conversationId: OWNER_CHANNEL });
		const command = gatedScript(home.dir, join(home.dir, "scripts"), "queue");
		const monitor = store.monitors.addMonitor({
			name: "queue",
			trigger: { kind: "cron", schedule: "0 0 1 1 *", timezone: "UTC", command: [command.path] },
			instruction: "x",
			overlap: "queue",
			enabled: true,
			channel: CHANNEL_ID,
			deliver: "verbatim",
		});
		store.monitors.admitManual(monitor.id);
		store.monitors.admitManual(monitor.id);
		await daemon.sweep();
		await command.started();

		daemon.setDraining(true);
		await command.finish();
		await within(logged.promise, 5_000, "the first command to settle");

		expect(command.runs()).toBe(1);
		expect(store.monitors.listEvents({ monitorId: monitor.id }).map((event) => event.stage)).toEqual([
			"authored",
			"admitted",
		]);
	});
});
