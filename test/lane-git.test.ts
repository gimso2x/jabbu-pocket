import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { liveCheckoutRefusal } from "../src/lanes/hidden-changes";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { createBasedWorktree } from "../src/tasks/base-ref";
import { rewriteBackupRef } from "../src/tasks/base-rewrite";
import { renderProgress, renderSpec } from "../src/tasks/docs";
import { evaluateTask, memoryTaskChecks } from "../src/tasks/evaluate";
import { createTaskHostOps } from "../src/tasks/host";
import type { TaskRow } from "../src/tasks/ledger";
import { git } from "./helpers/git-fixtures";
import { unquoteRemote } from "./helpers/ssh-words";
import { TaskPrWorld } from "./helpers/task-pr-harness";

const SHA = "c".repeat(40);

const flush = async (turns = 10): Promise<void> => {
	for (let i = 0; i < turns; i++) await Promise.resolve();
};

describe("createBasedWorktree per-repo serialization", () => {
	test("same repo: a concurrent call waits until the active worktree add settles", async () => {
		const gate = Promise.withResolvers<void>();
		const adds: string[] = [];
		const git = async (argv: string[]) => {
			if (argv[3] === "rev-parse") return { code: 0, stdout: `${SHA}\n`, timedOut: false };
			if (argv[3] === "worktree") {
				adds.push(argv[8] ?? "");
				if (adds.length === 1) await gate.promise;
			}
			return { code: 0, stdout: "", timedOut: false };
		};
		const first = createBasedWorktree(git, {
			repo: "/srv/repo-wait",
			worktree: "/srv/repo-wait-1",
			branch: "task/T-1",
		});
		const second = createBasedWorktree(git, {
			repo: "/srv/repo-wait",
			worktree: "/srv/repo-wait-2",
			branch: "task/T-2",
		});
		await flush();
		expect(adds).toEqual(["/srv/repo-wait-1"]);
		gate.resolve();
		expect(await Promise.all([first, second])).toEqual([
			{ ok: true, value: null },
			{ ok: true, value: null },
		]);
		expect(adds).toEqual(["/srv/repo-wait-1", "/srv/repo-wait-2"]);
	});

	test("different repos run in parallel without waiting for each other", async () => {
		const gateA = Promise.withResolvers<void>();
		const adds: string[] = [];
		const git = async (argv: string[]) => {
			if (argv[3] === "rev-parse") return { code: 0, stdout: `${SHA}\n`, timedOut: false };
			if (argv[3] === "worktree") {
				adds.push(`${argv[2]}:${argv[8]}`);
				if (argv[2] === "/srv/repo-a") await gateA.promise;
			}
			return { code: 0, stdout: "", timedOut: false };
		};
		const callA = createBasedWorktree(git, { repo: "/srv/repo-a", worktree: "/srv/repo-a-1", branch: "task/T-1" });
		const callB = createBasedWorktree(git, { repo: "/srv/repo-b", worktree: "/srv/repo-b-1", branch: "task/T-2" });
		expect(await callB).toEqual({ ok: true, value: null });
		expect(adds).toEqual(["/srv/repo-a:/srv/repo-a-1", "/srv/repo-b:/srv/repo-b-1"]);
		gateA.resolve();
		expect(await callA).toEqual({ ok: true, value: null });
	});

	test("a failed worktree add (exit 128) or a throwing git runner does not block later calls", async () => {
		const order: string[] = [];
		const git = async (argv: string[]) => {
			if (argv[3] === "rev-parse") return { code: 0, stdout: `${SHA}\n`, timedOut: false };
			if (argv[3] === "worktree") {
				const wt = argv[8] ?? "";
				order.push(wt);
				if (wt.endsWith("-fail")) return { code: 128, stdout: "fatal: lock failed", timedOut: false };
				if (wt.endsWith("-throw")) throw new Error("git spawn boom");
			}
			return { code: 0, stdout: "", timedOut: false };
		};
		const failCall = createBasedWorktree(git, { repo: "/srv/repo-err", worktree: "/srv/wt-fail", branch: "task/T-1" });
		const throwCall = createBasedWorktree(git, {
			repo: "/srv/repo-err",
			worktree: "/srv/wt-throw",
			branch: "task/T-2",
		});
		const okCall = createBasedWorktree(git, { repo: "/srv/repo-err", worktree: "/srv/wt-ok", branch: "task/T-3" });
		expect(await failCall).toEqual({ ok: false, error: "git worktree add failed: fatal: lock failed" });
		await expect(throwCall).rejects.toThrow("git spawn boom");
		expect(await okCall).toEqual({ ok: true, value: null });
		expect(order).toEqual(["/srv/wt-fail", "/srv/wt-throw", "/srv/wt-ok"]);
	});

	test("trailing-slash variants share one queue, run 3-in-a-row, and clean up the key once idle", async () => {
		const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const adds: string[] = [];
		const git = async (argv: string[]) => {
			if (argv[3] === "rev-parse") return { code: 0, stdout: `${SHA}\n`, timedOut: false };
			if (argv[3] === "worktree") {
				const idx = adds.length;
				adds.push(argv[8] ?? "");
				if (idx < gates.length) await gates[idx]?.promise;
			}
			return { code: 0, stdout: "", timedOut: false };
		};
		const c1 = createBasedWorktree(git, { repo: "/srv/repo-slash", worktree: "/srv/wt-1", branch: "task/T-1" });
		const c2 = createBasedWorktree(git, { repo: "/srv/repo-slash/", worktree: "/srv/wt-2", branch: "task/T-2" });
		const c3 = createBasedWorktree(git, { repo: "/srv/repo-slash///", worktree: "/srv/wt-3", branch: "task/T-3" });
		await flush();
		expect(adds).toEqual(["/srv/wt-1"]);
		gates[0]?.resolve();
		await flush();
		expect(adds).toEqual(["/srv/wt-1", "/srv/wt-2"]);
		gates[1]?.resolve();
		await flush();
		expect(adds).toEqual(["/srv/wt-1", "/srv/wt-2", "/srv/wt-3"]);
		gates[2]?.resolve();
		expect(await Promise.all([c1, c2, c3])).toEqual([
			{ ok: true, value: null },
			{ ok: true, value: null },
			{ ok: true, value: null },
		]);
		// After all queued calls finish, a fresh call proceeds immediately without waiting.
		const fourth = await createBasedWorktree(git, {
			repo: "/srv/repo-slash",
			worktree: "/srv/wt-4",
			branch: "task/T-4",
		});
		expect(fourth).toEqual({ ok: true, value: null });
		expect(adds).toEqual(["/srv/wt-1", "/srv/wt-2", "/srv/wt-3", "/srv/wt-4"]);
	});

	test("unsafe branch/base validation rejects before queuing behind an active call", async () => {
		const gate = Promise.withResolvers<void>();
		const git = async (argv: string[]) => {
			if (argv[3] === "rev-parse") return { code: 0, stdout: `${SHA}\n`, timedOut: false };
			if (argv[3] === "worktree") await gate.promise;
			return { code: 0, stdout: "", timedOut: false };
		};
		const active = createBasedWorktree(git, { repo: "/srv/repo-val", worktree: "/srv/wt-1", branch: "task/T-1" });
		await flush();
		await expect(
			createBasedWorktree(git, { repo: "/srv/repo-val", worktree: "/srv/wt-bad", branch: "task/../bad" }),
		).rejects.toThrow("unsafe branch");
		await expect(
			createBasedWorktree(git, {
				repo: "/srv/repo-val",
				worktree: "/srv/wt-bad-base",
				branch: "task/T-2",
				base: "../escape",
			}),
		).rejects.toThrow("unsafe base");
		gate.resolve();
		expect(await active).toEqual({ ok: true, value: null });
	});
});

