import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { defaultGit } from "../src/lanes/verify";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import type { TaskLandDeps, TaskLandResult } from "../src/tasks/land";
import { type RemoteLandEnv, tempRefOf } from "../src/tasks/land-remote";
import { landRemoteFfTask, landTaskFor } from "../src/tasks/land-remote-ff";
import type { TaskRow } from "../src/tasks/ledger";
import { git } from "./helpers/git-fixtures";
import { passed } from "./helpers/task-pr-harness";
import { useTempDirs } from "./helpers/tracked-temp-dir";

// The fast-forward landing of a [TASK] on a `dispatchHosts` host: real git in temp directories (the host's repository is a
// second clone with the task's worktree) and an ssh that runs the remote command line in a local shell. Nothing reaches a
// network. The local clone is the bot's own checkout of the same repository, as in the daemon.

const tempDir = useTempDirs();
const HOST = "h1";
const SSH_TARGET = "fakehost";
const BRANCH = "task/T-20261213-105";
const TASK_ID = "T-20261213-105";

/** The environment of every fake git: the fixture's identity, no inherited `GIT_*`. */
const GIT_ENV = {
	PATH: process.env.PATH ?? "/usr/bin:/bin",
	GIT_TERMINAL_PROMPT: "0",
	LC_ALL: "C.UTF-8",
};

const spawn = (argv: string[], cwd: string) => {
	const done = Bun.spawnSync(argv, { cwd, env: GIT_ENV });
	return { code: done.exitCode, stdout: done.stdout.toString(), stderr: done.stderr.toString(), timedOut: false };
};

interface World {
	local: string;
	bare: string;
	host: string;
	worktree: string;
	env: RemoteLandEnv;
	deps: TaskLandDeps;
	row: TaskRow;
	calls: string[];
	/** The commit the task branch ends at. */
	sha: string;
}

/** A local clone of a bare origin, the host's clone with the task's worktree, and the env the landing runs with. */
function world(over: { dirty?: boolean; ahead?: boolean } = {}): World {
	const root = tempDir("jabbu-ff-land-");
	const bare = join(root, "origin.git");
	git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
	const local = join(root, "local");
	git(root, "init", "-q", "-b", "main", "local");
	writeFileSync(join(local, "README.md"), "hello\n");
	git(local, "add", "--", "README.md");
	git(local, "commit", "-q", "-m", "init");
	git(local, "remote", "add", "origin", bare);
	git(local, "push", "-q", "origin", "main");
	git(local, "fetch", "-q", "origin", "main");
	const host = join(root, "host");
	git(root, "clone", "-q", bare, "host");
	const worktree = join(root, "host-wt");
	git(host, "worktree", "add", "-q", "-b", BRANCH, worktree, "origin/main");
	writeFileSync(join(worktree, "a.txt"), "a\n");
	git(worktree, "add", "--", "a.txt");
	git(worktree, "commit", "-q", "-m", "task work");
	const sha = git(worktree, "rev-parse", "HEAD");
	// The local clone moved on after the task branched: the branch is no longer a fast-forward of its base.
	if (over.ahead === true) {
		writeFileSync(join(local, "other.txt"), "other\n");
		git(local, "add", "--", "other.txt");
		git(local, "commit", "-q", "-m", "elsewhere");
	}
	if (over.dirty === true) writeFileSync(join(worktree, "dirty.txt"), "uncommitted\n");
	const config = {
		dispatchHosts: { [HOST]: { ssh: SSH_TARGET, workDir: root } },
		recordsRepo: root,
	} as unknown as Pick<JabbuConfig, "dispatchHosts" | "recordsRepo">;
	const calls: string[] = [];
	const run: ProcessRunner = async (cmd) => {
		const line = cmd.slice(7).join(" ");
		calls.push(`ssh:${line}`);
		return spawn(["sh", "-c", line], root);
	};
	const env: RemoteLandEnv = {
		config,
		run,
		tools: {
			git: async (argv, opts) => {
				calls.push(`git:${argv.join(" ")}`);
				return spawn(["git", "-c", "protocol.file.allow=always", ...argv], opts.cwd);
			},
			gh: async () => ({ code: 1, stdout: "", stderr: "gh not used", timedOut: false }),
		},
		git: defaultGit,
		// The host's repository is a path on this machine: the fetch address is the path itself.
		address: (_ssh, repo) => repo,
	};
	return {
		local,
		bare,
		host,
		worktree,
		env,
		calls,
		sha,
		row: {
			taskId: TASK_ID,
			title: "원격 ff 반영",
			risk: "L2",
			originKey: "discord/ch/t",
			threadRef: "ch:ts",
			host: HOST,
			repo: host,
			worktree,
			branch: BRANCH,
			agent: "w1",
			status: "review",
			acceptance: [],
			createdAt: 0,
			updatedAt: 0,
			progressAt: null,
			remindedAt: null,
			notices: {},
			closedAt: null,
			workerModel: null,
			tier: null,
			tierReason: null,
			tierConfidence: null,
			gate: null,
			checks: null,
			baseSha: null,
			docsDir: join(root, "docs"),
			land: null,
			runtime: "herdr",
		},
		deps: {
			mode: "auto",
			// The remote landing merges in the local clone itself: the lanes' lander must never run for it.
			land: async () => {
				throw new Error("로컬 lander가 불렸습니다");
			},
			judge: async () => passed(),
			holdReason: () => undefined,
			ledger: {
				transition: (taskId, to, actor, reason) => {
					calls.push(`done:${taskId}:${to}:${actor}:${reason ?? ""}`);
					return { taskId } as TaskRow;
				},
				setBaseSha: () => undefined,
			},
			afterDone: async () => [],
			stopChecks: async (taskId) => {
				calls.push(`stop-checks:${taskId}`);
			},
		},
	};
}

