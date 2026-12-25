// The order that picks a conversation's model and thinking (`expectedOriginSettings`) seen from outside: the model its
// child runs the turn on, the provider a limit hold is judged by, and what `!preset` answers.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { JabbuConfig, PresetConfig } from "../src/config";
import { sameModelBase } from "../src/core/mailbox-model-hold";
import { splitListedModel } from "../src/core/model-id";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import { presetCursorKey, resolveOriginPreset } from "../src/core/presets";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { buildPresetTool } from "../src/daemon/daemon-preset-tool";
import { effectiveProviderOfOrigin } from "../src/daemon/provider-resolve";
import { createLogger, type Logger } from "../src/log";
import { OmpDriverError } from "../src/omp/driver";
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
	labelled: { model: MODELS.channelPreset, label: "Far" },
	modelOnly: { model: MODELS.threadPreset },
	bare: { model: "solo" },
	bareThinking: { model: "solo:high" },
	twin: { model: "twin" },
	levelNamed: { model: "leveled:high" },
};
/** What the child lists for the names the presets above leave without a provider. */
const LISTED = ["only/solo", "one/twin", "two/twin", "only/leveled:high"];

/** A child started with a thinking level, as omp's `--thinking` gives it. */
class Child extends FakeOmpDriver {
	constructor(
		readonly startThinking: string | undefined,
		options: FakeOmpDriverOptions,
	) {
		super(options);
	}

	/** Models whose `setModel` is refused though they are listed. */
	readonly refused = new Set<string>();

	override async setModel(model: string): Promise<string> {
		if (!this.refused.has(model)) return await super.setModel(model);
		this.calls.push(`setModel-refused:${model}`);
		throw new OmpDriverError("rpc_error", `Model not found: ${model}`);
	}

	override async openSession(): ReturnType<FakeOmpDriver["openSession"]> {
		const opened = await super.openSession();
		if (this.startThinking !== undefined) await this.setThinking(this.startThinking);
		return opened;
	}
}

