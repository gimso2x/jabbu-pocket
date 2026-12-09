import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as fsSync from "node:fs";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DiscordChannel } from "../src/discord/channel";
import { defaultGit, type GitResult, type GitRunner } from "../src/lanes/verify";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { startTask, type TaskDispatchDeps } from "../src/tasks/dispatch";
import { acceptanceItems, docsDirUnder, renderProgress, renderSpec, taskDocsCommitTitle } from "../src/tasks/docs";
import { evaluateTask, memoryTaskChecks } from "../src/tasks/evaluate";
import { createTaskHostOps, type HostResult, type TaskHostOps, type TaskResumeOps } from "../src/tasks/host";
import { TaskLedger, type TaskRow } from "../src/tasks/ledger";
import {
	closedRecordsNoticeKey,
	mirrorRecords,
	RECORDS_CLOSE_RETRY_MS,
	RECORDS_CLOSED_SKIP_BACKOFF_MS,
	recordClosedTasks,
	recordsTicker,
	recordWithConfig,
	rollbackRecords,
	TASK_DOC_NAMES,
	taskHostOf,
} from "../src/tasks/records";
import { remoteReadArgv } from "../src/tasks/remote-file-io";
import type { WorkerTier } from "../src/tasks/worker-tier";
import { IDLE_HOST_LOAD } from "../src/turn/host-resources";
import { OWNER } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { git } from "./helpers/git-fixtures";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();

// 기록 분리: with `recordsRepo` the four task documents live in the records checkout,
// never on the task branch, and `base_sha` (the worktree's HEAD at creation) is the start of the task's own commits.
// Real git throughout; the herdr side is a fake process runner and a remote host is a fake `TaskHostOps`.

const NOW = Date.parse("2026-11-24T06:00:00Z");
const DAY = "20261124";
const THREAD = "111111111111111111:222222222222222222";
const WORKER: WorkerTier = { tier: "low", tierReason: "시작", model: null };
const SPEC = {
	title: "로그 회전",
	risk: "L2" as const,
	goal: "로그 회전을 넣는다",
	scope: ["src/log.ts"],
	exclusions: ["배포"],
	acceptance: ["회전 테스트가 통과한다", "README에 설명이 있다"],
	repo: "",
};

let root: string;
let repo: string;
let recordsRepo: string;

/** A repository on `main` with one commit; identity comes from the repository's own config (the product's git has no fixture home). */
function initRepo(dir: string): string {
	mkdirSync(dir, { recursive: true });
	git(dir, "init", "-q", "-b", "main");
	git(dir, "config", "user.name", "t");
	git(dir, "config", "user.email", "t@example.test");
	git(dir, "config", "commit.gpgsign", "false");
	writeFileSync(join(dir, "README.md"), "hello\n");
	git(dir, "add", "--", "README.md");
	git(dir, "commit", "-q", "-m", "init");
	return dir;
}

