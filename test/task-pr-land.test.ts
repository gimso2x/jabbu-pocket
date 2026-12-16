import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonTaskPrLand } from "../src/daemon/daemon-task-pr-land";
import type { PrTools } from "../src/lanes/pr";
import { PR_LAND_POLL_MS } from "../src/lanes/pr-land-steps";
import type { AutoLandPolicy } from "../src/tasks/auto-land-policy";
import { CANCEL_NOTE, FIX_NOTE } from "../src/tasks/card-buttons";
import type { TaskJudgement } from "../src/tasks/checker";
import { acceptanceItems, renderProgress, renderSpec } from "../src/tasks/docs";
import { evaluateTask, memoryTaskChecks } from "../src/tasks/evaluate";
import { createTaskHostOps, type TaskHostOps } from "../src/tasks/host";
import type { TaskLandOutcome } from "../src/tasks/land";
import { TaskLedger, type TaskRow } from "../src/tasks/ledger";
import type { TaskLandRecord } from "../src/tasks/ledger-schema";
import { buildMergeSettledCard, buildReachedCard } from "../src/tasks/notify";
import {
	isPrRetryable,
	PrLandRetry,
	type PrLandRetryDeps,
	prLandNoticeKey,
	prLandRetryCard,
	prLandStopText,
} from "../src/tasks/pr-land-retry";
import { finishTaskPrLand, integrityBaseOf } from "../src/tasks/pr-land-task";
import { git } from "./helpers/git-fixtures";
import { PLANTED, passed, SLUG, TaskPrWorld } from "./helpers/task-pr-harness";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("task-pr-land", () => {
	// A reached local [TASK] in a `lanes.land` pr repository lands through a PR: the real
	// daemon, real git in temp directories, a local bare repository as GitHub's copy of the repository, a fake `gh`.

	let w: TaskPrWorld;

	beforeEach(async () => {
		w = await TaskPrWorld.start();
	});

	afterEach(async () => {
		await w.close();
	});

	const pushes = () => w.fake.callsOf("git", "push");
	const ghCalls = () => w.fake.calls.filter((call) => call.program === "gh");
	const tipOf = (row: TaskRow, ref = row.branch): string => git(w.repo, "rev-parse", ref);

	/** Nothing the planted text matched is in the thread, the ledger row or the fake's records. */
	function expectNoPlanted(row: TaskRow): void {
		const seen = JSON.stringify([w.row(row.taskId), w.posts(), w.fake.calls.map((call) => call.argv)]);
		expect(seen).not.toContain(PLANTED);
	}

	/** Lands the seeded task by auto-merge; its PR is open afterwards. */
	async function open(options: Parameters<TaskPrWorld["seed"]>[0] = {}) {
		const seeded = w.seed(options);
		const outcome = await w.daemon.autoLand(seeded.row);
		expect(outcome).toMatchObject({ state: "pr-open" });
		return seeded;
	}

	describe("게이트: push·gh 호출 0회로 blocked, TASK는 review", () => {
		async function expectBlocked(row: TaskRow, reason: string): Promise<void> {
			const outcome = await w.daemon.autoLand(row);
			expect(outcome).toMatchObject({ state: "blocked", reason: expect.stringContaining(reason) });
			expect(pushes()).toHaveLength(0);
			expect(ghCalls()).toHaveLength(0);
			expect(w.row(row.taskId).status).toBe("review");
			expect(w.mergeInbounds()).toHaveLength(0);
			expectNoPlanted(row);
		}

		test("게이트: 재판정이 실패하면(재판정 문제·판정 오류) 아무것도 내보내지 않는다", async () => {
			const { row } = w.seed();
			w.judge = async () => passed({ problems: ["AC-1: 조건 미충족"] });
			await expectBlocked(row, "재판정 문제");
			w.judge = async () => ({ ok: false, error: "spec.md를 읽지 못함" });
			await expectBlocked(row, "판정 오류");
			expect(w.leakInputs).toHaveLength(0);
		});

		test("게이트: dirty worktree면 blocked", async () => {
			const { row } = w.seed();
			writeFileSync(join(row.worktree, "wip.txt"), "wip\n");
			await expectBlocked(row, "커밋 안 된 변경");
			expect(w.leakInputs).toHaveLength(0);
		});

		test("게이트: 누출 검사 — denylist 줄이 diff에 있으면 blocked, 일치한 글자는 어디에도 없다", async () => {
			const { row } = w.seed({ commits: (wt) => w.commit(wt, ["a.txt"], `${PLANTED}\n`) });
			await expectBlocked(row, "누출 검사 실패 1건");
			expect(w.leakInputs).toHaveLength(1);
			const reason = (await w.daemon.autoLand(w.row(row.taskId))) as { reason: string };
			expect(reason.reason).toContain("a.txt:1 (denylist)");
		});

		test("게이트: 누출 검사 — 중간 커밋에만 있다 지운 denylist 줄도 blocked", async () => {
			const { row } = w.seed({
				commits: (wt) => {
					w.commit(wt, ["leak.txt"], `${PLANTED}\n`);
					git(wt, "rm", "-q", "--", "leak.txt");
					git(wt, "commit", "-q", "-m", "remove it again");
					w.commit(wt, ["a.txt"]);
				},
			});
			await expectBlocked(row, "leak.txt:1 (denylist)");
		});

		test("게이트: 누출 검사 — gitleaks만 잡은 비밀도 blocked", async () => {
			w.setGitleaks(
				`#!/bin/sh\nreport=""\nprev=""\nfor a in "$@"; do\n  if [ "$prev" = "--report-path" ]; then report="$a"; fi\n  prev="$a"\ndone\nprintf '%s' '[{"File":"secret.txt","StartLine":1,"RuleID":"aws-access-key"}]' > "$report"\nexit 3\n`,
			);
			const { row } = w.seed({ commits: (wt) => w.commit(wt, ["secret.txt"], "AKIAIOSFODNN7EXAMPLE\n") });
			await expectBlocked(row, "누출 검사 실패 1건");
			expect(w.leakInputs).toHaveLength(1);
			const reason = (await w.daemon.autoLand(w.row(row.taskId))) as { reason: string };
			expect(reason.reason).toContain("secret.txt:1 aws-access-key");
		});

		test("게이트: 누출 검사 — gitleaks가 실패하면 blocked (통과 아님)", async () => {
			w.setGitleaks("#!/bin/sh\nexit 1\n");
			const { row } = w.seed();
			await expectBlocked(row, "gitleaks failed (exit 1)");
			expect(w.leakInputs).toHaveLength(1);
		});

		test("게이트: 누출 검사 — 커미터 이메일에 denylist가 있으면 blocked", async () => {
			const { row } = w.seed({
				commits: (wt) => w.commit(wt, ["a.txt"], undefined, "-c", `user.email=dev@${PLANTED}.example`),
			});
			await expectBlocked(row, "committer (denylist)");
		});

		test("게이트: 누출 검사 — recordsRepo 경로(docs/tasks/)가 diff에 있으면 blocked", async () => {
			const { row } = w.seed({
				commits: (wt) => w.commit(wt, ["a.txt", "docs/tasks/T-20270101-1/spec.md"]),
			});
			await expectBlocked(row, "docs/tasks/T-20270101-1/spec.md:0 (records path)");
		});
	});

	describe("PR 생성: origin 직접 push, 본문은 acceptance 요약", () => {
		test("PR 생성: force 없이 push하고 포크는 0회, 본문은 --body-file 임시 파일(acceptance 요약)이며 outcome.md는 읽지 않는다", async () => {
			const { row, sha } = w.seed();
			const outcomeText = "OUTCOME-ONLY-MARKER-4471";
			const docs = row.docsDir;
			writeFileSync(join(docs, "outcome.md"), `## AC-1\n- ${outcomeText}\n`);
			writeFileSync(join(row.worktree, "notes.txt"), "WORKTREE-ONLY-MARKER-9012\n");
			git(row.worktree, "add", "--", "notes.txt");
			git(row.worktree, "commit", "-q", "-m", "notes");
			const tip = tipOf(row);
			expect(await w.daemon.autoLand(w.row(row.taskId))).toMatchObject({ state: "pr-open" });
			const pushed = pushes();
			expect(pushed).toHaveLength(1);
			expect(pushed[0]?.argv.slice(-3)).toEqual(["push", "origin", `${tip}:refs/heads/${row.branch}`]);
			expect(pushed[0]?.argv.some((arg) => arg.includes("force") || arg.startsWith("+") || arg === "-f")).toBe(false);
			expect(git(w.bare, "rev-parse", `refs/heads/${row.branch}`)).toBe(tip);
			expect(tip).not.toBe(sha);
			expect(w.fake.callsOf("gh", "fork")).toHaveLength(0);
			expect(w.fake.callsOf("gh", "repo")).toHaveLength(0);
			const created = w.fake.callsOf("gh", "pr", "create");
			expect(created).toHaveLength(1);
			expect(created[0]?.argv).toContain("--body-file");
			const body = created[0]?.bodyFile?.text ?? "";
			expect(body).toContain("수락기준 2/2 재판정 통과");
			expect(body).toContain("- AC-1 하나");
			expect(body).toContain("- AC-2 둘");
			for (const absent of [outcomeText, "WORKTREE-ONLY-MARKER-9012", row.worktree, docs])
				expect(body).not.toContain(absent);
			expect(w.fake.bodyDirs).toHaveLength(1);
			expect(existsSync(w.fake.bodyDirs[0] ?? "")).toBe(false);
			expect(w.record(row.taskId)).toMatchObject({
				mode: "pr",
				state: "active",
				requestedBy: "auto",
				sha: tip,
				baseBranch: "main",
				prLand: { number: 1, step: "pr-created", pushedSha: tip },
			});
			expect(w.row(row.taskId).status).toBe("review");
		});

		test("PR 생성: 이미 열린 PR이 있으면 `gh pr create`를 부르지 않고 그 번호를 쓴다", async () => {
			const { row } = w.seed();
			const tip = tipOf(row);
			git(row.worktree, "push", "-q", "origin", `${tip}:refs/heads/${row.branch}`);
			w.fake.prs.push({
				number: 7,
				url: `https://github.com/${SLUG}/pull/7`,
				head: row.branch,
				base: "main",
				title: row.title,
				body: "",
				state: "OPEN",
				headSha: tip,
			});
			await w.daemon.autoLand(row);
			expect(w.fake.callsOf("gh", "pr", "create")).toHaveLength(0);
			expect(w.record(row.taskId)?.prLand).toMatchObject({ number: 7, step: "pr-created" });
		});

		test("PR 생성: 승인 카드(requestApproval)는 0회 — 버튼이 달린 카드가 스레드에 올라가지 않는다", async () => {
			await open();
			const cards = w.transport.calls.filter(
				(call) => call.method === "createMessage" && (call.components?.length ?? 0) > 0,
			);
			expect(cards).toHaveLength(0);
			expect(w.posts().some((text) => text.includes("PR을 열었습니다"))).toBe(true);
		});
	});

	describe("CI 폴링: 스위퍼가 PR_LAND_POLL_MS 간격으로만 읽고 squash 머지한다", () => {
		test("CI 폴링: 간격 안에서는 읽지 않고, success면 검사한 sha로 머지·로컬 ff·정리·done(core-land)", async () => {
			const { row } = await open();
			const sha = w.record(row.taskId)?.sha ?? "";
			w.fake.setCi(sha, "pending");
			await w.poll();
			const reads = ghCalls().length;
			expect(w.record(row.taskId)?.prLand.lastPolledAt).toBeNumber();
			// Inside the interval: the PR is not read.
			w.advance(PR_LAND_POLL_MS - 1_000);
			await w.daemon.sweepTasks();
			expect(ghCalls()).toHaveLength(reads);
			expect(w.fake.callsOf("gh", "merge")).toHaveLength(0);

			w.fake.setCi(sha, "success");
			const before = tipOf(row, "main");
			await w.poll(2_000);
			const merges = w.fake.callsOf("gh", "merge");
			expect(merges).toHaveLength(1);
			expect(merges[0]?.argv).toEqual(
				expect.arrayContaining(["--squash", "--delete-branch", "--match-head-commit", sha]),
			);
			const remoteBase = git(w.bare, "rev-parse", "refs/heads/main");
			expect(remoteBase).not.toBe(before);
			expect(git(w.repo, "rev-parse", "refs/heads/main")).toBe(remoteBase);
			expect(git(w.repo, "rev-parse", "refs/remotes/origin/main")).toBe(remoteBase);
			expect(existsSync(join(w.repo, "a.txt"))).toBe(true);
			expect(existsSync(row.worktree)).toBe(false);
			expect(git(w.repo, "branch", "--list", row.branch)).toBe("");
			expect(w.row(row.taskId).status).toBe("done");
			expect(w.daemon.store.tasks.history(row.taskId).at(-1)).toMatchObject({
				fromStatus: "review",
				toStatus: "done",
				actor: "core-land",
			});
			expect(w.posts().some((text) => text.includes(`https://github.com/${SLUG}/pull/1`))).toBe(true);
			expect(readFileSync(join(w.repo, "a.txt"), "utf8")).toBe("a.txt\n");
		});
	});

	describe("머지 고정: 검사한 sha에만, 머지 직전 재검사", () => {
		test("머지 고정: PR head가 바뀌었으면 머지 0회로 held, TASK는 review", async () => {
			const { row } = await open();
			const sha = w.record(row.taskId)?.sha ?? "";
			w.fake.setCi(sha, "success");
			// A foreign commit lands on the PR branch.
			const foreign = w.commit(row.worktree, ["foreign.txt"]);
			git(w.repo, "push", "-q", "origin", `${foreign}:refs/heads/${row.branch}`);
			await w.poll();
			expect(w.record(row.taskId)).toMatchObject({
				state: "held",
				reason: expect.stringMatching(/^보류: PR head가 바뀜/),
			});
			expect(w.fake.callsOf("gh", "merge")).toHaveLength(0);
			expect(w.row(row.taskId).status).toBe("review");
			expect(w.posts().some((text) => text.includes("PR 반영 보류"))).toBe(true);
			// The stop card carries the `머지` button labelled "PR 다시 올리기" (a retry is the same click).
			const card = w.transport.calls.find(
				(call) => call.method === "createMessage" && JSON.stringify(call.embeds ?? "").includes("PR 반영 보류"),
			);
			expect(JSON.stringify(card && "components" in card ? card.components : [])).toContain(
				`jabbu:task:merge:${row.taskId}`,
			);
		});

		test("머지 고정: 머지 종료코드가 0이 아니어도 PR이 MERGED면 성공으로 진행한다", async () => {
			w.fake.mergeExit = 1;
			const { row } = await open();
			w.fake.setCi(w.record(row.taskId)?.sha ?? "", "success");
			await w.poll();
			expect(w.fake.callsOf("gh", "merge")).toHaveLength(1);
			expect(w.fake.prs[0]?.state).toBe("MERGED");
			expect(w.row(row.taskId).status).toBe("done");
		});

		test("머지 고정: 머지 직전 누출 검사가 한 번 더 돈다 — 편집된 PR 본문의 denylist는 머지 0회로 blocked", async () => {
			const { row } = await open();
			const sha = w.record(row.taskId)?.sha ?? "";
			w.fake.setCi(sha, "success");
			const gateChecks = w.leakInputs.length;
			expect(gateChecks).toBe(1);
			const pr = w.fake.prs[0];
			if (pr !== undefined) pr.body += `\n${PLANTED}\n`;
			await w.poll();
			expect(w.leakInputs).toHaveLength(gateChecks + 1);
			expect(w.record(row.taskId)).toMatchObject({
				state: "blocked",
				reason: expect.stringContaining("머지 직전 누출 검사 실패"),
			});
			expect(w.fake.callsOf("gh", "merge")).toHaveLength(0);
			expectNoPlanted(row);
		});

		test("머지 고정: 머지 직전 재검사는 정상 경로에서도 한 번 더 돈다", async () => {
			const { row } = await open();
			w.fake.setCi(w.record(row.taskId)?.sha ?? "", "success");
			await w.poll();
			expect(w.leakInputs).toHaveLength(2);
			expect(w.row(row.taskId).status).toBe("done");
		});

		test("머지 고정: 동결 중 ci-green TASK는 머지하지 않고, 풀리면 이어서 머지한다", async () => {
			const { row } = await open();
			w.fake.setCi(w.record(row.taskId)?.sha ?? "", "success");
			const freeze = join(w.home.dir, "FROZEN");
			writeFileSync(freeze, JSON.stringify({ since: "2027-01-15T00:00:00.000Z", reason: "test", by: "test" }));
			w.jumpRealClock();
			await w.poll();
			expect(w.record(row.taskId)).toMatchObject({ state: "active", prLand: { step: "ci-green" } });
			expect(w.fake.callsOf("gh", "merge")).toHaveLength(0);
			rmSync(freeze);
			w.jumpRealClock();
			await w.poll();
			expect(w.fake.callsOf("gh", "merge")).toHaveLength(1);
			expect(w.row(row.taskId).status).toBe("done");
		});
	});

	/** The resume prompts the worker got for a PR landing sent back to it (a sweep's own reminders are not these). */
	const prompts = () =>
		w.herdr
			.filter((cmd) => cmd[2] === "prompt")
			.map((cmd) => cmd[4] ?? "")
			.filter((text) => text.includes("PR 반영을 마치지 못했습니다"));

	/** The worker's next move: a new commit on the same branch and the task reaches review again. */
	function workerFixes(row: TaskRow, file: string, content?: string): string {
		const sha = w.commit(row.worktree, [file], content);
		w.daemon.store.tasks.transition(row.taskId, "review", "bot");
		return sha;
	}

	describe("반송: CI 빨강은 워커로, 같은 PR에서 이어 간다", () => {
		/** Opens the PR and turns its CI red (`test` and `lint` fail). */
		async function red() {
			const seeded = await open();
			const sha = w.record(seeded.row.taskId)?.sha ?? "";
			w.fake.setCi(sha, "failure", ["test", "lint"]);
			await w.poll();
			return { ...seeded, sha };
		}

		test("반송: 스레드에 실패 잡 요약이 한 번, 워커에 재개 프롬프트, TASK는 working, 레코드는 rework(step 없음)", async () => {
			const { row, sha } = await red();
			const notices = w.posts().filter((text) => text.includes("CI가 실패했습니다"));
			expect(notices).toHaveLength(1);
			expect(notices[0]).toContain("test");
			expect(notices[0]).toContain("lint");
			expect(notices[0]).toContain(`https://github.com/${SLUG}/actions/runs/`);
			expect(w.row(row.taskId).status).toBe("working");
			const record = w.record(row.taskId);
			expect(record).toMatchObject({ mode: "pr", state: "rework", prLand: { number: 1, bounces: 1 } });
			expect(record?.prLand.step).toBeUndefined();
			expect(record?.sha).toBe(sha);
			expect(record?.baseBranch).toBe("main");
			expect(record?.prLand.failedSig).toBeString();
			const sent = prompts();
			expect(sent).toHaveLength(1);
			expect(sent[0]).toContain(`같은 브랜치 \`${row.branch}\``);
			expect(sent[0]).toContain("force push");
			expect(w.mergeInbounds()).toHaveLength(0);
		});

		test("반송: 스위퍼는 rework 레코드를 폴링·재개하지 않는다 — 실패 요약은 다시 올라가지 않는다", async () => {
			const { row } = await red();
			const gh = ghCalls().length;
			const sent = prompts().length;
			for (let tick = 0; tick < 3; tick++) await w.poll();
			expect(ghCalls()).toHaveLength(gh);
			expect(prompts()).toHaveLength(sent);
			expect(w.posts().filter((text) => text.includes("CI가 실패했습니다"))).toHaveLength(1);
			expect(w.record(row.taskId)?.state).toBe("rework");
		});

		test("반송: 새 커밋으로 다시 도달하면 rejudge부터 돌아 같은 브랜치·같은 PR 번호로 이어지고 누출 검사가 새 커밋에서 다시 돈다", async () => {
			const { row } = await red();
			const judged = w.judgeCalls.length;
			const checked = w.leakInputs.length;
			const fixed = workerFixes(row, "b.txt");
			const outcome = await w.daemon.autoLand(w.row(row.taskId));
			expect(outcome).toMatchObject({ state: "pr-open" });
			expect(w.judgeCalls).toHaveLength(judged + 1);
			expect(w.leakInputs).toHaveLength(checked + 1);
			expect(w.leakInputs.at(-1)?.sha).toBe(fixed);
			expect(w.record(row.taskId)).toMatchObject({
				state: "active",
				sha: fixed,
				prLand: { number: 1, step: "pr-created", pushedSha: fixed },
			});
			expect(w.fake.callsOf("gh", "pr", "create")).toHaveLength(1);
			expect(w.fake.prs).toHaveLength(1);
			expect(git(w.bare, "rev-parse", `refs/heads/${row.branch}`)).toBe(fixed);
			expect(pushes()).toHaveLength(2);
			expect(pushes().every((call) => !call.argv.some((arg) => arg.includes("force") || arg.startsWith("+")))).toBe(
				true,
			);
		});

		test("반송: 반송 뒤 새 커밋에 denylist 줄이 있으면 다시 도달해도 push 0회로 blocked", async () => {
			const { row } = await red();
			workerFixes(row, "b.txt", `${PLANTED}\n`);
			const pushed = pushes().length;
			const outcome = await w.daemon.autoLand(w.row(row.taskId));
			expect(outcome).toMatchObject({ state: "blocked", reason: expect.stringContaining("누출 검사 실패") });
			expect(pushes()).toHaveLength(pushed);
			expect(w.record(row.taskId)?.state).toBe("blocked");
			expectNoPlanted(row);
		});

		test("반송: BOUNCES_MAX(3)번 반송된 뒤에도 빨강이면 blocked — 워커는 더 깨우지 않는다", async () => {
			const { row } = await open();
			for (let round = 1; round <= 3; round++) {
				const record = w.record(row.taskId);
				w.fake.setCi(record?.sha ?? "", "failure", ["test"]);
				await w.poll();
				expect(w.record(row.taskId)).toMatchObject({ state: "rework", prLand: { bounces: round } });
				workerFixes(w.row(row.taskId), `fix-${round}.txt`);
				expect(await w.daemon.autoLand(w.row(row.taskId))).toMatchObject({ state: "pr-open" });
			}
			const sent = prompts().length;
			w.fake.setCi(w.record(row.taskId)?.sha ?? "", "failure", ["test"]);
			await w.poll();
			expect(w.record(row.taskId)).toMatchObject({ state: "blocked", reason: expect.stringContaining("3번") });
			expect(w.row(row.taskId).status).toBe("review");
			expect(prompts()).toHaveLength(sent);
		});
	});

	describe("핸드오프 없음: pr 모드는 모델 턴 '머지해'를 만들지 않는다", () => {
		test("핸드오프 없음: base가 앞서 merge가 충돌하면 워커 반송, ingestOwnerText 0회, rebase 호출 0회", async () => {
			const { row } = w.seed({ commits: (wt) => w.commit(wt, ["a.txt"], "task a\n") });
			w.moveBaseAhead(["a.txt"], "main a\n");
			const tip = tipOf(row);
			const outcome = await w.daemon.autoLand(row);
			expect(outcome).toMatchObject({ state: "rework", reason: expect.stringContaining("충돌") });
			expect(w.mergeInbounds()).toHaveLength(0);
			expect(w.transport.calls.some((call) => JSON.stringify(call).includes("🤖 자동 머지"))).toBe(false);
			expect(w.daemon.store.listInbound()).toHaveLength(0);
			const all = [...w.gitCalls, ...w.fake.calls.map((call) => call.argv)];
			expect(all.some((argv) => argv.includes("rebase"))).toBe(false);
			expect(all.some((argv) => argv.includes("merge") && argv.includes("origin/main"))).toBe(true);
			expect(pushes()).toHaveLength(0);
			expect(ghCalls()).toHaveLength(0);
			expect(tipOf(row)).toBe(tip);
			expect(git(row.worktree, "status", "--porcelain")).toBe("");
			expect(w.row(row.taskId).status).toBe("working");
			expect(w.record(row.taskId)).toMatchObject({ state: "rework", prLand: { bounces: 1 } });
			const sent = prompts();
			expect(sent).toHaveLength(1);
			expect(sent[0]).toContain("git merge origin/main");
			expect(sent[0]).toContain("rebase");
		});

		test("핸드오프 없음: 오너가 봐야 하는 판정 문제는 handoff가 아니라 blocked다(재판정 문제·판정 오류·무결성 경고)", async () => {
			const { row } = w.seed();
			const cases = [
				[passed({ problems: ["AC-1: 조건 미충족"] }), "재판정 문제"],
				[{ ok: false as const, error: "읽지 못함" }, "판정 오류"],
				[passed({ integrityWarnings: ["무결성 stub_implementation: x"] }), "무결성 경고"],
			] as const;
			for (const [verdict, reason] of cases) {
				w.judge = async () => verdict;
				const outcome = await w.daemon.autoLand(w.row(row.taskId));
				expect(outcome).toMatchObject({ state: "blocked", reason: expect.stringContaining(reason) });
			}
			expect(w.mergeInbounds()).toHaveLength(0);
			expect(w.daemon.store.listInbound()).toHaveLength(0);
			expect(w.row(row.taskId).status).toBe("review");
		});

		test("핸드오프 없음: 머지 버튼도 같다 — blocked면 카드 노트만 바뀌고 '머지해'는 들어가지 않는다", async () => {
			const { row } = w.seed();
			w.judge = async () => passed({ problems: ["AC-1: 조건 미충족"] });
			await w.clickMerge(row.taskId);
			expect(w.mergeInbounds()).toHaveLength(0);
			expect(w.daemon.store.listInbound()).toHaveLength(0);
			expect(w.judgeCalls).toHaveLength(1);
		});
	});

	describe("낡은 sha: 새 커밋으로 다시 도달하면 게이트부터", () => {
		test("낡은 sha: 저장된 pushedSha와 다른 새 커밋이면 step을 비우고 게이트부터 돌며 sha·baseBranch는 새 값, 낡은 sha로 머지하지 않는다", async () => {
			const { row } = await open();
			const old = w.record(row.taskId)?.sha ?? "";
			// The record of the earlier landing says other values than the new landing's.
			const record = w.record(row.taskId);
			if (record === null) throw new Error("no record");
			w.daemon.store.tasks.setLand(row.taskId, { ...record, baseBranch: "stale-base" });
			w.fake.setCi(old, "success");
			const fresh = w.commit(row.worktree, ["b.txt"]);
			w.crashes.length = 0;
			const checked = w.leakInputs.length;
			expect(await w.daemon.autoLand(w.row(row.taskId))).toMatchObject({ state: "pr-open" });
			expect(w.crashes).toContain("leak-passed");
			expect(w.leakInputs).toHaveLength(checked + 1);
			expect(w.leakInputs.at(-1)?.sha).toBe(fresh);
			expect(w.record(row.taskId)).toMatchObject({
				state: "active",
				sha: fresh,
				baseBranch: "main",
				prLand: { number: 1, step: "pr-created", pushedSha: fresh },
			});
			expect(w.fake.callsOf("gh", "pr", "create")).toHaveLength(1);
			// The old commit's green CI does not merge the new one.
			await w.poll();
			expect(w.fake.callsOf("gh", "merge")).toHaveLength(0);
			w.fake.setCi(fresh, "success");
			await w.poll();
			const merges = w.fake.callsOf("gh", "merge");
			expect(merges).toHaveLength(1);
			expect(merges[0]?.argv).toContain(fresh);
			expect(merges[0]?.argv).not.toContain(old);
			expect(w.row(row.taskId).status).toBe("done");
		});
	});

	describe("merge-base: base를 merge한 뒤 무결성 diff의 기준", () => {
		const TODO_FILE = "base-side.ts";
		const prConfig = () => ({ lanes: { land: { [w.repo]: { mode: "pr" as const } } }, recordsRepo: w.records });

		/** The three documents of a finished task whose one acceptance item is proven by commit `sha`. */
		function writeDocs(row: TaskRow, sha: string): void {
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
			writeFileSync(
				join(row.docsDir, "outcome.md"),
				`# ${row.taskId} Outcome 증거\n## 요약\n바뀌었습니다.\n## AC-1\n- commit: ${sha.slice(0, 9)} feat: a\n`,
			);
		}

		/** The base branch's own commit (an unfinished-work marker line in a code file) and the task branch with it merged in by its worker. */
		function mergedTask(status: "working" | "review" = "review") {
			const { row, sha } = w.seed({ acceptance: ["하나"], status });
			writeDocs(row, sha);
			const baseSide = w.moveBaseAhead([TODO_FILE], "// TODO base side\nexport const x = 1;\n");
			git(w.repo, "fetch", "-q", "origin", "main");
			git(row.worktree, "merge", "-q", "--no-edit", "origin/main");
			return { row, feature: sha, baseSide, tip: tipOf(row) };
		}

		/** Spies on what the integrity read asks the host. */
		function spied() {
			const real = createTaskHostOps();
			const diffs: { baseSha: string; text: string }[] = [];
			const commits: { baseSha: string; hash: string; result: string }[] = [];
			const ops: TaskHostOps = {
				...real,
				branchDiff: async (input) => {
					const read = await real.branchDiff(input);
					diffs.push({ baseSha: input.baseSha, text: read.ok ? read.value : "" });
					return read;
				},
				commitOnTaskBranch: async (input) => {
					const result = await real.commitOnTaskBranch(input);
					commits.push({ baseSha: input.baseSha, hash: input.hash, result });
					return result;
				},
			};
			return { ops, diffs, commits };
		}

		test("merge-base: 코어가 base를 merge한 뒤 재판정은 merge-base sha를 integrityBase로 받고 row.baseSha는 그대로다", async () => {
			const { row } = w.seed();
			const original = row.baseSha;
			const ahead = w.moveBaseAhead(["b.txt"]);
			expect(await w.daemon.autoLand(row)).toMatchObject({ state: "pr-open" });
			expect(w.gitCalls.some((argv) => argv.includes("merge") && argv.includes("origin/main"))).toBe(true);
			expect(w.judgeCalls).toHaveLength(1);
			const call = w.judgeCalls[0];
			const merged = tipOf(row);
			expect(merged).not.toBe(row.baseSha);
			expect(call?.row.baseSha).toBe(original);
			expect(call?.options?.integrityBase).toBe(git(w.repo, "merge-base", "refs/remotes/origin/main", merged));
			expect(call?.options?.integrityBase).toBe(ahead);
			expect(call?.options?.integrityBase).not.toBe(original);
			expect(w.row(row.taskId).baseSha).toBe(original);
			expect(w.record(row.taskId)?.sha).toBe(merged);
		});

		test("merge-base: base 쪽 커밋만 건드린 파일은 무결성 diff에 없고, merge 이전 task 커밋 증거는 not_on_branch가 아니다", async () => {
			const { row, feature, baseSide } = mergedTask();
			const control = spied();
			const without = await evaluateTask(row, control.ops, memoryTaskChecks());
			// From `baseSha` alone the base's own marker line is read as the task's.
			expect(without.ok && without.judgement.problems.join("\n")).toContain("unfinished_work_marker");
			expect(control.diffs[0]?.baseSha).toBe(row.baseSha ?? undefined);

			const spy = spied();
			const lazy = async () => (await integrityBaseOf(prConfig(), row, w.fake.tools)) as string;
			const evaluation = await evaluateTask(row, spy.ops, memoryTaskChecks(), undefined, lazy);
			expect(evaluation.ok && evaluation.judgement.problems).toEqual([]);
			expect(evaluation.ok && evaluation.judgement.integrityWarnings).toEqual([]);
			expect(spy.diffs).toHaveLength(1);
			expect(spy.diffs[0]?.baseSha).toBe(baseSide);
			expect(spy.diffs[0]?.baseSha).toBe(git(w.repo, "merge-base", "refs/remotes/origin/main", tipOf(row)));
			expect(spy.diffs[0]?.text).not.toContain(TODO_FILE);
			expect(spy.diffs[0]?.text).not.toContain("TODO");
			expect(spy.commits.length).toBeGreaterThan(0);
			expect(spy.commits.every((call) => call.baseSha === row.baseSha)).toBe(true);
			expect(spy.commits.find((call) => feature.startsWith(call.hash))?.result).toBe("ok");
			expect(spy.commits.some((call) => call.result === "not_on_branch")).toBe(false);
		});

		test("merge-base: problems가 남은 판정에서는 지연 함수를 부르지 않아 git fetch·merge-base가 0회다", async () => {
			const { row, feature } = mergedTask();
			writeFileSync(join(row.docsDir, "outcome.md"), "");
			let lazyCalls = 0;
			const lazy = async () => {
				lazyCalls += 1;
				return integrityBaseOf(prConfig(), row, w.fake.tools);
			};
			const evaluation = await evaluateTask(row, spied().ops, memoryTaskChecks(), undefined, lazy);
			expect(evaluation.ok && evaluation.judgement.problems.length).toBeGreaterThan(0);
			expect(lazyCalls).toBe(0);
			expect(w.fake.callsOf("git", "fetch")).toHaveLength(0);
			// The same read without a problem asks for the base once: fetch first.
			writeDocs(row, feature);
			await evaluateTask(row, spied().ops, memoryTaskChecks(), undefined, lazy);
			expect(lazyCalls).toBe(1);
			expect(w.fake.callsOf("git", "fetch").length).toBeGreaterThan(0);
		});

		test("merge-base: 스위퍼 도달 경로의 evaluate도 같은 integrityBase를 받는다 — base 쪽 TODO가 무결성 문제를 만들지 않아 review로 도달한다", async () => {
			const { row } = mergedTask("working");
			expect(w.fake.callsOf("git", "fetch")).toHaveLength(0);
			await w.daemon.sweepTasks();
			const fetches = w.fake.callsOf("git", "fetch");
			expect(fetches.length).toBeGreaterThan(0);
			expect(fetches[0]?.argv).toEqual(["-C", w.repo, "fetch", "origin", "main"]);
			expect(w.row(row.taskId).status).toBe("review");
		});

		test("merge-base: branch가 row.baseSha의 후손이 아니면 기준을 바꾸지 않고 fetch도 하지 않는다", async () => {
			const { row } = mergedTask();
			const orphan = git(w.repo, "commit-tree", "-m", "unrelated", "HEAD^{tree}");
			w.daemon.store.tasks.setBaseSha(row.taskId, orphan);
			expect(await integrityBaseOf(prConfig(), w.row(row.taskId), w.fake.tools)).toBeUndefined();
			expect(w.fake.callsOf("git", "fetch")).toHaveLength(0);
		});
	});

	describe("레코드 상태: blocked·held·rework는 스위퍼가 만지지 않고 오너의 머지 버튼만 되돌린다", () => {
		const DAY = 24 * 60 * 60_000;
		type Waiting = "blocked" | "held" | "rework";

		/** A task with its PR open, then its record turned into `state` (TASK stays in review). */
		async function waiting(state: Waiting) {
			const { row } = await open();
			const record = w.record(row.taskId);
			if (record === null) throw new Error("no record");
			const prLand = state === "rework" ? reworked(record.prLand) : record.prLand;
			w.daemon.store.tasks.setLand(row.taskId, {
				...record,
				state,
				...(state === "rework" ? { sha: undefined, baseBranch: undefined } : {}),
				reason: `${state} 시험`,
				prLand,
			});
			return row;
		}

		function reworked(prLand: NonNullable<TaskRow["land"]>["prLand"]) {
			const { step: _step, ci: _ci, ...rest } = prLand;
			return rest;
		}

		for (const state of ["blocked", "held", "rework"] as const) {
			test(`레코드 상태: ${state} 레코드는 스위퍼가 폴링·runPrLanding을 하지 않는다(gh·git 호출 0회)`, async () => {
				const row = await waiting(state);
				w.fake.setCi(w.record(row.taskId)?.prLand.pushedSha ?? "", "success");
				const gh = w.fake.calls.length;
				const git = w.gitCalls.length;
				const crashes = w.crashes.length;
				const checks = w.leakInputs.length;
				const sent = prompts().length;
				await w.poll();
				await w.poll();
				expect(w.fake.calls).toHaveLength(gh);
				expect(w.gitCalls).toHaveLength(git);
				expect(w.crashes).toHaveLength(crashes);
				expect(w.leakInputs).toHaveLength(checks);
				expect(prompts()).toHaveLength(sent);
				expect(w.fake.callsOf("gh", "merge")).toHaveLength(0);
				expect(w.record(row.taskId)?.state).toBe(state);
				expect(w.row(row.taskId).status).toBe("review");
			});
		}

		for (const state of ["blocked", "held"] as const) {
			test(`레코드 상태: ${state} 레코드의 24시간 재알림은 평소대로 한 번 나간다`, async () => {
				const row = await waiting(state);
				const gh = w.fake.calls.length;
				const alerts = () => w.posts().filter((text) => text.includes("리뷰 대기"));
				await w.poll();
				expect(alerts()).toHaveLength(0);
				w.advance(DAY);
				await w.daemon.sweepTasks();
				expect(alerts()).toHaveLength(1);
				await w.daemon.sweepTasks();
				expect(alerts()).toHaveLength(1);
				expect(w.fake.calls).toHaveLength(gh);
				expect(w.record(row.taskId)?.state).toBe(state);
			});
		}

		for (const state of ["blocked", "held", "rework"] as const) {
			test(`레코드 상태: 오너의 머지 버튼이 ${state} 레코드를 active로 되돌린다(step이 있으면 rejudge 없이 이어서, rework은 rejudge부터)`, async () => {
				const row = await waiting(state);
				const judged = w.judgeCalls.length;
				const checks = w.leakInputs.length;
				await w.clickMerge(row.taskId);
				// A record with a poll step resumes its poll step without preparing and judging again; a rework record
				// starts at the gate again.
				expect(w.judgeCalls).toHaveLength(state === "rework" ? judged + 1 : judged);
				expect(w.record(row.taskId)).toMatchObject({ mode: "pr", state: "active", requestedBy: "owner" });
				expect(w.record(row.taskId)?.sha).toBeString();
				expect(w.record(row.taskId)?.baseBranch).toBe("main");
				expect(w.record(row.taskId)?.reason).toBeUndefined();
				expect(w.leakInputs).toHaveLength(state === "rework" ? checks + 1 : checks);
				expect(w.fake.callsOf("gh", "pr", "create")).toHaveLength(1);
			});
		}

		test("레코드 상태: foreign head로 held 된 poll 단계를 재개하면 prepareLocal 없이 다시 held 되고, pushedAt·예산은 새로 잡힌다", async () => {
			const { row } = await open();
			const sha = w.record(row.taskId)?.sha ?? "";
			const startedAt = w.record(row.taskId)?.prLand.pushedAt ?? 0;
			w.fake.setCi(sha, "success");
			// A foreign commit lands on the PR branch (the local branch stays at `sha`): the landing is held.
			const foreign = w.commit(row.worktree, ["foreign.txt"]);
			git(w.repo, "push", "-q", "origin", `${foreign}:refs/heads/${row.branch}`);
			git(row.worktree, "reset", "-q", "--hard", sha);
			await w.poll(10 * 60_000);
			expect(w.record(row.taskId)?.state).toBe("held");
			expect(w.record(row.taskId)?.prLand.pushedAt).toBe(startedAt);
			// r46 F2: a held landing resumes with fresh failure budgets, not the stale ones it was held with.
			const held = w.record(row.taskId);
			if (held === null) throw new Error("no record");
			w.daemon.store.tasks.setLand(row.taskId, {
				...held,
				prLand: { ...held.prLand, readFails: 2, bounces: 2 },
			});
			const judged = w.judgeCalls.length;
			w.advance(5 * 60_000);
			await w.clickMerge(row.taskId);
			// The local branch is at the saved tip: the button resumes the poll step instead of judging again, and that
			// poll reads the foreign head again.
			expect(w.judgeCalls).toHaveLength(judged);
			expect(w.record(row.taskId)).toMatchObject({
				state: "held",
				reason: expect.stringMatching(/^보류: PR head가 바뀜/),
				prLand: { step: "pr-created", pushedSha: sha, mergeApproved: true },
			});
			expect(w.record(row.taskId)?.prLand.pushedAt).toBe(w.clock.now());
			expect(w.record(row.taskId)?.prLand.pushedAt).toBeGreaterThan(startedAt);
			expect(w.record(row.taskId)?.prLand.readFails).toBe(0);
			expect(w.record(row.taskId)?.prLand.bounces).toBe(0);
			expect(w.fake.callsOf("gh", "merge")).toHaveLength(0);
			expect(w.fake.callsOf("gh", "pr", "create")).toHaveLength(1);
		});

		test("레코드 상태: 같은 tip의 PR이 이미 열려 있으면 다른 카드의 머지 버튼은 다시 착지하지도 알리지도 않는다", async () => {
			const { row } = await open();
			const record = w.record(row.taskId);
			const opened = () => w.posts().filter((text) => text.includes("PR을 열었습니다")).length;
			const before = { judged: w.judgeCalls.length, calls: w.fake.calls.length, opened: opened() };
			await w.clickMerge(row.taskId);
			expect(w.judgeCalls).toHaveLength(before.judged);
			expect(w.fake.calls).toHaveLength(before.calls);
			expect(opened()).toBe(before.opened);
			expect(w.record(row.taskId)).toEqual(record);
			// A new commit on the branch is landed again by the same button.
			w.commit(row.worktree, ["b.txt"]);
			await w.clickMerge(row.taskId);
			expect(w.judgeCalls).toHaveLength(before.judged + 1);
			expect(w.record(row.taskId)?.sha).toBe(tipOf(row));
		});
	});

	describe("멈춤: 오너 pause는 push·PR·rework보다 먼저 막는다 (AC-5 a)", () => {
		/** An owner pause on a task in review: `pauseTask` takes working tasks only, so it goes out and back. */
		function pauseInReview(taskId: string): void {
			const tasks = w.daemon.store.tasks;
			tasks.transition(taskId, "working", "bot", "pause");
			tasks.pauseTask(taskId);
			tasks.transition(taskId, "review", "bot");
		}

		test("a pause that comes while planning (right after planTaskPrLand) blocks before any push or PR", async () => {
			const { row } = w.seed();
			w.judge = async (task) => {
				pauseInReview(task.taskId);
				return passed();
			};
			const outcome = await w.daemon.autoLand(row);
			expect(outcome).toMatchObject({ state: "blocked", reason: expect.stringContaining("멈춤 중") });
			expect(pushes()).toHaveLength(0);
			expect(ghCalls()).toHaveLength(0);
			expect(w.row(row.taskId).status).toBe("review");
		});

		test("control: not paused, the same landing opens the PR", async () => {
			await open();
			expect(pushes().length).toBeGreaterThan(0);
		});

		test("a pause that comes before #rework stops it: the worker is not woken, the record is blocked", async () => {
			const { row } = await open();
			const sha = w.record(row.taskId)?.sha ?? "";
			w.fake.setCi(sha, "failure", ["test"]);
			pauseInReview(row.taskId);
			await w.poll();
			expect(w.record(row.taskId)).toMatchObject({ state: "blocked" });
			expect(w.row(row.taskId).status).toBe("review");
			expect(
				w.herdr.filter((cmd) => cmd[2] === "prompt" && (cmd[4] ?? "").includes("PR 반영을 마치지 못했습니다")),
			).toHaveLength(0);
			expect(w.fake.callsOf("gh", "merge")).toHaveLength(0);
		});
	});

	describe("AC-4 autoMerge:false — 코어는 머지하지 않고 오너의 버튼을 기다린다", () => {
		/** The world `beforeEach` built is replaced by one whose repository has `autoMerge: false` (the old one stopped). */
		async function worldWithoutAutomation(options: { requiredChecks?: string[] } = {}): Promise<void> {
			await w.close();
			w = await TaskPrWorld.start({ autoMerge: false, ...options });
		}

		test("requiredChecks: [] — 첫 poll은 CI를 읽지 않고 held(머지 0회), 오너 버튼이 이어서 머지·sync·정리·done", async () => {
			await worldWithoutAutomation({ requiredChecks: [] });
			const { row } = await open();
			expect(w.posts().some((text) => text.includes("자동 머지 꺼짐"))).toBe(true);
			const sha = w.record(row.taskId)?.sha ?? "";
			const api = w.fake.calls.filter((call) => call.program === "gh" && call.argv[0] === "api").length;
			const judged = w.judgeCalls.length;
			await w.poll();
			expect(w.record(row.taskId)).toMatchObject({
				state: "held",
				reason: expect.stringContaining("PR 생성 완료 — 자동 머지 꺼짐"),
			});
			expect(w.record(row.taskId)?.prLand).toMatchObject({ step: "pr-created" });
			expect(w.record(row.taskId)?.prLand.mergeApproved).toBeUndefined();
			// No CI read at all: `requiredChecks: []` names no check and the core will not merge it anyway.
			expect(w.fake.calls.filter((call) => call.program === "gh" && call.argv[0] === "api")).toHaveLength(api);
			expect(w.fake.callsOf("gh", "merge")).toHaveLength(0);
			const before = tipOf(row, "main");
			await w.clickMerge(row.taskId);
			expect(w.judgeCalls).toHaveLength(judged);
			expect(w.record(row.taskId)?.prLand.mergeApproved).toBe(true);
			const merges = w.fake.callsOf("gh", "merge");
			expect(merges).toHaveLength(1);
			expect(merges[0]?.argv).toEqual(expect.arrayContaining(["--squash", "--match-head-commit", sha]));
			const remoteBase = git(w.bare, "rev-parse", "refs/heads/main");
			expect(remoteBase).not.toBe(before);
			expect(git(w.repo, "rev-parse", "refs/heads/main")).toBe(remoteBase);
			expect(existsSync(row.worktree)).toBe(false);
			expect(git(w.repo, "branch", "--list", row.branch)).toBe("");
			expect(w.row(row.taskId).status).toBe("done");
			expect(w.daemon.store.tasks.history(row.taskId).at(-1)).toMatchObject({ toStatus: "done", actor: "core-land" });
		});

		test('requiredChecks: ["test"] — CI 초록 뒤 held, 오너 버튼이 prepareLocal 없이 머지·sync·정리·done', async () => {
			await worldWithoutAutomation({ requiredChecks: ["test"] });
			const { row } = await open();
			const sha = w.record(row.taskId)?.sha ?? "";
			w.fake.setCi(sha, "success", ["test"]);
			const judged = w.judgeCalls.length;
			await w.poll();
			expect(w.record(row.taskId)).toMatchObject({
				state: "held",
				reason: expect.stringMatching(/^보류: CI 통과 — 자동 머지 꺼짐/),
			});
			expect(w.record(row.taskId)?.prLand).toMatchObject({ step: "ci-green" });
			expect(w.fake.callsOf("gh", "merge")).toHaveLength(0);
			const before = tipOf(row, "main");
			await w.clickMerge(row.taskId);
			expect(w.judgeCalls).toHaveLength(judged);
			expect(w.record(row.taskId)?.prLand.mergeApproved).toBe(true);
			const merges = w.fake.callsOf("gh", "merge");
			expect(merges).toHaveLength(1);
			expect(merges[0]?.argv).toEqual(
				expect.arrayContaining(["--squash", "--delete-branch", "--match-head-commit", sha]),
			);
			const remoteBase = git(w.bare, "rev-parse", "refs/heads/main");
			expect(remoteBase).not.toBe(before);
			expect(git(w.repo, "rev-parse", "refs/heads/main")).toBe(remoteBase);
			expect(existsSync(row.worktree)).toBe(false);
			expect(git(w.repo, "branch", "--list", row.branch)).toBe("");
			expect(w.row(row.taskId).status).toBe("done");
		});

		test("CI가 도는 중의 held 레코드에서 버튼 재개는 waiting(active·mergeApproved)으로 남고, CI가 초록이면 다음 poll이 머지한다", async () => {
			await worldWithoutAutomation({ requiredChecks: ["test"] });
			const { row } = await open();
			const sha = w.record(row.taskId)?.sha ?? "";
			w.fake.setCi(sha, "pending", ["test"]);
			// The CI wait runs out: the landing is held at its poll step.
			await w.poll(2 * 60 * 60_000);
			expect(w.record(row.taskId)).toMatchObject({ state: "held", reason: expect.stringContaining("CI 시간 초과") });
			const judged = w.judgeCalls.length;
			await w.clickMerge(row.taskId);
			expect(w.judgeCalls).toHaveLength(judged);
			expect(w.record(row.taskId)).toMatchObject({ state: "active", requestedBy: "owner" });
			expect(w.record(row.taskId)?.prLand).toMatchObject({ mergeApproved: true, ci: { verdict: "pending" } });
			expect(w.fake.callsOf("gh", "merge")).toHaveLength(0);
			w.fake.setCi(sha, "success", ["test"]);
			await w.poll();
			expect(w.record(row.taskId)?.prLand.mergeApproved).toBe(true);
			expect(w.fake.callsOf("gh", "merge")).toHaveLength(1);
			expect(w.row(row.taskId).status).toBe("done");
		});

		describe("taskDone 중복 방지", () => {
			/** The landing result finish of one PR landing, with the wiki hook recorded. */
			async function finish(noteWiki: boolean): Promise<string[][]> {
				const wiki: string[][] = [];
				await finishTaskPrLand({
					row: { taskId: "T-1", branch: "task/T-1" } as unknown as TaskRow,
					at: { baseBranch: "main" },
					outcome: {
						kind: "landed",
						mergedSha: "c".repeat(40),
						pushed: "origin/main",
						preSha: "a".repeat(40),
					},
					prLand: { branch: "task/T-1", url: `https://github.com/${SLUG}/pull/1` },
					transition: () => {},
					afterDone: async () => [],
					noteWiki,
					wikiDone: async (lines) => {
						wiki.push(lines);
					},
					log: { info: () => {} },
					tell: () => {},
				});
				return wiki;
			}

			test("noteWiki false는 taskDone을 부르지 않는다 — 버튼 경로(#land)는 #coreLand의 한 번만 남긴다", async () => {
				expect(await finish(false)).toHaveLength(0);
				const once = await finish(true);
				expect(once).toHaveLength(1);
				expect(once[0]?.[0]).toContain("main에 PR squash 머지");
				expect(once[0]?.[1]).toContain("/pull/1");
			});
		});
	});
});

