import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { startAgyChecked } from "../src/tasks/agy-start";
import { TaskLedger } from "../src/tasks/ledger";

// `startAgyChecked`의 단위 테스트(r68 F5): 시작 도중 오너가 작업을 닫으면 롤백
// `transition`이 던져 원래 시작 오류를 가려서는 안 된다.

const NOW = 1_800_000_000_000;

describe("startAgyChecked rollback", () => {
	let db: Database;
	let ledger: TaskLedger;

	beforeEach(() => {
		db = new Database(":memory:", { strict: true });
		ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => NOW } });
	});
	afterEach(() => {
		db.close();
	});

	/** review 상태의 agy 작업 한 개. */
	function reviewTask(): string {
		const row = ledger.register({
			title: "agy 작업",
			risk: "L2",
			originKey: "discord/dm/1",
			threadRef: "t1",
			host: null,
			repo: "/r",
			acceptance: [{ id: "a1", text: "된다" }],
			worker: { tier: "low", tierReason: "test", model: "agy:claude-opus" },
		});
		ledger.transition(row.taskId, "review", "bot", "test");
		return row.taskId;
	}

	test("시작이 던지고 도중 오너가 닫았으면 원래 오류가 그대로 전파되고 행은 닫힌 채로 남는다 (r68 F5)", async () => {
		const taskId = reviewTask();
		const startError = new Error("start boom");
		await expect(
			startAgyChecked(ledger, ledger.require(taskId), async () => {
				ledger.transition(taskId, "done", "human", "owner closed");
				throw startError;
			}),
		).rejects.toBe(startError);
		expect(ledger.require(taskId).status).toBe("done");
	});

	test("시작이 실패를 돌려주고 도중 오너가 닫았으면 실패 결과가 그대로 돌고 행은 닫힌 채로 남는다 (r68 F5)", async () => {
		const taskId = reviewTask();
		const result = await startAgyChecked(ledger, ledger.require(taskId), async () => {
			ledger.transition(taskId, "cancelled", "human", "owner closed");
			return { ok: false as const, error: "no worker" };
		});
		expect(result).toEqual({ ok: false, error: "no worker" });
		expect(ledger.require(taskId).status).toBe("cancelled");
	});

	test("아무도 닫지 않았으면 실패한 시작은 행을 review로 되돌린다", async () => {
		const taskId = reviewTask();
		await expect(
			startAgyChecked(ledger, ledger.require(taskId), async () => {
				throw new Error("start boom");
			}),
		).rejects.toThrow("start boom");
		expect(ledger.require(taskId).status).toBe("review");
	});

	test("성공한 시작은 행을 working으로 둔다", async () => {
		const taskId = reviewTask();
		const result = await startAgyChecked(ledger, ledger.require(taskId), async () => ({
			ok: true as const,
			paneId: "P1",
		}));
		expect(result).toEqual({ ok: true, paneId: "P1" });
		expect(ledger.require(taskId).status).toBe("working");
	});
});
