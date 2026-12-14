import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordChannel } from "../src/discord/channel";
import type { CreateMessageArgs, DiscordTransport, EditMessageArgs } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { ApprovalBroker, type ApprovalStore, type ApprovalTimers, approvalActionId } from "../src/safety/approval";
import { openStore, type Store } from "../src/store/db";
import { CardTransport, ManualTimers } from "./helpers/approval-timers";
import { CHANNEL, GUILD, hasButtons, OWNER, OWNER_DM } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

describe("approval-durable", () => {
	let dir: string;
	let store: Store;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-approval-durable-"));
		store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	const quietLog = () => createLogger({ sink: () => undefined, clock: { now: () => 0 }, redact });

	/** Resolves `shown` when the buttons go up and `finalized` when a card edit removes them. */
	class CardTransport extends FakeDiscordTransport {
		readonly shown = Promise.withResolvers<{
			ts: string;
			blocks: readonly unknown[];
			embeds: readonly unknown[] | undefined;
		}>();
		readonly finalized = Promise.withResolvers<{
			text: string;
			blocks: readonly unknown[] | undefined;
			embeds: readonly unknown[] | undefined;
		}>();

		override async editMessage(args: EditMessageArgs): Promise<void> {
			await super.editMessage(args);
			if (args.components !== undefined && hasButtons(args.components)) {
				this.shown.resolve({ ts: args.messageId, blocks: args.components, embeds: args.embeds });
			} else {
				this.finalized.resolve({ text: args.content ?? "", blocks: args.components, embeds: args.embeds });
			}
		}
	}

	function makeBroker(transport: DiscordTransport, timers: ApprovalTimers, now: () => number): ApprovalBroker {
		return new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			log: quietLog(),
			store: store as unknown as ApprovalStore,
			clock: { now },
			timers,
		});
	}

	describe("durable approvals", () => {
		test("the ledger row is the double-click authority", () => {
			store.createApproval({
				approvalId: "D1:1.1",
				channel: "D1",
				messageTs: "1.1",
				summary: "s",
				createdAt: 1_000,
				expiresAt: 61_000,
			});
			expect(store.decideApproval("D1:1.1", "approved", 2_000)).toBe(true);
			expect(store.decideApproval("D1:1.1", "denied", 2_001)).toBe(false);
		});

		test("the origin mapping is stored and a reply settles a pending row once, never a due or decided one", () => {
			store.createApproval({
				approvalId: "C1:1.1",
				channel: "C1",
				messageTs: "1.1",
				summary: "s",
				createdAt: 1_000,
				expiresAt: 61_000,
				originKey: "discord/dm/200000000000000001",
				originThreadRef: "200000000000000001:700000000000000009",
			});
			expect(store.getApproval("C1:1.1")).toMatchObject({
				originKey: "discord/dm/200000000000000001",
				originThreadRef: "200000000000000001:700000000000000009",
				status: "pending",
			});
			expect(store.replyApproval("C1:1.1", "2.2", "go", 2_000)).toBe(true);
			expect(store.replyApproval("C1:1.1", "3.3", "again", 2_001)).toBe(false);
			expect(store.decideApproval("C1:1.1", "approved", 2_002)).toBe(false);
			expect(store.getApproval("C1:1.1")).toMatchObject({ status: "replied", replyTs: "2.2", replyText: "go" });
			store.createApproval({
				approvalId: "C1:4.4",
				channel: "C1",
				messageTs: "4.4",
				summary: "s",
				createdAt: 1_000,
				expiresAt: 5_000,
			});
			expect(store.replyApproval("C1:4.4", "5.5", "late", 5_000)).toBe(false);
		});

		test("an approvals table from before the mapping is rebuilt in place; old rows keep working", () => {
			const path = join(dir, "old.db");
			const old = new Database(path);
			old.run(
				`CREATE TABLE approvals (approval_id TEXT PRIMARY KEY, channel TEXT NOT NULL, message_ts TEXT NOT NULL, summary TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','expired')),
				created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER)`,
			);
			old.run("INSERT INTO approvals VALUES ('D1:1.1','D1','1.1','old card','approved',1000,2000,1500)");
			old.run("INSERT INTO approvals VALUES ('D1:2.2','D1','2.2','pending card','pending',1000,90000,NULL)");
			old.close();
			const migrated = openStore({ timezone: "Asia/Seoul", path, clock: { now: () => 1_000 }, redact });
			expect(migrated.getApproval("D1:1.1")).toMatchObject({ status: "approved", originKey: null, replyTs: null });
			expect(migrated.replyApproval("D1:2.2", "3.3", "ok", 2_000)).toBe(true);
			expect(migrated.getApproval("D1:2.2")?.status).toBe("replied");
			migrated.close();
			// Opening again is a no-op (the CHECK already allows `replied`).
			const again = openStore({ timezone: "Asia/Seoul", path, clock: { now: () => 1_000 }, redact });
			expect(again.getApproval("D1:2.2")?.status).toBe("replied");
			again.close();
		});

		test("expirePendingApprovals only expires due rows unless forced", () => {
			store.createApproval({
				approvalId: "D1:1.1",
				channel: "D1",
				messageTs: "1.1",
				summary: "s",
				createdAt: 1_000,
				expiresAt: 2_000,
			});
			store.createApproval({
				approvalId: "D1:2.2",
				channel: "D1",
				messageTs: "2.2",
				summary: "s",
				createdAt: 1_000,
				expiresAt: 90_000,
			});
			expect(store.expirePendingApprovals(5_000).map((row) => row.approvalId)).toEqual(["D1:1.1"]);
			const forced = store.expirePendingApprovals(5_000, false);
			// The due sweep already expired 1.1; the forced pass takes the remaining pending row.
			expect(forced.map((row) => row.approvalId)).toEqual(["D1:2.2"]);
			expect(store.decideApproval("D1:2.2", "approved", 5_001)).toBe(false);
		});

		test("a restart expires every pending card and says so on them", async () => {
			const transport = new CardTransport();
			const timers = new ManualTimers();
			const broker1 = makeBroker(transport, timers, () => 1_000);
			void broker1.request(OWNER_DM, "git push --force");
			const { ts } = await transport.shown.promise;

			// New broker over the same ledger (the old process is gone): the boot sweep expires and relabels the card.
			const expired = await makeBroker(transport, timers, () => 2_000).expireStale(false);
			expect(expired).toBe(1);
			const final = await transport.finalized.promise;
			expect(final.text).toContain("재시작으로 만료됨");
			expect(final.blocks).toEqual([]);
			// The stale waiter cannot be granted anything anymore.
			expect(store.decideApproval(`${OWNER_DM}:${ts}`, "approved", 3_000)).toBe(false);
		});

		test("a timed-out request lands as expired in the ledger", async () => {
			const transport = new CardTransport();
			const timers = new ManualTimers();
			const broker = makeBroker(transport, timers, () => 1_000);
			const done = broker.request(OWNER_DM, "s");
			const { ts } = await transport.shown.promise;
			timers.fireAll();
			expect(await done).toBe("timeout");
			await transport.finalized.promise;
			expect(store.decideApproval(`${OWNER_DM}:${ts}`, "approved", 2_000)).toBe(false);
		});

		test("an aborted wait (daemon restart, stopped turn) lands as expired and its card does not read as a denial", async () => {
			const transport = new CardTransport();
			const timers = new ManualTimers();
			const abort = new AbortController();
			const done = makeBroker(transport, timers, () => 1_000).ask(OWNER_DM, "git push", { signal: abort.signal });
			const { ts } = await transport.shown.promise;
			abort.abort();
			expect(await done).toBe("denied");
			expect(store.getApproval(`${OWNER_DM}:${ts}`)?.status).toBe("expired");
			const final = await transport.finalized.promise;
			expect(final.text).not.toContain("⛔ 거절됨");
			// The buttons are gone; the card keeps its title and shows the abort as its result line.
			expect(hasButtons(final.blocks)).toBe(false);
			expect(JSON.stringify(final.embeds)).toContain("기다리던 작업이 중단돼 만료됨");
		});

		test("a buttons edit that throws lands as expired in the ledger, not an owner denial", async () => {
			const transport = new CardTransport();
			transport.failNext.editMessage = [new Error("discord down")];
			const timers = new ManualTimers();
			const broker = makeBroker(transport, timers, () => 1_000);
			const done = broker.request(OWNER_DM, "deploy");
			// The tool call still fails closed, exactly as the pinned test expects.
			expect(await done).toBe("denied");
			const ts = transport.calls.find((call) => call.method === "createMessage")?.id ?? "";
			expect(store.getApproval(`${OWNER_DM}:${ts}`)?.status).toBe("expired");
			expect(broker.pendingCount).toBe(0);
			expect(timers.callbacks.size).toBe(0);
			const final = await transport.finalized.promise;
			expect(final.text).not.toContain("⛔ 거절됨");
			expect(final.text).toContain("시간 초과");
			expect(hasButtons(final.blocks)).toBe(false);
		});

		test("a ledger without the detail and link columns gains them; old rows stay and a second open is a no-op", () => {
			const path = join(dir, "pre-detail.db");
			const old = new Database(path);
			old.run(
				`CREATE TABLE approvals (approval_id TEXT PRIMARY KEY, channel TEXT NOT NULL, message_ts TEXT NOT NULL, summary TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','expired','replied')),
				created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER, origin_key TEXT,
				origin_thread_ref TEXT, reply_ts TEXT, reply_text TEXT)`,
			);
			old.run(
				"INSERT INTO approvals (approval_id, channel, message_ts, summary, status, created_at, expires_at, origin_key) VALUES ('C1:1.1','C1','1.1','old card','pending',1000,90000,'discord/dm/200000000000000001')",
			);
			old.close();
			for (let open = 0; open < 2; open++) {
				const migrated = openStore({ timezone: "Asia/Seoul", path, clock: { now: () => 1_000 }, redact });
				expect(migrated.getApproval("C1:1.1")).toMatchObject({
					status: "pending",
					originKey: "discord/dm/200000000000000001",
				});
				migrated.close();
			}
			const check = new Database(path, { readonly: true });
			const names = (check.query("PRAGMA table_info(approvals)").all() as Array<{ name: string }>).map((c) => c.name);
			expect(names).toEqual(expect.arrayContaining(["detail_json", "card_url", "origin_url"]));
			expect(check.query("SELECT summary, detail_json, card_url, origin_url FROM approvals").all()).toEqual([
				{ summary: "old card", detail_json: null, card_url: null, origin_url: null },
			]);
			check.close();
		});

		test("the pre-'replied' rebuild keeps the origin and reply columns the old table already had", () => {
			const path = join(dir, "pre-replied.db");
			const old = new Database(path);
			old.run(
				`CREATE TABLE approvals (approval_id TEXT PRIMARY KEY, channel TEXT NOT NULL, message_ts TEXT NOT NULL, summary TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','expired')),
				created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER, origin_key TEXT,
				origin_thread_ref TEXT, reply_ts TEXT, reply_text TEXT)`,
			);
			old.run(
				"INSERT INTO approvals (approval_id, channel, message_ts, summary, status, created_at, expires_at, decided_at, origin_key, origin_thread_ref, reply_ts, reply_text) VALUES ('C1:2.2','C1','2.2','settled card','approved',1000,90000,2000,'discord/dm/200000000000000001','C1:T1','3.3','네, 진행하세요')",
			);
			old.close();
			const migrated = openStore({ timezone: "Asia/Seoul", path, clock: { now: () => 1_000 }, redact });
			expect(migrated.getApproval("C1:2.2")).toMatchObject({
				status: "approved",
				originKey: "discord/dm/200000000000000001",
				originThreadRef: "C1:T1",
				replyTs: "3.3",
				replyText: "네, 진행하세요",
			});
			migrated.close();
		});

		/** The raw ledger row of one card: what the dashboard reads. */
		const rawRow = (id: string): { detail_json: string | null; card_url: string | null; origin_url: string | null } => {
			const db = new Database(join(dir, "jabbu.db"), { readonly: true });
			try {
				return db.query("SELECT detail_json, card_url, origin_url FROM approvals WHERE approval_id = ?").get(id) as {
					detail_json: string | null;
					card_url: string | null;
					origin_url: string | null;
				};
			} finally {
				db.close();
			}
		};

		test("ask stores the card's own redacted, cut detail; detail-less ask and request store NULL", async () => {
			const transport = new CardTransport();
			const timers = new ManualTimers();
			const long = `rm -rf /srv/build ${"x".repeat(500)}`;
			const done = makeBroker(transport, timers, () => 1_000).ask(OWNER_DM, "clean build", {
				detail: {
					action: long,
					why: "token xoxb-TEST-0 leaked",
					impact: "key sk-TESTKEY123 rotates",
					rollback: "deleted files are gone",
				},
			});
			const { ts } = await transport.shown.promise;
			const stored = JSON.parse(rawRow(`${OWNER_DM}:${ts}`).detail_json ?? "null") as Record<string, string>;
			expect(Object.keys(stored)).toEqual(["action", "why", "impact", "rollback"]);
			expect(stored.action).toBe(long.slice(0, 400));
			expect(stored.why).toBe("token [REDACTED] leaked");
			expect(stored.impact).toBe("key [REDACTED] rotates");
			const card = transport.calls.find((call) => call.method === "createMessage");
			const cardText = card?.method === "createMessage" ? JSON.stringify(card.embeds) : "";
			for (const [label, key] of [
				["할 일", "action"],
				["이유", "why"],
				["영향", "impact"],
				["되돌리기", "rollback"],
			] as const) {
				expect(cardText).toContain(JSON.stringify({ name: label, value: stored[key] }).slice(1, -1));
			}
			timers.fireAll();
			expect(await done).toBe("timeout");
			const raw = new Database(join(dir, "jabbu.db"), { readonly: true });
			const dump = JSON.stringify(raw.query("SELECT * FROM approvals").all());
			raw.close();
			expect(dump).not.toContain("xoxb-");
			expect(dump).not.toContain("sk-");

			for (const [channel, start] of [
				[
					"200000000000000002",
					(broker: ApprovalBroker) => broker.ask("200000000000000002", "plain ask", { detail: { action: "  " } }),
				],
				["200000000000000003", (broker: ApprovalBroker) => broker.request("200000000000000003", "plain request")],
			] as const) {
				const next = new CardTransport();
				const nextTimers = new ManualTimers();
				const pending = start(makeBroker(next, nextTimers, () => 1_000));
				const shown = await next.shown.promise;
				expect(rawRow(`${channel}:${shown.ts}`).detail_json).toBeNull();
				nextTimers.fireAll();
				await pending;
			}
		});

		test("ask stores the card and asking-thread permalinks; a throwing permalink leaves NULLs and the decision intact", async () => {
			const THREAD_ROOT = "700000000000000077";
			const transport = new CardTransport();
			transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
			const timers = new ManualTimers();
			const broker = makeBroker(transport, timers, () => 1_000);
			const done = broker.ask(CHANNEL, "deploy", {
				origin: { originKey: `discord/ch/${CHANNEL}/t/${THREAD_ROOT}`, channel: CHANNEL, threadTs: THREAD_ROOT },
			});
			const { ts } = await transport.shown.promise;
			expect(rawRow(`${CHANNEL}:${ts}`)).toEqual({
				detail_json: null,
				card_url: `https://discord.com/channels/${GUILD}/${CHANNEL}/${ts}`,
				origin_url: `https://discord.com/channels/${GUILD}/${CHANNEL}/${THREAD_ROOT}`,
			});
			expect(broker.handleAction({ actionId: `jabbu:approval:approve:${CHANNEL}:${ts}`, userId: OWNER })).toBe(true);
			expect(await done).toBe("approved");

			// A fresh fake transport restarts its id sequence, so each round asks in its own channel.
			for (const [channel, decision, outcome] of [
				["300000000000000007", "approve", "approved"],
				["300000000000000008", "deny", "denied"],
			] as const) {
				const failing = new CardTransport();
				failing.failNext.getChannel = [new Error("discord down"), new Error("discord down")];
				const failingBroker = makeBroker(failing, new ManualTimers(), () => 1_000);
				const pending = failingBroker.ask(channel, "deploy", {
					origin: { originKey: `discord/ch/${channel}/t/${THREAD_ROOT}`, channel, threadTs: THREAD_ROOT },
				});
				const shown = await failing.shown.promise;
				expect(failing.count("getChannel")).toBe(2);
				expect(rawRow(`${channel}:${shown.ts}`)).toEqual({ detail_json: null, card_url: null, origin_url: null });
				expect(
					failingBroker.handleAction({ actionId: `jabbu:approval:${decision}:${channel}:${shown.ts}`, userId: OWNER }),
				).toBe(true);
				expect(await pending).toBe(outcome);
				expect(store.getApproval(`${channel}:${shown.ts}`)?.status).toBe(outcome);
			}
		});

		test("a ledger that throws on the click fails closed: approve is refused, deny still settles", async () => {
			const transport = new CardTransport();
			const broker = makeBroker(transport, new ManualTimers(), () => 1_000);
			const done = broker.request(OWNER_DM, "git push --force");
			const { ts } = await transport.shown.promise;
			store.decideApproval = () => {
				throw new Error("database is locked");
			};
			expect(broker.handleAction({ actionId: `jabbu:approval:approve:${OWNER_DM}:${ts}`, userId: OWNER })).toBe(false);
			expect(broker.handleAction({ actionId: `jabbu:approval:deny:${OWNER_DM}:${ts}`, userId: OWNER })).toBe(true);
			expect(await done).toBe("denied");
		});

		test("the buttons show the default 30-minute deadline in the owner's time zone", async () => {
			const transport = new CardTransport();
			const timers = new ManualTimers();
			const askedAt = Date.parse("2026-10-27T00:03:00+09:00");
			const done = makeBroker(transport, timers, () => askedAt).request(OWNER_DM, "git push");
			const { embeds } = await transport.shown.promise;
			expect(JSON.stringify(embeds)).toContain("00:33");
			timers.fireAll();
			expect(await done).toBe("timeout");
		});
	});
});

