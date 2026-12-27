import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectBrief } from "../src/brief/collect";
import { BRIEF_EMPTY_LINE, renderBrief } from "../src/brief/render";
import type { BriefReport } from "../src/brief/types";
import { ConfigError, type JabbuConfig, loadConfig, morningBrief, parseBriefSince } from "../src/config";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonMorningBrief } from "../src/daemon/daemon-morning-brief";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { LIVE_FIELDS, planReload } from "../src/daemon/reload";
import { createLogger } from "../src/log";
import { STAMP_FILE } from "../src/ops/backup";
import { ROOMY_STATFS } from "../src/ops/test-host-hooks";
import { redact } from "../src/redact";
import { Store } from "../src/store/db";
import { IDLE_HOST_LOAD } from "../src/turn/host-resources";
import { makeHome } from "./helpers/bot-home";

/** One config block judged by its declared rule, as `loadConfig` does. */
const morningBriefOf = (path: string, value: unknown): JabbuConfig["morningBrief"] | undefined =>
	value === undefined ? undefined : morningBrief(value, "morningBrief", { path, home: "/", boot: false, warnings: [] });

describe("morning-brief", () => {
	const HOUR = 3_600_000;
	const GATE_DEPS = { statfs: ROOMY_STATFS, hostLoad: IDLE_HOST_LOAD };
	const CHANNEL = "11111111111111111";
	const THREAD = "22222222222222222";
	const GUILD = "33333333333333333";

	let home: string;
	let now: number;
	let db: Database;
	let laneSeq: number;

	/** A fresh backup stamp, so `backup_age` does not open on a home that never ran a daemon. */
	function writeFreshBackup(): void {
		mkdirSync(join(home, "backups"), { recursive: true });
		writeFileSync(join(home, "backups", "jabbu-x.db"), "x");
		writeFileSync(
			join(home, "backups", STAMP_FILE),
			`ts=${new Date(now).toISOString()} file=jabbu-x.db bytes=1 sha256=abc integrity=ok check=quick_check\n`,
		);
	}

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-brief-"));
		now = Date.parse("2026-12-02T00:00:00Z");
		const store = new Store({ path: join(home, "jabbu.db"), clock: { now: () => now }, redact });
		store.close();
		db = new Database(join(home, "jabbu.db"), { strict: true });
		laneSeq = 0;
		writeFreshBackup();
	});

	afterEach(() => {
		db.close();
		rmSync(home, { recursive: true, force: true });
	});

	/** The first lane of a test sits in THREAD; later ones get distinct thread ids (`lanes.thread_ref` is unique). */
	const nextThread = (): string =>
		`${CHANNEL}:${laneSeq++ === 0 ? THREAD : String(22222222222222222n + BigInt(laneSeq))}`;

	function seedLane(
		name: string,
		history: Array<{ at: number; event: string; detail?: string }>,
		extra: { status?: string; meta?: object; updatedAt?: number } = {},
	): void {
		db.query("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 0, ?, ?)").run(
			`jabbu/work/${name}`,
			"/tmp/s",
			now,
		);
		db.query(
			"INSERT INTO lanes (name, title, thread_ref, origin_key, cwd, session_dir, status, history, meta, created_at, updated_at) VALUES (?, ?, ?, ?, '/tmp/w', '/tmp/s', ?, ?, ?, ?, ?)",
		).run(
			name,
			`제목 ${name}`,
			nextThread(),
			`jabbu/work/${name}`,
			extra.status ?? "closed",
			JSON.stringify(history),
			JSON.stringify(extra.meta ?? {}),
			now - 48 * HOUR,
			extra.updatedAt ?? now,
		);
	}

	function seedApproval(
		id: string,
		status: string,
		decidedAt: number | null,
		summary = `${id} 카드를 확인하세요. 자세히`,
	): void {
		db.query(
			"INSERT INTO approvals (approval_id, channel, message_ts, summary, status, created_at, expires_at, decided_at, origin_key, origin_thread_ref) VALUES (?, 'c', 'm', ?, ?, ?, ?, ?, 'jabbu/work/alpha', ?)",
		).run(id, summary, status, now - 30 * HOUR, now + HOUR, decidedAt, `${CHANNEL}:${THREAD}`);
	}

	const brief = (sinceMs = 24 * HOUR, guild?: string) =>
		collectBrief({
			homeDir: home,
			now,
			sinceMs,
			gateDeps: GATE_DEPS,
			...(guild === undefined ? {} : { config: { channels: { discord: { guildIds: [guild] } } } }),
		});
	const section = (report: BriefReport, id: string) => report.sections.find((s) => s.id === id);

	describe("collectBrief", () => {
		test("a quiet home has no sections and renders the single empty line", () => {
			const report = brief();
			expect(report.sections).toEqual([]);
			expect(renderBrief(report, "UTC")).toBe(BRIEF_EMPTY_LINE);
		});

		test("lane landings, discards and holds inside the window are listed; older events and other events are not", () => {
			seedLane("alpha", [
				{ at: now - 2 * HOUR, event: "landed", detail: "push origin/main" },
				{ at: now - 3 * HOUR, event: "claim" },
				{ at: now - 30 * HOUR, event: "discarded" },
			]);
			seedLane("beta", [
				{ at: now - HOUR, event: "discarded" },
				{ at: now - HOUR, event: "pr_held", detail: "재시작" },
			]);
			const items = section(brief(), "lanes")?.items ?? [];
			expect(items.map((i) => `${i.lane}:${i.text}`).sort()).toEqual([
				"alpha:제목 alpha: 반영 — push origin/main",
				"beta:제목 beta: PR 게시 보류 — 재시작",
				"beta:제목 beta: 폐기",
			]);
			expect(items.every((i) => i.link === undefined)).toBe(true);
			// A narrower window drops the 2h-old landing but keeps the 1h-old events.
			expect(section(brief(90 * 60_000), "lanes")?.items.map((i) => i.lane)).toEqual(["beta", "beta"]);
		});

		test("thread links appear when a single server is configured", () => {
			seedLane("alpha", [{ at: now - HOUR, event: "landed" }]);
			const item = section(brief(24 * HOUR, GUILD), "lanes")?.items[0];
			expect(item?.link).toBe(`https://discord.com/channels/${GUILD}/${THREAD}`);
		});

		test("decided cards are results, pending cards are decisions, both carry the lane of their thread", () => {
			seedApproval("a1", "approved", now - HOUR);
			seedApproval("a2", "denied", now - 2 * HOUR);
			seedApproval("a3", "expired", now - 3 * HOUR);
			seedApproval("a4", "approved", now - 40 * HOUR);
			seedApproval("a5", "pending", null, "열린 질문입니다. 답해 주세요");
			const report = brief();
			const results = section(report, "approvals")?.items ?? [];
			expect(results.map((i) => i.text).sort()).toEqual([
				"a1 카드를 확인하세요.: 승인",
				"a2 카드를 확인하세요.: 거절",
				"a3 카드를 확인하세요.: 만료",
			]);
			expect(results[0]).toMatchObject({ lane: "alpha" });
			expect(section(report, "decisions")?.items.map((i) => i.text)).toEqual(["열린 카드: 열린 질문입니다."]);
		});

		test("approval titles are masked before the 80-char cut so straddling secrets never leak", () => {
			const ghp = "ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
			const pendingSummary = `${"A".repeat(70)} ${ghp} tail`;
			const approvedSummary = `${"B".repeat(66)} API_KEY=SuperSecretValue123456 tail`;
			const formSummary = `❓ 항목 2개 — 답하지 않은 첫 항목부터 답장이 채워집니다\n\n*Q1. ${"C".repeat(60)} ${ghp} 확인할까요?*`;

			seedApproval("p-ghp", "pending", null, pendingSummary);
			seedApproval("a-kv", "approved", now - HOUR, approvedSummary);
			seedApproval("p-form", "pending", null, formSummary);

			const report = brief();
			const json = JSON.stringify(report);
			const rendered = renderBrief(report, "UTC");
			for (const leaked of ["ghp_A1b2", "API_KEY=Supe", "SuperSecretValue123456", ghp]) {
				expect(json).not.toContain(leaked);
				expect(rendered).not.toContain(leaked);
			}
			expect(section(report, "decisions")?.items.map((i) => i.text)).toEqual([
				`열린 카드: ${"A".repeat(70)} [REDACTE…`,
				`열린 카드: ${"C".repeat(60)} [REDACTED] 확인… 외 1개`,
			]);
			expect(section(report, "approvals")?.items.map((i) => i.text)).toEqual([`${"B".repeat(66)} API_KEY=[RED…: 승인`]);
		});

		test("decisions: handoff waits, blocked merges, failed_ambiguous deliveries and uncertain rows are listed whatever their age", () => {
			seedLane("wait", [], { meta: { land: { state: "pending", attempts: 0 } }, updatedAt: now - 90 * HOUR });
			seedLane("stuck", [], { meta: { land: { state: "blocked", attempts: 2, reason: "더러운 체크아웃" } } });
			seedLane("done", [], { meta: { land: { state: "landed", attempts: 0 } } });
			db.query(
				"INSERT INTO deliveries (origin_key, op_ref, part, thread_ref, body, state, next_at, created_at, last_error) VALUES ('jabbu/work/wait', 'op1', 0, ?, 'b', 'failed_ambiguous', 0, ?, '타임아웃')",
			).run(`${CHANNEL}:${THREAD}`, now - 100 * HOUR);
			db.query(
				"INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, thread_ref, uncertain_reason) VALUES ('m1', 'jabbu/work/stuck', 0, 'r', 'uncertain', ?, ?, 'send_interrupted')",
			).run(now - 100 * HOUR, `${CHANNEL}:${THREAD}`);
			const texts = (section(brief(HOUR), "decisions")?.items ?? []).map((i) => i.text);
			expect(texts).toContain("제목 wait: 머지·폐기 결정 대기");
			expect(texts).toContain("제목 stuck: 머지 막힘 — 더러운 체크아웃");
			expect(texts.some((t) => t.startsWith("전달 불명 #1") && t.includes("타임아웃"))).toBe(true);
			expect(texts.some((t) => t.startsWith("불확실 입력 m1") && t.includes("send_interrupted"))).toBe(true);
			expect(texts.some((t) => t.includes("done"))).toBe(false);
			const ambiguous = section(brief(HOUR), "decisions")?.items.find((i) => i.text.startsWith("전달 불명"));
			expect(ambiguous?.lane).toBe("wait");
		});

		test("an open gate is listed and a missing backup stamp is the gate that opens", () => {
			rmSync(join(home, "backups"), { recursive: true, force: true });
			const items = section(brief(), "gates")?.items ?? [];
			expect(items.length).toBeGreaterThan(0);
			expect(items.some((i) => i.text.includes("backup_age") || i.text.includes("백업"))).toBe(true);
		});

		test("output is masked: a secret shaped value in a lane detail never reaches text or JSON", () => {
			seedLane("alpha", [
				{ at: now - HOUR, event: "discarded", detail: "token ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8 노출" },
			]);
			const report = brief();
			const json = JSON.stringify(report);
			expect(json).not.toContain("ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8");
			expect(json).toContain("[REDACTED]");
			expect(renderBrief(report, "UTC")).not.toContain("ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8");
		});

		test("a home without jabbu.db still yields a brief (gates only)", () => {
			rmSync(join(home, "jabbu.db"));
			expect(brief().sections.every((s) => s.id === "gates")).toBe(true);
		});

		test("future-dated lane and approval outcomes are outside the brief window", () => {
			const future = now + HOUR;
			seedLane("future", [{ at: future, event: "landed" }]);
			seedApproval("future", "approved", future);
			const report = brief();
			expect(section(report, "lanes")).toBeUndefined();
			expect(section(report, "approvals")).toBeUndefined();
		});
	});

	describe("renderBrief", () => {
		test("text carries the title, the lane and the link per item", () => {
			seedLane("alpha", [{ at: now - HOUR, event: "landed" }]);
			const text = renderBrief(brief(24 * HOUR, GUILD), "UTC");
			expect(text).toContain("**작업 레인**");
			expect(text).toContain("[레인 alpha] 제목 alpha: 반영 https://discord.com/channels/");
			expect(text).not.toContain("**승인");
		});

		test("sinceMs narrows the window; an empty window renders the single empty line", () => {
			seedLane("alpha", [{ at: now - 2 * HOUR, event: "landed" }]);
			const wide = brief();
			expect(wide).toMatchObject({
				since: new Date(now - 24 * HOUR).toISOString(),
				until: new Date(now).toISOString(),
			});
			expect(wide.sections.map((s) => s.id)).toEqual(["lanes"]);
			const narrow = brief(HOUR);
			expect(narrow.sections).toEqual([]);
			expect(renderBrief(narrow, "UTC").trim()).toBe(BRIEF_EMPTY_LINE);
		});
	});

	describe("morningBrief config", () => {
		test("defaults, validation and since parsing", () => {
			expect(morningBriefOf("c.json", undefined)).toBeUndefined();
			expect(morningBriefOf("c.json", {})).toEqual({ cron: "0 9 * * *" });
			expect(morningBriefOf("c.json", { cron: "30 7 * * 1-5", since: "12h" })).toEqual({
				cron: "30 7 * * 1-5",
				since: "12h",
			});
			expect(morningBriefOf("c.json", { channel: "100200300" })).toEqual({
				cron: "0 9 * * *",
				channel: "100200300",
			});
			const bads = [{ cron: "nope" }, { cron: 5 }, { since: "12" }, { since: "0h" }, { extra: 1 }, "x"];
			for (const bad of [...bads, { channel: "#리포트" }, { channel: 1573 }]) {
				expect(() => morningBriefOf("c.json", bad)).toThrow(ConfigError);
			}
			expect(parseBriefSince("90m")).toBe(90 * 60_000);
			expect(parseBriefSince("2d")).toBe(48 * HOUR);
			expect(parseBriefSince("1w")).toBeUndefined();
		});
	});
});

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
		store = new Store({ path: join(home, "jabbu.db"), clock, redact });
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
