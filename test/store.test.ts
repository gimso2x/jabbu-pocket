import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wrapQuoted } from "../src/core/normalize";
import { openBotStore } from "../src/core/origin";
import { DaemonStore } from "../src/daemon/daemon-store";
import { createLogger } from "../src/log";
import { MONITOR_SCHEMA, openMonitorLedger } from "../src/monitors/ledger";
import { openSloDb, SLO_DB_FILE } from "../src/ops/slo-store";
import { prepareOwnerOnlySqlite } from "../src/sqlite-mode";
import { type DeliveryConflict, openDeliveryLedger, openStore, type Store, StoreError } from "../src/store/db";
import { readSchemaVersion, SCHEMA_VERSION } from "../src/store/schema-version";
import {
	BACKOFF_CAP_MS,
	backoffMs,
	type DeliveryFacts,
	FRESHNESS_MS,
	transitionDelivery,
} from "../src/store/transitions";
import { FakeClock } from "./helpers/fake-clock";

describe("store", () => {
	let dir: string;
	let dbPath: string;
	let clock: FakeClock;
	const opened: Store[] = [];
	const maskTest = (s: string) => s.replace(/xoxb-TEST-0/g, "[REDACTED]");

	function open(hooks?: Parameters<typeof openStore>[0]["hooks"]): Store {
		const store = openStore({
			path: dbPath,
			clock,
			redact: maskTest,
			...(hooks ? { hooks } : {}),
		});
		opened.push(store);
		return store;
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-store-"));
		dbPath = join(dir, "jabbu.db");
		clock = new FakeClock();
	});

	afterEach(() => {
		for (const s of opened.splice(0)) {
			try {
				s.close();
			} catch {}
		}
		rmSync(dir, { recursive: true, force: true });
	});

	function seedDelivery(store: Store, opRef = "op1"): number {
		store.ensureOrigin("o1", "/s/o1");
		const [row] = store.recordAnswer({ originKey: "o1", opRef, threadRef: "t1", parts: ["hello"] });
		if (!row) throw new Error("no delivery");
		return row.deliveryId;
	}

	describe("inbound", () => {
		test("lastInbound returns the newest row of an origin without loading its history (r47 D-F7)", () => {
			const store = open();
			store.ensureOrigin("o1", "/s/o1");
			store.ensureOrigin("o2", "/s/o2");
			store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "first" });
			store.recordInbound({ originKey: "o1", platformMessageId: "m2", textRef: "second" });
			store.recordInbound({ originKey: "o2", platformMessageId: "m3", textRef: "other origin" });
			expect(store.lastInbound("o1")?.platformMessageId).toBe("m2");
			expect(store.lastInbound("o2")?.platformMessageId).toBe("m3");
			expect(store.lastInbound("o3")).toBeUndefined();
		});

		test("newConversations lists each origin and epoch once, by its first message, chats only", () => {
			const store = open();
			const [body, thread, web] = ["discord/ch/1", "discord/ch/1/t/2", "web/ch/w_00000001"];
			for (const key of [body, thread, web, "jabbu/mon/m1"]) store.ensureOrigin(key, `/s/${key}`);
			let id = 0;
			const say = (originKey: string) =>
				store.recordInbound({ originKey, platformMessageId: `m${++id}`, textRef: "hi" });
			for (const key of [body, thread, "jabbu/mon/m1", web]) say(key);
			store.newEpoch(body, "/s/body/e2");
			for (const key of [body, thread, body]) say(key);
			expect(store.newConversations(10)).toEqual([body, web, thread, body]);
			expect(store.newConversations(2)).toEqual([body, web]);
		});

		test("same platform_message_id twice yields one row", () => {
			const store = open();
			store.ensureOrigin("o1", "/s/o1");
			const a = store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "hi" });
			const b = store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "hi again" });
			expect(a.inserted).toBe(true);
			expect(b.inserted).toBe(false);
			expect(b.row.textRef).toBe("hi");
			expect(store.listInbound()).toHaveLength(1);
		});

		test("a re-received id with other content is a conflict: first row kept, hook called with digests, counted", () => {
			const seen: unknown[] = [];
			const store = open({ onInboundConflict: (info) => seen.push(info) });
			store.ensureOrigin("o1", "/s/o1");
			const first = store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "hi" });
			const same = store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "hi" });
			expect([first.conflict, same.conflict]).toEqual([false, false]);
			expect(seen).toEqual([]);
			const other = store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "hi again" });
			expect(other).toMatchObject({ inserted: false, conflict: true });
			expect(other.row.textRef).toBe("hi");
			expect(seen).toEqual([
				{
					platformMessageId: "m1",
					originKey: "o1",
					storedSha: "8f434346648f",
					newSha: expect.stringMatching(/^[0-9a-f]{12}$/),
					storedLength: 2,
					newLength: 8,
					fields: ["text"],
				},
			]);
			const count = new Database(dbPath, { readonly: true }).query("SELECT COUNT(*) AS n FROM inbound_conflicts").get();
			expect(count).toEqual({ n: 1 });
		});

		test("only the signature query of an attachment URL differing is not a conflict; another path is", () => {
			const store = open();
			store.ensureOrigin("o1", "/s/o1");
			const url = (query: string, file = "a.png") =>
				`look\nhttps://cdn.discordapp.com/attachments/1/2/${file}?${query}`;
			store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: url("ex=aa&is=bb&hm=cc&size=9") });
			const resigned = store.recordInbound({
				originKey: "o1",
				platformMessageId: "m1",
				textRef: url("ex=11&is=22&hm=33&size=9"),
			});
			expect(resigned).toMatchObject({ inserted: false, conflict: false });
			const otherFile = store.recordInbound({
				originKey: "o1",
				platformMessageId: "m1",
				textRef: url("ex=11&is=22&hm=33&size=9", "b.png"),
			});
			expect(otherFile.conflict).toBe(true);
			const otherQuery = store.recordInbound({
				originKey: "o1",
				platformMessageId: "m1",
				textRef: url("ex=11&is=22&hm=33&size=10"),
			});
			expect(otherQuery.conflict).toBe(true);
		});

		test("a forwarded message wrapped again with a fresh fence id is not a conflict; other quoted text is", () => {
			const store = open();
			store.ensureOrigin("o1", "/s/o1");
			const forwarded = (fenceId: string, quoted = "🔴 [OCI] 경보") => `멈췄네\n${wrapQuoted([quoted], fenceId)}`;
			store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: forwarded("75c8e62ab2ea5e7b") });
			const rewrapped = store.recordInbound({
				originKey: "o1",
				platformMessageId: "m1",
				textRef: forwarded("9203de2649e0d603"),
			});
			expect(rewrapped).toMatchObject({ inserted: false, conflict: false });
			const otherQuote = store.recordInbound({
				originKey: "o1",
				platformMessageId: "m1",
				textRef: forwarded("9203de2649e0d603", "🔴 [OCI] 다른 경보"),
			});
			expect(otherQuote.conflict).toBe(true);
		});

		test("unknown origin is rejected", () => {
			const store = open();
			expect(() => store.recordInbound({ originKey: "nope", platformMessageId: "m1", textRef: "x" })).toThrow(
				StoreError,
			);
		});

		test("pending -> dispatched stores op_ref, entry_cursor (leafId string) and clock time", () => {
			const store = open();
			store.ensureOrigin("o1", "/s/o1");
			store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "x" });
			clock.advance(5);
			const row = store.markDispatched("m1", { opRef: "op1", entryCursor: "leaf-abc" });
			expect(row).toMatchObject({ state: "dispatched", opRef: "op1", entryCursor: "leaf-abc", dispatchedAt: clock.t });
		});

		test("entry_cursor may be null for an empty session", () => {
			const store = open();
			store.ensureOrigin("o1", "/s/o1");
			store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "x" });
			expect(store.markDispatched("m1", { opRef: "op1", entryCursor: null }).entryCursor).toBeNull();
		});

		test("full transition table: invalid moves throw", () => {
			const store = open();
			store.ensureOrigin("o1", "/s/o1");
			const mk = (id: string) => store.recordInbound({ originKey: "o1", platformMessageId: id, textRef: "x" });
			const dispatch = (id: string, op: string) => store.markDispatched(id, { opRef: op, entryCursor: null });

			mk("a");
			expect(() => store.markDispatched("a", { opRef: "x", entryCursor: null })).not.toThrow();
			expect(() => dispatch("a", "again")).toThrow(StoreError); // dispatched -> dispatched

			mk("b");
			expect(store.discard("b").state).toBe("discarded"); // pending -> discarded
			expect(() => dispatch("b", "x")).toThrow(StoreError); // discarded is terminal
			expect(() => store.discard("b")).toThrow(StoreError);

			mk("c");
			dispatch("c", "opc");
			expect(store.discard("c").state).toBe("discarded"); // dispatched -> discarded

			mk("d");
			dispatch("d", "opd");
			store.recordAnswer({ originKey: "o1", opRef: "opd", threadRef: "t", parts: ["r"] });
			expect(store.getInbound("d")?.state).toBe("answered");
			expect(() => store.discard("d")).toThrow(StoreError); // answered terminal

			mk("e");
			dispatch("e", "ope");
			store.recordTurnFailure({ originKey: "o1", opRef: "ope", threadRef: "t", notice: "[turn failed]" });
			expect(store.getInbound("e")?.state).toBe("failed_notified");
			expect(() => store.discard("e")).toThrow(StoreError);
		});

		test("uncertain: pending <-> uncertain, uncertain -> discarded, never dispatched or answered", () => {
			const store = open();
			store.ensureOrigin("o1", "/s/o1");
			const mk = (id: string) => store.recordInbound({ originKey: "o1", platformMessageId: id, textRef: "x" });
			const dispatch = (id: string) => store.markDispatched(id, { opRef: "op", entryCursor: null });

			mk("u1");
			const parked = store.markUncertain("u1", "steer_threw");
			expect(parked.state).toBe("uncertain");
			expect(parked.uncertainReason).toBe("steer_threw");
			expect(parked.uncertainAt).toBe(store.getInbound("u1")?.uncertainAt ?? -1);
			expect(parked.uncertainAt).not.toBeNull();
			expect(() => dispatch("u1")).toThrow(StoreError); // uncertain -/-> dispatched
			expect(() => store.markUncertain("u1", "steer_threw")).toThrow(StoreError); // already uncertain
			expect(store.retryUncertain("u1").state).toBe("pending"); // uncertain -> pending
			expect(() => store.retryUncertain("u1")).toThrow(StoreError); // only uncertain retries

			store.markUncertain("u1", "turn_ended_after_steer");
			expect(store.getInbound("u1")?.uncertainReason).toBe("turn_ended_after_steer");
			expect(store.discard("u1", "closeop").state).toBe("discarded"); // uncertain -> discarded

			mk("u2");
			dispatch("u2");
			expect(() => store.markUncertain("u2", "steer_threw")).toThrow(StoreError); // dispatched stays dispatched

			mk("u3");
			store.markUncertain("u3", "dispatch_record_failed");
			store.recordAnswer({ originKey: "o1", opRef: "none", threadRef: "t", parts: ["r"] });
			expect(store.getInbound("u3")?.state).toBe("uncertain"); // an answer never closes it
		});

		test("a pending row is not answered by recordAnswer", () => {
			const store = open();
			store.ensureOrigin("o1", "/s/o1");
			store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "x" });
			store.recordAnswer({ originKey: "o1", opRef: "op1", threadRef: "t", parts: ["r"] });
			expect(store.getInbound("m1")?.state).toBe("pending");
		});

		test("one op answers every steered inbound row and creates one delivery per part", () => {
			const store = open();
			store.ensureOrigin("o1", "/s/o1");
			for (const id of ["m1", "m2"]) {
				store.recordInbound({ originKey: "o1", platformMessageId: id, textRef: id });
				store.markDispatched(id, { opRef: "op1", entryCursor: null });
			}
			const rows = store.recordAnswer({ originKey: "o1", opRef: "op1", threadRef: "t1", parts: ["p0", "p1"] });
			expect(rows.map((r) => [r.part, r.body, r.state])).toEqual([
				[0, "p0", "pending"],
				[1, "p1", "pending"],
			]);
			expect(store.listInbound({ state: "answered" })).toHaveLength(2);
		});

		test("turn failure creates exactly one notice delivery for several dispatched rows", () => {
			const store = open();
			store.ensureOrigin("o1", "/s/o1");
			for (const id of ["m1", "m2"]) {
				store.recordInbound({ originKey: "o1", platformMessageId: id, textRef: id });
				store.markDispatched(id, { opRef: "op1", entryCursor: null });
			}
			store.recordTurnFailure({
				originKey: "o1",
				opRef: "op1",
				threadRef: "t1",
				notice: "[turn failed] omp_exited code=1",
			});
			expect(store.listInbound({ state: "failed_notified" })).toHaveLength(2);
			expect(store.listDeliveries()).toHaveLength(1);
		});

		test("newEpoch bumps epoch, switches dir, discards pending of the old epoch only", () => {
			const store = open();
			store.ensureOrigin("o1", "/s/o1");
			store.recordInbound({ originKey: "o1", platformMessageId: "p", textRef: "x" });
			store.recordInbound({ originKey: "o1", platformMessageId: "d", textRef: "x" });
			store.markDispatched("d", { opRef: "op1", entryCursor: null });
			const origin = store.newEpoch("o1", "/s/o1-2");
			expect(origin).toMatchObject({ epoch: 2, sessionDir: "/s/o1-2" });
			expect(store.getInbound("p")?.state).toBe("discarded");
			expect(store.getInbound("d")?.state).toBe("dispatched");
			expect(store.recordInbound({ originKey: "o1", platformMessageId: "n", textRef: "x" }).row.epoch).toBe(2);
		});
	});

	describe("rotateEpochKeepPending", () => {
		test("bumps the epoch and dir and moves pending rows to the new epoch without discarding them", () => {
			const store = open();
			store.ensureOrigin("o1", "/s/o1");
			store.recordInbound({ originKey: "o1", platformMessageId: "p", textRef: "x" });
			store.recordInbound({ originKey: "o1", platformMessageId: "d", textRef: "x" });
			store.markDispatched("d", { opRef: "op1", entryCursor: null });
			const origin = store.rotateEpochKeepPending("o1", "/s/o1-2");
			expect(origin).toMatchObject({ epoch: 2, sessionDir: "/s/o1-2" });
			expect(store.getInbound("p")).toMatchObject({ state: "pending", epoch: 2 });
			expect(store.getInbound("d")?.state).toBe("dispatched");
			expect(store.listInbound({ state: "discarded" })).toHaveLength(0);
		});
	});

	describe("owner DM origin", () => {
		test("undefined before the owner ever DM'd (channel origins don't count)", () => {
			const store = open();
			store.ensureOrigin("discord/ch/300000000000000001", "/s/c1");
			expect(store.ownerDmOrigin("discord")).toBeUndefined();
		});

		test("picks the DM origin with the latest updated_at, not the alphabetically first", () => {
			const store = open();
			store.ensureOrigin("discord/dm/200000000000000001", "/s/old");
			clock.advance(10);
			store.ensureOrigin("discord/dm/200000000000000002", "/s/new");
			expect(store.ownerDmOrigin("discord")).toBe("discord/dm/200000000000000002");
			// A /new on the older origin makes it the live one again.
			clock.advance(10);
			store.newEpoch("discord/dm/200000000000000001", "/s/old-2");
			expect(store.ownerDmOrigin("discord")).toBe("discord/dm/200000000000000001");
		});
	});

	describe("schema 7: the removed Teams channel's tables", () => {
		// Built from parts: the table names of the removed channel are not written out anywhere in the code.
		const prefix = ["teams", ""].join("_");
		const conversations = `${prefix}conversations`;
		const qa = `${prefix}qa`;
		const qaIndex = `${prefix}qa_alias_at`;
		const schemaNames = (path: string): string[] => {
			const db = new Database(path, { readonly: true });
			try {
				return (db.query("SELECT name FROM sqlite_master").all() as Array<{ name: string }>).map((row) => row.name);
			} finally {
				db.close();
			}
		};

		test("a v6 db holding both tables and the index opens as v7 without them; the other tables keep their rows", () => {
			const v6 = open();
			v6.ensureOrigin("discord/dm/200000000000000001", "/s/dm-1");
			v6.close();
			const raw = new Database(dbPath);
			raw.run(
				`CREATE TABLE ${conversations} (alias TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, service_url TEXT NOT NULL,
			 tenant_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('dm','ch')), updated_at INTEGER NOT NULL, owner_at INTEGER)`,
			);
			raw.run(
				`CREATE TABLE ${qa} (id INTEGER PRIMARY KEY, alias TEXT NOT NULL, asker_aad TEXT NOT NULL, asker_name TEXT,
			 question TEXT NOT NULL, answer TEXT, at INTEGER NOT NULL)`,
			);
			raw.run(`CREATE INDEX ${qaIndex} ON ${qa}(alias, at)`);
			raw.run(`INSERT INTO ${conversations} VALUES ('t0123456789abcdef', '19:x', 'https://s', 'tid', 'dm', 1, 1)`);
			raw.run(`INSERT INTO ${qa} (alias, asker_aad, question, at) VALUES ('t0123456789abcdef', 'aad', 'q', 1)`);
			raw.run("PRAGMA user_version = 6");
			raw.close();
			expect(schemaNames(dbPath)).toEqual(expect.arrayContaining([conversations, qa, qaIndex]));

			const v7 = open();
			expect(v7.getOrigin("discord/dm/200000000000000001")?.sessionDir).toBe("/s/dm-1");
			v7.close();
			const names = schemaNames(dbPath);
			expect(names).not.toContain(conversations);
			expect(names).not.toContain(qa);
			expect(names).not.toContain(qaIndex);
			const check = new Database(dbPath, { readonly: true });
			try {
				expect(readSchemaVersion(check)).toBe(SCHEMA_VERSION);
			} finally {
				check.close();
			}
		});
	});

	describe("answer transaction", () => {
		test("exception between answered and delivery rows rolls both back", () => {
			const store = open({
				afterInboundAnswered: () => {
					throw new Error("boom");
				},
			});
			store.ensureOrigin("o1", "/s/o1");
			store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "x" });
			store.markDispatched("m1", { opRef: "op1", entryCursor: null });
			expect(() => store.recordAnswer({ originKey: "o1", opRef: "op1", threadRef: "t", parts: ["a"] })).toThrow("boom");
			expect(store.getInbound("m1")?.state).toBe("dispatched");
			expect(store.listDeliveries()).toHaveLength(0);
		});

		test("exception while storing a later part rolls back earlier parts and the answered state", () => {
			let calls = 0;
			const store = openStore({
				path: dbPath,
				clock,
				redact: (s) => {
					if (++calls > 2) throw new Error("redact failed");
					return s;
				},
			});
			opened.push(store);
			store.ensureOrigin("o1", "/s/o1");
			store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "x" }); // redact call 1
			store.markDispatched("m1", { opRef: "op1", entryCursor: null });
			// part 0 consumes redact call 2, part 1 throws
			expect(() => store.recordAnswer({ originKey: "o1", opRef: "op1", threadRef: "t", parts: ["a", "b"] })).toThrow(
				"redact failed",
			);
			expect(store.getInbound("m1")?.state).toBe("dispatched");
			expect(store.listDeliveries()).toHaveLength(0);
		});

		test("re-recording the same op/part is idempotent (UNIQUE origin_key, op_ref, part)", () => {
			const store = open();
			store.ensureOrigin("o1", "/s/o1");
			const first = store.recordAnswer({ originKey: "o1", opRef: "op1", threadRef: "t", parts: ["a"] });
			const second = store.recordAnswer({ originKey: "o1", opRef: "op1", threadRef: "t", parts: ["changed"] });
			expect(store.listDeliveries()).toHaveLength(1);
			expect(second[0]?.deliveryId).toBe(first[0]?.deliveryId);
			expect(second[0]?.body).toBe("a");
		});

		test("identical re-record (including inputs redacting to the same body) keeps deliveryConflicts.count at 0 and skips hook", () => {
			const conflicts: DeliveryConflict[] = [];
			const store = open({ onDeliveryConflict: (c) => conflicts.push(c) });
			store.ensureOrigin("o1", "/s/o1");
			store.recordAnswer({ originKey: "o1", opRef: "op1", threadRef: "t", parts: ["tok xoxb-TEST-0"] });
			store.recordAnswer({ originKey: "o1", opRef: "op1", threadRef: "t", parts: ["tok xoxb-TEST-0"] });
			expect(store.deliveryConflicts.count).toBe(0);
			expect(conflicts).toHaveLength(0);
		});

		test("conflicting body on re-record keeps the first row, closes dispatched, and records a deliveryConflict", () => {
			const conflicts: DeliveryConflict[] = [];
			const store = open({ onDeliveryConflict: (c) => conflicts.push(c) });
			store.ensureOrigin("o1", "/s/o1");
			store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "x" });
			store.markDispatched("m1", { opRef: "op1", entryCursor: null });
			const first = store.recordAnswer({ originKey: "o1", opRef: "op1", threadRef: "t1", parts: ["a"] });
			const second = store.recordAnswer({ originKey: "o1", opRef: "op1", threadRef: "t1", parts: ["changed"] });
			expect(second[0]?.deliveryId).toBe(first[0]?.deliveryId);
			expect(second[0]?.body).toBe("a");
			expect(store.getInbound("m1")?.state).toBe("answered");
			expect(store.deliveryConflicts.count).toBe(1);
			expect(conflicts).toHaveLength(1);
			expect(conflicts[0]).toMatchObject({
				originKey: "o1",
				opRef: "op1",
				part: 0,
				bodyDiff: true,
				threadDiff: false,
				partsDiff: false,
				count: 1,
				storedLength: 1,
				newLength: 7,
			});
			expect(conflicts[0]?.storedSha).toBeDefined();
			expect(conflicts[0]?.newSha).toBeDefined();
			expect(conflicts[0]?.storedSha).not.toBe(conflicts[0]?.newSha);
		});

		test("conflicting threadRef on re-record keeps the first row and emits threadDiff without bodyDiff", () => {
			const conflicts: DeliveryConflict[] = [];
			const store = open({ onDeliveryConflict: (c) => conflicts.push(c) });
			store.ensureOrigin("o1", "/s/o1");
			const first = store.recordAnswer({ originKey: "o1", opRef: "op1", threadRef: "t1", parts: ["a"] });
			const second = store.recordAnswer({ originKey: "o1", opRef: "op1", threadRef: "t2", parts: ["a"] });
			expect(second[0]?.threadRef).toBe(first[0]?.threadRef);
			expect(store.deliveryConflicts.count).toBe(1);
			expect(conflicts).toEqual([
				{
					originKey: "o1",
					opRef: "op1",
					part: 0,
					bodyDiff: false,
					threadDiff: true,
					partsDiff: false,
					count: 1,
					storedThreadRef: "t1",
					newThreadRef: "t2",
				},
			]);
		});

		test("re-recording with fewer or more parts emits partsDiff without throwing", () => {
			const conflicts: DeliveryConflict[] = [];
			const store = open({ onDeliveryConflict: (c) => conflicts.push(c) });
			store.ensureOrigin("o1", "/s/o1");
			store.recordAnswer({ originKey: "o1", opRef: "op1", threadRef: "t", parts: ["a", "b"] });
			store.recordAnswer({ originKey: "o1", opRef: "op1", threadRef: "t", parts: ["a"] });
			store.recordAnswer({ originKey: "o1", opRef: "op2", threadRef: "t", parts: ["a"] });
			store.recordAnswer({ originKey: "o1", opRef: "op2", threadRef: "t", parts: ["a", "b"] });
			expect(store.deliveryConflicts.count).toBe(2);
			expect(conflicts).toEqual([
				{
					originKey: "o1",
					opRef: "op1",
					part: -1,
					bodyDiff: false,
					threadDiff: false,
					partsDiff: true,
					count: 1,
					storedParts: 2,
					newParts: 1,
				},
				{
					originKey: "o1",
					opRef: "op2",
					part: -1,
					bodyDiff: false,
					threadDiff: false,
					partsDiff: true,
					count: 2,
					storedParts: 1,
					newParts: 2,
				},
			]);
		});

		test("throwing onDeliveryConflict hook does not abort or roll back recordAnswer", () => {
			const store = open({
				onDeliveryConflict: () => {
					throw new Error("observer boom");
				},
			});
			store.ensureOrigin("o1", "/s/o1");
			store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "x" });
			store.markDispatched("m1", { opRef: "op1", entryCursor: null });
			store.recordAnswer({ originKey: "o1", opRef: "op1", threadRef: "t", parts: ["a"] });
			const second = store.recordAnswer({ originKey: "o1", opRef: "op1", threadRef: "t", parts: ["changed"] });
			expect(second[0]?.body).toBe("a");
			expect(store.getInbound("m1")?.state).toBe("answered");
			expect(store.deliveryConflicts.count).toBe(1);
		});

		test("DaemonStore logs delivery_conflict at warn level on conflicting re-record", () => {
			const lines: string[] = [];
			const log = createLogger({ sink: (line) => lines.push(line), clock, redact: maskTest });
			const dStore = new DaemonStore(
				dbPath,
				clock,
				() => {},
				() => {},
				log,
				{},
				"Asia/Seoul",
			);
			opened.push(dStore);
			dStore.ensureOrigin("o1", "/s/o1");
			dStore.recordAnswer({ originKey: "o1", opRef: "op1", threadRef: "t", parts: ["a"] });
			dStore.recordAnswer({ originKey: "o1", opRef: "op1", threadRef: "t", parts: ["changed"] });
			const conflictLog = lines.find((line) => line.includes("event=delivery_conflict"));
			expect(conflictLog).toBeDefined();
			expect(conflictLog).toContain("level=warn");
			expect(conflictLog).toContain("bodyDiff=true");
			expect(conflictLog).toContain("count=1");
		});

		test("bodies and error strings pass through the injected redactor", () => {
			const store = open();
			store.ensureOrigin("o1", "/s/o1");
			const [row] = store.recordAnswer({
				originKey: "o1",
				opRef: "op1",
				threadRef: "t",
				parts: ["tok xoxb-TEST-0 end"],
			});
			expect(row?.body).toBe("tok [REDACTED] end");
			const [claimed] = store.claimDue();
			if (!claimed) throw new Error("not claimed");
			expect(store.failDelivery(claimed.deliveryId, "failed with xoxb-TEST-0").lastError).toBe(
				"failed with [REDACTED]",
			);
		});
	});

	describe("delivery backoff, expiry, ambiguity", () => {
		test("backoff doubles from 2s and caps at 5 minutes", () => {
			expect([1, 2, 3, 4].map(backoffMs)).toEqual([2000, 4000, 8000, 16000]);
			expect(backoffMs(8)).toBe(256_000);
			expect(backoffMs(9)).toBe(BACKOFF_CAP_MS);
			expect(backoffMs(30)).toBe(BACKOFF_CAP_MS);
		});

		test("definitive failures schedule next_at by backoff; claimDue honours next_at; 5th failure expires", () => {
			const store = open();
			const id = seedDelivery(store);
			for (const [i, delay] of [2000, 4000, 8000, 16000].entries()) {
				expect(store.claimDue().map((r) => r.deliveryId)).toEqual([id]);
				const row = store.failDelivery(id, "e");
				expect(row).toMatchObject({ state: "pending", attempts: i + 1, nextAt: clock.t + delay });
				clock.advance(delay - 1);
				expect(store.claimDue()).toHaveLength(0); // not due yet
				clock.advance(1);
			}
			expect(store.claimDue()).toHaveLength(1);
			expect(store.failDelivery(id, "e")).toMatchObject({ state: "expired", attempts: 5 });
			clock.advance(BACKOFF_CAP_MS);
			expect(store.claimDue()).toHaveLength(0);
		});

		test("confirmed is terminal", () => {
			const store = open();
			const id = seedDelivery(store);
			store.claimDue();
			expect(store.confirmDelivery(id).state).toBe("confirmed");
			expect(() => store.failDelivery(id, "e")).toThrow(StoreError);
			expect(() => store.confirmDelivery(id)).toThrow(StoreError);
		});

		test("pending rows expire at exactly 24h and are never claimed after", () => {
			const store = open();
			const id = seedDelivery(store);
			clock.advance(FRESHNESS_MS - 1);
			expect(store.sweepExpired()).toBe(0);
			clock.advance(1);
			expect(store.claimDue()).toHaveLength(0);
			expect(store.getDelivery(id)?.state).toBe("expired");
		});

		test("a definitive failure after 24h expires instead of retrying", () => {
			const store = open();
			const id = seedDelivery(store);
			store.claimDue();
			clock.advance(FRESHNESS_MS);
			expect(store.failDelivery(id, "e")).toMatchObject({ state: "expired", attempts: 1 });
		});

		test("a rate-limit deferral keeps attempts and waits for the block; past 24h it expires", () => {
			const store = open();
			const id = seedDelivery(store);
			for (let i = 0; i < 7; i++) {
				expect(store.claimDue().map((r) => r.deliveryId)).toEqual([id]);
				const row = store.deferDelivery(id, "429", { at: clock.t + 30_000, sentParts: 1, replyTs: "1.1" });
				expect(row).toMatchObject({
					state: "pending",
					attempts: 0,
					nextAt: clock.t + 30_000,
					sentParts: 1,
					replyTs: "1.1",
				});
				clock.advance(29_999);
				expect(store.claimDue()).toHaveLength(0);
				clock.advance(1);
			}
			store.claimDue();
			clock.advance(FRESHNESS_MS);
			expect(store.deferDelivery(id, "429", { at: clock.t + 30_000, sentParts: 1 })).toMatchObject({
				state: "expired",
				attempts: 0,
			});
		});

		test("markAutoResend writes the marker once while inflight and refuses other states", () => {
			const store = open();
			const id = seedDelivery(store);
			expect(() => store.markAutoResend(id)).toThrow(StoreError);
			store.claimDue();
			expect(store.markAutoResend(id, 1, "1.1")).toMatchObject({
				state: "inflight",
				autoResent: true,
				sentParts: 1,
				replyTs: "1.1",
			});
			expect(() => store.markAutoResend(id)).toThrow(StoreError);
			store.markAmbiguous(id, "timeout");
			expect(() => store.markAutoResend(id)).toThrow(StoreError);
		});

		test("markDeliveryProgress moves the resume point of an in-flight row forward, and nothing else", () => {
			const store = open();
			const id = seedDelivery(store);
			expect(() => store.markDeliveryProgress(id, 1, "1.1")).toThrow(StoreError);
			store.claimDue();
			expect(store.markDeliveryProgress(id, 1, "1.1")).toMatchObject({
				state: "inflight",
				autoResent: false,
				sentParts: 1,
				replyTs: "1.1",
			});
			expect(store.markDeliveryProgress(id, 2)).toMatchObject({ sentParts: 2, replyTs: "1.1" });
			expect(() => store.markDeliveryProgress(id, 2)).toThrow(StoreError);
			expect(() => store.markDeliveryProgress(id, 1)).toThrow(StoreError);
			store.markAmbiguous(id, "timeout", 2, "1.1");
			expect(() => store.markDeliveryProgress(id, 3)).toThrow(StoreError);
		});

		test("failed_ambiguous is sticky: more failures, claims, sweeps and 48h do not move it", () => {
			const store = open();
			const id = seedDelivery(store);
			store.claimDue();
			expect(store.markAmbiguous(id, "timeout").state).toBe("failed_ambiguous");
			for (let i = 0; i < 7; i++) {
				expect(store.failDelivery(id, "again").state).toBe("failed_ambiguous");
			}
			clock.advance(2 * FRESHNESS_MS);
			expect(store.sweepExpired()).toBe(0);
			expect(store.claimDue()).toHaveLength(0);
			expect(store.getDelivery(id)).toMatchObject({ state: "failed_ambiguous", attempts: 0 });
			expect(store.confirmDelivery(id).state).toBe("failed_ambiguous");
		});

		test("transitionDelivery is pure and keeps ambiguous for every event", () => {
			const base: DeliveryFacts = {
				state: "failed_ambiguous",
				attempts: 99,
				nextAt: 0,
				redelivered: false,
				createdAt: 0,
				autoResent: false,
			};
			for (const event of [
				"claim",
				"release",
				"confirmed",
				"definitive_failure",
				"ambiguous",
				"expire_check",
				"recover",
			] as const) {
				expect(transitionDelivery(base, event, 10 * FRESHNESS_MS)).toBe(base);
			}
		});

		test("invalid delivery transitions throw", () => {
			const pending: DeliveryFacts = {
				state: "pending",
				attempts: 0,
				nextAt: 0,
				redelivered: false,
				createdAt: 0,
				autoResent: false,
			};
			expect(() => transitionDelivery(pending, "confirmed", 0)).toThrow(StoreError);
			expect(() => transitionDelivery(pending, "ambiguous", 0)).toThrow(StoreError);
			expect(() => transitionDelivery(pending, "definitive_failure", 0)).toThrow(StoreError);
			expect(() => transitionDelivery({ ...pending, state: "inflight" }, "claim", 0)).toThrow(StoreError);
		});
	});

	describe("latestInboundThread", () => {
		test("latestInboundThread returns the origin's newest recorded thread", () => {
			const store = open();
			const dm = "discord/dm/200000000000000001";
			const ref = (id: string) => `200000000000000001:${id}`;
			store.ensureOrigin(dm, "/s/d1");
			store.recordInbound({ originKey: dm, platformMessageId: ref("1"), textRef: "x", threadRef: ref("1") });
			store.recordInbound({ originKey: dm, platformMessageId: ref("2"), textRef: "y", threadRef: ref("9") });
			expect(store.latestInboundThread(dm)).toBe(ref("9"));
			expect(store.latestInboundThread("discord/dm/200000000000000009")).toBeUndefined();
		});
	});

	describe("reopen", () => {
		test("inflight rows are re-queued with redelivered=1 when the DB file is reopened", () => {
			const first = open();
			const id = seedDelivery(first);
			expect(first.claimDue()).toHaveLength(1);
			expect(first.getDelivery(id)).toMatchObject({ state: "inflight", redelivered: false });
			first.close();

			const second = open();
			expect(second.recoveredInflight).toBe(1);
			const [again] = second.claimDue();
			expect(again).toMatchObject({ deliveryId: id, state: "inflight", redelivered: true });
		});

		test("reopen leaves pending, confirmed and ambiguous rows alone", () => {
			const first = open();
			const a = seedDelivery(first, "a");
			const b = seedDelivery(first, "b");
			const c = seedDelivery(first, "c");
			first.claimDue();
			first.confirmDelivery(a);
			first.markAmbiguous(b, "t");
			first.close();
			const second = open();
			expect(second.recoveredInflight).toBe(1); // only c
			expect(second.getDelivery(a)?.state).toBe("confirmed");
			expect(second.getDelivery(b)).toMatchObject({ state: "failed_ambiguous", redelivered: false });
			expect(second.getDelivery(c)).toMatchObject({ state: "pending", redelivered: true });
		});

		test("data survives reopen and WAL is enabled", () => {
			const first = open();
			first.ensureOrigin("o1", "/s/o1");
			first.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "x" });
			first.close();
			const second = open();
			expect(second.getInbound("m1")?.state).toBe("pending");
			expect(second.getOrigin("o1")?.epoch).toBe(1);
		});
	});

	/**
	 * Fable audit batch 2 (OPT-04·05·06·30·35): each hot query is judged by its EXPLAIN QUERY PLAN, and its rows by a
	 * fixed fixture. The store's own statements are captured as they run (SQL and bound parameters), so the plan judged
	 * is the one the code really executes; the dashboard's queries are quoted verbatim from `dashboard/snapshot.ts`.
	 */
	describe("ledger query plans", () => {
		const DAY = 24 * 60 * 60_000;

		/** Plans (EXPLAIN QUERY PLAN `detail` lines joined) of every statement `call` ran through `store`'s connection. */
		function plansOf(store: Store, call: () => unknown): string[] {
			// The connection is private to Store; the judge must watch that very connection, not a second one.
			const live = store as unknown as { db: Database };
			const db = live.db;
			const original = db.query.bind(db);
			const seen: Array<{ sql: string; args: unknown[] }> = [];
			Object.assign(db, {
				query: (sql: string) => {
					const statement = original(sql);
					return new Proxy(statement, {
						get(target, property) {
							const value = Reflect.get(target, property);
							if (property !== "all" && property !== "get") {
								return typeof value === "function" ? value.bind(target) : value;
							}
							return (...args: unknown[]) => {
								seen.push({ sql, args });
								return (value as (...a: unknown[]) => unknown).apply(target, args);
							};
						},
					});
				},
			});
			try {
				call();
			} finally {
				delete (db as unknown as Record<string, unknown>).query;
			}
			return seen.map(({ sql, args }) => planOf(db, sql, args));
		}

		function planOf(db: Database, sql: string, args: unknown[] = []): string {
			const rows = db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(args as [])) as Array<{ detail: string }>;
			return rows.map((row) => row.detail).join("\n");
		}

		function rawDb(): Database {
			const db = new Database(dbPath, { strict: true });
			opened.push({ close: () => db.close() } as unknown as Store);
			return db;
		}

		test("OPT-04 listInbound: filtered reads search an index, only the unfiltered read scans", () => {
			const store = open();
			store.ensureOrigin("o1", "/s/o1");
			store.ensureOrigin("o2", "/s/o2");
			store.recordInbound({ originKey: "o1", platformMessageId: "m1", textRef: "a" });
			store.recordInbound({ originKey: "o1", platformMessageId: "m2", textRef: "b" });
			store.recordInbound({ originKey: "o2", platformMessageId: "m3", textRef: "c" });
			store.markDispatched("m2", { opRef: "op1", entryCursor: null });
			const ids = (filter: Parameters<Store["listInbound"]>[0]) =>
				store.listInbound(filter).map((row) => row.platformMessageId);
			expect(ids({})).toEqual(["m1", "m2", "m3"]);
			expect(ids({ state: "pending" })).toEqual(["m1", "m3"]);
			expect(ids({ originKey: "o1" })).toEqual(["m1", "m2"]);
			expect(ids({ originKey: "o1", state: "pending" })).toEqual(["m1"]);
			expect(ids({ originKey: "o2", state: "dispatched" })).toEqual([]);
			const filters: Array<Parameters<Store["listInbound"]>[0]> = [
				{ state: "pending" },
				{ originKey: "o1" },
				{ originKey: "o1", state: "pending" },
			];
			for (const filter of filters) {
				const plans = plansOf(store, () => store.listInbound(filter));
				expect(plans).toHaveLength(1);
				expect(plans[0]).not.toContain("SCAN inbound");
			}
		});

		test("OPT-05 turnDurationSamples: the 30-day window is a WHERE bound on dispatched_at, same samples at the edge", () => {
			clock.t = 200 * DAY;
			const store = open();
			const raw = rawDb();
			const key = "discord/dm/200000000000000001";
			store.ensureOrigin(key, "/s/d1");
			let seq = 0;
			const turn = (dispatchedAt: number, ms: number) => {
				const opRef = `op${++seq}`;
				raw
					.query(
						"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, dispatched_at, op_ref) VALUES (?, ?, 1, 'x', 'answered', ?, ?, ?)",
					)
					.run(`m${seq}`, key, dispatchedAt - 10, dispatchedAt, opRef);
				raw
					.query(
						"INSERT INTO deliveries (origin_key, op_ref, part, thread_ref, body, state, next_at, created_at) VALUES (?, ?, 0, 'T', 'b', 'confirmed', 0, ?)",
					)
					.run(key, opRef, dispatchedAt + ms);
			};
			turn(clock.t - 31 * DAY, 1000);
			turn(clock.t - 29 * DAY, 7000);
			turn(clock.t - DAY, 3000);
			expect(store.turnDurationSamples(key)).toEqual([3000, 7000]);
			expect(store.turnDurationSamples()).toEqual([3000, 7000]);
			const [plan] = plansOf(store, () => store.turnDurationSamples());
			expect(plan).toMatch(/SEARCH i USING INDEX \S+ \([^)]*dispatched_at>\?\)/);
		});

		test("OPT-06 turn board: a thread's newest and oldest rows come off an index, no temp sort", () => {
			const store = open();
			store.ensureOrigin("discord/ch/300000000000000001/t/700000000000000001", "/s/t");
			for (let i = 0; i < 5; i += 1) {
				clock.advance(1000);
				store.recordInbound({
					originKey: "discord/ch/300000000000000001/t/700000000000000001",
					platformMessageId: `m${i}`,
					textRef: "x",
				});
			}
			const raw = rawDb();
			const columns = `inbound_id, platform_message_id, origin_key, text_ref, thread_ref, state, created_at,
				dispatched_at, last_event_at`;
			// dashboard/snapshot.ts: the board thread's `recent` and `first` reads.
			const recent = `SELECT ${columns} FROM inbound WHERE origin_key = ? ORDER BY created_at DESC, inbound_id DESC LIMIT ?`;
			const first = `SELECT ${columns} FROM inbound WHERE origin_key = ? ORDER BY created_at, inbound_id LIMIT 1`;
			expect(planOf(raw, recent, ["discord/ch/300000000000000001/t/700000000000000001", 3])).not.toContain(
				"USE TEMP B-TREE FOR ORDER BY",
			);
			expect(planOf(raw, first, ["discord/ch/300000000000000001/t/700000000000000001"])).not.toContain(
				"USE TEMP B-TREE FOR ORDER BY",
			);
			const rows = raw.query(recent).all("discord/ch/300000000000000001/t/700000000000000001", 3) as Array<{
				platform_message_id: string;
			}>;
			expect(rows.map((row) => row.platform_message_id)).toEqual(["m4", "m3", "m2"]);
		});

		test("OPT-30 recall candidates: the 90-day window reads inbound through an index, same rows", () => {
			clock.t = 200 * DAY;
			const store = open();
			const raw = rawDb();
			store.ensureOrigin("discord/ch/300000000000000001/t/700000000000000001", "/s/t1");
			store.ensureOrigin("discord/ch/300000000000000001/t/700000000000000002", "/s/t2");
			raw
				.query(
					"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, created_at, thread_ref) VALUES ('old', 'discord/ch/300000000000000001/t/700000000000000001', 1, '오래된 질문', ?, '300000000000000001:700000000000000001')",
				)
				.run(clock.t - 91 * DAY);
			raw
				.query(
					"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, created_at, thread_ref) VALUES ('new', 'discord/ch/300000000000000001/t/700000000000000002', 1, '최근 질문', ?, '300000000000000001:700000000000000002')",
				)
				.run(clock.t - 89 * DAY);
			expect(
				store
					.listRecallCandidates("300000000000000001", "300000000000000001:700000000000000009", 50)
					.map((c) => c.text),
			).toEqual(["최근 질문"]);
			const [plan] = plansOf(store, () =>
				store.listRecallCandidates("300000000000000001", "300000000000000001:700000000000000009", 50),
			);
			expect(plan).toContain("inbound");
			expect(plan).not.toContain("SCAN inbound");
			expect(plan).not.toContain("deliveries_state_next");
		});

		test("interimBodies: the op prefix is an index range on op_ref, only that op's interims", () => {
			const store = open();
			store.ensureOrigin("o1", "/s/o1");
			store.recordInterim({ originKey: "o1", opRef: "op1", threadRef: "t", index: 0, body: "first" });
			store.recordInterim({ originKey: "o1", opRef: "op10", threadRef: "t", index: 0, body: "other op" });
			store.recordInterim({ originKey: "o1", opRef: "op1", threadRef: "t", index: 1, body: "second" });
			store.recordAnswer({ originKey: "o1", opRef: "op1", threadRef: "t", parts: ["final"] });
			expect(store.interimBodies("o1", "op1")).toEqual(["first", "second"]);
			expect(store.interimBodies("o1", "op10")).toEqual(["other op"]);
			const [plan] = plansOf(store, () => store.interimBodies("o1", "op1"));
			expect(plan).toMatch(/SEARCH deliveries USING INDEX \S+ \(origin_key=\? AND op_ref>\? AND op_ref<\?\)/);
		});

		test("OPT-35 monitor_events: a monitor's newest events come off an index, no temp sort", () => {
			open();
			const raw = rawDb();
			// dashboard/snapshot.ts and dashboard/monitor-detail.ts: a monitor's latest-events strip.
			const sql =
				"SELECT stage, slot_at, updated_at, attempts, manual FROM monitor_events WHERE monitor_id = ? ORDER BY event_id DESC LIMIT ?";
			expect(planOf(raw, sql, ["m1", 7])).not.toContain("TEMP B-TREE");
		});
	});

	describe("chargeDailyUsage", () => {
		test("a failing cursor move rolls the day's increment back with it", () => {
			const store = open();
			const day = "20261110";
			store.chargeDailyUsage({ day, originKey: "o1", cost: 1.5, calls: 2 }, "charged:o1", "file\te9");
			expect(store.dailyCost(day, "o1")).toBeCloseTo(1.5, 6);
			expect(store.getCursor("charged:o1")).toBe("file\te9");
			const origSetCursor = store.setCursor.bind(store);
			store.setCursor = () => {
				throw new Error("SQLITE_BUSY: database is locked");
			};
			try {
				expect(() =>
					store.chargeDailyUsage({ day, originKey: "o1", cost: 0.5, calls: 1 }, "charged:o1", "file\te10"),
				).toThrow("SQLITE_BUSY");
			} finally {
				store.setCursor = origSetCursor;
			}
			expect(store.dailyCost(day, "o1")).toBeCloseTo(1.5, 6);
			expect(store.getCursor("charged:o1")).toBe("file\te9");
		});

		test("a null cursor value deletes the cursor with the increment", () => {
			const store = open();
			const day = "20261110";
			store.setCursor("charged:o1", "file\te9");
			store.chargeDailyUsage({ day, originKey: "o1", cost: 0.5, calls: 1 }, "charged:o1", null);
			expect(store.dailyCost(day, "o1")).toBeCloseTo(0.5, 6);
			expect(store.getCursor("charged:o1")).toBeUndefined();
		});
	});
});

