import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INTERRUPTED_NOTICE } from "../src/channel/failure-notice";
import { openBotStore } from "../src/core/origin";
import { renderStatusText } from "../src/daemon/status-render";
import type { Logger } from "../src/log";
import { SloRecorder } from "../src/ops/slo-recorder";
import { failureCauseOf } from "../src/ops/slo-store";
import { buildStatus, readStatusFromDb } from "../src/ops/status";
import type { LaneLand } from "../src/store/lane-meta";
import type { LaneStatus } from "../src/store/lane-rows";

describe("status-owner-attention", () => {
	const NOW = Date.now();
	const HOUR = 3_600_000;
	let dir: string;
	let dbPath: string;
	let store: ReturnType<typeof openBotStore>;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-status-owner-"));
		dbPath = join(dir, "jabbu.db");
		store = openBotStore(dbPath, { now: () => NOW });
	});
	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function approval(id: string, expiresAt: number): void {
		const card = { approvalId: id, channel: "1", messageTs: id, summary: "s" };
		store.createApproval({ ...card, createdAt: NOW - HOUR, expiresAt });
	}

	/** A lane in `status`; `land`: where a closed one's landing stands. */
	function lane(name: string, status: LaneStatus, land?: Omit<LaneLand, "attempts">): void {
		store.insertLane({
			name,
			title: name,
			threadRef: `1:${name}`,
			originKey: `discord/ch/1/${name}`,
			cwd: dir,
			sessionDir: join(dir, name),
			meta: { startedAt: NOW, lastProgressAt: NOW, steerSeq: 0, ...(land && { land: { attempts: 0, ...land } }) },
		});
		if (status === "working") return;
		store.transitionLane(name, "done-claimed", { event: "claim" });
		if (status !== "done-claimed") store.transitionLane(name, status, { event: "verdict" });
	}

	/** The owner's line of the status text, from the running daemon's report and from the ledger alone. */
	function ownerLines(): Array<string | undefined> {
		const live = buildStatus(store, "omp-test 0", "Asia/Seoul", () => ({ ompPid: null, busy: false }));
		return [live, readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul")].map((report) =>
			renderStatusText(report)
				.split("\n")
				.find((line) => line.startsWith("내 차례")),
		);
	}

	test("the status text counts live approvals, not-done lanes and lanes waiting for a merge", () => {
		approval("live", NOW + HOUR);
		approval("expired", NOW - 1);
		lane("again", "not-done");
		lane("merge", "closed", { state: "pending" });
		lane("asked", "closed", { state: "pending", requestedBy: "owner" });
		lane("judging", "done-claimed");
		const line = "내 차례: 승인 대기 1건 · 다시 볼 레인 1건 · 머지 기다리는 레인 1건";
		expect(ownerLines()).toEqual([line, line]);
	});

	test("a blocked or unpushed landing waits for the owner even when it was requested; CI, landed and discarded do not", () => {
		lane("blocked", "closed", { state: "blocked", requestedBy: "auto" });
		lane("unpushed", "closed", { state: "merged-not-pushed", requestedBy: "owner" });
		for (const state of ["pr-open", "landed", "discarded"] as const) lane(state, "closed", { state });
		lane("no-land", "closed");
		const line = "내 차례: 머지 기다리는 레인 2건";
		expect(ownerLines()).toEqual([line, line]);
	});

	test("nothing for the owner: no line", () => {
		approval("expired", NOW - 1);
		lane("working", "working");
		lane("done", "closed", { state: "landed" });
		expect(ownerLines()).toEqual([undefined, undefined]);
	});

	test("the owner's line comes before the conversations, however many there are", () => {
		lane("again", "not-done");
		const lines = renderStatusText(readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul")).split("\n");
		expect(lines[1]).toBe("내 차례: 다시 볼 레인 1건");
		expect(lines[2]).toStartWith("• discord/ch/1/again");
	});

	test("a ledger without the approvals table keeps the lanes' counts and the rest of the status", () => {
		lane("again", "not-done");
		store.ensureOrigin("discord/ch/9", join(dir, "s9"));
		store.recordInbound({ originKey: "discord/ch/9", platformMessageId: "m1", textRef: "t", threadRef: "1:1" });
		const db = new Database(dbPath);
		db.exec("DROP TABLE approvals");
		db.close();
		const report = readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul");
		expect(report.inbound.pending).toBe(1);
		expect(renderStatusText(report)).toContain("\n내 차례: 다시 볼 레인 1건");
	});

	test("a lane row that cannot be read is reported, not counted as none", () => {
		lane("broken", "closed", { state: "pending" });
		const db = new Database(dbPath);
		db.exec("UPDATE lanes SET meta = '{broken'");
		db.close();
		const report = readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul");
		expect(report.openGates.map((gate) => gate.name)).toContain("ledger_unreadable");
	});
});