beforeEach(() => {
	root = realpathSync(tempDir("jabbu-task-records-"));
	repo = initRepo(join(root, "repo"));
	recordsRepo = initRepo(join(root, "records"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

interface Rig {
	ledger: TaskLedger;
	deps: TaskDispatchDeps;
	logs: { event: string; fields?: Record<string, unknown> }[];
	/** The herdr `agent start` fails (after the documents were written and recorded). */
	failAgentStart: { value: boolean };
}

/** `startTask` deps over an in-memory ledger, a fake herdr runner and `ops` for the task's host. */
function rig(ops: TaskHostOps & TaskResumeOps, over: Partial<TaskDispatchDeps> = {}): Rig {
	const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
		timezone: "Asia/Seoul",
		clock: { now: () => NOW },
	});
	const logs: Rig["logs"] = [];
	const record = (event: string, fields?: Record<string, unknown>) =>
		logs.push({ event, ...(fields ? { fields } : {}) });
	const failAgentStart = { value: false };
	const run: ProcessRunner = async (cmd) => {
		// Over ssh every remote word is single-quoted: take what the remote shell would see.
		const unquote = (word: string): string => (word.startsWith("'") && word.endsWith("'") ? word.slice(1, -1) : word);
		const args = cmd[0] === "ssh" ? cmd.slice(cmd.indexOf("--") + 2).map(unquote) : cmd;
		const ok = (stdout = "{}") => ({ code: 0, stdout, timedOut: false });
		// The [TASK] preflight's health script: this host is up, omp/profile/cwd all fine. Without it the
		// unparsable answer falls back to a direct `realpath`, which this fake also cannot answer.
		if (args[0] === "bash" && args[2] !== undefined && args[2].includes("PROFILE"))
			return ok("OMP /bin/omp\nVER 1.0\nSDRUN ok\nCWD /r/repo\nPROFILE skip\n");
		if (args[1] === "agent" && args[2] === "list") return ok(JSON.stringify({ result: { agents: [] } }));
		if (args[1] === "workspace" && args[2] === "list") return ok(JSON.stringify({ result: { workspaces: [] } }));
		if ((args[1] === "workspace" || args[1] === "tab") && args[2] === "create") {
			const result = { workspace: { workspace_id: "W1" }, tab: { tab_id: "T1" }, root_pane: { pane_id: "P1" } };
			return ok(JSON.stringify({ result }));
		}
		if (args[1] === "agent" && args[2] === "start" && failAgentStart.value) {
			return { code: 1, stdout: "boom", timedOut: false };
		}
		return ok();
	};
	const deps: TaskDispatchDeps = {
		ledger,
		originKey: "discord/ch/111111111111111111/t/222222222222222222",
		threadRef: () => THREAD,
		rootText: () => "[TASK] L2 로그 회전\n목표: 회전",
		channels: registryOf(new DiscordChannel(new FakeDiscordTransport(), { ownerUserId: OWNER })),
		now: () => NOW,
		timezone: "Asia/Seoul",
		workspaceDir: root,
		secretsDir: join(root, "secrets"),
		run,
		hostOps: () => ops,
		hostLoad: IDLE_HOST_LOAD,
		diskHeadroom: (path) => ({ path, freeBytes: 1e12, totalBytes: 1e12 }),
		log: { info: record, warn: record },
		...over,
	};
	return { ledger, deps, logs, failAgentStart };
}

const subjects = (dir: string, ...paths: string[]): string[] =>
	git(dir, "log", "--format=%s", ...(paths.length === 0 ? [] : ["--", ...paths]))
		.split("\n")
		.filter((line) => line !== "");

/** A remote host's `TaskHostOps` in memory: files are a map, the worktree "exists" once created; every call is recorded. */
function fakeRemote(): TaskHostOps &
	TaskResumeOps & {
		files: Map<string, string>;
		calls: string[];
		/** Reads answer this failure (an unreachable host). */
		down: { error: string | undefined };
	} {
	const files = new Map<string, string>();
	const calls: string[] = [];
	const down: { error: string | undefined } = { error: undefined };
	const unused = async (): Promise<never> => {
		throw new Error("a start never calls this");
	};
	return {
		files,
		calls,
		down,
		pathExists: async () => ({ ok: true, value: false }),
		createWorktree: async (input) => {
			calls.push(`create ${input.worktree}`);
			return { ok: true, value: null };
		},
		removeWorktree: async (input) => {
			calls.push(`remove ${input.worktree}`);
		},
		writeFile: async (path, content) => {
			files.set(path, content);
			return { ok: true, value: null };
		},
		readFile: async (path): Promise<HostResult<string | undefined>> =>
			down.error === undefined ? { ok: true, value: files.get(path) } : { ok: false, error: down.error },
		readBytes: unused,
		readPlan: async () => ({ ok: true, value: undefined }),
		removeRecords: async (dir) => {
			calls.push(`removeRecords ${dir}`);
			for (const key of [...files.keys()]) if (key.startsWith(`${dir}/`)) files.delete(key);
		},
		commitDocs: async () => {
			calls.push("commitDocs");
			return { ok: true, value: "a".repeat(7) };
		},
		commitOnTaskBranch: unused,
		branchDiff: unused,
		progressLag: unused,
		runCheck: unused,
		headOf: async () => ({ sha: "d".repeat(40), clean: true }),
	};
}

const REMOTE_DIR = "/srv/records";
const remoteHosts = (recordsDir: string | undefined) => ({
	wsl: { ssh: "wsl-ssh", workDir: "/r", ...(recordsDir === undefined ? {} : { recordsDir }) },
});
const remoteSpec = { ...SPEC, repo: "/r/repo" };
const TASK_ID = `T-${DAY}-01`;

describe("TASK 기록 분리: 로컬 기록 모드 시작 (AC-1)", () => {
	test("로컬 기록 모드 시작: four documents land in recordsRepo, none on the task branch, one records commit", async () => {
		const r = rig(createTaskHostOps({ recordsRepo }), { recordsRepo });
		const out = await startTask(r.deps, { spec: { ...SPEC, repo }, task: "회전을 구현해", host: null, worker: WORKER });
		expect(out).toContain(`${TASK_ID} 등록·시작했습니다`);
		const row = r.ledger.require(TASK_ID);
		const docsDir = docsDirUnder(recordsRepo, TASK_ID);
		expect(row.docsDir).toBe(docsDir);
		expect(row.baseSha).toBe(git(repo, "rev-parse", "main"));
		expect(out).toContain(`기준 문서 ${docsDir}`);

		for (const name of TASK_DOC_NAMES) expect(existsSync(join(docsDir, name))).toBe(true);
		expect(readFileSync(join(docsDir, "context.md"), "utf8")).toContain("[TASK] L2 로그 회전\n목표: 회전");
		expect(existsSync(join(row.worktree, "docs"))).toBe(false);

		// The branch has no commit of its own yet, and none of them touches docs/tasks.
		expect(git(row.worktree, "log", "--name-only", "--format=%s", `${row.baseSha}..HEAD`)).toBe("");
		expect(git(row.worktree, "status", "--porcelain")).toBe("");
		expect(git(repo, "rev-parse", row.branch)).toBe(row.baseSha as string);

		// The records checkout holds the one commit, path-limited to this task's four files.
		expect(subjects(recordsRepo)).toEqual([taskDocsCommitTitle(TASK_ID), "init"]);
		expect(git(recordsRepo, "show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual(
			[...TASK_DOC_NAMES].map((name) => `docs/tasks/${TASK_ID}/${name}`).sort(),
		);
		expect(r.logs.filter((entry) => entry.event === "records_commit_failed")).toEqual([]);
	});

	test("로컬 기록 모드 시작: a spec plan is copied to <docsDir>/plans and recorded with the documents", async () => {
		mkdirSync(join(recordsRepo, "doc/plans"), { recursive: true });
		writeFileSync(join(recordsRepo, "doc/plans/x.md"), "# 스펙 X\n");
		git(recordsRepo, "add", "--", "doc/plans/x.md");
		git(recordsRepo, "commit", "-q", "-m", "plan");
		const r = rig(createTaskHostOps({ recordsRepo }), { recordsRepo });
		await startTask(r.deps, {
			spec: { ...SPEC, repo, goal: "doc/plans/x.md 를 따라 로그 회전을 넣는다" },
			task: "go",
			host: null,
			worker: WORKER,
		});
		const copy = join(docsDirUnder(recordsRepo, TASK_ID), "plans/x.md");
		expect(readFileSync(copy, "utf8")).toBe("# 스펙 X\n");
		expect(git(recordsRepo, "show", "--name-only", "--format=", "HEAD")).toContain(`docs/tasks/${TASK_ID}/plans/x.md`);
	});

	test("without recordsRepo the documents stay a docs commit on the task branch, as before", async () => {
		const r = rig(createTaskHostOps());
		await startTask(r.deps, { spec: { ...SPEC, repo }, task: "go", host: null, worker: WORKER });
		const row = r.ledger.require(TASK_ID);
		expect(row.docsDir).toBe(`${row.worktree}/docs/tasks/${TASK_ID}`);
		expect(row.baseSha).toBe(git(repo, "rev-parse", "main"));
		expect(git(row.worktree, "log", "--format=%s", `${row.baseSha}..HEAD`)).toBe(taskDocsCommitTitle(TASK_ID));
		expect(subjects(recordsRepo)).toEqual(["init"]);
	});
});

describe("TASK 기록 분리: 원격 호스트 (AC-5)", () => {
	test("원격: the documents are written to the host's recordsDir and mirrored into recordsRepo with one records commit", async () => {
		const remote = fakeRemote();
		const r = rig(remote, { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) });
		const out = await startTask(r.deps, { spec: remoteSpec, task: "go", host: "wsl", worker: WORKER });
		expect(out).toContain(`${TASK_ID} 등록·시작했습니다`);
		const row = r.ledger.require(TASK_ID);
		const docsDir = docsDirUnder(REMOTE_DIR, TASK_ID);
		expect(row.docsDir).toBe(docsDir);
		expect(row.baseSha).toBe("d".repeat(40));
		expect([...remote.files.keys()].sort()).toEqual(TASK_DOC_NAMES.map((name) => `${docsDir}/${name}`).sort());
		// No docs commit on the remote branch: records mode never falls back to it.
		expect(remote.calls).toEqual([`create ${row.worktree}`]);

		const local = docsDirUnder(recordsRepo, TASK_ID);
		for (const name of TASK_DOC_NAMES) {
			expect(readFileSync(join(local, name), "utf8")).toBe(remote.files.get(`${docsDir}/${name}`) as string);
		}
		expect(subjects(recordsRepo)).toEqual([taskDocsCommitTitle(TASK_ID), "init"]);
	});

	test("원격: records.mirror overwrites the local copy with the host's newer text and commits only what changed", async () => {
		const remote = fakeRemote();
		const r = rig(remote, { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) });
		await startTask(r.deps, { spec: remoteSpec, task: "go", host: "wsl", worker: WORKER });
		const row = r.ledger.require(TASK_ID);
		const input = { recordsRepo, message: `docs(task): ${TASK_ID} working 기록` };

		expect(await mirrorRecords(row, remote, input)).toEqual({ state: "clean" });
		const progress = `${row.docsDir}/PROGRESS.md`;
		remote.files.set(progress, `${remote.files.get(progress)}\n- [x] S1: 끝\n`);
		const second = await mirrorRecords(row, remote, input);
		expect(second).toMatchObject({ state: "committed" });
		expect(readFileSync(join(docsDirUnder(recordsRepo, TASK_ID), "PROGRESS.md"), "utf8")).toContain("- [x] S1: 끝");
		expect(subjects(recordsRepo)[0]).toBe(input.message);
		expect(git(recordsRepo, "show", "--name-only", "--format=", "HEAD")).toBe(`docs/tasks/${TASK_ID}/PROGRESS.md`);
	});

	test("원격: a document deleted on the host is deleted from the local mirror and committed as a deletion", async () => {
		const remote = fakeRemote();
		const r = rig(remote, { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) });
		await startTask(r.deps, { spec: remoteSpec, task: "go", host: "wsl", worker: WORKER });
		const row = r.ledger.require(TASK_ID);
		const input = { recordsRepo, message: `docs(task): ${TASK_ID} working 기록` };

		expect(await mirrorRecords(row, remote, input)).toEqual({ state: "clean" });
		remote.files.delete(`${row.docsDir}/outcome.md`);
		const deleted = await mirrorRecords(row, remote, input);
		expect(deleted).toMatchObject({ state: "committed" });
		expect(existsSync(join(docsDirUnder(recordsRepo, TASK_ID), "outcome.md"))).toBe(false);
		for (const name of ["context.md", "spec.md", "PROGRESS.md"])
			expect(existsSync(join(docsDirUnder(recordsRepo, TASK_ID), name))).toBe(true);
		expect(subjects(recordsRepo)[0]).toBe(input.message);
		expect(git(recordsRepo, "show", "--name-only", "--format=", "HEAD")).toBe(`docs/tasks/${TASK_ID}/outcome.md`);
		expect(await mirrorRecords(row, remote, input)).toEqual({ state: "clean" });
	});

	test("원격: all four docs gone with the host dir gone skips the mirror and keeps the local copy (r35 F6)", async () => {
		const remote = fakeRemote();
		const r = rig(remote, { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) });
		await startTask(r.deps, { spec: remoteSpec, task: "go", host: "wsl", worker: WORKER });
		const row = r.ledger.require(TASK_ID);
		const input = { recordsRepo, message: `docs(task): ${TASK_ID} working 기록` };

		expect(await mirrorRecords(row, remote, input)).toEqual({ state: "clean" });
		for (const name of TASK_DOC_NAMES) remote.files.delete(`${row.docsDir}/${name}`);
		// The fake remote's `pathExists` always answers false: the host directory itself is gone.
		expect(await mirrorRecords(row, remote, input)).toEqual({
			state: "skipped",
			error: `host records dir gone: ${row.docsDir}`,
		});
		for (const name of TASK_DOC_NAMES) expect(existsSync(join(docsDirUnder(recordsRepo, TASK_ID), name))).toBe(true);
		expect(subjects(recordsRepo)).toEqual([taskDocsCommitTitle(TASK_ID), "init"]);
	});

	test("원격: all four docs deleted while the host dir stands are still deleted from the mirror (r35 F6)", async () => {
		const remote = fakeRemote();
		const r = rig(remote, { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) });
		await startTask(r.deps, { spec: remoteSpec, task: "go", host: "wsl", worker: WORKER });
		const row = r.ledger.require(TASK_ID);
		const input = { recordsRepo, message: `docs(task): ${TASK_ID} working 기록` };

		expect(await mirrorRecords(row, remote, input)).toEqual({ state: "clean" });
		for (const name of TASK_DOC_NAMES) remote.files.delete(`${row.docsDir}/${name}`);
		const dirPresent = { ...remote, pathExists: async () => ({ ok: true as const, value: true }) };
		const deleted = await mirrorRecords(row, dirPresent, input);
		expect(deleted).toMatchObject({ state: "committed" });
		for (const name of TASK_DOC_NAMES) expect(existsSync(join(docsDirUnder(recordsRepo, TASK_ID), name))).toBe(false);
		expect(subjects(recordsRepo)[0]).toBe(input.message);
	});

	test("원격: a write failure mid-mirror leaves the local copy byte-identical (r35 F3)", async () => {
		const remote = fakeRemote();
		const r = rig(remote, { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) });
		await startTask(r.deps, { spec: remoteSpec, task: "go", host: "wsl", worker: WORKER });
		const row = r.ledger.require(TASK_ID);
		const input = { recordsRepo, message: `docs(task): ${TASK_ID} working 기록` };

		expect(await mirrorRecords(row, remote, input)).toEqual({ state: "clean" });
		const before = TASK_DOC_NAMES.map((name) => readFileSync(join(docsDirUnder(recordsRepo, TASK_ID), name), "utf8"));
		for (const name of TASK_DOC_NAMES) remote.files.set(`${row.docsDir}/${name}`, `${name} v2\n`);
		// Simulate the disk filling up on the third staged write.
		const originalFs = { ...fsSync };
		let writes = 0;
		await mock.module("node:fs", () => ({
			...originalFs,
			writeFileSync: ((path: string, data: string) => {
				if (++writes === 3) throw new Error("ENOSPC: no space left on device, write");
				originalFs.writeFileSync(path, data);
			}) as typeof fsSync.writeFileSync,
		}));
		try {
			expect(await mirrorRecords(row, remote, input)).toMatchObject({ state: "failed" });
			for (const [index, name] of TASK_DOC_NAMES.entries())
				expect(readFileSync(join(docsDirUnder(recordsRepo, TASK_ID), name), "utf8")).toBe(before[index] as string);
			expect(subjects(recordsRepo)).toEqual([taskDocsCommitTitle(TASK_ID), "init"]);
			expect(readdirSync(join(recordsRepo, "docs", "tasks")).filter((name) => name.includes(".tmp-"))).toEqual([]);
		} finally {
			await mock.module("node:fs", () => originalFs);
		}
	});

	test("원격: a document past the 64 KiB read cap is mirrored as a one-line note naming it, and the mirror no longer stalls (r68 F4)", async () => {
		const remote = fakeRemote();
		const r = rig(remote, { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) });
		await startTask(r.deps, { spec: remoteSpec, task: "go", host: "wsl", worker: WORKER });
		const row = r.ledger.require(TASK_ID);
		const input = { recordsRepo, message: `docs(task): ${TASK_ID} working 기록` };

		expect(await mirrorRecords(row, remote, input)).toEqual({ state: "clean" });
		const progress = `${row.docsDir}/PROGRESS.md`;
		const oversized = {
			...remote,
			readFile: async (path: string): Promise<HostResult<string | undefined>> =>
				path === progress ? { ok: false, error: `${path} is too large to read` } : remote.readFile(path),
		};
		const noted = await mirrorRecords(row, oversized, input);
		expect(noted).toMatchObject({ state: "committed" });
		const localProgress = readFileSync(join(docsDirUnder(recordsRepo, TASK_ID), "PROGRESS.md"), "utf8");
		expect(localProgress).toContain("PROGRESS.md");
		expect(localProgress).toContain("is too large to read");
		// The other documents still mirror, and the note does not re-warn: the next round is clean.
		expect(await mirrorRecords(row, oversized, input)).toEqual({ state: "clean" });
		// When the host copy shrinks back under the cap, its real content mirrors again.
		remote.files.set(progress, "# 진행\n");
		expect(await mirrorRecords(row, remote, input)).toMatchObject({ state: "committed" });
		expect(readFileSync(join(docsDirUnder(recordsRepo, TASK_ID), "PROGRESS.md"), "utf8")).toBe("# 진행\n");
	});

	test("원격: two concurrent mirrors never commit a mixed snapshot (r35 F3)", async () => {
		const remote = fakeRemote();
		const r = rig(remote, { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) });
		await startTask(r.deps, { spec: remoteSpec, task: "go", host: "wsl", worker: WORKER });
		const row = r.ledger.require(TASK_ID);
		const input = { recordsRepo, message: `docs(task): ${TASK_ID} working 기록` };

		expect(await mirrorRecords(row, remote, input)).toEqual({ state: "clean" });
		for (const name of TASK_DOC_NAMES) remote.files.set(`${row.docsDir}/${name}`, `${name} A\n`);
		// The first mirror's `git add` waits until the second mirror has read B and staged/written it.
		let atAddResolve!: () => void;
		const atAdd = new Promise<void>((resolve) => {
			atAddResolve = resolve;
		});
		let addGateResolve!: () => void;
		const addGate = new Promise<void>((resolve) => {
			addGateResolve = resolve;
		});
		let secondReadsResolve!: () => void;
		const secondReadsDone = new Promise<void>((resolve) => {
			secondReadsResolve = resolve;
		});
		let reads = 0;
		let gated = false;
		const counting = {
			...remote,
			readFile: async (path: string): Promise<HostResult<string | undefined>> => {
				reads += 1;
				if (reads === 8) secondReadsResolve();
				return remote.readFile(path);
			},
		};
		const gitStub: GitRunner = async (args) => {
			if (args.includes("add") && !gated) {
				gated = true;
				atAddResolve();
				await addGate;
			}
			return defaultGit(args);
		};
		const first = mirrorRecords(row, counting, input, gitStub);
		await atAdd; // the first mirror read A and is blocked before its add
		for (const name of TASK_DOC_NAMES) remote.files.set(`${row.docsDir}/${name}`, `${name} B\n`);
		const second = mirrorRecords(row, counting, input, gitStub);
		await secondReadsDone; // the second mirror read B; let its writes land before the add runs
		await Promise.resolve();
		await Promise.resolve();
		addGateResolve();
		expect(await first).toMatchObject({ state: "committed" });
		expect(await second).toMatchObject({ state: "committed" });
		for (const name of TASK_DOC_NAMES) {
			expect(git(recordsRepo, "show", `HEAD~1:docs/tasks/${TASK_ID}/${name}`)).toBe(`${name} A`);
			expect(git(recordsRepo, "show", `HEAD:docs/tasks/${TASK_ID}/${name}`)).toBe(`${name} B`);
		}
	});

	test("원격: a stale .tmp-* staging dir is reaped by the next mirror, a fresh one is left alone (r44 F2)", async () => {
		const remote = fakeRemote();
		const r = rig(remote, { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) });
		await startTask(r.deps, { spec: remoteSpec, task: "go", host: "wsl", worker: WORKER });
		const row = r.ledger.require(TASK_ID);
		const input = { recordsRepo, message: `docs(task): ${TASK_ID} working 기록` };
		const tasksDir = join(recordsRepo, "docs", "tasks");
		const stale = join(tasksDir, `.tmp-${TASK_ID}-stale`);
		const fresh = join(tasksDir, `.tmp-${TASK_ID}-fresh`);
		mkdirSync(stale, { recursive: true });
		writeFileSync(join(stale, "spec.md"), "# stale\n");
		mkdirSync(fresh, { recursive: true });
		writeFileSync(join(fresh, "spec.md"), "# fresh\n");
		const old = new Date(Date.now() - 2 * 60 * 60_000);
		fsSync.utimesSync(stale, old, old);
		expect(await mirrorRecords(row, remote, input)).toEqual({ state: "clean" });
		expect(existsSync(stale)).toBe(false);
		expect(existsSync(fresh)).toBe(true);
	});

	test("원격: a spec plan is mirrored into recordsRepo with the documents (r44 F4)", async () => {
		mkdirSync(join(recordsRepo, "doc/plans"), { recursive: true });
		writeFileSync(join(recordsRepo, "doc/plans/x.md"), "# 스펙 X\n");
		git(recordsRepo, "add", "--", "doc/plans/x.md");
		git(recordsRepo, "commit", "-q", "-m", "plan");
		const remote = fakeRemote();
		const r = rig(remote, { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) });
		await startTask(r.deps, {
			spec: { ...remoteSpec, goal: "doc/plans/x.md 를 따라 로그 회전을 넣는다" },
			task: "go",
			host: "wsl",
			worker: WORKER,
		});
		const row = r.ledger.require(TASK_ID);
		expect(remote.files.get(`${row.docsDir}/plans/x.md`)).toBe("# 스펙 X\n");
		expect(readFileSync(join(docsDirUnder(recordsRepo, TASK_ID), "plans/x.md"), "utf8")).toBe("# 스펙 X\n");
		expect(git(recordsRepo, "show", "--name-only", "--format=", "HEAD")).toContain(`docs/tasks/${TASK_ID}/plans/x.md`);
	});

	test("원격: a plan deleted on the host is deleted from the local mirror (r44 F4)", async () => {
		mkdirSync(join(recordsRepo, "doc/plans"), { recursive: true });
		writeFileSync(join(recordsRepo, "doc/plans/x.md"), "# 스펙 X\n");
		git(recordsRepo, "add", "--", "doc/plans/x.md");
		git(recordsRepo, "commit", "-q", "-m", "plan");
		const remote = fakeRemote();
		const r = rig(remote, { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) });
		await startTask(r.deps, {
			spec: { ...remoteSpec, goal: "doc/plans/x.md 를 따라 로그 회전을 넣는다" },
			task: "go",
			host: "wsl",
			worker: WORKER,
		});
		const row = r.ledger.require(TASK_ID);
		const input = { recordsRepo, message: `docs(task): ${TASK_ID} working 기록` };
		expect(await mirrorRecords(row, remote, input)).toEqual({ state: "clean" });
		remote.files.delete(`${row.docsDir}/plans/x.md`);
		const deleted = await mirrorRecords(row, remote, input);
		expect(deleted).toMatchObject({ state: "committed" });
		expect(existsSync(join(docsDirUnder(recordsRepo, TASK_ID), "plans/x.md"))).toBe(false);
		expect(git(recordsRepo, "show", "--name-only", "--format=", "HEAD")).toBe(`docs/tasks/${TASK_ID}/plans/x.md`);
	});

	test("원격: a plan the spec no longer names is deleted from the local mirror (r49 F6)", async () => {
		mkdirSync(join(recordsRepo, "doc/plans"), { recursive: true });
		writeFileSync(join(recordsRepo, "doc/plans/x.md"), "# 스펙 X\n");
		git(recordsRepo, "add", "--", "doc/plans/x.md");
		git(recordsRepo, "commit", "-q", "-m", "plan");
		const remote = fakeRemote();
		const r = rig(remote, { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) });
		await startTask(r.deps, {
			spec: { ...remoteSpec, goal: "doc/plans/x.md 를 따라 로그 회전을 넣는다" },
			task: "go",
			host: "wsl",
			worker: WORKER,
		});
		const row = r.ledger.require(TASK_ID);
		const input = { recordsRepo, message: `docs(task): ${TASK_ID} working 기록` };
		expect(await mirrorRecords(row, remote, input)).toEqual({ state: "clean" });
		// The host file stays; only the spec drops the reference (so the commit also rewrites spec.md).
		remote.files.set(`${row.docsDir}/spec.md`, "# 목표\n로그 회전을 넣는다.\n");
		const pruned = await mirrorRecords(row, remote, input);
		expect(pruned).toMatchObject({ state: "committed" });
		expect(existsSync(join(docsDirUnder(recordsRepo, TASK_ID), "plans/x.md"))).toBe(false);
		expect(git(recordsRepo, "show", "--name-only", "--format=", "HEAD")).toContain(`docs/tasks/${TASK_ID}/plans/x.md`);
	});

	test("원격: an absent spec deletes every local plan from the mirror (r49 F6)", async () => {
		mkdirSync(join(recordsRepo, "doc/plans"), { recursive: true });
		writeFileSync(join(recordsRepo, "doc/plans/x.md"), "# 스펙 X\n");
		git(recordsRepo, "add", "--", "doc/plans/x.md");
		git(recordsRepo, "commit", "-q", "-m", "plan");
		const remote = fakeRemote();
		const r = rig(remote, { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) });
		await startTask(r.deps, {
			spec: { ...remoteSpec, goal: "doc/plans/x.md 를 따라 로그 회전을 넣는다" },
			task: "go",
			host: "wsl",
			worker: WORKER,
		});
		const row = r.ledger.require(TASK_ID);
		const input = { recordsRepo, message: `docs(task): ${TASK_ID} working 기록` };
		expect(await mirrorRecords(row, remote, input)).toEqual({ state: "clean" });
		remote.files.delete(`${row.docsDir}/spec.md`);
		const pruned = await mirrorRecords(row, remote, input);
		expect(pruned).toMatchObject({ state: "committed" });
		expect(existsSync(join(docsDirUnder(recordsRepo, TASK_ID), "plans/x.md"))).toBe(false);
		expect(git(recordsRepo, "show", "--name-only", "--format=", "HEAD")).toContain(`docs/tasks/${TASK_ID}/plans/x.md`);
	});

	test("원격 호스트 불통: a down host never deletes from the local mirror — unreadable is not absent", async () => {
		const remote = fakeRemote();
		const r = rig(remote, { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) });
		await startTask(r.deps, { spec: remoteSpec, task: "go", host: "wsl", worker: WORKER });
		const row = r.ledger.require(TASK_ID);
		const input = { recordsRepo, message: `docs(task): ${TASK_ID} working 기록` };

		expect(await mirrorRecords(row, remote, input)).toEqual({ state: "clean" });
		remote.down.error = "host unreachable: ssh: no route";
		expect(await mirrorRecords(row, remote, input)).toEqual({
			state: "skipped",
			error: "host unreachable: ssh: no route",
		});
		for (const name of TASK_DOC_NAMES) expect(existsSync(join(docsDirUnder(recordsRepo, TASK_ID), name))).toBe(true);
		expect(subjects(recordsRepo)).toEqual([taskDocsCommitTitle(TASK_ID), "init"]);
	});

	test("원격 호스트 불통: an unreadable host skips only the mirror — the start stands, the local copy is untouched", async () => {
		const remote = fakeRemote();
		remote.down.error = "host unreachable: ssh: no route";
		const r = rig(remote, { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) });
		const out = await startTask(r.deps, { spec: remoteSpec, task: "go", host: "wsl", worker: WORKER });
		expect(out).toContain(`${TASK_ID} 등록·시작했습니다`);
		expect(r.ledger.require(TASK_ID).status).toBe("working");
		expect(remote.files.size).toBe(TASK_DOC_NAMES.length);
		expect(existsSync(docsDirUnder(recordsRepo, TASK_ID))).toBe(false);
		expect(subjects(recordsRepo)).toEqual(["init"]);
		expect(r.logs.find((entry) => entry.event === "records_commit_failed")).toMatchObject({
			fields: { task: TASK_ID, state: "skipped", error: "host unreachable: ssh: no route" },
		});

		// The mirror itself reports skipped and writes nothing while the host stays down.
		const row = r.ledger.require(TASK_ID);
		expect(await mirrorRecords(row, remote, { recordsRepo, message: "m" })).toEqual({
			state: "skipped",
			error: "host unreachable: ssh: no route",
		});
		expect(existsSync(docsDirUnder(recordsRepo, TASK_ID))).toBe(false);
		// Once the host answers, the next mirror records the documents.
		remote.down.error = undefined;
		expect(await mirrorRecords(row, remote, { recordsRepo, message: "m" })).toMatchObject({ state: "committed" });
	});

	test("원격 호스트에 recordsDir가 없으면 시작 실패: 행과 워크트리를 만들지 않고 commitDocs를 부르지 않는다", async () => {
		const remote = fakeRemote();
		const r = rig(remote, { recordsRepo, dispatchHosts: remoteHosts(undefined) });
		const out = await startTask(r.deps, { spec: remoteSpec, task: "go", host: "wsl", worker: WORKER });
		expect(out).toBe(`시작 실패: wsl에 recordsDir 없음 (${TASK_ID} 등록을 되돌렸습니다)`);
		expect(r.ledger.list()).toEqual([]);
		expect(remote.calls).toEqual([]);
		expect(remote.files.size).toBe(0);
		expect(subjects(recordsRepo)).toEqual(["init"]);
		expect(existsSync(join(recordsRepo, "docs"))).toBe(false);
	});

	test("원격 시작 실패: a remote start failing after the records commit removes the host's copy too", async () => {
		const remote = fakeRemote();
		const r = rig(remote, { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) });
		r.failAgentStart.value = true;
		const out = await startTask(r.deps, { spec: remoteSpec, task: "go", host: "wsl", worker: WORKER });
		expect(out).toContain("시작 실패");
		expect(r.ledger.list()).toEqual([]);
		expect(remote.calls).toContain(`removeRecords ${docsDirUnder(REMOTE_DIR, TASK_ID)}`);
		expect(remote.files.size).toBe(0);
		expect(existsSync(docsDirUnder(recordsRepo, TASK_ID))).toBe(false);
		expect(subjects(recordsRepo)[0]).toBe(`docs(task): ${TASK_ID} 시작 실패로 기록 되돌림`);
	});

	test("원격 시작 실패: a remote removal that fails still removes the local copy and commits the revert, and warns (r21 F3)", async () => {
		const remote = fakeRemote();
		const throwing = {
			...remote,
			removeRecords: async (): Promise<void> => {
				throw new Error("rm: permission denied");
			},
		};
		const r = rig(throwing, { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) });
		r.failAgentStart.value = true;
		const out = await startTask(r.deps, { spec: remoteSpec, task: "go", host: "wsl", worker: WORKER });
		expect(out).toContain("시작 실패");
		expect(r.ledger.list()).toEqual([]);
		expect(remote.files.size).toBe(TASK_DOC_NAMES.length); // the host copy survived: the removal failed
		expect(existsSync(docsDirUnder(recordsRepo, TASK_ID))).toBe(false); // the local copy is still removed
		expect(subjects(recordsRepo)[0]).toBe(`docs(task): ${TASK_ID} 시작 실패로 기록 되돌림`);
		expect(r.logs.find((entry) => entry.event === "records_rollback_failed")).toMatchObject({
			fields: { task: TASK_ID, side: "remote", error: "rm: permission denied" },
		});
	});

	test("removeRecords: a nonzero rm throws instead of resolving (r21 F3)", async () => {
		const run: ProcessRunner = async () => ({ code: 1, stdout: "rm: cannot remove", timedOut: false });
		const ops = createTaskHostOps({ run });
		await expect(ops.removeRecords("/srv/records/docs/tasks/T-20261124-01")).rejects.toThrow("제거 실패");
		const ok: ProcessRunner = async () => ({ code: 0, stdout: "", timedOut: false });
		await expect(createTaskHostOps({ run: ok }).removeRecords("/srv/records/docs/tasks/T-20261124-01")).resolves.toBe(
			undefined,
		);
	});

	test("원격 readFile/readBytes: a failed remote read with the file present is unreadable, not missing (r35 F1)", async () => {
		const doc = "/srv/records/docs/tasks/T-20261124-01/context.md";
		/** The python read's answer: the file stands (unreadable) or is gone (missing). */
		let exists = true;
		const run: ProcessRunner = async (argv) => {
			if (argv.includes("python3"))
				return exists
					? { code: 1, stdout: "ERROR Permission denied\n", stderr: "", timedOut: false }
					: { code: 0, stdout: "MISSING\n", stderr: "", timedOut: false };
			return { code: 0, stdout: "", timedOut: false };
		};
		const remote = createTaskHostOps({ sshTarget: "w.test", run });
		await expect(remote.readFile(doc)).resolves.toEqual({
			ok: false,
			error: expect.stringContaining("is unreadable on the host"),
		});
		await expect(remote.readBytes(doc)).resolves.toEqual({
			ok: false,
			error: expect.stringContaining("is unreadable on the host"),
		});
		// The same failed read with the file gone is still "missing".
		exists = false;
		await expect(remote.readFile(doc)).resolves.toEqual({ ok: true, value: undefined });
		await expect(remote.readBytes(doc)).resolves.toEqual({ ok: true, value: undefined });
		// A probe the host never answers is a host failure, not "missing" either.
		const down: ProcessRunner = async (argv) => {
			if (argv.includes("python3"))
				return {
					code: 255,
					stdout: "",
					stderr: "ssh: connect to host w.test port 22: No route to host",
					timedOut: false,
				};
			return { code: 1, stdout: "", stderr: `cat: ${doc}: Permission denied`, timedOut: false };
		};
		await expect(createTaskHostOps({ sshTarget: "w.test", run: down }).readFile(doc)).resolves.toEqual({
			ok: false,
			error: expect.stringContaining("host unreachable"),
		});
	});

	test("원격: a host doc that exists but cannot be read skips the mirror and keeps the local copy (r35 F1)", async () => {
		const remote = fakeRemote();
		const r = rig(remote, { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) });
		await startTask(r.deps, { spec: remoteSpec, task: "go", host: "wsl", worker: WORKER });
		const row = r.ledger.require(TASK_ID);
		const input = { recordsRepo, message: `docs(task): ${TASK_ID} working 기록` };

		expect(await mirrorRecords(row, remote, input)).toEqual({ state: "clean" });
		const unreadable = {
			...remote,
			readFile: async (path: string): Promise<HostResult<string | undefined>> =>
				path.endsWith("/spec.md")
					? { ok: false, error: "host file unreadable: /srv/records/docs/tasks/T-20261124-01/spec.md" }
					: remote.readFile(path),
		};
		const before = TASK_DOC_NAMES.map((name) => readFileSync(join(docsDirUnder(recordsRepo, TASK_ID), name), "utf8"));
		expect(await mirrorRecords(row, unreadable, input)).toMatchObject({ state: "skipped" });
		for (const [index, name] of TASK_DOC_NAMES.entries())
			expect(readFileSync(join(docsDirUnder(recordsRepo, TASK_ID), name), "utf8")).toBe(before[index] as string);
		expect(subjects(recordsRepo)).toEqual([taskDocsCommitTitle(TASK_ID), "init"]);
	});

	test("host paths refuse `..`, and remote readBytes enforces `within` (r28 F1)", async () => {
		const calls: string[][] = [];
		const run: ProcessRunner = async (argv) => {
			calls.push(argv);
			return { code: 0, stdout: "OK aGk=\n", timedOut: false };
		};
		const ops = createTaskHostOps({ run });
		// `..` before the tail still matches the records-dir shape, so only the path check stops it.
		await expect(ops.removeRecords("/srv/x/../../records/docs/tasks/T-20261124-01")).rejects.toThrow("unsafe path");
		await expect(ops.readFile("/srv/work/../../etc/passwd")).rejects.toThrow("unsafe path");
		expect(calls).toEqual([]);
		const remote = createTaskHostOps({ sshTarget: "w.test", run });
		await expect(remote.readBytes("/srv/work/../../etc/passwd", "/srv/work")).rejects.toThrow("unsafe path");
		// No `..`, but outside `within`: the remote branch used to `base64` it without any check.
		await expect(remote.readBytes("/etc/passwd", "/srv/work")).resolves.toEqual({
			ok: false,
			error: "/etc/passwd is outside /srv/work",
		});
		expect(calls).toEqual([]);
		await expect(remote.readBytes("/srv/work/file", "/srv/work")).resolves.toEqual({
			ok: true,
			value: Buffer.from("hi"),
		});
		// The single-step python read is the only call; no separate symlink guard runs first. The `within`
		// base rides along so the program re-checks it by realpath (r72 F5).
		expect(calls).toHaveLength(1);
		expect(calls[0]?.slice(7)).toEqual(remoteReadArgv("/srv/work/file", "/srv/work"));
	});
});

