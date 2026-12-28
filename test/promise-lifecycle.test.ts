import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { DiscordCallError } from "../src/channel/discord-errors";
import type { DiscordChannelConfig } from "../src/config";
import { OWNER_STOPPED_TEXT } from "../src/core/mailbox-notices";
import type { Daemon } from "../src/daemon/daemon";
import { PROMISE_GRACE_MS, WAKE_RECONCILE_GRACE_MS } from "../src/daemon/daemon-promises";
import type { CreateMessageArgs, DiscordMessageEvent } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import {
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	OWNER,
	OWNER_DM,
	ownerMessage,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

// A promise is judged only after the turn that made it ended, and `!stop` ends the promises of its conversation.
describe("promise lifecycle", () => {
	const T0 = 1_800_000_000_000;
	const MIN = 60_000;
	const DUE = T0 + 10 * MIN + PROMISE_GRACE_MS;
	const PROMISE_TEXT = "10분 뒤에 결과 알려드릴게요.";
	const WAKE_PREFIX = "[자동 후속] 약속 감시";
	const MSG = (n: number): string => String(720_000_000_000_000_000n + BigInt(n));
	const DM_ORIGIN = `discord/dm/${OWNER_DM}`;
	const CHANNEL_ORIGIN = `discord/ch/${CHANNEL}`;
	const threadOrigin = (root: string): string => `${CHANNEL_ORIGIN}/t/${root}`;

	/** A Discord fake whose posts matching `fail` are refused, after `gate` when one is set. */
	class FlakyTransport extends WaitingDiscordTransport {
		fail: ((content: string) => boolean) | undefined;
		gate: Promise<void> | undefined;
		refused = 0;
		override async createMessage(args: CreateMessageArgs): Promise<{ id: string }> {
			const content = args.content ?? "";
			if (this.fail?.(content)) {
				this.refused += 1;
				await this.gate;
				throw new DiscordCallError("definitive", "discord_http_500", 500);
			}
			return super.createMessage(args);
		}
	}

	interface Row {
		origin_key: string;
		state: string;
		close_reason: string | null;
		attempts: number;
	}

	let home: TestHome;
	let clock: { t: number; now(): number };
	let transport: FlakyTransport;
	let sessions: FakeSessionStore;
	let drivers: Map<string, FakeOmpDriver>;
	let daemon: Daemon;
	let hold: boolean;

	async function boot(): Promise<Daemon> {
		transport = new FlakyTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		const started = testDaemon({
			config: {
				...home.config,
				channels: {
					...home.config.channels,
					discord: { ...(home.config.channels.discord as DiscordChannelConfig), mentionFreeChannels: [CHANNEL] },
				},
			},
			channels: [discordBinding(transport)],
			clock,
			log: createLogger({ sink: () => {}, clock, redact }),
			sweepMs: 3_600_000,
			stopDrainMs: 10,
			driverFactory: (origin, sessionDir) => {
				const driver = new FakeOmpDriver({
					sessionDir,
					store: sessions,
					holdTurns: hold,
					messageEvents: true,
					script: () => [
						{ role: "assistant", text: PROMISE_TEXT, stopReason: "stop" },
						{ role: "developer", text: "todo" },
					],
				});
				drivers.set(origin, driver);
				return driver;
			},
		});
		await started.start();
		return started;
	}

	beforeEach(async () => {
		home = makeHome("jabbu-promise-lifecycle-");
		clock = {
			t: T0,
			now() {
				return this.t;
			},
		};
		sessions = new FakeSessionStore();
		drivers = new Map();
		hold = true;
		daemon = await boot();
	});

	afterEach(async () => {
		for (const driver of drivers.values()) driver.release();
		await daemon.stop();
		home.remove();
	});

	/** Pumps until `cond` holds; fails after a bounded number of rounds. */
	async function until(cond: () => boolean): Promise<void> {
		for (let i = 0; !cond() && i < 2000; i += 1) {
			await daemon.pump();
			await new Promise(setImmediate);
		}
		expect(cond()).toBeTrue();
	}

	function promises(): Row[] {
		const db = new Database(join(home.dir, "jabbu.db"), { readonly: true });
		try {
			return db.query("SELECT origin_key, state, close_reason, attempts FROM promises ORDER BY id").all() as Row[];
		} finally {
			db.close();
		}
	}

	const wakes = (): string[] =>
		daemon.store
			.listInbound({ limit: 1000 })
			.flatMap((row) => (row.textRef.startsWith(WAKE_PREFIX) ? [row.originKey] : []));
	const stateOf = (id: string): string | undefined => daemon.store.getInbound(id)?.state;

	const inChannel = (id: string, content: string, channel: string = CHANNEL): DiscordMessageEvent => ({
		id,
		channel_id: channel,
		guild_id: GUILD,
		author: { id: OWNER },
		content,
		type: 0,
	});

	/** An owner turn that posted its interim promise and is still running. */
	async function promisingTurn(event: DiscordMessageEvent, origin: string): Promise<void> {
		const count = promises().length;
		await transport.emitMessage(event);
		await until(() => promises().length === count + 1);
		expect(promises()[count]?.origin_key).toBe(origin);
	}

	async function finish(origin: string, id: string): Promise<void> {
		drivers.get(origin)?.release();
		await until(() => stateOf(id) === "answered");
	}

	async function sweepAt(t: number): Promise<void> {
		clock.t = t;
		await daemon.sweep();
		await daemon.pump();
	}

	async function stop(event: DiscordMessageEvent): Promise<void> {
		await transport.emitMessage(event);
		const conversation = event.guild_id === undefined ? event.channel_id : CHANNEL;
		await until(() => ["answered", "discarded"].includes(stateOf(`${conversation}:${event.id}`) ?? ""));
	}

	/** A due promise of `origin` that no turn of the test made. */
	function seed(origin: string, turnOp: string): void {
		daemon.store.ensureOrigin(origin, join(home.dir, "sessions", turnOp));
		daemon.store.promises.insertAll([
			{
				originKey: origin,
				deliveryId: 90_000 + promises().length,
				sentence: 0,
				turnOp,
				epoch: daemon.store.getOrigin(origin)?.epoch ?? 0,
				said: PROMISE_TEXT,
				dueAt: T0 + 10 * MIN,
				since: T0,
				now: T0,
			},
		]);
	}

	const DM_ID = `${OWNER_DM}:${MSG(1)}`;
	const dmWork = () => ownerMessage(MSG(1), "빌드 돌려 줘");

	describe("the promising turn still runs", () => {
		test("past deadline + grace nothing is claimed or posted; once it ended it wakes exactly once", async () => {
			await promisingTurn(dmWork(), DM_ORIGIN);
			await sweepAt(DUE + MIN);
			await daemon.sweep();
			expect(wakes()).toEqual([]);
			expect(promises()).toEqual([{ origin_key: DM_ORIGIN, state: "open", close_reason: null, attempts: 0 }]);
			expect(transport.posts((text) => text.startsWith("🧪"))).toHaveLength(0);
			await finish(DM_ORIGIN, DM_ID);
			await daemon.sweep();
			await daemon.sweep();
			expect(wakes()).toEqual([DM_ORIGIN]);
		});

		test("another turn that answered after it ended closes it without a wake", async () => {
			await promisingTurn(dmWork(), DM_ORIGIN);
			await sweepAt(DUE);
			await finish(DM_ORIGIN, DM_ID);
			await transport.emitMessage(ownerMessage(MSG(2), "어떻게 됐어?"));
			await until(() => drivers.get(DM_ORIGIN)?.calls.filter((call) => call.startsWith("prompt:")).length === 2);
			await finish(DM_ORIGIN, `${OWNER_DM}:${MSG(2)}`);
			await daemon.sweep();
			expect(wakes()).toEqual([]);
			expect(promises()[0]).toMatchObject({ state: "closed", close_reason: "followed" });
		});

		test("a turn the previous daemon left unfinished does not postpone the wake forever", async () => {
			const id = `${OWNER_DM}:${MSG(5)}`;
			daemon.store.ensureOrigin(DM_ORIGIN, join(home.dir, "sessions", "dm"));
			daemon.store.recordInbound({ originKey: DM_ORIGIN, platformMessageId: id, textRef: "빌드", threadRef: id });
			daemon.store.markDispatched(id, { opRef: "op-cut", entryCursor: null });
			seed(DM_ORIGIN, "op-cut");
			await daemon.stop();
			hold = false;
			daemon = await boot();
			await sweepAt(DUE);
			await daemon.sweep();
			expect(stateOf(id)).not.toBe("dispatched");
			expect(wakes()).toEqual([DM_ORIGIN]);
		});
	});

	describe("!stop", () => {
		test("in a DM closes the running turn's promise: no wake", async () => {
			await promisingTurn(dmWork(), DM_ORIGIN);
			await stop(ownerMessage(MSG(2), "!stop"));
			await sweepAt(DUE);
			expect(wakes()).toEqual([]);
			expect(promises()[0]).toMatchObject({ state: "closed", close_reason: "origin_reset", attempts: 0 });
		});

		test("in a server thread closes that thread's promise and leaves every other conversation's", async () => {
			const root = MSG(10);
			const other = MSG(20);
			await promisingTurn(inChannel(root, "빌드 돌려 줘"), threadOrigin(root));
			await promisingTurn(inChannel(other, "시험 돌려 줘"), threadOrigin(other));
			await finish(threadOrigin(other), `${CHANNEL}:${other}`);
			seed(CHANNEL_ORIGIN, "op-channel");
			seed(DM_ORIGIN, "op-dm");
			await stop(inChannel(MSG(21), "!stop", root));
			await sweepAt(DUE);
			await daemon.sweep();
			const byOrigin = new Map(promises().map((row) => [row.origin_key, row.close_reason ?? row.state]));
			expect(Object.fromEntries(byOrigin)).toEqual({
				[threadOrigin(root)]: "origin_reset",
				[threadOrigin(other)]: "woken",
				[CHANNEL_ORIGIN]: "woken",
				[DM_ORIGIN]: "woken",
			});
		});

		test("at the channel top level closes the channel's own promise, not a thread's", async () => {
			const root = MSG(10);
			await promisingTurn(inChannel(root, "빌드 돌려 줘"), threadOrigin(root));
			await finish(threadOrigin(root), `${CHANNEL}:${root}`);
			seed(CHANNEL_ORIGIN, "op-channel");
			await stop(inChannel(MSG(30), "!stop"));
			await sweepAt(DUE);
			expect(promises().map((row) => row.close_reason ?? row.state)).toEqual(["woken", "origin_reset"]);
		});

		test("closes an open follow-up row and the promise together", async () => {
			const root = MSG(10);
			const threadRef = `${CHANNEL}:${root}`;
			const followup = daemon.store.followups.arm({
				origin: CHANNEL_ORIGIN,
				threadRef,
				label: "빌드",
				now: T0 - MIN,
				ttlMs: 360 * MIN,
			});
			await promisingTurn(inChannel(root, "빌드 돌려 줘"), threadOrigin(root));
			await stop(inChannel(MSG(11), "!stop", root));
			await sweepAt(DUE);
			expect(daemon.store.followups.open(followup)).toBeUndefined();
			expect(promises()[0]).toMatchObject({ state: "closed" });
			expect(wakes()).toEqual([]);
		});

		test("`!new` still closes it as origin_reset", async () => {
			hold = false;
			await promisingTurn(dmWork(), DM_ORIGIN);
			await finish(DM_ORIGIN, DM_ID);
			await stop(ownerMessage(MSG(2), "!new"));
			await sweepAt(DUE);
			expect(wakes()).toEqual([]);
			expect(promises()[0]).toMatchObject({ state: "closed", close_reason: "origin_reset" });
		});

		test("a claimed wake is not reopened by its reconcile", async () => {
			hold = false;
			await promisingTurn(dmWork(), DM_ORIGIN);
			await finish(DM_ORIGIN, DM_ID);
			clock.t = DUE;
			const due = daemon.store.promises.due(clock.t, PROMISE_GRACE_MS)[0];
			expect(daemon.store.promises.claim(due?.id ?? -1, clock.t)).toBeTrue();
			await stop(ownerMessage(MSG(2), "!stop"));
			await sweepAt(DUE + WAKE_RECONCILE_GRACE_MS);
			expect(wakes()).toEqual([]);
			expect(promises()[0]).toMatchObject({ state: "closed", attempts: 1 });
		});

		test("a wake whose post is in flight during the stop is not tried again", async () => {
			hold = false;
			await promisingTurn(dmWork(), DM_ORIGIN);
			await finish(DM_ORIGIN, DM_ID);
			const gate = Promise.withResolvers<void>();
			transport.gate = gate.promise;
			transport.fail = (content) => content.startsWith("🧪");
			clock.t = DUE;
			const sweeping = daemon.sweep();
			await until(() => transport.refused === 1);
			await stop(ownerMessage(MSG(2), "!stop"));
			gate.resolve();
			await sweeping;
			transport.fail = undefined;
			await daemon.sweep();
			expect(wakes()).toEqual([]);
			expect(promises()[0]).toMatchObject({ state: "closed", close_reason: "origin_reset", attempts: 1 });
		});

		test.each([true, false])(
			"an answer confirmed after the stop stores no open promise (running: %p)",
			async (running) => {
				hold = running;
				transport.fail = (content) => content.includes(PROMISE_TEXT);
				await transport.emitMessage(dmWork());
				await until(() => transport.refused > 0);
				if (!running) await until(() => stateOf(DM_ID) === "answered");
				await stop(ownerMessage(MSG(2), "!stop"));
				if (running) await transport.waitForPosts((text) => text.includes(OWNER_STOPPED_TEXT));
				transport.fail = undefined;
				clock.t = T0 + 2 * MIN;
				await until(() => daemon.store.listDeliveries({ originKey: DM_ORIGIN }).every((d) => d.state === "confirmed"));
				await sweepAt(T0 + 60 * MIN);
				expect(wakes()).toEqual([]);
				expect(promises()).toEqual([]);
			},
		);

		test("a stop sent before the turn and read late does not drop that turn's promise", async () => {
			const threadRef = `${OWNER_DM}:${MSG(5)}`;
			const late = `${OWNER_DM}:${MSG(4)}`;
			daemon.store.ensureOrigin(DM_ORIGIN, join(home.dir, "sessions", "dm"));
			daemon.store.recordInbound({ originKey: DM_ORIGIN, platformMessageId: threadRef, textRef: "빌드", threadRef });
			daemon.store.markDispatched(threadRef, { opRef: "op-late", entryCursor: null });
			daemon.store.recordInbound({ originKey: DM_ORIGIN, platformMessageId: late, textRef: "!stop", threadRef: late });
			daemon.store.recordAnswer({ originKey: DM_ORIGIN, opRef: "op-late", threadRef, parts: [PROMISE_TEXT] });
			await until(() => promises().length === 1);
		});

		test("a slash stop sent before the turn and recorded after it does not drop that turn's promise", async () => {
			const threadRef = `${OWNER_DM}:${MSG(5)}`;
			const late = `slash:${MSG(4)}`;
			daemon.store.ensureOrigin(DM_ORIGIN, join(home.dir, "sessions", "dm"));
			daemon.store.recordInbound({ originKey: DM_ORIGIN, platformMessageId: threadRef, textRef: "빌드", threadRef });
			daemon.store.markDispatched(threadRef, { opRef: "op-slash-late", entryCursor: null });
			daemon.store.recordInbound({ originKey: DM_ORIGIN, platformMessageId: late, textRef: "!stop", threadRef: late });
			daemon.store.recordAnswer({ originKey: DM_ORIGIN, opRef: "op-slash-late", threadRef, parts: [PROMISE_TEXT] });
			await until(() => promises().length === 1);
		});

		test("a promise made by a turn after the stop is watched as usual", async () => {
			await promisingTurn(dmWork(), DM_ORIGIN);
			const stopped = drivers.get(DM_ORIGIN);
			await stop(ownerMessage(MSG(2), "!stop"));
			await transport.emitMessage(ownerMessage(MSG(3), "다시 돌려 줘"));
			await until(() => {
				const fresh = drivers.get(DM_ORIGIN);
				return fresh !== stopped && fresh?.calls.some((call) => call.startsWith("prompt:")) === true;
			});
			await finish(DM_ORIGIN, `${OWNER_DM}:${MSG(3)}`);
			await until(() => promises().length === 2);
			await sweepAt(DUE);
			await daemon.sweep();
			expect(wakes()).toEqual([DM_ORIGIN]);
		});
	});
});
