import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type JabbuConfig, loadConfig } from "../src/config";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonMorningBrief } from "../src/daemon/daemon-morning-brief";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { LIVE_FIELDS, planReload } from "../src/daemon/reload";
import { createLogger } from "../src/log";
import { ROOMY_STATFS } from "../src/ops/test-host-hooks";
import { redact } from "../src/redact";
import { Store } from "../src/store/db";
import { IDLE_HOST_LOAD } from "../src/turn/host-resources";
import { makeHome } from "./helpers/bot-home";

const MIN = 60_000;
// 2026-12-02 09:00 in Asia/Seoul is 00:00Z.
const SLOT = Date.parse("2026-12-02T00:00:00Z");

describe("DaemonMorningBrief schedule", () => {
	let home: string;
	let now: number;
	let store: Store;
	let notices: string[];
	let postOk: boolean;
	let config: Record<string, unknown>;
	let brief: DaemonMorningBrief;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-brief-daemon-"));
		now = SLOT - 60 * MIN;
		postOk = true;
		notices = [];
		const clock = { now: () => now };
		store = new Store({ path: join(home, "jabbu.db"), clock, timezone: "Asia/Seoul", redact });
		config = {
			homeDir: home,
			timezone: "Asia/Seoul",
			channels: { discord: { alertChannelId: "alert-channel" } },
			morningBrief: { cron: "0 9 * * *" },
		};
		const options = {
			config: config as unknown as JabbuConfig,
			statfs: ROOMY_STATFS,
			hostLoad: IDLE_HOST_LOAD,
		} as unknown as DaemonOptions;
		const ctx = {
			options,
			clock,
			log: createLogger({ sink: () => {}, clock, redact }),
			adapters: new Map([
				[
					"discord",
					{
						postNotice: async (channel: string, text: string) => {
							if (!postOk) return false;
							notices.push(`${channel}|${text}`);
							return true;
						},
					},
				],
			]),
			store,
		} as unknown as DaemonContext;
		brief = new DaemonMorningBrief(ctx);
	});

	afterEach(async () => {
		await brief.idle();
		store.close();
		rmSync(home, { recursive: true, force: true });
	});

	async function tick(): Promise<void> {
		brief.maybeTick();
		await brief.idle();
	}

	test("without the key nothing is posted and no stamp is written", async () => {
		delete config.morningBrief;
		now = SLOT + MIN;
		await tick();
		expect(notices).toEqual([]);
		expect(existsSync(join(home, "morning-brief.stamp"))).toBe(false);
	});

	test("the first tick only starts counting; the cron time in the configured zone then posts once to the alert target", async () => {
		await tick();
		expect(existsSync(join(home, "morning-brief.stamp"))).toBe(true);
		now = SLOT - MIN; // 08:59 Seoul: the UTC reading of "09:00" has not come and neither has the zone's
		await tick();
		expect(notices).toEqual([]);
		now = SLOT + 30_000;
		await tick();
		expect(notices).toHaveLength(1);
		expect(notices[0]).toStartWith("alert-channel|아침 브리핑 (");
		now += 5 * MIN;
		await tick();
		expect(notices).toHaveLength(1);
		now = SLOT + 24 * 60 * MIN + MIN;
		await tick();
		expect(notices).toHaveLength(2);
	});

	test("a failed post keeps the slot due, so the next sweep retries it", async () => {
		await tick();
		now = SLOT + MIN;
		postOk = false;
		await tick();
		expect(notices).toEqual([]);
		postOk = true;
		now += MIN;
		await tick();
		expect(notices).toHaveLength(1);
	});

	test("a slot missed by more than the grace period is skipped, not sent late", async () => {
		await tick();
		now = SLOT + 3 * 60 * MIN;
		await tick();
		expect(notices).toEqual([]);
		now += MIN;
		await tick();
		expect(notices).toEqual([]);
	});

	test("reload: removing the block stops the posts and adding it back resumes them", async () => {
		await tick();
		const saved = config.morningBrief;
		delete config.morningBrief;
		now = SLOT + MIN;
		await tick();
		expect(notices).toEqual([]);
		config.morningBrief = saved;
		await tick();
		expect(notices).toHaveLength(1);
	});

	test("morningBrief.channel sends the brief to that Discord channel instead of the alert target", async () => {
		config.morningBrief = { cron: "0 9 * * *", channel: "1573" };
		await tick();
		now = SLOT + MIN;
		await tick();
		expect(notices).toHaveLength(1);
		expect(notices[0]).toStartWith("1573|아침 브리핑 (");
	});

	test("the posted text honours morningBrief.since", async () => {
		config.morningBrief = { cron: "0 9 * * *", since: "6h" };
		await tick();
		now = SLOT + MIN;
		await tick();
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("03:01");
	});
});

describe("morningBrief reload classification", () => {
	test("is a live field: a changed block is reported as changed and applied, a removed block is dropped", () => {
		expect(LIVE_FIELDS as readonly string[]).toContain("morningBrief");
		const current = { timezone: "UTC", morningBrief: { cron: "0 9 * * *" } } as unknown as JabbuConfig;
		const changed = planReload(current, { ...current, morningBrief: { cron: "0 7 * * *" } });
		expect(changed.changed).toEqual(["morningBrief"]);
		expect(changed.next.morningBrief).toEqual({ cron: "0 7 * * *" });
		expect(changed.restartRequired).toEqual([]);
		const removed = planReload(current, { timezone: "UTC" } as unknown as JabbuConfig);
		expect(removed.changed).toEqual(["morningBrief"]);
		expect(removed.next.morningBrief).toBeUndefined();
	});
});

describe("morningBrief in config.json", () => {
	test("loadConfig keeps a valid block (cron defaulted) and rejects a bad cron, a bad since and an unknown key", () => {
		const home = makeHome("jabbu-brief-config-");
		try {
			const write = (patch: Record<string, unknown>) => {
				const current = JSON.parse(readFileSync(home.config.configPath, "utf8")) as Record<string, unknown>;
				writeFileSync(home.config.configPath, JSON.stringify({ ...current, ...patch }), { mode: 0o600 });
			};
			write({ morningBrief: { since: "12h" } });
			expect(loadConfig(home.dir, { checkTokens: false }).morningBrief).toEqual({ cron: "0 9 * * *", since: "12h" });
			write({ morningBrief: { cron: "61 * * * *" } });
			expect(() => loadConfig(home.dir, { checkTokens: false })).toThrow(/morningBrief\.cron/);
			write({ morningBrief: { since: "soon" } });
			expect(() => loadConfig(home.dir, { checkTokens: false })).toThrow(/morningBrief\.since/);
			write({ morningBrief: { bogus: 1 } });
			expect(() => loadConfig(home.dir, { checkTokens: false })).toThrow(/morningBrief\.bogus/);
		} finally {
			home.remove();
		}
	});
});