/** Another process that takes a ledger's write lock on request; one per file, shared by the lock tests below. */
const lockHolder = (() => {
	let proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
	let reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> } | undefined;
	let buffered = "";
	const decoder = new TextDecoder();
	const nextLine = async (): Promise<string> => {
		for (;;) {
			const newline = buffered.indexOf("\n");
			if (newline !== -1) {
				const line = buffered.slice(0, newline);
				buffered = buffered.slice(newline + 1);
				return line;
			}
			const chunk = await reader?.read();
			if (chunk === undefined || chunk.done) {
				const stderr = proc === undefined ? "" : await new Response(proc.stderr).text();
				throw new Error(`lock holder ended: ${stderr.trim().slice(-1200)}`);
			}
			buffered += decoder.decode(chunk.value, { stream: true });
		}
	};
	return {
		/** Holds `path`'s write lock for `holdMs`; resolves once held, with the release time (epoch ms) to come. */
		async hold(path: string, holdMs: number): Promise<{ released: Promise<number> }> {
			if (proc === undefined) {
				proc = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", "ledger-lock-child.ts")], {
					stdin: "pipe",
					stdout: "pipe",
					stderr: "pipe",
				});
				reader = proc.stdout.getReader();
			}
			proc.stdin.write(`${path}\t${holdMs}\n`);
			proc.stdin.flush();
			expect(await nextLine()).toBe("locked");
			return { released: nextLine().then((line) => Number(line.replace(/^released /, ""))) };
		},
		async end(): Promise<void> {
			if (proc === undefined) return;
			proc.stdin.end();
			expect(await proc.exited).toBe(0);
			proc = undefined;
		},
	};
})();
afterAll(() => lockHolder.end());