describe("base-rewrite", () => {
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
});

/** `liveCheckoutRefusal` over canned git answers: the origin URL, the `receive.denyCurrentBranch` value, whether the origin is bare, its checked-out HEAD (`detached` for one), and its `origin/HEAD` branch. Defaults keep the old tests' live-checkout-on-main shape. */
const gitFor =
	(
		url: string | undefined,
		deny: string | undefined,
		opts: { head?: string; bare?: boolean; originHead?: string } = {},
	) =>
	async (args: string[]) => {
		if (args.includes("get-url"))
			return url === undefined
				? { code: 1, stdout: "", stderr: "error: No such remote 'origin'" }
				: { code: 0, stdout: `${url}\n`, stderr: "" };
		if (args.includes("receive.denyCurrentBranch"))
			return deny === undefined ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: `${deny}\n`, stderr: "" };
		if (args.includes("--is-bare-repository"))
			return { code: 0, stdout: `${opts.bare === true ? "true" : "false"}\n`, stderr: "" };
		if (args.includes("refs/remotes/origin/HEAD"))
			return opts.originHead === undefined
				? { code: 1, stdout: "", stderr: "" }
				: { code: 0, stdout: `origin/${opts.originHead}\n`, stderr: "" };
		if (args.includes("symbolic-ref") && args[args.length - 1] === "HEAD") {
			const head = opts.head ?? "refs/heads/main";
			return head === "detached" || head === "unreadable"
				? { code: 1, stdout: "", stderr: "" }
				: { code: 0, stdout: `${head}\n`, stderr: "" };
		}
		if (args.includes("rev-parse") && args[args.length - 1] === "HEAD")
			return opts.head === "detached"
				? { code: 0, stdout: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n", stderr: "" }
				: { code: 1, stdout: "", stderr: "" };
		throw new Error(`unexpected git call: ${args.join(" ")}`);
	};

