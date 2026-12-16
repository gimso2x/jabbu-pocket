import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { DiscordCallError } from "../src/channel/discord-errors";
import type { ChannelRegistry } from "../src/channel/registry";
import type { JabbuConfig } from "../src/config";
import { type PresetConfig, presetsOf } from "../src/config-presets";
import type { MailboxHost } from "../src/core/mailbox-types";
import { splitModel } from "../src/core/model-id";
import { OriginRouter, openBotStore } from "../src/core/origin";
import {
	boardChannelOf,
	PRESET_BOARD_CURSOR_PREFIX,
	PRESET_BOARD_PIN_LINE,
	presetBoardCursorKey,
	presetBoardText,
} from "../src/core/preset-board";
import {
	applyOriginPreset,
	effectivePresetName,
	matchPresetArg,
	PRESET_CURSOR_PREFIX,
	presetCommand,
	presetCursorKey,
	presetListText,
	presetOmpModel,
	resolveOriginPreset,
	withPresetConfig,
} from "../src/core/presets";
import type { InboundRecord } from "../src/core/types";
import { type BotDriverFactoryDeps, childSettingsOf } from "../src/daemon/bot-driver";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { refreshPresetBoard } from "../src/daemon/daemon-preset-board";
import { buildPresetTool } from "../src/daemon/daemon-preset-tool";
import { DiscordChannel } from "../src/discord/channel";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { OWNER } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";

