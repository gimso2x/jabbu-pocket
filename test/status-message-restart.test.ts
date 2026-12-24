import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { setImmediate as settle } from "node:timers/promises";
import { DiscordCallError, DiscordRateLimitedError } from "../src/channel/discord-errors";
import { type StatusEntry, type StatusPlatform, StatusTracker } from "../src/channel/status";
import type { Daemon } from "../src/daemon/daemon";
import { DiscordAdapter } from "../src/discord/adapter";
import { DiscordChannel } from "../src/discord/channel";
import type { MessageTarget } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { discordBinding, makeHome, OWNER, OWNER_DM, ownerMessage, WaitingDiscordTransport } from "./helpers/bot-home";
import { createDiscordRecoveryAdapter, openRecoveryStore } from "./helpers/discord-recovery";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { within } from "./helpers/within";

const PREFIX = "status_msg:";

class Transport extends WaitingDiscordTransport {
	/** Set: a delete of this message id waits for the promise. */
	readonly holds = new Map<string, Promise<void>>();

	override async deleteMessage(args: MessageTarget): Promise<void> {
		await super.deleteMessage(args);
		await this.holds.get(args.messageId);
	}

	deletes(): string[] {
		return this.calls.flatMap((call) => (call.method === "deleteMessage" ? [call.messageId] : []));
	}

	statusIds(): string[] {
		return this.calls.flatMap((call) =>
			call.method === "createMessage" && call.content?.startsWith("⏳") ? [call.id] : [],
		);
	}
}