const modeOf = (w: World) => ({
	mode: "ff" as const,
	localRepo: w.local,
	remoteRepo: w.host,
	ssh: SSH_TARGET,
	config: { mode: "ff" as const },
});

/** Whether the fetched temporary ref is still in the local clone (`rev-parse` fails for a missing ref: no `git` helper here). */
const tempRefOfWorld = (w: World): boolean =>
	spawn(["git", "-C", w.local, "rev-parse", "--verify", "-q", tempRefOf(TASK_ID)], w.local).code === 0;

describe("landRemoteFfTask: 매핑된 원격 ff TASK의 반영(AC-2)", () => {
	test("ff 성공: 로컬 기준 브랜치가 브랜치 끝을 가리키고 push·원격 worktree 정리·원장 done 전이까지 한다", async () => {
		const w = world();
		const result = await landRemoteFfTask(w.env, w.row, modeOf(w), w.deps);
		expect(result).toMatchObject({ state: "landed", baseBranch: "main", sha: w.sha, pushed: "origin/main" });
		expect(git(w.local, "rev-parse", "main")).toBe(w.sha);
		expect(git(w.bare, "rev-parse", "main")).toBe(w.sha);
		expect(tempRefOfWorld(w)).toBe(false);
		expect(existsSync(w.worktree)).toBe(false);
		expect(git(w.host, "branch", "--list", BRANCH)).toBe("");
		expect(w.calls).toContain(`done:${TASK_ID}:done:core-land:코어 반영 main ${w.sha.slice(0, 12)}`);
	});

	test("ff 불가: 기준 브랜치가 앞서 있으면 baseBranch를 바꾸지 않고 handoff하며, 임시 ref만 지우고 원격 worktree는 남긴다", async () => {
		const w = world({ ahead: true });
		const before = git(w.local, "rev-parse", "main");
		const result = await landRemoteFfTask(w.env, w.row, modeOf(w), w.deps);
		expect(result).toMatchObject({ state: "handoff" });
		expect(result.state === "handoff" ? result.reason : "").toContain("ff 불가");
		expect(git(w.local, "rev-parse", "main")).toBe(before);
		expect(tempRefOfWorld(w)).toBe(false);
		expect(existsSync(w.worktree)).toBe(true);
		expect(git(w.host, "branch", "--list", BRANCH)).toContain(BRANCH);
	});

	test("dirty 원격 worktree: 커밋 안 된 변경이 있으면 아무것도 머지·삭제하지 않고 handoff한다", async () => {
		const w = world({ dirty: true });
		const before = git(w.local, "rev-parse", "main");
		const result = await landRemoteFfTask(w.env, w.row, modeOf(w), w.deps);
		expect(result.state === "handoff" ? result.reason : "").toContain("커밋 안 된 변경");
		expect(git(w.local, "rev-parse", "main")).toBe(before);
		expect(tempRefOfWorld(w)).toBe(false);
		expect(existsSync(w.worktree)).toBe(true);
		expect(existsSync(join(w.worktree, "dirty.txt"))).toBe(true);
	});
});

describe("landTaskFor: 원격 ff만 새 경로로 보내고 나머지는 코어 반영 그대로다", () => {
	test("pr 모드·모드 없음은 taskLand(seam)로, 원격 ff 모드는 원격 ff 반영으로 간다", async () => {
		const w = world();
		const seamCalls: string[] = [];
		const options = {
			taskLand: async (row: TaskRow): Promise<TaskLandResult> => {
				seamCalls.push(row.taskId);
				return { state: "handoff", reason: "seam" };
			},
			config: w.env.config,
			herdrRun: w.env.run,
			prLand: { tools: w.env.tools, seams: { address: w.env.address } },
		};
		const local = await landTaskFor(w.row, undefined, options, w.deps);
		const pr = await landTaskFor(w.row, { mode: "pr", config: { mode: "pr" } }, options, w.deps);
		expect([local.state, pr.state]).toEqual(["handoff", "handoff"]);
		expect(seamCalls).toEqual([TASK_ID, TASK_ID]);
		const ff = await landTaskFor(w.row, modeOf(w), options, w.deps);
		expect(ff).toMatchObject({ state: "landed", sha: w.sha });
		expect(seamCalls).toEqual([TASK_ID, TASK_ID]);
	});
});