describe("task-pr-land-abort", () => {
	const tempDir = useTempDirs();

	/**
	 * G7: the deps of a task PR landing carried `new AbortController().signal` — a controller nothing could
	 * abort — so a daemon stop left an in-flight poll read running to its 120s timeout. The landing now owns
	 * one controller (as the lanes' PrLandHost does) and `stop()` cuts the read.
	 */
	describe("task PR landing stop signal", () => {
		test("stop() aborts the signal an in-flight poll read is running with", async () => {
			const repo = realpathSync(tempDir("jabbu-g7-"));
			try {
				execFileSync("git", ["init", "-q", "-b", "main", repo]);
				const sha = "a".repeat(40);
				const row = {
					taskId: "T-20261127-07",
					status: "review",
					title: "stop signal",
					branch: "task/T-20261127-07",
					repo,
					worktree: repo,
					host: null,
					baseSha: sha,
					threadRef: "111:222",
					acceptance: [],
					land: {
						mode: "pr",
						state: "active",
						requestedBy: "owner",
						sha,
						baseBranch: "main",
						prLand: { step: "pr-created", number: 2, slug: "acme/widgets", pushedSha: sha, pushedAt: 0 },
					},
				} as unknown as TaskRow;
				let seen: AbortSignal | undefined;
				let release: (() => void) | undefined;
				const called = new Promise<void>((resolve) => {
					release = resolve;
				});
				const tools: PrTools = {
					git: async () => ({ code: 0, stdout: "", stderr: "" }),
					gh: (_argv, options) => {
						seen = options.signal;
						release?.();
						// A read that only the abort ends: without it this promise never settles.
						return new Promise((resolve) => {
							options.signal?.addEventListener("abort", () => resolve({ code: 1, stdout: "", stderr: "aborted" }), {
								once: true,
							});
						});
					},
				};
				const tasks = {
					get: () => row,
					isPaused: () => false,
					setLand: () => {},
				};
				const ctx = {
					options: { config: { lanes: { land: { [repo]: { mode: "pr" } } } }, prLand: { tools } },
					clock: { now: () => 1_000_000 },
					clockFormat: new Intl.DateTimeFormat("ko-KR"),
					log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
					channels: {},
					adapters: new Map(),
					frozen: () => undefined,
					store: { tasks },
					router: undefined,
					lanes: undefined,
					broker: undefined,
					wikiNotes: undefined,
					taskGates: undefined,
					lander: undefined,
					checkRunner: undefined,
					taskSweeper: undefined,
					requestIdleSweep: () => {},
				} as unknown as DaemonContext;
				const prLand = new DaemonTaskPrLand(ctx, new Set(), async () => []);
				const polling = prLand.poll(row);
				await called;
				expect(seen).toBeDefined();
				expect(seen?.aborted).toBe(false);
				prLand.stop();
				await polling;
				expect(seen?.aborted).toBe(true);
			} finally {
				rmSync(repo, { recursive: true, force: true });
			}
		});
	});
});

