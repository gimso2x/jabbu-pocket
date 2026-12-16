import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { monitorOrigin } from "../src/core/origin-prefixes";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { killSpawned, runCliCapture } from "./helpers/daemon-process";
import { type MonitorRig, makeMonitorRig } from "./helpers/monitor-rig";

const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe("qa-aj monitors CLI boundaries", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome("jabbu-qa-aj-monitors-");
		mkdirSync(join(home.dir, "scripts"));
	});
	afterEach(() => {
		killSpawned();
		home.remove();
	});
	const monitors = (...args: string[]) => runCliCapture(home.dir, ["monitors", ...args]);

	test("export with no jabbu.db exits 1, leaves the target's files and files/ untouched and creates no ledger", async () => {
		const target = join(home.dir, "export-target");
		mkdirSync(join(target, "files", "scripts"), { recursive: true });
		const stale = JSON.stringify({
			name: "keep",
			trigger: { kind: "at", at: "2099-01-01T00:00:00Z" },
			instruction: "i",
		});
		writeFileSync(join(target, "keep.json"), stale);
		writeFileSync(join(target, "files", "scripts", "check.sh"), "#!/bin/sh\n");
		expect(existsSync(join(home.dir, "jabbu.db"))).toBe(false);

		const result = await monitors("export", "--dir", target, "--with-files");
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("장부가 없습니다");
		expect(readFileSync(join(target, "keep.json"), "utf8")).toBe(stale);
		expect(readdirSync(join(target, "files", "scripts"))).toEqual(["check.sh"]);
		expect(existsSync(join(home.dir, "jabbu.db"))).toBe(false);
	});

	test("monitors test on an unsupported (removed webhook) row exits 1 and admits no event", async () => {
		const added = await monitors(
			"add",
			"--json",
			JSON.stringify({ name: "hook", trigger: { kind: "at", at: "2099-01-01T00:00:00Z" }, instruction: "i" }),
		);
		expect(added.code).toBe(0);
		const db = new Database(join(home.dir, "jabbu.db"));
		db.run("UPDATE monitors SET trigger_json = ? WHERE name = 'hook'", [
			JSON.stringify({ kind: "webhook", id: "x", token: "t" }),
		]);
		db.close();

		const fired = await monitors("test", "hook");
		expect(fired.code).toBe(1);
		expect(fired.stdout).not.toContain('"fired":true');
		const check = new Database(join(home.dir, "jabbu.db"), { readonly: true });
		const count = (check.query("SELECT COUNT(*) AS n FROM monitor_events").get() as { n: number }).n;
		check.close();
		expect(count).toBe(0);
	});
});

