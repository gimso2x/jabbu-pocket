import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PresetConfig } from "../src/config-presets";
import { monitorOrigin } from "../src/core/origin-prefixes";
import { presetCursorKey, resolveOriginPreset } from "../src/core/presets";
import { childSettingsOf } from "../src/daemon/bot-driver";
import { Daemon } from "../src/daemon/daemon";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { effectiveProviderOfOrigin } from "../src/daemon/provider-resolve";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import {
	BOT,
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	ownerMessage,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { testDaemonOptions } from "./helpers/disk";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";
import { within } from "./helpers/within";

const CHANNEL_ORIGIN = `discord/ch/${CHANNEL}`;
const THREAD = "700000000000000001";
const OWN_THREAD = "700000000000000002";
const origin = (thread: string): string => (thread === CHANNEL ? CHANNEL_ORIGIN : `${CHANNEL_ORIGIN}/t/${thread}`);
const MODELS = ["fake/alpha", "fake/beta", "other/gamma"];

/** A fake child that remembers the settings it was started with and reports its steers and its stop. */
class Child extends FakeOmpDriver {
	stops = 0;
	readonly prompted = Promise.withResolvers<void>();
	readonly steered = Promise.withResolvers<void>();
	readonly stopped = Promise.withResolvers<void>();

	constructor(
		readonly originKey: string,
		readonly profile: string | undefined,
		readonly overlay: string | undefined,
		options: FakeOmpDriverOptions,
	) {
		super(options);
	}

	override async prompt(text: string): Promise<string> {
		const opRef = await super.prompt(text);
		this.prompted.resolve();
		return opRef;
	}

	override async steer(text: string): Promise<void> {
		await super.steer(text);
		this.steered.resolve();
	}

	override async stop(): Promise<void> {
		this.stops += 1;
		await super.stop();
		this.stopped.resolve();
	}
}

describe("preset switch reaches running children", () => {
	let home: TestHome;
	let daemon: Daemon;
	let options: DaemonOptions;
	let transport: WaitingDiscordTransport;
	let children: Child[];
	let holdTurns: boolean;
	let limited: boolean;
	let sent: number;
	let spawned: PromiseWithResolvers<Child>;

	beforeEach(() => {
		home = makeHome("jabbu-preset-switch-");
		children = [];
		holdTurns = false;
		limited = false;
		sent = 0;
		spawned = Promise.withResolvers<Child>();
	});

	afterEach(async () => {
		await daemon?.stop();
		home.remove();
	});

	const PRESETS: Record<string, PresetConfig> = {
		one: { ompProfile: "one", ompConfigOverlay: "a.yml" },
		two: { ompProfile: "two", ompConfigOverlay: "b.yml" },
		same: { ompProfile: "one", ompConfigOverlay: "a.yml", label: "Same" },
		beta: { model: "fake/beta", thinking: "high" },
		gamma: { model: "other/gamma" },
	};

	/** Boots the daemon with `PRESETS`, each origin of `chosen` on its preset. */
	async function boot(chosen: Record<string, string> = {}): Promise<void> {
		const resolved = Object.fromEntries(
			Object.entries(PRESETS).map(([name, preset]) => [
				name,
				preset.ompConfigOverlay === undefined
					? preset
					: { ...preset, ompConfigOverlay: join(home.dir, preset.ompConfigOverlay) },
			]),
		);
		for (const name of ["a.yml", "b.yml"]) writeFileSync(join(home.dir, name), "{}\n", { mode: 0o600 });
		const path = join(home.dir, "config.json");
		writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), presets: PRESETS }), {
			mode: 0o600,
		});
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		for (const id of [THREAD, OWN_THREAD]) transport.setChannel({ id, type: 11, guildId: GUILD, parentId: CHANNEL });
		const clock = { now: () => Date.now() };
		const sessions = new FakeSessionStore();
		options = testDaemonOptions({
			config: { ...home.config, model: "fake/alpha", presets: resolved },
			channels: [discordBinding(transport)],
			clock,
			log: createLogger({ sink: () => undefined, clock, redact }),
			sweepMs: 3_600_000,
			pendingRetryMs: 1,
			gateSweepMs: 0,
			driverFactory: (originKey, sessionDir) => {
				const { config } = childSettingsOf(
					{
						getConfig: () => options.config,
						presetFor: (key) => resolveOriginPreset(daemon.store, options.config.presets, key),
						ompModel: {},
					} as Parameters<typeof childSettingsOf>[0],
					originKey,
				);
				const child = new Child(originKey, config.ompProfile, config.ompConfigOverlay, {
					sessionDir,
					store: sessions,
					get holdTurns() {
						return holdTurns;
					},
					models: MODELS,
					respond: (prompt) => {
						if (limited) throw new Error("429 usage limit exhausted");
						return `ECHO ${prompt}`;
					},
				});
				children.push(child);
				spawned.resolve(child);
				return child;
			},
		});
		daemon = new Daemon(options);
		await daemon.start();
		for (const [originKey, name] of Object.entries(chosen)) daemon.store.setCursor(presetCursorKey(originKey), name);
	}

	/** An owner message in `place` (a thread id or the channel); returns its unique text. */
	async function send(place: string, body?: string): Promise<string> {
		sent += 1;
		const text = body ?? `message-${sent}.`;
		const id = String(710_000_000_000_000_000n + BigInt(sent));
		await transport.emitMessage(ownerMessage(id, `<@${BOT}> ${text}`, { channel_id: place, guild_id: GUILD }));
		return text;
	}

	const answered = (text: string): Promise<void> =>
		transport.waitForPosts((post) => post.startsWith("ECHO") && post.includes(text));

	async function turn(place: string): Promise<void> {
		await answered(await send(place));
	}

	/** `!preset <arg>` in `place`, waiting for the answer. */
	async function preset(place: string, arg: string): Promise<void> {
		const answer = arg === "기본" ? "프리셋을 해제" : `프리셋을 ${arg}`;
		const before = transport.posts((post) => post.includes(answer)).length;
		await send(place, `!preset ${arg}`);
		await transport.waitForPosts((post) => post.includes(answer), before + 1);
	}

	const childrenOf = (place: string): Child[] => children.filter((child) => child.originKey === origin(place));
	const profiles = (place: string): Array<string | undefined> => childrenOf(place).map((child) => child.profile);
	const stops = (place: string): number => childrenOf(place).reduce((sum, child) => sum + child.stops, 0);

	function last(place: string): Child {
		const child = childrenOf(place).at(-1);
		if (child === undefined) throw new Error(`no child of ${place}`);
		return child;
	}

	/** Starts a turn in `place` that stays running until its child is released. */
	async function heldTurn(place: string): Promise<{ first: string; child: Child }> {
		holdTurns = true;
		spawned = Promise.withResolvers<Child>();
		const first = await send(place);
		const child = await within(spawned.promise, 3_000, "the child to start");
		await within(child.prompted.promise, 3_000, "the turn to start");
		return { first, child };
	}

	async function finish(child: Child, first: string): Promise<void> {
		holdTurns = false;
		child.release();
		await answered(first);
	}

	async function setPresetTool(place: string, arg: string): Promise<void> {
		const tool = daemon.hostToolsFor(origin(place)).find((t) => t.name === "jabbu_set_preset");
		if (tool === undefined) throw new Error("no preset tool");
		await tool.execute({ preset: arg }, { signal: new AbortController().signal });
	}

	test("a channel switch replaces the idle child of an inheriting thread", async () => {
		await boot({ [CHANNEL_ORIGIN]: "one" });
		await turn(THREAD);
		const old = last(THREAD);

		await preset(CHANNEL, "two");
		await within(old.stopped.promise, 3_000, "the thread's old child to stop");
		await turn(THREAD);

		expect(profiles(THREAD)).toEqual(["one", "two"]);
		expect(last(THREAD).overlay).toBe(join(home.dir, "b.yml"));
	});

	test("a channel switch leaves a thread with its own preset, or with unchanged settings, running", async () => {
		await boot({ [CHANNEL_ORIGIN]: "one", [origin(OWN_THREAD)]: "one" });
		await turn(THREAD);
		await turn(OWN_THREAD);

		await preset(CHANNEL, "same");
		await turn(THREAD);
		expect(stops(THREAD)).toBe(0);

		await preset(CHANNEL, "two");
		await turn(THREAD);
		await turn(OWN_THREAD);
		expect(stops(OWN_THREAD)).toBe(0);
		expect(profiles(THREAD)).toEqual(["one", "two"]);
	});

	test("a channel switch during a thread's turn replaces the child only after the turn", async () => {
		await boot({ [CHANNEL_ORIGIN]: "one" });
		const { first, child } = await heldTurn(THREAD);

		await preset(CHANNEL, "two");
		expect(child.stops).toBe(0);
		await finish(child, first);
		await within(child.stopped.promise, 3_000, "the old child to stop");
		await turn(THREAD);

		expect(profiles(THREAD)).toEqual(["one", "two"]);
	});

	for (const steered of [true, false]) {
		test(`a switch by the tool replaces the child after the turn${steered ? " even when a message is added" : ""}`, async () => {
			await boot({ [origin(THREAD)]: "one" });
			const { first, child } = await heldTurn(THREAD);

			await setPresetTool(THREAD, "two");
			if (steered) {
				await send(THREAD);
				await within(child.steered.promise, 3_000, "the steer");
			}
			expect(child.stops).toBe(0);
			await finish(child, first);
			await within(child.stopped.promise, 3_000, "the old child to stop");
			await turn(THREAD);

			expect(profiles(THREAD)).toEqual(["one", "two"]);
		});
	}

	test("the conversation that switched runs its next turn on the new settings, and again after a reset", async () => {
		await boot();
		await turn(THREAD);
		await preset(THREAD, "two");
		await turn(THREAD);
		await preset(THREAD, "기본");
		await turn(THREAD);

		expect(profiles(THREAD)).toEqual([undefined, "two", undefined]);
	});

	test("a model and thinking only switch applies to the next turn of the switching and of an inheriting thread", async () => {
		await boot();
		await turn(THREAD);
		await preset(CHANNEL, "beta");
		await turn(THREAD);
		await turn(OWN_THREAD);
		await preset(OWN_THREAD, "gamma");
		await turn(OWN_THREAD);
		expect((await last(OWN_THREAD).state()).model).toBe("other/gamma");
		await preset(OWN_THREAD, "beta");
		await turn(OWN_THREAD);

		for (const place of [THREAD, OWN_THREAD]) {
			const state = await last(place).state();
			expect([state.model, state.thinking]).toEqual(["fake/beta", "high"]);
		}
	});

	test("switching away and back during a turn keeps the child", async () => {
		await boot({ [CHANNEL_ORIGIN]: "one" });
		const { first, child } = await heldTurn(THREAD);

		await preset(CHANNEL, "two");
		await preset(CHANNEL, "one");
		await finish(child, first);
		await turn(THREAD);

		expect(stops(THREAD)).toBe(0);
	});

	/** Fails a turn of `place` with a provider limit, which holds that turn's provider. */
	async function hitLimit(place: string): Promise<void> {
		limited = true;
		const failed = (post: string): boolean => post.includes("429 usage limit");
		const before = transport.posts(failed).length;
		await send(place);
		await transport.waitForPosts(failed, before + 1);
		limited = false;
	}

	const pending = (place: string): number =>
		daemon.store.listInbound({ originKey: origin(place), state: "pending" }).length;

	/** Sends a message to `place` and waits until a later command was answered, so the message has been judged. */
	async function sendJudged(place: string): Promise<string> {
		const text = await send(place);
		await send(place, "!queue");
		await transport.waitForPosts((post) => post.includes(text) && !post.startsWith("ECHO"));
		return text;
	}

	test("a switch to another provider's preset releases a held conversation, and its own limit holds it", async () => {
		await boot();
		await hitLimit(OWN_THREAD);
		const held = await sendJudged(THREAD);
		expect(pending(THREAD)).toBe(1);

		await preset(CHANNEL, "gamma");
		await daemon.sweep(); // the pending sweep sends rows no longer held
		await answered(held);

		await hitLimit(THREAD);
		await sendJudged(THREAD);
		expect(pending(THREAD)).toBe(1);
	});

	test("a switch sends the switching conversation's own held message at once", async () => {
		await boot();
		await hitLimit(THREAD);
		const held = await sendJudged(THREAD);

		await preset(THREAD, "gamma");

		await answered(held);
	});

	test("the provider judged is the one the turn would run: pinned, lane and monitor models beat the preset", async () => {
		await boot({ [CHANNEL_ORIGIN]: "gamma" });
		const store = daemon.store;
		const provider = (originKey: string): string | undefined =>
			effectiveProviderOfOrigin({ store, options }, originKey);

		expect(provider(origin(THREAD))).toBe("other");
		store.ensureOrigin(CHANNEL_ORIGIN, join(home.dir, "sessions", "channel"));
		store.setOriginSettings(CHANNEL_ORIGIN, { model: "pinned/model", thinking: null });
		expect(provider(origin(THREAD))).toBe("pinned");

		const lane = "lane/L-0001";
		store.insertLane({
			name: "L-0001",
			title: "lane",
			threadRef: `${CHANNEL}:${THREAD}`,
			originKey: lane,
			cwd: home.dir,
			sessionDir: join(home.dir, "sessions", "lane"),
			meta: { startedAt: 0, lastProgressAt: 0, steerSeq: 0, workerModel: "lane/model" },
		});
		store.setCursor(presetCursorKey(lane), "gamma");
		expect(provider(lane)).toBe("lane");

		const monitor = store.monitors.addMonitor({
			name: "watch",
			trigger: { kind: "script", command: ["/bin/true"], intervalMs: 3_600_000, fire: "every", once: false },
			instruction: "x",
			overlap: "queue",
			enabled: false,
		});
		const watched = monitorOrigin(monitor.id);
		store.ensureOrigin(watched, join(home.dir, "sessions", "watch"));
		store.setCursor(presetCursorKey(watched), "gamma");
		expect(provider(watched)).toBe("other");
		store.setOriginSettings(watched, { model: "watched/model", thinking: null });
		expect(provider(watched)).toBe("watched");
	});
});
