import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorOrigin } from "../src/core/origin-prefixes";
import { createLogger, type Logger } from "../src/log";
import type { MonitorEventRow, MonitorRow } from "../src/monitors/ledger";
import { turnWarningNotice } from "../src/monitors/monitor-warning";
import { MonitorScheduler } from "../src/monitors/scheduler";
import {
	consecutiveTurnFailures,
	freshEpochIfIdle,
	SESSION_ROLL_FAILURE_LIMIT,
	SESSION_ROLL_MAX_BYTES,
	SESSION_ROLL_STREAK_LIMIT,
	SessionRoller,
	sessionBytesOf,
} from "../src/monitors/session-roll";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import type { OriginRow } from "../src/store/db-rows";
import { OWNER_DM } from "./helpers/bot-home";
import { FakeClock } from "./helpers/fake-clock";

describe("monitor-session-roll", () => {
	const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);

	/** Idle-fenced router double: records epoch bumps and toggles the idle verdict. */
	interface RollFake {
		router: { route(): Promise<void>; newEpochIfIdle(originKey: string): Promise<boolean> };
		rolled: string[];
		setIdle(value: boolean): void;
	}

	let dir: string;
	let store: Store;
	let clock: FakeClock;
	let logLines: string[];
	let log: Logger;

	const logged = (name: string) => logLines.filter((line) => line.includes(`event=${name} `));

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-session-roll-"));
		mkdirSync(join(dir, "scripts"));
		mkdirSync(join(dir, "workspace"));
		clock = new FakeClock(T0, 0);
		logLines = [];
		log = createLogger({ sink: (line) => logLines.push(line), clock, redact });
		store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock, redact });
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	let monitorSeq = 0;
	const monitorOf = (enabled = true): MonitorRow => {
		monitorSeq += 1;
		return store.monitors.addMonitor({
			name: `watch-${monitorSeq}`,
			trigger: { kind: "cron", schedule: "* * * * *", timezone: "UTC" },
			instruction: "check the thing",
			overlap: "queue",
			enabled,
		});
	};

	/** Origin with one session file of `size` bytes under a fresh epoch-1 session dir (0 = empty file). */
	const originWithSession = (monitorId: string, size: number): OriginRow => {
		const key = monitorOrigin(monitorId);
		const sessionDir = join(dir, "sessions", "e1");
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(join(sessionDir, "session.jsonl"), Buffer.alloc(size, 0));
		return store.ensureOrigin(key, sessionDir);
	};

	/** Fails one dispatched attempt terminally (`failed_no_retry`); the monitor queue treats it as settled. */
	const failOnce = (monitorId: string, index: number): void => {
		const event = store.monitors.admitManual(monitorId, `fire ${index}`);
		if (!event) throw new Error("admitManual returned no event");
		if (!store.monitors.markDispatched(event.eventId, `monitor:probe:${index}`))
			throw new Error("markDispatched failed");
		if (!store.monitors.settleFailed(event.eventId, "boom", { retry: false })) throw new Error("settleFailed failed");
	};

	/** One delivered turn: resets the failure streak behind it. */
	const succeedOnce = (monitorId: string, index: number): void => {
		const event = store.monitors.admitManual(monitorId, `fire ${index}`);
		if (!event) throw new Error("admitManual returned no event");
		if (!store.monitors.markDispatched(event.eventId, `monitor:probe:${index}`))
			throw new Error("markDispatched failed");
		if (!store.monitors.settleVerbatim(event.eventId, `monitor:probe:${index}`, "all good"))
			throw new Error("settle failed");
	};

	/** Router double: records idle epoch bumps and really moves the origin to a fresh empty session dir. */
	const rollFake = (): RollFake => {
		const rolled: string[] = [];
		let idle = true;
		const fake: RollFake = {
			router: {
				route: async () => undefined,
				newEpochIfIdle: (originKey) => {
					if (!idle) return Promise.resolve(false);
					const previous = store.getOrigin(originKey);
					if (previous === undefined) return Promise.resolve(false);
					store.newEpoch(originKey, join(dir, "sessions", `e${previous.epoch + 1}`));
					rolled.push(originKey);
					return Promise.resolve(true);
				},
			},
			rolled,
			setIdle: (value) => (idle = value),
		};
		return fake;
	};

	describe("consecutiveTurnFailures", () => {
		const row = (stage: string, attempts = 1) => ({ stage, attempts }) as MonitorEventRow;

		test("an empty ledger has no failures", () => {
			expect(consecutiveTurnFailures([])).toBe(0);
		});

		test("failed attempts before the newest success are not consecutive", () => {
			// ascending order: the oldest first, the newest success last
			expect(consecutiveTurnFailures([row("failed"), row("authored")])).toBe(0);
		});

		test("consecutive terminal and retried failures sum their attempts", () => {
			expect(consecutiveTurnFailures([row("failed_no_retry", 2), row("failed", 1)])).toBe(3);
		});

		test("a running or held event neither adds nor ends the streak behind it", () => {
			expect(consecutiveTurnFailures([row("failed", 2), row("dispatched")])).toBe(2);
			expect(consecutiveTurnFailures([row("failed", 1), row("skipped")])).toBe(1);
		});
	});

	describe("sessionBytesOf", () => {
		test("an origin with no session dir has no bytes", () => {
			const monitor = monitorOf();
			const origin = store.ensureOrigin(monitorOrigin(monitor.id), join(dir, "absent"));
			expect(sessionBytesOf(origin)).toBe(0);
		});

		test("the newest session file of the dir is measured", () => {
			const origin = originWithSession(monitorOf().id, 1234);
			expect(sessionBytesOf(origin)).toBe(1234);
		});

		test("a pinned session file wins over the newest of the dir; an unreadable pin means 0", () => {
			const origin = originWithSession(monitorOf().id, 1234);
			const other = join(dir, "other.jsonl");
			writeFileSync(other, Buffer.alloc(7, 0));
			expect(sessionBytesOf({ ...origin, sessionFile: other })).toBe(7);
			expect(sessionBytesOf({ ...origin, sessionFile: join(dir, "missing.jsonl") })).toBe(0);
		});
	});

	describe("streakEvents (F2: bounded streak read)", () => {
		test("returns only the failures since the last success, newest first, capped at the limit", () => {
			const monitor = monitorOf();
			failOnce(monitor.id, 1);
			failOnce(monitor.id, 2);
			succeedOnce(monitor.id, 3);
			failOnce(monitor.id, 4);
			failOnce(monitor.id, 5);
			const rows = store.monitors.streakEvents(monitor.id, 10);
			expect(rows).toHaveLength(2);
			expect(rows.map((r) => [r.stage, r.attempts])).toEqual([
				["failed_no_retry", 1],
				["failed_no_retry", 1],
			]);
			// Only stage + attempts are read: no payloads, no other columns.
			expect(rows.map((r) => Object.keys(r).sort())).toEqual([
				["attempts", "stage"],
				["attempts", "stage"],
			]);
			expect(store.monitors.streakEvents(monitor.id, 1)).toHaveLength(1);
		});
	});

	describe("SessionRoller sweep", () => {
		test("a healthy monitor is never rolled", async () => {
			const monitor = monitorOf();
			originWithSession(monitor.id, 10);
			const fake = rollFake();
			await new SessionRoller().sweep([monitor], { store, router: fake.router, log });
			expect(fake.rolled).toEqual([]);
			expect(logged("monitor_session_rolled")).toEqual([]);
		});

		test("a session past SESSION_ROLL_MAX_BYTES rolls once while idle and the fresh file clears the condition", async () => {
			const monitor = monitorOf();
			originWithSession(monitor.id, SESSION_ROLL_MAX_BYTES + 1);
			const fake = rollFake();
			const roller = new SessionRoller();
			await roller.sweep([monitor], { store, router: fake.router, log });
			expect(fake.rolled).toEqual([monitorOrigin(monitor.id)]);
			expect(logged("monitor_session_rolled")).toHaveLength(1);
			expect(logLines.some((line) => line.includes("reason=size"))).toBe(true);
			// the fake moved the origin to a fresh empty session dir: nothing left to react to
			await roller.sweep([monitor], { store, router: fake.router, log });
			expect(fake.rolled).toHaveLength(1);
		});

		test("a session exactly at the limit is not oversized", async () => {
			const monitor = monitorOf();
			originWithSession(monitor.id, SESSION_ROLL_MAX_BYTES);
			const fake = rollFake();
			await new SessionRoller().sweep([monitor], { store, router: fake.router, log });
			expect(fake.rolled).toEqual([]);
		});

		test("a busy epoch keeps the condition for the next idle sweep", async () => {
			const monitor = monitorOf();
			originWithSession(monitor.id, SESSION_ROLL_MAX_BYTES + 1);
			const fake = rollFake();
			fake.setIdle(false);
			const roller = new SessionRoller();
			await roller.sweep([monitor], { store, router: fake.router, log });
			expect(fake.rolled).toEqual([]);
			fake.setIdle(true);
			await roller.sweep([monitor], { store, router: fake.router, log });
			expect(fake.rolled).toEqual([monitorOrigin(monitor.id)]);
		});

		test(`a streak of ${SESSION_ROLL_FAILURE_LIMIT} consecutive failed turns rolls; the same streak does not re-roll`, async () => {
			const monitor = monitorOf();
			originWithSession(monitor.id, 0);
			const roller = new SessionRoller();
			const fake = rollFake();
			failOnce(monitor.id, 1);
			failOnce(monitor.id, 2);
			await roller.sweep([monitor], { store, router: fake.router, log });
			expect(fake.rolled).toEqual([]); // 2 < the default limit
			failOnce(monitor.id, 3);
			await roller.sweep([monitor], { store, router: fake.router, log });
			expect(fake.rolled).toEqual([monitorOrigin(monitor.id)]);
			expect(logLines.some((line) => line.includes("reason=failures"))).toBe(true);
			// the settled failures stay in the ledger, but the roll already reacted to this streak
			await roller.sweep([monitor], { store, router: fake.router, log });
			expect(fake.rolled).toHaveLength(1);
			// exactly one new failure rolls exactly once more (one roll per real failure past the limit)
			failOnce(monitor.id, 4);
			await roller.sweep([monitor], { store, router: fake.router, log });
			expect(fake.rolled).toHaveLength(2);
		});

		test("a success resets the streak: the same number of fresh failures rolls again", async () => {
			const monitor = monitorOf();
			originWithSession(monitor.id, 0);
			const roller = new SessionRoller();
			const fake = rollFake();
			failOnce(monitor.id, 1);
			failOnce(monitor.id, 2);
			failOnce(monitor.id, 3);
			await roller.sweep([monitor], { store, router: fake.router, log });
			expect(fake.rolled).toHaveLength(1);
			succeedOnce(monitor.id, 4);
			await roller.sweep([monitor], { store, router: fake.router, log });
			expect(fake.rolled).toHaveLength(1); // streak reset to 0
			failOnce(monitor.id, 5);
			failOnce(monitor.id, 6);
			failOnce(monitor.id, 7);
			await roller.sweep([monitor], { store, router: fake.router, log });
			expect(fake.rolled).toHaveLength(2); // a full fresh streak rolls again
		});

		test("the roller reads only the bounded streak, never the full event history", async () => {
			const monitor = monitorOf();
			const origin = originWithSession(monitor.id, 0);
			const seen: Array<{ monitorId: string; limit: number }> = [];
			const fakeStore = {
				getOrigin: (key: string) => (key === monitorOrigin(monitor.id) ? origin : undefined),
				monitors: {
					streakEvents: (monitorId: string, limit: number) => {
						seen.push({ monitorId, limit });
						return [
							{ stage: "failed_no_retry" as const, attempts: 1 },
							{ stage: "failed_no_retry" as const, attempts: 1 },
							{ stage: "failed_no_retry" as const, attempts: 1 },
						];
					},
					listEvents: (): never => {
						throw new Error("listEvents must not be called by the roller");
					},
				},
			};
			const fake = rollFake();
			await new SessionRoller().sweep([monitor], { store: fakeStore, router: fake.router, log });
			expect(seen).toEqual([{ monitorId: monitor.id, limit: SESSION_ROLL_STREAK_LIMIT }]);
			expect(fake.rolled).toEqual([monitorOrigin(monitor.id)]);
		});

		test("a disabled monitor is not swept and a custom failure limit is honored", async () => {
			const disabled = monitorOf(false);
			failOnce(disabled.id, 1);
			const fake = rollFake();
			await new SessionRoller().sweep([disabled], { store, router: fake.router, log });
			expect(fake.rolled).toEqual([]);
			const enabled = monitorOf();
			failOnce(enabled.id, 1);
			originWithSession(enabled.id, 0);
			const strict = rollFake();
			await new SessionRoller({ failureLimit: 1 }).sweep([enabled], { store, router: strict.router, log });
			expect(strict.rolled).toEqual([monitorOrigin(enabled.id)]);
		});
	});

	describe("freshEpochIfIdle", () => {
		test("passes the idle verdict through and reports stale on a rejection", async () => {
			const monitor = monitorOf();
			const key = monitorOrigin(monitor.id);
			const ok = { newEpochIfIdle: () => Promise.resolve(true) };
			await expect(freshEpochIfIdle(ok, key, log, monitor.id)).resolves.toBe(true);
			const broken = {
				newEpochIfIdle: () => Promise.reject(new Error("mailbox gone")),
			};
			await expect(freshEpochIfIdle(broken, key, log, monitor.id)).resolves.toBe(false);
			expect(logged("monitor_epoch_failed")).toHaveLength(1);
		});
	});

	describe("MonitorScheduler tick wiring", () => {
		const schedulerOf = (fake: RollFake) =>
			new MonitorScheduler({
				store,
				router: fake.router,
				clock,
				log,
				scriptsRoot: join(dir, "scripts"),
				workspaceDir: join(dir, "workspace"),
				homeDir: dir,
			});

		test("a tick rolls an oversized idle session through the scheduler's own path", async () => {
			const monitor = monitorOf();
			originWithSession(monitor.id, SESSION_ROLL_MAX_BYTES + 1);
			const fake = rollFake();
			const summary = await schedulerOf(fake).tick();
			expect(fake.rolled).toEqual([monitorOrigin(monitor.id)]);
			expect(summary.dispatched).toBe(0);
		});

		test("a busy tick defers the roll; the next idle tick performs it", async () => {
			const monitor = monitorOf();
			originWithSession(monitor.id, SESSION_ROLL_MAX_BYTES + 1);
			const fake = rollFake();
			fake.setIdle(false);
			await schedulerOf(fake).tick();
			expect(fake.rolled).toEqual([]);
			fake.setIdle(true);
			await schedulerOf(fake).tick();
			expect(fake.rolled).toEqual([monitorOrigin(monitor.id)]);
		});
	});
});