describe("qa-aj monitors scheduler and ledger boundaries", () => {
	let rig: MonitorRig;
	let routed: string[];
	beforeEach(() => {
		rig = makeMonitorRig("jabbu-qa-aj-monitors-rig-", T0);
		routed = [];
	});
	afterEach(() => rig.cleanup());

	const OWNER_HOME = { platform: "discord", conversationId: "123456789012345678" } as const; // gitleaks:allow (fake snowflake)
	const atSpec = (name: string) => ({
		name,
		trigger: { kind: "at" as const, at: new Date(T0 + 365 * 24 * HOUR).toISOString() },
		instruction: "do it",
		overlap: "queue" as const,
		enabled: true,
	});
	const rawRun = (sql: string, ...params: string[]) => {
		const db = new Database(join(rig.dir, "jabbu.db"), { strict: true });
		db.run(sql, params);
		db.close();
	};

	test("a lingering event of an unsupported row is skipped, never routed", async () => {
		const { store } = rig;
		store.setOwnerHome(OWNER_HOME);
		rig.makeScheduler({
			router: {
				route: async (record) => {
					routed.push(record.platformMessageId);
				},
				newEpochIfIdle: async () => false,
			},
		});
		const monitor = store.monitors.addMonitor(atSpec("hook"));
		const event = store.monitors.admitManual(monitor.id, "p");
		rawRun(
			"UPDATE monitors SET trigger_json = ? WHERE id = ?",
			JSON.stringify({ kind: "webhook", id: "x", token: "t" }),
			monitor.id,
		);

		await rig.tick();
		expect(routed).toEqual([]);
		const settled = store.monitors.getEvent(event.eventId);
		expect(settled?.stage).toBe("skipped");
		expect(settled?.error).toBe("unsupported_trigger");
	});

	test("the script check cursor is stored in guarded time under a +2h wall jump", async () => {
		const { store, clock } = rig;
		store.setOwnerHome(OWNER_HOME);
		const script = rig.writeScript("quiet.sh", "#!/bin/sh\nexit 1\n");
		const monitor = store.monitors.addMonitor({
			name: "chk",
			trigger: { kind: "script", command: [script], intervalMs: MINUTE },
			instruction: "x",
			overlap: "queue",
			enabled: true,
		});
		const scheduler = rig.makeScheduler();
		await scheduler.tick(); // anchors the jump guard at T0
		await scheduler.idle();
		clock.advance(2 * MINUTE);
		clock.advanceWall(2 * HOUR); // wall steps ahead of the monotonic clock
		await scheduler.tick();
		await scheduler.idle();
		const cursor = store.monitors.getMonitor(monitor.id)?.cursorAt ?? 0;
		expect(cursor).toBeLessThan(clock.now() - HOUR); // not the jumped wall time
		expect(cursor).toBeLessThanOrEqual(clock.monoNow() + 10_000);
	});

	test("settleFailed outside the scheduler stores next_attempt_at in guarded time under a +2h wall jump", async () => {
		const { store, clock } = rig;
		store.setOwnerHome(OWNER_HOME);
		const monitor = store.monitors.addMonitor(atSpec("retry"));
		const event = store.monitors.admitManual(monitor.id, "p");
		expect(store.monitors.dispatchable(clock.now()).length).toBe(1); // anchors the ledger's guard
		expect(store.monitors.markDispatched(event.eventId, `monitor:${monitor.id}:${event.eventId}:1`)).toBe(true);
		clock.advance(MINUTE);
		clock.advanceWall(2 * HOUR);
		const failed = store.failMonitorEvent(event.eventId, "[turn failed] boom");
		expect(failed).toBeUndefined(); // retry path: no terminal notice
		const row = store.monitors.getEvent(event.eventId);
		expect(row?.stage).toBe("failed");
		// First backoff is 10 min on the guarded clock (T0 + 1 min + tolerance at most), not wall + 2h.
		expect(row?.nextAttemptAt ?? 0).toBeLessThan(clock.now() - HOUR);
		expect(row?.nextAttemptAt ?? 0).toBeGreaterThanOrEqual(T0 + MINUTE + 10 * MINUTE);
	});

	test("a normal answer resets check_error_streak to 0", () => {
		const { store } = rig;
		store.setOwnerHome(OWNER_HOME);
		const monitor = store.monitors.addMonitor(atSpec("streak"));
		for (let i = 0; i < 3; i++) store.monitors.recordCheckError(monitor.id, "spawn EACCES");
		expect(store.monitors.getMonitor(monitor.id)?.checkErrorStreak).toBe(3);

		const event = store.monitors.admitManual(monitor.id, "p");
		const origin = monitorOrigin(monitor.id);
		const inboundId = `monitor:${monitor.id}:${event.eventId}:1`;
		store.ensureOrigin(origin, "sess/qa-aj");
		store.recordInbound({ originKey: origin, platformMessageId: inboundId, textRef: "prompt" });
		expect(store.monitors.markDispatched(event.eventId, inboundId)).toBe(true);
		store.markDispatched(inboundId, { opRef: "op-1", entryCursor: null });
		store.recordAnswer({ originKey: origin, opRef: "op-1", threadRef: "x", parts: ["all fine"] });

		expect(store.monitors.getEvent(event.eventId)?.stage).not.toBe("dispatched");
		expect(store.monitors.getMonitor(monitor.id)?.checkErrorStreak).toBe(0);
	});

	test.each(["uncertain", "discarded"] as const)(
		"a dispatched event whose inbound turns %s at runtime is failed by the next dispatch pass",
		async (state) => {
			const { store } = rig;
			store.setOwnerHome(OWNER_HOME);
			const monitor = store.monitors.addMonitor(atSpec("stuck"));
			const event = store.monitors.admitManual(monitor.id, "p");
			const origin = monitorOrigin(monitor.id);
			const inboundId = `monitor:${monitor.id}:${event.eventId}:1`;
			store.ensureOrigin(origin, "sess/qa-aj");
			store.recordInbound({ originKey: origin, platformMessageId: inboundId, textRef: "prompt" });
			expect(store.monitors.markDispatched(event.eventId, inboundId)).toBe(true);
			// Runtime transition after start(): nothing but the dispatch pass can notice it.
			if (state === "uncertain") store.markUncertain(inboundId, "send_interrupted");
			else store.discard(inboundId);
			expect(store.monitors.getEvent(event.eventId)?.stage).toBe("dispatched");

			await rig.tick();
			const row = store.monitors.getEvent(event.eventId);
			expect(row?.stage).toBe("failed");
			expect(row?.error).toBe("[turn failed] send_interrupted");
			expect(row?.attempts).toBe(1);
		},
	);
});
