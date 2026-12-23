import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discordQuarantineKey } from "../src/channel/backfill";
import type { Daemon } from "../src/daemon/daemon";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { PROMISE_GRACE_MS } from "../src/daemon/daemon-promises";
import { DaemonReviewSweep } from "../src/daemon/daemon-review";
import type { CreateMessageArgs } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { clearFreeze, writeFreeze } from "../src/ops/freeze";
import { redact } from "../src/redact";
import { Store } from "../src/store/db";
import { discordBinding, GUILD, makeHome, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { alertConfig, bootSweep, gateIncident } from "./helpers/gate-sweep-rig";
import { seedLedger, writeStampAt } from "./helpers/gates-ledger";

const CHANNEL = "111111111111111111"; // gitleaks:allow (fake snowflake)
const THREAD = "222222222222222222"; // gitleaks:allow (fake snowflake)
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const T0 = 1_800_000_000_000;

describe("window gate: discord_channels_unreadable", () => {
	let home: string;
	let now: number;
	let mono: number;
	let store: Store;
	let notices: string[];

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-gate-unreadable-"));
		now = T0;
		mono = 1_000;
		writeStampAt(home, new Date(now), new Date(now));
		seedLedger(home, (db) => {
			db.run(
				"CREATE TABLE slack_cursors (cursor_key TEXT PRIMARY KEY, last_ts TEXT NOT NULL, updated_at INTEGER NOT NULL)",
			);
		});
		store = new Store({ path: ":memory:", clock: { now: () => now }, redact });
		notices = [];
	});

	afterEach(() => {
		store.close();
		rmSync(home, { recursive: true, force: true });
	});

	const quarantine = (): void => {
		const db = new Database(join(home, "jabbu.db"));
		db.run("INSERT OR REPLACE INTO slack_cursors (cursor_key, last_ts, updated_at) VALUES (?, ?, ?)", [
			discordQuarantineKey("alert-channel"),
			String(now),
			now,
		]);
		db.close();
	};
	const about = (gate: string, word: "열림" | "회복"): string[] =>
		notices.filter((text) => text.includes(`게이트 ${gate} ${word}`));

	test("closing because the quarantine window elapsed sends no recovery DM, and a recurrence alerts again", async () => {
		const sweep = bootSweep({
			config: alertConfig(home),
			store,
			clock: { now: () => now },
			monoNow: () => mono,
			notices,
			quietHost: true,
		});
		const step = async (ms: number): Promise<void> => {
			now += ms;
			mono += ms;
			writeStampAt(home, new Date(now), new Date(now));
			await sweep.sweep();
		};
		quarantine();
		await step(0);
		expect(about("discord_channels_unreadable", "열림")).toHaveLength(1);
		await step(DAY);
		await step(2_000);
		await step(2_000);
		expect(about("discord_channels_unreadable", "회복")).toEqual([]);
		expect(gateIncident(store, "discord_channels_unreadable")).toMatchObject({ status: "resolved" });
		quarantine();
		await step(2_000);
		expect(about("discord_channels_unreadable", "열림")).toHaveLength(2);
	});

	test("a gate that is not a window gate still sends its recovery DM", async () => {
		const sweep = bootSweep({
			config: alertConfig(home),
			store,
			clock: { now: () => now },
			monoNow: () => mono,
			notices,
			quietHost: true,
		});
		writeStampAt(home, new Date(now - 3 * DAY), new Date(now - 3 * DAY));
		await sweep.sweep();
		expect(about("backup_age", "열림")).toHaveLength(1);
		writeStampAt(home, new Date(now), new Date(now));
		mono += 2_000;
		await sweep.sweep();
		expect(about("backup_age", "회복")).toHaveLength(1);
	});
});