describe("TASK 기록 분리: 시작 실패 되돌림 (AC-14)", () => {
	test("시작 실패: an agent that fails to start after the records commit leaves no documents and a revert commit", async () => {
		const r = rig(createTaskHostOps({ recordsRepo }), { recordsRepo });
		r.failAgentStart.value = true;
		const out = await startTask(r.deps, { spec: { ...SPEC, repo }, task: "go", host: null, worker: WORKER });
		expect(out).toContain(`시작 실패`);
		expect(out).toContain(`${TASK_ID} 등록을 되돌렸습니다`);
		expect(r.ledger.list()).toEqual([]);
		expect(existsSync(docsDirUnder(recordsRepo, TASK_ID))).toBe(false);
		expect(subjects(recordsRepo)).toEqual([
			`docs(task): ${TASK_ID} 시작 실패로 기록 되돌림`,
			taskDocsCommitTitle(TASK_ID),
			"init",
		]);
		// The revert commit removes exactly the four documents; the checkout is clean afterwards.
		expect(git(recordsRepo, "show", "--name-status", "--format=", "HEAD").split("\n").sort()).toEqual(
			[...TASK_DOC_NAMES].map((name) => `D\tdocs/tasks/${TASK_ID}/${name}`).sort(),
		);
		expect(git(recordsRepo, "status", "--porcelain")).toBe("");
		// The worktree and its branch went with the registration.
		expect(existsSync(`${repo}-t-${DAY}-01`)).toBe(false);
		expect(git(repo, "branch", "--list", `task/${TASK_ID}`)).toBe("");
	});

	test("시작 실패: 제거 커밋이 실패하면 fail()이 records_rollback_failed를 경고한다 (r35 F2)", async () => {
		const r = rig(createTaskHostOps({ recordsRepo }), { recordsRepo });
		r.failAgentStart.value = true;
		const run = r.deps.run as ProcessRunner;
		r.deps.run = async (cmd, opts) => {
			if (cmd[1] === "agent" && cmd[2] === "start") git(recordsRepo, "checkout", "-q", "-b", "other"); // the removal commit below runs off main
			return run(cmd, opts);
		};
		const out = await startTask(r.deps, { spec: { ...SPEC, repo }, task: "go", host: null, worker: WORKER });
		expect(out).toContain("시작 실패");
		expect(r.ledger.list()).toEqual([]);
		expect(existsSync(docsDirUnder(recordsRepo, TASK_ID))).toBe(false);
		expect(subjects(recordsRepo)).toEqual([taskDocsCommitTitle(TASK_ID), "init"]); // no revert commit landed
		expect(git(recordsRepo, "status", "--porcelain")).not.toBe(""); // the checkout is left dirty
		expect(r.logs.find((entry) => entry.event === "records_rollback_failed")).toMatchObject({
			fields: { task: TASK_ID, side: "commit" },
		});
	});

	test("시작 실패: a failure before the documents exist makes no records commit at all", async () => {
		const r = rig(createTaskHostOps({ recordsRepo }), { recordsRepo });
		mkdirSync(`${repo}-t-${DAY}-01`);
		const out = await startTask(r.deps, { spec: { ...SPEC, repo }, task: "go", host: null, worker: WORKER });
		expect(out).toContain("워크트리 경로가 이미 있습니다");
		expect(subjects(recordsRepo)).toEqual(["init"]);
		expect(r.ledger.list()).toEqual([]);
	});
});

