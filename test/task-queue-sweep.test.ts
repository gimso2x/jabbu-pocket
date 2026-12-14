import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { TaskLedger } from "../src/tasks/ledger";
import type { QueueRow, QueueSource } from "../src/tasks/queue";
import {
	deferGateWork,
	QUEUE_SWEEP_COOLDOWN_MS,
	QueueSweep,
	type QueueSweepDeps,
	type QueueSweepDispatchResult,
} from "../src/tasks/queue-sweep";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();
const START = Date.UTC(2026, 11, 14, 0, 0, 0);
const MIN = 60_000;
const THREAD = "chan:100.1";

function setup(overrides: Partial<QueueSweepDeps> = {}) {
	const clock = { ms: START };
	const db = new Database(":memory:", { strict: true });
	const ledger = new TaskLedger(db, { timezone: "Asia/Seoul", clock: { now: () => clock.ms } });
	const homeDir = tempDir("jabbu-sweep-home-");
	const repo = tempDir("jabbu-sweep-repo-");
	const calls = {
		dispatch: [] as string[],
		thread: 0,
		notify: [] as string[],
		warn: [] as string[],
		info: [] as string[],
	};
	const script: {
		next: (
			row: QueueRow,
			gate: QueueSweepDeps["dispatch"] extends (r: never, i: infer I) => unknown ? I : never,
		) => QueueSweepDispatchResult;
	} = {
		next: () => ({ kind: "started", taskId: "T-1" }),
	};
	const deps: QueueSweepDeps = {
		queue: ledger.queue,
		now: () => clock.ms,
		log: { info: (e) => calls.info.push(e), warn: (e) => calls.warn.push(e) },
		dispatch: async (row, input) => {
			calls.dispatch.push(row.queueId);
			return script.next(row, input);
		},
		thread: async () => {
			calls.thread++;
			return "chan:200.2";
		},
		notify: async (_ref, text) => {
			calls.notify.push(text);
			return true;
		},
		signal: new AbortController().signal,
		...overrides,
	};
	let seq = 0;
	const add = (
		extra: {
			source?: QueueSource;
			repo?: string;
			task?: string;
			threadRef?: string;
			dedupeKey?: string;
			ttlHours?: number;
		} = {},
	) => {
		seq++;
		clock.ms += 1;
		const result = ledger.queue.enqueue(
			{
				rawSpec: {
					title: `큐 ${seq}`,
					risk: "L1",
					goal: "동작을 확인한다",
					scope: [],
					exclusions: [],
					acceptance: ["AC-1: 동작한다"],
					repo: extra.repo ?? repo,
				},
				task: extra.task ?? "작업 지시: 동작을 확인한다",
				originKey: "discord/ch/1",
				threadRef: extra.threadRef ?? THREAD,
				source: extra.source ?? "manual",
				dedupeKey: extra.dedupeKey,
				ttlHours: extra.ttlHours,
			},
			{ homeDir },
		);
		if (result.kind !== "queued") throw new Error(`queued expected: ${result.kind}`);
		return result.row;
	};
	const get = (id: string) => {
		const row = ledger.queue.get(id);
		if (row === undefined) throw new Error("missing row");
		return row;
	};
	return {
		clock,
		db,
		ledger,
		queue: ledger.queue,
		repo,
		tempRepo: () => tempDir("jabbu-sweep-repo-"),
		calls,
		script,
		deps,
		add,
		get,
		sweep: () => new QueueSweep(deps),
	};
}

