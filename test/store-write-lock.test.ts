// A transaction that reads before it writes must wait for another process's write lock (`busy_timeout`) instead of
// failing at once with "database is locked", and one with nothing to write must not wait for that lock at all.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorOrigin } from "../src/core/origin-prefixes";
import "../src/monitors/store-ledgers";
import { openStore, type Store } from "../src/store/db";
import type { DeliveryRow } from "../src/store/db-rows";
import { rebuildWithoutStatus } from "../src/store/db-sending";
import { dropRemovedTables } from "../src/store/removed-tables";
import { migrateOldNames, OLD_LANE_ORIGIN } from "../src/store/rename-migration";

const T0 = 1_800_000_000_000;
const DAY_MS = 86_400_000;
const ORIGIN = "discord/ch/C1/t/100.1";
const THREAD = "C1:100.1";
const TARGET = { originKey: ORIGIN, threadRef: THREAD };

const epochMs = (): number => performance.timeOrigin + performance.now();

let dir: string;
let holder: { hold(path: string, holdMs: number): void; released(): number; end(): Promise<void> };

/**
 * One child process that holds a ledger's write lock on request. It talks over two FIFOs with blocking reads, so the
 * lock can be taken in the middle of a synchronous `openStore` too. The child is the only writer of its answers: if it
 * dies, the read ends instead of hanging.
 */
function startHolder(): typeof holder {
	const [ask, answer] = [join(dir, "ask"), join(dir, "answer")];
	expect(Bun.spawnSync(["mkfifo", ask, answer]).exitCode).toBe(0);
	const askFd = openSync(ask, "r+");
	const childOut = openSync(answer, "r+");
	const answerFd = openSync(answer, "r");
	const proc = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", "ledger-lock-child.ts")], {
		stdin: askFd,
		stdout: childOut,
		stderr: "inherit",
	});
	closeSync(childOut);
	const byte = Buffer.alloc(1);
	const line = (): string => {
		let text = "";
		while (readSync(answerFd, byte) === 1) {
			if (byte[0] === 10) return text;
			text += byte.toString("latin1");
		}
		throw new Error("lock holder ended");
	};
	return {
		hold(path, holdMs) {
			writeSync(askFd, `${path}\t${holdMs}\n`);
			expect(line()).toBe("locked");
		},
		released: () => Number(line().replace(/^released /, "")),
		async end() {
			proc.kill();
			await proc.exited;
			closeSync(askFd);
			closeSync(answerFd);
		},
	};
}

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-write-lock-"));
	holder = startHolder();
});
afterAll(async () => {
	await holder.end();
	rmSync(dir, { recursive: true, force: true });
});

const at = (ms: number) => ({ now: () => ms });
let files = 0;
const freshPath = (): string => join(dir, `ledger-${++files}.db`);
const storeAt = (path: string, now = T0): Store => openStore({ path, clock: at(now), redact: (text) => text });

/**
 * Runs the `act` that `prepare` returns for a fresh ledger while the other process holds its write lock; `act` calls
 * `hold` right before the step that meets the lock. `waits`: the step must start while the lock is held. `passes`: it
 * must end while the lock is held, which a call that waits never does. The lock is held for at least `holdMs` from the
 * request on; a round a stalled runner spoiled proves nothing and is repeated with twice the hold.
 */
function underLock<T>(how: "waits" | "passes", prepare: (path: string) => (hold: () => void) => T): T {
	for (let holdMs = 40; holdMs <= 2_560; holdMs *= 2) {
		const path = freshPath();
		const act = prepare(path);
		let heldUntil = Number.NaN;
		let startedAt = Number.NaN;
		let result: T;
		let met = false;
		try {
			result = act(() => {
				heldUntil = epochMs() + holdMs;
				holder.hold(path, holdMs);
				startedAt = epochMs();
			});
			met = (how === "waits" ? startedAt : epochMs()) < heldUntil;
		} finally {
			// Read on a failure too: a line left behind would answer the next test's request.
			if (!Number.isNaN(startedAt)) holder.released();
		}
		if (met) return result;
	}
	throw new Error("no round met the lock as needed");
}

/** `act` on a store that `seed` filled, under the lock; the store and what `act` returned. */
function onStore<S, T>(
	how: "waits" | "passes",
	seed: (store: Store) => S,
	act: (store: Store, seeded: S) => T,
): { store: Store; result: T } {
	return underLock(how, (path) => {
		const store = storeAt(path);
		store.ensureOrigin(ORIGIN, "/s/o1");
		const seeded = seed(store);
		return (hold) => {
			hold();
			return { store, result: act(store, seeded) };
		};
	});
}