// R34 F1: an injected reply must never answer a card — including an approval whose ledger row was never
// recorded (`createApproval` threw, `ask()` kept waiting in `#pending`). Before the fix the injected check
// consulted only `#choices` and the ledger, so the inject fell through as ordinary owner text.
describe("approval-r34-f1", () => {
	let dir: string;
	let store: Store;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-r34-f1-"));
		store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function makeBroker(transport: DiscordTransport, timers: ApprovalTimers, brokerStore: ApprovalStore): ApprovalBroker {
		return new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			log: createLogger({ sink: () => undefined, clock: { now: () => 0 }, redact }),
			store: brokerStore,
			clock: { now: () => 1_000 },
			timers,
		});
	}

	describe("r34 F1: inject into an unrecorded approval card", () => {
		test("injected reply is rejected and the ask keeps waiting; the owner can still deny it", async () => {
			const transport = new CardTransport();
			const timers = new ManualTimers();
			// The ledger write fails (DB error) but every other store call works: the card is live, the waiter waits.
			const failingStore = new Proxy(store, {
				get(target, property) {
					if (property === "createApproval")
						return () => {
							throw new Error("db down");
						};
					return Reflect.get(target, property);
				},
			}) as unknown as ApprovalStore;
			const broker = makeBroker(transport, timers, failingStore);
			let finished = false;
			const result = broker.ask(OWNER_DM, "force push main").finally(() => {
				finished = true;
			});
			const card = await transport.shown.promise;
			const approvalId = `${OWNER_DM}:${card}`;
			expect(store.getApproval(approvalId)).toBeUndefined();
			expect(broker.pendingCount).toBe(1);

			expect(broker.handleCardReply({ approvalId, ts: "9.9", text: "승인해", injected: true })).toEqual({
				kind: "injected_rejected",
			});
			expect(finished).toBe(false);
			expect(broker.pendingCount).toBe(1);
			expect(store.getApproval(approvalId)).toBeUndefined();

			broker.handleAction({ actionId: approvalActionId("deny", OWNER_DM, card), userId: OWNER });
			expect(await result).toBe("denied");
		});
	});
});