describe("liveCheckoutRefusal", () => {
	test("no origin: nothing to refuse", async () => {
		expect(await liveCheckoutRefusal(gitFor(undefined, undefined), "/repo")).toBeUndefined();
	});

	test("a remote URL: nothing to refuse", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("https://github.com/acme/jabbu-pocket.git", undefined), "/repo"),
		).toBeUndefined();
		expect(
			await liveCheckoutRefusal(gitFor("git@github.com:acme/jabbu-pocket.git", undefined), "/repo"),
		).toBeUndefined();
	});

	test("a remote URL without a .git ending: nothing to refuse (a plain clone URL is not a local checkout)", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("https://github.com/acme/jabbu-pocket", undefined), "/repo"),
		).toBeUndefined();
		expect(
			await liveCheckoutRefusal(gitFor("ssh://git@github.com/acme/jabbu-pocket", undefined), "/repo"),
		).toBeUndefined();
	});

	test("an scp-like remote without a .git ending: refused, as the task landing refuses it", async () => {
		expect(await liveCheckoutRefusal(gitFor("git@github.com:acme/jabbu-pocket", undefined), "/repo")).toContain(
			"비베어",
		);
	});

	test("a local path with no permissive receive config: nothing to refuse (a bare repository, or the default refuse)", async () => {
		for (const deny of [undefined, "", "refuse"]) {
			expect(await liveCheckoutRefusal(gitFor("/tmp/bare-repo", deny), "/repo")).toBeUndefined();
		}
	});

	test("a local path with ignore or updateInstead: refused, naming the value", async () => {
		for (const deny of ["ignore", "updateInstead"]) {
			const reason = await liveCheckoutRefusal(gitFor("/tmp/live-repo", deny), "/repo");
			expect(reason).toContain("비베어");
			expect(reason).toContain(deny);
		}
	});

	test("a file:// URL to a live checkout with ignore: refused", async () => {
		expect(await liveCheckoutRefusal(gitFor("file:///tmp/live-repo", "ignore"), "/repo")).toContain("비베어");
	});

	test("a file://localhost/ URL is stripped to the local path: refused", async () => {
		const reason = await liveCheckoutRefusal(gitFor("file://localhost/tmp/live-repo", "ignore"), "/repo", "main");
		expect(reason).toContain("비베어");
		expect(reason).toContain("ignore");
	});

	test("a checkout on another branch is not refused: pushing the base branch cannot move it", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("/tmp/live-repo", "ignore", { head: "refs/heads/other" }), "/repo", "main"),
		).toBeUndefined();
		expect(
			await liveCheckoutRefusal(
				gitFor("/tmp/live-repo", "ignore", { head: "refs/heads/other", originHead: "main" }),
				"/repo",
			),
		).toBeUndefined();
	});

	test("a detached HEAD is not refused: no branch is checked out to move", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("/tmp/live-repo", "ignore", { head: "detached" }), "/repo", "main"),
		).toBeUndefined();
	});

	test("a bare repository with a permissive config is not refused: it has no checkout", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("/tmp/bare-repo", "ignore", { bare: true }), "/repo", "main"),
		).toBeUndefined();
	});

	test("the base branch comes from origin/HEAD when the caller does not pass one", async () => {
		expect(
			await liveCheckoutRefusal(
				gitFor("/tmp/live-repo", "ignore", { head: "refs/heads/main", originHead: "main" }),
				"/repo",
			),
		).toContain("비베어");
		expect(
			await liveCheckoutRefusal(
				gitFor("/tmp/live-repo", "ignore", { head: "refs/heads/main", originHead: "other" }),
				"/repo",
			),
		).toBeUndefined();
	});

	test("an unreadable HEAD in a non-bare repository stays refused", async () => {
		expect(
			await liveCheckoutRefusal(gitFor("/tmp/live-repo", "ignore", { head: "unreadable" }), "/repo", "main"),
		).toContain("비베어");
	});
});