const pendingRow = (store: Store): DeliveryRow =>
	store.recordInterim({ ...TARGET, opRef: "op1", index: 0, body: "text" });

function inflightRow(store: Store): number {
	pendingRow(store);
	const [row] = store.claimDue();
	if (row === undefined) throw new Error("nothing claimed");
	return row.deliveryId;
}

function heldRow(store: Store): number {
	const id = inflightRow(store);
	store.markAmbiguous(id, "timeout");
	return id;
}

function dispatchedTurn(store: Store): void {
	store.recordInbound({ originKey: ORIGIN, platformMessageId: "100.1", textRef: "hi", threadRef: THREAD });
	store.markDispatched("100.1", { opRef: "op1", entryCursor: null });
}

/** A monitor event whose turn runs. */
function monitorTurn(store: Store): { originKey: string; opRef: string; threadRef: string; messageId: string } {
	const { id } = store.monitors.addMonitor(MONITOR);
	store.monitors.claimSlot({ monitorId: id, slotAt: T0 });
	const messageId = `monitor:${id}:1:1`;
	const originKey = monitorOrigin(id);
	store.ensureOrigin(originKey, "/s/m");
	store.recordInbound({ originKey, platformMessageId: messageId, textRef: "x", threadRef: THREAD });
	store.markDispatched(messageId, { opRef: "op1", entryCursor: null });
	store.monitors.markDispatched(1, messageId);
	return { originKey, opRef: "op1", threadRef: THREAD, messageId };
}

const states = (store: Store): string[] => store.listDeliveries().map((row) => row.state);

test("recordAnswer waits for another process's write lock and stores the answer", () => {
	const { store, result } = onStore("waits", dispatchedTurn, (s) =>
		s.recordAnswer({ ...TARGET, opRef: "op1", parts: ["answer"] }),
	);
	expect(result.map((row) => row.body)).toEqual(["answer"]);
	expect(store.listDeliveries().map((row) => row.body)).toEqual(["answer"]);
	expect(store.getInbound("100.1")?.state).toBe("answered");
	store.close();
}, 60_000);

test("confirmDelivery waits for another process's write lock and confirms the row", () => {
	const { store, result } = onStore("waits", inflightRow, (s, id) => s.confirmDelivery(id));
	expect(result.state).toBe("confirmed");
	expect(states(store)).toEqual(["confirmed"]);
	store.close();
}, 60_000);

test("claimDue with a due row waits for another process's write lock and claims it", () => {
	const { store, result } = onStore("waits", pendingRow, (s) => s.claimDue());
	expect(result.map((row) => row.state)).toEqual(["inflight"]);
	expect(states(store)).toEqual(["inflight"]);
	store.close();
}, 60_000);

test("claimDue with nothing due does not wait for another process's write lock", () => {
	const { store, result } = onStore("passes", inflightRow, (s) => s.claimDue());
	expect(result).toEqual([]);
	store.close();
}, 60_000);

const LANE = {
	name: "l1",
	title: "t",
	threadRef: "C1:200.1",
	originKey: "jabbu/work/l1",
	cwd: "/w",
	sessionDir: "/s/l1",
	meta: { startedAt: T0, lastProgressAt: T0, steerSeq: 0 },
};
const MONITOR = {
	name: "m",
	trigger: { kind: "at", at: new Date(T0).toISOString() },
	instruction: "x",
	overlap: "queue",
	enabled: true,
} as const;
const PROMISE = {
	originKey: ORIGIN,
	deliveryId: 1,
	sentence: 0,
	turnOp: "op1",
	epoch: 1,
	said: "later",
	dueAt: T0,
	since: T0,
	now: T0,
};
const CRON_TIMER = {
	origin: ORIGIN,
	threadRef: THREAD,
	label: "l",
	note: "n",
	cron: "0 9 * * *",
	zone: null,
	dueAt: T0,
	expiresAt: T0 + 1,
	closeOnPeer: false,
	now: T0,
};
const failure = { ...TARGET, opRef: "op1", notice: "failed" };