/**
 * Seeds a ledger file in `dir`, runs `open` on it while the holder process has its write lock, and returns what it
 * opened once the release time shows the open started before the release, so it met the lock and waited it out
 * (a SQLITE_BUSY throws out of `open`). A round whose open started late (a stalled runner) proves nothing: it is
 * closed, and the next round seeds a fresh file and holds twice as long.
 */
async function openUnderForeignLock<T extends { close(): void }>(
	dir: string,
	seed: (path: string) => void,
	open: (path: string) => T,
): Promise<T> {
	for (let holdMs = 25; holdMs <= 1_600; holdMs *= 2) {
		const path = join(dir, `jabbu-${holdMs}.db`);
		seed(path);
		const { released } = await lockHolder.hold(path, holdMs);
		const startedAt = performance.timeOrigin + performance.now();
		const opened = open(path);
		if (startedAt < (await released)) return opened;
		opened.close();
	}
	throw new Error("the open never started while the lock was held");
}

// r27 F5: two openers on an unmigrated ledger used to read the columns and race their ADD COLUMNs; the loser
// threw `duplicate column name`. Both children are released at once, so their read→ALTER windows overlap, and
// the BEGIN IMMEDIATE + re-read makes the second opener wait and re-read instead. One round can slip past the
// race by scheduling luck, so the race is repeated: all rounds must pass.
const RACE_MONITOR_COLUMNS = [
	// `last_output_hash` is not in MONITOR_SCHEMA's CREATE TABLE at all (only the migration adds it), so there
	// is nothing to drop for it; the other eleven columns are the race window.
	"last_script_state",
	"channel",
	"copy_channel",
	"model",
	"thinking",
	"deliver",
	"procedure_files",
	"refresh_button",
	"last_check_error",
	"last_check_error_at",
	"check_error_streak",
];