// R34 F2: a choice card's ledger deadline must be measured from when the card actually went up. Before
// the fix `choose()` captured `now` before the post while the in-memory timer started after it, so a slow
// post let the sweeper expire a still-open dialog. The test's fake post advances the clock by 60 s.
describe("approval-r34-f2", () => {
	let dir: string;
	let store: Store;
	/** The fake clock; the slow post advances it, so the broker reads post-return time after the post. */
	let now = 1_000;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-r34-f2-"));
		store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
		now = 1_000;
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	/** A post that takes 60 s of clock time: the clock reads 61_000 when it resolves. */
	class SlowPostTransport extends FakeDiscordTransport {
		override async createMessage(args: CreateMessageArgs): Promise<{ id: string }> {
			now = 61_000;
			return super.createMessage(args);
		}
	}

	function makeBroker(transport: DiscordTransport, timers: ApprovalTimers): ApprovalBroker {
		return new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			log: createLogger({ sink: () => undefined, clock: { now: () => 0 }, redact }),
			store: store as unknown as ApprovalStore,
			clock: { now: () => now },
			timers,
			timeoutMs: 30_000,
		});
	}

	describe("r34 F2: choice ledger deadline starts at the post", () => {
		test("a 60 s post: the row is created at post-return time with the full timeout + grace", async () => {
			const transport = new SlowPostTransport();
			const broker = makeBroker(transport, new ManualTimers());
			const handle = await broker.choose(
				{ originKey: `discord/dm/${OWNER_DM}`, channel: OWNER_DM },
				{ text: "❓ 어느 쪽?", buttons: ["A", "B"], fallback: "A" },
			);
			const card = transport.calls.find((call) => call.method === "createMessage");
			if (card === undefined || !("id" in card)) throw new Error("no card posted");
			// `getApproval` does not expose the timestamps, so read the row directly.
			const db = new Database(join(dir, "jabbu.db"), { readonly: true });
			const row = db
				.query("SELECT created_at, expires_at FROM approvals WHERE approval_id = ?")
				.get(`${OWNER_DM}:${card.id}`) as { created_at: number; expires_at: number } | null;
			db.close();
			expect(row).toEqual({ created_at: 61_000, expires_at: 61_000 + 30_000 + 60_000 });
			await handle.close("닫힘");
		});
	});
});

