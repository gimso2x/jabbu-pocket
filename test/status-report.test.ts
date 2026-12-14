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
import { readStatusFromDb } from "../src/ops/status";

describe("status-host-sessions", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-status-hs-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	function openLedger(): string {
		const dbPath = join(dir, "jabbu.db");
		openBotStore(dbPath, { now: () => Date.parse("2026-10-19T06:00:00Z") }, "Asia/Seoul").close();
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
		const store = openBotStore(dbPath, { now: () => NOW }, "Asia/Seoul");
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
		openBotStore(dbPath, { now: () => NOW }, "Asia/Seoul").close();
		const report = readStatusFromDb(dbPath, "omp-test 0", "Asia/Seoul");
		expect(report.slo).toMatchObject({ availabilityPct: null, restarts: 0 });
		expect(renderStatusText(report)).toContain("가용성 기록 없음");
	});

	test("a broken slo.db leaves the mailbox counts intact and does not open ledger_unreadable", () => {
		const dbPath = join(dir, "jabbu.db");
		const store = openBotStore(dbPath, { now: () => NOW }, "Asia/Seoul");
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
