// provider:limit 사고 해소: 실제 턴 응답(DaemonStore.recordAnswer)만 열린 사고를 resolved로 바꾸고,
// 채팅 명령(`status:1` 같은 COMMAND_OP_REF)과 모니터 응답은 사고를 그대로 둔다. 해소 뒤 다시 뜬 한도는
// 새 사고로 크게 알린 뒤 그 다음 실제 턴이 또 해소한다.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonStore } from "../src/daemon/daemon-store";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { FakeClock } from "./helpers/fake-clock";

let dir: string;
let dbPath: string;
let clock: FakeClock;
const opened: DaemonStore[] = [];

/** 원장에서 사고 상태를 바로 읽는다(읽기 전용 연결이라 데몬 쪽 쓰기와 부딪히지 않는다). */
function incidentStatus(scope: string): string | undefined {
	const db = new Database(dbPath, { readonly: true });
	try {
		const row = db.query("SELECT status FROM alert_incidents WHERE scope = ?").get(scope) as {
			status: string;
		} | null;
		return row?.status;
	} finally {
		db.close();
	}
}

/** 열린 provider:limit 사고 하나와, 그 사고를 읽는 도구·원본을 담은 데몬 장부. */
function openLimitIncident(): { store: DaemonStore; status(scope: string): string | undefined } {
	const store = new DaemonStore(
		dbPath,
		clock,
		() => {},
		() => {},
		createLogger({ sink: () => {}, clock, redact }),
		{},
		"Asia/Seoul",
	);
	opened.push(store);
	store.ensureOrigin("discord/dm/1", "/s/discord/dm/1");
	expect(store.recordAlertIncident("provider:limit", "provider-limit", clock.now()).notify).toBe(true);
	expect(incidentStatus("provider:limit")).toBe("alerted");
	return { store, status: incidentStatus };
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-provider-limit-"));
	dbPath = join(dir, "jabbu.db");
	clock = new FakeClock();
});

afterEach(() => {
	for (const store of opened.splice(0)) {
		try {
			store.close();
		} catch {}
	}
	rmSync(dir, { recursive: true, force: true });
});

describe("provider:limit 해소", () => {
	test("실제 턴 응답이 성공하면 열린 provider:limit 사고를 resolved로 바꾼다", () => {
		const { store, status } = openLimitIncident();
		store.recordAnswer({ originKey: "discord/dm/1", opRef: "op1", threadRef: "t1", parts: ["답"] });
		expect(status("provider:limit")).toBe("resolved");
	});

	test("채팅 명령 응답(status:1)은 사고를 열린 채로 둔다", () => {
		const { store, status } = openLimitIncident();
		store.recordAnswer({ originKey: "discord/dm/1", opRef: "status:1", threadRef: "t1", parts: ["상태"] });
		expect(status("provider:limit")).toBe("alerted");
	});

	test("모니터 응답은 사고를 열린 채로 둔다", () => {
		const { store, status } = openLimitIncident();
		store.recordAnswer({ originKey: "monitor/m1", opRef: "op1", threadRef: "t1", parts: ["tick"] });
		expect(status("provider:limit")).toBe("alerted");
	});

	test("턴 실패 사고(turns:)도 실제 턴에서만 해소된다", () => {
		const { store, status } = openLimitIncident();
		const scope = "turns:discord/dm/1";
		expect(store.recordAlertIncident(scope, "boom", clock.now()).notify).toBe(true);
		store.recordAnswer({ originKey: "discord/dm/1", opRef: "status:1", threadRef: "t1", parts: ["상태"] });
		expect(status(scope)).toBe("alerted");
		store.recordAnswer({ originKey: "discord/dm/1", opRef: "op2", threadRef: "t1", parts: ["답"] });
		expect(status(scope)).toBe("resolved");
	});

	test("해소 뒤 다시 뜬 한도는 새 사고로 서고, 그 다음 실제 턴이 다시 해소한다", () => {
		const { store, status } = openLimitIncident();
		store.recordAnswer({ originKey: "discord/dm/1", opRef: "op1", threadRef: "t1", parts: ["답"] });
		expect(status("provider:limit")).toBe("resolved");
		clock.advance(60_000);
		expect(store.recordAlertIncident("provider:limit", "provider-limit", clock.now()).notify).toBe(true);
		expect(status("provider:limit")).toBe("alerted");
		store.recordAnswer({ originKey: "discord/dm/1", opRef: "usage:1", threadRef: "t1", parts: ["사용량"] });
		expect(status("provider:limit")).toBe("alerted");
		store.recordAnswer({ originKey: "discord/dm/1", opRef: "op2", threadRef: "t1", parts: ["답2"] });
		expect(status("provider:limit")).toBe("resolved");
	});
});