describe("QueueSweep", () => {
	test("쿨다운: 60초 창마다 한 건씩만 착수한다", async () => {
		const t = setup();
		const a = t.add();
		const b = t.add();
		const sweep = t.sweep();
		expect(await sweep.run()).toEqual({ kind: "dispatched", queueId: a.queueId, taskId: "T-1" });
		expect(await sweep.run()).toEqual({ kind: "skipped", reason: "cooldown" });
		expect(t.get(b.queueId).status).toBe("queued");
		t.clock.ms += QUEUE_SWEEP_COOLDOWN_MS;
		expect(await sweep.run()).toMatchObject({ kind: "dispatched", queueId: b.queueId });
		expect(t.get(a.queueId)).toMatchObject({ status: "dispatched", taskId: "T-1" });
		expect(t.get(b.queueId).status).toBe("dispatched");
	});

	const guards: [string, Partial<QueueSweepDeps>, string][] = [
		["동결", { frozen: () => ({ since: "x", reason: "r", by: "cli" }) }, "freeze"],
		["드레인", { draining: () => true }, "draining"],
		["자동 반영 보류", { autoLandHold: () => "hold" }, "auto_land_hold"],
		["비용 상한", { costRefusal: () => "cap" }, "cost_cap"],
	];
	for (const [name, override, reason] of guards) {
		test(`${name}: 건너뛰고 행은 그대로 queued다`, async () => {
			const t = setup(override);
			const row = t.add();
			expect(await t.sweep().run()).toEqual({ kind: "skipped", reason });
			expect(t.get(row.queueId)).toMatchObject({ status: "queued", attempts: 0 });
			expect(t.calls.dispatch).toEqual([]);
		});
	}

	test("풀 거절: queued로 돌아가고 시도 횟수는 그대로, 사유가 남는다", async () => {
		const t = setup();
		const row = t.add();
		t.script.next = () => ({ kind: "refused", reasons: ["pool full", "busy"] });
		expect(await t.sweep().run()).toEqual({ kind: "refused", queueId: row.queueId, reasons: ["pool full", "busy"] });
		expect(t.get(row.queueId)).toMatchObject({ status: "queued", attempts: 0, lastError: "pool full, busy" });
	});

	test("모델별 쿼터: queued로 돌아가고 시도 횟수는 그대로다", async () => {
		const seen: (string | undefined)[] = [];
		const t = setup({
			laneModels: () => ({ low: "m-low" }),
			quotaRefusal: (model) => {
				seen.push(model);
				return "quota used";
			},
		});
		const row = t.add();
		expect(await t.sweep().run()).toEqual({ kind: "skipped", reason: "quota" });
		expect(seen).toEqual(["m-low"]);
		expect(t.get(row.queueId)).toMatchObject({ status: "queued", attempts: 0, lastError: "quota used" });
		expect(t.calls.dispatch).toEqual([]);
		expect(t.calls.warn).toContain("task_queue_quota_skipped");
	});

	test("고위험 지시문: 실제 게이트가 거절해 needs_approval로 잡히고 오너 승인 뒤 queued로 돌아온다", async () => {
		const t = setup();
		const row = t.add();
		t.script.next = (r, input) => {
			const gate = input.gate(`${r.spec?.task}\ngit push --force origin main`);
			return gate.refused === undefined
				? { kind: "started", taskId: "T-9" }
				: { kind: "needs_approval", reasons: gate.refused };
		};
		const outcome = await t.sweep().run();
		expect(outcome).toMatchObject({ kind: "deferred", queueId: row.queueId });
		expect(t.get(row.queueId)).toMatchObject({ status: "needs_approval", attempts: 0 });
		expect(t.queue.approve(row.queueId, "owner-card").status).toBe("queued");
	});

	test("주의 수준 지시문: 게이트가 실제 규칙 이름을 꼬리표로 달고 거절하지 않는다", () => {
		const gate = deferGateWork("bun add is-odd");
		expect(gate.approved).toBe(false);
		expect(gate.refused).toBeUndefined();
		expect(gate.suffix).toContain("package_install");
		expect(gate.suffix).not.toContain("rules");
	});

	test("스레드: 비어 있는 threadRef는 thread를 한 번 불러 저장한다", async () => {
		const t = setup();
		const row = t.add({ threadRef: "" });
		await t.sweep().run();
		expect(t.calls.thread).toBe(1);
		expect(t.get(row.queueId)).toMatchObject({ threadRef: "chan:200.2", status: "dispatched" });
	});

	test("스레드: 최상위 threadRef도 새 스레드로 바꿔 저장한다", async () => {
		const t = setup();
		const row = t.add({ threadRef: "chan:-" });
		await t.sweep().run();
		expect(t.calls.thread).toBe(1);
		expect(t.get(row.queueId).threadRef).toBe("chan:200.2");
	});

	test("스레드: thread가 undefined면 한 번 실패로 세고 5분 뒤로 미룬다", async () => {
		const t = setup({ thread: async () => undefined });
		const row = t.add({ threadRef: "" });
		expect(await t.sweep().run()).toMatchObject({ kind: "failed", error: "no usable thread" });
		expect(t.get(row.queueId)).toMatchObject({ status: "queued", attempts: 1, nextTryAt: t.clock.ms + 5 * MIN });
		expect(t.calls.dispatch).toEqual([]);
	});

	test("줄 맨 앞 막힘: 같은 저장소에 dispatching이 있으면 건너뛰고 다른 저장소를 착수한다", async () => {
		const t = setup();
		const other = t.tempRepo();
		const busy = t.add();
		const blocked = t.add();
		const free = t.add({ repo: other });
		t.db
			.query("UPDATE task_queue SET status = 'dispatching', claimed_at = ? WHERE queue_id = ?")
			.run(t.clock.ms, busy.queueId);
		expect(await t.sweep().run()).toMatchObject({ kind: "dispatched", queueId: free.queueId });
		expect(t.get(blocked.queueId).status).toBe("queued");
	});

	test("자동 출처 한도: 자동 행이 dispatching이면 다른 자동 행은 건너뛰고 manual을 착수한다", async () => {
		const t = setup();
		const other = t.tempRepo();
		const busy = t.add({ source: "retro" });
		const auto = t.add({ source: "monitor", repo: other });
		const manual = t.add({ repo: other });
		t.db
			.query("UPDATE task_queue SET status = 'dispatching', claimed_at = ? WHERE queue_id = ?")
			.run(t.clock.ms, busy.queueId);
		expect(await t.sweep().run()).toMatchObject({ kind: "dispatched", queueId: manual.queueId });
		expect(t.get(auto.queueId).status).toBe("queued");
	});

	test("TTL: 만료된 행은 cancelled(expired)로 닫히고 착수하지 않는다", async () => {
		const t = setup();
		const row = t.add({ ttlHours: 1 });
		t.clock.ms += 2 * 3_600_000;
		expect(await t.sweep().run()).toEqual({ kind: "empty" });
		expect(t.get(row.queueId)).toMatchObject({ status: "cancelled", lastError: "expired", attempts: 0 });
		expect(t.calls.dispatch).toEqual([]);
	});

	test("백오프와 DLQ: 5분, 10분 간격으로 미루다 세 번째 실패에 failed로 닫고 한 번 알린다", async () => {
		const t = setup();
		const row = t.add();
		t.script.next = () => ({ kind: "failed", error: "boom" });
		const sweep = t.sweep();
		const gaps: number[] = [];
		for (let i = 0; i < 3; i++) {
			const before = t.clock.ms;
			expect(await sweep.run()).toMatchObject({ kind: "failed", error: "boom" });
			const after = t.get(row.queueId);
			if (after.status === "queued") {
				gaps.push(after.nextTryAt - before);
				t.clock.ms = after.nextTryAt;
			}
		}
		expect(gaps).toEqual([5 * MIN, 10 * MIN]);
		expect(t.get(row.queueId)).toMatchObject({ status: "failed", attempts: 3, lastError: "boom" });
		expect(t.calls.dispatch).toHaveLength(3);
		expect(t.calls.notify).toHaveLength(1);
		expect(t.calls.notify[0]).toContain(row.queueId);
		expect(t.calls.notify[0]).toContain("boom");
		expect(t.calls.warn).toContain("task_queue_dead_letter");
	});

	test("dispatch가 던지면 실패로 센다", async () => {
		const t = setup();
		const row = t.add();
		t.script.next = () => {
			throw new Error("exploded");
		};
		expect(await t.sweep().run()).toMatchObject({ kind: "failed", error: "exploded" });
		expect(t.get(row.queueId)).toMatchObject({ status: "queued", attempts: 1 });
	});

	test("서킷: 연속 세 번 실패하면 열리고 resume 뒤에 다시 착수한다", async () => {
		const t = setup();
		const rows = [t.add(), t.add(), t.add()];
		t.script.next = () => ({ kind: "failed", error: "boom" });
		const sweep = t.sweep();
		for (let i = 0; i < 3; i++) {
			expect(await sweep.run()).toMatchObject({ kind: "failed" });
			t.clock.ms += QUEUE_SWEEP_COOLDOWN_MS;
		}
		expect(t.queue.state().circuitOpen).toBe(true);
		expect(await sweep.run()).toEqual({ kind: "skipped", reason: "circuit_open" });
		t.clock.ms += 5 * MIN;
		t.queue.resume();
		t.script.next = () => ({ kind: "started", taskId: "T-2" });
		expect(await sweep.run()).toMatchObject({ kind: "dispatched", taskId: "T-2" });
		expect(rows.map((r) => t.get(r.queueId).attempts).sort()).toEqual([1, 1, 1]);
	});

	test("retro 재귀 방지: DLQ에 닿아도 행이 늘지 않고 같은 dedupeKey는 쿨다운으로 답한다", async () => {
		const t = setup();
		const row = t.add({ source: "retro", dedupeKey: "retro-1" });
		t.script.next = () => ({ kind: "failed", error: "boom" });
		const sweep = t.sweep();
		for (let i = 0; i < 3; i++) {
			await sweep.run();
			t.clock.ms = Math.max(t.clock.ms, t.get(row.queueId).nextTryAt);
		}
		expect(t.get(row.queueId).status).toBe("failed");
		expect(t.queue.list()).toHaveLength(1);
		const again = t.ledger.queue.enqueue(
			{
				rawSpec: {
					title: "다시",
					risk: "L1",
					goal: "g",
					scope: [],
					exclusions: [],
					acceptance: ["AC-1: 동작한다"],
					repo: t.repo,
				},
				task: "작업 지시",
				originKey: "discord/ch/1",
				source: "retro",
				dedupeKey: "retro-1",
			},
			{ homeDir: tempDir("jabbu-sweep-home-") },
		);
		expect(again.kind).toBe("cooldown");
		expect(t.queue.list()).toHaveLength(1);
	});
});
