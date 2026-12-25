import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Daemon } from "../src/daemon/daemon";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import {
	BOT,
	discordBinding,
	GUILD,
	makeHome,
	ownerMessage,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { within } from "./helpers/within";

// `!stop` / `!new` end the thread's waiting. One held by a restart drain runs in the next process and must end it
// there too, but only what was registered before the command was received.
describe("a conversation reset ends the thread's follow-ups and promises", () => {
	const CHANNEL = "111111111111111111"; // gitleaks:allow (fake snowflake)
	const THREAD = "222222222222222222"; // gitleaks:allow (fake snowflake)
	const ORIGIN = `discord/ch/${CHANNEL}/t/${THREAD}`;
	const THREAD_REF = `${CHANNEL}:${THREAD}`;
	const T0 = 1_800_000_000_000;
	const MIN = 60_000;

	let home: TestHome;
	let clock: { t: number; now(): number };
	let transport: WaitingDiscordTransport;
	let daemon: Daemon;
	let logs: string[];
	let waiters: Set<() => void>;
	let seq = 0;

	async function boot(): Promise<void> {
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		transport.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD, name: "작업" });
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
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
			sweepMs: 3_600_000,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
	}

	/** Resolves once a log line of `event` exists (bounded). */
	function logged(event: string): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const check = () => {
			if (!logs.some((line) => line.includes(`event=${event} `))) return;
			waiters.delete(check);
			resolve();
		};
		waiters.add(check);
		check();
		return within(promise, 5_000, `a ${event} log line`);
	}

	beforeEach(async () => {
		home = makeHome("jabbu-reset-close-");
		clock = {
			t: T0,
			now() {
				return this.t;
			},
		};
		logs = [];
		waiters = new Set();
		seq = 0;
		await boot();
		daemon.store.ensureOrigin(ORIGIN, join(home.dir, "sessions", "thread"));
	});

	afterEach(async () => {
		await daemon.stop();
		home.remove();
	});

	const say = (content: string) => {
		seq += 1;
		const id = (500_000_000_000_000_000n + BigInt(seq)).toString();
		return transport.emitMessage(ownerMessage(id, `<@${BOT}> ${content}`, { channel_id: THREAD, guild_id: GUILD }));
	};

	/** One wait follow-up and one promise, both registered now and named `name`. */
	function register(name: string): void {
		daemon.store.followups.arm({
			origin: `discord/ch/${CHANNEL}`,
			threadRef: THREAD_REF,
			label: name,
			now: clock.t,
			ttlMs: 60 * MIN,
		});
		seq += 1;
		daemon.store.promises.insertAll([
			{
				originKey: ORIGIN,
				deliveryId: seq,
				sentence: 0,
				turnOp: `op-${name}`,
				epoch: daemon.store.getOrigin(ORIGIN)?.epoch ?? 0,
				said: name,
				dueAt: clock.t + 30 * MIN,
				since: clock.t,
				now: clock.t,
			},
		]);
	}

	function armTimer(): void {
		daemon.store.followups.timers.arm({
			origin: `discord/ch/${CHANNEL}`,
			threadRef: THREAD_REF,
			label: "timer",
			note: "확인해",
			cron: null,
			zone: null,
			dueAt: clock.t + 30 * MIN,
			expiresAt: clock.t + 90 * MIN,
			closeOnPeer: false,
			now: clock.t,
		});
	}

	function open(): { followups: string[]; promises: string[] } {
		const db = new Database(join(home.dir, "jabbu.db"), { readonly: true });
		try {
			const names = (sql: string) => (db.query(sql).all() as { name: string }[]).map((row) => row.name);
			return {
				followups: names("SELECT label AS name FROM followups WHERE closed_at IS NULL ORDER BY id"),
				promises: names("SELECT said AS name FROM promises WHERE state = 'open' ORDER BY id"),
			};
		} finally {
			db.close();
		}
	}

	for (const [content, ran] of [
		["!stop", "owner_stop_idle"],
		["!new", "epoch_new"],
	] as const) {
		test(`${content} held by a drain closes what was registered before it once the next process runs it`, async () => {
			register("before");
			armTimer();
			daemon.setDraining(true);
			clock.t = T0 + MIN;
			await say(content);
			expect(open()).toEqual({ followups: ["before", "timer"], promises: ["before"] });
			clock.t = T0 + 2 * MIN;
			register("after");
			await daemon.stop();
			logs = [];
			await boot();
			await logged(ran);
			expect(open()).toEqual({ followups: ["timer", "after"], promises: ["after"] });
		});

		test(`${content} outside a drain closes both at once, and running it closes nothing more`, async () => {
			register("before");
			armTimer();
			clock.t = T0 + MIN;
			await say(content);
			expect(open()).toEqual({ followups: ["timer"], promises: [] });
			await logged(ran);
			expect(logs.filter((line) => line.includes("event=promise_closed "))).toHaveLength(1);
			expect(open()).toEqual({ followups: ["timer"], promises: [] });
		});
	}

	test("a plain message held by a drain closes nothing when the next process runs it", async () => {
		register("before");
		daemon.setDraining(true);
		await say("상태 알려줘");
		await daemon.stop();
		await boot();
		await transport.waitForPosts((text) => text.includes("상태 알려줘"));
		expect(open()).toEqual({ followups: ["before"], promises: ["before"] });
	});
});
