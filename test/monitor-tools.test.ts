import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openBotStore } from "../src/core/origin";
import { Daemon } from "../src/daemon/daemon";
import { readStatusFromDb, summarizeMonitors } from "../src/daemon/status";
import { renderStatusText } from "../src/daemon/status-render";
import { laneOriginKey } from "../src/lanes/status";
import { createLogger } from "../src/log";
import { type MonitorLedger, monitorOrigin, openMonitorLedger } from "../src/monitors/ledger";
import { buildMonitorTools } from "../src/monitors/tools";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { buildFloorsPrompt } from "../src/safety/prompt";
import { IDLE_HOST_LOAD } from "../src/turn/host-resources";
import {
	CHANNEL,
	discordBinding,
	makeHome,
	OWNER_DM,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { daemonTestOptions, ROOMY_STATFS } from "./helpers/disk";

const ORIGIN = `discord/dm/${OWNER_DM}`;
const CHANNEL_ORIGIN = `discord/ch/${CHANNEL}`;
/** 2026-10-19 06:00:00 UTC = 15:00 in Asia/Seoul. */
const NOW = Date.parse("2026-10-19T06:00:00Z");
const log = createLogger({ sink: () => undefined, clock: { now: () => NOW }, redact });

let home: TestHome;
let ledger: MonitorLedger;

beforeEach(() => {
	home = makeHome("jabbu-monitor-tools-");
	mkdirSync(join(home.dir, "scripts"));
	ledger = openMonitorLedger(join(home.dir, "jabbu.db"), { now: () => NOW });
});

afterEach(() => {
	ledger.close();
	home.remove();
});

function tools(originKey = ORIGIN) {
	const built = buildMonitorTools({
		timezone: "Asia/Seoul",
		originKey,
		ledger,
		scriptsRoot: join(home.dir, "scripts"),
		log,
	});
	const get = (name: string) => {
		const tool = built.find((candidate) => candidate.name === name);
		if (!tool) throw new Error(`tool missing: ${name}`);
		return (params: Record<string, unknown>) => tool.execute(params, { signal: new AbortController().signal });
	};
	return {
		built,
		add: get("jabbu_monitor_add"),
		list: get("jabbu_monitor_list"),
		remove: get("jabbu_monitor_remove"),
	};
}

function tools2() {
	const built = buildMonitorTools({
		timezone: "Asia/Seoul",
		originKey: ORIGIN,
		ledger,
		scriptsRoot: join(home.dir, "scripts"),
		workspaceDir: home.config.workspaceDir,
		log,
	});
	const get = (name: string) => {
		const tool = built.find((candidate) => candidate.name === name);
		if (!tool) throw new Error(`tool missing: ${name}`);
		return (params: Record<string, unknown>) => tool.execute(params, { signal: new AbortController().signal });
	};
	return { add: get("jabbu_monitor_add"), list: get("jabbu_monitor_list") };
}

const AT = { kind: "at", at: "2026-10-19T15:05:00+09:00" };

describe("jabbu_monitor_add / list / remove", () => {
	test("add stores the monitor and returns the id with the next fire in Asia/Seoul", async () => {
		const { add } = tools();
		const result = await add({ name: "reminder", trigger: AT, instruction: "알려줘" });
		const [row] = ledger.listMonitors();
		expect(row).toMatchObject({ name: "reminder", overlap: "queue", enabled: true });
		expect(row?.trigger).toEqual({ kind: "at", at: "2026-10-19T06:05:00.000Z" });
		expect(result).toContain(row?.id ?? "?");
		expect(result).toContain("2026-10-19 15:05:00 Asia/Seoul");
	});

	test("an at without an offset is Seoul wall-clock time; a JSON-text trigger is accepted", async () => {
		const { add } = tools();
		await add({ name: "local", trigger: JSON.stringify({ kind: "at", at: "2026-10-19T16:00:00" }), instruction: "x" });
		expect(ledger.getMonitor("local")?.trigger).toEqual({ kind: "at", at: "2026-10-19T07:00:00.000Z" });
	});

	test("validation errors are thrown and nothing is stored", async () => {
		const { add } = tools();
		const outside = join(home.dir, "outside.sh");
		writeFileSync(outside, "#!/bin/sh\n");
		chmodSync(outside, 0o755);
		const bad: Array<[Record<string, unknown>, RegExp]> = [
			[{ name: "a", trigger: { kind: "cron", schedule: "61 * * * *" }, instruction: "x" }, /trigger/],
			[{ name: "a", trigger: { kind: "nope" }, instruction: "x" }, /trigger\.kind/],
			[{ name: "a", trigger: AT, instruction: "x".repeat(4001) }, /4000/],
			[{ name: "a", trigger: AT, instruction: "" }, /instruction/],
			[{ name: "a", trigger: AT, instruction: "x", overlap: "maybe" }, /overlap/],
			[{ name: "a", trigger: "{not json", instruction: "x" }, /trigger must be an object/],
			[
				{ name: "a", trigger: { kind: "script", command: [outside], intervalMs: 60_000 }, instruction: "x" },
				/scripts/i,
			],
			[{ name: "a", trigger: { kind: "script", command: ["x.sh"], intervalMs: 1000 }, instruction: "x" }, /intervalMs/],
		];
		for (const [params, message] of bad) await expect(add(params)).rejects.toThrow(message);
		expect(ledger.listMonitors()).toEqual([]);
	});

	test("a script under <home>/scripts is accepted; a duplicate name is refused", async () => {
		const { add } = tools();
		const script = join(home.dir, "scripts", "check.sh");
		writeFileSync(script, "#!/bin/sh\nexit 0\n");
		chmodSync(script, 0o755);
		await add({ name: "watch", trigger: { kind: "script", command: [script], intervalMs: 60_000 }, instruction: "x" });
		expect(ledger.getMonitor("watch")?.trigger.kind).toBe("script");
		await expect(add({ name: "watch", trigger: AT, instruction: "x" })).rejects.toThrow(/already exists/);
		expect(ledger.listMonitors()).toHaveLength(1);
	});

	test("deliver: add stores verbatim for a script and list shows each monitor's deliver mode", async () => {
		const { add, list } = tools();
		const script = join(home.dir, "scripts", "relay.sh");
		writeFileSync(script, "#!/bin/sh\nexit 0\n");
		chmodSync(script, 0o755);
		await add({
			name: "relay",
			trigger: { kind: "script", command: [script], intervalMs: 60_000 },
			instruction: "x",
			deliver: "verbatim",
		});
		await add({ name: "one", trigger: AT, instruction: "x" });
		// Both rows share the fixed clock's created_at, so list order falls back to the random id.
		expect(
			ledger
				.listMonitors()
				.map((row) => [row.name, row.deliver])
				.sort(),
		).toEqual([
			["one", "turn"],
			["relay", "verbatim"],
		]);
		const lines = (await list({})).split("\n");
		expect(lines.find((line) => line.includes('"relay"'))).toContain(" deliver=verbatim ");
		expect(lines.find((line) => line.includes('"one"'))).toContain(" deliver=turn ");
		await expect(add({ name: "bad", trigger: AT, instruction: "x", deliver: "verbatim" })).rejects.toThrow(
			/script or fswatch trigger/,
		);
	});

	test("add takes a cron command with timeoutMs and deliver verbatim; list shows the command", async () => {
		const { add, list } = tools();
		const script = join(home.dir, "scripts", "brief.sh");
		writeFileSync(script, "#!/bin/sh\necho brief\n");
		chmodSync(script, 0o755);
		const cron = { kind: "cron" as const, schedule: "0 8 * * *", command: [script], timeoutMs: 900_000 };
		await expect(add({ name: "turned", trigger: cron, instruction: "x" })).rejects.toThrow(/needs deliver "verbatim"/);
		await add({ name: "brief", trigger: cron, instruction: "x", deliver: "verbatim" });
		const row = ledger.getMonitor("brief");
		expect([row?.trigger, row?.deliver]).toEqual([{ ...cron, timezone: "Asia/Seoul" }, "verbatim"]);
		const line = (await list({})).split("\n").find((text) => text.includes('"brief"'));
		expect(line).toContain(`[cron "0 8 * * *" Asia/Seoul command=${script} timeout=900s]`);
		expect(line).toContain(" deliver=verbatim ");
	});

	test("add accepts enabled: false — the schema declares what parseMonitorSpec accepts", async () => {
		const { add, built } = tools();
		const addTool = built.find((tool) => tool.name === "jabbu_monitor_add");
		expect(Object.keys((addTool?.parameters.properties ?? {}) as Record<string, unknown>)).toContain("enabled");
		await add({ name: "off", trigger: AT, instruction: "x", enabled: false });
		expect(ledger.getMonitor("off")?.enabled).toBe(false);
	});

	test("add refuses a cron schedule that never fires (r55 operator F1)", async () => {
		const { add } = tools();
		await expect(
			add({ name: "never", trigger: { kind: "cron", schedule: "0 0 31 2 *" }, instruction: "x" }),
		).rejects.toThrow(/never fires/);
		expect(ledger.getMonitor("never")).toBeUndefined();
	});

	test("round 44 F4: the schema declares trigger.suppressUnchanged and the tool stores it", async () => {
		const { add, built } = tools();
		const addTool = built.find((tool) => tool.name === "jabbu_monitor_add");
		if (!addTool) throw new Error("tool missing: jabbu_monitor_add");
		const triggerProps = (addTool.parameters.properties as Record<string, { properties?: Record<string, unknown> }>)
			.trigger?.properties;
		expect(Object.keys(triggerProps ?? {})).toContain("suppressUnchanged");
		const script = join(home.dir, "scripts", "check.sh");
		writeFileSync(script, "#!/bin/sh\nexit 0\n");
		chmodSync(script, 0o755);
		await add({
			name: "quiet",
			trigger: { kind: "script", command: [script], intervalMs: 60_000, suppressUnchanged: true },
			instruction: "x",
		});
		expect(ledger.getMonitor("quiet")?.trigger).toEqual({
			kind: "script",
			command: [script],
			intervalMs: 60_000,
			fire: "edge",
			once: false,
			suppressUnchanged: true,
		});
	});

	test("round 44 F2: registering past 100 monitors is refused and the list shows at most 100", async () => {
		const { add, list } = tools();
		for (let i = 0; i < 100; i += 1) {
			ledger.addMonitor({
				name: `cap-${i}`,
				trigger: { kind: "at", at: "2026-10-19T06:05:00.000Z" },
				instruction: "x",
				overlap: "queue",
				enabled: true,
			});
		}
		await expect(add({ name: "one-too-many", trigger: AT, instruction: "x" })).rejects.toThrow(
			/monitors are capped at 100; remove one first/,
		);
		expect(ledger.listMonitors()).toHaveLength(100);
		const text = await list({});
		expect(text.split("\n")).toHaveLength(100);
		expect(text).not.toContain("more monitor");
	});

	test("round 44 F2: a ledger already past the cap lists the first 100 with a remainder line", async () => {
		const { list } = tools();
		// Seeded by raw SQL: the cap in addMonitor refuses the 101st row, so a pre-cap ledger is the only way here.
		const raw = new Database(join(home.dir, "jabbu.db"));
		try {
			const insert = raw.query(
				"INSERT INTO monitors (id, name, trigger_json, instruction, overlap, enabled, deliver, cursor_at, created_at, updated_at) VALUES (?, ?, ?, 'x', 'queue', 1, 'turn', ?, ?, ?)",
			);
			for (let i = 0; i < 101; i += 1) {
				insert.run(`seed-${i}`, `seed-${i}`, '{"kind":"at","at":"2026-10-19T06:05:00.000Z"}', NOW, NOW, NOW);
			}
		} finally {
			raw.close();
		}
		expect(ledger.listMonitors()).toHaveLength(101);
		const text = await list({});
		const lines = text.split("\n");
		expect(lines).toHaveLength(101);
		expect(lines[100]).toBe("...and 1 more monitor(s)");
		expect(text).toContain('"seed-0"');
	});

	test("list shows each monitor with its next fire; remove works by id or by name", async () => {
		const { add, list, remove } = tools();
		expect(await list({})).toBe("no monitors");
		await add({ name: "one", trigger: AT, instruction: "x" });
		await add({ name: "daily", trigger: { kind: "cron", schedule: "0 9 * * *" }, instruction: "y" });
		const script = join(home.dir, "scripts", "check.sh");
		writeFileSync(script, "#!/bin/sh\nexit 0\n");
		chmodSync(script, 0o755);
		await add({
			name: "watch",
			trigger: { kind: "script", command: [script], intervalMs: 60_000 },
			instruction: "x",
			channel: CHANNEL,
			model: "provider/model",
			thinking: "off",
		});
		const text = await list({});
		expect(text).toContain('"one"');
		// The tool renders an `at` trigger as Asia/Seoul wall clock, like its `next=`.
		expect(text).toContain('"one" [at 2026-10-19 15:05:00 Asia/Seoul]');
		// Shared rendering rule (monitors/ledger describeMonitorTrigger): a script trigger shows its last check state,
		// and pinned options join with the tool's single-space separator.
		expect(text).toContain(`[script ${script} every 60s fire=edge state=-]`);
		expect(text).toContain(`channel=${CHANNEL} model=provider/model thinking=off`);
		expect(text).toContain("next=2026-10-19 15:05:00 Asia/Seoul");
		expect(text).toContain("next=2026-10-20 09:00:00 Asia/Seoul");

		const id = ledger.getMonitor("one")?.id ?? "?";
		expect(await remove({ id })).toContain("removed");
		expect(await remove({ name: "daily" })).toContain("removed");
		expect(ledger.listMonitors()).toHaveLength(1);
		await expect(remove({ name: "daily" })).rejects.toThrow(/not found/);
		await expect(remove({})).rejects.toThrow(/required/);
	});

	test("list renders an fswatch trigger by its last segment only, never the full root (r62 monitor F4)", async () => {
		const { list } = tools();
		ledger.addMonitor({
			name: "fs",
			trigger: { kind: "fswatch", root: "/srv/secret-parent/inbox", debounceMs: 10_000 },
			instruction: "x",
			overlap: "queue",
			enabled: true,
			deliver: "verbatim",
		});
		const text = await list({});
		expect(text).toContain("[fswatch inbox debounce=10000ms]");
		expect(text).not.toContain("secret-parent");
	});

	test("remove with both id and name refuses when they disagree; agreeing both still removes", async () => {
		const { add, remove } = tools();
		await add({ name: "alpha", trigger: AT, instruction: "x" });
		await add({ name: "beta", trigger: AT, instruction: "y" });
		const id = ledger.getMonitor("alpha")?.id ?? "?";
		await expect(remove({ id, name: "beta" })).rejects.toThrow(/id and name disagree/);
		expect(ledger.listMonitors()).toHaveLength(2);
		expect(await remove({ id, name: "alpha" })).toContain("removed");
		expect(ledger.listMonitors()).toHaveLength(1);
	});

	test("round 35 F1: a wrong-typed id or name is a type error, not 'id or name is required'", async () => {
		const { remove } = tools();
		await expect(remove({ id: 123 })).rejects.toThrow("id must be a string");
		await expect(remove({ name: 123 })).rejects.toThrow("name must be a string");
	});
});

describe("who gets the tools", () => {
	test("monitor and lane origins (and non-DM origins) get none, so a monitor cannot register monitors", () => {
		expect(tools().built.map((tool) => tool.name)).toEqual([
			"jabbu_monitor_add",
			"jabbu_monitor_list",
			"jabbu_monitor_remove",
		]);
		for (const origin of [monitorOrigin("mabc12345"), laneOriginKey("work"), CHANNEL_ORIGIN]) {
			expect(
				buildMonitorTools({ timezone: "Asia/Seoul", originKey: origin, ledger, scriptsRoot: home.dir, log }),
			).toEqual([]);
		}
	});

	test("the daemon registers them for the owner DM only", async () => {
		const sessions = new FakeSessionStore();
		const daemon = new Daemon({
			...daemonTestOptions(),
			config: home.config,
			channels: [discordBinding(new WaitingDiscordTransport())],
			log,
			ompVersion: "omp-test 0",
			bootId: "boot",
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
		try {
			const names = (origin: string) => daemon.hostToolsFor(origin).map((tool) => tool.name);
			expect(names(ORIGIN)).toContain("jabbu_monitor_add");
			expect(names(monitorOrigin("mabc12345"))).not.toContain("jabbu_monitor_add");
			expect(names(laneOriginKey("work"))).not.toContain("jabbu_monitor_add");
		} finally {
			await daemon.stop();
		}
	});

	test("a Discord owner DM gets the monitor tools, a Discord thread and channel do not", async () => {
		const sessions = new FakeSessionStore();
		const discordDm = ORIGIN;
		const discordThread = `${CHANNEL_ORIGIN}/t/222222222222222222`;
		const daemon = new Daemon({
			...daemonTestOptions(),
			config: home.config,
			channels: [discordBinding(new WaitingDiscordTransport())],
			log,
			ompVersion: "omp-test 0",
			bootId: "boot",
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
		try {
			const names = (origin: string) => daemon.hostToolsFor(origin).map((tool) => tool.name);
			const monitorNames = ["jabbu_monitor_add", "jabbu_monitor_list", "jabbu_monitor_remove"];
			const base = ["jabbu_dispatch", "discord_send_file", "jabbu_request_approval"];
			// A server channel or thread can open a lane; the owner DM cannot without channels.discord.laneChannelId. Every Discord conversation also gets the lane board.
			const boardNames = ["jabbu_board_post", "jabbu_board_read"];
			// Every chat conversation of an omp bot also gets the first-run onboarding tool.
			expect(names(discordDm)).toEqual([...base, ...monitorNames, ...boardNames, "jabbu_onboarding"]);
			for (const origin of [discordThread, CHANNEL_ORIGIN]) {
				expect(names(origin)).toEqual([...base, "jabbu_work_start", ...boardNames, "jabbu_onboarding"]);
			}
		} finally {
			await daemon.stop();
		}
	});

	test("the system prompt mentions the monitor tools for persona sessions only", () => {
		expect(buildFloorsPrompt("/s", ORIGIN)).toContain("jabbu_monitor_add");
		expect(buildFloorsPrompt("/s", `${CHANNEL_ORIGIN}/t/222222222222222222`)).not.toContain("jabbu_monitor_add");
		expect(buildFloorsPrompt("/s", monitorOrigin("mabc12345"))).not.toContain("jabbu_monitor_add");
		expect(buildFloorsPrompt("/s")).not.toContain("jabbu_monitor_add");
	});
});

describe("status shows log health", () => {
	test("the read-only report carries the live log file and renders its line", () => {
		const dbPath = join(home.dir, "logs.db");
		const store = openBotStore(dbPath, { now: () => NOW }, "Asia/Seoul");
		try {
			store.ensureOrigin(ORIGIN, "/s/dm");
		} finally {
			store.close();
		}
		const noLog = readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul", {}, IDLE_HOST_LOAD, ROOMY_STATFS);
		expect(noLog.log).toBeUndefined();
		const dir = join(home.dir, "logs");
		mkdirSync(dir);
		writeFileSync(join(dir, "jabbu.log"), "x".repeat(10));
		const report = readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul", {}, IDLE_HOST_LOAD, ROOMY_STATFS);
		expect(report.log).toEqual({ path: join(dir, "jabbu.log"), sizeBytes: 10, writable: true, rotated: 0 });
		expect(renderStatusText(report)).toContain(`로그 ${join(dir, "jabbu.log")} 10바이트 · 회전 0개 · 쓰기 가능`);
	});
});

describe("status groups thread sessions", () => {
	test("thread origins collapse into one `<channel> × N스레드` line; DM and channel origins stay listed", () => {
		const dbPath = join(home.dir, "threads.db");
		const store = openBotStore(dbPath, { now: () => NOW }, "Asia/Seoul");
		try {
			store.ensureOrigin(ORIGIN, "/s/dm");
			store.ensureOrigin(CHANNEL_ORIGIN, "/s/ch");
			store.ensureOrigin(`${CHANNEL_ORIGIN}/t/1001`, "/s/t1");
			store.ensureOrigin(`${CHANNEL_ORIGIN}/t/2002`, "/s/t2");
		} finally {
			store.close();
		}
		const text = renderStatusText(
			readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul", {}, IDLE_HOST_LOAD, ROOMY_STATFS),
		);
		expect(text).toContain("origin 4개");
		expect(text).toContain(`• ${ORIGIN} epoch=1`);
		expect(text).toContain(`• ${CHANNEL_ORIGIN} epoch=1`);
		expect(text).toContain(`• ${CHANNEL_ORIGIN} × 2스레드`);
		// No per-thread line leaks into the human-readable list.
		expect(text).not.toContain(`${CHANNEL_ORIGIN}/t/`);
	});
});

describe("status shows monitors", () => {
	test("summarizeMonitors counts enabled monitors only and names the soonest enabled fire", async () => {
		const { add } = tools();
		expect(summarizeMonitors(ledger.listMonitors())).toEqual({ count: 0, next: null });
		await add({ name: "later", trigger: { kind: "at", at: "2026-10-19T18:00:00+09:00" }, instruction: "x" });
		await add({ name: "soon", trigger: AT, instruction: "x" });
		await add({
			name: "off",
			trigger: { kind: "at", at: "2026-10-19T15:01:00+09:00" },
			instruction: "x",
			enabled: false,
		});
		expect(summarizeMonitors(ledger.listMonitors())).toEqual({
			count: 2,
			next: { name: "soon", at: "2026-10-19T06:05:00.000Z" },
		});
	});

	test("the text and the read-only database report show count, name and Seoul time", async () => {
		const dbPath = join(home.dir, "full.db");
		const store = openBotStore(dbPath, { now: () => NOW }, "Asia/Seoul");
		try {
			const built = buildMonitorTools({
				timezone: "Asia/Seoul",
				originKey: ORIGIN,
				ledger: store.monitors,
				scriptsRoot: home.dir,
				log,
			});
			await built[0]?.execute(
				{ name: "soon", trigger: AT, instruction: "x" },
				{ signal: new AbortController().signal },
			);
		} finally {
			store.close();
		}
		const report = readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul", {}, IDLE_HOST_LOAD, ROOMY_STATFS);
		expect(report.monitors).toEqual({ count: 1, next: { name: "soon", at: "2026-10-19T06:05:00.000Z" } });
		expect(renderStatusText(report)).toContain("모니터 1개 · 다음 발사 soon 2026-10-19 15:05:00 (Asia/Seoul)");
		expect(renderStatusText({ ...report, monitors: { count: 0, next: null } })).toContain("모니터 0개");
	});
});

describe("removed trigger kinds and procedureFiles through the tool", () => {
	test("the removed webhook and watcher kinds are refused and the tool schema lists only at, cron and script", async () => {
		const { add } = tools2();
		for (const kind of ["webhook", "watcher"]) {
			await expect(add({ name: kind, trigger: { kind }, instruction: "x" })).rejects.toThrow(
				'trigger.kind must be "cron", "at", "script" or "fswatch"',
			);
		}
		expect(ledger.listMonitors()).toEqual([]);
		const addTool = buildMonitorTools({
			timezone: "Asia/Seoul",
			originKey: ORIGIN,
			ledger,
			scriptsRoot: join(home.dir, "scripts"),
			log,
		}).find((candidate) => candidate.name === "jabbu_monitor_add");
		expect(JSON.stringify(addTool?.parameters)).not.toMatch(/webhook|watcher/);
		expect(addTool?.description).not.toMatch(/webhook|watcher/);
	});

	test("procedureFiles are stored for a workspace file and refused outside the workspace", async () => {
		const { add } = tools2();
		const inside = join(home.config.workspaceDir, "proc.md");
		writeFileSync(inside, "steps");
		await add({ name: "proc", trigger: AT, instruction: "x", procedureFiles: [inside] });
		expect(ledger.getMonitor("proc")?.procedureFiles).toEqual([inside]);
		const outside = join(home.dir, "outside.md");
		writeFileSync(outside, "x");
		await expect(add({ name: "bad", trigger: AT, instruction: "x", procedureFiles: [outside] })).rejects.toThrow(
			/must live under/,
		);
	});
});
