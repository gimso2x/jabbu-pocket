import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PresetConfig } from "../src/config-presets";
import { presetCursorKey, resolveOriginPreset } from "../src/core/presets";
import { childSettingsOf } from "../src/daemon/bot-driver";
import { Daemon } from "../src/daemon/daemon";
import type { DaemonOptions } from "../src/daemon/daemon-types";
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
const OTHER_THREAD = "700000000000000002";
const PLAIN_THREAD = "700000000000000003";
const origin = (thread: string): string => `${CHANNEL_ORIGIN}/t/${thread}`;

/** A fake child that remembers the settings it was started with and reports its steers and its stop. */
class Child extends FakeOmpDriver {
	stops = 0;
	readonly prompted = Promise.withResolvers<void>();
	readonly steered = Promise.withResolvers<void>();
	readonly stopped = Promise.withResolvers<void>();

	constructor(
		readonly originKey: string,
		readonly settings: { ompProfile?: string; ompConfigOverlay?: string },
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

describe("reload of preset child settings", () => {
	let home: TestHome;
	let daemon: Daemon | undefined;
	let options: DaemonOptions;
	let transport: WaitingDiscordTransport;
	let children: Child[];
	let holdTurns: boolean;
	let sent: number;
	let spawned: PromiseWithResolvers<Child>;

	beforeEach(() => {
		home = makeHome("jabbu-preset-reload-");
		for (const name of ["a.yml", "b.yml"]) writeFileSync(join(home.dir, name), "{}\n", { mode: 0o600 });
		daemon = undefined;
		children = [];
		holdTurns = false;
		sent = 0;
		spawned = Promise.withResolvers<Child>();
	});

	afterEach(async () => {
		await daemon?.stop();
		home.remove();
	});

	const overlay = (name: string): string => join(home.dir, name);

	/** Rewrites config.json's `presets`. */
	function writePresets(presets: Record<string, PresetConfig>): void {
		const path = join(home.dir, "config.json");
		writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), presets }), { mode: 0o600 });
	}

	/** Boots the daemon with `presets`, each origin of `chosen` on its preset. */
	async function boot(presets: Record<string, PresetConfig>, chosen: Record<string, string>): Promise<Daemon> {
		writePresets(presets);
		// As `loadConfig` hands them to the daemon: overlay paths resolved against the home.
		const resolved = Object.fromEntries(
			Object.entries(presets).map(([name, preset]) => [
				name,
				preset.ompConfigOverlay === undefined
					? preset
					: { ...preset, ompConfigOverlay: overlay(preset.ompConfigOverlay) },
			]),
		);
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		for (const id of [THREAD, OTHER_THREAD, PLAIN_THREAD])
			transport.setChannel({ id, type: 11, guildId: GUILD, parentId: CHANNEL });
		const clock = { now: () => Date.now() };
		const sessions = new FakeSessionStore();
		options = testDaemonOptions({
			config: { ...home.config, presets: resolved },
			channels: [discordBinding(transport)],
			clock,
			log: createLogger({ sink: () => undefined, clock, redact }),
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			driverFactory: (originKey, sessionDir) => {
				const { config } = childSettingsOf(
					{
						getConfig: () => options.config,
						presetFor: (key: string) => resolveOriginPreset(started.store, options.config.presets, key),
						ompModel: {},
					} as unknown as Parameters<typeof childSettingsOf>[0],
					originKey,
				);
				const child = new Child(
					originKey,
					{ ompProfile: config.ompProfile, ompConfigOverlay: config.ompConfigOverlay },
					{ sessionDir, store: sessions, holdTurns },
				);
				children.push(child);
				spawned.resolve(child);
				return child;
			},
		});
		const started = new Daemon(options);
		daemon = started;
		await started.start();
		for (const [originKey, name] of Object.entries(chosen)) started.store.setCursor(presetCursorKey(originKey), name);
		return started;
	}

	function reload(): void {
		const result = daemon?.reloadConfig("ipc");
		expect(result?.ok).toBe(true);
	}

	/** An owner message in `thread`; returns its unique text. */
	async function send(thread: string): Promise<string> {
		sent += 1;
		const text = `message-${sent}.`;
		const id = String(710_000_000_000_000_000n + BigInt(sent));
		await transport.emitMessage(ownerMessage(id, `<@${BOT}> ${text}`, { channel_id: thread, guild_id: GUILD }));
		return text;
	}

	const answered = (text: string): Promise<void> =>
		transport.waitForPosts((post) => post.startsWith("ECHO") && post.includes(text));

	async function turn(thread: string): Promise<void> {
		await answered(await send(thread));
	}

	/** Sends a message whose turn stays running until its child is released. */
	async function heldTurn(): Promise<{ first: string; child: Child }> {
		holdTurns = true;
		const first = await send(THREAD);
		const child = await within(spawned.promise, 3_000, "the child to start");
		await within(child.prompted.promise, 3_000, "the turn to start");
		return { first, child };
	}

	const childrenOf = (thread: string): Child[] => children.filter((child) => child.originKey === origin(thread));

	function only(thread: string): Child {
		const [child, ...rest] = childrenOf(thread);
		if (child === undefined || rest.length > 0) throw new Error(`expected one child of ${thread}`);
		return child;
	}

	const changes: Array<[string, PresetConfig, PresetConfig | undefined, () => Child["settings"]]> = [
		[
			"overlay change",
			{ ompConfigOverlay: "a.yml" },
			{ ompConfigOverlay: "b.yml" },
			() => ({ ompProfile: undefined, ompConfigOverlay: overlay("b.yml") }),
		],
		[
			"profile change",
			{ ompProfile: "one" },
			{ ompProfile: "two" },
			() => ({ ompProfile: "two", ompConfigOverlay: undefined }),
		],
		[
			"preset removal",
			{ ompProfile: "one" },
			undefined,
			() => ({ ompProfile: undefined, ompConfigOverlay: undefined }),
		],
	];
	for (const [name, before, after, expected] of changes) {
		test(`an idle child is replaced after a ${name}`, async () => {
			await boot({ work: before, spare: {} }, { [origin(THREAD)]: "work" });
			await turn(THREAD);
			const old = only(THREAD);

			writePresets({ ...(after === undefined ? {} : { work: after }), spare: {} });
			reload();
			await turn(THREAD);

			const [, next, ...rest] = childrenOf(THREAD);
			expect(old.stops).toBeGreaterThan(0);
			expect(rest).toEqual([]);
			expect(next?.settings).toEqual(expected());
		});
	}

	test("a running turn finishes and answers before its child is replaced", async () => {
		await boot({ work: { ompProfile: "one" } }, { [origin(THREAD)]: "work" });
		holdTurns = true;
		const { first, child: old } = await heldTurn();

		writePresets({ work: { ompProfile: "two" } });
		reload();
		expect(old.stops).toBe(0);
		holdTurns = false;
		old.release();
		await answered(first);
		await within(old.stopped.promise, 3_000, "the old child to stop");
		await turn(THREAD);

		expect(childrenOf(THREAD).map((child) => child.settings.ompProfile)).toEqual(["one", "two"]);
	});

	test("a message arriving after the reload does not keep the old child", async () => {
		await boot({ work: { ompProfile: "one" } }, { [origin(THREAD)]: "work" });
		holdTurns = true;
		const { first, child: old } = await heldTurn();

		writePresets({ work: { ompProfile: "two" } });
		reload();
		await send(THREAD);
		await within(old.steered.promise, 3_000, "the steer");
		holdTurns = false;
		old.release();
		await answered(first);
		await within(old.stopped.promise, 3_000, "the old child to stop");
		await turn(THREAD);

		expect(childrenOf(THREAD).map((child) => child.settings.ompProfile)).toEqual(["one", "two"]);
	});

	test("children of other presets and of no preset are left running", async () => {
		await boot(
			{ work: { ompProfile: "one" }, other: { ompProfile: "keep" } },
			{ [origin(THREAD)]: "work", [origin(OTHER_THREAD)]: "other" },
		);
		for (const thread of [THREAD, OTHER_THREAD, PLAIN_THREAD]) await turn(thread);

		writePresets({ work: { ompProfile: "two" }, other: { ompProfile: "keep" } });
		reload();
		for (const thread of [THREAD, OTHER_THREAD, PLAIN_THREAD]) await turn(thread);

		expect(childrenOf(THREAD)).toHaveLength(2);
		expect(only(OTHER_THREAD).stops).toBe(0);
		expect(only(PLAIN_THREAD).stops).toBe(0);
	});

	test("a model or label change, or no change, stops no child", async () => {
		await boot({ work: { ompProfile: "one", model: "fake/alpha" } }, { [origin(THREAD)]: "work" });
		await turn(THREAD);

		reload();
		await turn(THREAD);
		writePresets({ work: { ompProfile: "one", model: "fake/beta", label: "Work" } });
		reload();
		await turn(THREAD);

		expect(only(THREAD).stops).toBe(0);
	});

	test("a thread's child follows a change of the preset it inherits from its channel", async () => {
		await boot({ work: { ompConfigOverlay: "a.yml" } }, { [CHANNEL_ORIGIN]: "work" });
		await turn(THREAD);

		writePresets({ work: { ompConfigOverlay: "b.yml" } });
		reload();
		await turn(THREAD);

		expect(childrenOf(THREAD).map((child) => child.settings.ompConfigOverlay)).toEqual([
			overlay("a.yml"),
			overlay("b.yml"),
		]);
	});
});
