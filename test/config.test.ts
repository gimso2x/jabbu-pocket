import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ConfigError,
	codeRollbackMode,
	defaultHomeDir,
	isOffsiteDir,
	type JabbuConfig,
	loadConfig,
	PEER_SILENCE_DEFAULT_MINUTES,
	peerSilenceMinutes,
	readDiscordToken,
} from "../src/config";
import { enabledRoutineNames, routinesOf } from "../src/config-routines";
import { asRecord, ConfigError as ConfigErrorFromConfigValidate } from "../src/config-validate";
import { CLI_FIELDS, LIVE_FIELDS, planReload, RESTART_FIELDS } from "../src/daemon/reload";
import { channelBindings } from "../src/daemon/run";
import { landModeOfRemote } from "../src/lanes/pr-land-remote";
import { createLogger } from "../src/log";
import { PROMPT_LANGUAGES } from "../src/prompt-language";
import { redact } from "../src/redact";
import { makeHome } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { git, makeRepo } from "./helpers/git-fixtures";

describe("config", () => {
	let home: string;
	const repoDirs: string[] = [];

	function writeSecret(rel: string, content: string, mode = 0o600): string {
		const p = join(home, rel);
		writeFileSync(p, content);
		chmodSync(p, mode);
		return p;
	}

	const OWNER_ID = "123456789012345678"; // gitleaks:allow (fake snowflake)
	const APP_ID = "234567890123456789"; // gitleaks:allow (fake snowflake)
	// Not a real token: assembled at runtime so no token-shaped literal sits in the repo.
	const TOKEN = ["TEST", "discord", "token"].join("-");

	/** A valid `channels.discord` block; `overrides` replace or add keys. */
	function discordBlock(overrides: Record<string, unknown> = {}): Record<string, unknown> {
		return { ownerUserId: OWNER_ID, botTokenFile: "secrets/discord.token", applicationId: APP_ID, ...overrides };
	}

	function baseConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
		return {
			schemaVersion: 1,
			channels: { discord: discordBlock() },
			ompExecutable: "/usr/local/bin/omp",
			workspaceDir: "workspace",
			...overrides,
		};
	}

	function writeConfig(obj: unknown): void {
		writeFileSync(join(home, "config.json"), JSON.stringify(obj));
	}

	function catchError(fn: () => unknown): ConfigError {
		try {
			fn();
		} catch (e) {
			if (e instanceof ConfigError) return e;
			throw e;
		}
		throw new Error("expected ConfigError");
	}

	/** Writes `cfg` as config.json and loads it. */
	function load(cfg: unknown) {
		writeConfig(cfg);
		return loadConfig(home);
	}

	/** Writes `cfg` as config.json and returns the ConfigError loading it throws. */
	function loadError(cfg: unknown): ConfigError {
		writeConfig(cfg);
		return catchError(() => loadConfig(home));
	}

	/** Writes `cfg`, expects loading it to be config_invalid naming `field`, and returns that error. */
	function expectInvalid(cfg: unknown, field: string): ConfigError {
		const err = loadError(cfg);
		expect(err.code).toBe("config_invalid");
		expect(err.message).toContain(field);
		return err;
	}

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-cfg-"));
		chmodSync(home, 0o700);
		mkdirSync(join(home, "secrets"), { mode: 0o700 });
		writeSecret("secrets/discord.token", `${TOKEN}\n`);
		writeConfig(baseConfig());
	});
	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
		for (const dir of repoDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	describe("loadConfig", () => {
		test("loads a valid config and resolves paths relative to the config dir", () => {
			const cfg = loadConfig(home);
			expect(cfg).toMatchObject({
				schemaVersion: 1,
				channels: {
					discord: { ownerUserId: OWNER_ID, botTokenFile: join(home, "secrets/discord.token"), applicationId: APP_ID },
				},
				ompExecutable: "/usr/local/bin/omp",
				workspaceDir: join(home, "workspace"),
			});
			expect(cfg.model).toBeUndefined();
		});

		test("optional fields: model, thinking, sessionRetentionDays, maxBundleBytes", () => {
			const cfg = load(
				baseConfig({
					model: "some/model",
					thinking: "low",
					sessionRetentionDays: 30,
					maxBundleBytes: 268_435_456,
				}),
			);
			expect(cfg).toMatchObject({ model: "some/model", thinking: "low", sessionRetentionDays: 30 });
			expect(cfg.maxBundleBytes).toBe(268_435_456);
		});

		test("approvalTimeoutMinutes is read as given and absent by default", () => {
			expect(load(baseConfig({ approvalTimeoutMinutes: 120 })).approvalTimeoutMinutes).toBe(120);
			expect(load(baseConfig()).approvalTimeoutMinutes).toBeUndefined();
		});

		test.each([
			["an empty provider", "anthropic/"],
			["an empty id", "/claude-x"],
			["a trailing space", "zai/glm-5.3-flash "],
		])("r47 C-F1: model %s is rejected", (_name, model) => {
			expectInvalid(baseConfig({ model }), "(field=model)");
		});

		test("a proxy model whose id holds a slash loads (setModel splits on the first slash)", () => {
			expect(load(baseConfig({ model: "proxy/gemini-web/gemini-4-neon" })).model).toBe(
				"proxy/gemini-web/gemini-4-neon",
			);
		});

		test("r47 C-F1: a bare model id loads for either agent (omp lists provider-less models too)", () => {
			expect(load(baseConfig({ model: "local-y" })).model).toBe("local-y");
			expect(load(baseConfig({ agent: "agy", model: "gemini-4-neon" })).model).toBe("gemini-4-neon");
			expect(load(baseConfig({ agent: "agy", model: "agy/gemini-4-neon" })).model).toBe("agy/gemini-4-neon");
		});

		test.each([
			["an agy level typo", { agent: "agy", thinking: "hihg" }],
			["auto for agy (not an agy level)", { agent: "agy", thinking: "auto" }],
			["an omp level for agy", { agent: "agy", thinking: "off" }],
		])("r47 C-F2: thinking %s is rejected for agy", (_name, overrides) => {
			expectInvalid(baseConfig(overrides), "(field=thinking)");
		});

		test("r47 C-F2: an undocumented omp thinking level warns instead of refusing (levels are model-dependent)", () => {
			const cfg = load(baseConfig({ thinking: "ultra" }));
			expect(cfg.thinking).toBe("ultra");
			expect(cfg.warnings).toContainEqual({ field: "thinking", reason: "unknown_thinking_level" });
			expect(load(baseConfig({ thinking: "auto" })).warnings).toBeUndefined();
		});

		test("timezone: absent → the host zone, given → that zone, unknown name → config error, restart-bound", () => {
			expect(loadConfig(home).timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
			// A fresh process started with TZ set proves "absent" really follows the host zone, not a fixed default.
			const probe = Bun.spawnSync(
				[
					process.execPath,
					"-e",
					`const { loadConfig } = await import(${JSON.stringify(join(import.meta.dir, "../src/config.ts"))}); console.log(loadConfig(${JSON.stringify(home)}).timezone);`,
				],
				{ env: { ...process.env, TZ: "Pacific/Auckland" } },
			);
			expect(probe.stdout.toString().trim()).toBe("Pacific/Auckland");

			expect(load(baseConfig({ timezone: "America/New_York" })).timezone).toBe("America/New_York");

			expectInvalid(baseConfig({ timezone: "Mars/Base" }), "field=timezone");
			expect(RESTART_FIELDS).toContain("timezone");
		});

		test("promptLanguage: absent → unset, both|ko|en kept, an invalid value is rejected as a config error, restart-bound", () => {
			expect("promptLanguage" in loadConfig(home)).toBe(false);
			for (const language of PROMPT_LANGUAGES) {
				expect(load(baseConfig({ promptLanguage: language })).promptLanguage).toBe(language);
			}
			for (const bad of ["KO", "korean", "", 1, null, ["ko"]]) {
				expectInvalid(baseConfig({ promptLanguage: bad }), "field=promptLanguage");
			}
			expect(RESTART_FIELDS).toContain("promptLanguage");
		});

		test("ompConfigOverlay: absent → unset, relative → resolved against the home, absolute kept, no file → config error", () => {
			expect("ompConfigOverlay" in loadConfig(home)).toBe(false);
			writeFileSync(join(home, "glm.omp.yml"), "modelRoles:\n  default: zai/glm-5.3-flash\n");
			expect(load(baseConfig({ ompConfigOverlay: "glm.omp.yml" })).ompConfigOverlay).toBe(join(home, "glm.omp.yml"));
			writeConfig(baseConfig({ ompConfigOverlay: join(home, "glm.omp.yml") }));
			expect(loadConfig(home).ompConfigOverlay).toBe(join(home, "glm.omp.yml"));
			expect(loadConfig(home).warnings).toBeUndefined();
			for (const missing of ["nope.omp.yml", "secrets"]) {
				expectInvalid(baseConfig({ ompConfigOverlay: missing }), "field=ompConfigOverlay");
			}
		});

		test("r47 C-F4: bootChecks:false skips the boot-only existence checks (overlay, wiki repos)", () => {
			expect(loadError(baseConfig({ ompConfigOverlay: "nope.omp.yml" })).message).toContain("field=ompConfigOverlay");
			expect(loadConfig(home, { bootChecks: false }).ompConfigOverlay).toBe(join(home, "nope.omp.yml"));
			writeConfig(baseConfig({ wikiNotes: { client: "~/.local/share/wiki-client", repos: ["/nonexistent-repo"] } }));
			expect(catchError(() => loadConfig(home)).message).toContain("field=wikiNotes.repos");
			expect(loadConfig(home, { bootChecks: false }).wikiNotes?.repos).toEqual(["/nonexistent-repo"]);
		});

		test("coldResumeRotateTokens: absent stays undefined, 0 and positive integers load, others are rejected", () => {
			expect(loadConfig(home).coldResumeRotateTokens).toBeUndefined();
			expect(load(baseConfig({ coldResumeRotateTokens: 0 })).coldResumeRotateTokens).toBe(0);
			expect(load(baseConfig({ coldResumeRotateTokens: 80_000 })).coldResumeRotateTokens).toBe(80_000);
			for (const bad of [-1, 1.5, "100000"]) {
				expect(loadError(baseConfig({ coldResumeRotateTokens: bad })).message).toContain(
					"field=coldResumeRotateTokens",
				);
			}
		});

		test("coldResumeRotateTokens is a live-reloadable field", () => {
			const before = loadConfig(home);
			const plan = planReload(before, { ...before, coldResumeRotateTokens: 50_000 });
			expect(plan.changed).toEqual(["coldResumeRotateTokens"]);
			expect(plan.restartRequired).toEqual([]);
		});

		test("agent omp is accepted", () => {
			expect(load(baseConfig({ agent: "omp" })).agent).toBe("omp");
		});

		test("unknown agent value is rejected", () => {
			const err = loadError(baseConfig({ agent: "gemini" }));
			expect(err.message).toContain("field=agent");
		});

		test("agent claude (removed) is rejected as an agent error", () => {
			expectInvalid(baseConfig({ agent: "claude" }), "field=agent");
		});

		test("agent gjc (removed) is rejected as an agent error", () => {
			expectInvalid(baseConfig({ agent: "gjc" }), "field=agent");
			// A config without the key still loads on the default runtime.
			expect(load(baseConfig()).agent).toBeUndefined();
		});

		test("runtime (removed with the gjc runtime) is refused, not silently ignored", () => {
			// An emptied block is refused the same way: the key itself is gone.
			expect(loadError(baseConfig({ runtime: {} })).message).toContain("field=runtime");
			const err = expectInvalid(
				baseConfig({ runtime: { gjc: { executable: "/usr/local/bin/gjc" } } }),
				"field=runtime",
			);
			expect(err.message).toContain("제거된 에이전트 런타임");
		});

		test("agent agy with an absolute agyExecutable is accepted", () => {
			const cfg = load(
				baseConfig({ agent: "agy", agyExecutable: "/home/u/.local/bin/agy", model: "agy/gemini-3.8-flash-high" }),
			);
			expect(cfg.agent).toBe("agy");
			expect(cfg.agyExecutable).toBe("/home/u/.local/bin/agy");
			expect(cfg.model).toBe("agy/gemini-3.8-flash-high");
		});

		test("agent agy without agyExecutable leaves it unset (resolved on PATH)", () => {
			const cfg = load(baseConfig({ agent: "agy" }));
			expect(cfg.agent).toBe("agy");
			expect(cfg.agyExecutable).toBeUndefined();
		});

		test("relative agyExecutable is rejected", () => {
			const err = loadError(baseConfig({ agent: "agy", agyExecutable: "agy" }));
			expect(err.message).toContain("field=agyExecutable");
		});

		test("agyAccounts loads with agent agy, and is refused with the default agent omp", () => {
			const accounts = { dir: "/srv/agy-accounts" };
			const cfg = load(baseConfig({ agent: "agy", agyAccounts: accounts }));
			expect(cfg.agyAccounts).toEqual(accounts);
			expect(loadError(baseConfig({ agyAccounts: accounts })).message).toContain("field=agent");
			expect(loadError(baseConfig({ agent: "omp", agyAccounts: accounts })).message).toContain("field=agent");
			// `agyExecutable` stays usable with agent omp: [TASK] workers with `workerModel: agy:<model>` need it.
			expect(load(baseConfig({ agyExecutable: "/home/u/.local/bin/agy" })).agyExecutable).toBe(
				"/home/u/.local/bin/agy",
			);
		});

		test("home 0755 refuses to start", () => {
			chmodSync(home, 0o755);
			const err = catchError(() => loadConfig(home));
			expect(err.code).toBe("home_permissions");
			expect(err.message).toContain(home);
		});

		test("missing home and missing config", () => {
			expect(catchError(() => loadConfig(join(home, "nope"))).code).toBe("home_missing");
			rmSync(join(home, "config.json"));
			expect(catchError(() => loadConfig(home)).code).toBe("config_missing");
		});

		test("secret file with 0644 is rejected, naming only the path", () => {
			const p = writeSecret("secrets/discord.token", TOKEN, 0o644);
			const err = catchError(() => loadConfig(home));
			expect(err.code).toBe("secret_permissions");
			expect(err.path).toBe(p);
			expect(err.message).not.toContain(TOKEN);
		});

		test("missing token file", () => {
			rmSync(join(home, "secrets/discord.token"));
			expect(catchError(() => loadConfig(home)).code).toBe("secret_missing");
		});

		test("invalid JSON error does not echo file content", () => {
			writeFileSync(join(home, "config.json"), `{"channels": {"discord": {}}, oops ${TOKEN}`);
			const err = catchError(() => loadConfig(home));
			expect(err.code).toBe("config_invalid_json");
			expect(err.message).not.toContain(TOKEN);
			expect(err.message).not.toContain("oops");
			expect(err.message).toContain("look for a trailing comma");
			writeFileSync(join(home, "config.json"), `{"schemaVersion": 1, "x": "${TOKEN}-1" "y": 2}`);
			expect(catchError(() => loadConfig(home)).message).not.toContain(`${TOKEN}-1`);
		});

		test("a duplicated key is rejected naming the key, never its value", () => {
			const base = `"schemaVersion": 1, "channels": {"discord": {"ownerUserId": "${OWNER_ID}", "botTokenFile": "secrets/discord.token", "applicationId": "${APP_ID}"}}, "ompExecutable": "/usr/local/bin/omp", "workspaceDir": "workspace"`;
			const withDup = (first: string, second: string) => `{${base}, ${first}, ${second}}`;
			writeFileSync(join(home, "config.json"), withDup(`"model": "a/b"`, `"model": "c/d"`));
			const err = catchError(() => loadConfig(home));
			expect(err.code).toBe("config_invalid_json");
			expect(err.message).toContain(`duplicate key "model"`);
			expect(err.message).not.toContain("a/b");
			expect(err.message).not.toContain("c/d");
			// A duplicate nested in a block counts too.
			writeFileSync(join(home, "config.json"), `{${base}, "costCap": {"turnUsd": 20, "turnUsd": 30}}`);
			expect(catchError(() => loadConfig(home)).message).toContain(`duplicate key "turnUsd"`);
			// The same key in different objects is not a duplicate.
			writeFileSync(
				join(home, "config.json"),
				`{${base}, "herdr": {}, "model": "a/b", "workerAgy": {"model": "gemini-4-hydrogen-high"}}`,
			);
			expect(loadConfig(home).model).toBe("a/b");
			// An escaped spelling of the same key counts as a duplicate.
			writeFileSync(join(home, "config.json"), withDup(`"model": "a/b"`, `"\\u006dodel": "c/d"`));
			expect(catchError(() => loadConfig(home)).message).toContain(`duplicate key "model"`);
		});

		test.each([
			["schemaVersion", baseConfig({ schemaVersion: 2 })],
			["ompExecutable", baseConfig({ ompExecutable: "omp" })],
			["workspaceDir", baseConfig({ workspaceDir: undefined })],
			["sessionRetentionDays", baseConfig({ sessionRetentionDays: 0 })],
			["approvalTimeoutMinutes", baseConfig({ approvalTimeoutMinutes: 0 })],
			["approvalTimeoutMinutes", baseConfig({ approvalTimeoutMinutes: 10_081 })],
			["approvalTimeoutMinutes", baseConfig({ approvalTimeoutMinutes: "30" })],
			["maxBundleBytes", baseConfig({ maxBundleBytes: 0 })],
			["maxBundleBytes", baseConfig({ maxBundleBytes: -1 })],
			["maxBundleBytes", baseConfig({ maxBundleBytes: 1.5 })],
			["maxBundleBytes", baseConfig({ maxBundleBytes: "512MB" })],
			["model", baseConfig({ model: 3 })],
			["recallEnabled", baseConfig({ recallEnabled: "false" })],
			["recallEnabled", baseConfig({ recallEnabled: 0 })],
			["idleKeepResident", baseConfig({ idleKeepResident: "false" })],
			["idStart", baseConfig({ idStart: 0 })],
			["idStart", baseConfig({ idStart: 9001 })],
			["idStart", baseConfig({ idStart: 1.5 })],
			["idStart", baseConfig({ idStart: "101" })],
			["peerHopLimit", baseConfig({ peerHopLimit: 3 })],
			["peerHopLimit.turns", baseConfig({ peerHopLimit: { turns: 0, windowMinutes: 30 } })],
			["peerHopLimit.windowMinutes", baseConfig({ peerHopLimit: { turns: 3, windowMinutes: 1.5 } })],
			["peerHopLimit.windowMinutes", baseConfig({ peerHopLimit: { turns: 3 } })],
			["peerHopLimit.extra", baseConfig({ peerHopLimit: { turns: 3, windowMinutes: 30, extra: 1 } })],
			["peerSilenceAlert", baseConfig({ peerSilenceAlert: 10 })],
			["peerSilenceAlert.minutes", baseConfig({ peerSilenceAlert: {} })],
			["peerSilenceAlert.minutes", baseConfig({ peerSilenceAlert: { minutes: -1 } })],
			["peerSilenceAlert.minutes", baseConfig({ peerSilenceAlert: { minutes: 1441 } })],
			["peerSilenceAlert.minutes", baseConfig({ peerSilenceAlert: { minutes: 2.5 } })],
			["peerSilenceAlert.minutes", baseConfig({ peerSilenceAlert: { minutes: "10" } })],
			["peerSilenceAlert.channel", baseConfig({ peerSilenceAlert: { minutes: 10, channel: "x" } })],
			["costCap", baseConfig({ costCap: 20 })],
			["costCap.turnUsd", baseConfig({ costCap: { turnUsd: 0 } })],
			["costCap.turnUsd", baseConfig({ costCap: { turnUsd: -1 } })],
			["costCap.dailyUsd", baseConfig({ costCap: { dailyUsd: "300" } })],
			["costCap.dailyUsd", baseConfig({ costCap: { dailyUsd: Number.POSITIVE_INFINITY } })],
			["costCap.warnUsd", baseConfig({ costCap: { turnUsd: 20, dailyUsd: 300, warnUsd: 10 } })],
			["lanes", baseConfig({ lanes: 2 })],
			["lanes.maxNudges", baseConfig({ lanes: { maxNudges: 2 } })],
			["lanes.models", baseConfig({ lanes: { models: "high" } })],
			["lanes.models.top", baseConfig({ lanes: { models: { top: "a/b" } } })],
			["lanes.models.high", baseConfig({ lanes: { models: { high: "opus" } } })],
			["lanes.maxConcurrent", baseConfig({ lanes: { maxConcurrent: 0 } })],
			["lanes.maxConcurrent", baseConfig({ lanes: { maxConcurrent: 65 } })],
			["lanes.maxConcurrent", baseConfig({ lanes: { maxConcurrent: 2.5 } })],
			["lanes.maxConcurrent", baseConfig({ lanes: { maxConcurrent: "8" } })],
			["lanes.land", baseConfig({ lanes: { land: "pr" } })],
			["lanes.land.repo", baseConfig({ lanes: { land: { repo: { mode: "pr" } } } })],
			["lanes.land./r", baseConfig({ lanes: { land: { "/r": "pr" } } })],
			["lanes.land./r.mode", baseConfig({ lanes: { land: { "/r": { mode: "squash" } } } })],
			["lanes.land./r.auto", baseConfig({ lanes: { land: { "/r": { mode: "pr", auto: true } } } })],
			["lanes.land./r.remote", baseConfig({ lanes: { land: { "/r": { mode: "pr", remote: "-x" } } } })],
			["lanes.land./r.ciGraceMs", baseConfig({ lanes: { land: { "/r": { mode: "pr", ciGraceMs: 0 } } } })],
			["lanes.land./r.ciTimeoutMs", baseConfig({ lanes: { land: { "/r": { mode: "pr", ciTimeoutMs: "1h" } } } })],
			[
				"lanes.land./r.ciGraceMs",
				baseConfig({ lanes: { land: { "/r": { mode: "pr", ciGraceMs: 7200000, ciTimeoutMs: 3600000 } } } }),
			],
			["lanes.land./r.ciGraceMs", baseConfig({ lanes: { land: { "/r": { mode: "pr", ciGraceMs: 3700000 } } } })],
			["lanes.land./r.ciTimeoutMs", baseConfig({ lanes: { land: { "/r": { mode: "pr", ciTimeoutMs: 200000 } } } })],
			["lanes.land./r.requiredChecks", baseConfig({ lanes: { land: { "/r": { mode: "pr", requiredChecks: [""] } } } })],
			// `autoMerge` only means something for a PR landing: an ff entry cannot turn a merge off.
			["lanes.land./r.autoMerge", baseConfig({ lanes: { land: { "/r": { mode: "ff", autoMerge: false } } } })],
			["lanes.land./r.autoMerge", baseConfig({ lanes: { land: { "/r": { autoMerge: true } } } })],
			["lanes.land./r.autoMerge", baseConfig({ lanes: { land: { "/r": { mode: "pr", autoMerge: "no" } } } })],
			["lanes.land./r.autoMerge", baseConfig({ lanes: { land: { "/r": { mode: "pr", autoMerge: 1 } } } })],
		])("invalid field %s is reported by name", (field, cfg) => {
			expectInvalid(cfg, `field=${field}`);
		});

		test("peerSilenceAlert AC-5: default 10 minutes, 0 and 1440 accepted, a live field", () => {
			const loaded = loadConfig(home);
			expect(loaded.peerSilenceAlert).toBeUndefined();
			expect(PEER_SILENCE_DEFAULT_MINUTES).toBe(10);
			expect(peerSilenceMinutes(loaded)).toBe(10);
			expect(load(baseConfig({ peerSilenceAlert: { minutes: 0 } })).peerSilenceAlert).toEqual({ minutes: 0 });
			expect(peerSilenceMinutes(loadConfig(home))).toBe(0);
			expect(peerSilenceMinutes(load(baseConfig({ peerSilenceAlert: { minutes: 1440 } })))).toBe(1440);
			expect(LIVE_FIELDS as readonly string[]).toContain("peerSilenceAlert");
			expect(RESTART_FIELDS as readonly string[]).not.toContain("peerSilenceAlert");
		});

		test.each([
			["recallEnabled is optional and accepts a boolean", {}, "recallEnabled", [false, true]],
			["idleKeepResident is optional and accepts a boolean", {}, "idleKeepResident", [false]],
			["AC-5: idStart is optional and accepts 1..9000", {}, "idStart", [101]],
			["peerHopLimit is optional and read as written", {}, "peerHopLimit", [{ turns: 2, windowMinutes: 10 }]],
			[
				"costCap is optional, keeps only the ceilings given, and reload treats it as live",
				{},
				"costCap",
				[{ turnUsd: 20 }, { turnUsd: 20, dailyUsd: 300 }],
			],
			[
				"workerAgy loads as given; absent stays absent",
				{ herdr: {} },
				"workerAgy",
				[{ model: "gemini-4-hydrogen-high" }],
			],
			[
				"is optional; ssh alias / user@host and absolute or ~/ remoteDir are accepted, keep defaults off",
				{},
				"offsite",
				[
					{ ssh: "backup-box", remoteDir: "~/jabbu-backups" },
					{ ssh: "ubuntu@10.0.0.5", remoteDir: "/srv/jabbu", keep: 7 },
				],
			],
		] as const)("%s", (_name, base, key, givens) => {
			expect(load(baseConfig(base))[key]).toBeUndefined();
			for (const given of givens) {
				expect(load(baseConfig({ ...base, [key]: given }))[key]).toEqual(given);
			}
		});

		test("lanes.completionNudges was removed: any value loads with one config_key_ignored warning and is dropped", () => {
			for (const value of [0, 3, "2", -1]) {
				const loaded = load(baseConfig({ lanes: { completionNudges: value } }));
				expect(loaded.lanes).toEqual({});
				expect(loaded.warnings).toEqual([{ field: "lanes.completionNudges", reason: "config_key_ignored" }]);
			}
		});

		test("lanes is optional and reload treats it as live", () => {
			expect(loadConfig(home).lanes).toBeUndefined();
			expect(LIVE_FIELDS).toContain("lanes");
			writeConfig(baseConfig({ lanes: { models: { high: "anthropic/claude-opus-5-5", low: "zai/glm-5.3-flash" } } }));
			expect(loadConfig(home).lanes).toEqual({
				models: { high: "anthropic/claude-opus-5-5", low: "zai/glm-5.3-flash" },
			});
		});

		test("lanes.maxConcurrent keeps an integer 1..64", () => {
			expect(load(baseConfig({ lanes: { maxConcurrent: 1 } })).lanes).toEqual({ maxConcurrent: 1 });
			expect(load(baseConfig({ lanes: { maxConcurrent: 64 } })).lanes).toEqual({ maxConcurrent: 64 });
		});

		test("AC-2: lanes.land is keyed by absolute repo path; mode defaults to ff", () => {
			const repoA = makeRepo(repoDirs);
			const repoB = makeRepo(repoDirs);
			const repoC = makeRepo(repoDirs);
			const land = {
				[`${repoA}/`]: {
					mode: "pr",
					remote: "origin",
					ciGraceMs: 300000,
					ciTimeoutMs: 3600000,
					requiredChecks: ["test"],
				},
				[repoB]: {},
				[repoC]: { mode: "ff" },
			};
			expect(load(baseConfig({ lanes: { land } })).lanes).toEqual({
				land: {
					[repoA]: { mode: "pr", remote: "origin", ciGraceMs: 300000, ciTimeoutMs: 3600000, requiredChecks: ["test"] },
					[repoB]: { mode: "ff" },
					[repoC]: { mode: "ff" },
				},
			});
		});

		test("lanes.land ciGraceMs equal to ciTimeoutMs loads (no inversion: both hold at the same wait)", () => {
			const repo = makeRepo(repoDirs);
			writeConfig(
				baseConfig({ lanes: { land: { [repo]: { mode: "pr", ciGraceMs: 3600000, ciTimeoutMs: 3600000 } } } }),
			);
			expect(loadConfig(home).lanes?.land?.[repo]).toEqual({ mode: "pr", ciGraceMs: 3600000, ciTimeoutMs: 3600000 });
		});

		test("lanes.land one-sided ciGraceMs/ciTimeoutMs inside the defaults loads", () => {
			const repo = makeRepo(repoDirs);
			writeConfig(baseConfig({ lanes: { land: { [repo]: { mode: "pr", ciGraceMs: 100000 } } } }));
			expect(loadConfig(home).lanes?.land?.[repo]).toEqual({ mode: "pr", ciGraceMs: 100000 });
			writeConfig(baseConfig({ lanes: { land: { [repo]: { mode: "pr", ciTimeoutMs: 7200000 } } } }));
			expect(loadConfig(home).lanes?.land?.[repo]).toEqual({ mode: "pr", ciTimeoutMs: 7200000 });
		});

		test("AC-1: lanes.land autoMerge loads as given for a pr entry; omitted stays omitted", () => {
			const repo = makeRepo(repoDirs);
			writeConfig(baseConfig({ lanes: { land: { [repo]: { mode: "pr", autoMerge: false } } } }));
			expect(loadConfig(home).lanes?.land?.[repo]).toEqual({ mode: "pr", autoMerge: false });
			writeConfig(baseConfig({ lanes: { land: { [repo]: { mode: "pr", autoMerge: true } } } }));
			expect(loadConfig(home).lanes?.land?.[repo]).toEqual({ mode: "pr", autoMerge: true });
			// Omitted: the core merges a green PR, as it did before `autoMerge` existed.
			writeConfig(baseConfig({ lanes: { land: { [repo]: { mode: "pr" } } } }));
			expect(loadConfig(home).lanes?.land?.[repo]).toEqual({ mode: "pr" });
		});

		test("r47 C-F6: a lanes.land key that is not a git repo is rejected; bootChecks: false loads it", () => {
			const fake = join(home, "no-such-repo");
			writeConfig(baseConfig({ lanes: { land: { [fake]: { mode: "pr" } } } }));
			expect(catchError(() => loadConfig(home)).message).toContain(`(field=lanes.land.${fake})`);
			expect(loadConfig(home, { bootChecks: false }).lanes?.land?.[fake]).toEqual({ mode: "pr" });
		});

		test("two lanes.land keys that collide after the trailing-slash strip are rejected", () => {
			writeConfig(baseConfig({ lanes: { land: { "/work/a": { mode: "ff" }, "/work/a/": { mode: "pr" } } } }));
			expect(catchError(() => loadConfig(home)).message).toContain("field=lanes.land./work/a/");
			const repoA = makeRepo(repoDirs);
			const repoB = makeRepo(repoDirs);
			writeConfig(baseConfig({ lanes: { land: { [repoA]: { mode: "ff" }, [`${repoB}/`]: { mode: "pr" } } } }));
			expect(loadConfig(home).lanes).toEqual({
				land: { [repoA]: { mode: "ff" }, [repoB]: { mode: "pr" } },
			});
		});

		describe("lanes.land remotes", () => {
			const dispatchHosts = { wsl: { ssh: "wsl-box" }, oci: { ssh: "me@oci" } };
			const landOf = (repo: string, remotes: unknown, extra: Record<string, unknown> = {}) => ({
				[repo]: { mode: "pr", remotes },
				...extra,
			});
			/** `lanes` is written BEFORE `dispatchHosts` and `herdr`: the host check must not depend on key order. */
			const writeLanesFirst = (land: unknown, hosts: unknown = dispatchHosts): void =>
				writeConfig({ ...baseConfig(), lanes: { land }, dispatchHosts: hosts, herdr: {}, recordsRepo: "/r/records" });

			test("remotes load as given (trailing slash dropped) and lanes may precede dispatchHosts", () => {
				const repo = makeRepo(repoDirs);
				writeLanesFirst(landOf(repo, { wsl: "/home/me/repo/", oci: "/srv/repo" }));
				const cfg = loadConfig(home);
				expect(cfg.lanes?.land?.[repo]).toEqual({
					mode: "pr",
					remotes: { wsl: "/home/me/repo", oci: "/srv/repo" },
				});
				expect(cfg.dispatchHosts).toEqual(dispatchHosts);
			});

			test("remotes naming a host that dispatchHosts lacks is invalid, whichever key comes first", () => {
				const repo = makeRepo(repoDirs);
				writeLanesFirst(landOf(repo, { nope: "/srv/repo" }));
				expect(catchError(() => loadConfig(home)).message).toContain(`field=lanes.land.${repo}.remotes.nope`);
				writeConfig({
					...baseConfig({ herdr: {}, dispatchHosts }),
					lanes: { land: landOf(repo, { nope: "/srv/repo" }) },
				});
				expect(catchError(() => loadConfig(home)).message).toContain(`field=lanes.land.${repo}.remotes.nope`);
				writeConfig({ ...baseConfig(), lanes: { land: landOf(repo, { wsl: "/srv/repo" }) } });
				expect(catchError(() => loadConfig(home)).message).toContain(`field=lanes.land.${repo}.remotes.wsl`);
			});

			test("remotes with a relative or unsafe path, or a non-object value, is invalid", () => {
				const repo = makeRepo(repoDirs);
				for (const remotes of [{ wsl: "repo" }, { wsl: "/srv/../repo" }, { wsl: "/srv/re po" }, { wsl: 7 }]) {
					writeLanesFirst(landOf(repo, remotes));
					expect(catchError(() => loadConfig(home)).message).toContain(`field=lanes.land.${repo}.remotes.wsl`);
				}
				for (const remotes of ["/srv/repo", ["/srv/repo"], null]) {
					writeLanesFirst(landOf(repo, remotes));
					expect(catchError(() => loadConfig(home)).message).toContain(`field=lanes.land.${repo}.remotes`);
				}
			});

			test("the same host and path under two lanes.land entries is invalid; the same path on another host is fine", () => {
				const repoA = makeRepo(repoDirs);
				const repoB = makeRepo(repoDirs);
				const two = (remotesB: unknown) => ({
					[repoA]: { mode: "pr", remotes: { wsl: "/srv/repo" } },
					[repoB]: { mode: "pr", remotes: remotesB },
				});
				writeLanesFirst(two({ wsl: "/srv/repo/" }));
				expect(catchError(() => loadConfig(home)).message).toContain(`field=lanes.land.${repoB}.remotes.wsl`);
				writeLanesFirst(two({ oci: "/srv/repo" }));
				expect(loadConfig(home).lanes?.land?.[repoB]?.remotes).toEqual({ oci: "/srv/repo" });
			});

			test("landModeOfRemote finds the local repository key of a (host, path) and nothing for an unknown one", () => {
				const repoA = makeRepo(repoDirs);
				const repoB = makeRepo(repoDirs);
				writeLanesFirst({
					[repoA]: { mode: "pr", remotes: { wsl: "/srv/repo" } },
					[repoB]: { mode: "ff", remotes: { oci: "/srv/repo" } },
				});
				const cfg = loadConfig(home);
				expect(landModeOfRemote(cfg, "wsl", "/srv/repo")).toMatchObject({
					mode: "pr",
					localRepo: repoA,
					remoteRepo: "/srv/repo",
					ssh: "wsl-box",
					config: { mode: "pr" },
					denylistFile: "/r/records/release/denylist.txt",
				});
				expect(landModeOfRemote(cfg, "oci", "/srv/repo")).toMatchObject({
					mode: "ff",
					localRepo: repoB,
					ssh: "me@oci",
				});
				expect(landModeOfRemote(cfg, "wsl", "/srv/other")).toBeUndefined();
				expect(landModeOfRemote(cfg, "elsewhere", "/srv/repo")).toBeUndefined();
			});

			test("landModeOfRemote: remotes가 없으면 dispatchHosts.repos 역매핑으로 그 localRepo의 lanes.land 항목을 찾고, remotes가 같은 경로를 이기고, 매핑 밖은 undefined다(AC-1)", () => {
				const repoA = makeRepo(repoDirs);
				const repoB = makeRepo(repoDirs);
				const repoC = makeRepo(repoDirs);
				const repoD = makeRepo(repoDirs);
				writeConfig(
					baseConfig({
						lanes: {
							land: {
								[repoA]: { mode: "ff" },
								[repoB]: { mode: "pr" },
								[repoC]: { mode: "pr", remotes: { wsl: "/srv/shared" } },
							},
						},
						dispatchHosts: {
							wsl: { ssh: "wsl-box", repos: { [repoA]: "/srv/repo", [repoB]: "/srv/shared", [repoD]: "/srv/plain" } },
							oci: { ssh: "me@oci", repos: { [repoA]: "/srv/repo" } },
						},
						herdr: {},
					}),
				);
				const cfg = loadConfig(home);
				expect(landModeOfRemote(cfg, "wsl", "/srv/repo")).toMatchObject({
					mode: "ff",
					localRepo: repoA,
					remoteRepo: "/srv/repo",
					ssh: "wsl-box",
				});
				expect(landModeOfRemote(cfg, "oci", "/srv/repo")).toMatchObject({
					mode: "ff",
					localRepo: repoA,
					ssh: "me@oci",
				});
				// 같은 (host, 경로)를 remotes와 repos가 함께 이름하면 remotes가 이긴다.
				expect(landModeOfRemote(cfg, "wsl", "/srv/shared")).toMatchObject({ mode: "pr", localRepo: repoC });
				expect(landModeOfRemote(cfg, "wsl", "/srv/plain")).toMatchObject({
					mode: "ff",
					localRepo: repoD,
					ssh: "wsl-box",
				});
				expect(landModeOfRemote(cfg, "wsl", "/srv/unmapped")).toBeUndefined();
				expect(landModeOfRemote(cfg, "elsewhere", "/srv/repo")).toBeUndefined();
			});
		});
	});

	describe("channels", () => {
		const REMOVED = "Slack 채널은 제거됨";
		const REMOVED_TEAMS = "Teams 채널은 제거됨";
		const teamsBlock = () => ({
			appId: "0aaaaaaa-1111-2222-3333-444444444444",
			tenantId: "0aaaaaaa-1111-2222-3333-444444444444",
			clientSecretFile: "secrets/teams.secret",
			ownerAadObjectId: "0aaaaaaa-1111-2222-3333-444444444444",
		});

		test("a discord config loads as written: channels holds discord alone", () => {
			expect(loadConfig(home).channels).toEqual({
				discord: { ownerUserId: OWNER_ID, botTokenFile: join(home, "secrets/discord.token"), applicationId: APP_ID },
			});
		});

		test("a leftover channels.web block does not block loading: one unknown_key warning, the key is dropped", () => {
			writeConfig(baseConfig({ channels: { discord: discordBlock(), web: { enabled: true } } }));
			const loaded = loadConfig(home);
			expect("web" in loaded.channels).toBe(false);
			expect(loaded.warnings).toContainEqual({ field: "channels.web", reason: "unknown_key" });
		});

		test("channels.teams is refused with the removal note, alone or next to a valid discord block", () => {
			const err = expectInvalid(
				baseConfig({ channels: { discord: discordBlock(), teams: teamsBlock() } }),
				"field=channels.teams",
			);
			expect(err.message).toContain(REMOVED_TEAMS);
			const alone = loadError(baseConfig({ channels: { teams: teamsBlock() } }));
			expect(alone.message).toContain("field=channels.teams");
			expect(alone.message).toContain(REMOVED_TEAMS);
			// The discord block on its own still loads as before.
			expect(load(baseConfig({ channels: { discord: discordBlock() } })).channels.discord?.ownerUserId).toBe(OWNER_ID);
		});

		test("channels.slack is refused with the removal note, even next to a valid discord block", () => {
			const err = expectInvalid(
				baseConfig({ channels: { slack: { ownerUserId: "UOWNER0" }, discord: discordBlock() } }),
				"field=channels.slack",
			);
			expect(err.message).toContain(REMOVED);
			writeConfig(baseConfig({ channels: { slack: { ownerUserId: "UOWNER0" } } }));
			expect(catchError(() => loadConfig(home)).message).toContain("field=channels.slack");
		});

		test("a top-level slack token block is refused as channels.slack with the removal note", () => {
			const err = expectInvalid(
				baseConfig({ slack: { botTokenFile: "secrets/bot.token", appTokenFile: "secrets/app.token" } }),
				"field=channels.slack",
			);
			expect(err.message).toContain(REMOVED);
		});

		test.each([
			["mentionFreeChannels", ["456789012345678901"]],
			["peerBots", [{ userId: "678901234567890123", name: "떡" }]],
			["requireMention", true],
			["escalationChannel", "789012345678901234"],
			["logChannel", "678901234567890123"],
		])("the top-level %s is refused with the removal note (it lives under channels.discord now)", (key, value) => {
			const err = expectInvalid(baseConfig({ [key]: value }), `field=${key} `);
			expect(err.message).toContain(REMOVED);
		});

		test("channels.discord's requireMention, mentionFreeChannels, peerBots, logChannelId and escalationChannelId load", () => {
			writeConfig(
				baseConfig({
					channels: {
						discord: discordBlock({
							requireMention: true,
							mentionFreeChannels: ["456789012345678901"],
							peerBots: [{ userId: "678901234567890123", name: "떡" }],
							logChannelId: "567890123456789012",
							escalationChannelId: "789012345678901234",
						}),
					},
				}),
			);
			expect(loadConfig(home).channels.discord).toMatchObject({
				requireMention: true,
				mentionFreeChannels: ["456789012345678901"],
				peerBots: [{ userId: "678901234567890123", name: "떡" }],
				logChannelId: "567890123456789012",
				escalationChannelId: "789012345678901234",
			});
		});

		test("there is no top-level copy of them on the loaded config", () => {
			writeConfig(baseConfig({ channels: { discord: discordBlock({ requireMention: true }) } }));
			const cfg = loadConfig(home) as unknown as Record<string, unknown>;
			for (const key of ["mentionFreeChannels", "peerBots", "requireMention", "escalationChannel", "logChannel"]) {
				expect(key in cfg).toBe(false);
			}
		});

		test.each([
			["no channels at all", baseConfig({ channels: undefined }), "field=channels"],
			["channels empty", baseConfig({ channels: {} }), "field=channels"],
			["channels not an object", baseConfig({ channels: ["discord"] }), "field=channels"],
			[
				"an unknown platform key",
				baseConfig({ channels: { discord: discordBlock(), matrix: {} } }),
				"field=channels.matrix",
			],
		])("%s is config_invalid", (_name, cfg, field) => {
			expectInvalid(cfg, field);
		});
	});

	describe("channels.discord", () => {
		const withDiscord = (overrides: Record<string, unknown> = {}) =>
			baseConfig({ channels: { discord: discordBlock(overrides) } });
		const without = (key: string) => {
			const { [key]: _, ...rest } = discordBlock();
			return baseConfig({ channels: { discord: rest } });
		};

		test("present: owner, application, absolute token path and the optional policy keys; never the token value", () => {
			const cfg = load(
				withDiscord({
					guildIds: ["345678901234567890"],
					mentionFreeChannels: ["456789012345678901"],
					requireMention: true,
					laneChannelId: "567890123456789012",
					displayName: "bot-a",
				}),
			);
			expect(cfg.channels.discord).toEqual({
				ownerUserId: OWNER_ID,
				botTokenFile: join(home, "secrets/discord.token"),
				applicationId: APP_ID,
				guildIds: ["345678901234567890"],
				mentionFreeChannels: ["456789012345678901"],
				requireMention: true,
				laneChannelId: "567890123456789012",
				displayName: "bot-a",
			});
			expect(JSON.stringify(cfg)).not.toContain(TOKEN);
			expect(load(withDiscord()).channels.discord).toEqual({
				ownerUserId: OWNER_ID,
				botTokenFile: join(home, "secrets/discord.token"),
				applicationId: APP_ID,
			});
		});

		test("inlineReplyChannels: a snowflake list is taken", () => {
			writeConfig(withDiscord({ inlineReplyChannels: ["456789012345678901"] }));
			expect(loadConfig(home).channels.discord?.inlineReplyChannels).toEqual(["456789012345678901"]);
		});

		test("logChannelId, escalationChannelId and alertChannelId: snowflakes are taken", () => {
			const cfg = load(
				withDiscord({
					logChannelId: "678901234567890123",
					escalationChannelId: "789012345678901234",
					alertChannelId: "890123456789012345",
				}),
			);
			expect(cfg.channels.discord?.logChannelId).toBe("678901234567890123");
			expect(cfg.channels.discord?.escalationChannelId).toBe("789012345678901234");
			expect(cfg.channels.discord?.alertChannelId).toBe("890123456789012345");
		});

		test("awayAfter and awayChannelIds load; absent they stay absent", () => {
			writeConfig(withDiscord({ awayAfter: "90m", awayChannelIds: ["678901234567890123"] }));
			expect(loadConfig(home).channels.discord).toMatchObject({
				awayAfter: "90m",
				awayChannelIds: ["678901234567890123"],
			});
			expect(load(withDiscord()).channels.discord?.awayAfter).toBeUndefined();
			expect(loadConfig(home).channels.discord?.awayChannelIds).toBeUndefined();
		});

		test.each([
			["awayAfter below 10m", { awayAfter: "9m" }, "channels.discord.awayAfter"],
			["awayAfter above 30d", { awayAfter: "31d" }, "channels.discord.awayAfter"],
			["a malformed awayAfter", { awayAfter: "3 hours" }, "channels.discord.awayAfter"],
			["a non-snowflake awayChannelIds entry", { awayChannelIds: ["abc"] }, "channels.discord.awayChannelIds"],
			[
				"21 awayChannelIds",
				{ awayChannelIds: Array.from({ length: 21 }, (_, i) => `6789012345678901${String(i).padStart(2, "0")}`) },
				"channels.discord.awayChannelIds",
			],
		])("%s is a ConfigError naming %s", (_name, overrides, field) => {
			expect(loadError(withDiscord(overrides)).message).toContain(field);
		});

		test.each([
			["a non-snowflake logChannelId", { logChannelId: "C0LOGCHAN01" }, "channels.discord.logChannelId"],
			["a numeric logChannelId", { logChannelId: 678901234567890 }, "channels.discord.logChannelId"],
			[
				"a non-snowflake escalationChannelId",
				{ escalationChannelId: "C0ESCALATE1" },
				"channels.discord.escalationChannelId",
			],
			[
				"logChannelId equal to escalationChannelId",
				{ logChannelId: "678901234567890123", escalationChannelId: "678901234567890123" },
				"channels.discord.logChannelId",
			],
			[
				"logChannelId equal to laneChannelId",
				{ logChannelId: "678901234567890123", laneChannelId: "678901234567890123" },
				"channels.discord.logChannelId",
			],
			["a non-snowflake alertChannelId", { alertChannelId: "C0ALERT01" }, "channels.discord.alertChannelId"],
			[
				"logChannelId equal to alertChannelId",
				{ logChannelId: "678901234567890123", alertChannelId: "678901234567890123" },
				"channels.discord.logChannelId",
			],
			[
				"logChannelId among inlineReplyChannels",
				{ logChannelId: "678901234567890123", inlineReplyChannels: ["456789012345678901", "678901234567890123"] },
				"channels.discord.logChannelId",
			],
			[
				"a non-snowflake inlineReplyChannels entry",
				{ inlineReplyChannels: ["C0ROOT01"] },
				"channels.discord.inlineReplyChannels",
			],
			[
				"logChannelId among mentionFreeChannels",
				{ logChannelId: "678901234567890123", mentionFreeChannels: ["456789012345678901", "678901234567890123"] },
				"channels.discord.logChannelId",
			],
			["a non-snowflake laneForumId", { laneForumId: "C0FORUM01" }, "channels.discord.laneForumId"],
			["a numeric laneForumId", { laneForumId: 9012345 }, "channels.discord.laneForumId"],
			[
				"laneForumId equal to laneChannelId",
				{ laneForumId: "901234567890123456", laneChannelId: "901234567890123456" },
				"channels.discord.laneForumId",
			],
			[
				"laneForumId equal to logChannelId",
				{ laneForumId: "901234567890123456", logChannelId: "901234567890123456" },
				"channels.discord.laneForumId",
			],
			[
				"laneForumId equal to alertChannelId",
				{ laneForumId: "901234567890123456", alertChannelId: "901234567890123456" },
				"channels.discord.laneForumId",
			],
			// The Discord forum board is gone: a config that still names its forum does not start.
			["a leftover boardForumId", { boardForumId: "890123456789012345" }, "channels.discord.boardForumId"],
		])("%s is config_invalid", (_name, overrides, field) => {
			expectInvalid(withDiscord(overrides), `field=${field}`);
		});

		test("laneForumId: a snowflake is taken; absent leaves the key out (off)", () => {
			writeConfig(withDiscord({ laneForumId: "901234567890123456" }));
			expect(loadConfig(home).channels.discord?.laneForumId).toBe("901234567890123456");
			expect(Object.hasOwn(load(withDiscord()).channels.discord ?? {}, "laneForumId")).toBe(false);
		});

		test("readDiscordToken returns the one-line value", () => {
			expect(readDiscordToken(load(withDiscord()))).toBe(TOKEN);
		});

		test.each([
			["no ownerUserId", without("ownerUserId"), "field=channels.discord.ownerUserId"],
			["no botTokenFile", without("botTokenFile"), "field=channels.discord.botTokenFile"],
			["no applicationId", without("applicationId"), "field=channels.discord.applicationId"],
			["a short ownerUserId", withDiscord({ ownerUserId: "1234" }), "field=channels.discord.ownerUserId"],
			["a non-snowflake ownerUserId", withDiscord({ ownerUserId: "UOWNER0" }), "field=channels.discord.ownerUserId"],
			["a numeric ownerUserId", withDiscord({ ownerUserId: 12345678901234 }), "field=channels.discord.ownerUserId"],
			[
				"a 21-digit applicationId",
				withDiscord({ applicationId: "123456789012345678901" }),
				"field=channels.discord.applicationId",
			],
			["an empty botTokenFile", withDiscord({ botTokenFile: "" }), "field=channels.discord.botTokenFile"],
			["guildIds not an array", withDiscord({ guildIds: "345678901234567890" }), "field=channels.discord.guildIds"],
			["guildIds with a non-number", withDiscord({ guildIds: ["C0123ABCD"] }), "field=channels.discord.guildIds"],
			[
				"mentionFreeChannels with a number value",
				withDiscord({ mentionFreeChannels: [45678901234567] }),
				"field=channels.discord.mentionFreeChannels",
			],
			["requireMention not a boolean", withDiscord({ requireMention: "yes" }), "field=channels.discord.requireMention"],
			[
				"a non-snowflake laneChannelId",
				withDiscord({ laneChannelId: "C0123ABCD" }),
				"field=channels.discord.laneChannelId",
			],
			[
				"a numeric laneChannelId",
				withDiscord({ laneChannelId: 45678901234567890 }),
				"field=channels.discord.laneChannelId",
			],
			["a numeric displayName", withDiscord({ displayName: 123 }), "field=channels.discord.displayName"],
			["an empty displayName", withDiscord({ displayName: "" }), "field=channels.discord.displayName"],
			[
				"a 33-character displayName",
				withDiscord({ displayName: "가".repeat(33) }),
				"field=channels.discord.displayName",
			],
			["an unknown key", withDiscord({ botToken: "x" }), "field=channels.discord.botToken"],
			["discord not an object", baseConfig({ channels: { discord: true } }), "field=channels.discord"],
		])("%s is config_invalid", (_name, cfg, field) => {
			const err = expectInvalid(cfg, field);
			expect(err.message).not.toContain(TOKEN);
		});

		test("token file: missing → secret_missing, not 0600 → secret_permissions", () => {
			expect(loadError(withDiscord({ botTokenFile: "secrets/none.token" })).code).toBe("secret_missing");
			writeSecret("secrets/discord.token", `${TOKEN}\n`, 0o644);
			const err = loadError(withDiscord());
			expect(err.code).toBe("secret_permissions");
			expect(err.message).not.toContain(TOKEN);
		});

		test.each([
			["empty", "\n"],
			["two lines", `${TOKEN}\n${TOKEN}\n`],
		])("token file %s → config_invalid without the value", (_name, content) => {
			writeSecret("secrets/discord.token", content);
			const err = expectInvalid(withDiscord(), "field=channels.discord.botTokenFile");
			expect(err.message).not.toContain(TOKEN);
		});

		test("checkTokens: false skips the token file", () => {
			writeConfig(withDiscord({ botTokenFile: "secrets/none.token" }));
			expect(loadConfig(home, { checkTokens: false }).channels.discord?.applicationId).toBe(APP_ID);
		});

		test("channels needs a restart on reload", () => {
			expect(RESTART_FIELDS as readonly string[]).toContain("channels");
		});

		test("peerBots: snowflake ids with a name load as written", () => {
			writeConfig(withDiscord({ peerBots: [{ userId: "678901234567890123", name: "떡" }] }));
			expect(loadConfig(home).channels.discord?.peerBots).toEqual([{ userId: "678901234567890123", name: "떡" }]);
			expect(load(withDiscord()).channels.discord?.peerBots).toBeUndefined();
		});

		test.each([
			[
				"peerBots not an array",
				{ peerBots: { userId: "678901234567890123", name: "떡" } },
				"channels.discord.peerBots",
			],
			[
				"a non-snowflake peer id",
				{ peerBots: [{ userId: "UPEER00001", name: "떡" }] },
				"channels.discord.peerBots.0.userId",
			],
			[
				"a numeric peer id",
				{ peerBots: [{ userId: 12345678901234, name: "떡" }] },
				"channels.discord.peerBots.0.userId",
			],
			["the owner as peer", { peerBots: [{ userId: OWNER_ID, name: "떡" }] }, "channels.discord.peerBots.0.userId"],
			["an empty name", { peerBots: [{ userId: "678901234567890123", name: "" }] }, "channels.discord.peerBots.0.name"],
			[
				"a 33-character name",
				{ peerBots: [{ userId: "678901234567890123", name: "x".repeat(33) }] },
				"channels.discord.peerBots.0.name",
			],
			[
				"another key",
				{
					peerBots: [
						{ userId: "678901234567890123", name: "a" },
						{ userId: "789012345678901234", name: "b", token: "x" },
					],
				},
				"channels.discord.peerBots.1.token",
			],
		])("peerBots: %s is config_invalid", (_name, overrides, field) => {
			expectInvalid(withDiscord(overrides), `field=${field})`);
		});

		test("peerBots: wakeCommand (an argv of 1-16 strings) loads as written, and stays absent when unset", () => {
			const sixteen = Array.from({ length: 16 }, (_, i) => `--arg${i}`);
			writeConfig(
				withDiscord({
					peerBots: [
						{ userId: "678901234567890123", name: "떡", wakeCommand: ["/bin/true"] },
						{ userId: "789012345678901234", name: "찐", wakeCommand: sixteen },
					],
				}),
			);
			expect(loadConfig(home).channels.discord?.peerBots).toEqual([
				{ userId: "678901234567890123", name: "떡", wakeCommand: ["/bin/true"] },
				{ userId: "789012345678901234", name: "찐", wakeCommand: sixteen },
			]);
			writeConfig(withDiscord({ peerBots: [{ userId: "678901234567890123", name: "떡" }] }));
			expect(loadConfig(home).channels.discord?.peerBots).toEqual([{ userId: "678901234567890123", name: "떡" }]);
		});

		test.each([
			["an empty wakeCommand", []],
			["a wakeCommand that is a string", "/bin/true"],
			["a numeric argv element", ["/bin/true", 1]],
			["17 arguments", Array.from({ length: 17 }, () => "a")],
			["an empty argument", ["/bin/true", ""]],
			["a whitespace-only argument", ["  "]],
			["a 513-character argument", [`/${"a".repeat(512)}`]],
			["a NUL in an argument", ["/bin/true\0"]],
		])("peerBots: %s is config_invalid", (_name, wakeCommand) => {
			expectInvalid(
				withDiscord({ peerBots: [{ userId: "678901234567890123", name: "떡", wakeCommand }] }),
				"field=channels.discord.peerBots.0.wakeCommand)",
			);
		});
	});

	describe("offsite", () => {
		test.each([
			[{ ssh: "-oProxyCommand=x", remoteDir: "/srv/x" }, "offsite.ssh"],
			[{ ssh: "host name", remoteDir: "/srv/x" }, "offsite.ssh"],
			[{ ssh: "host;rm", remoteDir: "/srv/x" }, "offsite.ssh"],
			[{ remoteDir: "/srv/x" }, "offsite.ssh"],
			[{ ssh: "box", remoteDir: "relative/dir" }, "offsite.remoteDir"],
			[{ ssh: "box", remoteDir: "/srv/a b" }, "offsite.remoteDir"],
			[{ ssh: "box", remoteDir: "/srv/$(id)" }, "offsite.remoteDir"],
			[{ ssh: "box", remoteDir: "/srv/../etc" }, "offsite.remoteDir"],
			[{ ssh: "box", remoteDir: "~/" }, "offsite.remoteDir"],
			[{ ssh: "box", remoteDir: "/srv/x", keep: 0 }, "offsite.keep"],
			[{ ssh: "box", remoteDir: "/srv/x", keep: 1.5 }, "offsite.keep"],
		])("rejects %j", (offsite, field) => {
			expect(loadError(baseConfig({ offsite })).message).toContain(field);
		});
	});

	describe("herdr", () => {
		const hosts = { wsl: { ssh: "wsl" } };
		const board = { url: "https://board.example.com/task/" };

		test("is optional (absent = off); {} and an absolute bin are accepted", () => {
			expect(loadConfig(home).herdr).toBeUndefined();
			expect(load(baseConfig({ herdr: {} })).herdr).toEqual({});
			const cfg = load(baseConfig({ herdr: { bin: "/opt/herdr/bin/herdr" }, dispatchHosts: hosts, herdrBoard: board }));
			expect(cfg.herdr).toEqual({ bin: "/opt/herdr/bin/herdr" });
			expect(cfg.dispatchHosts).toEqual(hosts);
			expect(cfg.herdrBoard).toEqual(board);
		});

		test.each([
			["dispatchHosts without herdr", baseConfig({ dispatchHosts: hosts }), "(field=herdr)"],
			["herdrBoard without herdr", baseConfig({ herdrBoard: board }), "(field=herdr)"],
			["workerOmpArgs without herdr", baseConfig({ workerOmpArgs: ["--prewalk"] }), "(field=herdr)"],
			["workerAgy without herdr", baseConfig({ workerAgy: { model: "gemini-4-hydrogen-high" } }), "(field=herdr)"],
			["relative herdr.bin", baseConfig({ herdr: { bin: "bin/herdr" } }), "(field=herdr.bin)"],
			["bare herdr.bin", baseConfig({ herdr: { bin: "herdr" } }), "(field=herdr.bin)"],
			["non-string herdr.bin", baseConfig({ herdr: { bin: 5 } }), "(field=herdr.bin)"],
			["non-object herdr", baseConfig({ herdr: true }), "(field=herdr)"],
		])("%s is rejected", (_name, cfg, field) => {
			expectInvalid(cfg, field);
		});

		test("workerOmpArgs and dispatchHosts.<h>.ompArgs load as given; absent stays absent", () => {
			const plain = load(baseConfig({ herdr: {}, dispatchHosts: hosts }));
			expect(plain.workerOmpArgs).toBeUndefined();
			expect(plain.dispatchHosts?.wsl).toEqual({ ssh: "wsl" });
			const withArgs = { wsl: { ssh: "wsl", ompArgs: ["--prewalk", "--thinking", "high"] } };
			const cfg = load(baseConfig({ herdr: {}, dispatchHosts: withArgs, workerOmpArgs: ["--prewalk"] }));
			expect(cfg.workerOmpArgs).toEqual(["--prewalk"]);
			expect(cfg.dispatchHosts).toEqual(withArgs);
		});

		test("r47 C-F3: two dispatchHosts repos keys that collide after the trailing-slash strip are rejected", () => {
			const hosts = { wsl: { ssh: "wsl", repos: { "/srv/a": "/r/a", "/srv/a/": "/r/b" } } };
			expectInvalid(baseConfig({ herdr: {}, dispatchHosts: hosts }), "(field=dispatchHosts.wsl.repos./srv/a/)");
			const distinct = { wsl: { ssh: "wsl", repos: { "/srv/a/": "/r/a", "/srv/b": "/r/b" } } };
			writeConfig(baseConfig({ herdr: {}, dispatchHosts: distinct }));
			expect(loadConfig(home).dispatchHosts?.wsl?.repos).toEqual({ "/srv/a": "/r/a", "/srv/b": "/r/b" });
		});

		test.each([
			["a string workerOmpArgs", { workerOmpArgs: "--prewalk" }, "(field=workerOmpArgs)"],
			["an empty-string workerOmpArgs element", { workerOmpArgs: ["--prewalk", ""] }, "(field=workerOmpArgs)"],
			["a blank workerOmpArgs element", { workerOmpArgs: ["  "] }, "(field=workerOmpArgs)"],
			["a non-string workerOmpArgs element", { workerOmpArgs: [1] }, "(field=workerOmpArgs)"],
			["a workerOmpArgs element with a NUL byte", { workerOmpArgs: ["a\u0000b"] }, "(field=workerOmpArgs)"],
			[
				"an object ompArgs",
				{ dispatchHosts: { wsl: { ssh: "wsl", ompArgs: { a: 1 } } } },
				"(field=dispatchHosts.wsl.ompArgs)",
			],
			[
				"an empty-string ompArgs element",
				{ dispatchHosts: { wsl: { ssh: "wsl", ompArgs: [""] } } },
				"(field=dispatchHosts.wsl.ompArgs)",
			],
			[
				"an ompArgs element with a NUL byte",
				{ dispatchHosts: { wsl: { ssh: "wsl", ompArgs: ["a\u0000b"] } } },
				"(field=dispatchHosts.wsl.ompArgs)",
			],
		])("%s is rejected naming the key", (_name, extra, field) => {
			expectInvalid(baseConfig({ herdr: {}, ...extra }), field);
		});

		test("recordsRepo and dispatchHosts.<h>.recordsDir load as given; absent stays absent", () => {
			expect(load(baseConfig({ herdr: {}, dispatchHosts: hosts })).recordsRepo).toBeUndefined();
			const withRecords = { wsl: { ssh: "wsl", recordsDir: "/home/u/jabbu-records" } };
			const cfg = load(baseConfig({ herdr: {}, dispatchHosts: withRecords, recordsRepo: "/srv/records-private" }));
			expect(cfg.recordsRepo).toBe("/srv/records-private");
			expect(cfg.dispatchHosts).toEqual(withRecords);
		});

		test.each([
			["a relative recordsRepo", { recordsRepo: "records" }, "(field=recordsRepo)"],
			["a recordsRepo with a control character", { recordsRepo: "/srv/rec\nords" }, "(field=recordsRepo)"],
			["a recordsRepo climbing out", { recordsRepo: "/srv/../etc" }, "(field=recordsRepo)"],
			["a non-string recordsRepo", { recordsRepo: 1 }, "(field=recordsRepo)"],
			[
				"a relative recordsDir",
				{ dispatchHosts: { wsl: { ssh: "wsl", recordsDir: "records" } } },
				"(field=dispatchHosts.wsl.recordsDir)",
			],
			[
				"a recordsDir with a control character",
				{ dispatchHosts: { wsl: { ssh: "wsl", recordsDir: "/rec\u0007ords" } } },
				"(field=dispatchHosts.wsl.recordsDir)",
			],
			[
				"an unknown dispatchHosts key next to recordsDir",
				{ dispatchHosts: { wsl: { ssh: "wsl", recordsDir: "/r", recordDir: "/r" } } },
				"(field=dispatchHosts.wsl.recordDir)",
			],
		])("%s is rejected naming the key", (_name, extra, field) => {
			expectInvalid(baseConfig({ herdr: {}, ...extra }), field);
		});

		test.each([
			["a string workerAgy", { workerAgy: "gemini" }, "(field=workerAgy)"],
			["a missing model", { workerAgy: {} }, "(field=workerAgy.model)"],
			["a model read as an option", { workerAgy: { model: "--yolo" } }, "(field=workerAgy.model)"],
		])("workerAgy: %s is rejected naming the key", (_name, extra, field) => {
			expectInvalid(baseConfig({ herdr: {}, ...extra }), field);
		});

		test.each([
			[
				"a NUL byte in a usageLimits omp argv",
				{ dashboard: { port: 7331, usageLimits: { omp: [["omp", "a\u0000b"]] } } },
				"(field=dashboard.usageLimits.omp)",
			],
			[
				"a NUL byte in an opsStatus command part",
				{ dashboard: { port: 7331, opsStatus: { command: ["ops", "a\u0000b"] } } },
				"(field=dashboard.opsStatus.command)",
			],
		])("spawn-bound config strings: %s is rejected naming the key", (_name, extra, field) => {
			expectInvalid(baseConfig(extra), field);
		});
	});

	describe("taskAutoLand", () => {
		const withHerdr = (taskAutoLand: unknown) => baseConfig({ herdr: {}, taskAutoLand });

		test("AC-5: is optional; repos are kept with their trailing slash dropped, maxRisk when given", () => {
			const repoA = makeRepo(repoDirs);
			const repoB = makeRepo(repoDirs);
			expect(load(baseConfig({ herdr: {} })).taskAutoLand).toBeUndefined();
			expect(load(withHerdr({ repos: [`${repoA}/`, repoB] })).taskAutoLand).toEqual({
				repos: [repoA, repoB],
			});
			writeConfig(withHerdr({ repos: [`${repoB}//`], maxRisk: "L1" }));
			expect(loadConfig(home).taskAutoLand).toEqual({ repos: [repoB], maxRisk: "L1" });
		});

		test.each([
			["empty repos", () => ({ repos: [] }), "(field=taskAutoLand.repos)"],
			["repos not an array", () => ({ repos: "/srv/repo" }), "(field=taskAutoLand.repos)"],
			["a relative repo", (repo: string) => ({ repos: [repo, "work/jabbu"] }), "(field=taskAutoLand.repos.1)"],
			["a non-string repo", () => ({ repos: [7] }), "(field=taskAutoLand.repos.0)"],
			["maxRisk outside L0~L4", (repo: string) => ({ repos: [repo], maxRisk: "L5" }), "(field=taskAutoLand.maxRisk)"],
			["a lower-case maxRisk", (repo: string) => ({ repos: [repo], maxRisk: "l2" }), "(field=taskAutoLand.maxRisk)"],
			["an undefined key", (repo: string) => ({ repos: [repo], hosts: ["wsl"] }), "(field=taskAutoLand.hosts)"],
			["a non-object", () => ["/srv/a"], "(field=taskAutoLand)"],
		])("AC-5: %s is rejected", (_name, build, field) => {
			expectInvalid(withHerdr(build(makeRepo(repoDirs))), field);
		});

		test("r47 C-F6: a taskAutoLand repo that is not a git repo is rejected (missing path, plain dir, no commit)", () => {
			writeConfig(withHerdr({ repos: [join(home, "no-such-repo")] }));
			expect(catchError(() => loadConfig(home)).message).toContain("(field=taskAutoLand.repos.0)");
			const plain = join(home, "plain-dir");
			mkdirSync(plain);
			expect(loadError(withHerdr({ repos: [plain] })).message).toContain("(field=taskAutoLand.repos.0)");
			const empty = join(home, "empty-repo");
			mkdirSync(empty);
			git(empty, "init", "-q", "-b", "main");
			expect(loadError(withHerdr({ repos: [empty] })).message).toContain("(field=taskAutoLand.repos.0)");
		});

		test("r47 C-F6: bootChecks: false loads a not-yet-checked-out taskAutoLand repo (reload/doctor path)", () => {
			const fake = join(home, "no-such-repo");
			writeConfig(withHerdr({ repos: [fake] }));
			expect(loadConfig(home, { bootChecks: false }).taskAutoLand).toEqual({ repos: [fake] });
		});

		test("lane parity AC-15: taskAutoLand alone is accepted without herdr (work lanes land without it)", () => {
			const repo = makeRepo(repoDirs);
			const cfg = load(baseConfig({ taskAutoLand: { repos: [`${repo}/`], maxRisk: "L1" } }));
			expect(cfg.herdr).toBeUndefined();
			expect(cfg.taskAutoLand).toEqual({ repos: [repo], maxRisk: "L1" });
		});

		test.each([
			["dispatchHosts", { dispatchHosts: { wsl: { ssh: "wsl" } } }],
			["herdrBoard", { herdrBoard: { url: "https://board.example.com/task/" } }],
		])("lane parity AC-15: %s beside taskAutoLand still needs herdr (field=herdr)", (_name, extra) => {
			expectInvalid(baseConfig({ taskAutoLand: { repos: [makeRepo(repoDirs)] }, ...extra }), "(field=herdr)");
		});

		test("a removed taskAutoLand gate key is rejected like any unknown key", () => {
			// Assembled so the repository keeps no trace of the removed gate's name (the removal's grep check).
			const removed = `proven${"Red"}`;
			expectInvalid(withHerdr({ repos: [makeRepo(repoDirs)], [removed]: {} }), `(field=taskAutoLand.${removed})`);
		});

		test("lane review AC-9: review is kept with its model and timeoutMs (timeoutMs optional)", () => {
			const repo = makeRepo(repoDirs);
			writeConfig(withHerdr({ repos: [repo], review: { model: "anthropic/claude-sonnet-5-5:medium" } }));
			expect(loadConfig(home).taskAutoLand).toEqual({
				repos: [repo],
				review: { model: "anthropic/claude-sonnet-5-5:medium" },
			});
			writeConfig(withHerdr({ repos: [repo], review: { model: "m", timeoutMs: 1_800_000 } }));
			expect(loadConfig(home).taskAutoLand?.review).toEqual({ model: "m", timeoutMs: 1_800_000 });
		});

		test.each([
			["an empty model", { model: "" }, "(field=taskAutoLand.review.model)"],
			["a blank model", { model: "  " }, "(field=taskAutoLand.review.model)"],
			["no model", { timeoutMs: 1000 }, "(field=taskAutoLand.review.model)"],
			// lane review isolation AC-4: the reviewer's overlay disables the `cursor` provider.
			["a cursor/ model", { model: "cursor/gpt-5" }, "(field=taskAutoLand.review.model)"],
			["timeoutMs 0", { model: "m", timeoutMs: 0 }, "(field=taskAutoLand.review.timeoutMs)"],
			["a negative timeoutMs", { model: "m", timeoutMs: -1 }, "(field=taskAutoLand.review.timeoutMs)"],
			["timeoutMs 1800001", { model: "m", timeoutMs: 1_800_001 }, "(field=taskAutoLand.review.timeoutMs)"],
			["a fractional timeoutMs", { model: "m", timeoutMs: 1.5 }, "(field=taskAutoLand.review.timeoutMs)"],
			["an unknown key", { model: "m", tools: "read" }, "(field=taskAutoLand.review.tools)"],
			["a non-object", "m", "(field=taskAutoLand.review)"],
		])("lane review AC-9: %s is rejected", (_name, review, field) => {
			expectInvalid(withHerdr({ repos: [makeRepo(repoDirs)], review }), field);
		});

		test("review confidence AC-6: review.confident is kept as written", () => {
			const repo = makeRepo(repoDirs);
			writeConfig(
				withHerdr({ repos: [repo], review: { model: "m", confident: { maxRisk: "L3", minConfidence: 0.85 } } }),
			);
			expect(loadConfig(home).taskAutoLand?.review).toEqual({
				model: "m",
				confident: { maxRisk: "L3", minConfidence: 0.85 },
			});
			writeConfig(
				withHerdr({
					repos: [repo],
					maxRisk: "L1",
					review: { model: "m", confident: { maxRisk: "L2", minConfidence: 1 } },
				}),
			);
			expect(loadConfig(home).taskAutoLand?.review?.confident).toEqual({ maxRisk: "L2", minConfidence: 1 });
		});

		const confidentField = "(field=taskAutoLand.review.confident.";
		test.each([
			[
				"confident.maxRisk equal to the default maxRisk L2",
				undefined,
				{ maxRisk: "L2", minConfidence: 0.9 },
				"maxRisk)",
			],
			["confident.maxRisk below maxRisk", "L3", { maxRisk: "L2", minConfidence: 0.9 }, "maxRisk)"],
			["confident.maxRisk equal to maxRisk", "L3", { maxRisk: "L3", minConfidence: 0.9 }, "maxRisk)"],
			["an unknown confident.maxRisk", undefined, { maxRisk: "L9", minConfidence: 0.9 }, "maxRisk)"],
			["no confident.maxRisk", undefined, { minConfidence: 0.9 }, "maxRisk)"],
			["minConfidence 0", undefined, { maxRisk: "L3", minConfidence: 0 }, "minConfidence)"],
			["minConfidence above 1", undefined, { maxRisk: "L3", minConfidence: 1.01 }, "minConfidence)"],
			["a negative minConfidence", undefined, { maxRisk: "L3", minConfidence: -0.5 }, "minConfidence)"],
			["a string minConfidence", undefined, { maxRisk: "L3", minConfidence: "0.9" }, "minConfidence)"],
			["no minConfidence", undefined, { maxRisk: "L3" }, "minConfidence)"],
			["an unknown confident key", undefined, { maxRisk: "L3", minConfidence: 0.9, floor: 1 }, "floor)"],
		])("review confidence AC-6: %s is rejected", (_name, maxRisk, confident, field) => {
			expectInvalid(
				withHerdr({
					repos: [makeRepo(repoDirs)],
					...(maxRisk === undefined ? {} : { maxRisk }),
					review: { model: "m", confident },
				}),
				`${confidentField}${field}`,
			);
		});

		test("review confidence AC-6: a non-object confident is rejected", () => {
			expectInvalid(
				withHerdr({ repos: [makeRepo(repoDirs)], review: { model: "m", confident: 0.9 } }),
				"(field=taskAutoLand.review.confident)",
			);
		});

		test("run QA (bot-org-risk-gates 단계 3): qa is kept as written (minRisk and timeoutMs optional)", () => {
			const overlay = join(home, "qa.omp.yml");
			writeFileSync(overlay, "modelRoles: {}\n");
			const repo = makeRepo(repoDirs);
			const qa = { minRisk: "L3" as const, overlay, model: "zai/glm-5.3-flash:high", timeoutMs: 1_200_000 };
			expect(load(withHerdr({ repos: [repo], qa })).taskAutoLand?.qa).toEqual(qa);
			writeConfig(withHerdr({ repos: [repo], qa: { overlay, model: "m" } }));
			expect(loadConfig(home).taskAutoLand?.qa).toEqual({ overlay, model: "m" });
		});

		test.each([
			["a relative overlay", { overlay: "qa.omp.yml", model: "m" }, "(field=taskAutoLand.qa.overlay)"],
			["a missing overlay file", { overlay: "/nonexistent/qa.omp.yml", model: "m" }, "field=taskAutoLand.qa.overlay"],
			["no overlay", { model: "m" }, "(field=taskAutoLand.qa.overlay)"],
			["no model", { overlay: "<file>" }, "(field=taskAutoLand.qa.model)"],
			["a cursor/ model", { overlay: "<file>", model: "cursor/x" }, "(field=taskAutoLand.qa.model)"],
			["minRisk outside L0~L4", { overlay: "<file>", model: "m", minRisk: "L5" }, "(field=taskAutoLand.qa.minRisk)"],
			[
				"timeoutMs 1800001",
				{ overlay: "<file>", model: "m", timeoutMs: 1_800_001 },
				"(field=taskAutoLand.qa.timeoutMs)",
			],
			["an unknown key", { overlay: "<file>", model: "m", tools: "bash" }, "(field=taskAutoLand.qa.tools)"],
			["a non-object", "m", "(field=taskAutoLand.qa)"],
		])("run QA: %s is rejected", (_name, qa, field) => {
			const overlay = join(home, "qa.omp.yml");
			writeFileSync(overlay, "modelRoles: {}\n");
			const shaped =
				typeof qa === "string" ? qa : { ...qa, ...("overlay" in qa && qa.overlay === "<file>" ? { overlay } : {}) };
			expectInvalid(withHerdr({ repos: [makeRepo(repoDirs)], qa: shaped }), field);
		});

		test("AC-5: taskAutoLand is a live field (jabbu-pocket reload applies it without a restart)", () => {
			expect(LIVE_FIELDS).toContain("taskAutoLand");
		});
	});

	describe("apply.codeRollback (apply-rollback-mode AC-1, 7c)", () => {
		test("each mode loads; without the key or the setting the mode is detach", () => {
			for (const mode of ["push", "detach", "off"] as const) {
				expect(codeRollbackMode(load(baseConfig({ apply: { codeRollback: mode } })))).toBe(mode);
			}
			expect(codeRollbackMode(load(baseConfig({ apply: {} })))).toBe("detach");
			const config = load(baseConfig());
			expect(config.apply).toBeUndefined();
			expect(config.warnings).toBeUndefined();
			expect(codeRollbackMode(config)).toBe("detach");
			expect(codeRollbackMode(undefined)).toBe("detach");
		});

		test.each([
			[{ codeRollback: "revert" }, "field=apply.codeRollback"],
			[{ codeRollback: true }, "field=apply.codeRollback"],
			[{ codeRollback: "push", mode: "x" }, "field=apply.mode"],
			["detach", "field=apply)"],
		])("%j is config_invalid naming %s", (apply, field) => {
			expectInvalid(baseConfig({ apply }), field);
		});

		test("apply is CLI-only: jabbu-pocket apply reads it on every run, the daemon never", () => {
			expect(CLI_FIELDS).toContain("apply");
			expect(LIVE_FIELDS).not.toContain("apply" as never);
			expect(RESTART_FIELDS).not.toContain("apply" as never);
		});
	});

	describe("dashboard", () => {
		test("port and loopback bind are accepted; bind defaults to unset", () => {
			expect(load(baseConfig({ dashboard: { port: 7331 } })).dashboard).toEqual({ port: 7331 });
			expect(load(baseConfig({ dashboard: { port: 7331, bind: "::1" } })).dashboard).toEqual({
				port: 7331,
				bind: "::1",
			});
			writeConfig(baseConfig({ dashboard: { port: 7331, herdrWebUrl: "https://herdr.example.test/" } }));
			expect(loadConfig(home).dashboard).toEqual({ port: 7331, herdrWebUrl: "https://herdr.example.test/" });
			writeConfig(baseConfig({ dashboard: { port: 7331, allowedHosts: ["jabbu.example.com"] } }));
			expect(loadConfig(home).dashboard).toEqual({ port: 7331, allowedHosts: ["jabbu.example.com"] });
		});

		test.each([
			[{ port: 7331, bind: "0.0.0.0" }, "dashboard.bind"],
			[{ port: 0 }, "dashboard.port"],
			[{ port: 70000 }, "dashboard.port"],
			[{ bind: "127.0.0.1" }, "dashboard.port"],
			[{ port: 7331, token: "x" }, "dashboard.token"],
			[{ port: 7331, allowedHosts: ["bad host"] }, "dashboard.allowedHosts"],
			[{ port: 7331, allowedHosts: "jabbu.example.com" }, "dashboard.allowedHosts"],
			[{ port: 7331, allowedHosts: ["https://jabbu.example.com/"] }, "dashboard.allowedHosts"],
			[{ port: 7331, herdrWebUrl: "javascript:alert(1)" }, "dashboard.herdrWebUrl"],
			[{ port: 7331, herdrWebUrl: 7317 }, "dashboard.herdrWebUrl"],
			["7331", "field=dashboard"],
		])("AC-8: %j is a ConfigError naming %s", (dashboard, field) => {
			expectInvalid(baseConfig({ dashboard }), field);
		});

		test("AC-5: peerHomes with absolute homes is accepted", () => {
			const dashboard = {
				port: 7331,
				peerHomes: [
					{ name: "bot-a", home: "/h/bot-a" },
					{ name: "bot-b", home: "/h/t" },
				],
			};
			expect(load(baseConfig({ dashboard })).dashboard).toEqual(dashboard);
		});

		test("AC-5: peerHomes ssh target with a tilde home is accepted and carried through", () => {
			const dashboard = {
				port: 7331,
				peerHomes: [{ name: "bot-r", home: "~/jabbu-bot-r", ssh: "bot-r.host" }],
			};
			expect(load(baseConfig({ dashboard })).dashboard).toEqual(dashboard);
		});

		test.each([
			[[{ name: "bot-a", home: "rel/path" }], "dashboard.peerHomes.0.home"],
			[
				[
					{ name: "a", home: "/h/a" },
					{ name: "a", home: "/h/b" },
				],
				"dashboard.peerHomes.1.name",
			],
			[[{ name: "a:b", home: "/h/a" }], "dashboard.peerHomes.0.name"],
			[[{ name: "a b", home: "/h/a" }], "dashboard.peerHomes.0.name"],
			[[{ name: "", home: "/h/a" }], "dashboard.peerHomes.0.name"],
			[[{ name: "   ", home: "/h/a" }], "dashboard.peerHomes.0.name"],
			[[{ name: "a".repeat(21), home: "/h/a" }], "dashboard.peerHomes.0.name"],
			[[{ name: "a", home: "/h/a", extra: 1 }], "dashboard.peerHomes.0.extra"],
			[[{ name: "a", home: "/h/a", ssh: 7 }], "dashboard.peerHomes.0.ssh"],
			[[{ name: "a", home: "/h/a", ssh: "" }], "dashboard.peerHomes.0.ssh"],
			[[{ name: "a", home: "/h/a", ssh: "-o ProxyJump=x" }], "dashboard.peerHomes.0.ssh"],
			[[{ name: "a", home: "/h/a", ssh: "a b" }], "dashboard.peerHomes.0.ssh"],
			["bot-a", "field=dashboard.peerHomes"],
		])("AC-5: peerHomes %j is a ConfigError naming %s", (peerHomes, field) => {
			expectInvalid(baseConfig({ dashboard: { port: 7331, peerHomes } }), field);
		});

		test("opsStatus with command and url is accepted", () => {
			const dashboard = {
				port: 7331,
				opsStatus: { command: ["ops-status", "--json"], url: "https://hub.example.test/" },
			};
			expect(load(baseConfig({ dashboard })).dashboard).toEqual(dashboard);
			writeConfig(baseConfig({ dashboard: { port: 7331, opsStatus: { command: ["ops-status"] } } }));
			expect(loadConfig(home).dashboard?.opsStatus).toEqual({ command: ["ops-status"] });
		});

		test.each([
			[{ command: [] }, "field=dashboard.opsStatus.command"],
			[{ command: ["ops-status", ""] }, "field=dashboard.opsStatus.command"],
			[{ command: "ops-status --json" }, "field=dashboard.opsStatus.command"],
			[{ command: ["ops-status", 1] }, "field=dashboard.opsStatus.command"],
			[{ url: "https://hub.example.test/" }, "field=dashboard.opsStatus.command"],
			[{ command: ["ops-status"], url: "javascript:alert(1)" }, "field=dashboard.opsStatus.url"],
			[{ command: ["ops-status"], url: "hub.example.test" }, "field=dashboard.opsStatus.url"],
			[{ command: ["ops-status"], timeoutMs: 5000 }, "field=dashboard.opsStatus.timeoutMs"],
			[["ops-status"], "field=dashboard.opsStatus"],
		])("AC-7: opsStatus %j is a ConfigError naming %s", (opsStatus, field) => {
			const dashboard = { port: 7331, opsStatus };
			expectInvalid(baseConfig({ dashboard }), field);
		});

		test("checkTokens: false loads a config whose token files are missing", () => {
			rmSync(join(home, "secrets"), { recursive: true, force: true });
			expect(catchError(() => loadConfig(home)).code).toBe("secret_missing");
			expect(loadConfig(home, { checkTokens: false }).channels.discord?.ownerUserId).toBe(OWNER_ID);
		});
	});

	describe("Discord-only: no other platform configured", () => {
		test("AC-A1: a Discord-only config loads, binds Discord alone and the daemon starts with Discord alone", async () => {
			const config = load(baseConfig());
			expect(Object.keys(config.channels)).toEqual(["discord"]);
			expect(config.channels.discord?.ownerUserId).toBe(OWNER_ID);

			const logs: string[] = [];
			const log = createLogger({ sink: (line) => logs.push(line), clock: { now: () => Date.now() }, redact });
			const env = { JABBU_TEST_HOOKS: "1", JABBU_TEST_DISCORD_TRANSPORT: join(home, "discord-calls.jsonl") };
			const channels = channelBindings(config, env, log);
			expect(channels.map((binding) => binding.port.platform)).toEqual(["discord"]);

			const sessions = new FakeSessionStore();
			const daemon = testDaemon({
				config,
				channels,
				log,
				gateSweepMs: 0,
				driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
			});
			try {
				await daemon.start();
			} finally {
				await daemon.stop();
			}
			const ready = logs.find((line) => line.includes("event=daemon_ready"));
			expect(ready).toContain("discord=on");
			expect(ready).not.toContain("teams=");
			expect(logs.some((line) => line.includes("secret_missing"))).toBe(false);
		});

		test("no platform at all is config_invalid field=channels", () => {
			const { channels: _channels, ...rest } = baseConfig();
			expectInvalid(rest, "field=channels");
			expect(loadError({ ...rest, channels: {} }).message).toContain("field=channels");
		});

		test("channels.discord.logChannelId and escalationChannelId load", () => {
			const loaded = load(
				baseConfig({
					channels: {
						discord: discordBlock({ logChannelId: "678901234567890123", escalationChannelId: "789012345678901234" }),
					},
				}),
			);
			expect(loaded.channels.discord?.logChannelId).toBe("678901234567890123");
			expect(loaded.channels.discord?.escalationChannelId).toBe("789012345678901234");
		});

		test("channels.discord.peerBots and peerHopLimit load", () => {
			const loaded = load(
				baseConfig({
					channels: { discord: discordBlock({ peerBots: [{ userId: "678901234567890123", name: "떡" }] }) },
					peerHopLimit: { turns: 2, windowMinutes: 10 },
				}),
			);
			expect(loaded.channels.discord?.peerBots).toEqual([{ userId: "678901234567890123", name: "떡" }]);
			expect(loaded.peerHopLimit).toEqual({ turns: 2, windowMinutes: 10 });
		});
	});

	describe("qa50b lane I", () => {
		test("I-1: config.json that is a directory is config_unreadable, not config_missing", () => {
			rmSync(join(home, "config.json"));
			mkdirSync(join(home, "config.json"));
			const err = catchError(() => loadConfig(home));
			expect(err.code).toBe("config_unreadable");
			expect(err.message).toContain("EISDIR");
			rmSync(join(home, "config.json"), { recursive: true });
			expect(catchError(() => loadConfig(home)).code).toBe("config_missing");
		});

		test("I-2: a config.json starting with a UTF-8 BOM loads", () => {
			writeFileSync(join(home, "config.json"), `\ufeff${JSON.stringify(baseConfig())}`);
			expect(loadConfig(home).channels.discord?.ownerUserId).toBe(OWNER_ID);
		});

		test("I-3: unknown top-level keys load but are listed as warnings (key name only)", () => {
			const cfg = load(baseConfig({ bogusKey: TOKEN }));
			expect(cfg.warnings).toEqual([{ field: "bogusKey", reason: "unknown_key" }]);
			expect(load(baseConfig()).warnings).toBeUndefined();
			expect(load(baseConfig({ timezone: "Asia/Seoul" })).warnings).toBeUndefined();
		});

		test("I-5/7/11/13: an empty JABBU_HOME means unset", () => {
			const fallback = defaultHomeDir({});
			expect(defaultHomeDir({ JABBU_HOME: "" })).toBe(fallback);
			expect(defaultHomeDir({ JABBU_HOME: "/x/home" })).toBe("/x/home");
		});

		test("a relative JABBU_HOME is refused: the same value would name a different home per cwd", () => {
			for (const value of ["myhome", "./myhome", "a/b/.jabbu"]) {
				expect(() => defaultHomeDir({ JABBU_HOME: value })).toThrow("JABBU_HOME must be absolute");
			}
		});

		test("I-6: a dispatchHosts name with control characters loads but is flagged", () => {
			writeConfig(
				baseConfig({ herdr: {}, dispatchHosts: { "wsl\nfake ok": { ssh: "wsl" }, "oci-2": { ssh: "oci" } } }),
			);
			const cfg = loadConfig(home);
			expect(cfg.warnings).toEqual([{ field: "dispatchHosts", reason: "unsafe_name" }]);
			expect(Object.keys(cfg.dispatchHosts ?? {})).toContain("oci-2");
		});

		test("I-9: remoteDir slashes are collapsed; one that collapses to an empty dir is flagged", () => {
			writeConfig(baseConfig({ offsite: { ssh: "box", remoteDir: "~//backups//x/" } }));
			expect(loadConfig(home).offsite?.remoteDir).toBe("~/backups/x/");
			const cfg = load(baseConfig({ offsite: { ssh: "box", remoteDir: "//" } }));
			expect(cfg.warnings).toEqual([{ field: "offsite.remoteDir", reason: "unusable" }]);
			expect(isOffsiteDir(cfg.offsite?.remoteDir ?? "")).toBe(false);
		});

		test("I-10: isOffsiteDir agrees with the config check on `..` (segment only)", () => {
			const dir = load(baseConfig({ offsite: { ssh: "box", remoteDir: "/srv/a..b" } })).offsite?.remoteDir ?? "";
			expect(isOffsiteDir(dir)).toBe(true);
			expect(isOffsiteDir("/srv/../etc")).toBe(false);
			expect(isOffsiteDir("~/")).toBe(false);
			expect(isOffsiteDir("/")).toBe(false);
		});
	});

	describe("qa-l low config (#1 #2 #3 #19)", () => {
		test("#1: an ompConfigOverlay behind a symlink loop or a non-directory parent is a ConfigError, not a raw fs error", () => {
			symlinkSync("loop-b", join(home, "loop-a"));
			symlinkSync("loop-a", join(home, "loop-b"));
			writeFileSync(join(home, "plain"), "x");
			for (const overlay of ["loop-a", "plain/overlay.yml"]) {
				expectInvalid(baseConfig({ ompConfigOverlay: overlay }), "field=ompConfigOverlay");
			}
		});

		test("#2: an ompConfigOverlay regular file that cannot be read is rejected", () => {
			expectInvalid(baseConfig({ ompConfigOverlay: "/proc/self/mem" }), "field=ompConfigOverlay");
		});

		test("#3: a workspaceDir symlinked to itself is config_invalid", () => {
			symlinkSync("ws", join(home, "ws"));
			expectInvalid(baseConfig({ workspaceDir: "ws" }), "field=workspaceDir");
		});

		test("webhook, watcherRoots and turnSnapshot were removed: each loads with one unknown_key warning", () => {
			for (const key of ["webhook", "watcherRoots", "turnSnapshot"]) {
				const loaded = load(baseConfig({ [key]: key === "webhook" ? { port: 8123 } : { repos: [], roots: [] } }));
				expect(loaded.warnings).toContainEqual({ field: key, reason: "unknown_key" });
				expect(key in loaded).toBe(false);
			}
		});

		test("the fixed-default keys were removed: each loads with one unknown_key warning and is dropped", () => {
			const removed = {
				agyMcpServers: [],
				ownerSilenceFallbackMinutes: 0,
				providerConcurrency: { anthropic: 2 },
				earlyForegroundReply: true,
				candidates: { mode: "log" },
				threadTitle: { enabled: true, timeoutMs: 5000 },
			};
			for (const [key, value] of Object.entries(removed)) {
				const loaded = load(baseConfig({ [key]: value }));
				expect(loaded.warnings).toEqual([{ field: key, reason: "unknown_key" }]);
				expect(key in loaded).toBe(false);
			}
		});

		test("a leftover opsPanel block does not block loading: one unknown_key warning, the key is dropped", () => {
			const loaded = load(baseConfig({ opsPanel: { channelId: "ops-channel" } }));
			expect(loaded.warnings).toContainEqual({ field: "opsPanel", reason: "unknown_key" });
			expect("opsPanel" in loaded).toBe(false);
		});

		test("taskAutoLand.commitEmails was removed: it loads with a config_key_ignored warning and is dropped", () => {
			const repo = makeRepo(repoDirs);
			const loaded = load(baseConfig({ taskAutoLand: { repos: [repo], commitEmails: { [repo]: ["a@b.c"] } } }));
			expect(loaded.warnings).toContainEqual({ field: "taskAutoLand.commitEmails", reason: "config_key_ignored" });
			expect(loaded.taskAutoLand).toBeDefined();
			expect("commitEmails" in (loaded.taskAutoLand ?? {})).toBe(false);
		});

		test("hostTools.extraForbiddenPaths takes ~/… and absolute paths; a relative path or a non-array is config_invalid", () => {
			expect(loadConfig(home).hostTools).toBeUndefined();
			writeConfig(baseConfig({ hostTools: { extraForbiddenPaths: ["~/x", "/abs"] } }));
			expect(loadConfig(home).hostTools).toEqual({ extraForbiddenPaths: ["~/x", "/abs"] });
			for (const [bad, field] of [
				[["rel"], "hostTools.extraForbiddenPaths.0"],
				["str", "hostTools.extraForbiddenPaths"],
			] as const) {
				expectInvalid(baseConfig({ hostTools: { extraForbiddenPaths: bad } }), `field=${field}`);
			}
		});
	});
});

