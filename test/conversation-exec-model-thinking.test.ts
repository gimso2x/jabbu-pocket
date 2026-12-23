import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PresetConfig } from "../src/config-presets";
import { healSessionFileFor } from "../src/core/mailbox-model-hold";
import { applyOriginSettings } from "../src/core/mailbox-settings";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import { presetCursorKey, presetOmpModel } from "../src/core/presets";
import { createLogger } from "../src/log";
import { buildRpcArgs } from "../src/omp/rpc-helpers";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("a preset model with a thinking suffix on a running session", () => {
	const tempDir = useTempDirs();
	const DM = "discord/dm/200000000000000001";
	const OPUS = "anthropic/claude-opus-5-5";
	const GLM = "glm/glm-5.4";
	const FREE = "router/qwen:free";
	const COLON = "router/qwen:max";
	const clock = new FakeClock();

	let dir: string;
	let store: Store;
	let router: OriginRouter | undefined;
	let drivers: FakeOmpDriver[];
	let lines: string[];
	let warnings: string[];
	let seq = 0;

	beforeEach(() => {
		dir = tempDir("jabbu-model-suffix-");
		store = openBotStore(join(dir, "jabbu.db"), clock);
		drivers = [];
		lines = [];
		warnings = [];
		router = undefined;
	});

	afterEach(async () => {
		await router?.close();
		store.close();
	});

	/** Runs one owner turn under `preset` on a session restored with `restored`; returns the settings calls it made. */
	async function turn(
		preset: PresetConfig,
		options: { restored?: string; defaultThinking?: string } = {},
	): Promise<string[]> {
		const sessions = new FakeSessionStore();
		store.setCursor(presetCursorKey(DM), "p");
		router = new OriginRouter({
			store,
			clock,
			timezone: "Asia/Seoul",
			log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
			sessionsRoot: join(dir, "sessions"),
			statusProvider: () => "ok",
			presets: () => ({ p: preset }),
			...(options.defaultThinking === undefined ? {} : { defaultThinking: options.defaultThinking }),
			onTurnWarning: (info) => warnings.push(info.text),
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({
					sessionDir,
					store: sessions,
					models: [GLM, OPUS, FREE, COLON],
					restoredModel: options.restored ?? GLM,
				});
				drivers.push(driver);
				return driver;
			},
		});
		const id = `m${++seq}`;
		await router.route({ platformMessageId: id, originKey: DM, ownerVerified: true, text: "hello", threadRef: id });
		await router.mailbox(DM).sweepIdle();
		const calls = drivers[0]?.calls ?? [];
		expect(calls.some((call) => call.startsWith("prompt:"))).toBe(true);
		return calls.filter((call) => call.startsWith("setModel:") || call.startsWith("setThinking:"));
	}

	const problems = (): string[] =>
		lines.filter((line) =>
			/event=(model_apply_unavailable|model_mismatch|model_hold|thinking_apply_failed)/.test(line),
		);

	test("applies the bare model and the suffix as thinking, without a warning", async () => {
		expect(await turn({ model: `${OPUS}:high` })).toEqual([`setModel:${OPUS}`, "setThinking:high"]);
		expect(problems()).toEqual([]);
		expect(warnings).toEqual([]);
	});

	test("lets the preset's own thinking win over the suffix, as a freshly spawned child does", async () => {
		const preset = { model: `${OPUS}:high`, thinking: "low" };
		// The spawn passes both, and omp lets the explicit `--thinking` win over the model's suffix.
		const args = buildRpcArgs(
			{ ompExecutable: "omp", sessionDir: "s", cwd: ".", ...presetOmpModel(preset, {}), thinking: preset.thinking },
			false,
		);
		expect(args[args.indexOf("--model") + 1]).toBe("claude-opus-5-5:high");
		expect(args[args.indexOf("--thinking") + 1]).toBe("low");
		expect(await turn(preset)).toEqual([`setModel:${OPUS}`, "setThinking:low"]);
	});

	test("lets the config default thinking win over the suffix", async () => {
		expect(await turn({ model: `${OPUS}:high` }, { defaultThinking: "off" })).toEqual([
			`setModel:${OPUS}`,
			"setThinking:off",
		]);
	});

	test("changes nothing when the session already runs that model at that thinking", async () => {
		expect(await turn({ model: `${OPUS}:medium` }, { restored: OPUS })).toEqual([]);
		expect(problems()).toEqual([]);
		expect(warnings).toEqual([]);
	});

	test("sets only the thinking when the model already matches", async () => {
		expect(await turn({ model: `${OPUS}:high` }, { restored: OPUS })).toEqual(["setThinking:high"]);
	});

	test("keeps a colon that is part of the model id", async () => {
		expect(await turn({ model: FREE })).toEqual([`setModel:${FREE}`]);
		expect(problems()).toEqual([]);
	});

	test("uses a listed id that ends like a thinking level as it is", async () => {
		expect(await turn({ model: COLON })).toEqual([`setModel:${COLON}`]);
		expect(problems()).toEqual([]);
	});

	/** Opens a child on `restored` the way a spawn does; `pinned` is the conversation's own model (a monitor's, a lane's). */
	async function open(options: {
		pinned?: string;
		pinnedThinking?: string;
		defaultModel?: string;
		restored: string;
	}): Promise<string[]> {
		const sessionDir = join(dir, "open");
		store.ensureOrigin(DM, sessionDir);
		const origin = store.setOriginSettings(DM, {
			model: options.pinned ?? null,
			thinking: options.pinnedThinking ?? null,
		});
		const driver = new FakeOmpDriver({
			sessionDir,
			store: new FakeSessionStore(),
			models: [GLM, OPUS],
			restoredModel: options.restored,
		});
		await driver.start();
		await applyOriginSettings({
			driver,
			store,
			originKey: DM,
			origin,
			defaultModel: options.defaultModel,
			log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
		});
		await driver.stop();
		return driver.calls.filter((call) => call.startsWith("setModel:") || call.startsWith("setThinking:"));
	}

	test("a pinned model with a suffix is applied when the child opens", async () => {
		expect(await open({ pinned: `${OPUS}:high`, restored: GLM })).toEqual([`setModel:${OPUS}`, "setThinking:high"]);
		expect(problems()).toEqual([]);
	});

	test("a pinned thinking wins over the pinned model's suffix", async () => {
		expect(await open({ pinned: `${OPUS}:high`, pinnedThinking: "low", restored: GLM })).toEqual([
			`setModel:${OPUS}`,
			"setThinking:low",
		]);
	});

	test("a vanished session model is replaced by a default that carries a suffix", async () => {
		expect(await open({ defaultModel: `${OPUS}:high`, restored: "gone/model" })).toEqual([`setModel:${OPUS}`]);
	});

	test("writes the bare model into a session whose model is gone", async () => {
		const sessionDir = sessionDirFor(join(dir, "sessions"), DM, 1);
		store.ensureOrigin(DM, sessionDir);
		store.setCursor(presetCursorKey(DM), "p");
		mkdirSync(sessionDir, { recursive: true });
		const file = join(sessionDir, "2026-10-27T09-00-00-000Z_5eed0000.jsonl");
		const records = [
			{ type: "session", version: 1, id: "5eed0000", timestamp: "2026-10-26T00:00:00.000Z", cwd: "/tmp" },
			{
				type: "model_change",
				id: "e2",
				parentId: null,
				timestamp: "2026-10-27T09:00:00.000Z",
				model: "gone/model",
				role: "default",
			},
		];
		writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
		const healed = await healSessionFileFor({
			store,
			log: createLogger({ sink: () => undefined, clock, redact }),
			originKey: DM,
			presets: () => ({ p: { model: `${OPUS}:high` } }),
			defaultModel: GLM,
			sessionBackupsRoot: join(dir, "backups"),
		});
		expect(healed?.to).toBe(OPUS);
		expect(readFileSync(file, "utf8")).not.toContain(`${OPUS}:high`);
	});
});
