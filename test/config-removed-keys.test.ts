import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import type { Daemon } from "../src/daemon/daemon";
import { runDoctor } from "../src/daemon/doctor";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { discordBinding, makeHome, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { OFFLINE_DOCTOR } from "./helpers/doctor-network";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

const REMOVED_KEYS = [
	{ field: "routines", reason: "config_key_ignored" },
	{ field: "tern", reason: "config_key_ignored" },
	{ field: "channels.discord.awayAfter", reason: "config_key_ignored" },
	{ field: "channels.discord.awayChannelIds", reason: "config_key_ignored" },
] as const;

describe("removed config keys (routines, tern, away)", () => {
	let home: TestHome;
	let daemon: Daemon | undefined;

	beforeEach(() => {
		home = makeHome("jabbu-removed-keys-");
		daemon = undefined;
	});

	afterEach(async () => {
		await daemon?.stop();
		home.remove();
	});

	function writeConfig(extra: Record<string, unknown>, discordExtra: Record<string, unknown> = {}): void {
		const path = join(home.dir, "config.json");
		const base = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		const channels = base.channels as { discord: Record<string, unknown> };
		writeFileSync(
			path,
			JSON.stringify({
				...base,
				...extra,
				channels: { ...(base.channels as Record<string, unknown>), discord: { ...channels.discord, ...discordExtra } },
			}),
			{ mode: 0o600 },
		);
	}

	function startOldKeysConfig(): void {
		writeConfig(
			{ routines: { selfRetro: { enabled: true } }, tern: { host: "x", linkInFooter: true } },
			{ awayAfter: "90m", awayChannelIds: ["678901234567890123"] },
		);
	}

	test("loadConfig succeeds, warns config_key_ignored for the removed keys, and keeps unknown_key for typos", () => {
		startOldKeysConfig();
		writeConfig({ bogusKey: true });
		const cfg = loadConfig(home.dir, { checkTokens: false });
		for (const warning of REMOVED_KEYS) expect(cfg.warnings).toContainEqual(warning);
		expect(cfg.warnings).toContainEqual({ field: "bogusKey", reason: "unknown_key" });
		expect("routines" in cfg).toBe(false);
		expect("tern" in cfg).toBe(false);
		const discord = cfg.channels.discord as unknown as Record<string, unknown>;
		expect(discord.awayAfter).toBeUndefined();
		expect(discord.awayChannelIds).toBeUndefined();
	});

	test("daemon start succeeds and logs each removed key as config_key_ignored", async () => {
		startOldKeysConfig();
		const config = loadConfig(home.dir, { checkTokens: false });
		const lines: string[] = [];
		const clock = { now: () => Date.now() };
		const sessions = new FakeSessionStore();
		const started = testDaemon({
			config,
			channels: [discordBinding(new WaitingDiscordTransport())],
			clock,
			log: createLogger({ sink: (line) => void lines.push(line), clock, redact }),
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		daemon = started;
		await started.start();
		const warnings = lines.filter((line) => line.includes("event=config_warning"));
		for (const { field, reason } of REMOVED_KEYS) {
			expect(warnings.some((line) => line.includes(`field=${field}`) && line.includes(`reason=${reason}`))).toBe(true);
		}
		expect(lines.some((line) => line.includes("event=daemon_ready"))).toBe(true);
	});

	test("doctor succeeds and reports each removed key as a config_key_ignored warning", async () => {
		const cleanOut: string[] = [];
		const cleanCode = await runDoctor(home.dir, (line) => cleanOut.push(line), undefined, OFFLINE_DOCTOR);
		expect(cleanOut.filter((line) => line.startsWith("warn config:"))).toEqual([]);
		startOldKeysConfig();
		const out: string[] = [];
		const code = await runDoctor(home.dir, (line) => out.push(line), undefined, OFFLINE_DOCTOR);
		expect(code).toBe(cleanCode);
		for (const { field, reason } of REMOVED_KEYS) {
			expect(out).toContain(`warn config: ${field} (${reason})`);
		}
	});

	test("reload succeeds, returns and logs each removed key as config_key_ignored", async () => {
		const clean = loadConfig(home.dir, { checkTokens: false });
		const lines: string[] = [];
		const clock = { now: () => Date.now() };
		const sessions = new FakeSessionStore();
		const started = testDaemon({
			config: clean,
			channels: [discordBinding(new WaitingDiscordTransport())],
			clock,
			log: createLogger({ sink: (line) => void lines.push(line), clock, redact }),
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		daemon = started;
		await started.start();
		startOldKeysConfig();
		const result = started.reloadConfig("ipc");
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		for (const warning of REMOVED_KEYS) expect(result.warnings).toContainEqual(warning);
		const warnings = lines.filter((line) => line.includes("event=config_warning"));
		for (const { field, reason } of REMOVED_KEYS) {
			expect(warnings.some((line) => line.includes(`field=${field}`) && line.includes(`reason=${reason}`))).toBe(true);
		}
	});
});

describe("removed TASK worker config keys", () => {
	let home: TestHome;

	beforeEach(() => {
		home = makeHome("jabbu-removed-task-keys-");
	});

	afterEach(() => home.remove());

	function configWith(extra: Record<string, unknown>): void {
		const path = join(home.dir, "config.json");
		const base = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		writeFileSync(path, JSON.stringify({ ...base, ...extra }), { mode: 0o600 });
	}

	test.each([
		["workerOmpArgs", { workerOmpArgs: ["--prewalk"] }],
		["workerAgy", { workerAgy: { model: "gemini-4-hydrogen-high" } }],
		["dispatchHosts.wsl.recordsDir", { dispatchHosts: { wsl: { ssh: "wsl", recordsDir: "/home/u/records" } } }],
		["dispatchHosts.wsl.branchRules", { dispatchHosts: { wsl: { ssh: "wsl", branchRules: [] } } }],
	])("%s is refused naming the key and the removal note", (field, extra) => {
		configWith(extra);
		expect(() => loadConfig(home.dir, { checkTokens: false })).toThrow(
			`${field} (제거된 TASK 워커 설정: 키를 지운다 (긴 구현은 작업 레인))`,
		);
	});
});
