import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rewriteBackupRef } from "../src/tasks/base-rewrite";
import { renderProgress, renderSpec } from "../src/tasks/docs";
import { evaluateTask, memoryTaskChecks } from "../src/tasks/evaluate";
import { createTaskHostOps } from "../src/tasks/host";
import type { TaskRow } from "../src/tasks/ledger";
import { git } from "./helpers/git-fixtures";
import { TaskPrWorld } from "./helpers/task-pr-harness";

// 설계 B: the remote base branch's history is rewritten (force-updated) under a local [TASK] that is not pushed yet. The real
// daemon and the real judgement (`evaluateTask`: an evidence commit must be a new commit after `base_sha`), real git
// with real cherry-picks in temp directories, a local bare repository as GitHub's copy, a fake `gh`.

let w: TaskPrWorld;

afterEach(async () => {
	await w.close();
});

const tipOf = (row: TaskRow): string => git(w.repo, "rev-parse", row.branch);
const outcomeOf = (row: TaskRow): string => readFileSync(join(row.docsDir, "outcome.md"), "utf8");

/** spec·PROGRESS·outcome of a finished task whose acceptance items are proven by `evidence` (one commit line each, plus `extra`). */
function writeDocs(row: TaskRow, evidence: string[], extra = ""): void {
	const meta = {
		taskId: row.taskId,
		hostLabel: "local",
		repo: row.repo,
		worktree: row.worktree,
		branch: row.branch,
		agent: row.agent,
		threadLink: "x",
		registeredAt: w.clock.now(),
		timezone: "Asia/Seoul",
	};
	const spec = renderSpec(
		meta,
		{ title: "t", risk: "L2", goal: "g", scope: [], exclusions: [], acceptance: [], repo: row.repo },
		row.acceptance,
	).replaceAll("- [ ] AC-", "- [x] AC-");
	writeFileSync(join(row.docsDir, "spec.md"), spec);
	writeFileSync(join(row.docsDir, "PROGRESS.md"), renderProgress(row.taskId, w.clock.now(), "Asia/Seoul"));
	const sections = evidence.map((sha, i) => `## AC-${i + 1}\n- commit: ${sha.slice(0, 9)} feat: ${i + 1}\n`);
	writeFileSync(
		join(row.docsDir, "outcome.md"),
		`# ${row.taskId} Outcome 증거\n## 요약\n바뀌었습니다.\n${sections.join("")}${extra}`,
	);
}

/**
 * A task on `main` at m1 (`a.txt`), the base moved on to m2 and merged in by the worker, then `c.txt` and a commit that
 * only re-recorded `spec/covered.blobs`; outcome.md proves AC-1 with the `a.txt` commit and AC-2 with the `c.txt` one.
 */
async function mergedTask(options: { requiredChecks?: string[] } = {}) {
	w = await TaskPrWorld.start(options);
	const init = git(w.repo, "rev-parse", "HEAD");
	const m1 = w.commit(w.repo, ["m1.txt"]);
	git(w.repo, "push", "-q", "origin", "main");
	const { row, sha: t1 } = w.seed({ acceptance: ["하나", "둘"] });
	w.moveBaseAhead(["m2.txt"]);
	git(row.worktree, "fetch", "-q", "origin", "main");
	git(row.worktree, "merge", "-q", "--no-edit", "origin/main");
	const t2 = w.commit(row.worktree, ["c.txt"]);
	w.commit(row.worktree, ["spec/covered.blobs"], "recorded\n");
	writeDocs(row, [t1, t2]);
	w.judge = (task, options) =>
		evaluateTask(task, createTaskHostOps(), memoryTaskChecks(), undefined, options?.integrityBase);
	return { row, init, m1, t1, t2, oldTip: tipOf(row) };
}

/** Force-updates the remote base branch: its commits after `from` made again under new messages, then `extra` commits on top. */
function rewriteBase(from: string, extra: { files: string[]; content?: string }[] = []): string {
	const work = join(mkdtempSync(join(w.root, "rewrite-")), "w");
	git(w.root, "clone", "-q", w.bare, work);
	const old = git(work, "rev-list", "--reverse", `${from}..HEAD`)
		.split("\n")
		.filter((line) => line !== "");
	git(work, "reset", "-q", "--hard", from);
	for (const commit of old) {
		git(work, "cherry-pick", commit);
		git(work, "commit", "--amend", "-q", "-m", `reworded: ${git(work, "log", "-1", "--format=%s", commit)}`);
	}
	for (const commit of extra) w.commit(work, commit.files, commit.content);
	git(work, "push", "-q", "--force", "origin", "HEAD:refs/heads/main");
	return git(work, "rev-parse", "HEAD");
}

const subjects = (from: string, to: string): string[] =>
	git(w.repo, "log", "--reverse", "--format=%s", `${from}..${to}`).split("\n");