const TASK = "T-20261110-11";
const PROGRESS = `docs/tasks/${TASK}/PROGRESS.md`;

describe("progressLag, local, real temp git repo", () => {
	let repo: string;
	beforeEach(() => {
		repo = join(realpathSync(mkdtempSync(join(tmpdir(), "jabbu-progress-lag-"))), "repo");
		mkdirSync(repo);
		git("init", "-q", "-b", "main");
		git("config", "user.name", "t");
		git("config", "user.email", "t@t");
		write("a.txt", "a");
		commit("init", "a.txt");
	});
	afterEach(() => rmSync(dirname(repo), { recursive: true, force: true }));

	function git(...args: string[]): string {
		const result = Bun.spawnSync(["git", "-C", repo, ...args]);
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return result.stdout.toString().trim();
	}
	function write(path: string, content: string): void {
		mkdirSync(dirname(join(repo, path)), { recursive: true });
		writeFileSync(join(repo, path), content);
	}
	function commit(message: string, ...paths: string[]): string {
		git("add", "--", ...paths);
		git("commit", "-q", "-m", message);
		return git("rev-parse", "--short", "HEAD");
	}
	const lag = () =>
		createTaskHostOps({}).progressLag({ worktree: repo, taskId: TASK, progressFile: join(repo, PROGRESS) });

	test("normal cycle [code commit → PROGRESS edit → docs commit]: nothing trails", async () => {
		write(PROGRESS, "S1");
		commit("docs", PROGRESS);
		write("src/x.ts", "1");
		commit("feat", "src/x.ts");
		write(PROGRESS, "S1 done");
		const docs = commit("docs: S1", PROGRESS);
		expect(await lag()).toEqual({
			ok: true,
			value: { progressCommit: docs, codeCommitsSince: 0, progressDirty: false, otherDirty: 0 },
		});
	});

	test("rule 2 broken [PROGRESS commit → two code commits, PROGRESS left uncommitted]: two commits trail", async () => {
		write(PROGRESS, "S1");
		const docs = commit("docs", PROGRESS);
		write("src/x.ts", "1");
		commit("feat 1", "src/x.ts");
		write("src/y.ts", "2");
		commit("feat 2", "src/y.ts");
		write(PROGRESS, "S1 done, S2 done");
		expect(await lag()).toEqual({
			ok: true,
			value: { progressCommit: docs, codeCommitsSince: 2, progressDirty: true, otherDirty: 0 },
		});
	});

	test("commits that only touch docs/tasks are not code commits", async () => {
		write(PROGRESS, "S1");
		const docs = commit("docs", PROGRESS);
		write(`docs/tasks/${TASK}/outcome.md`, "## 요약");
		commit("docs: outcome", `docs/tasks/${TASK}/outcome.md`);
		write("docs/tasks/T-20261110-01/PROGRESS.md", "other");
		commit("docs: other task", "docs/tasks/T-20261110-01/PROGRESS.md");
		write("src/x.ts", "1");
		write(`docs/tasks/${TASK}/spec.md`, "spec");
		commit("feat with docs", "src/x.ts", `docs/tasks/${TASK}/spec.md`);
		const result = await lag();
		expect(result).toEqual({
			ok: true,
			value: { progressCommit: docs, codeCommitsSince: 1, progressDirty: false, otherDirty: 0 },
		});
	});

	test("other uncommitted paths are counted apart from PROGRESS.md", async () => {
		write(PROGRESS, "S1");
		commit("docs", PROGRESS);
		write("a.txt", "changed");
		write("new.ts", "untracked");
		const result = await lag();
		expect(result.ok && result.value).toMatchObject({ codeCommitsSince: 0, progressDirty: false, otherDirty: 2 });
	});

	test("a PROGRESS.md never committed has no commit to measure from", async () => {
		write("src/x.ts", "1");
		commit("feat", "src/x.ts");
		write(PROGRESS, "S1");
		// Untracked files are listed one by one (--untracked-files=all), so the new PROGRESS.md is seen as itself.
		expect(await lag()).toEqual({
			ok: true,
			value: { progressCommit: "", codeCommitsSince: 0, progressDirty: true, otherDirty: 0 },
		});
	});

	test("records mode [PROGRESS.md outside the worktree]: commits after its mtime trail, progressDirty stays false", async () => {
		const records = join(dirname(repo), "records", "docs", "tasks", TASK);
		mkdirSync(records, { recursive: true });
		const progressFile = join(records, "PROGRESS.md");
		writeFileSync(progressFile, "S1");
		const old = new Date("2000-01-01T00:00:00Z");
		utimesSync(progressFile, old, old);
		write("src/x.ts", "x");
		commit("feat", "src/x.ts");
		write("dirty.txt", "x");
		const result = await createTaskHostOps({}).progressLag({ worktree: repo, taskId: TASK, progressFile });
		expect(result).toEqual({
			ok: true,
			value: { progressCommit: "", codeCommitsSince: 2, progressDirty: false, otherDirty: 1 },
		});
		const later = new Date(Date.now() + 120_000);
		utimesSync(progressFile, later, later);
		const fresh = await createTaskHostOps({}).progressLag({ worktree: repo, taskId: TASK, progressFile });
		expect(fresh).toMatchObject({ ok: true, value: { codeCommitsSince: 0, progressDirty: false } });
	});

	test("a directory that is not a repository is a failure, not a clean answer", async () => {
		const outside = join(dirname(repo), "plain");
		mkdirSync(outside);
		const result = await createTaskHostOps({}).progressLag({
			worktree: outside,
			taskId: TASK,
			progressFile: join(outside, PROGRESS),
		});
		expect(result.ok).toBe(false);
	});
});