// `presets`: the config block's validation, the cursor's thread inheritance, the `!preset` answer and the omp settings
// a preset lays over config. `jabbu_set_preset` and the bot-driver override are pinned where they are wired
// (`src/daemon/daemon-preset-tool.ts`, `src/daemon/bot-driver.ts`).
describe("presets", () => {
	const tempDir = useTempDirs();
	const clock = { now: () => 1_000_000 };
	const CONFIG_PATH = "/home/bot/config.json";
	const HOME = "/home/bot";
	const CHANNEL = "discord/ch/300000000000000001";
	const THREAD = `${CHANNEL}/t/400000000000000001`;

	/** The overlay check of `loadConfig`, which reports an unreadable `--config` file: the tests say none is missing. */
	const options = (extra: Partial<Parameters<typeof presetsOf>[3]> = {}): Parameters<typeof presetsOf>[3] => ({
		overlayProblem: () => undefined,
		...extra,
	});

	/** A `presets` block as `config.json` may hold it: every field, one host. */
	const RAW_PRESETS = {
		claude: {
			label: "Opus + WSL",
			model: "anthropic/claude-opus-5-5",
			thinking: "high",
			ompProfile: "banjang-claude",
			ompConfigOverlay: "banjang-claude.omp.yml",
			laneModels: { high: "anthropic/claude-opus-5-5", low: "anthropic/claude-haiku-5" },
			defaultDispatchHost: "wsl",
		},
		deep: { model: "deepseek/deepseek-v4", thinking: "low" },
	};

	const PRESETS: Record<string, PresetConfig> = {
		claude: { label: "Opus + WSL", model: "anthropic/claude-opus-5-5", thinking: "high" },
		deep: { model: "deepseek/deepseek-v4", thinking: "low" },
	};

	describe("presetsOf", () => {
		test("accepts every field and resolves the overlay against the home", () => {
			const presets = presetsOf(CONFIG_PATH, HOME, RAW_PRESETS, options({ dispatchHosts: { wsl: {} } }));
			expect(presets).toEqual({
				claude: {
					label: "Opus + WSL",
					model: "anthropic/claude-opus-5-5",
					thinking: "high",
					ompProfile: "banjang-claude",
					ompConfigOverlay: resolve(HOME, "banjang-claude.omp.yml"),
					laneModels: { high: "anthropic/claude-opus-5-5", low: "anthropic/claude-haiku-5" },
					defaultDispatchHost: "wsl",
				},
				deep: { model: "deepseek/deepseek-v4", thinking: "low" },
			});
		});

		test("an absent or empty block is no presets at all", () => {
			expect(presetsOf(CONFIG_PATH, HOME, undefined, options())).toBeUndefined();
			expect(presetsOf(CONFIG_PATH, HOME, {}, options())).toBeUndefined();
		});

		test("refuses a reserved or malformed name", () => {
			expect(() => presetsOf(CONFIG_PATH, HOME, { default: {} }, options())).toThrow(/presets\.default/);
			expect(() => presetsOf(CONFIG_PATH, HOME, { off: {} }, options())).toThrow(/presets\.off/);
			expect(() => presetsOf(CONFIG_PATH, HOME, { "op us": {} }, options())).toThrow(/presets\.op us/);
			expect(() => presetsOf(CONFIG_PATH, HOME, { claude: [] }, options())).toThrow(/presets\.claude/);
			expect(() => presetsOf(CONFIG_PATH, HOME, [], options())).toThrow(/presets/);
		});

		test("refuses an unknown key rather than silently ignoring it", () => {
			expect(() => presetsOf(CONFIG_PATH, HOME, { claude: { mdl: "a/b" } }, options())).toThrow(/presets\.claude\.mdl/);
		});

		test("refuses a field value omp would reject", () => {
			expect(() => presetsOf(CONFIG_PATH, HOME, { claude: { model: "a b/c" } }, options())).toThrow(
				/presets\.claude\.model/,
			);
			expect(() => presetsOf(CONFIG_PATH, HOME, { claude: { thinking: "ultra" } }, options())).toThrow(
				/presets\.claude\.thinking/,
			);
			expect(() => presetsOf(CONFIG_PATH, HOME, { claude: { ompProfile: "Bad Profile" } }, options())).toThrow(
				/presets\.claude\.ompProfile/,
			);
			expect(() => presetsOf(CONFIG_PATH, HOME, { claude: { laneModels: { high: "noslash" } } }, options())).toThrow(
				/presets\.claude\.laneModels/,
			);
			expect(() => presetsOf(CONFIG_PATH, HOME, { claude: { laneModels: { huge: "a/b" } } }, options())).toThrow(
				/presets\.claude\.laneModels\.huge/,
			);
		});

		test("refuses a dispatch host the config does not define, when the config has hosts", () => {
			expect(() =>
				presetsOf(
					CONFIG_PATH,
					HOME,
					{ claude: { defaultDispatchHost: "nowhere" } },
					options({ dispatchHosts: { wsl: {} } }),
				),
			).toThrow(/presets\.claude\.defaultDispatchHost/);
			// No `dispatchHosts` at all: the name is kept for a config that adds the host later.
			expect(presetsOf(CONFIG_PATH, HOME, { claude: { defaultDispatchHost: "wsl" } }, options())).toEqual({
				claude: { defaultDispatchHost: "wsl" },
			});
		});

		test("an unreadable overlay only refuses at boot, not on a live reload", () => {
			const missing = (): string => "not a file";
			expect(() =>
				presetsOf(
					CONFIG_PATH,
					HOME,
					{ claude: { ompConfigOverlay: "gone.yml" } },
					options({ overlayProblem: missing }),
				),
			).toThrow(/presets\.claude\.ompConfigOverlay/);
			expect(
				presetsOf(
					CONFIG_PATH,
					HOME,
					{ claude: { ompConfigOverlay: "gone.yml" } },
					options({ overlayProblem: missing, bootChecks: false }),
				),
			).toEqual({ claude: { ompConfigOverlay: resolve(HOME, "gone.yml") } });
		});
	});

	describe("the origin's preset cursor", () => {
		let dir: string;
		let store: Store;

		afterEach(() => {
			store.close();
		});

		const open = (): void => {
			dir = tempDir("jabbu-presets-");
			store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
			store.ensureOrigin(CHANNEL, join(dir, "sessions"));
		};

		test("a thread inherits its channel's preset until it picks its own", () => {
			open();
			expect(effectivePresetName(store, THREAD)).toBeUndefined();
			store.setCursor(presetCursorKey(CHANNEL), "claude");
			expect(presetCursorKey(CHANNEL)).toBe(`${PRESET_CURSOR_PREFIX}${CHANNEL}`);
			expect(effectivePresetName(store, CHANNEL)).toEqual({ name: "claude", inherited: false });
			expect(effectivePresetName(store, THREAD)).toEqual({ name: "claude", inherited: true });
			store.setCursor(presetCursorKey(THREAD), "deep");
			expect(effectivePresetName(store, THREAD)).toEqual({ name: "deep", inherited: false });
		});

		test("resolveOriginPreset answers the block, and nothing for a name the config dropped", () => {
			open();
			expect(resolveOriginPreset(store, PRESETS, CHANNEL)).toBeUndefined();
			store.setCursor(presetCursorKey(CHANNEL), "claude");
			expect(resolveOriginPreset(store, PRESETS, THREAD)).toEqual({
				name: "claude",
				preset: PRESETS.claude as PresetConfig,
				inherited: true,
			});
			store.setCursor(presetCursorKey(CHANNEL), "gone");
			expect(resolveOriginPreset(store, PRESETS, CHANNEL)).toBeUndefined();
			expect(resolveOriginPreset(store, undefined, CHANNEL)).toBeUndefined();
		});

		test("applyOriginPreset stores the pick and drops the origin's own model and thinking", () => {
			open();
			store.setOriginSettings(CHANNEL, { model: "fake/alpha", thinking: "high" });
			applyOriginPreset(store, CHANNEL, { kind: "preset", name: "claude" });
			expect(effectivePresetName(store, CHANNEL)).toEqual({ name: "claude", inherited: false });
			expect(store.getOrigin(CHANNEL)?.model).toBeNull();
			expect(store.getOrigin(CHANNEL)?.thinking).toBeNull();
			applyOriginPreset(store, CHANNEL, { kind: "reset" });
			expect(effectivePresetName(store, CHANNEL)).toBeUndefined();
			// An origin the ledger never saw is no error: the cursor is written all the same.
			expect(() => applyOriginPreset(store, "discord/dm/9", { kind: "preset", name: "deep" })).not.toThrow();
			expect(store.getCursor(presetCursorKey("discord/dm/9"))).toBe("deep");
		});
	});

	describe("matchPresetArg", () => {
		test("takes a name, a label, or a unique fragment of either", () => {
			expect(matchPresetArg(PRESETS, "claude")).toEqual({ kind: "preset", name: "claude" });
			expect(matchPresetArg(PRESETS, "  CLAUDE ")).toEqual({ kind: "preset", name: "claude" });
			expect(matchPresetArg(PRESETS, "Opus + WSL")).toEqual({ kind: "preset", name: "claude" });
			expect(matchPresetArg(PRESETS, "deepseek")).toEqual({ kind: "preset", name: "deep" });
		});

		test("a fragment both presets share is ambiguous, an unknown word is missing", () => {
			expect(matchPresetArg({ ...PRESETS, opus2: { model: "x/y" } }, "opu")).toEqual({
				kind: "ambiguous",
				candidates: ["claude", "opus2"],
			});
			expect(matchPresetArg(PRESETS, "gemini")).toEqual({ kind: "missing" });
			expect(matchPresetArg(PRESETS, "")).toEqual({ kind: "missing" });
		});

		test("every reset word clears the preset", () => {
			for (const word of ["default", "기본", "해제", "reset", "off", "none", "끄기", " Default "]) {
				expect(matchPresetArg(PRESETS, word)).toEqual({ kind: "reset" });
			}
		});
	});

	describe("presetListText", () => {
		let dir: string;
		let store: Store;

		afterEach(() => {
			store.close();
		});

		test("names the preset in force, marks it, and shows each block's settings", () => {
			dir = tempDir("jabbu-presets-list-");
			store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
			store.ensureOrigin(CHANNEL, join(dir, "sessions"));
			store.setCursor(presetCursorKey(CHANNEL), "claude");
			const text = presetListText(PRESETS, store, THREAD);
			expect(text).toContain("현재 프리셋: claude (채널에서 상속)");
			expect(text).toContain("1. claude (Opus + WSL) — anthropic/claude-opus-5-5 · thinking high ◀");
			expect(text).toContain("2. deep — deepseek/deepseek-v4 · thinking low");
			expect(text).toContain("바꾸기:");
			expect(presetListText(PRESETS, store, "discord/dm/9")).toContain("현재 프리셋: 없음");
		});
	});

	describe("presetCommand", () => {
		let dir: string;
		let store: Store;
		let stopped: number;
		let lines: string[];

		const hostOf = (presets: Record<string, PresetConfig> | undefined): MailboxHost =>
			({
				deps: {
					originKey: CHANNEL,
					store,
					presets: () => presets,
					log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
				},
				stopDriver: async () => {
					stopped += 1;
				},
			}) as unknown as MailboxHost;

		afterEach(() => {
			store.close();
		});

		test("lists, switches (stopping the child), and clears", async () => {
			dir = tempDir("jabbu-presets-cmd-");
			store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
			store.ensureOrigin(CHANNEL, join(dir, "sessions"));
			stopped = 0;
			lines = [];

			expect(await presetCommand(hostOf(undefined), "")).toContain("프리셋이 설정되어 있지 않습니다");
			expect(await presetCommand(hostOf(PRESETS), "")).toContain("현재 프리셋: 없음");

			expect(await presetCommand(hostOf(PRESETS), "claude")).toContain("프리셋을 claude (Opus + WSL)(으)로 바꿨습니다");
			expect(store.getCursor(presetCursorKey(CHANNEL))).toBe("claude");
			expect(stopped).toBe(1);
			expect(lines.some((line) => line.includes("preset_set"))).toBe(true);

			expect(await presetCommand(hostOf(PRESETS), "기본")).toContain("프리셋을 해제했습니다");
			expect(store.getCursor(presetCursorKey(CHANNEL))).toBeUndefined();
			expect(stopped).toBe(2);
		});

		test("an unknown or ambiguous name changes nothing", async () => {
			dir = tempDir("jabbu-presets-cmd2-");
			store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
			store.ensureOrigin(CHANNEL, join(dir, "sessions"));
			stopped = 0;
			lines = [];

			expect(await presetCommand(hostOf(PRESETS), "gemini")).toContain("그런 프리셋이 없습니다: gemini");
			expect(await presetCommand(hostOf(PRESETS), "gemini")).toContain("있는 프리셋: claude, deep");
			const ambiguous = await presetCommand(hostOf({ ...PRESETS, opus2: { model: "x/y" } }), "opu");
			expect(ambiguous).toContain("하나로 고를 수 없습니다: opu");
			expect(ambiguous).toContain("claude");
			expect(store.getCursor(presetCursorKey(CHANNEL))).toBeUndefined();
			expect(stopped).toBe(0);
		});
	});

	describe("the omp settings a preset lays over config", () => {
		const config = {
			schemaVersion: 1,
			homeDir: HOME,
			configPath: CONFIG_PATH,
			channels: {},
			ompExecutable: "/usr/local/bin/omp",
			workspaceDir: join(HOME, "workspace"),
			timezone: "Asia/Seoul",
			model: "fake/alpha",
			thinking: "low",
			ompProfile: "banjang",
			ompConfigOverlay: join(HOME, "banjang.omp.yml"),
		} as JabbuConfig;

		test("withPresetConfig overrides what the preset sets and keeps the rest", () => {
			const overlaid = withPresetConfig(config, PRESETS.claude as PresetConfig);
			expect(overlaid.model).toBe("anthropic/claude-opus-5-5");
			expect(overlaid.thinking).toBe("high");
			// Not in the block: config's own profile and overlay stay.
			expect(overlaid.ompProfile).toBe("banjang");
			expect(overlaid.ompConfigOverlay).toBe(join(HOME, "banjang.omp.yml"));
			const profiled = withPresetConfig(config, { ompProfile: "banjang-claude", ompConfigOverlay: "/x/claude.yml" });
			expect(profiled.ompProfile).toBe("banjang-claude");
			expect(profiled.ompConfigOverlay).toBe("/x/claude.yml");
			expect(profiled.model).toBe("fake/alpha");
			expect(config.model).toBe("fake/alpha"); // the config passed in is not mutated
		});

		test("presetOmpModel splits the preset's model and keeps the config's when it sets none", () => {
			expect(presetOmpModel({ model: "anthropic/claude-opus-5-5" }, {})).toEqual({
				provider: "anthropic",
				model: "claude-opus-5-5",
			});
			expect(presetOmpModel({ ompProfile: "x" }, { provider: "fake", model: "alpha" })).toEqual({
				provider: "fake",
				model: "alpha",
			});
			expect(splitModel(undefined)).toEqual({});
			expect(splitModel("local-y")).toEqual({ model: "local-y" });
			expect(splitModel("custom-proxy/gemini-web/gemini-4-neon")).toEqual({
				provider: "custom-proxy",
				model: "gemini-web/gemini-4-neon",
			});
		});
	});

	/** The config the daemon hands a preset: the shape the overlay test above uses, read by the tool and by the driver. */
	const baseConfig = {
		schemaVersion: 1,
		homeDir: HOME,
		configPath: CONFIG_PATH,
		channels: {},
		ompExecutable: "/usr/local/bin/omp",
		workspaceDir: join(HOME, "workspace"),
		timezone: "Asia/Seoul",
		model: "fake/alpha",
		thinking: "low",
		ompProfile: "banjang",
		ompConfigOverlay: join(HOME, "banjang.omp.yml"),
	} as JabbuConfig;

	describe("jabbu_set_preset", () => {
		let dir: string;
		let store: Store;
		let stopped: number[];
		let lines: string[];

		const ctxOf = (presets?: Record<string, PresetConfig>): DaemonContext =>
			({
				options: { config: { ...baseConfig, ...(presets === undefined ? {} : { presets }) } },
				store,
				channels: registryOf(),
				log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
				router: {
					mailbox: () => ({
						stopWhenIdle: async () => {
							stopped[0] = (stopped[0] ?? 0) + 1;
						},
					}),
				},
			}) as unknown as DaemonContext;

		const openStore = (): void => {
			dir = tempDir("jabbu-presets-tool-");
			store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
			store.ensureOrigin(CHANNEL, join(dir, "sessions"));
			stopped = [];
			lines = [];
		};

		afterEach(() => {
			store.close();
		});

		test("no presets block means the child gets no tool", () => {
			openStore();
			expect(buildPresetTool(ctxOf(undefined), CHANNEL)).toEqual([]);
		});

		test("switches, clears, and answers an unknown name without changing the cursor", async () => {
			openStore();
			const [tool] = buildPresetTool(ctxOf(PRESETS), CHANNEL);
			if (tool === undefined) throw new Error("no preset tool");
			expect(tool.name).toBe("jabbu_set_preset");
			const schema = tool.parameters as { required?: string[]; additionalProperties?: boolean };
			expect(schema.required).toContain("preset");
			expect(schema.additionalProperties).toBe(false);

			const signal = new AbortController().signal;
			expect(await tool.execute({ preset: "claude" }, { signal })).toContain("바꿨습니다");
			expect(store.getCursor(presetCursorKey(CHANNEL))).toBe("claude");
			expect(stopped[0]).toBe(1);
			expect(lines.some((line) => line.includes("preset_set"))).toBe(true);

			expect(await tool.execute({ preset: "기본" }, { signal })).toContain("해제");
			expect(store.getCursor(presetCursorKey(CHANNEL))).toBeUndefined();
			expect(stopped[0]).toBe(2);

			expect(await tool.execute({ preset: "gemini" }, { signal })).toContain("그런 프리셋이 없습니다");
			expect(stopped[0]).toBe(2);
			expect(store.getCursor(presetCursorKey(CHANNEL))).toBeUndefined();

			await expect(tool.execute({ preset: "  " }, { signal })).rejects.toThrow();
		});
	});

	describe("jabbu_set_preset after a config reload", () => {
		const signal = new AbortController().signal;
		/** A tool built once; `config` is the live object a reload mutates afterwards. */
		function toolOverLiveConfig(presets: Record<string, PresetConfig> | undefined) {
			const dir = tempDir("jabbu-reload-preset-");
			const store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
			store.ensureOrigin(CHANNEL, join(dir, "sessions"));
			const config: { presets?: Record<string, PresetConfig> } = presets === undefined ? {} : { presets };
			const ctx = {
				options: { config },
				store,
				channels: registryOf(),
				log: createLogger({ sink: () => {}, clock, redact }),
				router: { mailbox: () => ({ stopWhenIdle: async () => {} }) },
			} as unknown as DaemonContext;
			const [tool] = buildPresetTool(ctx, CHANNEL);
			if (tool === undefined) throw new Error("no preset tool");
			return { config, store, tool };
		}

		test("a preset added by a reload is selectable and a removed one is reported as missing", async () => {
			const { config, store, tool } = toolOverLiveConfig({ claude: PRESETS.claude as PresetConfig });
			try {
				expect(await tool.execute({ preset: "codex" }, { signal })).toContain("그런 프리셋이 없습니다");
				config.presets = { ...PRESETS, codex: { label: "Codex" } };
				expect(await tool.execute({ preset: "codex" }, { signal })).toContain("Codex");
				config.presets = { codex: { label: "Codex" } };
				const answer = await tool.execute({ preset: "claude" }, { signal });
				expect(answer).toContain("그런 프리셋이 없습니다");
				expect(answer).toContain("있는 프리셋: codex");
			} finally {
				store.close();
			}
		});

		test("presets removed or emptied by a reload answer instead of throwing", async () => {
			const { config, store, tool } = toolOverLiveConfig(PRESETS);
			try {
				delete config.presets;
				expect(await tool.execute({ preset: "claude" }, { signal })).toBe("설정된 프리셋이 없습니다.");
				config.presets = {};
				expect(await tool.execute({ preset: "claude" }, { signal })).toBe("설정된 프리셋이 없습니다.");
				expect(store.getCursor(presetCursorKey(CHANNEL))).toBeUndefined();
			} finally {
				store.close();
			}
		});
	});

	describe("the child settings a preset lays over config", () => {
		test("a thread opens under its channel's preset and a channel keeps config", () => {
			const config = { ...baseConfig } as JabbuConfig;
			const deps = {
				getConfig: () => config,
				ompModel: { provider: "fake", model: "alpha" },
				presetFor: (origin: string) =>
					origin === THREAD ? { name: "claude", preset: PRESETS.claude as PresetConfig, inherited: true } : undefined,
			} as unknown as BotDriverFactoryDeps;

			const threaded = childSettingsOf(deps, THREAD);
			expect(threaded.config.model).toBe("anthropic/claude-opus-5-5");
			expect(threaded.config.thinking).toBe("high");
			expect(threaded.config.ompProfile).toBe("banjang"); // the preset names none: config's stays
			expect(threaded.ompModel).toEqual({ provider: "anthropic", model: "claude-opus-5-5" });
			expect(threaded.preset?.name).toBe("claude");
			expect(threaded.preset?.inherited).toBe(true);

			const plain = childSettingsOf(deps, CHANNEL);
			expect(plain.config.model).toBe("fake/alpha");
			expect(plain.ompModel).toBe(deps.ompModel);
			expect(plain.preset).toBeUndefined();
			expect(config.model).toBe("fake/alpha"); // the config passed in is not mutated
		});
	});

	describe("!preset through OriginRouter", () => {
		const ORIGIN = CHANNEL;
		let dir: string;
		let sessionsRoot: string;
		let store: Store;
		let drivers: FakeOmpDriver[];
		let driverOptions: FakeOmpDriverOptions;
		let sessionStore: FakeSessionStore;
		let router: OriginRouter;
		let sent: number;

		const msg = (text: string): InboundRecord => {
			const id = `m${++sent}`;
			return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: `t-${id}` };
		};

		const replyIn = (threadRef: string): string =>
			store
				.listDeliveries({ originKey: ORIGIN })
				.filter((d) => d.threadRef === threadRef)
				.map((d) => d.body)
				.join("\n");

		beforeEach(() => {
			dir = tempDir("jabbu-presets-route-");
			sessionsRoot = join(dir, "sessions");
			store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
			store.ensureOrigin(ORIGIN, sessionsRoot);
			drivers = [];
			driverOptions = {};
			sessionStore = new FakeSessionStore();
			sent = 0;
			router = new OriginRouter({
				timezone: "Asia/Seoul",
				store,
				clock,
				sessionsRoot,
				log: createLogger({ sink: () => undefined, clock, redact }),
				statusProvider: () => "status",
				presets: () => PRESETS,
				driverFactory: (_origin, sessionDir) => {
					const driver = new FakeOmpDriver({ ...driverOptions, sessionDir, store: sessionStore });
					drivers.push(driver);
					return driver;
				},
			});
		});

		afterEach(async () => {
			await router.close();
			store.close();
		});

		test("a switch is refused while a turn runs, but the list is not", async () => {
			driverOptions = { holdTurns: true };
			await router.route(msg("long job"));

			const switching = msg("!preset claude");
			await router.route(switching);
			expect(replyIn(switching.threadRef)).toContain("작업 중에는");
			expect(store.getCursor(presetCursorKey(ORIGIN))).toBeUndefined();

			const listing = msg("!preset");
			await router.route(listing);
			expect(replyIn(listing.threadRef)).toContain("현재 프리셋");
		});

		test("an idle switch writes the cursor", async () => {
			await router.route(msg("hello"));
			await router.mailbox(ORIGIN).sweepIdle();

			const switching = msg("!preset claude");
			await router.route(switching);
			expect(replyIn(switching.threadRef)).toContain("바꿨습니다");
			expect(store.getCursor(presetCursorKey(ORIGIN))).toBe("claude");
		});
	});
});