describe("TASK 기록 분리: base_sha 기준 증거 commit 판정 (AC-2)", () => {
	/** A task worktree with `base_sha` = its creation HEAD, one feature commit on the branch, main moved on afterwards. */
	async function branchWithFeature() {
		const ops = createTaskHostOps({ recordsRepo });
		const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
			timezone: "Asia/Seoul",
			clock: { now: () => NOW },
		});
		const registered = ledger.register({
			title: "기록 판정",
			risk: "L2",
			originKey: "discord/ch/111111111111111111/t/222222222222222222",
			threadRef: THREAD,
			host: null,
			repo,
			acceptance: acceptanceItems(["하나"]),
			recordsRoot: recordsRepo,
		});
		const { worktree, branch } = registered;
		expect(await ops.createWorktree({ repo, worktree, branch })).toEqual({ ok: true, value: null });
		const baseSha = (await ops.headOf(worktree)).sha;
		ledger.setBaseSha(registered.taskId, baseSha);
		writeFileSync(join(worktree, "feat.txt"), "feature\n");
		git(worktree, "add", "--", "feat.txt");
		git(worktree, "commit", "-q", "-m", "feat: feature");
		const feat = git(worktree, "rev-parse", "HEAD");
		// main moves on after the branch was cut: its own commit is never the task's.
		writeFileSync(join(repo, "m.txt"), "main\n");
		git(repo, "add", "--", "m.txt");
		git(repo, "commit", "-q", "-m", "feat: on main");
		const onMain = git(repo, "rev-parse", "main");
		// A commit that is on neither main nor the task branch.
		const other = git(repo, "commit-tree", "-p", baseSha, "-m", "feat: other", `${baseSha}^{tree}`);
		return { ops, ledger, row: ledger.require(registered.taskId), baseSha, feat, onMain, other };
	}

	test("기록 모드: a commit between base_sha and the branch is ok; base_sha itself, main's later commit and a stray commit are not_on_branch", async () => {
		const t = await branchWithFeature();
		const check = (hash: string) =>
			t.ops.commitOnTaskBranch({ worktree: t.row.worktree, branch: t.row.branch, baseSha: t.baseSha, hash });
		expect(await check(t.feat)).toBe("ok");
		expect(await check(t.feat.slice(0, 9))).toBe("ok");
		expect(await check(t.baseSha)).toBe("not_on_branch");
		expect(await check(t.onMain)).toBe("not_on_branch");
		expect(await check(t.other)).toBe("not_on_branch");
		expect(await check("deadbeefdeadbeef")).toBe("missing");
	});

	test("기록 모드: branchDiff is base_sha..branch — the feature commit, not main's later file", async () => {
		const t = await branchWithFeature();
		const diff = await t.ops.branchDiff({ worktree: t.row.worktree, branch: t.row.branch, baseSha: t.baseSha });
		expect(diff.ok).toBe(true);
		const text = diff.ok ? diff.value : "";
		expect(text).toContain("+++ b/feat.txt");
		expect(text).not.toContain("m.txt");
		expect(text).not.toContain("docs/tasks");
	});

	test("기록 모드: evaluateTask reads the records documents, passes an in-range commit and holds a base_sha NULL task as no_base", async () => {
		const t = await branchWithFeature();
		const dir = t.row.docsDir;
		expect(dir).toBe(docsDirUnder(recordsRepo, t.row.taskId));
		mkdirSync(dir, { recursive: true });
		const meta = {
			taskId: t.row.taskId,
			hostLabel: "local",
			repo: t.row.repo,
			worktree: t.row.worktree,
			branch: t.row.branch,
			agent: t.row.agent,
			threadLink: "x",
			registeredAt: NOW,
			timezone: "Asia/Seoul",
		};
		writeFileSync(
			join(dir, "spec.md"),
			renderSpec(
				meta,
				{ title: "t", risk: "L2", goal: "g", scope: [], exclusions: [], acceptance: [], repo: t.row.repo },
				t.row.acceptance,
			).replaceAll("- [ ] AC-", "- [x] AC-"),
		);
		writeFileSync(join(dir, "PROGRESS.md"), renderProgress(t.row.taskId, NOW, "Asia/Seoul"));
		const outcome = (hash: string): string =>
			["# outcome", "## 요약", "바뀌었습니다.", "## AC-1", `- commit: ${hash} feat: feature`, ""].join("\n");

		writeFileSync(join(dir, "outcome.md"), outcome(t.feat.slice(0, 9)));
		const reached = await evaluateTask(t.row, t.ops, memoryTaskChecks());
		expect(reached.ok && reached.judgement).toMatchObject({ reached: true, problems: [], integrityWarnings: [] });

		writeFileSync(join(dir, "outcome.md"), outcome(t.baseSha.slice(0, 9)));
		const atBase = await evaluateTask(t.row, t.ops, memoryTaskChecks());
		expect(atBase.ok && atBase.judgement.reached).toBe(false);
		expect(atBase.ok && atBase.judgement.problems).toEqual([
			expect.stringContaining(`commit ${t.baseSha.slice(0, 9)}`),
		]);

		writeFileSync(join(dir, "outcome.md"), outcome(t.feat.slice(0, 9)));
		const noBase: TaskRow = { ...t.row, baseSha: null };
		const held = await evaluateTask(noBase, t.ops, memoryTaskChecks());
		expect(held.ok && held.judgement.reached).toBe(false);
		expect(held.ok && held.judgement.problems).toEqual([expect.stringContaining(`commit ${t.feat.slice(0, 9)}`)]);
	});
});