describe("progressLag over ssh", () => {
	test("the same git commands go through ssh; an unreachable host is a failure", async () => {
		const commands: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			commands.push(cmd.map(unquoteRemote));
			const args = cmd.slice(cmd.indexOf("--") + 2).map(unquoteRemote);
			if (args[3] === "log") return { code: 0, stdout: "abc1234\n", timedOut: false };
			if (args[3] === "rev-list") return { code: 0, stdout: "3\n", timedOut: false };
			return { code: 0, stdout: ` M ${PROGRESS}\n?? x.ts\n`, timedOut: false };
		};
		const ops = createTaskHostOps({ sshTarget: "wsl", run });
		expect(await ops.progressLag({ worktree: "/r/wt", taskId: TASK, progressFile: `/r/wt/${PROGRESS}` })).toEqual({
			ok: true,
			value: { progressCommit: "abc1234", codeCommitsSince: 3, progressDirty: true, otherDirty: 1 },
		});
		const ssh = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", "wsl", "git", "-C", "/r/wt"];
		expect(commands).toEqual([
			[...ssh, "log", "-1", "--format=%h", "--", PROGRESS, "2>&1"],
			[...ssh, "rev-list", "--count", "abc1234..HEAD", "--", ".", ":!docs/tasks", "2>&1"],
			[...ssh, "status", "--porcelain", "--untracked-files=all", "2>&1"],
		]);

		const down = createTaskHostOps({
			sshTarget: "wsl",
			run: async () => ({ code: 255, stdout: "", stderr: "ssh: no route\n", timedOut: false }),
		});
		expect(await down.progressLag({ worktree: "/r/wt", taskId: TASK, progressFile: `/r/wt/${PROGRESS}` })).toEqual({
			ok: false,
			error: "host unreachable: ssh: no route",
		});
		await expect(
			ops.progressLag({ worktree: "/r/wt; id", taskId: TASK, progressFile: `/r/wt/${PROGRESS}` }),
		).rejects.toThrow("unsafe path");
		await expect(
			ops.progressLag({ worktree: "/r/wt", taskId: "T-1; id", progressFile: `/r/wt/${PROGRESS}` }),
		).rejects.toThrow("unsafe task id");
	});
});