describe("이력 재작성 복구: 레인 고유 커밋만 새 기준 위로", () => {
	test("옛 main을 merge한 브랜치: 고유 커밋 2개만 옮기고 증거 해시·base_sha를 갱신한 뒤 재판정이 통과해 PR이 열린다", async () => {
		const { row, init, t1, t2, oldTip } = await mergedTask();
		const newBase = rewriteBase(init);
		const outcome = await w.daemon.autoLand(row);
		expect(outcome).toMatchObject({ state: "pr-open" });
		const tip = tipOf(row);
		// a.txt and c.txt only: no old main commit, no merge, no covered.blobs-only commit.
		expect(subjects(newBase, tip)).toEqual(["add a.txt", "add c.txt"]);
		expect(git(w.repo, "merge-base", "--is-ancestor", newBase, tip)).toBe("");
		expect(existsSync(join(row.worktree, "spec", "covered.blobs"))).toBe(false);
		expect(git(w.repo, "rev-parse", rewriteBackupRef(row.taskId))).toBe(oldTip);
		const [n1, n2] = git(w.repo, "rev-list", "--reverse", `${newBase}..${tip}`).split("\n");
		const text = outcomeOf(row);
		expect(text).toContain(`- commit: ${n1?.slice(0, 9)} feat: 1`);
		expect(text).toContain(`- commit: ${n2?.slice(0, 9)} feat: 2`);
		expect(text).not.toContain(t1.slice(0, 9));
		expect(text).not.toContain(t2.slice(0, 9));
		expect(w.row(row.taskId).baseSha).toBe(newBase);
		// The re-judgement ran on the moved tip with the new base, and it passed (the PR is open).
		expect(w.judgeCalls).toHaveLength(1);
		expect(w.judgeCalls[0]?.row.baseSha).toBe(newBase);
		expect(w.record(row.taskId)).toMatchObject({ state: "active", sha: tip, prLand: { pushedSha: tip } });
		expect(w.logLines.some((line) => line.includes("task_base_rewritten") && line.includes("picked=2"))).toBe(true);
	});
});

describe("이력 재작성 복구 안 함: 브랜치 끝·base_sha 그대로, stop 사유", () => {
	async function expectStopped(row: TaskRow, oldTip: string, reason: string): Promise<void> {
		const before = w.row(row.taskId).baseSha;
		const outcome = await w.daemon.autoLand(row);
		expect(outcome).toMatchObject({ state: "blocked", reason: expect.stringContaining(reason) });
		expect(tipOf(row)).toBe(oldTip);
		expect(git(row.worktree, "rev-parse", "HEAD")).toBe(oldTip);
		expect(w.row(row.taskId).baseSha).toBe(before);
		expect(w.row(row.taskId).status).toBe("review");
		expect(w.judgeCalls).toHaveLength(0);
		expect(w.fake.callsOf("git", "push")).toHaveLength(0);
		expect(w.logLines.some((line) => line.includes("task_base_rewritten"))).toBe(false);
	}

	for (const [name, prLand] of [
		["pushedSha", { pushedSha: "0".repeat(40) }],
		["number", { number: 7 }],
	] as const) {
		test(`이미 push됨(land_json.prLand.${name})`, async () => {
			const { row, init, oldTip } = await mergedTask();
			rewriteBase(init);
			w.daemon.store.tasks.setLand(row.taskId, {
				mode: "pr",
				state: "blocked",
				requestedBy: "auto",
				reason: "이전 착지",
				prLand: { branch: row.branch, ...prLand },
			});
			await expectStopped(row, oldTip, "이미 push됨");
		});
	}

	test("이미 push됨(원격에 task 브랜치가 있음)", async () => {
		const { row, init, oldTip } = await mergedTask();
		git(w.repo, "push", "-q", "origin", row.branch);
		rewriteBase(init);
		await expectStopped(row, oldTip, `원격에 ${row.branch}가 이미 있음`);
	});

	test("미커밋 변경", async () => {
		const { row, init, oldTip } = await mergedTask();
		rewriteBase(init);
		writeFileSync(join(row.worktree, "wip.txt"), "wip\n");
		await expectStopped(row, oldTip, "커밋 안 된 변경");
	});

	test("cherry-pick 충돌: abort 뒤 옛 끝으로", async () => {
		const { row, init, oldTip } = await mergedTask();
		rewriteBase(init, [{ files: ["a.txt"], content: "base a\n" }]);
		await expectStopped(row, oldTip, "cherry-pick 충돌");
		expect(git(row.worktree, "status", "--porcelain")).toBe("");
	});

	test("변경 줄 수 불일치: 새 기준에 같은 patch가 있어 빠진 커밋", async () => {
		const { row, init, oldTip } = await mergedTask();
		rewriteBase(init, [{ files: ["c.txt"] }]);
		await expectStopped(row, oldTip, "변경 줄 수");
		expect(git(row.worktree, "status", "--porcelain")).toBe("");
	});

	test("증거 해시 짝 없음: outcome.md가 재작성된 옛 main 커밋을 가리킨다", async () => {
		const { row, init, m1, t1, t2, oldTip } = await mergedTask();
		writeDocs(row, [t1, t2], `- commit: ${m1.slice(0, 9)} base\n`);
		rewriteBase(init);
		const text = outcomeOf(row);
		await expectStopped(row, oldTip, `증거 해시 짝 없음: ${m1.slice(0, 9)}`);
		expect(outcomeOf(row)).toBe(text);
		expect(git(row.worktree, "status", "--porcelain")).toBe("");
	});
});