describe("status-host-sessions", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-status-hs-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	function openLedger(): string {
		const dbPath = join(dir, "jabbu.db");
		openBotStore(dbPath, { now: () => Date.parse("2026-10-19T06:00:00Z") }).close();
		return dbPath;
	}

	// The daemon's own `status()` reports the host session numbers under `hostSessions`; the read-only fallback used when
	// no daemon answers (`jabbu-pocket status --json`, the dashboard) must use the same key, not loose top-level fields.
	test("status read from the ledger carries the host session numbers under hostSessions", () => {
		const report = readStatusFromDb(openLedger(), "omp-test 0", "Asia/Seoul", { hostSessionCeiling: 8 });
		expect(report.hostSessions).toEqual({ count: expect.any(Number), ceiling: 8 });
		expect(Object.keys(report)).not.toContain("count");
		expect(Object.keys(report)).not.toContain("ceiling");
	});

	test("status read from the ledger has no hostSessions while no ceiling is decided", () => {
		const report = readStatusFromDb(openLedger(), "omp-test 0", "Asia/Seoul", {});
		expect(report.hostSessions).toBeUndefined();
	});
});

describe("status-slo", () => {
	const NOW = Date.now();
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-status-slo-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	function failTurn(store: ReturnType<typeof openBotStore>, n: number, notice: string): void {
		const originKey = "discord/ch/1";
		store.ensureOrigin(originKey, join(dir, `s${n}`));
		store.recordInbound({ originKey, platformMessageId: `m${n}`, textRef: "t", threadRef: `1:${n}` });
		store.markDispatched(`m${n}`, { opRef: `op${n}`, entryCursor: null });
		store.recordTurnFailure({ originKey, opRef: `op${n}`, threadRef: `1:${n}`, notice });
	}

	test("status --json carries the slo object: availability, gaps, restarts and failed turns by cause", () => {
		const dbPath = join(dir, "jabbu.db");
		const store = openBotStore(dbPath, { now: () => NOW });
		failTurn(store, 1, INTERRUPTED_NOTICE);
		failTurn(store, 2, "[turn failed] 429 rate limit exceeded — 잠시 뒤 다시");
		failTurn(store, 3, "[turn failed] tool loop detected — 다시");
		failTurn(store, 4, "[turn failed] something else — 다시");
		store.close();
		const log = { warn() {} } as unknown as Logger;
		new SloRecorder(dir, NOW, log).close();

		const report = readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul");
		const json = JSON.parse(JSON.stringify(report));
		expect(json.slo).toMatchObject({
			availabilityPct: 100,
			unplannedGaps: 0,
			restarts: 0,
			failedTurnsByCause: { limit: 1, loop: 1, restart: 1, other: 1 },
		});
		const text = renderStatusText(report);
		expect(text).toContain("7일 가용성 100%");
		expect(text).toContain("7일 실패 턴 4건 (한도 1 · 루프 1 · 재시작 1 · 기타 1)");
	});

	test("a failed turn with no notice counts as other", () => {
		expect(failureCauseOf(null)).toBe("other");
	});

	test("failureCauseOf classifies both current and legacy restart notices as restart", () => {
		expect(failureCauseOf(INTERRUPTED_NOTICE)).toBe("restart");
		expect(failureCauseOf("[turn failed] interrupted_by_restart — 다시 보내 주세요")).toBe("restart");
		expect(failureCauseOf(`참고: ${INTERRUPTED_NOTICE}`)).toBe("other");
	});

	test("a home that never ran a daemon reports no availability instead of failing", () => {
		const dbPath = join(dir, "jabbu.db");
		openBotStore(dbPath, { now: () => NOW }).close();
		const report = readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul");
		expect(report.slo).toMatchObject({ availabilityPct: null, restarts: 0 });
		expect(renderStatusText(report)).toContain("가용성 기록 없음");
	});

	test("a broken slo.db leaves the mailbox counts intact and does not open ledger_unreadable", () => {
		const dbPath = join(dir, "jabbu.db");
		const store = openBotStore(dbPath, { now: () => NOW });
		failTurn(store, 1, INTERRUPTED_NOTICE);
		store.close();
		const healthy = readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul");
		expect(healthy.inbound.failed_notified).toBe(1);
		expect(healthy.ledger).toEqual({ pending: 1, inflight: 0, confirmed: 0, ambiguous: 0, expired: 0 });
		// slo.db 자리에 디렉터리를 두면 `readSlo`가 던진다: 그 실패가 jabbu.db 수치를 0으로 덮으면 결함이다.
		mkdirSync(join(dir, "slo.db"));
		const report = readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul");
		expect(report.inbound).toEqual(healthy.inbound);
		expect(report.ledger).toEqual(healthy.ledger);
		expect(report.origins).toEqual(healthy.origins);
		expect(healthy.slo).toBeDefined();
		expect(report.slo).toBeUndefined();
		expect(report.openGates.map((gate) => gate.name)).not.toContain("ledger_unreadable");
	});
});
