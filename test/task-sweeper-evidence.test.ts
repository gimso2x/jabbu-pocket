import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realProcessRunner } from "../src/dispatch/omp";
import { taskChangedPaths } from "../src/tasks/progress-evidence";
import { restatedHash } from "../src/tasks/resume-check";
import { git as gitFixture } from "./helpers/git-fixtures";
import { judgement, MIN, type Rig, rig, T0, tempDir, texts } from "./helpers/task-sweeper-harness";

/** Repositories the running test made; each is removed when its test ends. */
export const repoRoots: string[] = [];
afterEach(() => {
	for (const root of repoRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A temporary repository on `branch` with one commit (`README.md`), removed when its test ends. */
export function repoOn(branch: string, prefix = "jabbu-overlap-"): string {
	const repo = tempDir(prefix);
	repoRoots.push(repo);
	gitFixture(repo, "init", "-q", "-b", branch);
	writeFileSync(join(repo, "README.md"), "hello\n");
	gitFixture(repo, "add", "README.md");
	gitFixture(repo, "commit", "-q", "-m", "init");
	return repo;
}

describe("taskChangedPaths", () => {
	/** On a task branch: one committed file, one modified tracked file, one untracked file, one docs/tasks file. */
	function work(repo: string): void {
		gitFixture(repo, "checkout", "-q", "-b", "task/T-1");
		mkdirSync(join(repo, "src"));
		writeFileSync(join(repo, "src", "a.ts"), "a\n");
		gitFixture(repo, "add", "src/a.ts");
		gitFixture(repo, "commit", "-q", "-m", "a");
		writeFileSync(join(repo, "README.md"), "changed\n");
		writeFileSync(join(repo, "new file.txt"), "n\n");
		mkdirSync(join(repo, "docs", "tasks", "T-1"), { recursive: true });
		writeFileSync(join(repo, "docs", "tasks", "T-1", "PROGRESS.md"), "p\n");
	}

	test("AC-4b: a repository without main falls back to master", async () => {
		const repo = repoOn("master");
		work(repo);
		expect(await taskChangedPaths(repo, realProcessRunner)).toEqual({
			ok: true,
			paths: ["README.md", "new file.txt", "src/a.ts"],
		});
	});

	test("AC-4b: a clone uses origin/HEAD before main or master", async () => {
		const upstream = repoOn("trunk");
		const clone = tempDir("jabbu-overlap-clone-");
		repoRoots.push(clone);
		gitFixture(tmpdir(), "clone", "-q", upstream, clone);
		work(clone);
		expect(await taskChangedPaths(clone, realProcessRunner)).toEqual({
			ok: true,
			paths: ["README.md", "new file.txt", "src/a.ts"],
		});
	});

	test("AC-4b: no base branch at all is a failure with a reason", async () => {
		const repo = repoOn("trunk");
		work(repo);
		const result = await taskChangedPaths(repo, realProcessRunner);
		expect(result.ok).toBe(false);
		expect(result.ok === false && result.reason).toBe("no_base_branch");
	});
});

describe("TaskSweeper: the resumed agent's restated line", () => {
	const RESTATED = "로그 회전 / S2 회전 구현 / bun test 통과";
	const MISSING = "⚠️ 재개 뒤 PROGRESS는 갱신됐지만 재개 이해(restated)가 없습니다";
	/** Marks a resume at `at` the way `resumeTask` does, with the `restated` value PROGRESS.md had then. */
	const resumeAt = (r: Rig, at: number, before: string): void => {
		r.ledger.recordNotice(r.row.taskId, `resume:${at}`);
		r.ledger.recordNotice(r.row.taskId, `restated-before:${at}:${restatedHash(before)}`);
	};

	test("a new value is posted once; the same value never again; a changed one once more", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: judgement({ restated: RESTATED }) };
		await r.sweeper.sweep();
		expect(texts(r)).toEqual([`🔁 재개 이해: ${RESTATED}`]);
		expect(r.ledger.require(r.row.taskId).notices).toHaveProperty(`restated:${restatedHash(RESTATED)}`);
		await r.sweeper.sweep();
		expect(texts(r)).toHaveLength(1);
		r.next.value = { ok: true, judgement: judgement({ restated: "로그 회전 / S3 문서 / guide.md 두 줄" }) };
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(texts(r)).toEqual([`🔁 재개 이해: ${RESTATED}`, "🔁 재개 이해: 로그 회전 / S3 문서 / guide.md 두 줄"]);
	});

	test("a failed post records nothing and the next sweep posts it", async () => {
		const warns: Array<[string, Record<string, unknown> | undefined]> = [];
		const r = rig({ log: { info() {}, warn: (event, fields) => warns.push([event, fields]) } });
		r.next.value = { ok: true, judgement: judgement({ restated: RESTATED }) };
		r.transport.failNext.createMessage = [new Error("rate_limited")];
		const attempts = () => texts(r).filter((text) => text === `🔁 재개 이해: ${RESTATED}`).length;
		await r.sweeper.sweep();
		expect(attempts()).toBe(1); // the fake records the call it then fails
		expect(Object.keys(r.ledger.require(r.row.taskId).notices).some((key) => key.startsWith("restated:"))).toBe(false);
		expect(
			warns.some(([event, fields]) => event === "task_restated_post_failed" && fields?.task === r.row.taskId),
		).toBe(true);
		await r.sweeper.sweep();
		expect(attempts()).toBe(2);
		expect(r.ledger.require(r.row.taskId).notices).toHaveProperty(`restated:${restatedHash(RESTATED)}`);
		await r.sweeper.sweep();
		expect(attempts()).toBe(2);
	});

	test("PROGRESS updated after a resume without a restated line: one warning per resume", async () => {
		const r = rig();
		const resumed = T0 + 10 * MIN;
		resumeAt(r, resumed, "");
		r.clock.ms = T0 + 20 * MIN;
		r.next.value = { ok: true, judgement: judgement({ updatedAtMs: T0 + 15 * MIN }) };
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(texts(r)).toEqual([MISSING]);
		expect(r.ledger.require(r.row.taskId).notices).toHaveProperty(`restated-missing:${resumed}`);
		// The next resume is a new chance to write it, and a new warning when it is skipped again.
		const again = T0 + 30 * MIN;
		resumeAt(r, again, "");
		r.clock.ms = T0 + 40 * MIN;
		r.next.value = { ok: true, judgement: judgement({ updatedAtMs: T0 + 35 * MIN }) };
		await r.sweeper.sweep();
		expect(texts(r)).toEqual([MISSING, MISSING]);
	});

	test("restated left as it was before the resume is missing too; a new one is not", async () => {
		const r = rig();
		const OLD = "로그 회전 / S1 / 테스트";
		r.ledger.recordNotice(r.row.taskId, `restated:${restatedHash(OLD)}`); // posted before the resume
		resumeAt(r, T0 + 10 * MIN, OLD);
		r.clock.ms = T0 + 20 * MIN;
		r.next.value = { ok: true, judgement: judgement({ updatedAtMs: T0 + 15 * MIN, restated: OLD }) };
		await r.sweeper.sweep();
		expect(texts(r)).toEqual([MISSING]);

		const fresh = rig();
		resumeAt(fresh, T0 + 10 * MIN, OLD);
		fresh.clock.ms = T0 + 20 * MIN;
		fresh.next.value = { ok: true, judgement: judgement({ updatedAtMs: T0 + 15 * MIN, restated: RESTATED }) };
		await fresh.sweeper.sweep();
		expect(texts(fresh)).toEqual([`🔁 재개 이해: ${RESTATED}`]);
	});

	test("no warning before PROGRESS moves past the resume, or without any resume", async () => {
		const r = rig();
		resumeAt(r, T0 + 10 * MIN, "");
		r.clock.ms = T0 + 20 * MIN;
		r.next.value = { ok: true, judgement: judgement({ updatedAtMs: T0 + 10 * MIN }) };
		await r.sweeper.sweep();
		expect(texts(r)).toEqual([]);

		const never = rig();
		never.next.value = { ok: true, judgement: judgement({ updatedAtMs: T0 + 15 * MIN }) };
		never.clock.ms = T0 + 20 * MIN;
		await never.sweeper.sweep();
		expect(texts(never)).toEqual([]);
	});

	test("a resume known only from the ledger's resume dispatch transition counts too", async () => {
		const r = rig();
		r.ledger.transition(r.row.taskId, "blocked", "bot", "PROGRESS status: blocked");
		r.clock.ms = T0 + 10 * MIN;
		r.ledger.transition(r.row.taskId, "working", "bot", "resume dispatch");
		r.clock.ms = T0 + 20 * MIN;
		r.next.value = { ok: true, judgement: judgement({ updatedAtMs: T0 + 15 * MIN }) };
		await r.sweeper.sweep();
		expect(texts(r)).toEqual([MISSING]);
		expect(r.ledger.require(r.row.taskId).notices).toHaveProperty(`restated-missing:${T0 + 10 * MIN}`);
	});
});