describe("TASK 기록 분리: recordsTicker 실패 재시도", () => {
	test("a failed commit is retried on the next sweep; a committed one waits out the interval", async () => {
		const clock = { ms: NOW };
		const warnings: string[] = [];
		const calls: string[][] = [];
		const statusFails = { value: true };
		const git: GitRunner = async (args) => {
			calls.push(args);
			const result = (code: number, stdout = "", stderr = ""): GitResult => ({ code, stdout, stderr });
			const sub = args[2] as string;
			if (sub === "symbolic-ref") return result(0, "main\n");
			if (sub === "status")
				return statusFails.value ? result(1, "", "boom") : result(0, ` M docs/tasks/${TASK_ID}/PROGRESS.md\n`);
			if (sub === "add" || sub === "-c") return result(0);
			if (sub === "rev-parse") return result(0, `${"a".repeat(40)}\n`);
			return result(1, "", "unexpected");
		};
		const tick = recordsTicker(
			{
				options: { config: { recordsRepo } },
				clock: { now: () => clock.ms },
				log: { warn: (event) => warnings.push(event) },
			},
			() => ({
				readFile: async () => ({ ok: true as const, value: "" }),
				pathExists: async () => ({ ok: true as const, value: true }),
			}),
			git,
		);
		const row = {
			taskId: TASK_ID,
			status: "working",
			host: null,
			worktree: join(root, "wt"),
			docsDir: join(recordsRepo, "docs", "tasks", TASK_ID),
		} as TaskRow;

		await tick(row);
		expect(warnings).toEqual(["records_commit_failed"]);
		const afterFirstFail = calls.length;
		expect(afterFirstFail).toBeGreaterThan(0);

		// Same status, same clock: a failed commit is tried again, not throttled for 30 minutes.
		await tick(row);
		expect(calls.length).toBeGreaterThan(afterFirstFail);
		expect(warnings).toEqual(["records_commit_failed", "records_commit_failed"]);

		// The commit succeeds now; the next sweep inside the interval does not try again.
		statusFails.value = false;
		await tick(row);
		const afterCommit = calls.length;
		expect(warnings).toHaveLength(2);
		await tick(row);
		expect(calls.length).toBe(afterCommit);
	});
});

