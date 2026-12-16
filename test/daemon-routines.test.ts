import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import type { RoutineConfig, RoutinesConfig } from "../src/config-routines";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonRoutines } from "../src/daemon/daemon-routines";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import {
	readActiveMonitorNames,
	routineDoctorWarnings,
	routineManualMonitorOverlap,
	routineOrderInverted,
} from "../src/routines/checks";
import { FakeOmpDriver } from "./helpers/fake-driver";
import { until } from "./helpers/process-wait";

const MIN = 60_000;
const SLOT = Date.parse("2026-12-02T00:00:00Z"); // 09:00 KST
const stampPath = (): string => join(home, "routines", "selfRetro.stamp");
let home: string, now: number, posted: string[], created: number, last: FakeOmpDriver | undefined;
let answer: string | null, hold: boolean, frozen: object | undefined, draining: boolean;
let config: Record<string, unknown>, routines: DaemonRoutines;
const routine = (): RoutineConfig => ({ enabled: true, cron: "* * * * *", channel: "routines-ch" });
const stampOf = (): string => readFileSync(stampPath(), "utf8").trim();
const advancedTo = (ms: number): string => `ts=${new Date(ms).toISOString()}`;
const cfg = (): RoutineConfig => (config.routines as RoutinesConfig).selfRetro as RoutineConfig;
const tick = async (): Promise<void> => {
	routines.maybeTick();
	await routines.idle();
};
function build(): void {
	const post = async (ch: string, text: string): Promise<boolean> => {
		posted.push(`${ch}|${text}`);
		return true;
	};
	const respond = (): string => {
		if (answer === null) throw new Error("routine failed");
		return answer;
	};
	const ctx = {
		options: { config: config as unknown as JabbuConfig } as unknown as DaemonOptions,
		clock: { now: () => now },
		log: createLogger({ sink: () => {}, clock: { now: () => now }, redact }),
		adapters: new Map([["discord", { postNotice: post }]]),
		frozen: () => frozen,
		router: draining ? { draining: true } : undefined,
	} as unknown as DaemonContext;
	routines = new DaemonRoutines(ctx, () => {
		created += 1;
		last = new FakeOmpDriver({ holdTurns: hold, respond });
		return last;
	});
}
/** 첫 tick으로 스탬프를 만들고, 설정을 바꾼 뒤 `deltaMs` 지난 tick이 턴 없이 스탬프만 전진시키는지 본다. */
async function skip(mutate: () => void, deltaMs = MIN): Promise<void> {
	await tick();
	mutate();
	now += deltaMs;
	await tick();
	expect(created).toBe(0);
	expect(stampOf()).toBe(advancedTo(now));
}
/** 데몬이 미리 모으는 자료: 오너 DM inbound 한 건과 그 답변 한 건만 있는 최소 장부. */
function seedOwnerDb(): void {
	const db = new Database(join(home, "jabbu.db"));
	try {
		db.exec(`CREATE TABLE inbound (
			inbound_id INTEGER PRIMARY KEY AUTOINCREMENT,
			origin_key TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			text_ref TEXT NOT NULL,
			op_ref TEXT,
			thread_ref TEXT,
			peer_user_id TEXT
		);
		CREATE TABLE deliveries (origin_key TEXT NOT NULL, op_ref TEXT NOT NULL, part INTEGER NOT NULL, body TEXT NOT NULL);`);
		db.run(
			"INSERT INTO inbound (origin_key, created_at, text_ref, op_ref, thread_ref, peer_user_id) VALUES (?, ?, ?, ?, ?, NULL)",
			["discord/dm/1", SLOT - MIN, "짧게 답해줘", "op_1", "discord/dm/1"],
		);
		db.run("INSERT INTO deliveries (origin_key, op_ref, part, body) VALUES (?, ?, ?, ?)", [
			"discord/dm/1",
			"op_1",
			0,
			"짧게 답했습니다",
		]);
	} finally {
		db.close();
	}
}
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "jabbu-routines-"));
	now = SLOT - MIN;
	posted = [];
	answer = "보고";
	hold = false;
	frozen = undefined;
	draining = false;
	created = 0;
	last = undefined;
	config = {
		homeDir: home,
		workspaceDir: join(home, "workspace"),
		timezone: "Asia/Seoul",
		channels: {},
		routines: { selfRetro: routine() },
	};
	build();
});
afterEach(() => rmSync(home, { recursive: true, force: true }));
test("without config.routines nothing runs; the first tick only creates the stamp", async () => {
	delete config.routines;
	await tick();
	expect(existsSync(stampPath())).toBe(false);
	expect((await routines.runNow("selfRetro")).ok).toBe(false);
	config.routines = { selfRetro: routine() };
	await tick();
	expect([stampOf(), created]).toEqual([advancedTo(now), 0]);
});
test("runNow needs no stamp; a silent answer posts nothing; a real one posts and copies", async () => {
	expect(await routines.runNow("selfRetro")).toEqual({ ok: true, text: "보고" });
	expect(existsSync(stampPath())).toBe(false);
	await tick();
	now += MIN;
	answer = "[SILENT]";
	await tick();
	cfg().copyChannel = "copy-ch";
	now += MIN;
	answer = "보고";
	await tick();
	expect(posted).toEqual(["routines-ch|보고", "routines-ch|보고", "copy-ch|보고"]);
});
test("frozen and draining skip without a driver and advance the stamp", async () => {
	await skip(() => {
		frozen = {};
	});
	await skip(() => {
		frozen = undefined;
		draining = true;
		build();
	});
});
test("a slot missed by more than two hours is skipped", async () => {
	await skip(
		() => {
			cfg().cron = "0 9 * * *";
		},
		3 * 60 * MIN,
	);
});
test("a minutely routine runs the current slot after a long downtime without replaying missed slots", async () => {
	await tick();
	now += 24 * 60 * MIN;
	await tick();
	await tick();
	expect([created, posted, stampOf()]).toEqual([1, ["routines-ch|보고"], advancedTo(now)]);
});
test("a slot at the exact two-hour cutoff is still eligible", async () => {
	cfg().cron = "0 9 * * *";
	await tick();
	now = SLOT + 120 * MIN;
	await tick();
	expect(created).toBe(1);
});
test("a future slot leaves the stamp unchanged", async () => {
	cfg().cron = "30 9 * * *";
	await tick();
	const stamp = stampOf();
	now += MIN;
	await tick();
	expect([created, stampOf()]).toEqual([0, stamp]);
});
test("a running turn blocks a second driver; three failures give up", async () => {
	await tick();
	now += MIN;
	hold = true;
	routines.maybeTick();
	routines.maybeTick();
	expect([created, stampOf()]).toEqual([1, advancedTo(now)]);
	await until(() => last?.calls.some((call) => call.startsWith("prompt:")) === true, "the held routine turn to start");
	last?.release();
	await routines.idle();
	hold = false;
	answer = null;
	for (let i = 0; i < 2; i++) {
		now += MIN;
		await tick();
	}
	expect(stampOf()).toBe(advancedTo(SLOT));
	now += MIN;
	await tick();
	expect([stampOf(), created]).toEqual([advancedTo(now), 4]);
});
test("an implemented routine gets the collected owner text in its prompt and posts the answer", async () => {
	config.routines = { ownerDistill: routine() };
	seedOwnerDb();
	await tick(); // 첫 tick은 스탬프만 만든다
	now = SLOT;
	await tick();
	expect(created).toBe(1);
	const prompt = last?.calls.find((call) => call.startsWith("prompt:")) ?? "";
	expect(prompt).toContain("[payload] 아래는");
	expect(prompt).toContain("오너: 짧게 답해줘");
	expect(prompt).toContain("답: 짧게 답했습니다");
	expect(posted).toEqual(["routines-ch|보고"]);
});
test("a failed pre-collect still runs the turn, without a payload block", async () => {
	config.routines = { ownerDistill: routine() };
	await tick();
	now = SLOT;
	await tick();
	expect(created).toBe(1);
	const prompt = last?.calls.find((call) => call.startsWith("prompt:")) ?? "";
	expect(prompt).toContain("임무: 최근 오너 발화");
	expect(prompt).not.toContain("이번 실행에서 수집된 자료");
	expect(posted).toEqual(["routines-ch|보고"]);
});
test("config checks read the ledger and spot overlaps and inverted order", () => {
	const db = new Database(join(home, "jabbu.db"));
	db.exec("CREATE TABLE monitors (name TEXT, enabled INTEGER); INSERT INTO monitors VALUES ('자체 회고', 1), ('x', 0)");
	db.close();
	const rc: RoutinesConfig = {
		ownerDistill: { enabled: true, cron: "0 5 * * *" },
		selfRetro: { enabled: true, cron: "0 4 * * *" },
	};
	expect(readActiveMonitorNames(home)).toEqual(["자체 회고"]);
	expect(routineManualMonitorOverlap(rc, ["자체 회고"])).toEqual([{ routine: "selfRetro", monitor: "자체 회고" }]);
	expect(routineOrderInverted(rc)).toBe("ownerDistill");
	const titles = routineDoctorWarnings({ homeDir: home, routines: rc }).map((w) => w.title);
	expect(titles).toEqual(["routine_manual_monitor_overlap", "routine_order_inverted"]);
	// `*/2` 날짜는 매일이 아니다: 같은 날 발화한다고 볼 수 없으니 순서 판정을 하지 않는다. `1-31`은 매일이다.
	expect(routineOrderInverted({ ...rc, ownerDistill: { enabled: true, cron: "0 5 */2 * *" } })).toBeUndefined();
	expect(routineOrderInverted({ ...rc, ownerDistill: { enabled: true, cron: "0 5 1-31 * *" } })).toBe("ownerDistill");
});
