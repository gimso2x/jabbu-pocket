import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import type { Daemon } from "../src/daemon/daemon";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { discordBinding, makeHome, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

let home: TestHome;
let daemon: Daemon | undefined;
let lines: string[];

beforeEach(() => {
	home = makeHome("jabbu-reload-files-");
	lines = [];
});
afterEach(async () => {
	await daemon?.stop();
	daemon = undefined;
	home.remove();
});

function patchConfig(patch: Record<string, unknown>): void {
	const path = join(home.dir, "config.json");
	writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...patch }), { mode: 0o600 });
}

async function start(): Promise<Daemon> {
	const clock = { now: () => Date.now() };
	const sessions = new FakeSessionStore();
	daemon = testDaemon({
		config: loadConfig(home.dir),
		channels: [discordBinding(new WaitingDiscordTransport())],
		clock,
		log: createLogger({ sink: (line) => void lines.push(line), clock, redact }),
		bootId: "boot-files",
		sweepMs: 3_600_000,
		gateSweepMs: 0,
		driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
	});
	await daemon.start();
	return daemon;
}

const token = () => join(home.dir, "secrets", "discord-bot-token");
const overlay = () => join(home.dir, "extra.omp.yml");

describe("reload refuses a config.json whose boot files are gone", () => {
	/** The reload answers a failure naming the file, and the running config stays. */
	function expectRefused(running: Daemon, patch: Record<string, unknown>, named: string): void {
		patchConfig({ ...patch, recallEnabled: false });
		const result = running.reloadConfig("ipc");
		expect(result.ok).toBe(false);
		expect(result).not.toHaveProperty("partial");
		expect(result.ok ? "" : result.error).toContain(named);
		expect(lines.some((line) => line.includes("config_reload_failed"))).toBe(true);
		expect(lines.some((line) => line.includes("config_reloaded"))).toBe(false);
	}

	test("a missing ompConfigOverlay", async () => {
		const running = await start();
		expectRefused(running, { ompConfigOverlay: "extra.omp.yml" }, overlay());
	});

	test("an ompConfigOverlay that is a directory", async () => {
		const running = await start();
		mkdirSync(overlay());
		expectRefused(running, { ompConfigOverlay: "extra.omp.yml" }, overlay());
	});

	test("a missing botTokenFile", async () => {
		const running = await start();
		rmSync(token());
		expectRefused(running, {}, token());
	});

	test("after the file is back, the next reload applies", async () => {
		const running = await start();
		expectRefused(running, { ompConfigOverlay: "extra.omp.yml" }, overlay());
		writeFileSync(overlay(), "");
		expect(running.reloadConfig("ipc")).toMatchObject({ ok: true, restartRequired: ["ompConfigOverlay"] });
	});

	test("the token file is not read: an empty one with another mode still reloads", async () => {
		const running = await start();
		writeFileSync(token(), "");
		chmodSync(token(), 0o000);
		patchConfig({ recallEnabled: false });
		expect(running.reloadConfig("ipc")).toMatchObject({ ok: true, changed: ["recallEnabled"] });
	});

	test("a missing preset overlay and missing repositories do not block it", async () => {
		const running = await start();
		const repo = join(home.dir, "no-such-repo");
		patchConfig({
			recallEnabled: false,
			presets: { alt: { ompConfigOverlay: "no-such.omp.yml" } },
			taskAutoLand: { repos: [repo] },
			lanes: { land: { [repo]: {} } },
			wikiNotes: { client: join(home.dir, "wiki"), repos: [repo] },
		});
		expect(running.reloadConfig("ipc")).toMatchObject({ ok: true });
	});
});