describe("monitor-warning", () => {
	const DM_ORIGIN = `discord/dm/${OWNER_DM}`;

	describe("turnWarningNotice", () => {
		const names: Record<string, string> = { m1: "아침 점검" };
		const nameOf = (id: string): string | undefined => names[id];

		test("a conversation warning of either kind is posted as its text", () => {
			for (const kind of ["cost", "model"] as const) {
				expect(turnWarningNotice({ originKey: DM_ORIGIN, text: "w", kind }, nameOf)).toBe("w");
			}
		});

		test("a monitor's cost warning is not posted (it would repeat on every fire)", () => {
			expect(turnWarningNotice({ originKey: "monitor/m1", text: "w", kind: "cost" }, nameOf)).toBeUndefined();
		});

		test("a monitor's model warning is posted with the monitor's name, id and its update command", () => {
			const text = turnWarningNotice({ originKey: "monitor/m1", text: "w", kind: "model" }, nameOf);
			expect(text?.startsWith("[모니터 아침 점검 (m1)] w\n")).toBe(true);
			expect(text).toContain("jabbu-pocket monitors update m1 --json");
		});

		test("a removed monitor's model warning still names its id", () => {
			const text = turnWarningNotice({ originKey: "monitor/gone", text: "w", kind: "model" }, nameOf);
			expect(text?.startsWith("[모니터 gone] w\n")).toBe(true);
		});
	});
});