describe("recordsTicker: 실패한 커밋은 다음 스윕에 다시 시도한다 (r21 F2)", () => {
	/** A git that answers `main`, always sees a change, and fails the first commit when told (no `index.lock`: no retry inside `commitRecords`). */
	function fakeGit(failFirst: boolean): { git: GitRunner; commits: () => number } {
		let commits = 0;
		const git: GitRunner = async (args) => {
			if (args.includes("symbolic-ref")) return { code: 0, stdout: "main\n", stderr: "" };
			if (args.includes("status")) return { code: 0, stdout: " M docs/tasks/x/PROGRESS.md\n", stderr: "" };
			if (args.includes("add")) return { code: 0, stdout: "", stderr: "" };
			if (args.includes("commit")) {
				commits += 1;
				if (failFirst && commits === 1) return { code: 1, stdout: "", stderr: "error: unable to write" };
				return { code: 0, stdout: "", stderr: "" };
			}
			if (args.includes("rev-parse")) return { code: 0, stdout: `${"a".repeat(40)}\n`, stderr: "" };
			return { code: 0, stdout: "", stderr: "" };
		};
		return { git, commits: () => commits };
	}

	function tickerRig(failFirst: boolean) {
		let now = NOW;
		const logs: { event: string; fields?: Record<string, unknown> }[] = [];
		const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
			timezone: "Asia/Seoul",
			clock: { now: () => NOW },
		});
		const row = ledger.register({
			title: "기록 티커",
			risk: "L2",
			originKey: "discord/ch/111111111111111111/t/222222222222222222",
			threadRef: THREAD,
			host: null,
			repo,
			acceptance: acceptanceItems(["하나"]),
			recordsRoot: recordsRepo,
		});
		const { git, commits } = fakeGit(failFirst);
		const ticker = recordsTicker(
			{
				options: { config: { recordsRepo } },
				clock: { now: () => now },
				log: { warn: (event: string, fields?: Record<string, unknown>) => logs.push({ event, fields }) },
			},
			() => ({
				readFile: async () => ({ ok: true as const, value: undefined }),
				pathExists: async () => ({ ok: true as const, value: true }),
			}),
			git,
		);
		return { row, ticker, commits, logs, advance: (ms: number) => (now += ms) };
	}

	test("a row whose host was removed is skipped, never throwing out of the ticker (r35 F4)", async () => {
		const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
			timezone: "Asia/Seoul",
			clock: { now: () => NOW },
		});
		const row = ledger.register({
			title: "제거된 호스트",
			risk: "L2",
			originKey: "discord/ch/111111111111111111/t/222222222222222222",
			threadRef: THREAD,
			host: "wsl",
			repo,
			acceptance: acceptanceItems(["하나"]),
			recordsRoot: recordsRepo,
		});
		const { git, commits } = fakeGit(false);
		const logs: { event: string; fields?: Record<string, unknown> }[] = [];
		const ticker = recordsTicker(
			{
				options: { config: { recordsRepo } }, // no dispatchHosts: wsl is unknown here
				clock: { now: () => NOW },
				log: { warn: (event: string, fields?: Record<string, unknown>) => logs.push({ event, fields }) },
			},
			(row) => taskHostOf({ recordsRepo }, row.host),
			git,
		);
		await expect(ticker(row)).resolves.toBeUndefined();
		expect(commits()).toBe(0); // no git call at all
		expect(logs).toEqual([]);
	});

	test("a failed commit is retried on the next sweep, and a committed one is throttled while the status is unchanged", async () => {
		const r = tickerRig(true);
		await r.ticker(r.row);
		expect(r.commits()).toBe(1);
		expect(r.logs.filter((entry) => entry.event === "records_commit_failed")).toHaveLength(1);
		r.advance(1_000);
		await r.ticker(r.row);
		expect(r.commits()).toBe(2); // retried at once instead of waiting 30 minutes
		expect(r.logs.filter((entry) => entry.event === "records_commit_failed")).toHaveLength(1);
		r.advance(1_000);
		await r.ticker(r.row);
		expect(r.commits()).toBe(2); // committed: throttled while the status is unchanged
	});

	test("the remembered attempts are bounded: the oldest entry is dropped past the cap", async () => {
		const r = tickerRig(false);
		for (let n = 1; n <= 501; n++) await r.ticker({ ...r.row, taskId: `T-20261124-${String(n).padStart(2, "0")}` });
		expect(r.commits()).toBe(501);
		await r.ticker({ ...r.row, taskId: "T-20261124-01" });
		expect(r.commits()).toBe(502); // evicted: retried
		await r.ticker({ ...r.row, taskId: "T-20261124-250" });
		expect(r.commits()).toBe(502); // still remembered: throttled
	});
});