// The channel preset card: the text it shows (`presetBoardText`), which channel an origin's card belongs to, and the
// refresh that keeps one message per channel current (edit on change, post when the card is gone). The `!preset` hook
// and `jabbu_set_preset` are pinned here where they reach the refresh.
describe("preset-board", () => {
	const tempDir = useTempDirs();
	const clock = { now: () => 1_000_000 };
	const CHANNEL = "discord/ch/300000000000000001";
	const THREAD = `${CHANNEL}/t/400000000000000001`;

	const PRESETS: Record<string, PresetConfig> = {
		claude: { label: "Opus + WSL", model: "anthropic/claude-opus-5-5", thinking: "high" },
		deep: { model: "deepseek/deepseek-v4", thinking: "low" },
	};

	let dir: string;
	let store: Store;
	let transport: FakeDiscordTransport;
	let channels: ChannelRegistry;
	let lines: string[];

	const open = (): void => {
		dir = tempDir("jabbu-preset-board-");
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		transport = new FakeDiscordTransport();
		channels = registryOf(new DiscordChannel(transport, { ownerUserId: OWNER }));
		lines = [];
	};

	beforeEach(() => {
		open();
	});

	afterEach(() => {
		store.close();
	});

	const ctxOf = (presets: Record<string, PresetConfig> | undefined): DaemonContext =>
		({
			options: { config: { presets } },
			store,
			channels,
			log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
			router: {
				mailbox: () => ({ stopWhenIdle: async () => {} }),
			},
		}) as unknown as DaemonContext;

	const posted = (): string[] =>
		transport.calls.flatMap((call) => (call.method === "createMessage" ? [call.content ?? ""] : []));
	const edited = (): string[] =>
		transport.calls.flatMap((call) => (call.method === "editMessage" ? [call.content ?? ""] : []));
	const pinned = (): Array<{ channelId: string; messageId: string }> =>
		transport.calls.flatMap((call) =>
			call.method === "pinMessage" ? [{ channelId: call.channelId, messageId: call.messageId }] : [],
		);

	describe("boardChannelOf", () => {
		test("a thread's card is its parent channel's; a monitor owns none", () => {
			expect(boardChannelOf(CHANNEL)).toEqual({ conversationId: "300000000000000001", originKey: CHANNEL });
			expect(boardChannelOf(THREAD)).toEqual({ conversationId: "300000000000000001", originKey: CHANNEL });
			expect(boardChannelOf("monitor:morning")).toBeUndefined();
			expect(presetBoardCursorKey("300000000000000001")).toBe(`${PRESET_BOARD_CURSOR_PREFIX}300000000000000001`);
		});
	});

	describe("presetBoardText", () => {
		test("no configured preset means no card", () => {
			expect(presetBoardText(undefined, store, { conversationId: "1", originKey: CHANNEL })).toBeUndefined();
			expect(presetBoardText({}, store, { conversationId: "1", originKey: CHANNEL })).toBeUndefined();
		});

		test("shows the preset in force with its settings, the list marked, and the thread note", () => {
			store.setCursor(presetCursorKey(CHANNEL), "claude");
			const text = presetBoardText(PRESETS, store, { conversationId: "300000000000000001", originKey: CHANNEL }) ?? "";
			expect(text).toContain("현재 프리셋: claude (Opus + WSL) — anthropic/claude-opus-5-5 · thinking high");
			expect(text).toContain("1. claude (Opus + WSL) — anthropic/claude-opus-5-5 · thinking high ◀");
			expect(text).toContain("2. deep — deepseek/deepseek-v4 · thinking low");
			expect(text).toContain("바꾸기:");
			expect(text).toContain("스레드에서 따로 바꾼 프리셋은 그 스레드에서 `!preset`으로 확인합니다.");
			expect(text).not.toContain("📌");
		});

		test("with no preset selected it says so, and still lists them without a mark", () => {
			const text = presetBoardText(PRESETS, store, { conversationId: "300000000000000001", originKey: CHANNEL }) ?? "";
			expect(text).toContain("현재 프리셋: 없음 (config 기본 설정)");
			expect(text).not.toContain("◀");
		});

		test("a thread's card reads the channel's preset it inherits", () => {
			store.setCursor(presetCursorKey(CHANNEL), "deep");
			store.setCursor(presetCursorKey(THREAD), "claude");
			const channel = boardChannelOf(THREAD);
			if (channel === undefined) throw new Error("no channel for the thread origin");
			const text = presetBoardText(PRESETS, store, channel) ?? "";
			expect(text).toContain("현재 프리셋: deep — deepseek/deepseek-v4 · thinking low");
			expect(text).toContain("deepseek/deepseek-v4 · thinking low ◀");
		});
	});

	describe("refreshPresetBoard", () => {
		test("posts one card and remembers it, then edits the same message", async () => {
			store.setCursor(presetCursorKey(CHANNEL), "claude");
			await refreshPresetBoard(ctxOf(PRESETS), CHANNEL);
			expect(posted()).toHaveLength(1);
			expect(posted()[0] ?? "").toContain("현재 프리셋: claude (Opus + WSL)");
			expect(posted()[0] ?? "").not.toContain(PRESET_BOARD_PIN_LINE);
			const cursor = store.getCursor(presetBoardCursorKey("300000000000000001"));
			expect(cursor).toBeDefined();
			expect(pinned()).toEqual([{ channelId: "300000000000000001", messageId: cursor ?? "" }]);

			store.setCursor(presetCursorKey(CHANNEL), "deep");
			await refreshPresetBoard(ctxOf(PRESETS), THREAD);
			expect(posted()).toHaveLength(1);
			expect(edited()).toHaveLength(1);
			expect(edited()[0] ?? "").toContain("현재 프리셋: deep — deepseek/deepseek-v4 · thinking low");
			expect(edited()[0] ?? "").not.toContain("📌");
			expect(pinned()).toHaveLength(1); // an edit never pins again
			expect(store.getCursor(presetBoardCursorKey("300000000000000001"))).toBe(cursor);
		});

		test("a card Discord refuses to edit for good is forgotten and posted again", async () => {
			await refreshPresetBoard(ctxOf(PRESETS), CHANNEL);
			const first = store.getCursor(presetBoardCursorKey("300000000000000001")) ?? "";
			transport.failNext.editMessage = [new DiscordCallError("definitive", "unknown message", 404, 10008)];
			await refreshPresetBoard(ctxOf(PRESETS), CHANNEL);
			expect(posted()).toHaveLength(2);
			const second = store.getCursor(presetBoardCursorKey("300000000000000001"));
			expect(second).not.toBe(first);
			expect(posted()[1] ?? "").not.toContain(PRESET_BOARD_PIN_LINE);
			expect(pinned()).toHaveLength(2);
		});

		test("a pin Discord refuses warns and falls back to the manual-pin line", async () => {
			transport.failNext.pinMessage = [new DiscordCallError("definitive", "missing permissions", 403, 50013)];
			await refreshPresetBoard(ctxOf(PRESETS), CHANNEL);
			expect(posted()).toHaveLength(1);
			expect(posted()[0] ?? "").not.toContain(PRESET_BOARD_PIN_LINE);
			expect(pinned()).toHaveLength(1);
			expect(edited()[0] ?? "").toContain(PRESET_BOARD_PIN_LINE);
			expect(lines.some((line) => line.includes("preset_board_pin_failed"))).toBe(true);
			expect(store.getCursor(presetBoardCursorKey("300000000000000001"))).toBeDefined();
		});

		test("a port that cannot pin posts the manual-pin line itself", async () => {
			const inner = new DiscordChannel(transport, { ownerUserId: OWNER });
			// A platform without `pin`: the card has to ask for the manual pin instead.
			channels = registryOf({
				platform: inner.platform,
				post: (target, msg) => inner.post(target, msg),
				edit: (ref, msg) => inner.edit(ref, msg),
				react: (ref, name, on) => inner.react(ref, name, on),
				uploadFile: (target, file) => inner.uploadFile(target, file),
				permalink: (ref) => inner.permalink(ref),
				mentionUser: (userId) => inner.mentionUser(userId),
			});
			await refreshPresetBoard(ctxOf(PRESETS), CHANNEL);
			expect(posted()).toHaveLength(1);
			expect(posted()[0] ?? "").toContain(PRESET_BOARD_PIN_LINE);
			expect(pinned()).toHaveLength(0);
		});

		test("a transient edit failure keeps the card and its id, and only warns", async () => {
			await refreshPresetBoard(ctxOf(PRESETS), CHANNEL);
			const first = store.getCursor(presetBoardCursorKey("300000000000000001")) ?? "";
			transport.failNext.editMessage = [new DiscordCallError("ambiguous", "timeout")];
			await refreshPresetBoard(ctxOf(PRESETS), CHANNEL);
			expect(posted()).toHaveLength(1);
			expect(edited()).toHaveLength(1);
			expect(store.getCursor(presetBoardCursorKey("300000000000000001"))).toBe(first);
			expect(lines.some((line) => line.includes("preset_board_edit_failed"))).toBe(true);
		});

		test("two quick refreshes share the one card instead of posting twice", async () => {
			await Promise.all([refreshPresetBoard(ctxOf(PRESETS), CHANNEL), refreshPresetBoard(ctxOf(PRESETS), CHANNEL)]);
			expect(posted()).toHaveLength(1);
			expect(edited()).toHaveLength(1);
		});

		test("no preset, no chat origin, or no route reaches nothing", async () => {
			await refreshPresetBoard(ctxOf(undefined), CHANNEL);
			await refreshPresetBoard(ctxOf(PRESETS), "monitor:morning");
			await refreshPresetBoard(ctxOf(PRESETS), "web/ch/w_abcdefgh");
			expect(transport.calls.filter((call) => call.method !== "getChannel")).toHaveLength(0);
			expect(lines.some((line) => line.includes("preset_board_unroutable"))).toBe(true);
		});
	});

	describe("the !preset hook", () => {
		const hostOf = (applied: string[]): MailboxHost =>
			({
				deps: {
					originKey: CHANNEL,
					store,
					presets: () => PRESETS,
					log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
					onPresetApplied: (originKey: string) => {
						applied.push(originKey);
					},
				},
				stopDriver: async () => {},
			}) as unknown as MailboxHost;

		test("fires on a listing and on a switch, not on an unknown name", async () => {
			const applied: string[] = [];
			const host = hostOf(applied);
			await presetCommand(host, "");
			expect(applied).toEqual([CHANNEL]);
			await presetCommand(host, "claude");
			expect(applied).toEqual([CHANNEL, CHANNEL]);
			await presetCommand(host, "없는이름");
			expect(applied).toEqual([CHANNEL, CHANNEL]);
		});
	});

	describe("jabbu_set_preset keeps the card current", () => {
		test("a switch posts the card once and edits it on the next switch", async () => {
			const [tool] = buildPresetTool(ctxOf(PRESETS), CHANNEL);
			if (tool === undefined) throw new Error("no preset tool");
			const context = { signal: new AbortController().signal };
			await tool.execute({ preset: "claude" }, context);
			expect(posted()).toHaveLength(1);
			expect(posted()[0] ?? "").toContain("현재 프리셋: claude (Opus + WSL)");
			await tool.execute({ preset: "deep" }, context);
			expect(posted()).toHaveLength(1);
			expect(edited()).toHaveLength(1);
			expect(edited()[0] ?? "").toContain("현재 프리셋: deep");
		});
	});
});
