import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INTERRUPTED_NOTICE } from "../src/channel/failure-notice";
import { openBotStore } from "../src/core/origin";
import { renderStatusText } from "../src/daemon/status-render";
import type { Logger } from "../src/log";
import { SloRecorder } from "../src/ops/slo-recorder";
import { failureCauseOf } from "../src/ops/slo-store";
import { readStatusFromDb } from "../src/ops/status";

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