/** Every other public write that reads first: `act` returns what shows the write landed. */
const cases: Record<string, (store: Store) => () => unknown> = {
	recordTurnFailure: (s) => {
		dispatchedTurn(s);
		return () => s.recordTurnFailure(failure)?.state === "pending";
	},
	recordContinuation: (s) => {
		dispatchedTurn(s);
		const resume = { platformMessageId: "resume:1", textRef: "go on", peerUserId: null, injected: false };
		return () => s.recordContinuation({ ...failure, ...resume }).inserted;
	},
	releaseClaimed: (s) => {
		const id = inflightRow(s);
		return () => {
			s.releaseClaimed([id]);
			return states(s)[0] === "pending";
		};
	},
	closeRemovedPlatformDeliveries: (s) => {
		pendingRow(s);
		return () => s.closeRemovedPlatformDeliveries(["discord/"]).length === 1;
	},
	deferDelivery: (s) => {
		const id = inflightRow(s);
		return () => s.deferDelivery(id, "429", { at: T0 + 1, sentParts: 0 }).state === "pending";
	},
	markAutoResend: (s) => {
		const id = inflightRow(s);
		return () => s.markAutoResend(id, 1).sentParts === 1;
	},
	markDeliveryProgress: (s) => {
		const id = inflightRow(s);
		return () => s.markDeliveryProgress(id, 1).sentParts === 1;
	},
	markAmbiguous: (s) => {
		const id = inflightRow(s);
		return () => s.markAmbiguous(id, "timeout").state === "failed_ambiguous";
	},
	markAmbiguousWithNotice: (s) => {
		const id = inflightRow(s);
		return () => s.markAmbiguousWithNotice(id, "timeout");
	},
	noticeAmbiguous: (s) => {
		const id = heldRow(s);
		return () => s.noticeAmbiguous(id, undefined);
	},
	resolveAmbiguous: (s) => {
		const id = heldRow(s);
		return () => s.resolveAmbiguous(id, "ack").state === "confirmed";
	},
	insertLane: (s) => () => s.insertLane(LANE).status === "working",
	recordAlertIncident: (s) => () => s.recordAlertIncident("gate:x", "open", T0).notify,
	"judgeCardAnswer (conflict)": (s) => {
		s.createApproval({
			approvalId: "C1:1",
			channel: "C1",
			messageTs: "1",
			summary: "x",
			createdAt: T0,
			expiresAt: T0 + 1,
			originKey: ORIGIN,
		});
		s.replyApproval("C1:1", "2", "yes", T0);
		return () => s.judgeCardAnswer("C1:1", "a2", "denied", T0).kind === "conflict" && s.hasCardAnswer("C1:1", "a2");
	},
	"timers.advancePastExpiry": (s) => {
		const id = s.followups.timers.arm(CRON_TIMER);
		return () => s.followups.timers.advancePastExpiry(id, T0 + 5, T0 + 6, T0 + 1, () => {})?.dueAt === T0 + 5;
	},
	"timers.settleMissed": (s) => {
		s.followups.timers.claimOccurrence(s.followups.timers.arm(CRON_TIMER), 0, null);
		return () => s.followups.timers.settleMissed(T0, () => {}).settled.length === 1;
	},
	"promises.insertAll": (s) => () => s.promises.insertAll([PROMISE]).length === 1,
	"monitors.claimSlot": (s) => {
		const { id } = s.monitors.addMonitor(MONITOR);
		return () => s.monitors.claimSlot({ monitorId: id, slotAt: T0 }).status === "admitted";
	},
	failMonitorEvent: (s) => {
		const { id } = s.monitors.addMonitor(MONITOR);
		s.monitors.claimSlot({ monitorId: id, slotAt: T0 });
		s.monitors.markDispatched(1, "monitor:x:1:1");
		return () => {
			s.failMonitorEvent(1, "[turn failed] x");
			return s.monitors.getEvent(1)?.stage === "failed";
		};
	},
	deliverMonitorVerbatim: (s) => {
		const { id } = s.monitors.addMonitor(MONITOR);
		s.monitors.claimSlot({ monitorId: id, slotAt: T0 });
		return () => s.deliverMonitorVerbatim(1, `monitor:${id}:1:1`);
	},
	"recordAnswer of a monitor": (s) => {
		const turn = monitorTurn(s);
		return () => {
			s.recordAnswer({ ...turn, parts: ["answer"] });
			return s.getInbound(turn.messageId)?.state === "answered";
		};
	},
	"recordTurnFailure of a monitor": (s) => {
		const turn = monitorTurn(s);
		return () => {
			s.recordTurnFailure({ ...turn, notice: "failed" });
			return s.monitors.getEvent(1)?.stage === "failed";
		};
	},
};

test.each(Object.keys(cases))(
	"%s waits for another process's write lock",
	(name) => {
		const { store, result } = onStore(
			"waits",
			(s) => cases[name]?.(s),
			(_s, act) => act?.(),
		);
		store.close();
		expect(result).toBe(true);
	},
	60_000,
);