describe("rollbackRecords: 되돌림 커밋은 호출자의 committed 플래그가 아니라 저장소에 묻는다 (r21 F4)", () => {
	function registeredRow() {
		const ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
			timezone: "Asia/Seoul",
			clock: { now: () => NOW },
		});
		return ledger.register({
			title: "되돌림 판정",
			risk: "L2",
			originKey: "discord/ch/111111111111111111/t/222222222222222222",
			threadRef: THREAD,
			host: null,
			repo,
			acceptance: acceptanceItems(["하나"]),
			recordsRoot: recordsRepo,
		});
	}

	function writeDocs(row: TaskRow) {
		const dir = docsDirUnder(recordsRepo, row.taskId);
		mkdirSync(dir, { recursive: true });
		for (const name of TASK_DOC_NAMES) writeFileSync(join(dir, name), `${name}\n`);
		return dir;
	}

	test("sweep이 먼저 커밋했으면 committed=false라도 제거 커밋이 따라간다", async () => {
		const row = registeredRow();
		const dir = writeDocs(row);
		git(recordsRepo, "add", "--", `docs/tasks/${row.taskId}`);
		git(recordsRepo, "commit", "-q", "-m", `docs(task): ${row.taskId} working 기록`);
		const result = await rollbackRecords(row, createTaskHostOps(), recordsRepo, false);
		expect(result).toMatchObject({ state: "committed" });
		expect(subjects(recordsRepo)[0]).toBe(`docs(task): ${row.taskId} 시작 실패로 기록 되돌림`);
		expect(existsSync(dir)).toBe(false);
		expect(git(recordsRepo, "status", "--porcelain")).toBe("");
	});

	test("커밋된 적이 없으면 committed=false에 제거 커밋을 만들지 않는다", async () => {
		const row = registeredRow();
		const dir = writeDocs(row);
		const result = await rollbackRecords(row, createTaskHostOps(), recordsRepo, false);
		expect(result).toBeUndefined();
		expect(subjects(recordsRepo)).toEqual(["init"]);
		expect(existsSync(dir)).toBe(false);
	});

	test("제거 커밋이 실패하면 records_rollback_failed를 경고하고 failed를 돌려준다 (r35 F2)", async () => {
		const row = registeredRow();
		const dir = writeDocs(row);
		git(recordsRepo, "add", "--", `docs/tasks/${row.taskId}`);
		git(recordsRepo, "commit", "-q", "-m", `docs(task): ${row.taskId} working 기록`);
		git(recordsRepo, "checkout", "-q", "-b", "other"); // main이 아니면 제거 커밋이 실패한다
		const warns: { event: string; fields?: Record<string, unknown> }[] = [];
		const log = { warn: (event: string, fields?: Record<string, unknown>) => warns.push({ event, fields }) };
		const result = await rollbackRecords(row, createTaskHostOps(), recordsRepo, true, undefined, log);
		expect(result).toMatchObject({ state: "failed" });
		expect(warns).toEqual([
			{
				event: "records_rollback_failed",
				fields: expect.objectContaining({ task: row.taskId, side: "commit" }),
			},
		]);
		expect(existsSync(dir)).toBe(false); // the local files are gone, the checkout is left dirty
		expect(git(recordsRepo, "status", "--porcelain")).not.toBe("");
	});

	test("ls-files 조사가 실패하면 제거 커밋 여부를 알 수 없어 경고한다 (r35 F2)", async () => {
		const row = registeredRow();
		const dir = writeDocs(row);
		const warns: { event: string; fields?: Record<string, unknown> }[] = [];
		const log = { warn: (event: string, fields?: Record<string, unknown>) => warns.push({ event, fields }) };
		const gitStub: GitRunner = async () => ({ code: 128, stdout: "", stderr: "fatal: not a git repository" });
		const result = await rollbackRecords(row, createTaskHostOps(), recordsRepo, false, gitStub, log);
		expect(result).toBeUndefined();
		expect(warns).toEqual([
			{
				event: "records_rollback_failed",
				fields: expect.objectContaining({ task: row.taskId, side: "local" }),
			},
		]);
		expect(existsSync(dir)).toBe(false);
	});
});