describe("task-pr-land-failed-notice", () => {
	const tempDir = useTempDirs();

	/**
	 * r55 F5: `#failed` posted the same stop card on every 3-error cycle. The settle path dedups with
	 * `prLandNoticeKey` in `ledger.notices`; `#failed` now does the same, so a retried landing that fails
	 * three more times does not post the identical card again.
	 */
	describe("task PR landing #failed notice dedup (r55 F5)", () => {
		test("the stop card is posted once across two 3-error cycles", async () => {
			const repo = realpathSync(tempDir("jabbu-r55f5-"));
			try {
				execFileSync("git", ["init", "-q", "-b", "main", repo]);
				const sha = "a".repeat(40);
				const notices: Record<string, number> = {};
				const row = {
					taskId: "T-20261207-55",
					status: "review",
					title: "failed notice",
					branch: "task/T-20261207-55",
					repo,
					worktree: repo,
					host: null,
					baseSha: sha,
					threadRef: "111:222",
					acceptance: [],
					notices,
					land: {
						mode: "pr",
						state: "active",
						requestedBy: "owner",
						sha,
						baseBranch: "main",
						prLand: { step: "merging", number: 2, slug: "acme/widgets", pushedSha: sha, pushedAt: 0 },
					},
				} as unknown as TaskRow;
				// `pr view` says OPEN at the pinned head; `pr merge` cannot run, so every poll throws.
				const tools: PrTools = {
					git: async () => ({ code: 0, stdout: "", stderr: "" }),
					gh: async (argv) => {
						if (argv[0] === "pr" && argv[1] === "view") {
							return {
								code: 0,
								stdout: JSON.stringify({ state: "OPEN", headRefOid: sha, mergeCommit: null, title: "t", body: "b" }),
								stderr: "",
							};
						}
						throw new Error("gh boom");
					},
				};
				const posts: unknown[] = [];
				const tasks = {
					get: () => row,
					require: () => row,
					isPaused: () => false,
					setLand: (_taskId: string, land: Record<string, unknown>) => {
						row.land = { ...row.land, ...land } as typeof row.land;
					},
					recordNotice: (_taskId: string, key: string) => {
						notices[key] = 1;
					},
				};
				const ctx = {
					options: { config: { lanes: { land: { [repo]: { mode: "pr" } } } }, prLand: { tools } },
					clock: { now: () => 1_000_000 },
					clockFormat: new Intl.DateTimeFormat("ko-KR"),
					log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
					channels: {
						portFor: () => ({
							post: async () => {
								posts.push(1);
								return { channel: "111", ts: "1" };
							},
							mentionUser: (id: string) => `<@${id}>`,
						}),
					},
					adapters: new Map(),
					frozen: () => undefined,
					store: { tasks },
					router: undefined,
					lanes: undefined,
					broker: undefined,
					wikiNotes: undefined,
					taskGates: undefined,
					lander: undefined,
					checkRunner: undefined,
					taskSweeper: undefined,
					requestIdleSweep: () => {},
				} as unknown as DaemonContext;
				const prLand = new DaemonTaskPrLand(ctx, new Set(), async () => []);
				await prLand.poll(row);
				await prLand.poll(row);
				await prLand.poll(row);
				expect(posts).toHaveLength(1);
				expect(row.land?.state).toBe("blocked");
				// The owner retries (머지 button / `tasks land`): the landing is active again at the same tip,
				// and fails the same way three more times.
				const land = row.land;
				if (land === null) throw new Error("no land record");
				land.state = "active";
				await prLand.poll(row);
				await prLand.poll(row);
				await prLand.poll(row);
				expect(posts).toHaveLength(1);
				expect(row.land?.state).toBe("blocked");
			} finally {
				rmSync(repo, { recursive: true, force: true });
			}
		});
	});
});

