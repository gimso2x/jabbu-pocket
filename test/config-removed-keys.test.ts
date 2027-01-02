import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { makeRepo } from "./helpers/git-fixtures";

const REMOVED_KEYS = [
	{ field: "routines", reason: "config_key_ignored" },
	{ field: "tern", reason: "config_key_ignored" },
	{ field: "channels.discord.awayAfter", reason: "config_key_ignored" },
	{ field: "channels.discord.awayChannelIds", reason: "config_key_ignored" },
	{ field: "channels.discord.laneForumId", reason: "config_key_ignored" },
	{ field: "taskAutoLand.qa", reason: "config_key_ignored" },
	{ field: "dispatchPool", reason: "config_key_ignored" },
	{ field: "wikiNotes.turns", reason: "config_key_ignored" },
	{ field: "quotaGate", reason: "config_key_ignored" },
] as const;

describe("removed config keys (routines, tern, away, lane forum, lane QA, turn notes, quota gate)", () => {
	let home: TestHome;
	let daemon: Daemon | undefined;
	const repos: string[] = [];

	beforeEach(() => {
		home = makeHome("jabbu-removed-keys-");
		daemon = undefined;
	});

	afterEach(async () => {
		await daemon?.stop();
		home.remove();
		for (const repo of repos.splice(0)) rmSync(repo, { recursive: true, force: true });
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
			{
				routines: { selfRetro: { enabled: true } },
				tern: { host: "x", linkInFooter: true },
				taskAutoLand: { repos: ["/srv/not-checked-out"], qa: { overlay: "/srv/qa.omp.yml", model: "m" } },
				dispatchPool: { defaultAuto: true, qaOffload: true, qaFallbackLocal: false },
				wikiNotes: { client: "/srv/wiki-client", turns: false },
				quotaGate: { mode: "warn" },
			},
			{ awayAfter: "90m", awayChannelIds: ["678901234567890123"], laneForumId: "901234567890123456" },
		);
	}

	test("loadConfig succeeds, warns config_key_ignored for the removed keys, and keeps unknown_key for typos", () => {
		startOldKeysConfig();
		writeConfig({ bogusKey: true });
		const cfg = loadConfig(home.dir, { checkTokens: false });
		for (const warning of REMOVED_KEYS)
			expect(cfg.warnings?.filter((entry) => entry.field === warning.field)).toEqual([warning]);
		expect(cfg.warnings).toContainEqual({ field: "bogusKey", reason: "unknown_key" });
		expect("routines" in cfg).toBe(false);
		expect("tern" in cfg).toBe(false);
		const discord = cfg.channels.discord as unknown as Record<string, unknown>;
		expect(discord.awayAfter).toBeUndefined();
		expect(discord.awayChannelIds).toBeUndefined();
		expect("laneForumId" in discord).toBe(false);
		// The rest of each block still counts.
		expect("dispatchPool" in cfg).toBe(false);
		expect(cfg.wikiNotes).toEqual({ client: "/srv/wiki-client" });
	});

	test("a config with populated remote-worker keys of any shape loads, each key warned and dropped", () => {
		const pool = { enabled: true, weight: 10, maxWorkers: 4, minFreeMemGiB: 8, minFreeDiskGiB: 20 };
		const host = {
			ssh: "user@box",
			workDir: "~/work",
			description: "Linux x64",
			runtime: "ssh-omp",
			ompBin: "/usr/local/bin/omp",
			ompProfile: "worker",
			ompArgs: ["--thinking", "high"],
			memoryHigh: "8G",
			memoryMax: "12G",
			pool,
			repos: { "/srv/app": "/home/dev/app" },
		};
		const repo = makeRepo(repos);
		writeConfig({
			dispatchHosts: {
				one: host,
				two: { ...host, runtime: "herdr", herdrBin: "herdr", recordsDir: "/r", branchRules: [] },
				local: { ssh: "-oProxyCommand=x", unknown: 1 },
			},
			dispatchPool: { defaultAuto: true, simpleOffload: true, localLabel: "auto", probeTimeoutMs: 1 },
			presets: { claude: { label: "Claude", defaultDispatchHost: "nowhere" } },
			lanes: { land: { [repo]: { mode: "pr", remotes: { nowhere: "/home/dev/app" } } } },
		});
		const cfg = loadConfig(home.dir, { checkTokens: false });
		for (const field of [
			"dispatchHosts",
			"dispatchPool",
			"presets.claude.defaultDispatchHost",
			`lanes.land.${repo}.remotes`,
		])
			expect(cfg.warnings).toContainEqual({ field, reason: "config_key_ignored" });
		expect("dispatchHosts" in cfg).toBe(false);
		expect("dispatchPool" in cfg).toBe(false);
		expect(cfg.presets?.claude).toEqual({ label: "Claude" });
		expect(cfg.lanes?.land?.[repo]).toEqual({ mode: "pr" });
	});

	test("a taskAutoLand that asked for the removed QA is off as a whole: its lanes must not merge without the QA", () => {
		const repos = ["/srv/not-checked-out"];
		writeConfig({ taskAutoLand: { repos, maxRisk: "L1", review: { model: "m" }, qa: { model: "m" } } });
		const cfg = loadConfig(home.dir, { checkTokens: false });
		expect("taskAutoLand" in cfg).toBe(false);
		expect(cfg.warnings).toEqual([
			{ field: "taskAutoLand.qa", reason: "config_key_ignored" },
			{ field: "taskAutoLand", reason: "config_key_ignored" },
		]);
	});

	test("the removed keys are ignored whatever value they hold", () => {
		writeConfig(
			{
				dispatchPool: { qaOffload: "yes", qaFallbackLocal: 1 },
				wikiNotes: { client: "/c", turns: "no" },
				quotaGate: "hold",
			},
			{ laneForumId: 7 },
		);
		const cfg = loadConfig(home.dir, { checkTokens: false });
		expect(cfg.warnings?.map((warning) => warning.field).sort()).toEqual([
			"channels.discord.laneForumId",
			"dispatchPool",
			"quotaGate",
			"wikiNotes.turns",
		]);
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
		for (const warning of REMOVED_KEYS)
			expect(result.warnings?.filter((entry) => entry.field === warning.field)).toEqual([warning]);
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
	])("%s is refused naming the key and the removal note", (field, extra) => {
		configWith(extra);
		expect(() => loadConfig(home.dir, { checkTokens: false })).toThrow(
			`${field} (제거된 TASK 워커 설정: 키를 지운다 (긴 구현은 작업 레인))`,
		);
	});
});
