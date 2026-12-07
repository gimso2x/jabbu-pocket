import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { EVAL_MEMO_BACKSTOP_MS, TaskEvalMemo } from "../src/dashboard/task-eval-memo";
import { acceptanceItems, docsDirOf, renderProgress, renderSpec } from "../src/tasks/docs";
import type { TaskHostOps } from "../src/tasks/host";
import { TaskLedger, type TaskRow } from "../src/tasks/ledger";

const T0 = Date.parse("2026-11-04T01:00:00Z");
const BASE_SHA = "c".repeat(40);

interface MemoRig {
	row: TaskRow;
	files: Record<string, string>;
	stamps: Record<string, { size: number; mtimeMs: number }>;
	reads: { count: number };
	stats: { count: number };
	ops: TaskHostOps;
	clock: { ms: number };
	memo: TaskEvalMemo;
}

/** A registered task whose three documents are complete, on a fake host that counts reads and stats. */
function memoRig(over: { statFiles?: boolean; failStat?: boolean } = {}): MemoRig {
	const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
		timezone: "Asia/Seoul",
		clock: { now: () => T0 },
	});
	const registered = ledger.register({
		title: "memo",
		risk: "L2",
		originKey: "discord/ch/111111111111111111/t/222222222222222222",
		threadRef: "111111111111111111:222222222222222222",
		host: null,
		repo: "/r/repo",
		acceptance: acceptanceItems(["done"]),
	});
	ledger.setBaseSha(registered.taskId, BASE_SHA);
	const row = ledger.require(registered.taskId);
	const dir = docsDirOf(row);
	const meta = {
		taskId: row.taskId,
		hostLabel: "local",
		repo: row.repo,
		worktree: row.worktree,
		branch: row.branch,
		agent: row.agent,
		threadLink: "x",
		registeredAt: T0,
		timezone: "Asia/Seoul",
	};
	const spec = renderSpec(
		meta,
		{ title: "t", risk: "L2", goal: "g", scope: [], exclusions: [], acceptance: [], repo: row.repo },
		row.acceptance,
	).replaceAll("- [ ] AC-", "- [x] AC-");
	const outcome = [
		`# ${row.taskId} Outcome 증거`,
		"## 요약",
		"바뀌었습니다.",
		`## ${row.acceptance[0]?.id}`,
		"- test: bun test → 5 pass 0 fail",
		"",
	].join("\n");
	const files: Record<string, string> = {
		[`${dir}/spec.md`]: spec,
		[`${dir}/PROGRESS.md`]: renderProgress(row.taskId, T0, "Asia/Seoul"),
		[`${dir}/outcome.md`]: outcome,
	};
	const stamps: MemoRig["stamps"] = {};
	for (const [path, content] of Object.entries(files)) stamps[path] = { size: content.length, mtimeMs: T0 };
	const reads = { count: 0 };
	const stats = { count: 0 };
	const unused = () => {
		throw new Error("not used");
	};
	const ops: TaskHostOps = {
		pathExists: unused,
		createWorktree: unused,
		removeWorktree: unused,
		writeFile: unused,
		commitDocs: unused,
		commitOnTaskBranch: async () => "missing",
		branchDiff: unused,
		readPlan: unused,
		removeRecords: unused,
		readFile: async (path) => {
			reads.count += 1;
			return { ok: true, value: files[path] };
		},
		readBytes: unused,
		runCheck: unused,
		headOf: unused,
		...(over.statFiles === false
			? {}
			: {
					statFiles: async (paths) => {
						stats.count += 1;
						if (over.failStat === true) return { ok: false, error: "host down" };
						return { ok: true, value: paths.map((path) => stamps[path]) };
					},
				}),
	};
	return { row, files, stamps, reads, stats, ops, clock: { ms: T0 }, memo: new TaskEvalMemo() };
}

describe("r55 opt F4: dashboard task evaluation memo", () => {
	test("an unchanged task is served from the memo (one read, a stat per call)", async () => {
		const rig = memoRig();
		const first = await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
		expect(first.ok).toBe(true);
		expect(rig.reads.count).toBe(3);
		expect(rig.stats.count).toBe(1);
		const second = await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
		expect(second).toBe(first);
		expect(rig.reads.count).toBe(3);
		expect(rig.stats.count).toBe(2);
	});

	test("a changed file re-reads and the judgement follows the new content", async () => {
		const rig = memoRig();
		const first = await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
		expect(first.ok && first.judgement.current).toBe("S1");
		const dir = docsDirOf(rig.row);
		const progress = `${dir}/PROGRESS.md`;
		rig.files[progress] = (rig.files[progress] ?? "").replace("current: S1", "current: S2");
		rig.stamps[progress] = { size: (rig.files[progress] ?? "").length, mtimeMs: T0 + 1000 };
		const second = await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
		expect(second).not.toBe(first);
		expect(second.ok && second.judgement.current).toBe("S2");
		expect(rig.reads.count).toBe(6);
	});

	test("a reader without statFiles reads every time", async () => {
		const rig = memoRig({ statFiles: false });
		await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
		await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
		expect(rig.reads.count).toBe(6);
		expect(rig.stats.count).toBe(0);
	});

	test("a failed stat reads every time", async () => {
		const rig = memoRig({ failStat: true });
		await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
		await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
		expect(rig.reads.count).toBe(6);
		expect(rig.stats.count).toBe(2);
	});

	test("a failed evaluation is not stored", async () => {
		const rig = memoRig();
		const dir = docsDirOf(rig.row);
		const outcome = `${dir}/outcome.md`;
		const failing: TaskHostOps = {
			...rig.ops,
			readFile: async (path) => {
				rig.reads.count += 1;
				return path === outcome ? { ok: false, error: "host down" } : { ok: true, value: rig.files[path] };
			},
		};
		const failed = await rig.memo.evaluate(rig.row, failing, () => rig.clock.ms);
		expect(failed.ok).toBe(false);
		expect(rig.reads.count).toBe(3);
		const fixed = await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
		expect(fixed.ok).toBe(true);
		expect(rig.reads.count).toBe(6);
	});

	test("the backstop re-reads an unchanged task", async () => {
		const rig = memoRig();
		await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
		rig.clock.ms += EVAL_MEMO_BACKSTOP_MS + 1;
		await rig.memo.evaluate(rig.row, rig.ops, () => rig.clock.ms);
		expect(rig.reads.count).toBe(6);
		expect(rig.stats.count).toBe(2);
	});
});