describe("TASK 기록 분리: 닫힌 작업의 마지막 기록 (round 21 F1)", () => {
	const MIN = 60_000;
	let clockMs: number;
	let ledger: TaskLedger;
	let warns: { event: string; fields?: Record<string, unknown> }[];
	let log: { info(): void; warn(event: string, fields?: Record<string, unknown>): void };

	beforeEach(() => {
		clockMs = NOW;
		ledger = new TaskLedger(new Database(":memory:", { strict: true }), {
			timezone: "Asia/Seoul",
			clock: { now: () => clockMs },
		});
		warns = [];
		log = { info() {}, warn: (event, fields) => warns.push({ event, fields }) };
	});

	/** A task closed at `NOW` (its `closed_at` is the ledger clock), in records mode. */
	const registerClosed = (
		status: "done" | "cancelled",
		host: string | null = null,
		recordsRoot: string = recordsRepo,
	): TaskRow => {
		const row = ledger.register({
			title: "로그 회전",
			risk: "L2",
			originKey: "test/r21",
			threadRef: THREAD,
			host,
			repo: "/r/repo",
			acceptance: acceptanceItems(["하나"]),
			recordsRoot,
		});
		return ledger.transition(row.taskId, status, "human");
	};

	test("닫을 때 마지막 기록이 실패하면 records_commit_failed를 경고한다", async () => {
		git(recordsRepo, "checkout", "-q", "-b", "other"); // `recordsRepo`가 main이 아니면 커밋이 실패한다
		const closed = registerClosed("done");
		const result = await recordWithConfig({ recordsRepo }, closed, log);
		expect(result).toMatchObject({ state: "failed" });
		expect(warns).toEqual([
			{ event: "records_commit_failed", fields: expect.objectContaining({ task: closed.taskId, state: "failed" }) },
		]);
	});

	test("닫을 때 마지막 기록이 건너뛰어지면(원격 호스트 불통) records_commit_failed를 경고한다", async () => {
		const closed = registerClosed("done", "wsl", REMOTE_DIR);
		const result = await recordWithConfig(
			{ recordsRepo, dispatchHosts: { wsl: { ssh: "nobody@127.0.0.1" } } },
			closed,
			log,
		);
		expect(result).toMatchObject({ state: "skipped" });
		expect(warns).toEqual([
			{ event: "records_commit_failed", fields: expect.objectContaining({ task: closed.taskId, state: "skipped" }) },
		]);
	});

	test("recordsRepo가 옮겨진 닫힌 작업은 clean이 아니라 records_repo_mismatch로 건너뛴다 (r44 F1)", async () => {
		const closed = registerClosed("done");
		const moved = initRepo(join(root, "records-moved"));
		const result = await recordWithConfig({ recordsRepo: moved }, closed, log);
		expect(result).toMatchObject({ state: "skipped" });
		expect(result).toMatchObject({ error: expect.stringContaining("records_repo_mismatch") });
		expect(subjects(moved)).toEqual(["init"]);
		expect(subjects(recordsRepo)).toEqual(["init"]);
		expect(warns).toEqual([
			{ event: "records_commit_failed", fields: expect.objectContaining({ task: closed.taskId, state: "skipped" }) },
		]);
	});

	test("기록 모드가 아니면 닫을 때 기록하지 않고 경고도 없다", async () => {
		const closed = registerClosed("done");
		expect(await recordWithConfig({}, closed, log)).toBeUndefined();
		expect(warns).toEqual([]);
	});

	test("닫힌 작업 재시도: 한 행이 던져도 나머지 행은 시도하고 패스는 끝난다 (r35 F4)", async () => {
		const first = registerClosed("done");
		const second = registerClosed("cancelled");
		const attempted: string[] = [];
		const record = async (row: TaskRow) => {
			attempted.push(row.taskId);
			if (row.taskId === first.taskId) throw new Error("알 수 없는 호스트: wsl");
			return undefined;
		};
		await expect(recordClosedTasks(ledger, record, clockMs, { log })).resolves.toBeUndefined();
		expect(attempted).toEqual([first.taskId, second.taskId]);
		expect(warns).toEqual([
			{
				event: "records_closed_retry_failed",
				fields: expect.objectContaining({ task: first.taskId, error: "알 수 없는 호스트: wsl" }),
			},
		]);
	});

	test("닫힌 작업의 실패한 마지막 기록은 뒤의 sweep이 재시도하고, 커밋된 것은 다시 커밋하지 않는다", async () => {
		const done = registerClosed("done");
		const cancelled = registerClosed("cancelled");
		for (const row of [done, cancelled]) {
			const dir = docsDirUnder(recordsRepo, row.taskId);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "outcome.md"), "# outcome\n");
		}
		let ticker = recordsTicker({ options: { config: { recordsRepo } }, clock: { now: () => clockMs }, log }, (row) =>
			taskHostOf({ recordsRepo }, row.host),
		);
		let calls = 0;
		const record = async (row: TaskRow) => {
			calls += 1;
			return await ticker(row);
		};
		// 닫을 때 커밋이 실패한 상태: main이 아닌 recordsRepo에서는 재시도도 실패하고, 경고만 남는다.
		git(recordsRepo, "checkout", "-q", "-b", "other");
		await recordClosedTasks(ledger, record, clockMs);
		expect(calls).toBe(2); // done과 cancelled 모두 시도한다 (listDoneSince만으로는 cancelled이 빠진다)
		expect(subjects(recordsRepo)).toEqual(["init"]);
		expect(warns.filter((w) => w.event === "records_commit_failed")).toHaveLength(2);

		// main으로 돌아오면 뒤의 sweep이 두 작업의 마지막 기록을 모두 커밋하고 완료 notice를 남긴다 (30분 스로틀을 넘긴 시각).
		git(recordsRepo, "checkout", "-q", "main");
		clockMs = NOW + 31 * MIN;
		await recordClosedTasks(ledger, record, clockMs);
		expect(calls).toBe(4);
		expect(subjects(recordsRepo)).toEqual([
			`docs(task): ${cancelled.taskId} cancelled 기록`,
			`docs(task): ${done.taskId} done 기록`,
			"init",
		]);
		expect(closedRecordsNoticeKey("done") in ledger.require(done.taskId).notices).toBe(true);
		expect(closedRecordsNoticeKey("cancelled") in ledger.require(cancelled.taskId).notices).toBe(true);

		// 이미 완료 notice가 영속 기록됐으므로 뒤의 sweep이나 새 ticker(재시작 모사)는 다시 시도하지 않는다.
		ticker = recordsTicker({ options: { config: { recordsRepo } }, clock: { now: () => clockMs }, log }, (row) =>
			taskHostOf({ recordsRepo }, row.host),
		);
		clockMs = NOW + 62 * MIN;
		await recordClosedTasks(ledger, record, clockMs);
		expect(calls).toBe(4);
		expect(subjects(recordsRepo)).toHaveLength(3);

		// 재시도 기한(24시간)이 지나면 닫힌 작업은 시도조차 하지 않는다.
		clockMs = NOW + RECORDS_CLOSE_RETRY_MS + MIN;
		await recordClosedTasks(ledger, record, clockMs);
		expect(calls).toBe(4);
	});

	test("recordWithConfig가 닫힌 작업 커밋 성공을 원장에 남기면 이후 오프라인 원격 호스트도 재시도하지 않는다", async () => {
		const closed = registerClosed("done");
		const dir = docsDirUnder(recordsRepo, closed.taskId);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "outcome.md"), "# outcome\n");
		const result = await recordWithConfig({ recordsRepo }, closed, log, ledger);
		expect(result).toMatchObject({ state: "committed" });
		expect(closedRecordsNoticeKey("done") in ledger.require(closed.taskId).notices).toBe(true);

		let calls = 0;
		await recordClosedTasks(
			ledger,
			async () => {
				calls += 1;
				return undefined;
			},
			clockMs + 1_000,
			{ recordsRepo },
		);
		expect(calls).toBe(0);
	});

	test("notice가 없어도 recordsRepo main에 이미 최종 커밋이 있는 닫힌 원격 작업은 원격 읽기를 건너뛰고 notice를 기록한다", async () => {
		const closed = registerClosed("done", "wsl", REMOTE_DIR);
		const dir = docsDirUnder(recordsRepo, closed.taskId);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "outcome.md"), "# remote outcome\n");
		git(recordsRepo, "add", "--", `docs/tasks/${closed.taskId}`);
		git(recordsRepo, "commit", "-q", "-m", `docs(task): ${closed.taskId} done 기록`);

		let calls = 0;
		await recordClosedTasks(
			ledger,
			async () => {
				calls += 1;
				return { state: "skipped", error: "host unreachable" };
			},
			clockMs,
			{ recordsRepo },
		);
		expect(calls).toBe(0);
		expect(closedRecordsNoticeKey("done") in ledger.require(closed.taskId).notices).toBe(true);
	});

	test("미커밋 원격 닫힌 작업이 skipped면 백오프 동안 건너뛰고 복구 후 커밋되면 notice를 남겨 중단한다", async () => {
		const remote = fakeRemote();
		const r = rig(remote, { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) });
		await startTask(r.deps, { spec: remoteSpec, task: "go", host: "wsl", worker: WORKER });
		const row = r.ledger.require(TASK_ID);
		const closed = r.ledger.transition(row.taskId, "done", "human");
		remote.down.error = "host unreachable: ssh: connect to host 127.0.0.1 port 2222: Connection refused";

		const skippedAt = new Map<string, number>();
		const ticker = recordsTicker(
			{
				options: { config: { recordsRepo, dispatchHosts: remoteHosts(REMOTE_DIR) } },
				clock: { now: () => clockMs },
				log,
			},
			() => remote,
		);
		let calls = 0;
		const record = async (target: TaskRow) => {
			calls += 1;
			return await ticker(target);
		};

		await recordClosedTasks(r.ledger, record, clockMs, { recordsRepo, skippedAt });
		expect(calls).toBe(1);
		expect(skippedAt.has(closed.taskId)).toBe(true);

		// 백오프 이내(매분 스윕)에는 원격 접속을 재시도하지 않는다.
		clockMs += 5 * MIN;
		await recordClosedTasks(r.ledger, record, clockMs, { recordsRepo, skippedAt });
		expect(calls).toBe(1);

		// 백오프 경과 후 호스트가 복구되면 다시 시도해 최종 커밋을 남기고, 그 뒤로는 스킵/완료로 더 이상 시도하지 않는다.
		remote.down.error = undefined;
		await remote.writeFile(`${closed.docsDir}/outcome.md`, "# done\n");
		clockMs += RECORDS_CLOSED_SKIP_BACKOFF_MS;
		await recordClosedTasks(r.ledger, record, clockMs, { recordsRepo, skippedAt });
		expect(calls).toBe(2);
		expect(skippedAt.has(closed.taskId)).toBe(false);
		expect(closedRecordsNoticeKey("done") in r.ledger.require(closed.taskId).notices).toBe(true);
		expect(subjects(recordsRepo)[0]).toBe(`docs(task): ${closed.taskId} done 기록`);

		clockMs += RECORDS_CLOSED_SKIP_BACKOFF_MS + MIN;
		await recordClosedTasks(r.ledger, record, clockMs, { recordsRepo, skippedAt });
		expect(calls).toBe(2);
	});

	test("닫힌 작업의 failed 마지막 기록도 10분 백오프를 공유한다 (r44 F5)", async () => {
		const closed = registerClosed("done");
		const skippedAt = new Map<string, number>();
		let calls = 0;
		const record = async () => {
			calls += 1;
			return { state: "failed", error: "boom" } as const;
		};
		await recordClosedTasks(ledger, record, clockMs, { skippedAt });
		expect(calls).toBe(1);
		expect(skippedAt.has(closed.taskId)).toBe(true);

		// 백오프 이내(매분 스윕)에는 실패한 커밋을 재시도하지 않는다.
		clockMs += 5 * MIN;
		await recordClosedTasks(ledger, record, clockMs, { skippedAt });
		expect(calls).toBe(1);

		// 백오프 경과 후에는 다시 시도한다.
		clockMs += RECORDS_CLOSED_SKIP_BACKOFF_MS;
		await recordClosedTasks(ledger, record, clockMs, { skippedAt });
		expect(calls).toBe(2);
	});
});