describe("promise watch under freeze", () => {
	const ORIGIN = `discord/ch/${CHANNEL}/t/${THREAD}`;
	const THREAD_REF = `${CHANNEL}:${THREAD}`;
	const WAKE_PREFIX = "[자동 후속] 약속 감시";
	const PROMISE_TEXT = "30분 뒤에 결과 알려드릴게요";
	const realNow = Date.now;

	class HookTransport extends WaitingDiscordTransport {
		onPost: ((text: string) => void) | undefined;
		override async createMessage(args: CreateMessageArgs): Promise<{ id: string }> {
			this.onPost?.(args.content ?? "");
			return super.createMessage(args);
		}
	}

	let home: TestHome;
	let clock: { t: number; now(): number };
	let transport: HookTransport;
	let daemon: Daemon;
	let seq = 0;

	async function boot(): Promise<void> {
		transport = new HookTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		transport.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD, name: "[done] 작업" });
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			config: home.config,
			channels: [discordBinding(transport)],
			clock,
			log: createLogger({ sink: () => {}, clock, redact }),
			sweepMs: 3_600_000,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
	}

	beforeEach(async () => {
		home = makeHome("jabbu-promise-freeze-");
		clock = {
			t: T0,
			now() {
				return this.t;
			},
		};
		// The freeze probe reads the `Date.now` captured at construction: the fake clock moves it past its cache window.
		Date.now = () => clock.t;
		seq = 0;
		await boot();
		daemon.store.ensureOrigin(ORIGIN, join(home.dir, "sessions", "thread"));
	});

	afterEach(async () => {
		Date.now = realNow;
		await daemon.stop();
		home.remove();
	});

	/** One owner turn of the thread whose confirmed answer is `body`. */
	async function turn(body: string): Promise<void> {
		seq += 1;
		const platformMessageId = `${CHANNEL}:${(500_000_000_000_000_000n + BigInt(seq)).toString()}`;
		const opRef = `op-${seq}`;
		daemon.store.recordInbound({
			originKey: ORIGIN,
			platformMessageId,
			textRef: "확인해줘",
			threadRef: THREAD_REF,
		});
		daemon.store.markDispatched(platformMessageId, { opRef, entryCursor: null });
		daemon.store.recordAnswer({ originKey: ORIGIN, opRef, threadRef: THREAD_REF, parts: [body] });
		await daemon.pump();
	}

	function rows(): Array<{ state: string; attempts: number }> {
		const db = new Database(join(home.dir, "jabbu.db"), { readonly: true });
		try {
			return db.query("SELECT state, attempts FROM promises ORDER BY id").all() as Array<{
				state: string;
				attempts: number;
			}>;
		} finally {
			db.close();
		}
	}
	const wakes = (): string[] =>
		daemon.store
			.listInbound({ limit: 1000 })
			.map((row) => row.textRef)
			.filter((text) => text.startsWith(WAKE_PREFIX));
	const markers = (): number => transport.posts((text) => text.startsWith("🧪 inject")).length;
	const freeze = (): void => {
		writeFreeze(home.dir, { reason: "hold", by: "cli", now: clock.t });
		clock.t += 3_000;
	};
	const thaw = (): void => {
		clearFreeze(home.dir, clock.t);
		clock.t += 3_000;
	};

	test("nothing is posted or claimed while frozen; the first sweep after the thaw wakes exactly once", async () => {
		await turn(PROMISE_TEXT);
		freeze();
		clock.t = T0 + 30 * MIN + PROMISE_GRACE_MS + 3_000;
		await daemon.sweep();
		await daemon.sweep();
		expect(markers()).toBe(0);
		expect(wakes()).toEqual([]);
		expect(rows()).toEqual([{ state: "open", attempts: 0 }]);
		thaw();
		await daemon.sweep();
		expect(markers()).toBe(1);
		expect(wakes()).toHaveLength(1);
		expect(rows()).toMatchObject([{ state: "woken" }]);
		clock.t += MIN;
		await daemon.sweep();
		expect(markers()).toBe(1);
		expect(wakes()).toHaveLength(1);
	});

	test("a freeze that spans a restart keeps the promise for the thaw", async () => {
		await turn(PROMISE_TEXT);
		freeze();
		await daemon.stop();
		clock.t = T0 + 40 * MIN;
		await boot();
		await daemon.sweep();
		expect(markers()).toBe(0);
		expect(rows()).toEqual([{ state: "open", attempts: 0 }]);
		thaw();
		await daemon.sweep();
		expect(wakes()).toHaveLength(1);
		expect(markers()).toBe(1);
	});

	test("an answer whose read failed is still registered while frozen", async () => {
		const ledger = daemon.store.promises;
		const real = ledger.insertAll.bind(ledger);
		let failing = true;
		ledger.insertAll = (inputs) => {
			if (failing) throw new Error("database is locked");
			return real(inputs);
		};
		await turn(PROMISE_TEXT);
		expect(rows()).toEqual([]);
		failing = false;
		freeze();
		await daemon.sweep();
		expect(rows()).toEqual([{ state: "open", attempts: 0 }]);
		expect(markers()).toBe(0);
	});

	test("a freeze that starts during the first of two wakes leaves the second for after the thaw", async () => {
		await turn(`${PROMISE_TEXT}. 1시간 뒤에 보고드릴게요.`);
		expect(rows()).toHaveLength(2);
		clock.t = T0 + 60 * MIN + PROMISE_GRACE_MS;
		transport.onPost = (text) => {
			if (!text.startsWith("🧪 inject")) return;
			transport.onPost = undefined;
			freeze();
		};
		await daemon.sweep();
		expect(markers()).toBe(1);
		expect(rows()).toMatchObject([{ state: "woken" }, { state: "open", attempts: 0 }]);
		thaw();
		await daemon.sweep();
		expect(markers()).toBe(2);
		expect(rows()).toMatchObject([{ state: "woken" }, { state: "woken" }]);
	});
});