test("sweepExpired waits for another process's write lock and expires the stale row", () => {
	const { store, expired } = underLock("waits", (path) => {
		const seeded = storeAt(path);
		seeded.ensureOrigin(ORIGIN, "/s/o1");
		pendingRow(seeded);
		seeded.close();
		const store = storeAt(path, T0 + 2 * DAY_MS);
		return (hold) => {
			hold();
			return { store, expired: store.sweepExpired() };
		};
	});
	expect(expired).toBe(1);
	expect(states(store)).toEqual(["expired"]);
	store.close();
}, 60_000);

test("a card answer that is no conflict is judged without waiting for the write lock", () => {
	const { store, result } = onStore(
		"passes",
		() => undefined,
		(s) => s.judgeCardAnswer("C1:1", "a1", "approved", T0).kind,
	);
	expect(result).toBe("new");
	store.close();
}, 60_000);

/** A version-10 ledger: its `inbound` constraint lacks 'sending', and it holds one row. */
function versionTenLedger(path: string): void {
	const store = storeAt(path);
	store.ensureOrigin(ORIGIN, "/s/o1");
	store.recordInbound({ originKey: ORIGIN, platformMessageId: "100.1", textRef: "hi", threadRef: THREAD });
	store.close();
	const db = new Database(path);
	db.run("PRAGMA foreign_keys = OFF");
	const ddl = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name = 'inbound'").get()?.sql ?? "";
	expect(ddl).toContain("'sending',");
	db.run("ALTER TABLE inbound RENAME TO inbound_new");
	db.run(ddl.replace("'sending',", ""));
	db.run("INSERT INTO inbound SELECT * FROM inbound_new");
	db.run("DROP TABLE inbound_new");
	db.run("PRAGMA user_version = 10");
	db.close();
}

test("opening a ledger whose inbound table lacks 'sending' waits for a write lock taken right before the rebuild", () => {
	const store = underLock("waits", (path) => {
		versionTenLedger(path);
		return (hold) => {
			// The statements before the rebuild wait by themselves, so a lock held from the start would be gone by then.
			const run = Database.prototype.run;
			let held = false;
			const spy = spyOn(Database.prototype, "run").mockImplementation(function (this: Database, ...args) {
				if (args[0] === "PRAGMA foreign_keys = OFF" && !held) {
					held = true;
					hold();
				}
				return run.apply(this, args);
			});
			try {
				return storeAt(path);
			} finally {
				spy.mockRestore();
			}
		};
	});
	expect(store.getInbound("100.1")?.state).toBe("pending");
	expect(store.claimSending("100.1", "c1")?.state).toBe("sending");
	store.close();
}, 60_000);

test("migrateOldNames waits for another process's write lock and renames the values", () => {
	const db = underLock("waits", (path) => {
		const store = storeAt(path);
		store.ensureOrigin(`${OLD_LANE_ORIGIN}l1`, "/s/l1");
		store.close();
		const db = new Database(path);
		db.run("PRAGMA busy_timeout = 5000");
		db.run("PRAGMA user_version = 8");
		return (hold) => {
			hold();
			migrateOldNames(db);
			return db;
		};
	});
	expect(db.query("SELECT origin_key FROM origins").all()).toEqual([{ origin_key: "jabbu/work/l1" }]);
	db.close();
}, 60_000);

test("rebuildWithoutStatus on a table already in shape does not wait for the write lock", () => {
	const created = underLock("passes", (path) => {
		storeAt(path).close();
		const db = new Database(path);
		db.run("PRAGMA busy_timeout = 5000");
		return (hold) => {
			let calls = 0;
			hold();
			for (const [table, status] of [
				["inbound", "sending"],
				["approvals", "replied"],
				["lanes", "paused"],
			] as const)
				rebuildWithoutStatus(db, table, status, () => calls++);
			db.close();
			return calls;
		};
	});
	expect(created).toBe(0);
}, 60_000);

test("dropRemovedTables waits for the lock when a dead table is left, and takes none when all are gone", () => {
	const withTables = (path: string): Database => {
		const db = new Database(path);
		db.run("PRAGMA journal_mode = WAL");
		db.run("PRAGMA busy_timeout = 5000");
		db.run("CREATE TABLE kept (x)");
		return db;
	};
	const names = (db: Database) => db.query("SELECT name FROM sqlite_master").all();
	const left = underLock("waits", (path) => {
		const db = withTables(path);
		db.run("CREATE TABLE dead (x)");
		return (hold) => {
			hold();
			dropRemovedTables(db, ["gone", "dead"]);
			return db;
		};
	});
	expect(names(left)).toEqual([{ name: "kept" }]);
	left.close();
	underLock("passes", (path) => {
		const db = withTables(path);
		return (hold) => {
			hold();
			dropRemovedTables(db, ["gone", "dead"]);
			db.close();
		};
	});
}, 60_000);
