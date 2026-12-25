// An `agent: "agy"` bot's child starts on the model its conversation's preset names, and a running child is replaced
// when the preset changes.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import type { JabbuConfig, PresetConfig } from "../src/config";
import { splitModel } from "../src/core/model-id";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import { applyOriginPreset, resolveOriginPreset } from "../src/core/presets";
import { createBotDriverFactory } from "../src/daemon/bot-driver";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { PresetReload } from "../src/daemon/daemon-preset-reload";
import { createLogger } from "../src/log";
import type { OmpSessionDriver } from "../src/omp/driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { writeExecScript } from "./helpers/write-exec-script";

const ORIGIN = "discord/dm/200000000000000001";
const PRESETS: Record<string, PresetConfig> = {
	flash: { model: "agy/gemini-3.8-flash" },
	bareFlash: { model: "gemini-3.8-flash" },
	elsewhere: { model: "fake/alpha" },
	thinkingOnly: { thinking: "low" },
};

let home: TestHome;
let store: Store;
let config: JabbuConfig;
let warnings: string[];
const clock = { now: () => Date.now() };
const log = createLogger({ sink: () => undefined, clock, redact });

beforeEach(() => {
	home = makeHome("jabbu-preset-agy-");
	store = openBotStore(join(home.dir, "agy.db"), clock);
	warnings = [];
	const agyExecutable = writeExecScript(
		home.dir,
		"agy",
		`#!/bin/sh\nexec ${process.execPath} ${join(import.meta.dir, "helpers", "fake-agy.ts")} "$@"\n`,
	);
	config = { ...home.config, agent: "agy", agyExecutable, model: "agy/gemini-4-neon", presets: PRESETS };
});

afterEach(() => {
	store.close();
	home.remove();
});

function makeDriver(originKey: string, sessionDir: string): OmpSessionDriver {
	return createBotDriverFactory({
		getConfig: () => config,
		secretsDir: join(home.dir, "secrets"),
		personaFiles: {
			persona: join(home.dir, "workspace", "persona.md"),
			soul: join(home.dir, "workspace", "soul.md"),
			owner: join(home.dir, "workspace", "owner.md"),
			secrets: { secretsDir: join(home.dir, "secrets"), configFile: home.config.configPath },
		},
		onPersonaError: () => undefined,
		clock,
		log,
		ompModel: splitModel(config.model),
		presetFor: (key) => resolveOriginPreset(store, config.presets, key),
		cwdFor: () => home.config.workspaceDir,
		peerTouched: () => false,
		floorsSurfaceFor: () => ({}),
		hostToolsFor: () => [],
		answerDialogsFor: () => undefined,
		rotationContextFor: () => null,
		botRpcEnv: () => ({ env: {} }),
	})(originKey, sessionDir);
}

/** The model a new child runs on: under `preset`, or config's own `model` alone. */
async function startedModel(preset: string | undefined, model = config.model): Promise<string | undefined> {
	config = { ...config, model };
	if (preset !== undefined) applyOriginPreset(store, ORIGIN, { kind: "preset", name: preset });
	const driver = makeDriver(ORIGIN, sessionDirFor(join(home.dir, "agy-sessions"), ORIGIN, 1));
	try {
		await driver.start();
		await driver.openSession();
		return (await driver.state()).model;
	} finally {
		await driver.stop();
	}
}

test.each([
	["flash", "agy/gemini-3.8-flash"],
	["bareFlash", "agy/gemini-3.8-flash"],
	["thinkingOnly", "agy/gemini-4-neon"],
	[undefined, "agy/gemini-4-neon"],
])("a new agy child under preset %s starts on %s", async (preset, model) => {
	expect(await startedModel(preset)).toBe(model);
});

test("a preset of another provider starts the agy child as config's own model of that provider does", async () => {
	const own = await startedModel(undefined, "fake/alpha");
	expect(own).toStartWith("agy/");
	expect(await startedModel("elsewhere", "agy/gemini-4-neon")).toBe(own);
});

test("a running agy child is replaced after its turn when the preset names another model", async () => {
	const drivers: OmpSessionDriver[] = [];
	const settled: Array<() => void> = [];
	const ctx = { store, options: { config }, log, router: undefined as OriginRouter | undefined };
	const reload = new PresetReload(ctx as unknown as DaemonContext);
	const router = new OriginRouter({
		store,
		clock,
		timezone: "Asia/Seoul",
		log,
		sessionsRoot: join(home.dir, "agy-sessions"),
		statusProvider: async () => "ok",
		defaultModel: "agy/gemini-4-neon",
		presets: () => PRESETS,
		onTurnWarning: ({ text }) => {
			warnings.push(text);
		},
		onTurnSettled: () => {
			reload.recheck();
			settled.shift()?.();
		},
		driverFactory: (originKey, sessionDir) => {
			reload.launched(originKey);
			const driver = makeDriver(originKey, sessionDir);
			drivers.push(driver);
			return driver;
		},
	});
	ctx.router = router;
	let sent = 0;
	/** One owner turn; `during` runs while it is under way. Returns the model it ran on. */
	async function turn(during?: () => void): Promise<string | undefined> {
		const id = `m${++sent}`;
		const { promise, resolve } = Promise.withResolvers<void>();
		settled.push(resolve);
		await router.route({
			platformMessageId: id,
			originKey: ORIGIN,
			ownerVerified: true,
			text: during === undefined ? id : `${id} @hold`,
			threadRef: id,
		});
		const driver = drivers.at(-1);
		const model = (await driver?.state())?.model;
		if (during !== undefined) {
			during();
			expect(router.hasRunningTurn(ORIGIN)).toBe(true);
			if (driver?.pid === undefined) throw new Error("no agy child");
			process.kill(driver.pid, "SIGUSR1");
		}
		await promise;
		await router.mailbox(ORIGIN).sweepIdle();
		return model;
	}
	const choose = (name: string) => (): void => {
		applyOriginPreset(store, ORIGIN, { kind: "preset", name });
		reload.recheck();
	};
	try {
		expect(await turn()).toBe("agy/gemini-4-neon");
		expect(await turn()).toBe("agy/gemini-4-neon");
		expect(drivers).toHaveLength(1);
		expect(await turn(choose("flash"))).toBe("agy/gemini-4-neon");
		expect(await turn()).toBe("agy/gemini-3.8-flash");
		expect(drivers).toHaveLength(2);
		// A preset of another provider leaves the child to agy's own default, as at its start.
		choose("elsewhere")();
		expect(await turn()).not.toBe("agy/gemini-3.8-flash");
		expect(drivers).toHaveLength(3);
	} finally {
		await router.close();
	}
});
