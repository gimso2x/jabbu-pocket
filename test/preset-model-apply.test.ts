import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { PresetConfig } from "../src/config-presets";
import { isPresetAbandoned, recordPresetFailure } from "../src/core/mailbox-session-guard";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import { monitorOrigin } from "../src/core/origin-prefixes";
import { applyOriginPreset, presetCursorKey } from "../src/core/presets";
import type { InboundRecord } from "../src/core/types";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { buildPresetTool } from "../src/daemon/daemon-preset-tool";
import { createLogger, type Logger } from "../src/log";
import { OmpDriverError } from "../src/omp/driver";
import { redact } from "../src/redact";
import { injectTargetLine } from "../src/safety/inject-target";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("preset model apply before turn", () => {
	const tempDir = useTempDirs();

	const CHANNEL = "discord/ch/300000000000000001";
	const THREAD = `${CHANNEL}/t/300000000000000002`;
	const DM = "discord/dm/200000000000000001";
	const OPUS = "anthropic/claude-opus-5-5";
	const GLM = "glm/glm-5.4";
	const HYEON = "hyeon/deepseek-v4.1-flash";
	const MODELS = [OPUS, GLM, HYEON];

	const promptCall = (text: string, originKey: string): string =>
		`prompt:${injectTargetLine(originKey, text)}\n\n[현재 요청]\n${text}`;

	class SyncTestDriver extends FakeOmpDriver {
		failSetModels = 0;
		failModelsList = false;

		override async setModel(model: string): Promise<string> {
			if (this.failSetModels > 0) {
				this.failSetModels -= 1;
				this.calls.push(`setModel-failed:${model}`);
				throw new OmpDriverError("rpc_error", `setModel failed for ${model}`);
			}
			return super.setModel(model);
		}

		override async availableModels(): Promise<string[]> {
			if (this.failModelsList) throw new OmpDriverError("request_timeout", "availableModels timed out");
			return super.availableModels();
		}
	}

	async function untilFinal(
		router: OriginRouter,
		originKey: string,
		driver: FakeOmpDriver,
		action: () => void,
	): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const off = driver.onFinal(() => {
			off();
			resolve();
		});
		action();
		await promise;
		await router.mailbox(originKey).sweepIdle();
	}

	let dir: string;
	let store: Store;
	let sessionStore: FakeSessionStore;
	let drivers: SyncTestDriver[];
	let lines: string[];
	let warnings: { originKey: string; threadRef: string; text: string }[];
	let log: Logger;
	let driverOptions: FakeOmpDriverOptions;
	let defaultModel: string | undefined;
	let defaultThinking: string | undefined;
	let presets: Record<string, PresetConfig> | undefined;
	let routers: OriginRouter[];
	let seq = 0;

	const clock = new FakeClock();

	beforeEach(() => {
		dir = tempDir("jabbu-preset-apply-");
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		sessionStore = new FakeSessionStore();
		drivers = [];
		lines = [];
		warnings = [];
		log = createLogger({ sink: (line) => lines.push(line), clock, redact });
		driverOptions = {};
		defaultModel = undefined;
		defaultThinking = undefined;
		presets = undefined;
		routers = [];
		seq = 0;
	});

	afterEach(async () => {
		for (const router of routers) await router.close();
		store.close();
	});

	function makeRouter(): OriginRouter {
		const router = new OriginRouter({
			store,
			clock,
			timezone: "Asia/Seoul",
			log,
			sessionsRoot: join(dir, "sessions"),
			statusProvider: async () => "ok",
			...(defaultModel === undefined ? {} : { defaultModel }),
			...(defaultThinking === undefined ? {} : { defaultThinking }),
			...(presets === undefined ? {} : { presets: () => presets }),
			onTurnWarning: (info) => {
				warnings.push(info);
			},
			driverFactory: (originKey, sessionDir) => {
				const driver = new SyncTestDriver({
					holdTurns: true,
					models: MODELS,
					...driverOptions,
					sessionDir: sessionDir || sessionDirFor(join(dir, "sessions"), originKey, 1),
					store: sessionStore,
				});
				drivers.push(driver);
				return driver;
			},
		});
		routers.push(router);
		return router;
	}

	function msg(text: string, originKey = DM): InboundRecord {
		const id = `m${++seq}`;
		return { platformMessageId: id, originKey, ownerVerified: true, text, threadRef: id };
	}

	function eventLines(name: string): string[] {
		return lines.filter((line) => line.includes(`event=${name}`));
	}

	function setChannelPreset(name: string): void {
		store.setCursor(presetCursorKey(CHANNEL), name);
	}

	test("1. a restored session under an inherited channel preset switches to the preset model before the first prompt", async () => {
		defaultModel = GLM;
		presets = { claude: { model: OPUS } };
		setChannelPreset("claude");
		driverOptions = { restoredModel: GLM };
		const router = makeRouter();
		const row = msg("hello", THREAD);
		const routed = router.route(row);
		await routed;
		const driver = drivers[0];
		if (!driver) throw new Error("missing driver");
		const setAt = driver.calls.indexOf(`setModel:${OPUS}`);
		const promptAt = driver.calls.indexOf(promptCall("hello", THREAD));
		expect(setAt).toBeGreaterThanOrEqual(0);
		expect(promptAt).toBeGreaterThan(setAt);
		expect(store.getInbound(row.platformMessageId)?.state).not.toBe("pending");
		expect(eventLines("model_mismatch")).toEqual([]);
		expect(eventLines("model_check_unknown")).toEqual([]);
		expect(warnings).toEqual([]);
		const applied = eventLines("preset_model_applied");
		expect(applied).toHaveLength(1);
		expect(applied[0]).toContain(`from=${GLM}`);
		expect(applied[0]).toContain(`to=${OPUS}`);
		await untilFinal(router, THREAD, driver, () => driver.release());
	});

	test("2. a live thread inheriting a changed channel preset switches on its next turn without reopening", async () => {
		defaultModel = GLM;
		presets = { neon: { model: GLM }, claude: { model: OPUS }, hyeon: { model: HYEON } };
		setChannelPreset("neon");
		driverOptions = { restoredModel: GLM };
		const router = makeRouter();

		await router.route(msg("turn 1", THREAD));
		const driver = drivers[0];
		if (!driver) throw new Error("missing driver");
		expect(driver.calls.some((call) => call.startsWith("setModel:"))).toBe(false);
		await untilFinal(router, THREAD, driver, () => driver.release());

		setChannelPreset("hyeon");
		await router.route(msg("turn 2", THREAD));
		expect(drivers).toHaveLength(1);
		const setAt = driver.calls.indexOf(`setModel:${HYEON}`);
		const promptAt = driver.calls.indexOf(promptCall("turn 2", THREAD));
		expect(setAt).toBeGreaterThanOrEqual(0);
		expect(promptAt).toBeGreaterThan(setAt);
		expect(eventLines("model_mismatch")).toEqual([]);
		expect(eventLines("preset_model_applied").at(-1)).toContain(`to=${HYEON}`);
		await untilFinal(router, THREAD, driver, () => driver.release());
	});

	test("3. a pinned model wins over the preset; after the pin is cleared the next turn applies the preset", async () => {
		defaultModel = GLM;
		presets = { claude: { model: OPUS } };
		store.setCursor(presetCursorKey(DM), "claude");
		driverOptions = { restoredModel: GLM };
		store.ensureOrigin(DM, sessionDirFor(join(dir, "sessions"), DM, 1));
		store.setOriginSettings(DM, { model: GLM });
		const router = makeRouter();

		await router.route(msg("turn 1"));
		const driver = drivers[0];
		if (!driver) throw new Error("missing driver");
		expect(driver.calls).not.toContain(`setModel:${OPUS}`);
		await untilFinal(router, DM, driver, () => driver.release());

		store.setOriginSettings(DM, { model: null });
		await router.route(msg("turn 2"));
		expect(driver.calls.indexOf(`setModel:${OPUS}`)).toBeGreaterThanOrEqual(0);
		expect(driver.calls.indexOf(promptCall("turn 2", DM))).toBeGreaterThan(driver.calls.indexOf(`setModel:${OPUS}`));
		expect(eventLines("model_mismatch")).toEqual([]);
		await untilFinal(router, DM, driver, () => driver.release());
	});

	test("4a. an explained fallback active model is not overridden by the preset", async () => {
		defaultModel = OPUS;
		presets = { a: { model: OPUS }, b: { model: HYEON } };
		store.setCursor(presetCursorKey(DM), "a");
		driverOptions = { restoredModel: OPUS };
		const router = makeRouter();

		await router.route(msg("turn 1"));
		const driver = drivers[0];
		if (!driver) throw new Error("missing driver");
		driver.emitTestEvent({
			type: "retry_fallback_applied",
			from: `${OPUS}:medium`,
			to: `${GLM}:high`,
			role: "default",
			reason: "Request failed: 429 rate_limit_error",
		});
		await untilFinal(router, DM, driver, () => driver.release());

		store.setCursor(presetCursorKey(DM), "b");
		await router.route(msg("turn 2"));
		expect(driver.calls).not.toContain(`setModel:${HYEON}`);
		expect(driver.calls.filter((call) => call.startsWith("prompt:"))).toHaveLength(2);
		await untilFinal(router, DM, driver, () => driver.release());
	});

	test("4b. an abandoned preset model is not retried", async () => {
		defaultModel = GLM;
		presets = { claude: { model: OPUS } };
		store.setCursor(presetCursorKey(DM), "claude");
		driverOptions = { restoredModel: GLM };
		for (let i = 0; i < 2; i += 1) {
			recordPresetFailure(store, DM, "model", OPUS, new OmpDriverError("rpc_error", `Model not found: ${OPUS}`), log);
		}
		const router = makeRouter();
		await router.route(msg("turn 1"));
		const driver = drivers[0];
		if (!driver) throw new Error("missing driver");
		expect(driver.calls).not.toContain(`setModel:${OPUS}`);
		expect(driver.calls.some((call) => call.startsWith("prompt:"))).toBe(true);
		await untilFinal(router, DM, driver, () => driver.release());
	});

	test("4f. an abandoned refusal-fallback restore keeps the preset from overriding the fallback", async () => {
		defaultModel = OPUS;
		presets = { neon: { model: GLM }, hyeon: { model: HYEON } };
		store.setCursor(presetCursorKey(DM), "neon");
		const router = new OriginRouter({
			store,
			clock,
			timezone: "Asia/Seoul",
			log,
			sessionsRoot: join(dir, "sessions"),
			statusProvider: async () => "ok",
			defaultModel,
			presets: () => presets ?? {},
			onTurnWarning: (info) => warnings.push(info),
			driverFactory: (originKey, sessionDir) => {
				const driver = new SyncTestDriver({
					holdTurns: true,
					models: MODELS,
					restoredModel: GLM,
					sessionDir: sessionDir || sessionDirFor(join(dir, "sessions"), originKey, 1),
					store: sessionStore,
				});
				driver.failSetModels = 2;
				drivers.push(driver);
				return driver;
			},
		});
		routers.push(router);

		await router.route(msg("turn 1"));
		const driver = drivers[0];
		if (!driver) throw new Error("missing driver");
		driver.emitTestEvent({
			type: "retry_fallback_applied",
			from: `${OPUS}:low`,
			to: `${GLM}:medium`,
			role: "default",
			reason: "Request failed: Refusal (no details provided)",
		});
		await untilFinal(router, DM, driver, () => driver.release());

		await router.route(msg("turn 2"));
		expect(driver.calls.filter((call) => call.startsWith("setModel-failed:"))).toHaveLength(1);
		await untilFinal(router, DM, driver, () => driver.release());

		store.setCursor(presetCursorKey(DM), "hyeon");
		await router.route(msg("turn 3"));
		expect(driver.calls.filter((call) => call.startsWith("setModel-failed:"))).toHaveLength(2);
		expect(driver.calls).not.toContain(`setModel:${HYEON}`);
		expect(eventLines("refusal_fallback_restore_abandoned")).toHaveLength(1);
		expect(driver.calls.filter((call) => call.startsWith("prompt:"))).toHaveLength(3);
		await untilFinal(router, DM, driver, () => driver.release());
	});

	test("4c. an agy/ expected model is skipped without an RPC", async () => {
		defaultModel = "agy/gemini-3-pro";
		driverOptions = { restoredModel: GLM };
		const router = makeRouter();
		await router.route(msg("turn 1"));
		const driver = drivers[0];
		if (!driver) throw new Error("missing driver");
		expect(driver.calls.some((call) => call.startsWith("setModel:"))).toBe(false);
		expect(warnings).toEqual([]);
		await untilFinal(router, DM, driver, () => driver.release());
	});

	test("4d. a monitor origin is skipped even when a preset names a model", async () => {
		defaultModel = OPUS;
		presets = { neon: { model: GLM } };
		const monitor = store.monitors.addMonitor({
			name: "brief",
			trigger: { kind: "cron", schedule: "0 9 * * *", timezone: "UTC" },
			instruction: "x",
			overlap: "queue",
			enabled: true,
		});
		const originKey = monitorOrigin(monitor.id);
		store.setCursor(presetCursorKey(originKey), "neon");
		driverOptions = { restoredModel: OPUS };
		const router = makeRouter();
		await router.route(msg("fire", originKey));
		const driver = drivers[0];
		if (!driver) throw new Error("missing driver");
		expect(driver.calls).not.toContain(`setModel:${GLM}`);
		expect(driver.calls.some((call) => call.startsWith("prompt:"))).toBe(true);
		await untilFinal(router, originKey, driver, () => driver.release());
	});

	test("4e. a model matching the expected base (sameModelBase) sends no setModel", async () => {
		defaultModel = OPUS;
		presets = { claude: { model: OPUS } };
		store.setCursor(presetCursorKey(DM), "claude");
		driverOptions = { restoredModel: `${OPUS}:high`, models: [...MODELS, `${OPUS}:high`] };
		const router = makeRouter();
		await router.route(msg("turn 1"));
		const driver = drivers[0];
		if (!driver) throw new Error("missing driver");
		expect(driver.calls).not.toContain(`setModel:${OPUS}`);
		expect(warnings).toEqual([]);
		await untilFinal(router, DM, driver, () => driver.release());
	});

	test("5. after a preset reset the next turn returns to the config default and a preset change clears failure guards", async () => {
		defaultModel = OPUS;
		presets = { neon: { model: GLM } };
		store.setCursor(presetCursorKey(DM), "neon");
		driverOptions = { restoredModel: GLM };
		const router = makeRouter();

		await router.route(msg("turn 1"));
		const driver = drivers[0];
		if (!driver) throw new Error("missing driver");
		expect(driver.calls.some((call) => call.startsWith("setModel:"))).toBe(false);
		await untilFinal(router, DM, driver, () => driver.release());

		for (let i = 0; i < 2; i += 1) {
			recordPresetFailure(store, DM, "model", GLM, new OmpDriverError("rpc_error", "Model not found"), log);
		}
		expect(isPresetAbandoned(store, DM, "model", GLM)).toBe(true);
		applyOriginPreset(store, DM, { kind: "reset" });
		expect(isPresetAbandoned(store, DM, "model", GLM)).toBe(false);

		await router.route(msg("turn 2"));
		const setAt = driver.calls.indexOf(`setModel:${OPUS}`);
		expect(setAt).toBeGreaterThanOrEqual(0);
		expect(driver.calls.indexOf(promptCall("turn 2", DM))).toBeGreaterThan(setAt);
		expect(eventLines("model_mismatch")).toEqual([]);
		await untilFinal(router, DM, driver, () => driver.release());
	});

	test("6a. a model-only preset applies the model and not thinking", async () => {
		defaultModel = GLM;
		presets = { claude: { model: OPUS } };
		store.setCursor(presetCursorKey(DM), "claude");
		driverOptions = { restoredModel: GLM };
		const router = makeRouter();
		await router.route(msg("turn 1"));
		const driver = drivers[0];
		if (!driver) throw new Error("missing driver");
		expect(driver.calls).toContain(`setModel:${OPUS}`);
		expect(driver.calls.some((call) => call.startsWith("setThinking:"))).toBe(false);
		expect(warnings).toEqual([]);
		await untilFinal(router, DM, driver, () => driver.release());
	});

	test("6b. a thinking-only preset applies thinking before the prompt", async () => {
		defaultModel = OPUS;
		presets = { deep: { thinking: "high" } };
		store.setCursor(presetCursorKey(DM), "deep");
		driverOptions = { restoredModel: OPUS };
		const router = makeRouter();
		await router.route(msg("turn 1"));
		const driver = drivers[0];
		if (!driver) throw new Error("missing driver");
		const thinkAt = driver.calls.indexOf("setThinking:high");
		const promptAt = driver.calls.indexOf(promptCall("turn 1", DM));
		expect(thinkAt).toBeGreaterThanOrEqual(0);
		expect(promptAt).toBeGreaterThan(thinkAt);
		expect(driver.calls.some((call) => call.startsWith("setModel:"))).toBe(false);
		expect(warnings).toEqual([]);
		await untilFinal(router, DM, driver, () => driver.release());
	});

	test("6c. restoreBeforeTurn uses the preset thinking rather than the fallback's fromThinking", async () => {
		defaultModel = OPUS;
		presets = { claude: { model: OPUS, thinking: "high" } };
		store.setCursor(presetCursorKey(DM), "claude");
		driverOptions = { restoredModel: OPUS };
		const router = makeRouter();

		await router.route(msg("turn 1"));
		const driver = drivers[0];
		if (!driver) throw new Error("missing driver");
		driver.emitTestEvent({
			type: "retry_fallback_applied",
			from: `${OPUS}:low`,
			to: `${GLM}:medium`,
			role: "default",
			reason: "Request failed: Refusal (no details provided)",
		});
		await untilFinal(router, DM, driver, () => driver.release());

		await router.route(msg("turn 2"));
		const restored = eventLines("refusal_fallback_restored");
		expect(restored).toHaveLength(1);
		expect(restored[0]).toContain("thinking=high");
		expect(driver.calls).toContain(`setModel:${OPUS}`);
		await untilFinal(router, DM, driver, () => driver.release());
	});

	test("7a. availableModels failure skips setModel and warns model_mismatch, not model_check_unknown", async () => {
		defaultModel = OPUS;
		presets = { claude: { model: OPUS } };
		store.setCursor(presetCursorKey(DM), "claude");
		const router = new OriginRouter({
			store,
			clock,
			timezone: "Asia/Seoul",
			log,
			sessionsRoot: join(dir, "sessions"),
			statusProvider: async () => "ok",
			defaultModel,
			presets: () => presets ?? {},
			onTurnWarning: (info) => warnings.push(info),
			driverFactory: (originKey, sessionDir) => {
				const driver = new SyncTestDriver({
					holdTurns: true,
					models: MODELS,
					restoredModel: GLM,
					sessionDir: sessionDir || sessionDirFor(join(dir, "sessions"), originKey, 1),
					store: sessionStore,
				});
				driver.failModelsList = true;
				drivers.push(driver);
				return driver;
			},
		});
		routers.push(router);
		await router.route(msg("turn 1"));
		const driver = drivers[0];
		if (!driver) throw new Error("missing driver");
		expect(driver.calls.some((call) => call.startsWith("setModel:"))).toBe(false);
		expect(eventLines("models_list_failed").length).toBeGreaterThan(0);
		expect(eventLines("model_check_unknown")).toEqual([]);
		const mismatch = eventLines("model_mismatch");
		expect(mismatch).toHaveLength(1);
		expect(mismatch[0]).toContain(`expected=${OPUS}`);
		expect(mismatch[0]).toContain(`active=${GLM}`);
		await untilFinal(router, DM, driver, () => driver.release());
	});

	test("7b. a preset model missing from availableModels logs model_apply_unavailable and warns", async () => {
		const missing = "anthropic/claude-missing";
		defaultModel = GLM;
		presets = { claude: { model: missing } };
		store.setCursor(presetCursorKey(DM), "claude");
		driverOptions = { restoredModel: GLM };
		const router = makeRouter();
		await router.route(msg("turn 1"));
		const driver = drivers[0];
		if (!driver) throw new Error("missing driver");
		expect(driver.calls).not.toContain(`setModel:${missing}`);
		expect(eventLines("model_apply_unavailable")).toHaveLength(1);
		expect(eventLines("model_mismatch")).toHaveLength(1);
		await untilFinal(router, DM, driver, () => driver.release());
	});

	test("9. jabbu_set_preset switches the preset and the next turn applies its model", async () => {
		defaultModel = GLM;
		presets = { claude: { model: OPUS } };
		driverOptions = { restoredModel: GLM };
		const router = makeRouter();

		await router.route(msg("turn 1"));
		const first = drivers[0];
		if (!first) throw new Error("missing driver");
		await untilFinal(router, DM, first, () => first.release());

		const ctx = {
			options: { config: { presets } },
			store,
			log,
			router: { mailbox: (key: string) => router.mailbox(key) },
			channels: { forConversation: () => undefined },
		} as unknown as DaemonContext;
		const [tool] = buildPresetTool(ctx, DM);
		if (tool === undefined) throw new Error("no preset tool");
		const answer = await tool.execute({ preset: "claude" }, { signal: new AbortController().signal });
		expect(answer).toContain("바꿨습니다");
		expect(store.getCursor(presetCursorKey(DM))).toBe("claude");

		await router.route(msg("turn 2"));
		const second = drivers.at(-1);
		if (!second) throw new Error("missing driver");
		expect(second.calls.indexOf(`setModel:${OPUS}`)).toBeGreaterThanOrEqual(0);
		expect(second.calls.indexOf(promptCall("turn 2", DM))).toBeGreaterThan(second.calls.indexOf(`setModel:${OPUS}`));
		expect(eventLines("model_mismatch")).toEqual([]);
		await untilFinal(router, DM, second, () => second.release());
	});

	test("8. a preset model whose setModel keeps failing is abandoned after the limit and retried only after a preset change", async () => {
		defaultModel = GLM;
		presets = { claude: { model: OPUS } };
		store.setCursor(presetCursorKey(DM), "claude");
		const router = new OriginRouter({
			store,
			clock,
			timezone: "Asia/Seoul",
			log,
			sessionsRoot: join(dir, "sessions"),
			statusProvider: async () => "ok",
			defaultModel,
			presets: () => presets ?? {},
			onTurnWarning: (info) => warnings.push(info),
			driverFactory: (originKey, sessionDir) => {
				const driver = new SyncTestDriver({
					holdTurns: true,
					models: MODELS,
					restoredModel: GLM,
					sessionDir: sessionDir || sessionDirFor(join(dir, "sessions"), originKey, 1),
					store: sessionStore,
				});
				driver.failSetModels = 2;
				drivers.push(driver);
				return driver;
			},
		});
		routers.push(router);

		await router.route(msg("turn 1"));
		const driver = drivers[0];
		if (!driver) throw new Error("missing driver");
		await untilFinal(router, DM, driver, () => driver.release());
		await router.route(msg("turn 2"));
		await untilFinal(router, DM, driver, () => driver.release());
		expect(driver.calls.filter((call) => call.startsWith("setModel-failed:"))).toHaveLength(2);
		expect(isPresetAbandoned(store, DM, "model", OPUS)).toBe(true);

		await router.route(msg("turn 3"));
		expect(driver.calls.filter((call) => call.startsWith("setModel-failed:"))).toHaveLength(2);
		expect(driver.calls.filter((call) => call.startsWith("prompt:"))).toHaveLength(3);
		await untilFinal(router, DM, driver, () => driver.release());

		applyOriginPreset(store, DM, { kind: "preset", name: "claude" });
		await router.route(msg("turn 4"));
		expect(driver.calls).toContain(`setModel:${OPUS}`);
		expect(driver.calls.filter((call) => call.startsWith("prompt:"))).toHaveLength(4);
		await untilFinal(router, DM, driver, () => driver.release());
	});
});