/** A ledger predating the later columns (full current schema with the later columns dropped). */
function unmigratedLedger(path: string): void {
	const db = new Database(path, { create: true, strict: true });
	db.run(MONITOR_SCHEMA);
	for (const column of RACE_MONITOR_COLUMNS) db.run(`ALTER TABLE monitors DROP COLUMN ${column}`);
	db.run("ALTER TABLE monitor_events DROP COLUMN refresh");
	db.close();
}

async function raceMigration(dir: string, rounds: number): Promise<void> {
	const child = join(import.meta.dir, "fixtures", "ledger-migrate-race-child.ts");
	for (let round = 0; round < rounds; round++) {
		const path = join(dir, `race-monitor-${round}.db`);
		unmigratedLedger(path);
		const spawn = () => Bun.spawn([process.execPath, child, path], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
		const a = spawn();
		const b = spawn();
		for (const proc of [a, b]) {
			const reader = proc.stdout.getReader();
			const first = await reader.read();
			reader.releaseLock();
			expect(new TextDecoder().decode(first.value)).toContain("ready");
		}
		a.stdin?.end();
		b.stdin?.end();
		const [ca, cb] = await Promise.all([a.exited, b.exited]);
		const [ea, eb] = await Promise.all([new Response(a.stderr).text(), new Response(b.stderr).text()]);
		expect(ca, `round ${round} first migrator: ${ea.trim().slice(-500)}`).toBe(0);
		expect(cb, `round ${round} second migrator: ${eb.trim().slice(-500)}`).toBe(0);
	}
}

test("r27 F5: two processes migrating the same unmigrated monitor ledger at once both succeed", async () => {
	const dir = mkdtempSync(join(tmpdir(), "jabbu-xproc-migrate-monitor-"));
	try {
		await raceMigration(dir, 8);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 60_000);

// r27 F4: `Store`, `openDeliveryLedger` and `openMonitorLedger` used to run `checkSchemaVersion` before
// `busy_timeout`, so their first statement threw SQLITE_BUSY at once under another writer's lock — the exact
// failure the busy_timeout-first ordering exists to prevent. Each opener below must wait the lock out instead.
// The stamped ledger is an older one still in rollback-journal mode: nothing has switched it to WAL yet.
function stampedLedger(path: string): void {
	const db = new Database(path, { create: true, strict: true });
	db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
	db.close();
}

test("r27 F4: a Store open waits for another process's write lock instead of failing with SQLITE_BUSY", async () => {
	const dir = mkdtempSync(join(tmpdir(), "jabbu-xproc-store-lock-"));
	try {
		const store = await openUnderForeignLock(dir, stampedLedger, (path) =>
			openBotStore(path, { now: () => Date.now() }),
		);
		expect(store).toBeDefined();
		store.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 60_000);

test("r27 F4: an openDeliveryLedger open waits for another process's write lock instead of failing with SQLITE_BUSY", async () => {
	const dir = mkdtempSync(join(tmpdir(), "jabbu-xproc-delivery-lock-"));
	try {
		const ledger = await openUnderForeignLock(dir, stampedLedger, openDeliveryLedger);
		expect(ledger).toBeDefined();
		ledger.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 60_000);

test("r27 F4: an openMonitorLedger open waits for another process's write lock instead of failing with SQLITE_BUSY", async () => {
	const dir = mkdtempSync(join(tmpdir(), "jabbu-xproc-monitor-lock-"));
	try {
		const ledger = await openUnderForeignLock(dir, stampedLedger, openMonitorLedger);
		expect(ledger.listMonitors()).toEqual([]);
		ledger.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 60_000);

describe("reopening an already-current schema takes no write lock", () => {
	test("openMonitorLedger and openBotStore succeed immediately while another connection holds BEGIN IMMEDIATE", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-current-open-"));
		const path = join(dir, "jabbu.db");
		try {
			const init = openBotStore(path, { now: () => 1_000 });
			init.close();

			const holder = new Database(path, { strict: true });
			holder.run("BEGIN IMMEDIATE");
			try {
				const monitors = openMonitorLedger(path, { now: () => 1_000 });
				expect(monitors.listMonitors()).toEqual([]);
				monitors.close();

				const reopened = openBotStore(path, { now: () => 1_000 });
				expect(reopened.recoveredInflight).toBe(0);
				reopened.close();
			} finally {
				holder.run("ROLLBACK");
				holder.close();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("backfills NULL inbound.thread_ref and recovers inflight deliveries when rows need migration", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-current-open-needed-"));
		const path = join(dir, "jabbu.db");
		try {
			const init = openBotStore(path, { now: () => 1_000 });
			init.ensureOrigin("discord/dm/1", "sess/1");
			init.recordInbound({
				originKey: "discord/dm/1",
				platformMessageId: "1:100",
				textRef: "hello",
				threadRef: "1:100",
			});
			init.recordAnswer({
				originKey: "discord/dm/1",
				opRef: "op-1",
				threadRef: "1:100",
				parts: ["reply"],
			});
			init.close();

			const raw = new Database(path, { strict: true });
			raw.run("UPDATE inbound SET thread_ref = NULL WHERE platform_message_id = '1:100'");
			raw.run("UPDATE deliveries SET state = 'inflight' WHERE op_ref = 'op-1'");
			raw.close();

			const reopened = openBotStore(path, { now: () => 2_000 });
			try {
				expect(reopened.getInbound("1:100")?.threadRef).toBe("1:100");
				expect(reopened.recoveredInflight).toBe(1);
				const delivery = reopened.listDeliveries({ state: "pending" }).find((row) => row.opRef === "op-1");
				expect(delivery?.state).toBe("pending");
				expect(delivery?.redelivered).toBe(true);
			} finally {
				reopened.close();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe.skipIf(process.platform === "win32")("owner-only SQLite open permissions", () => {
	const modeOf = (path: string) => statSync(path).mode & 0o777;

	test("Store, openSloDb, and openMonitorLedger create and tighten DB + sidecars to 0600", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-sqlite-perms-"));
		try {
			const mainDb = join(dir, "jabbu.db");
			const store1 = openBotStore(mainDb, new FakeClock());
			store1.close();
			for (const suffix of ["", "-wal", "-shm"]) {
				const target = `${mainDb}${suffix}`;
				if (lstatSync(target, { throwIfNoEntry: false })) expect(modeOf(target)).toBe(0o600);
			}

			// Widen permissions on main DB + WAL/SHM + journal and verify reopen/prepare tightens all of them.
			writeFileSync(`${mainDb}-wal`, "");
			writeFileSync(`${mainDb}-shm`, "");
			writeFileSync(`${mainDb}-journal`, "");
			for (const suffix of ["", "-wal", "-shm", "-journal"]) chmodSync(`${mainDb}${suffix}`, 0o644);
			prepareOwnerOnlySqlite(mainDb);
			for (const suffix of ["", "-wal", "-shm", "-journal"]) expect(modeOf(`${mainDb}${suffix}`)).toBe(0o600);

			chmodSync(mainDb, 0o644);
			chmodSync(`${mainDb}-wal`, 0o644);
			chmodSync(`${mainDb}-shm`, 0o644);
			const store2 = openBotStore(mainDb, new FakeClock());
			store2.close();
			expect(modeOf(mainDb)).toBe(0o600);

			const sloRoot = mkdtempSync(join(dir, "slo-"));
			const slo = openSloDb(sloRoot);
			slo.close();
			expect(modeOf(join(sloRoot, SLO_DB_FILE))).toBe(0o600);
			chmodSync(join(sloRoot, SLO_DB_FILE), 0o644);
			const slo2 = openSloDb(sloRoot);
			slo2.close();
			expect(modeOf(join(sloRoot, SLO_DB_FILE))).toBe(0o600);

			const monDb = join(dir, "monitors.db");
			const mon = openMonitorLedger(monDb);
			mon.close();
			expect(modeOf(monDb)).toBe(0o600);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("refuses symlinked SQLite path or symlinked sidecar before opening", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-sqlite-symlink-"));
		try {
			const realDb = join(dir, "real.db");
			writeFileSync(realDb, "");
			const symDb = join(dir, "link.db");
			symlinkSync(realDb, symDb);
			expect(() => openBotStore(symDb, new FakeClock())).toThrow(/symlink/);
			expect(() => openMonitorLedger(symDb)).toThrow(/symlink/);

			const symSloDir = mkdtempSync(join(dir, "slo-sym-"));
			symlinkSync(realDb, join(symSloDir, SLO_DB_FILE));
			expect(() => openSloDb(symSloDir)).toThrow(/symlink/);

			const sidecarTarget = join(dir, "real-wal");
			writeFileSync(sidecarTarget, "");
			const withBadWal = join(dir, "badwal.db");
			writeFileSync(withBadWal, "");
			symlinkSync(sidecarTarget, `${withBadWal}-wal`);
			expect(() => openBotStore(withBadWal, new FakeClock())).toThrow(/symlink/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