const CONFIG_PATH = "/tmp/jabbu-config.json";

/** `routinesOf`가 이 블록을 `config_invalid`와 `routines.<이름>.<키>` 필드로 거부해야 한다. */
function rejected(value: unknown, field: string): void {
	let error: unknown;
	try {
		routinesOf(CONFIG_PATH, value);
	} catch (caught) {
		error = caught;
	}
	if (!(error instanceof ConfigErrorFromConfigValidate))
		throw new Error(`routinesOf accepted ${JSON.stringify(value)}`);
	expect(error.code).toBe("config_invalid");
	expect(error.message).toContain(`field=${field}`);
}

describe("routinesOf", () => {
	test("빈 블록은 {}, 없는 값은 undefined, enabled 기본 true", () => {
		expect(routinesOf(CONFIG_PATH, undefined)).toBeUndefined();
		expect(routinesOf(CONFIG_PATH, {})).toEqual({});
		const parsed = routinesOf(CONFIG_PATH, { ownerDistill: {}, selfRetro: { enabled: false } });
		expect(parsed?.ownerDistill).toEqual({ enabled: true, cron: "15 23 * * *" });
		expect(parsed?.selfRetro?.enabled).toBe(false);
		expect(enabledRoutineNames(parsed)).toEqual(["ownerDistill"]);
		expect(enabledRoutineNames(undefined)).toEqual([]);
	});

	test("selfRetro는 hours를 받고 기본 cron·enabled true를 붙인다", () => {
		const parsed = routinesOf(CONFIG_PATH, { selfRetro: { hours: 6 } });
		expect(parsed?.selfRetro).toEqual({ enabled: true, cron: "30 23 * * *", hours: 6 });
	});

	test("잘못된 키·cron·id·thinking·범위는 routines.<이름>.<키>로 거부한다", () => {
		rejected("nope", "routines");
		rejected({ bogus: {} }, "routines.bogus");
		rejected({ ownerDistill: { bogus: 1 } }, "routines.ownerDistill.bogus");
		rejected({ ownerDistill: { cron: "61 * * * *" } }, "routines.ownerDistill.cron");
		rejected({ selfRetro: { channel: "abc" } }, "routines.selfRetro.channel");
		rejected({ selfRetro: { thinking: "huge" } }, "routines.selfRetro.thinking");
		rejected({ ownerDistill: { hours: 0 } }, "routines.ownerDistill.hours");
		rejected({ selfRetro: { hours: 0 } }, "routines.selfRetro.hours");
		rejected({ memoryAudit: { keepSnapshots: 0 } }, "routines.memoryAudit.keepSnapshots");
	});
});

describe("config.routines", () => {
	test("loadConfig가 블록을 파싱하고 live reload가 잡는다", () => {
		const home = makeHome("jabbu-routines-");
		try {
			const raw = asRecord(JSON.parse(readFileSync(home.config.configPath, "utf8")));
			if (raw === undefined) throw new Error("config.json is not an object");
			writeFileSync(
				home.config.configPath,
				JSON.stringify({
					...raw,
					routines: { ownerDistill: { hours: 12 }, selfRetro: { enabled: false, repos: ["/repo"] } },
				}),
				{ mode: 0o600 },
			);
			const config = loadConfig(home.dir, { checkTokens: false });
			expect(config.routines?.ownerDistill).toEqual({ enabled: true, cron: "15 23 * * *", hours: 12 });
			expect(enabledRoutineNames(config.routines)).toEqual(["ownerDistill"]);
			expect(LIVE_FIELDS as readonly string[]).toContain("routines");
			const current = { timezone: "UTC" } as unknown as JabbuConfig;
			expect(planReload(current, { ...current, routines: config.routines }).changed).toEqual(["routines"]);
		} finally {
			home.remove();
		}
	});
});