// R34 F3: a reply that arrives after the ledger deadline but while the waiter is still alive.
// R34 pinned it as dropped (`duplicate`): the route fallback was only meant for the no-live-waiter restart
// case (pinned by AC-6). R43 F2 supersedes that pin: the reply is a genuine first-time owner message, not a
// replay (true replays stay `duplicate` via `row.replyTs` / `choice.replies`), and dropping it silently loses
// the owner's text. Routing hands it to the asking conversation as a normal owner message (queued behind the
// parked turn, dispatched once the wait ends in timeout); the card itself stays unsettled, so nothing is
// wrongly approved.
describe("approval-r34-f3", () => {
	let dir: string;
	let store: Store;
	/** The fake clock; the test advances it past the ledger deadline without firing the waiter's timer. */
	let now = 1_000;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-r34-f3-"));
		store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
		now = 1_000;
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function makeBroker(transport: DiscordTransport, timers: ApprovalTimers): ApprovalBroker {
		return new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			log: createLogger({ sink: () => undefined, clock: { now: () => 0 }, redact }),
			store: store as unknown as ApprovalStore,
			clock: { now: () => now },
			timers,
			timeoutMs: 5_000,
		});
	}

	describe("r34 F3: late reply with a live waiter", () => {
		test("a reply past expiresAt but before the timer fires is routed, not dropped; the ask times out", async () => {
			const transport = new CardTransport();
			const timers = new ManualTimers();
			const broker = makeBroker(transport, timers);
			const origin = {
				originKey: `discord/dm/${OWNER_DM}`,
				channel: OWNER_DM,
				threadTs: "700000000000000001",
			};
			let finished = false;
			const result = broker.ask(OWNER_DM, "force push main", { origin }).finally(() => {
				finished = true;
			});
			const card = await transport.shown.promise;
			const approvalId = `${OWNER_DM}:${card}`;
			expect(store.getApproval(approvalId)).toMatchObject({ status: "pending", originKey: origin.originKey });

			// Past the ledger deadline (expiresAt = 1_000 + 5_000) with the waiter's timer still unfired.
			now = 7_000;
			expect(broker.handleCardReply({ approvalId, ts: "9.9", text: "해줘" })).toEqual({
				kind: "route",
				originKey: origin.originKey,
			});
			expect(finished).toBe(false);
			expect(store.getApproval(approvalId)?.status).toBe("pending");

			timers.fireAll();
			expect(await result).toBe("timeout");
		});
	});
});