describe("skill map under freeze", () => {
	let dir: string;
	let now: number;
	let frozen: boolean;
	let draining: boolean;
	let lines: string[];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-skillmap-freeze-"));
		mkdirSync(join(dir, "workspace"));
		now = Date.now();
		new Store({ path: join(dir, "jabbu.db"), clock: { now: () => now }, redact }).close();
		frozen = false;
		draining = false;
		lines = [];
	});

	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const map = (): string => join(dir, "workspace", "skill-map.md");
	const age = (): void => {
		writeFileSync(map(), "old");
		const before = new Date(now - 2 * DAY);
		utimesSync(map(), before, before);
	};
	const refreshes = (): number => lines.filter((line) => line.includes("event=skill_map_refreshed")).length;

	function review(): DaemonReviewSweep {
		return new DaemonReviewSweep({
			options: { config: { homeDir: dir, workspaceDir: join(dir, "workspace") } },
			clock: { now: () => now },
			log: createLogger({ sink: (line) => lines.push(line), clock: { now: () => now }, redact }),
			frozen: () => (frozen ? { since: "now", reason: "점검", by: "cli" } : undefined),
			get router() {
				return { draining };
			},
		} as unknown as DaemonContext);
	}

	test("a frozen or draining daemon leaves skill-map.md alone; the first sweep after that refreshes it once", () => {
		age();
		const sweep = review();
		frozen = true;
		sweep.maybeSweep();
		expect(readFileSync(map(), "utf8")).toBe("old");
		frozen = false;
		draining = true;
		sweep.maybeSweep();
		expect(readFileSync(map(), "utf8")).toBe("old");
		draining = false;
		sweep.maybeSweep();
		sweep.maybeSweep();
		expect(readFileSync(map(), "utf8")).not.toBe("old");
		expect(refreshes()).toBe(1);
	});

	test("an unfrozen daemon still writes a missing map and refreshes a day-old one", () => {
		const sweep = review();
		sweep.maybeSweep();
		expect(existsSync(map())).toBe(true);
		age();
		sweep.maybeSweep();
		expect(readFileSync(map(), "utf8")).not.toBe("old");
		expect(refreshes()).toBe(2);
	});
});