describe("status message across a restart", () => {
	let dirs: string[];
	let dir: string;
	let store: Store;
	let transport: Transport;
	let now: number;
	let logs: string[];

	beforeEach(() => {
		dirs = [];
		({ dir, store } = openRecoveryStore(dirs, "jabbu-status-restart-"));
		transport = new Transport();
		now = 1_800_000_000_000;
		logs = [];
	});

	afterEach(() => {
		store.close();
		for (const path of dirs) rmSync(path, { recursive: true, force: true });
	});

	/** One daemon process's adapter over the shared database and Discord. */
	async function boot() {
		const adapter = createDiscordRecoveryAdapter({
			dir,
			store,
			channel: new DiscordChannel(transport, { ownerUserId: OWNER }),
			clock: { now: () => now },
		});
		if (!(adapter instanceof DiscordAdapter)) throw new Error("not the Discord adapter");
		await within(adapter.start(), 2_000, "adapter start");
		return adapter;
	}

	/** Sends an owner DM and returns its thread ref and the ⏳ message posted for it. */
	async function turn(id: string) {
		const before = transport.statusIds().length;
		await transport.emitMessage(ownerMessage(id, "work"));
		const statusId = transport.statusIds()[before];
		if (statusId === undefined) throw new Error("no status message posted");
		return { threadRef: `${OWNER_DM}:${id}`, origin: `discord/dm/${OWNER_DM}`, statusId };
	}

	const keys = () => store.listCursorKeys(PREFIX);

	test("the dead process's status is deleted once; the new turn's status goes only with its own turn", async () => {
		const first = await boot();
		const old = await turn("700000000000000001");
		await first.stop();

		const second = await boot();
		const fresh = await turn("700000000000000002");
		await second.tick();
		await settle();
		await second.tick();
		expect(transport.deletes()).toEqual([old.statusId]);
		expect(keys()).toHaveLength(1);

		await second.finishStatus(fresh.threadRef, fresh.origin, "done", "delete");
		expect(transport.deletes()).toEqual([old.statusId, fresh.statusId]);
		expect(keys()).toEqual([]);
	});

	test("a message left as the final label is neither deleted nor edited after a restart", async () => {
		const first = await boot();
		const done = await turn("700000000000000001");
		await first.finishStatus(done.threadRef, done.origin, "done", "update");
		expect(keys()).toEqual([]);
		await first.stop();

		const edits = transport.count("editMessage");
		const second = await boot();
		await second.tick();
		expect(transport.deletes()).toEqual([]);
		expect(transport.count("editMessage")).toBe(edits);
	});

	test("a finish Discord did not accept keeps the message for the next start", async () => {
		const first = await boot();
		const old = await turn("700000000000000001");
		const down = () => new DiscordCallError("ambiguous", "socket closed");
		transport.failNext.deleteMessage = [down()];
		transport.failNext.editMessage = [down()];
		await first.finishStatus(old.threadRef, old.origin, "failed", "delete");
		expect(keys()).toHaveLength(1);

		const second = await boot();
		await second.tick();
		await settle();
		expect(transport.deletes()).toEqual([old.statusId, old.statusId]);
		expect(keys()).toEqual([]);
	});

	test("a rate-limited cleanup keeps the key and deletes on a later tick", async () => {
		await boot();
		const old = await turn("700000000000000001");
		const second = await boot();
		transport.failNext.deleteMessage = [new DiscordRateLimitedError(1_000)];
		await second.tick();
		await settle();
		expect(keys()).toHaveLength(1);
		now += 2_000;
		await second.tick();
		await settle();
		expect(transport.deletes()).toEqual([old.statusId, old.statusId]);
		expect(keys()).toEqual([]);
	});

	test.each([
		["already gone", 404, 10008],
		["refused", 403, 50013],
	])("a message %s only drops the key, for good", async (_name, status, code) => {
		await boot();
		await turn("700000000000000001");
		const second = await boot();
		transport.failNext.deleteMessage = [new DiscordCallError("definitive", "no", status, code)];
		await second.tick();
		await settle();
		await second.tick();
		expect(transport.deletes()).toHaveLength(1);
		expect(keys()).toEqual([]);
	});

	test("a failing or hanging cleanup holds back neither the start nor the next turn", async () => {
		await boot();
		const failing = await turn("700000000000000001");
		const hanging = await turn("700000000000000002");
		transport.holds.set(hanging.statusId, new Promise<never>(() => {}));
		transport.failNext.deleteMessage = [new DiscordCallError("ambiguous", "socket closed")];

		const second = await boot();
		await within(second.tick(), 2_000, "tick");
		const fresh = await turn("700000000000000003");
		await within(second.finishStatus(fresh.threadRef, fresh.origin, "done", "delete"), 2_000, "finish");

		expect(transport.deletes().toSorted()).toEqual([failing.statusId, hanging.statusId, fresh.statusId].toSorted());
		// Both stay for the next start: neither delete was answered.
		expect(keys()).toHaveLength(2);
	});

	/** A tracker over the real store with a Discord that accepts everything; `deleted` lists removed message ids. */
	function tracked(options: { hold?: Promise<void>; limited?: () => boolean } = {}) {
		const deleted: string[] = [];
		let posted = 0;
		const platform: StatusPlatform = {
			create: async (entry: StatusEntry) => {
				posted += 1;
				entry.statusChannel = "c";
				entry.statusId = `${now}-${posted}`;
			},
			edit: async (entry, _text, final) => {
				entry.messageClosed ||= final;
				return false;
			},
			remove: async (entry) => {
				if (options.limited?.() === true) return true;
				deleted.push(entry.statusId ?? "");
				entry.messageClosed = true;
				return false;
			},
			removeEyes: async () => false,
			addMark: async () => false,
		};
		const tracker = new StatusTracker({
			platform,
			clock: { now: () => now },
			intervalMs: 15_000,
			persist: {
				cursors: store,
				log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => now }, redact }),
				removeLeftover: async ({ messageId }) => {
					await options.hold;
					deleted.push(messageId);
					return "done";
				},
			},
		});
		const begin = async (originKey: string, showStatus = true) => {
			now += 1;
			await tracker.begin("100:200", originKey, {
				channel: "100",
				root: "200",
				reaction: { channelId: "100", messageId: "200" },
				showStatus,
				setup: Promise.resolve(),
			});
		};
		return { tracker, begin, deleted };
	}

	test("two conversations of one thread keep their own messages", async () => {
		const first = tracked();
		await first.begin("lane");
		await first.begin("chat");
		await first.tracker.finish("100:200", "lane", "done", "delete");
		expect(keys()).toHaveLength(1);
		expect(keys()[0]).toContain("\nchat\n");

		const second = tracked();
		await second.begin("lane");
		await second.tracker.tick();
		await settle();
		expect(second.deleted).toHaveLength(1);
		expect(second.deleted[0]).not.toBe(first.deleted[0]);
		expect(keys()).toHaveLength(1);
		expect(keys()[0]).toContain("\nlane\n");
	});

	test("an old cleanup that ends after a new status of the same conversation leaves the new key", async () => {
		await tracked().begin("chat");
		const stale = keys();
		const release = Promise.withResolvers<void>();
		const second = tracked({ hold: release.promise });
		await second.tracker.tick();
		await second.begin("chat");
		release.resolve();
		await settle();
		expect(keys()).toHaveLength(1);
		expect(keys()).not.toEqual(stale);
	});

	test("a displaced turn's late delete leaves the newer turn's key, and a restart finds both", async () => {
		let limited = true;
		const first = tracked({ limited: () => limited });
		await first.begin("chat");
		await first.tracker.finish("100:200", "chat", "done", "delete");
		await first.begin("chat");
		expect(keys()).toHaveLength(2);

		const crashed = tracked();
		await crashed.tracker.tick();
		await settle();
		expect(crashed.deleted).toHaveLength(2);
		expect(keys()).toEqual([]);
		// Same database state as before that restart, to run the first process on.
		for (const id of crashed.deleted) store.setCursor(`${PREFIX}100:200\nchat\n${id}`, "c");
		const newest = keys().at(-1);
		limited = false;
		await first.tracker.tick();
		await settle();
		expect(keys()).toEqual(newest === undefined ? [] : [newest]);
	});

	test("a command thread without a status message writes no key", async () => {
		const first = tracked();
		await first.begin("chat", false);
		expect(keys()).toEqual([]);
	});

	test("a cursor write failure leaves the status and the turn running", async () => {
		const first = tracked();
		store.setCursor = () => {
			throw new Error("disk full");
		};
		await first.begin("chat");
		await first.tracker.finish("100:200", "chat", "done", "delete");
		expect(first.deleted).toHaveLength(1);
		expect(logs.some((line) => line.includes("status_cursor_failed"))).toBe(true);
	});
});

describe("status message across a daemon restart", () => {
	test("the next daemon deletes the message of the turn that was running", async () => {
		const home = makeHome("jabbu-status-daemon-");
		const transport = new Transport();
		const sessions = new FakeSessionStore();
		const daemons: Daemon[] = [];
		const build = () => {
			const daemon = testDaemon({
				config: home.config,
				channels: [discordBinding(transport)],
				log: createLogger({ sink: () => {}, clock: { now: () => Date.now() }, redact }),
				driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
				sweepMs: 3_600_000,
				gateSweepMs: 0,
				stopDrainMs: 0,
			});
			daemons.push(daemon);
			return daemon;
		};
		try {
			const first = build();
			await first.start();
			await transport.emitMessage(ownerMessage("700000000000000001", "work"));
			await transport.waitForPosts((text) => text.startsWith("⏳"));
			const [old] = transport.statusIds();
			await first.stop();
			expect(transport.deletes()).toEqual([]);

			const second = build();
			await second.start();
			await second.pump();
			expect(transport.deletes()).toEqual([old ?? ""]);
		} finally {
			for (const daemon of daemons) await daemon.stop();
			home.remove();
		}
	});
});
