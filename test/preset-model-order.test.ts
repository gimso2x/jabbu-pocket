// The order that picks a conversation's model and thinking (`expectedOriginSettings`) seen from outside: the model its
// child runs the turn on, the provider a limit hold is judged by, and what `!preset` answers.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { JabbuConfig, PresetConfig } from "../src/config";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import { presetCursorKey, resolveOriginPreset } from "../src/core/presets";
import { effectiveProviderOfOrigin } from "../src/daemon/provider-resolve";
import { createLogger, type Logger } from "../src/log";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();

const CHANNEL = "discord/ch/300000000000000001";
const THREAD = `${CHANNEL}/t/300000000000000002`;
/** What omp runs on when nobody names a model. */
const OMP_OWN = "own/model";
const MODELS = {
	threadPin: "thread-pin/model",
	threadPreset: "thread-preset/model",
	channelPin: "channel-pin/model",
	channelPreset: "channel-preset/model",
	config: "config/model",
};
const PRESETS: Record<string, PresetConfig> = {
	near: { model: MODELS.threadPreset, thinking: "high" },
	far: { model: MODELS.channelPreset, thinking: "low" },
	thinkingOnly: { thinking: "high" },
	modelOnly: { model: MODELS.threadPreset },
};

/** A child started with a thinking level, as omp's `--thinking` gives it. */
class Child extends FakeOmpDriver {
	constructor(
		readonly startThinking: string | undefined,
		options: FakeOmpDriverOptions,
	) {
		super(options);
	}

	override async openSession(): ReturnType<FakeOmpDriver["openSession"]> {
		const opened = await super.openSession();
		if (this.startThinking !== undefined) await this.setThinking(this.startThinking);
		return opened;
	}
}

describe("model order", () => {
	let dir: string;
	let store: Store;
	let sessions: FakeSessionStore;
	let drivers: Child[];
	let warnings: string[];
	let log: Logger;
	let routers: OriginRouter[];
	let config: Pick<JabbuConfig, "model" | "thinking" | "presets">;
	let seq = 0;
	const clock = new FakeClock();

	beforeEach(() => {
		dir = tempDir("jabbu-model-order-");
		store = openBotStore(join(dir, "jabbu.db"), clock);
		sessions = new FakeSessionStore();
		drivers = [];
		warnings = [];
		log = createLogger({ sink: () => undefined, clock, redact });
		routers = [];
		config = { presets: PRESETS };
	});

	afterEach(async () => {
		for (const router of routers) await router.close();
		store.close();
	});

	/** A router whose children start on the preset's model, else the config's, as `createBotDriverFactory` starts them. */
	function makeRouter(): OriginRouter {
		const router = new OriginRouter({
			store,
			clock,
			timezone: "Asia/Seoul",
			log,
			sessionsRoot: join(dir, "sessions"),
			statusProvider: async () => "ok",
			...(config.model === undefined ? {} : { defaultModel: config.model }),
			...(config.thinking === undefined ? {} : { defaultThinking: config.thinking }),
			presets: () => config.presets,
			onTurnWarning: ({ text }) => {
				warnings.push(text);
			},
			driverFactory: (originKey, sessionDir) => {
				const preset = resolveOriginPreset(store, config.presets, originKey)?.preset;
				const driver = new Child(preset?.thinking ?? config.thinking, {
					holdTurns: true,
					models: [...Object.values(MODELS), OMP_OWN],
					restoredModel: preset?.model ?? config.model ?? OMP_OWN,
					sessionDir: sessionDir || sessionDirFor(join(dir, "sessions"), originKey, 1),
					store: sessions,
				});
				drivers.push(driver);
				return driver;
			},
		});
		routers.push(router);
		return router;
	}

	function pin(originKey: string, settings: { model?: string; thinking?: string }): void {
		store.ensureOrigin(originKey, sessionDirFor(join(dir, "sessions"), originKey, 1));
		store.setOriginSettings(originKey, settings);
	}

	/** Runs one turn of `THREAD` to its end and reports what its child ran it on; undefined when the turn was held. */
	async function turn(router: OriginRouter): Promise<{ model?: string; thinking?: string } | undefined> {
		const id = `m${++seq}`;
		await router.route({ platformMessageId: id, originKey: THREAD, ownerVerified: true, text: id, threadRef: id });
		const driver = drivers.at(-1);
		if (driver === undefined) throw new Error("missing driver");
		if (!driver.calls.some((call) => call.startsWith("prompt:") && call.endsWith(id))) return undefined;
		const { model, thinking } = await driver.state();
		const { promise, resolve } = Promise.withResolvers<void>();
		const off = driver.onFinal(() => {
			off();
			resolve();
		});
		driver.release();
		await promise;
		await router.mailbox(THREAD).sweepIdle();
		return { model, thinking };
	}

	const judgedProvider = (): string | undefined =>
		effectiveProviderOfOrigin(
			{ store, options: { config } } as Parameters<typeof effectiveProviderOfOrigin>[0],
			THREAD,
		);

	type Source = keyof typeof MODELS;
	const SOURCES = Object.keys(MODELS) as Source[];

	function choose(sources: readonly Source[]): void {
		if (sources.includes("threadPin")) pin(THREAD, { model: MODELS.threadPin });
		if (sources.includes("threadPreset")) store.setCursor(presetCursorKey(THREAD), "near");
		if (sources.includes("channelPin")) pin(CHANNEL, { model: MODELS.channelPin });
		if (sources.includes("channelPreset")) store.setCursor(presetCursorKey(CHANNEL), "far");
	}

	for (let mask = 0; mask < 2 ** SOURCES.length; mask += 1) {
		const present = SOURCES.filter((_, i) => (mask & (1 << i)) !== 0);
		const winner = present[0];
		const model = winner === undefined ? OMP_OWN : MODELS[winner];
		test(`[${present.join(", ")}]: the turn and its limit hold go by ${winner ?? "omp's own model"}`, async () => {
			if (present.includes("config")) config.model = MODELS.config;
			choose(present);

			expect((await turn(makeRouter()))?.model).toBe(model);
			expect(judgedProvider()).toBe(winner === undefined ? undefined : model.split("/")[0]);
			expect(warnings).toEqual([]);
		});
	}

	test("the channel's pinned model runs a thread whose own preset names no model", async () => {
		pin(CHANNEL, { model: MODELS.channelPin });
		store.setCursor(presetCursorKey(THREAD), "thinkingOnly");
		expect(await turn(makeRouter())).toEqual({ model: MODELS.channelPin, thinking: "high" });
		expect(judgedProvider()).toBe("channel-pin");
	});

	for (const [preset, thinking] of [
		["near", "high"],
		["modelOnly", "off"],
	] as const) {
		test(`a thread on its own preset \`${preset}\` thinks at ${thinking} under a channel pinned to off`, async () => {
			pin(CHANNEL, { model: MODELS.channelPin, thinking: "off" });
			store.setCursor(presetCursorKey(THREAD), preset);
			expect(await turn(makeRouter())).toEqual({ model: MODELS.threadPreset, thinking });
		});
	}

	test("a thread's own preset leaves the channel's pinned model alone", async () => {
		pin(CHANNEL, { model: MODELS.channelPin });
		await makeRouter().route({
			platformMessageId: "p1",
			originKey: THREAD,
			ownerVerified: true,
			text: "!preset near",
			threadRef: "p1",
		});
		expect(store.getCursor(presetCursorKey(THREAD))).toBe("near");
		expect(store.getOrigin(CHANNEL)?.model).toBe(MODELS.channelPin);
	});
});