/** The model omp starts on when asked for `configured`: a name without a provider is the first it lists. */
function started(configured: string): string {
	const id = configured.replace(/:high$/, "");
	return id.includes("/") ? id : (LISTED.find((model) => model.endsWith(`/${id}`)) ?? OMP_OWN);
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
					models: [...Object.values(MODELS), OMP_OWN, ...LISTED],
					restoredModel: started(preset?.model ?? config.model ?? OMP_OWN),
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
	async function turn(
		router: OriginRouter,
		during?: (driver: Child) => Promise<void>,
	): Promise<{ model?: string; thinking?: string } | undefined> {
		const id = `m${++seq}`;
		await router.route({ platformMessageId: id, originKey: THREAD, ownerVerified: true, text: id, threadRef: id });
		const driver = drivers.at(-1);
		if (driver === undefined) throw new Error("missing driver");
		if (!driver.calls.some((call) => call.startsWith("prompt:") && call.endsWith(id))) return undefined;
		const { model, thinking } = await driver.state();
		await during?.(driver);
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

	test("a thread's own preset replaces the channel's whole: a model it does not name is config's", async () => {
		config.model = MODELS.config;
		store.setCursor(presetCursorKey(CHANNEL), "far");
		store.setCursor(presetCursorKey(THREAD), "thinkingOnly");
		expect(await turn(makeRouter())).toEqual({ model: MODELS.config, thinking: "high" });
		expect(judgedProvider()).toBe("config");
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

	describe("a model written without its provider", () => {
		test("is the model the child reports under that name, and the limit hold goes by its provider", async () => {
			store.setCursor(presetCursorKey(THREAD), "bare");
			expect(judgedProvider()).toBeUndefined();
			const router = makeRouter();
			expect((await turn(router))?.model).toBe("only/solo");
			expect((await turn(router))?.model).toBe("only/solo");
			expect(drivers[0]?.calls.filter((call) => call.startsWith("setModel"))).toEqual([]);
			expect(warnings).toEqual([]);
			expect(judgedProvider()).toBe("only");
		});

		test("as the config default: a thread's own preset and back", async () => {
			config.model = "solo";
			const router = makeRouter();
			await turn(router);
			expect(judgedProvider()).toBe("only");
			store.setCursor(presetCursorKey(THREAD), "near");
			expect((await turn(router))?.model).toBe(MODELS.threadPreset);
			expect(judgedProvider()).toBe("thread-preset");
			store.deleteCursor(presetCursorKey(THREAD));
			expect(judgedProvider()).toBe("only");
			expect((await turn(router))?.model).toBe("only/solo");
			expect(warnings).toEqual([]);
		});

		test("keeps its `:thinking` suffix when a running child is brought to it", async () => {
			const router = makeRouter();
			await turn(router);
			store.setCursor(presetCursorKey(THREAD), "bareThinking");
			expect(await turn(router)).toEqual({ model: "only/solo", thinking: "high" });
			expect(warnings).toEqual([]);
		});

		test("whose name merely ends like a `:thinking` suffix sets no thinking", async () => {
			const router = makeRouter();
			await turn(router);
			const before = (await drivers[0]?.state())?.thinking;
			store.setCursor(presetCursorKey(THREAD), "levelNamed");
			for (let i = 0; i < 2; i += 1)
				expect(await turn(router)).toEqual({ model: "only/leveled:high", thinking: before });
		});

		test("is not guessed among several listed ones, and another name's provider is not used for it", async () => {
			store.setCursor(presetCursorKey(THREAD), "bare");
			const router = makeRouter();
			await turn(router);
			store.setCursor(presetCursorKey(THREAD), "twin");
			expect(judgedProvider()).toBeUndefined();
			expect((await turn(router))?.model).toBe("only/solo");
			expect(warnings).toHaveLength(1);
			expect(judgedProvider()).toBeUndefined();
		});

		test.each([
			["solo", "only/solo", true],
			["solo:high", "only/solo", true],
			["solo@route", "only/solo", true],
			["solo@route", "only/solo@other", false],
			["Solo", "only/solo", false],
			["sol", "only/solo", false],
			["solo", "only/nested/solo", false],
			["other/solo", "only/solo", false],
		])("%s and %s are the same model: %p", (configured, reported, same) => {
			expect(sameModelBase(configured, reported)).toBe(same);
		});

		test.each([
			["solo", { model: "only/solo" }],
			["solo:high", { model: "only/solo", thinking: "high" }],
			["twin", { model: "twin" }],
			["gone", { model: "gone" }],
			["one/twin:low", { model: "one/twin", thinking: "low" }],
		])("setModel is handed %s as the child lists it", (configured, target) => {
			expect(splitListedModel(LISTED, configured)).toEqual(target);
		});
	});

	const modelCalls = (): string[] =>
		drivers.flatMap((driver) => driver.calls).filter((call) => call.startsWith("setModel"));

	describe("a pinned model the thread takes from its channel", () => {
		test("reaches the running child before its next turn, and leaves with the channel's pin", async () => {
			config.model = MODELS.config;
			const router = makeRouter();
			await turn(router);
			pin(CHANNEL, { model: MODELS.channelPin, thinking: "high" });
			expect(await turn(router)).toEqual({ model: MODELS.channelPin, thinking: "high" });
			expect((await turn(router))?.model).toBe(MODELS.channelPin);
			expect(modelCalls()).toEqual([`setModel:${MODELS.channelPin}`]);
			store.setOriginSettings(CHANNEL, { model: null });
			expect((await turn(router))?.model).toBe(MODELS.config);
			expect(drivers).toHaveLength(1);
			expect(warnings).toEqual([]);
		});

		test("holds the thread only when the child cannot be brought to it, without trying again every turn", async () => {
			const router = makeRouter();
			await turn(router);
			drivers[0]?.refused.add(MODELS.channelPin);
			pin(CHANNEL, { model: MODELS.channelPin });
			for (let i = 0; i < 3; i += 1) expect(await turn(router)).toBeUndefined();
			expect(modelCalls()).toEqual([`setModel-refused:${MODELS.channelPin}`]);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain(`이 대화에 고정한 모델은 ${MODELS.channelPin}인데`);
		});

		const releases: Array<[string, string, () => void]> = [
			["the channel's pin moves on", MODELS.channelPreset, () => pin(CHANNEL, { model: MODELS.channelPreset })],
			["the thread takes a preset", MODELS.threadPreset, () => store.setCursor(presetCursorKey(THREAD), "near")],
		];
		for (const [name, model, choose] of releases) {
			test(`a thread held on it goes on once ${name}`, async () => {
				const router = makeRouter();
				await turn(router);
				drivers[0]?.refused.add(MODELS.channelPin);
				pin(CHANNEL, { model: MODELS.channelPin });
				expect(await turn(router)).toBeUndefined();
				choose();
				await turn(router);
				expect((await drivers[0]?.state())?.model).toBe(model);
				expect(store.listInbound({ originKey: THREAD, state: "pending" })).toEqual([]);
			});
		}

		test("does not touch a thread on its own pin or its own preset's model", async () => {
			pin(THREAD, { model: MODELS.threadPin });
			const router = makeRouter();
			await turn(router);
			pin(CHANNEL, { model: MODELS.channelPin });
			expect((await turn(router))?.model).toBe(MODELS.threadPin);
			store.setOriginSettings(THREAD, { model: null });
			store.setCursor(presetCursorKey(THREAD), "near");
			expect((await turn(router))?.model).toBe(MODELS.threadPreset);
			expect(modelCalls()).toEqual([`setModel:${MODELS.threadPin}`, `setModel:${MODELS.threadPreset}`]);
		});
	});

	describe("a model omp fell back to", () => {
		/** omp's own switch during a turn: the event, and the child on the other model. */
		const fallBack =
			(from: string, to: string, reason = "overloaded") =>
			async (driver: Child): Promise<void> => {
				await driver.setModel(to);
				driver.emitTestEvent({ type: "retry_fallback_applied", role: "default", from, to, reason });
			};

		test("stays while the chosen model is the same, however it is written", async () => {
			config.presets = { ...PRESETS, near: { model: "only/solo" } };
			store.setCursor(presetCursorKey(THREAD), "near");
			const router = makeRouter();
			await turn(router, fallBack("only/solo", OMP_OWN));
			expect((await turn(router))?.model).toBe(OMP_OWN);
			for (const preset of ["bare", "bareThinking", "near"]) {
				store.setCursor(presetCursorKey(THREAD), preset);
				expect((await turn(router))?.model).toBe(OMP_OWN);
			}
		});

		const changes: Array<[string, string, () => void]> = [
			["the thread's preset", MODELS.threadPreset, () => store.setCursor(presetCursorKey(THREAD), "near")],
			["the channel's preset", MODELS.channelPreset, () => store.setCursor(presetCursorKey(CHANNEL), "far")],
			["the channel's pin", MODELS.channelPin, () => pin(CHANNEL, { model: MODELS.channelPin })],
		];
		for (const [name, model, change] of changes) {
			for (const reason of ["overloaded", "Refusal (no details provided)"]) {
				test(`gives way at the next turn when ${name} chooses another (${reason})`, async () => {
					config.model = MODELS.config;
					const router = makeRouter();
					await turn(router, fallBack(MODELS.config, OMP_OWN, reason));
					change();
					expect((await turn(router))?.model).toBe(model);
					expect((await turn(router))?.model).toBe(model);
					expect(warnings.filter((text) => text.startsWith("⏸"))).toEqual([]);
				});
			}
		}

		test("a refused model given up stays given up until another is chosen", async () => {
			config.model = MODELS.config;
			const router = makeRouter();
			await turn(router, async (driver) => {
				await fallBack(MODELS.config, OMP_OWN, "Refusal (no details provided)")(driver);
				driver.refused.add(MODELS.config);
			});
			for (let i = 0; i < 4; i += 1) expect((await turn(router))?.model).toBe(OMP_OWN);
			const tries = modelCalls().length;
			store.setCursor(presetCursorKey(THREAD), "near");
			expect((await turn(router))?.model).toBe(MODELS.threadPreset);
			expect(modelCalls().slice(tries)).toEqual([`setModel:${MODELS.threadPreset}`]);
		});

		test("a restore still being tried is dropped once another model is chosen", async () => {
			config.model = MODELS.config;
			const router = makeRouter();
			await turn(router, async (driver) => {
				await fallBack(MODELS.config, OMP_OWN, "Refusal (no details provided)")(driver);
				driver.refused.add(MODELS.config);
			});
			store.setCursor(presetCursorKey(THREAD), "near");
			await turn(router);
			drivers[0]?.refused.clear();
			const tries = modelCalls().length;
			expect((await turn(router))?.model).toBe(MODELS.threadPreset);
			expect(modelCalls()).toHaveLength(tries);
		});
	});

	test("a lane's limit hold goes by its pinned model, else by its worker model", () => {
		config.model = MODELS.config;
		store.insertLane({
			name: "L-0001",
			title: "lane",
			threadRef: "300000000000000001:300000000000000002",
			originKey: THREAD,
			cwd: dir,
			sessionDir: join(dir, "sessions", "lane"),
			meta: { startedAt: 0, lastProgressAt: 0, steerSeq: 0, workerModel: "worker/model" },
		});
		store.setCursor(presetCursorKey(THREAD), "near");
		expect(judgedProvider()).toBe("worker");
		pin(THREAD, { model: MODELS.threadPin });
		expect(judgedProvider()).toBe("thread-pin");
	});

	/** `command` sent by the owner in `originKey`, and what was answered. */
	async function command(router: OriginRouter, originKey: string, text: string): Promise<string> {
		const id = `c${++seq}`;
		await router.route({ platformMessageId: id, originKey, ownerVerified: true, text, threadRef: id });
		return store
			.listDeliveries({ originKey })
			.filter((delivery) => delivery.threadRef === id)
			.map((delivery) => delivery.body)
			.join("\n");
	}

	/** The same switch by the host tool a turn of `THREAD` calls. */
	async function byTool(router: OriginRouter, arg: string): Promise<unknown> {
		const ctx = { options: { config }, store, log, router } as unknown as DaemonContext;
		const [tool] = buildPresetTool(ctx, THREAD);
		if (tool === undefined) throw new Error("no preset tool");
		return await tool.execute({ preset: arg }, { signal: new AbortController().signal });
	}

	const RESET = "↩️ 프리셋을 해제했습니다. 이 대화방의 다음 작업은";
	const SWITCHED = "(으)로 바꿨습니다. 이 대화방의 다음 작업부터 적용됩니다.";
	const KEPT = ` 채널에서 고정한 모델 ${MODELS.channelPin}은(는) 그대로 쓰입니다.`;
	const answers: Array<{ arg: string; channelPreset?: string; channelPin?: true; answer: string }> = [
		{ arg: "기본", answer: `${RESET} config 기본 설정으로 시작합니다.` },
		{ arg: "기본", channelPreset: "far", answer: `${RESET} 채널에서 물려받은 프리셋 far(으)로 시작합니다.` },
		{
			arg: "기본",
			channelPreset: "labelled",
			answer: `${RESET} 채널에서 물려받은 프리셋 labelled (Far)(으)로 시작합니다.`,
		},
		{ arg: "기본", channelPreset: "gone", answer: `${RESET} config 기본 설정으로 시작합니다.` },
		{ arg: "기본", channelPin: true, answer: `${RESET} 채널에서 고정한 모델 ${MODELS.channelPin}(으)로 시작합니다.` },
		{
			arg: "기본",
			channelPreset: "far",
			channelPin: true,
			answer: `${RESET} 채널에서 물려받은 프리셋 far(으)로 시작합니다.${KEPT}`,
		},
		{ arg: "near", channelPin: true, answer: `🔀 프리셋을 near${SWITCHED}` },
		{ arg: "thinkingOnly", channelPin: true, answer: `🔀 프리셋을 thinkingOnly${SWITCHED}${KEPT}` },
		{ arg: "thinkingOnly", answer: `🔀 프리셋을 thinkingOnly${SWITCHED}` },
	];
	for (const { arg, channelPreset, channelPin, answer } of answers) {
		const channel = [channelPreset, channelPin && "a pinned model"].filter(Boolean).join(" and ") || "nothing";
		test(`\`!preset ${arg}\` in a thread whose channel has ${channel} answers what the next turn runs on`, async () => {
			store.setCursor(presetCursorKey(THREAD), "modelOnly");
			if (channelPreset !== undefined) store.setCursor(presetCursorKey(CHANNEL), channelPreset);
			if (channelPin) pin(CHANNEL, { model: MODELS.channelPin });
			const router = makeRouter();

			expect(await command(router, THREAD, `!preset ${arg}`)).toContain(answer);
			store.setCursor(presetCursorKey(THREAD), "modelOnly");
			expect(await byTool(router, arg)).toBe(answer);
			// A thread's switch never touches its channel's choices.
			expect(store.getOrigin(CHANNEL)?.model ?? undefined).toBe(channelPin ? MODELS.channelPin : undefined);
			expect(store.getCursor(presetCursorKey(CHANNEL))).toBe(channelPreset);
		});
	}

	test("the tool's switch away from the channel's pinned model reopens the child on the preset's", async () => {
		pin(CHANNEL, { model: MODELS.channelPin });
		const router = makeRouter();
		expect((await turn(router))?.model).toBe(MODELS.channelPin);
		await byTool(router, "near");
		expect(await turn(router)).toEqual({ model: MODELS.threadPreset, thinking: "high" });
		expect(drivers).toHaveLength(2);
	});
});