describe("task-pr-land-retry", () => {
	// The automatic retry of a `blocked` PR landing (`PrLandRetry`) and the retry card, against a real in-memory ledger and fake
	// seams: no git, no gh, no ssh. What the landing does with a new tip (leak check first) is the 3b tests' ground.

	const OLD = "a".repeat(40);
	const NEW = "b".repeat(40);
	const NEWER = "c".repeat(40);
	const MIN = 60_000;
	const T0 = Date.UTC(2026, 10, 24, 9, 0, 0);

	interface Rig {
		ledger: TaskLedger;
		clock: { ms: number };
		retry: PrLandRetry;
		row: () => TaskRow;
		head: { value: { sha: string; clean: boolean } | Error };
		reads: string[];
		lands: string[];
		stops: string[];
		outcome: { value: TaskLandOutcome | Error };
		switches: { policy: AutoLandPolicy | undefined; hold: string | undefined; frozen: boolean; ready: boolean };
		tweak: Partial<PrLandRetryDeps>;
		sweep: () => Promise<void>;
	}

	const policy = (maxRisk: AutoLandPolicy["maxRisk"] = "L2"): AutoLandPolicy => ({ repos: ["/r/repo"], maxRisk });

	function rig(
		task: {
			host?: string | null;
			risk?: TaskRow["risk"];
			land?: Partial<TaskLandRecord> | null;
			paused?: boolean;
		} = {},
		tweak: Partial<PrLandRetryDeps> = {},
	): Rig {
		const clock = { ms: T0 };
		const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
			timezone: "Asia/Seoul",
			clock: { now: () => clock.ms },
		});
		const registered = ledger.register({
			title: "로그 회전",
			risk: task.risk ?? "L2",
			originKey: "discord/ch/1/t/2",
			threadRef: "1:2",
			host: task.host ?? null,
			repo: "/r/repo",
			acceptance: acceptanceItems(["하나"]),
		});
		if (task.paused === true) ledger.pauseTask(registered.taskId);
		ledger.transition(registered.taskId, "review", "bot");
		if (task.land !== null)
			ledger.setLand(registered.taskId, {
				mode: "pr",
				state: "blocked",
				requestedBy: "auto",
				sha: OLD,
				baseBranch: "main",
				reason: "누출 검사 실패",
				prLand: { branch: registered.branch },
				...task.land,
			});
		const head: Rig["head"] = { value: { sha: NEW, clean: true } };
		const reads: string[] = [];
		const lands: string[] = [];
		const stops: string[] = [];
		const outcome: Rig["outcome"] = { value: { state: "blocked", reason: "또 막힘" } };
		const switches: Rig["switches"] = { policy: policy(), hold: undefined, frozen: false, ready: true };
		const deps: PrLandRetryDeps = {
			policy: () => switches.policy,
			hold: () => switches.hold,
			frozen: () => switches.frozen,
			ready: () => switches.ready,
			viaPr: async () => true,
			repoMatches: async () => true,
			headOf: async (row) => {
				reads.push(row.taskId);
				if (head.value instanceof Error) throw head.value;
				return head.value;
			},
			autoLand: async (row) => {
				lands.push(row.taskId);
				if (outcome.value instanceof Error) throw outcome.value;
				// The landing itself would save the new tip; the fake keeps the record and the new reason.
				const record = ledger.require(row.taskId).land;
				if (outcome.value.state === "blocked" && record !== null)
					ledger.setLand(row.taskId, {
						...record,
						sha: head.value instanceof Error ? OLD : head.value.sha,
						reason: outcome.value.reason,
					});
				if (outcome.value.state === "pr-open" && record !== null)
					ledger.setLand(row.taskId, { ...record, state: "active" });
				return outcome.value;
			},
			stop: async (_row, state, reason) => {
				stops.push(prLandStopText(state, reason));
				return true;
			},
			now: () => clock.ms,
			log: { info: () => undefined, warn: () => undefined },
			...tweak,
		};
		const retry = new PrLandRetry(deps);
		const row = () => ledger.require(registered.taskId);
		return {
			ledger,
			clock,
			retry,
			row,
			head,
			reads,
			lands,
			stops,
			outcome,
			switches,
			tweak,
			sweep: () => retry.run(row(), ledger),
		};
	}

	let r: Rig;
	beforeEach(() => {
		r = rig();
	});

	describe("retry card (AC-1)", () => {
		test("the card offers 워커가 고치기 (carrying the stop line), PR 다시 올리기 (the 머지 action id) and 취소, under the settled card's header", () => {
			const row = rig().row();
			const card = prLandRetryCard(row, "⛔ PR 반영 멈춤: x");
			const settled = buildMergeSettledCard(row, "⛔ PR 반영 멈춤: x");
			expect(card.buttons).toEqual([
				{
					actionId: `jabbu:task:fix:${row.taskId}`,
					label: "워커가 고치기",
					value: "⛔ PR 반영 멈춤: x",
					style: "primary",
				},
				{ actionId: `jabbu:task:merge:${row.taskId}`, label: "PR 다시 올리기", value: row.taskId },
				{ actionId: `jabbu:task:cancel:${row.taskId}`, label: "취소", value: "pr", style: "danger" },
			]);
			expect({ ...card, buttons: undefined, note: undefined }).toEqual({
				...settled,
				buttons: undefined,
				note: undefined,
			});
			expect(card.note?.split("\n")).toEqual(["⛔ PR 반영 멈춤: x", `${FIX_NOTE} · ${CANCEL_NOTE}`]);
		});

		test("only a blocked or held PR record is retryable; other states, ff-less rows and no record are not", () => {
			for (const state of ["blocked", "held"] as const)
				expect(isPrRetryable(rig({ land: { state } }).row())).toBe(true);
			for (const state of ["active", "rework"] as const)
				expect(isPrRetryable(rig({ land: { state } }).row())).toBe(false);
			expect(isPrRetryable(rig({ land: null }).row())).toBe(false);
			expect(isPrRetryable(undefined)).toBe(false);
		});

		test("the notice key carries the tip: the same reason on a new tip tells again", () => {
			expect(prLandNoticeKey("blocked", OLD, "x")).not.toBe(prLandNoticeKey("blocked", NEW, "x"));
			expect(prLandNoticeKey("blocked", OLD, "x")).toBe(prLandNoticeKey("blocked", OLD, "x"));
			expect(prLandNoticeKey("held", OLD, "x")).not.toBe(prLandNoticeKey("blocked", OLD, "x"));
		});

		test("the notice key hashes the reason with sha256: stable across Bun versions, distinct per reason", () => {
			const expected = createHash("sha256").update(JSON.stringify("x")).digest("hex").slice(0, 12);
			expect(prLandNoticeKey("blocked", OLD, "x")).toBe(`land:blocked:${OLD}:${expected}`);
			expect(prLandNoticeKey("blocked", OLD, "a".repeat(10_000))).not.toBe(
				prLandNoticeKey("blocked", OLD, "b".repeat(10_000)),
			);
			expect(prLandNoticeKey("blocked", OLD, "a".repeat(10_000))).toHaveLength(`land:blocked:${OLD}:`.length + 12);
		});

		test("the reached card labels the same merge action PR 올리기 when the repository lands through a PR", () => {
			const row = rig().row();
			const judgement = { summary: [], problems: [], integrityWarnings: [], checks: [], evidence: {} };
			const reached = (prMode: boolean) =>
				buildReachedCard(
					row,
					judgement as Partial<TaskJudgement> as TaskJudgement,
					"U1",
					undefined,
					undefined,
					undefined,
					prMode,
				);
			const pr = reached(true);
			expect(pr.buttons?.map((b) => [b.actionId, b.label])).toEqual([
				[`jabbu:task:merge:${row.taskId}`, "PR 올리기"],
				[`jabbu:task:cancel:${row.taskId}`, "취소"],
			]);
			expect(pr.note).toStartWith("PR 올리기 = ");
			expect(reached(false).buttons?.map((b) => b.label)).toEqual(["머지", "취소"]);
		});

		test("the stop line keeps the words the 3b tests look for", () => {
			expect(prLandStopText("held", "r")).toBe("⛔ PR 반영 보류: r");
			expect(prLandStopText("blocked", "r")).toBe("⛔ PR 반영 멈춤: r");
		});
	});

	describe("automatic retry on a new tip (AC-2)", () => {
		test("a clean new tip calls autoLand once; the same tip is not called again", async () => {
			await r.sweep();
			expect(r.lands).toHaveLength(1);
			await r.sweep();
			await r.sweep();
			expect(r.lands).toHaveLength(1);
		});

		test("a landing that stopped again tells the thread once, and a newer tip retries and tells again", async () => {
			await r.sweep();
			expect(r.stops).toEqual(["⛔ PR 반영 멈춤: 또 막힘"]);
			r.head.value = { sha: NEWER, clean: true };
			await r.sweep();
			expect(r.lands).toHaveLength(2);
			expect(r.stops).toHaveLength(2);
		});

		test("r45 F1: a failed stop post records nothing — the next tip tells again", async () => {
			const calls: string[] = [];
			const failing = rig(
				{},
				{
					stop: async (_row, state, reason) => {
						calls.push(prLandStopText(state, reason));
						return calls.length > 1;
					},
				},
			);
			const landKeys = () =>
				Object.keys(failing.ledger.require(failing.row().taskId).notices).filter((key) => key.startsWith("land:"));
			await failing.sweep();
			expect(calls).toEqual(["⛔ PR 반영 멈춤: 또 막힘"]);
			expect(landKeys()).toEqual([]);
			failing.head.value = { sha: NEWER, clean: true };
			await failing.sweep();
			expect(calls).toHaveLength(2);
			expect(landKeys()).toHaveLength(1);
		});

		test("a landing that opened its PR needs no stop card", async () => {
			r.outcome.value = { state: "pr-open", url: "https://example.test/pull/1" };
			await r.sweep();
			expect(r.lands).toHaveLength(1);
			expect(r.stops).toEqual([]);
		});

		test("in_flight and not_accepted are called again on the next sweep", async () => {
			r.outcome.value = { state: "in_flight" };
			await r.sweep();
			r.outcome.value = { state: "not_accepted" };
			await r.sweep();
			expect(r.lands).toHaveLength(2);
			r.outcome.value = { state: "blocked", reason: "또 막힘" };
			await r.sweep();
			await r.sweep();
			expect(r.lands).toHaveLength(3);
		});

		test("an autoLand that throws is retried on the next sweep and never throws out of the sweep", async () => {
			r.outcome.value = new Error("boom");
			await r.sweep();
			r.outcome.value = { state: "blocked", reason: "또 막힘" };
			await r.sweep();
			expect(r.lands).toHaveLength(2);
		});

		test("the same tip as the judged one, a dirty tree, or no readable tip never lands", async () => {
			r.head.value = { sha: OLD, clean: true };
			await r.sweep();
			r.head.value = { sha: NEW, clean: false };
			await r.sweep();
			r.head.value = new Error("git failed");
			await r.sweep();
			expect(r.lands).toHaveLength(0);
		});

		test("a held record, a record without sha, another state, or no record never reads the tip", async () => {
			for (const task of [
				{ land: { state: "held" as const } },
				{ land: { sha: undefined } },
				{ land: { state: "active" as const } },
				{ land: { state: "rework" as const } },
				{ land: null },
			]) {
				const each = rig(task);
				await each.sweep();
				expect(each.reads).toEqual([]);
				expect(each.lands).toEqual([]);
			}
		});

		test("out of policy: auto-merge off, repos outside, risk above maxRisk (also the confident band), no PR repo", async () => {
			const off = rig();
			off.switches.policy = undefined;
			await off.sweep();
			const outside = rig({}, { repoMatches: async () => false });
			await outside.sweep();
			const high = rig({ risk: "L3" });
			await high.sweep();
			const band = rig({ risk: "L3" });
			band.switches.policy = {
				...policy(),
				review: { model: "m", timeoutMs: 1, confident: { maxRisk: "L3", minConfidence: 0.5 } },
			};
			await band.sweep();
			const ff = rig({}, { viaPr: async () => false });
			await ff.sweep();
			for (const each of [off, outside, high, band, ff]) {
				expect(each.reads).toEqual([]);
				expect(each.lands).toEqual([]);
			}
		});

		test("a risk within maxRisk lands (L3 with maxRisk L3)", async () => {
			const wide = rig({ risk: "L3" });
			wide.switches.policy = policy("L3");
			await wide.sweep();
			expect(wide.lands).toHaveLength(1);
		});

		test("hold, freeze, pause and a daemon that cannot land stop it", async () => {
			const held = rig();
			held.switches.hold = "rollback";
			const frozen = rig();
			frozen.switches.frozen = true;
			const paused = rig({ paused: true });
			const notReady = rig();
			notReady.switches.ready = false;
			for (const each of [held, frozen, paused, notReady]) {
				await each.sweep();
				expect(each.reads).toEqual([]);
				expect(each.lands).toEqual([]);
			}
		});

		test("a throwing seam is logged, not thrown", async () => {
			const warned: string[] = [];
			const broken = rig(
				{},
				{
					repoMatches: async () => {
						throw new Error("git gone");
					},
					log: { info: () => undefined, warn: (event) => void warned.push(event) },
				},
			);
			await broken.sweep();
			expect(warned).toEqual(["task_pr_land_retry_failed"]);
		});
	});

	describe("remote task (AC-3)", () => {
		test("the tip is read once per five minutes; an unchanged tip never lands", async () => {
			const remote = rig({ host: "h1" });
			remote.head.value = { sha: OLD, clean: true };
			await remote.sweep();
			remote.clock.ms += MIN;
			await remote.sweep();
			remote.clock.ms += 3 * MIN;
			await remote.sweep();
			expect(remote.reads).toHaveLength(1);
			remote.clock.ms += 2 * MIN;
			await remote.sweep();
			expect(remote.reads).toHaveLength(2);
			expect(remote.lands).toHaveLength(0);
		});

		test("a changed tip lands once after the slot", async () => {
			const remote = rig({ host: "h1" });
			await remote.sweep();
			expect(remote.lands).toHaveLength(1);
			remote.clock.ms += 6 * MIN;
			await remote.sweep();
			expect(remote.lands).toHaveLength(1);
		});

		test("a failed ssh read does not throw and is read again on the next sweep", async () => {
			const remote = rig({ host: "h1" });
			remote.head.value = new Error("ssh: connect timed out");
			await remote.sweep();
			await remote.sweep();
			expect(remote.reads).toHaveLength(2);
			remote.head.value = { sha: NEW, clean: true };
			await remote.sweep();
			expect(remote.lands).toHaveLength(1);
		});

		test("a local task reads its tip every sweep", async () => {
			r.head.value = { sha: OLD, clean: true };
			await r.sweep();
			await r.sweep();
			expect(r.reads).toHaveLength(2);
		});
	});

	describe("the real daemon: a blocked PR landing and a new tip", () => {
		let w: TaskPrWorld;
		beforeEach(async () => {
			w = await TaskPrWorld.start({ autoLand: true });
		});
		afterEach(async () => {
			await w.close();
		});

		/** A task whose commit author mail is on the denylist: the leak check stops the landing (record `blocked` with its tip). */
		async function leaked() {
			const { row } = w.seed({
				commits: (wt) => w.commit(wt, ["a.txt"], undefined, "-c", `user.email=dev@${PLANTED}.example`),
			});
			const outcome = await w.daemon.autoLand(row);
			expect(outcome).toMatchObject({ state: "blocked" });
			expect(w.record(row.taskId)).toMatchObject({ state: "blocked", sha: git(row.worktree, "rev-parse", "HEAD") });
			return row;
		}

		/** The author fixed: the branch is rebuilt on the base with a clean identity (a new tip). */
		function fix(row: TaskRow): string {
			git(row.worktree, "reset", "-q", "--hard", "main");
			return w.commit(row.worktree, ["b.txt"]);
		}

		test("the same tip is never landed again: no leak check, gh or fetch on any sweep", async () => {
			await leaked();
			const checks = w.leakInputs.length;
			const calls = w.fake.calls.length;
			await w.poll();
			await w.poll();
			expect(w.leakInputs).toHaveLength(checks);
			expect(w.fake.calls).toHaveLength(calls);
		});

		test("a new clean tip: the next sweep lands once, the leak check runs again and the PR opens; the sweep after that does nothing more", async () => {
			const row = await leaked();
			const checks = w.leakInputs.length;
			const tip = fix(row);
			await w.poll();
			expect(w.leakInputs).toHaveLength(checks + 1);
			expect(w.record(row.taskId)).toMatchObject({ state: "active", sha: tip });
			expect(w.fake.callsOf("gh", "pr", "create")).toHaveLength(1);
			const created = w.fake.callsOf("gh", "pr", "create").length;
			await w.poll();
			expect(w.fake.callsOf("gh", "pr", "create")).toHaveLength(created);
			expect(w.leakInputs).toHaveLength(checks + 1);
		});

		test("a dirty tree or a held record is not retried", async () => {
			const row = await leaked();
			const tip = fix(row);
			writeFileSync(join(row.worktree, "wip.txt"), "wip\n");
			const checks = w.leakInputs.length;
			await w.poll();
			expect(w.leakInputs).toHaveLength(checks);
			rmSync(join(row.worktree, "wip.txt"));
			const record = w.record(row.taskId);
			if (record === null) throw new Error("no record");
			w.daemon.store.tasks.setLand(row.taskId, { ...record, state: "held" });
			await w.poll();
			expect(w.leakInputs).toHaveLength(checks);
			expect(git(row.worktree, "rev-parse", "HEAD")).toBe(tip);
		});

		test("a new tip that is still leaking: blocked again, a stop card with the retry button goes out, and a third sweep does not call again", async () => {
			const row = await leaked();
			git(row.worktree, "reset", "-q", "--hard", "main");
			w.commit(row.worktree, ["c.txt"], undefined, "-c", `user.email=other@${PLANTED}.example`);
			const checks = w.leakInputs.length;
			await w.poll();
			expect(w.leakInputs).toHaveLength(checks + 1);
			expect(w.record(row.taskId)).toMatchObject({ state: "blocked" });
			const cards = w.transport.calls.filter(
				(call) =>
					call.method === "createMessage" &&
					JSON.stringify(call.embeds ?? "").includes("PR 반영 멈춤") &&
					JSON.stringify(call.components ?? []).includes(`jabbu:task:merge:${row.taskId}`),
			);
			expect(cards).toHaveLength(1);
			await w.poll();
			expect(w.leakInputs).toHaveLength(checks + 1);
		});
	});
});
