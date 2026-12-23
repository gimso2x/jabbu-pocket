import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { loadConfig } from "../src/config";
import type { Daemon } from "../src/daemon/daemon";
import { runDoctor } from "../src/daemon/doctor";
import { resolvePeer } from "../src/dashboard/peer-config";
import { createLogger } from "../src/log";
import { writeFreeze } from "../src/ops/freeze";
import { restoreLastGoodDetail } from "../src/ops/last-good";
import { redact } from "../src/redact";
import { seedDb } from "./helpers/backup-fixtures";
import { discordBinding, GUILD, makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { runCliCaptured } from "./helpers/cli-captured";
import { testDaemon } from "./helpers/disk";
import { OFFLINE_DOCTOR } from "./helpers/doctor-network";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

let home: TestHome;
let daemon: Daemon | undefined;
let lines: string[];

beforeEach(() => {
	home = makeHome("jabbu-ccb-settings-");
	lines = [];
});
afterEach(async () => {
	await daemon?.stop();
	daemon = undefined;
	home.remove();
});

const configPath = () => join(home.dir, "config.json");
const lastGood = () => join(home.dir, "config.json.last-good");
const missingRepo = () => join(home.dir, "gone-repo");

function patchConfig(patch: Record<string, unknown>): void {
	writeFileSync(configPath(), JSON.stringify({ ...JSON.parse(readFileSync(configPath(), "utf8")), ...patch }), {
		mode: 0o600,
	});
}

const cli = (args: string[], dir = home.dir) =>
	runCliCaptured(args, { ...process.env, JABBU_HOME: dir, JABBU_TEST_HOOKS: "1", JABBU_TEST_HOST_LOAD: "idle" });

async function start(): Promise<Daemon> {
	const clock = { now: () => Date.now() };
	const sessions = new FakeSessionStore();
	daemon = testDaemon({
		config: loadConfig(home.dir),
		channels: [discordBinding(new WaitingDiscordTransport())],
		clock,
		log: createLogger({ sink: (line) => void lines.push(line), clock, redact }),
		bootId: "boot-ccb",
		sweepMs: 3_600_000,
		gateSweepMs: 0,
		driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
	});
	await daemon.start();
	return daemon;
}

async function doctorLines(): Promise<string[]> {
	const out: string[] = [];
	await runDoctor(home.dir, (line) => void out.push(line), undefined, OFFLINE_DOCTOR);
	return out;
}

describe("a morningBrief cron whose date never comes", () => {
	test("the daemon starts and warns, and doctor warns", async () => {
		patchConfig({ morningBrief: { cron: "0 0 30 2 *" } });
		await start();
		expect(lines.some((line) => /config_warning .*field=morningBrief\.cron reason=never_fires/.test(line))).toBe(true);
		expect(await doctorLines()).toContain("warn config: morningBrief.cron (never_fires)");
	});

	test("a cron that fires, even once in four years, has no warning, and a malformed one is still refused", () => {
		for (const cron of ["0 9 * * *", "0 0 29 2 *"]) {
			patchConfig({ morningBrief: { cron } });
			expect(loadConfig(home.dir).warnings ?? [], cron).toEqual([]);
		}
		patchConfig({ morningBrief: { cron: "0 0 32 2 *" } });
		expect(() => loadConfig(home.dir)).toThrow("field=morningBrief.cron");
	});
});

describe("commands that only read settings", () => {
	const breakBootFiles = () => {
		patchConfig({
			lanes: { land: { [missingRepo()]: { mode: "pr" } } },
			wikiNotes: { client: "/srv/wiki-client", repos: [missingRepo()] },
			ompConfigOverlay: "gone.yml",
			timezone: "Asia/Tokyo",
			maxBundleBytes: 123_456_789,
		});
		rmSync(join(home.dir, "secrets", "discord-bot-token"));
	};

	test("backup, gc, gates and status work with a missing repository, overlay and token file", async () => {
		seedDb(home.dir);
		breakBootFiles();
		const backup = await cli(["backup"]);
		expect(backup.stderr).toBe("");
		expect(backup.code).toBe(0);
		expect((await cli(["gc", "--dry-run"])).stderr).not.toContain("config_invalid");
		expect((await cli(["gates"])).stdout).not.toContain("gates_done error=");
		expect((await cli(["status"])).stderr).not.toContain("config unreadable");
	});

	test("a peer install is read with its own workspace and zone", () => {
		breakBootFiles();
		const peer = resolvePeer("peer", home.dir, "UTC");
		expect(peer.configError).toBeUndefined();
		expect(peer.timezone).toBe("Asia/Tokyo");
	});

	test("broken JSON and a wrong value still stop them", async () => {
		seedDb(home.dir);
		patchConfig({ maxBundleBytes: "big" });
		const wrong = await cli(["backup"]);
		expect(wrong.code).toBe(1);
		expect(wrong.stderr).toContain("field=maxBundleBytes");
		writeFileSync(configPath(), "{", { mode: 0o600 });
		expect((await cli(["gc"])).stderr).toContain("config_invalid_json");
		expect((await cli(["gates"])).code).toBe(2);
	});

	test("a daemon start still refuses each, and doctor still names it", async () => {
		patchConfig({ lanes: { land: { [missingRepo()]: { mode: "pr" } } } });
		expect(() => loadConfig(home.dir)).toThrow(`field=lanes.land.${missingRepo()}`);
		expect((await doctorLines()).some((line) => line.startsWith("fail") && line.includes(missingRepo()))).toBe(true);
		patchConfig({ lanes: undefined, ompConfigOverlay: "gone.yml" });
		expect(() => loadConfig(home.dir)).toThrow("field=ompConfigOverlay");
		expect((await doctorLines()).some((line) => line.startsWith("fail") && line.includes("gone.yml"))).toBe(true);
		patchConfig({ ompConfigOverlay: undefined });
		rmSync(join(home.dir, "secrets", "discord-bot-token"));
		expect(() => loadConfig(home.dir)).toThrow("secret_missing");
		expect((await doctorLines()).some((line) => line.startsWith("fail") && line.includes("discord-bot-token"))).toBe(
			true,
		);
	});
});

describe("reload and the rollback config", () => {
	test("a config the next start would refuse is applied but not kept as last-good", async () => {
		const running = await start();
		rmSync(lastGood(), { force: true });
		patchConfig({ recallEnabled: false, lanes: { land: { [missingRepo()]: { mode: "pr" } } } });
		expect(running.reloadConfig("ipc").ok).toBe(true);
		expect(existsSync(lastGood())).toBe(false);
		const skipped = lines.find((line) => line.includes("last_good_config_skipped"));
		expect(skipped).toContain("reason=boot_check_failed");
		expect(skipped).toContain("lanes.land");
	});

	test("a config whose workspace is gone is not kept either", async () => {
		const running = await start();
		rmSync(lastGood(), { force: true });
		rmSync(join(home.dir, "workspace"), { recursive: true });
		patchConfig({ recallEnabled: false });
		expect(running.reloadConfig("ipc").ok).toBe(true);
		expect(existsSync(lastGood())).toBe(false);
		expect(lines.find((line) => line.includes("last_good_config_skipped"))).toContain("workspace missing");
	});

	test("a config that passes the start checks is kept", async () => {
		const running = await start();
		rmSync(lastGood(), { force: true });
		patchConfig({ recallEnabled: false });
		expect(running.reloadConfig("ipc").ok).toBe(true);
		expect(readFileSync(lastGood(), "utf8")).toBe(readFileSync(configPath(), "utf8"));
	});
});

describe("live Discord policy keys edited together with another channels key", () => {
	const patchDiscord = (patch: Record<string, unknown>) => {
		const { channels } = JSON.parse(readFileSync(configPath(), "utf8"));
		patchConfig({ channels: { ...channels, discord: { ...channels.discord, ...patch } } });
	};

	test("reload says that the whole channels change waits for a restart, and status keeps saying so", async () => {
		await start();
		patchDiscord({ guildIds: [GUILD], logChannelId: "300000000000000009" });
		const run = await cli(["reload"]);
		expect(run.code).toBe(0);
		const [first, second] = run.stdout.split("\n");
		expect(first).toBe("config_reloaded changed=- restart_required=channels cli=-");
		expect(second).toContain("guildIds, mentionFreeChannels, requireMention, idleThreadArchive");
		expect((await cli(["status"])).stdout).toContain("재시작 필요 channels(함께 고친 접속 정책 키도 재시작 때 반영)");
	});

	test("the policy keys alone still apply live and print no such line", async () => {
		await start();
		patchDiscord({ guildIds: [GUILD] });
		const run = await cli(["reload"]);
		expect(run.stdout).toBe("config_reloaded changed=channels.discord.guildIds restart_required=- cli=-\n");
	});
});

describe("workspaceDir inside a directory jabbu fills and prunes", () => {
	const MANAGED = ["lanes", "media", "sessions", "backups", "session-backups", "logs", "standby", "reviews", "repair"];

	test("loadConfig refuses it and names a usable value", () => {
		for (const name of MANAGED) {
			for (const workspaceDir of [name, `${name}/mine`]) {
				patchConfig({ workspaceDir });
				expect(() => loadConfig(home.dir), workspaceDir).toThrow(`field=workspaceDir overlaps ${name}/`);
			}
			expect(() => loadConfig(home.dir)).toThrow(join(home.dir, "workspace"));
		}
	});

	test("a last-good recorded before the rule is not restored", () => {
		for (const [workspaceDir, restored] of [
			[join(home.dir, "lanes", "ws"), false],
			["media/ws", false],
			[join(home.dir, "workspace"), true],
			["workspace", true],
		] as const) {
			const now = readFileSync(configPath(), "utf8");
			writeFileSync(lastGood(), JSON.stringify({ ...JSON.parse(now), workspaceDir }));
			const detail = restoreLastGoodDetail(configPath(), lastGood());
			expect(detail, workspaceDir).toContain(restored ? "config restored" : "invalid, not restored");
			expect(readFileSync(configPath(), "utf8") === now, workspaceDir).toBe(!restored);
		}
	});

	test("a link in either direction does not hide it", () => {
		mkdirSync(join(home.dir, "lanes", "ws"), { recursive: true });
		symlinkSync(join(home.dir, "lanes", "ws"), join(home.dir, "linked"));
		patchConfig({ workspaceDir: "linked" });
		expect(() => loadConfig(home.dir)).toThrow("overlaps lanes/");
		mkdirSync(join(home.dir, "workspace", "bk"), { recursive: true });
		symlinkSync(join(home.dir, "workspace", "bk"), join(home.dir, "backups"));
		patchConfig({ workspaceDir: "workspace" });
		expect(() => loadConfig(home.dir)).toThrow("overlaps backups/");
	});

	test("init refuses it before creating anything", async () => {
		const fresh = join(home.dir, "fresh");
		const run = await runCliCaptured(
			[
				"init",
				"--owner",
				OWNER,
				"--app-id",
				"600000000000000000",
				"--workspace",
				join(fresh, "media", "x"),
				"--omp",
				join(home.dir, "fake-omp"),
			],
			{ ...process.env, JABBU_HOME: fresh },
		);
		expect(run.stderr).toContain("overlaps media/");
		expect(run.stderr).toContain(join(fresh, "workspace"));
		expect(run.code).not.toBe(0);
		expect(existsSync(fresh)).toBe(false);
	});

	test("the default, a sibling with a similar name and an outside directory still load", () => {
		for (const workspaceDir of [
			"workspace",
			"lanes-mine",
			"my/logs",
			join(dirname(home.dir), `${basename(home.dir)}-ws`),
		]) {
			patchConfig({ workspaceDir });
			expect(loadConfig(home.dir).workspaceDir, workspaceDir).toEndWith(basename(workspaceDir));
		}
	});
});

describe("unfreeze on a home that is not there", () => {
	test("a mistyped JABBU_HOME is an error, not `not frozen`", async () => {
		const typo = join(home.dir, "typo");
		const run = await cli(["unfreeze"], typo);
		expect(run.code).toBe(1);
		expect(run.stdout).toBe("");
		expect(run.stderr).toBe(`unfreeze: no home at ${typo} (not a directory)\n`);
		writeFileSync(typo, "");
		expect((await cli(["unfreeze"], typo)).code).toBe(1);
	});

	test("a real home still answers `not frozen` and `unfrozen` with exit 0", async () => {
		expect(await cli(["unfreeze"])).toMatchObject({ code: 0, stdout: "not frozen\n" });
		writeFreeze(home.dir, { by: "cli", now: Date.now() });
		expect(await cli(["unfreeze"])).toMatchObject({ code: 0, stdout: "unfrozen\n" });
	});
});
