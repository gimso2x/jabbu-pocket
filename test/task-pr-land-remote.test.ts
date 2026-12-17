import { afterEach, beforeEach, describe, expect, expectTypeOf, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { LaneLandRepoConfig } from "../src/config-validate";
import type { Daemon } from "../src/daemon/daemon";
import { dispatchEnv, remoteShellQuote } from "../src/dispatch/omp";
import type { PrTools } from "../src/lanes/pr";
import type { RemoteLandMode } from "../src/lanes/pr-land-remote";
import { PR_LAND_POLL_MS, type PrLandCrashPoint } from "../src/lanes/pr-land-steps";
import { defaultGit, type GitRunner } from "../src/lanes/verify";
import { createLogger } from "../src/log";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { redact } from "../src/redact";
import { checkLeaks } from "../src/release/leak-check";
import type { TaskJudgement } from "../src/tasks/checker";
import { acceptanceItems, docsDirOf, renderProgress, renderSpec } from "../src/tasks/docs";
import { evaluateTask, memoryTaskChecks, type TaskEvaluation } from "../src/tasks/evaluate";
import { createTaskHostOps, type TaskHostOps } from "../src/tasks/host";
import { removeRemoteWorktree, syncRemoteBase } from "../src/tasks/host-sync";
import { landTask } from "../src/tasks/land";
import { type RemoteLandEnv, remoteIntegrityBase, remoteWorktree } from "../src/tasks/land-remote";
import type { TaskRow } from "../src/tasks/ledger";
import { integrityBaseOf } from "../src/tasks/pr-land-task";
import { discordBinding, GUILD, makeHome, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { FakeGh } from "./helpers/fake-gh";
import { git, makeRepo } from "./helpers/git-fixtures";
import { CHANNEL, commitFiles, initRepoOf, landElsewhere, passed, SLUG, THREAD } from "./helpers/task-pr-harness";
import { useTempDirs } from "./helpers/tracked-temp-dir";

/**
 * What a fake ssh-omp worker host answers to the `bash -lc <script>` worker calls (status, prompt, close, ...) and the
 * health check, by what the script does; they never reach a shell. `undefined`: not a worker call.
 */
function workerCall(
	words: string[],
	stdin: string | undefined,
): { kind: string; stdin: string | undefined; result: RunProcessResult } | undefined {
	if (words[0] !== "bash" || words[1] !== "-lc") return undefined;
	const script = words[2] ?? "";
	const reply = (kind: string, stdout: string) => ({ kind, stdin, result: { code: 0, stdout, timedOut: false } });
	if (script.includes("PROFILE") && script.includes("--version")) {
		const asked = /RAW='([^']*)'/.exec(script)?.[1] ?? "";
		return reply("health", `OMP /bin/omp\nVER omp/1\nSDRUN ok\nCWD ${asked}\nPROFILE skip\n`);
	}
	if (!script.includes("jabbu-w-")) return undefined;
	if (script.includes("0000-start.txt")) return reply("start", "");
	if (script.includes("QUEUED")) return reply("prompt", "QUEUED\n");
	if (script.includes("reset-failed")) return reply("close", "inactive\n");
	if (script.includes("SIGINT")) return reply("interrupt", "inactive\n");
	if (script.includes("HAS_SESS")) return reply("status", "inactive\nyes\n\n");
	if (script.includes("echo YES")) return reply("exists", "YES\n");
	if (script.includes('printf "STATE')) return reply("read", "STATE inactive\nSESS-PATH \n");
	throw new Error(`unclassified worker script: ${script}`);
}

describe("task-pr-land-remote", () => {
	const tempDir = useTempDirs();

	// A reached [TASK] on a `dispatchHosts` host lands through a PR when `lanes.land[<local repo>].remotes[<host>]` names its
	// repository: the real daemon, real git in temp directories (the host's repository is
	// a second clone with the task's worktree), a local bare repository as GitHub's copy, a fake `gh` and an ssh that runs the
	// remote command line in a local shell. Nothing here reaches a network.

	const HOST = "h1";
	const SSH_TARGET = "fakehost";
	const SSH_HEAD = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", SSH_TARGET];
	const unquote = (word: string): string => (word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word);
	/** Remote verbs that change a worktree or its repository: the core never runs them on a host before the merge. */
	const WRITES = ["merge", "rebase", "commit", "checkout", "reset", "add", "push", "cherry-pick", "stash", "worktree"];

	interface RemoteCall {
		words: string[];
		code: number | null;
		stdout: string;
	}

	type LandEntry = LaneLandRepoConfig;
	type Judge = (row: TaskRow, options?: { integrityBase?: string }) => Promise<TaskEvaluation>;

	class RemoteWorld {
		readonly home: TestHome;
		readonly transport = new WaitingDiscordTransport();
		readonly fake: FakeGh;
		/** Remote command lines the fake ssh ran (the ssh-omp worker calls apart), with their answers. */
		readonly remote: RemoteCall[] = [];
		/** The ssh-omp worker calls: the ssh head and the text sent on stdin (the prompt of a `prompt`/`start`). */
		readonly workers: { kind: string; ssh: string[]; stdin: string | undefined }[] = [];
		/** `ssh:`, `git:` and `judge` in the order they happened. */
		readonly events: string[] = [];
		readonly addresses: [string, string][] = [];
		readonly crashes: PrLandCrashPoint[] = [];
		readonly gitCalls: string[][] = [];
		readonly leakInputs: Parameters<typeof checkLeaks>[0][] = [];
		readonly judgeCalls: { row: TaskRow; options: { integrityBase?: string } | undefined }[] = [];
		/** The judgement of the re-judge; `undefined` = the real one (the documents read over ssh). */
		judge: Judge | undefined = async () => passed();
		/** A hook run at each crash point, besides recording it (a test's way to break the world mid-landing). */
		onCrash: ((point: PrLandCrashPoint) => void) | undefined;
		daemon!: Daemon;
		readonly clock = { now: () => this.#base + this.#offset };
		readonly #sessions = new FakeSessionStore();
		readonly #base = Date.now();
		readonly #path = process.env.PATH;
		readonly #env: Record<string, string>;
		#offset = 0;

		private constructor(
			readonly root: string,
			readonly repo: string,
			readonly bare: string,
			readonly hostRepo: string,
			readonly records: string,
		) {
			this.home = makeHome("jabbu-task-pr-remote-home-");
			this.fake = new FakeGh({ slug: SLUG, bare });
			this.transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
			this.transport.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD });
			const gitconfig = join(root, "gitconfig");
			writeFileSync(gitconfig, "[init]\n\tdefaultBranch = main\n");
			this.#env = {
				PATH: join(root, "bin") + (this.#path === undefined ? "" : `:${this.#path}`),
				HOME: root,
				GIT_CONFIG_GLOBAL: gitconfig,
				GIT_CONFIG_NOSYSTEM: "1",
				LC_ALL: "C.UTF-8",
			};
		}

		/** `entry`: the repository's `lanes.land` entry (default: pr with the host's repository as `remotes[h1]`). */
		static async start(entry?: (hostRepo: string) => LandEntry): Promise<RemoteWorld> {
			const root = realpathSync(tempDir("jabbu-task-pr-remote-"));
			const { bare, repo, records } = initRepoOf(root);
			// The host's own clone of the repository: the task's worktree and branch live here.
			git(root, "clone", "-q", bare, "hostrepo");
			const hostRepo = join(root, "hostrepo");
			// The sweep's own reads of a remote task (`taskHostOf`) run the real `ssh` from PATH: this one logs the call and runs the command line locally.
			mkdirSync(join(root, "bin"));
			const guard = join(root, "bin", "ssh");
			writeFileSync(
				guard,
				`#!/bin/sh\necho "$@" >> ${join(root, "path-ssh.log")}\nwhile [ "$1" != "--" ]; do shift; done\nshift 2\nexec sh -c "$*"\n`,
			);
			chmodSync(guard, 0o755);
			const world = new RemoteWorld(root, repo, bare, hostRepo, records);
			process.env.PATH = world.#env.PATH ?? "";
			await world.#boot(entry?.(hostRepo) ?? { mode: "pr", remotes: { [HOST]: hostRepo } });
			return world;
		}

		/** The fake ssh: the remote words run in a local shell (as ssh's remote shell would); the ssh-omp worker calls are answered by `workerCall`. */
		#hostRun(): ProcessRunner {
			return async (cmd, opts) => {
				if (cmd[0] !== "ssh") return { code: 0, stdout: "{}", timedOut: false };
				expect(cmd.slice(0, 7)).toEqual(SSH_HEAD);
				const words = cmd.slice(7).map(unquote);
				const worker = workerCall(words, opts?.stdin);
				if (worker !== undefined) {
					this.workers.push({ kind: worker.kind, ssh: cmd.slice(0, 7), stdin: worker.stdin });
					return worker.result;
				}
				const line = cmd.slice(7).join(" ");
				if (words.at(-1) === "2>&1") words.pop();
				this.events.push(`ssh:${words.join(" ")}`);
				const done = Bun.spawnSync(["sh", "-c", line], { cwd: this.root, env: this.#env });
				const result = { code: done.exitCode, stdout: done.stdout.toString(), stderr: done.stderr.toString() };
				this.remote.push({ words, code: result.code, stdout: result.stdout });
				return { ...result, timedOut: false };
			};
		}

		async #boot(entry: LandEntry): Promise<void> {
			const gitSeam: GitRunner = async (args) => {
				this.gitCalls.push(args);
				return defaultGit(args);
			};
			const tools: PrTools = {
				...this.fake.tools,
				git: (argv, opts) => {
					this.events.push(`git:${argv.join(" ")}`);
					return this.fake.tools.git(argv, opts);
				},
			};
			const gitleaks = join(this.root, "gitleaks");
			writeFileSync(gitleaks, "#!/bin/sh\nexit 0\n");
			chmodSync(gitleaks, 0o755);
			this.daemon = testDaemon({
				config: {
					...this.home.config,
					recordsRepo: this.records,
					dispatchHosts: { [HOST]: { ssh: SSH_TARGET, workDir: this.root } },
					lanes: { land: { [this.repo]: entry } },
				},
				channels: [discordBinding(this.transport)],
				log: createLogger({ sink: () => {}, clock: this.clock, redact }),
				clock: this.clock,
				taskSweepMs: 0,
				hostRun: this.#hostRun(),
				driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: this.#sessions }),
				taskLand: (row, deps) =>
					landTask(row, {
						...deps,
						git: gitSeam,
						judge: (task, options) => {
							this.events.push("judge");
							this.judgeCalls.push({ row: task, options });
							return this.judge === undefined ? deps.judge(task, options) : this.judge(task, options);
						},
					}),
				prLand: {
					tools,
					seams: {
						git: gitSeam,
						// The host's repository is a local path here.
						address: (ssh, repo) => {
							this.addresses.push([ssh, repo]);
							return repo;
						},
						gitleaks,
						checkLeaks: (input) => {
							this.leakInputs.push(input);
							return checkLeaks(input);
						},
						crash: (point) => {
							this.crashes.push(point);
							this.onCrash?.(point);
						},
					},
				},
			});
			await this.daemon.start();
		}

		advance(ms: number): void {
			this.#offset += ms;
		}

		/** A reached [TASK] on the host: its worktree and branch in the host's repository, docs under the records repository. */
		seed(options: { commits?: (worktree: string) => void; acceptance?: string[]; status?: "working" | "review" } = {}) {
			const tasks = this.daemon.store.tasks;
			const registered = tasks.register({
				title: "로그 회전",
				risk: "L2",
				originKey: `discord/ch/${CHANNEL}/t/${THREAD}`,
				threadRef: `${CHANNEL}:${THREAD}`,
				host: HOST,
				repo: this.hostRepo,
				acceptance: acceptanceItems(options.acceptance ?? ["하나", "둘"]),
				recordsRoot: this.records,
				runtime: "ssh-omp",
			});
			const { worktree, branch, taskId } = registered;
			git(this.hostRepo, "worktree", "add", "-q", "-b", branch, worktree, "main");
			tasks.setBaseSha(taskId, git(worktree, "rev-parse", "HEAD"));
			if (options.commits === undefined) this.commit(worktree, ["a.txt"]);
			else options.commits(worktree);
			mkdirSync(docsDirOf(registered), { recursive: true });
			if ((options.status ?? "review") === "review") tasks.transition(taskId, "review", "bot");
			return { row: tasks.require(taskId), sha: git(worktree, "rev-parse", "HEAD") };
		}

		commit(dir: string, files: string[], content?: string): string {
			return commitFiles(dir, files, content);
		}

		/** Someone else lands `files` on the remote base branch. */
		moveBaseAhead(files: string[], content?: string): string {
			return landElsewhere(this.root, this.bare, files, content);
		}

		/** The worker's next move: a new commit on the same branch and the task reaches review again. */
		workerFixes(row: TaskRow, file: string): string {
			const sha = this.commit(row.worktree, [file]);
			this.daemon.store.tasks.transition(row.taskId, "review", "bot");
			return sha;
		}

		row(taskId: string): TaskRow {
			return this.daemon.store.tasks.require(taskId);
		}

		record(taskId: string) {
			return this.row(taskId).land;
		}

		async poll(ms = 60_001): Promise<void> {
			this.advance(ms);
			await this.daemon.sweepTasks();
		}

		/** `머지해` inbound rows (a handed-off merge turn). */
		mergeInbounds() {
			return this.daemon.store.listInbound().filter((row) => row.textRef.trim().startsWith("머지해"));
		}

		/** The resume prompts the worker took for a PR landing sent back to it. */
		prompts() {
			return this.workers.filter(
				(call) => call.kind === "prompt" && (call.stdin ?? "").includes("PR 반영을 마치지 못했습니다"),
			);
		}

		/** Every ssh command of the core that is not a worker call, as words. */
		remoteWords(): string[][] {
			return this.remote.map((call) => call.words);
		}

		/** The command lines the sweep's own `ssh` (from PATH) ran. */
		pathSshLines(): string[] {
			const log = join(this.root, "path-ssh.log");
			return existsSync(log)
				? readFileSync(log, "utf8")
						.split("\n")
						.filter((line) => line !== "")
				: [];
		}

		async close(): Promise<void> {
			if (this.#path === undefined) delete process.env.PATH;
			else process.env.PATH = this.#path;
			await this.daemon.stop();
			this.home.remove();
			for (const entry of this.fake.bodyDirs) rmSync(entry, { recursive: true, force: true });
			rmSync(this.root, { recursive: true, force: true });
		}
	}

	const worlds: RemoteWorld[] = [];

	afterEach(async () => {
		for (const world of worlds.splice(0)) {
			await world.close();
		}
	});

	async function start(entry?: (hostRepo: string) => LandEntry): Promise<RemoteWorld> {
		const world = await RemoteWorld.start(entry);
		worlds.push(world);
		return world;
	}

	const pushes = (w: RemoteWorld) => w.fake.callsOf("git", "push");
	const ghCalls = (w: RemoteWorld) => w.fake.calls.filter((call) => call.program === "gh");
	const tempRef = (row: TaskRow) => `refs/jabbu/task/${row.taskId}`;
	/** The core's own fetch of the task branch (the `--` form), not the base branch's. */
	const branchFetches = (w: RemoteWorld) => w.fake.callsOf("git", "fetch").filter((call) => call.argv.includes("--"));

	/** No ssh command of the core changes a worktree or the repository there. */
	function expectNoRemoteWrites(w: RemoteWorld): void {
		for (const words of [...w.remoteWords(), ...w.pathSshLines().map((line) => line.split(" "))])
			expect(words.filter((word) => WRITES.includes(word))).toEqual([]);
	}

	/** Opens the remote task's PR by auto-merge; the PR is open afterwards. */
	async function open(w: RemoteWorld, options: Parameters<RemoteWorld["seed"]>[0] = {}) {
		const seeded = w.seed(options);
		expect(await w.daemon.autoLand(seeded.row)).toMatchObject({ state: "pr-open" });
		return seeded;
	}

	/** The three documents of a finished task whose one acceptance item is proven by commit `sha`. */
	function writeDocs(w: RemoteWorld, row: TaskRow, sha: string): void {
		const meta = {
			taskId: row.taskId,
			hostLabel: HOST,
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

	describe("원격 AC-11: handoff 대신 원격 PR 착지", () => {
		test("원격 AC-11(b): remotes[host]가 row.repo와 맞고 mode가 pr이면 fetch → PR을 시작하고 '머지해' 인바운드는 0이다", async () => {
			const w = await start();
			const { row } = w.seed();
			expect(await w.daemon.autoLand(row)).toMatchObject({ state: "pr-open" });
			expect(branchFetches(w)).toHaveLength(1);
			expect(w.fake.callsOf("gh", "pr", "create")).toHaveLength(1);
			expect(w.mergeInbounds()).toHaveLength(0);
			expect(w.daemon.store.listInbound()).toHaveLength(0);
			expect(w.record(row.taskId)).toMatchObject({ mode: "pr", state: "active", requestedBy: "auto" });
			expect(w.row(row.taskId).status).toBe("review");
		});

		test("원격 AC-11(c): mode가 ff인 매핑이면 '원격 호스트' handoff 없이 로컬 클론에서 ff 머지·push하고 원격 worktree를 정리한다(AC-2)", async () => {
			const w = await start((hostRepo) => ({ mode: "ff", remotes: { [HOST]: hostRepo } }));
			const { row, sha } = w.seed({ acceptance: ["하나"] });
			writeDocs(w, row, sha);
			expect(await w.daemon.autoLand(row)).toMatchObject({ state: "landed", baseBranch: "main", sha });
			expect(git(w.repo, "rev-parse", "main")).toBe(sha);
			expect(git(w.bare, "rev-parse", "main")).toBe(sha);
			expect(w.mergeInbounds()).toHaveLength(0);
			expect(ghCalls(w)).toHaveLength(0);
			expect(existsSync(row.worktree)).toBe(false);
			expect(w.row(row.taskId).status).toBe("done");
		});

		const cases: [string, (hostRepo: string) => LandEntry][] = [
			["remotes 없음", () => ({ mode: "pr" })],
			["remotes가 다른 경로", () => ({ mode: "pr", remotes: { [HOST]: "/somewhere/else" } })],
		];
		for (const [name, entry] of cases) {
			test(`원격 AC-11(a): ${name}이면 handoff이고 원격 호스트 사유이며 fetch·push·gh는 0회다`, async () => {
				const w = await start(entry);
				const { row } = w.seed();
				const outcome = await w.daemon.autoLand(row);
				expect(outcome).toMatchObject({ state: "handoff", reason: expect.stringContaining(`원격 호스트(${HOST})`) });
				expect(branchFetches(w)).toHaveLength(0);
				expect(w.fake.callsOf("git", "fetch")).toHaveLength(0);
				expect(pushes(w)).toHaveLength(0);
				expect(ghCalls(w)).toHaveLength(0);
				expect(w.remote).toHaveLength(0);
				expect(w.record(row.taskId)).toBeNull();
				// The model turn's "머지해" is what a handoff means.
				expect(w.mergeInbounds()).toHaveLength(1);
			});
		}
	});

	describe("원격 fetch: 임시 ref로 가져와 재판정하고 그 sha로 PR을 연다", () => {
		test("원격 fetch: headOf(깨끗함) → `fetch -- <주소> +refs/heads/<branch>:refs/jabbu/task/<id>` → 원격 재판정 → headOf 재확인 순서로 돌고 로컬 저장소에 임시 ref가 생긴다", async () => {
			const w = await start();
			const { row, sha } = w.seed();
			expect(w.fake.callsOf("git", "fetch")).toHaveLength(0);
			expect(await w.daemon.autoLand(row)).toMatchObject({ state: "pr-open" });
			const fetches = branchFetches(w);
			expect(fetches).toHaveLength(1);
			expect(fetches[0]?.argv.slice(-4)).toEqual([
				"fetch",
				"--",
				w.hostRepo,
				`+refs/heads/${row.branch}:${tempRef(row)}`,
			]);
			expect(fetches[0]?.argv).toContain(`core.sshCommand=ssh -o BatchMode=yes -o ConnectTimeout=8`);
			expect(w.addresses[0]).toEqual([SSH_TARGET, w.hostRepo]);
			expect(git(w.repo, "rev-parse", tempRef(row))).toBe(sha);

			const at = (match: (event: string) => boolean, from = 0) => {
				const index = w.events.findIndex((event, i) => i >= from && match(event));
				expect(index).toBeGreaterThanOrEqual(0);
				return index;
			};
			// headOf reads HEAD and the tree in one `status --porcelain=v2 --branch` (or `rev-parse HEAD` then status).
			const headOf = (e: string) =>
				e.startsWith("ssh:git -C") && (e.endsWith(" rev-parse HEAD") || e.includes(" status --porcelain=v2 --branch "));
			const headRead = at(headOf);
			const status = at((e) => e.includes("status --porcelain"), headRead);
			const fetched = at(
				(e) => e.startsWith("git:") && e.includes(`+refs/heads/${row.branch}:${tempRef(row)}`),
				status,
			);
			const judged = at((e) => e === "judge", fetched);
			const reread = at(headOf, judged);
			const pushed = at((e) => e.startsWith("git:") && e.includes(" push "), reread);
			expect(headRead).toBeLessThan(fetched);
			expect(reread).toBeLessThan(pushed);
		});

		test("원격 fetch: 원격 재판정은 host=row.host로 돌고 integrityBase는 로컬 저장소의 merge-base, row.baseSha는 그대로다", async () => {
			const w = await start();
			const { row, sha } = w.seed();
			const ahead = w.moveBaseAhead(["elsewhere.txt"]);
			// The base moved on but the branch is not built on it: the gate sends the worker back, after the re-judgement.
			expect(await w.daemon.autoLand(row)).toMatchObject({ state: "rework" });
			expect(w.judgeCalls).toHaveLength(1);
			const call = w.judgeCalls[0];
			expect(call?.row.host).toBe(HOST);
			expect(call?.row.baseSha).toBe(row.baseSha);
			expect(call?.options?.integrityBase).toBe(git(w.repo, "merge-base", "refs/remotes/origin/main", sha));
			expect(call?.options?.integrityBase).toBe(row.baseSha ?? "");
			expect(call?.options?.integrityBase).not.toBe(ahead);
			expect(w.row(row.taskId).baseSha).toBe(row.baseSha ?? "");
		});

		test("원격 fetch: origin에 직접 push(force·+refs 없음, 포크 0회)하고 로컬 task 브랜치 없이 PR이 임시 ref의 sha로 열린다", async () => {
			const w = await start();
			const { row, sha } = await open(w);
			expect(git(w.repo, "branch", "--list", row.branch)).toBe("");
			expect(git(w.repo, "rev-parse", tempRef(row))).toBe(sha);
			const pushed = pushes(w);
			expect(pushed).toHaveLength(1);
			expect(pushed[0]?.argv.slice(-3)).toEqual(["push", "origin", `${sha}:refs/heads/${row.branch}`]);
			expect(pushed[0]?.argv.some((arg) => arg.includes("force") || arg.startsWith("+") || arg === "-f")).toBe(false);
			expect(git(w.bare, "rev-parse", `refs/heads/${row.branch}`)).toBe(sha);
			expect(w.fake.callsOf("gh", "fork")).toHaveLength(0);
			expect(w.fake.callsOf("gh", "repo")).toHaveLength(0);
			expect(w.fake.callsOf("gh", "pr", "create")).toHaveLength(1);
			expect(w.record(row.taskId)).toMatchObject({
				mode: "pr",
				state: "active",
				sha,
				baseBranch: "main",
				prLand: { number: 1, step: "pr-created", pushedSha: sha },
			});
		});

		/** The landing stopped before anything left: the task stays in review, nothing was pushed, `gh` never ran. */
		async function expectStopped(w: RemoteWorld, row: TaskRow, reason: string): Promise<void> {
			const outcome = await w.daemon.autoLand(row);
			expect(outcome).toMatchObject({ state: "blocked", reason: expect.stringContaining(reason) });
			expect(pushes(w)).toHaveLength(0);
			expect(ghCalls(w)).toHaveLength(0);
			expect(w.leakInputs).toHaveLength(0);
			expect(w.row(row.taskId).status).toBe("review");
			expect(w.mergeInbounds()).toHaveLength(0);
		}

		test("원격 fetch: 가져온 sha가 headOf.sha와 다르면(HEAD가 브랜치 끝이 아님) push·gh 0회로 blocked이고 재판정은 돌지 않는다", async () => {
			const w = await start();
			const { row } = w.seed({
				commits: (wt) => {
					w.commit(wt, ["a.txt"]);
					w.commit(wt, ["b.txt"]);
				},
			});
			// The worktree sits one commit behind its branch, clean: HEAD ≠ what the fetch brings.
			git(row.worktree, "checkout", "-q", "--detach", "HEAD~1");
			await expectStopped(w, row, "브랜치 끝이 아님");
			expect(branchFetches(w)).toHaveLength(1);
			expect(w.judgeCalls).toHaveLength(0);
		});

		test("원격 fetch: fetch 뒤에 멈추면(HEAD 어긋남) 임시 ref도 지워진다", async () => {
			const w = await start();
			const { row } = w.seed({
				commits: (wt) => {
					w.commit(wt, ["a.txt"]);
					w.commit(wt, ["b.txt"]);
				},
			});
			git(row.worktree, "checkout", "-q", "--detach", "HEAD~1");
			await expectStopped(w, row, "브랜치 끝이 아님");
			expect(git(w.repo, "for-each-ref", "refs/jabbu")).toBe("");
		});

		test("원격 fetch: 착지가 던지면(게이트 뒤 원격이 사라짐) 첫 오류에도 임시 ref가 지워진다", async () => {
			const w = await start();
			const { row } = w.seed();
			// The gate passed and the fetch brought the branch in; the remote then disappears, so `ls-remote` in
			// `pushBranch` throws and `#land`'s catch calls `#failed` with the first error (count 1 < 3).
			w.onCrash = (point) => {
				if (point === "leak-passed") rmSync(w.bare, { recursive: true, force: true });
			};
			const outcome = await w.daemon.autoLand(row);
			expect(outcome).toMatchObject({ state: "blocked", reason: expect.stringContaining("반영 오류") });
			expect(git(w.repo, "for-each-ref", "refs/jabbu")).toBe("");
		});

		test("원격 fetch: 재판정 중 원격 HEAD가 움직이면 push·gh 0회로 blocked", async () => {
			const w = await start();
			const { row } = w.seed();
			w.judge = async () => {
				w.commit(row.worktree, ["moved.txt"]);
				return passed();
			};
			await expectStopped(w, row, "검증 뒤 브랜치가 움직임");
			expect(w.judgeCalls).toHaveLength(1);
		});

		test("원격 fetch: 게이트가 반송으로 끝나면 임시 ref도 지워진다", async () => {
			const w = await start();
			const { row } = w.seed();
			w.moveBaseAhead(["elsewhere.txt"]);
			expect(await w.daemon.autoLand(row)).toMatchObject({ state: "rework" });
			expect(git(w.repo, "for-each-ref", "refs/jabbu")).toBe("");
		});

		test("원격 fetch: 원격 worktree가 dirty면 fetch 전에 blocked", async () => {
			const w = await start();
			const { row } = w.seed();
			writeFileSync(join(row.worktree, "wip.txt"), "wip\n");
			await expectStopped(w, row, "커밋 안 된 변경");
			expect(w.fake.callsOf("git", "fetch")).toHaveLength(0);
			expect(w.judgeCalls).toHaveLength(0);
		});
	});

	describe("원격 반송: CI 빨강·base 앞섬은 원격 워커로, 코어는 원격 worktree를 쓰지 않는다", () => {
		/** Opens the PR and turns its CI red (`test` and `lint` fail). */
		async function red(w: RemoteWorld) {
			const seeded = await open(w);
			const sha = w.record(seeded.row.taskId)?.sha ?? "";
			w.fake.setCi(sha, "failure", ["test", "lint"]);
			await w.poll();
			return { ...seeded, sha };
		}

		test("원격 반송: CI 빨강은 resumeTask(host=row.host)로 ssh-omp 워커 프롬프트가 되고, TASK는 working, '머지해'는 0회다", async () => {
			const w = await start();
			const { row } = await red(w);
			expect(w.row(row.taskId).status).toBe("working");
			expect(w.record(row.taskId)).toMatchObject({ mode: "pr", state: "rework", prLand: { number: 1, bounces: 1 } });
			expect(w.record(row.taskId)?.prLand.step).toBeUndefined();
			const sent = w.prompts();
			expect(sent).toHaveLength(1);
			expect(sent[0]?.ssh).toEqual(SSH_HEAD);
			expect(sent[0]?.stdin).toContain(`같은 브랜치 \`${row.branch}\``);
			expect(w.mergeInbounds()).toHaveLength(0);
			expect(w.daemon.store.listInbound()).toHaveLength(0);
			expectNoRemoteWrites(w);
			expect(w.fake.callsOf("gh", "merge")).toHaveLength(0);
		});

		test("원격 반송: base 앞섬도 같은 길로 워커에 반송되고 코어는 원격 worktree에 merge·rebase를 하지 않는다", async () => {
			const w = await start();
			const { row, sha } = w.seed();
			w.moveBaseAhead(["elsewhere.txt"]);
			const outcome = await w.daemon.autoLand(row);
			expect(outcome).toMatchObject({ state: "rework", reason: expect.stringContaining("앞서") });
			const all = [...w.gitCalls, ...w.fake.calls.map((call) => call.argv), ...w.remoteWords()];
			expect(all.some((argv) => argv.includes("rebase"))).toBe(false);
			expect(all.some((argv) => argv.includes("merge") && argv.includes("origin/main"))).toBe(false);
			expectNoRemoteWrites(w);
			expect(git(row.worktree, "rev-parse", "HEAD")).toBe(sha);
			expect(git(row.worktree, "status", "--porcelain")).toBe("");
			expect(pushes(w)).toHaveLength(0);
			expect(ghCalls(w)).toHaveLength(0);
			expect(w.row(row.taskId).status).toBe("working");
			expect(w.record(row.taskId)).toMatchObject({ state: "rework", reason: expect.stringContaining("앞서") });
			const sent = w.prompts();
			expect(sent).toHaveLength(1);
			expect(sent[0]?.ssh).toEqual(SSH_HEAD);
			expect(sent[0]?.stdin).toContain("git merge origin/main");
			expect(w.mergeInbounds()).toHaveLength(0);
			expect(w.daemon.store.listInbound()).toHaveLength(0);
		});

		test("원격 반송: 스위퍼는 rework 레코드를 폴링·재개하지 않는다", async () => {
			const w = await start();
			const { row } = await red(w);
			const gh = ghCalls(w).length;
			const sent = w.prompts().length;
			for (let tick = 0; tick < 3; tick++) await w.poll();
			expect(ghCalls(w)).toHaveLength(gh);
			expect(w.prompts()).toHaveLength(sent);
			expect(w.record(row.taskId)?.state).toBe("rework");
		});

		test("원격 반송: 새 커밋으로 다시 도달하면 다시 fetch하고, pushedSha와 다르면 step을 비워 게이트부터 돌며 낡은 sha로 머지하지 않는다", async () => {
			const w = await start();
			const { row, sha: old } = await red(w);
			const record = w.record(row.taskId);
			if (record === null) throw new Error("no record");
			w.daemon.store.tasks.setLand(row.taskId, { ...record, baseBranch: "stale-base" });
			const fetched = branchFetches(w).length;
			const checked = w.leakInputs.length;
			const fresh = w.workerFixes(w.row(row.taskId), "b.txt");
			w.crashes.length = 0;
			expect(await w.daemon.autoLand(w.row(row.taskId))).toMatchObject({ state: "pr-open" });
			expect(branchFetches(w)).toHaveLength(fetched + 1);
			expect(git(w.repo, "rev-parse", tempRef(row))).toBe(fresh);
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
			expect(git(w.bare, "rev-parse", `refs/heads/${row.branch}`)).toBe(fresh);
			// The old commit's green CI does not merge the new one.
			w.fake.setCi(old, "success");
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

	describe("원격 merge-base: 워커가 base를 merge한 뒤 무결성 diff의 기준", () => {
		const TODO_FILE = "base-side.ts";

		/** The base branch's own commit (an unfinished-work marker line in a code file) and the task branch with it merged in by its remote worker. */
		function mergedTask(w: RemoteWorld) {
			const { row, sha } = w.seed({ acceptance: ["하나"] });
			writeDocs(w, row, sha);
			const baseSide = w.moveBaseAhead([TODO_FILE], "// TODO base side\nexport const x = 1;\n");
			git(w.hostRepo, "fetch", "-q", "origin", "main");
			git(row.worktree, "merge", "-q", "--no-edit", "origin/main");
			return { row, feature: sha, baseSide, tip: git(row.worktree, "rev-parse", "HEAD") };
		}

		const prConfig = (w: RemoteWorld) => ({
			lanes: { land: { [w.repo]: { mode: "pr" as const, remotes: { [HOST]: w.hostRepo } } } },
			recordsRepo: w.records,
			dispatchHosts: { [HOST]: { ssh: SSH_TARGET } },
		});
		const env = (w: RemoteWorld) => ({
			config: prConfig(w),
			run: undefined,
			tools: w.fake.tools,
			git: defaultGit,
			address: (_ssh: string, repo: string) => repo,
		});

		test("원격 merge-base: 재판정의 branchDiff 기준은 merge-base sha이고 base 쪽 파일은 diff에 없으며 증거 해시는 not_on_branch가 아니다", async () => {
			const w = await start();
			const { row, feature, baseSide, tip } = mergedTask(w);
			const original = row.baseSha;
			w.judge = undefined;
			expect(await w.daemon.autoLand(row)).toMatchObject({ state: "pr-open" });
			expect(baseSide).toBe(git(w.repo, "merge-base", "refs/remotes/origin/main", tip));
			expect(baseSide).not.toBe(original);
			expect(w.judgeCalls).toHaveLength(1);
			expect(w.judgeCalls[0]?.options?.integrityBase).toBe(baseSide);
			expect(w.judgeCalls[0]?.row.baseSha).toBe(original);

			const diffs = w.remote.filter((call) => call.words.includes("diff"));
			expect(diffs).toHaveLength(1);
			expect(diffs[0]?.words).toContain(`${baseSide}..${row.branch}`);
			expect(diffs[0]?.words.join(" ")).not.toContain(`${original}..`);
			expect(diffs[0]?.stdout).not.toContain(TODO_FILE);
			expect(diffs[0]?.stdout).not.toContain("TODO");
			// The evidence is still measured from the row's own base: the commit before the merge is on the branch.
			const ancestors = w.remote.filter((call) => call.words.includes("--is-ancestor"));
			const asked = (older: string, newer: string) =>
				ancestors.find((call) => call.words.at(-2) === older && call.words.at(-1)?.startsWith(newer.slice(0, 9)));
			expect(asked(original ?? "", feature)?.code).toBe(0);
			expect(ancestors.some((call) => call.code === 1)).toBe(false);
			expect(w.row(row.taskId).baseSha).toBe(original);
			expect(w.record(row.taskId)).toMatchObject({ state: "active", sha: tip });
		});

		test("원격 merge-base: merge가 없는 브랜치와 baseSha의 후손이 아닌 브랜치는 기준을 바꾸지 않는다", async () => {
			const w = await start();
			const { row } = w.seed();
			w.moveBaseAhead([TODO_FILE]);
			expect(await remoteIntegrityBase(env(w), row)).toBeUndefined();
			const merged = mergedTask(w);
			expect(await remoteIntegrityBase(env(w), merged.row)).toBe(merged.baseSide);
			const orphan = git(w.repo, "commit-tree", "-m", "unrelated", "HEAD^{tree}");
			w.daemon.store.tasks.setBaseSha(merged.row.taskId, orphan);
			expect(await remoteIntegrityBase(env(w), w.row(merged.row.taskId))).toBeUndefined();
		});

		test("원격 merge-base: integrityBase 탐침은 임시 ref를 남기지 않는다", async () => {
			const w = await start();
			const merged = mergedTask(w);
			expect(await remoteIntegrityBase(env(w), merged.row)).toBe(merged.baseSide);
			expect(git(w.repo, "for-each-ref", "refs/jabbu")).toBe("");
		});

		test("원격 merge-base: fetch는 됐는데 rev-parse가 실패해도 임시 ref를 남기지 않는다 (r70 F6)", async () => {
			const w = await start();
			const merged = mergedTask(w);
			// The fetch lands the temp ref, then its rev-parse reads nothing back: the probe fails, and the ref
			// it already wrote must still be dropped instead of pinning the fetched objects against gc.
			const failingRevParse: GitRunner = async (args) =>
				args.includes("rev-parse") && args.some((arg) => arg.startsWith("refs/jabbu/task/"))
					? { code: 0, stdout: "", stderr: "" }
					: defaultGit(args);
			expect(await remoteIntegrityBase({ ...env(w), git: failingRevParse }, merged.row)).toBeUndefined();
			expect(git(w.repo, "for-each-ref", "refs/jabbu")).toBe("");
		});

		test("원격 merge-base: problems가 남은 판정에서는 지연 함수를 부르지 않아 fetch가 0회이고, 없으면 한 번 부른다", async () => {
			const w = await start();
			const { row, feature, baseSide } = mergedTask(w);
			const ops = createTaskHostOps({
				sshTarget: SSH_TARGET,
				run: async (cmd) => {
					const words = cmd.slice(7).map(unquote);
					const done = Bun.spawnSync(["sh", "-c", cmd.slice(7).join(" ")], {
						env: { PATH: process.env.PATH ?? "", HOME: w.root },
					});
					w.remote.push({ words, code: done.exitCode, stdout: done.stdout.toString() });
					return {
						code: done.exitCode,
						stdout: done.stdout.toString(),
						stderr: done.stderr.toString(),
						timedOut: false,
					};
				},
			});
			let lazyCalls = 0;
			const lazy = async () => {
				lazyCalls += 1;
				return integrityBaseOf(prConfig(w), row, w.fake.tools, (_ssh, repo) => repo);
			};
			writeFileSync(join(row.docsDir, "outcome.md"), "");
			const failing = await evaluateTask(row, ops, memoryTaskChecks(), undefined, lazy);
			expect(failing.ok && failing.judgement.problems.length).toBeGreaterThan(0);
			expect(lazyCalls).toBe(0);
			expect(w.fake.callsOf("git", "fetch")).toHaveLength(0);
			writeDocs(w, row, feature);
			const evaluation = await evaluateTask(row, ops, memoryTaskChecks(), undefined, lazy);
			expect(evaluation.ok && evaluation.judgement.problems).toEqual([]);
			expect(lazyCalls).toBe(1);
			expect(w.fake.callsOf("git", "fetch").length).toBeGreaterThan(0);
			expect(w.remote.some((call) => call.words.includes(`${baseSide}..${row.branch}`))).toBe(true);
		});
	});
});

describe("task-pr-land-remote-recovery", () => {
	// AC-11e / AC-19(원격): a [TASK] on a `dispatchHosts` host that landed through a PR is cleaned up in a fixed order
	// (local base ff → local temporary ref → host worktree and branch → host base branch → done, worker closed), a cleanup
	// that cannot be done never takes the landing back, and a process that dies anywhere after `synced` was saved is
	// finished by the next daemon's sweep tick without a second PR or merge.
	// The host is a second non-bare clone on this machine; "ssh" is a fake runner that runs the remote command line in a
	// local shell, so every git command of the cleanup is real.

	const SLUG = "acme/widgets";
	const GITHUB_URL = `https://github.com/${SLUG}.git`;
	const CHANNEL = "111111111111111111";
	const THREAD = "222222222222222222";
	const SSH_TARGET = "wsl-ssh";
	const HOST = "wsl";

	/** The process death: a distinct error so a test can tell it from a real failure. */
	class Died extends Error {
		constructor(readonly label: string) {
			super(`process died at ${label}`);
		}
	}

	/** Where a test's process dies (once): a landing step's crash point, right after a host command, right before a local git command. */
	type Death =
		| { at: "seam"; point: PrLandCrashPoint }
		| { at: "ssh-after"; label: string; match: (words: string[]) => boolean }
		| { at: "git-before"; label: string; match: (args: string[]) => boolean };

	/** The remote side of an ssh call: the words after `ssh -o … -- <target>`, quotes taken off (the trailing `2>&1` stays bare). */
	const unquote = (word: string): string =>
		word.startsWith("'") && word.endsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word;

	const has = (words: readonly string[], ...needle: string[]) => needle.every((word) => words.includes(word));

	let scratch: string[];
	let repos: string[];
	let homes: TestHome[];
	let daemons: Daemon[];
	let savedPath: string | undefined;

	beforeEach(() => {
		scratch = [];
		repos = [];
		homes = [];
		daemons = [];
		// A real `ssh` must never run in this file: the first one on PATH refuses.
		const bin = realpathSync(mkdtempSync(join(tmpdir(), "jabbu-no-ssh-")));
		scratch.push(bin);
		writeFileSync(join(bin, "ssh"), "#!/bin/sh\necho 'ssh disabled in tests' >&2\nexit 255\n");
		chmodSync(join(bin, "ssh"), 0o755);
		savedPath = process.env.PATH;
		process.env.PATH = `${bin}${delimiter}${savedPath ?? ""}`;
	});

	afterEach(async () => {
		process.env.PATH = savedPath;
		for (const daemon of daemons) await daemon.stop();
		for (const home of homes) home.remove();
		for (const dir of [...scratch, ...repos]) rmSync(dir, { recursive: true, force: true });
	});

	function tempDir(prefix: string): string {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
		scratch.push(dir);
		return dir;
	}

	const clockState = { skew: 0 };
	const clock = { now: () => Date.now() + clockState.skew };

	interface World {
		home: TestHome;
		/** The bot's own clone (`lanes.land` key). */
		local: string;
		/** The host's repository (`remotes.wsl`, the task row's `repo`). */
		remote: string;
		bare: string;
		fake: FakeGh;
		taskId: string;
		worktree: string;
		branch: string;
		agent: string;
		sha: string;
		/** Every observable step in the order it happened: local git ff/ref deletion, host commands, worker calls. */
		events: string[];
		deaths: string[];
		/** The thread posts the bot made, as text. */
		posts: () => string[];
		/** Replies to a host command instead of running it (`undefined`: run it). */
		sshReply: { value: ((words: string[]) => RunProcessResult | undefined) | undefined };
		judged: { calls: number };
		start: (death?: Death) => Promise<Daemon>;
	}

	/** The bot's clone, the host's clone, one reached [TASK] on the host's repository, a fake GitHub (bare repository + fake `gh`). */
	async function build(): Promise<World> {
		clockState.skew = 0;
		const home = makeHome("jabbu-remote-recovery-");
		homes.push(home);
		const root = tempDir("jabbu-remote-world-");
		// The bare repository's name ends in `.git`: the core refuses an origin that may be a live checkout.
		const bare = join(root, "origin.git");
		mkdirSync(bare);
		git(bare, "init", "-q", "--bare");
		const local = makeRepo(repos, "jabbu-remote-local-");
		git(local, "remote", "add", "origin", GITHUB_URL);
		git(local, "config", `url.${bare}.insteadOf`, GITHUB_URL);
		git(local, "push", "-q", "origin", "main");
		git(root, "clone", "-q", bare, "remote");
		const remote = join(root, "remote");
		// The host's origin answers with the GitHub address (a `url.<bare>.insteadOf` would be expanded by `remote get-url`);
		// the fake ssh applies that rewrite to the host's `fetch` only.
		git(remote, "remote", "set-url", "origin", GITHUB_URL);
		const records = makeRepo(repos, "jabbu-remote-records-");
		mkdirSync(join(records, "release"));
		writeFileSync(join(records, "release", "denylist.txt"), "# none\nplanted-owner-marker-7310\n");
		const gitleaks = join(tempDir("jabbu-remote-gitleaks-"), "gitleaks");
		writeFileSync(gitleaks, "#!/bin/sh\nexit 0\n");
		chmodSync(gitleaks, 0o755);

		const fake = new FakeGh({ slug: SLUG, bare });
		const sessions = new FakeSessionStore();
		const events: string[] = [];
		const deaths: string[] = [];
		const judged = { calls: 0 };
		const sshReply: World["sshReply"] = { value: undefined };
		const transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		transport.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD });

		const config = {
			...home.config,
			recordsRepo: records,
			dispatchHosts: { [HOST]: { ssh: SSH_TARGET, workDir: root } },
			lanes: { land: { [local]: { mode: "pr" as const, remotes: { [HOST]: remote } } } },
		};

		const start = async (death?: Death): Promise<Daemon> => {
			const die = (label: string) => {
				if (deaths.length > 0) return;
				deaths.push(label);
				throw new Died(label);
			};
			const gitSeam: GitRunner = async (args) => {
				if (args.includes("--ff-only") || has(args, "update-ref", "-d")) events.push(`git ${args.join(" ")}`);
				if (death?.at === "git-before" && death.match(args)) die(death.label);
				return defaultGit(args);
			};
			const hostRun: ProcessRunner = async (cmd, opts) => {
				if (cmd[0] !== "ssh") return { code: 0, stdout: "{}", timedOut: false };
				const words = cmd.slice(7).map(unquote);
				const worker = workerCall(words, opts?.stdin);
				if (worker !== undefined) {
					events.push(`worker ${worker.kind}`);
					return worker.result;
				}
				events.push(`ssh ${words.slice(0, -1).join(" ")}`);
				const replied = sshReply.value?.(words);
				if (replied !== undefined) return replied;
				const env: Record<string, string> = { ...dispatchEnv(process.env), GIT_CONFIG_GLOBAL: "/dev/null" };
				if (words.includes("fetch")) {
					env.GIT_CONFIG_COUNT = "1";
					env.GIT_CONFIG_KEY_0 = `url.${bare}.insteadOf`;
					env.GIT_CONFIG_VALUE_0 = GITHUB_URL;
				}
				const child = Bun.spawn(["sh", "-c", cmd.slice(7).join(" ")], { stdout: "pipe", stderr: "pipe", env });
				const [stdout, stderr, code] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				if (death?.at === "ssh-after" && death.match(words)) die(death.label);
				return { code, stdout, stderr, timedOut: false };
			};
			const daemon = testDaemon({
				config,
				channels: [discordBinding(transport)],
				clock,
				log: createLogger({ sink: () => undefined, clock, redact }),
				taskSweepMs: 0,
				gateSweepMs: 0,
				hostRun,
				driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
				// The re-judgement is counted: a recovery must never run it.
				taskLand: (row, deps) =>
					landTask(row, {
						...deps,
						git: gitSeam,
						judge: async () => {
							judged.calls += 1;
							return {
								ok: true,
								judgement: { problems: [], integrityWarnings: [] } as Partial<TaskJudgement> as TaskJudgement,
							};
						},
					}),
				prLand: {
					tools: fake.tools,
					seams: {
						git: gitSeam,
						address: (_ssh, repo) => repo,
						checkLeaks,
						gitleaks,
						crash: (point) => {
							if (death?.at === "seam" && death.point === point) die(point);
						},
					},
				},
			});
			daemons.push(daemon);
			await daemon.start();
			return daemon;
		};

		const first = await start();
		const row = first.store.tasks.register({
			title: "원격 로그 회전",
			risk: "L2",
			originKey: `discord/ch/${CHANNEL}/t/${THREAD}`,
			threadRef: `${CHANNEL}:${THREAD}`,
			host: HOST,
			repo: remote,
			acceptance: acceptanceItems(["하나", "둘"]),
			runtime: "ssh-omp",
		});
		// The worker's side: a worktree on the host with one commit on the task branch.
		git(remote, "worktree", "add", "-q", "-b", row.branch, row.worktree, "main");
		writeFileSync(join(row.worktree, "a.txt"), "a\n");
		git(row.worktree, "add", "--", "a.txt");
		git(row.worktree, "commit", "-q", "-m", "add a.txt");
		const sha = git(row.worktree, "rev-parse", "HEAD");
		first.store.tasks.setBaseSha(row.taskId, git(remote, "rev-parse", "main"));
		first.store.tasks.transition(row.taskId, "review", "bot");
		fake.setCi(sha, "success");
		scratch.push(row.worktree);
		await first.stop();
		daemons.splice(daemons.indexOf(first), 1);
		return {
			home,
			local,
			remote,
			bare,
			fake,
			taskId: row.taskId,
			worktree: row.worktree,
			branch: row.branch,
			agent: row.agent,
			sha,
			events,
			deaths,
			posts: () =>
				transport.calls.flatMap((call) =>
					call.method === "createMessage" ? [JSON.stringify(call.embeds ?? call.content ?? "")] : [],
				),
			sshReply,
			judged,
			start,
		};
	}

	/** Ticks the sweep with the clock past the poll interval each time, until `done` or the bound. */
	async function sweepUntil(daemon: Daemon, done: () => boolean, max = 8): Promise<number> {
		for (let ticks = 1; ticks <= max; ticks++) {
			clockState.skew += PR_LAND_POLL_MS * 2;
			await daemon.sweepTasks();
			if (done()) return ticks;
		}
		return max;
	}

	/** The landing call, then sweep ticks until the task is `done` (or `max` ticks). */
	async function landToEnd(w: World, daemon: Daemon, max = 8): Promise<void> {
		const row = daemon.store.tasks.require(w.taskId);
		expect(await daemon.autoLand(row)).toMatchObject({ state: "pr-open" });
		const ticks = await sweepUntil(daemon, () => daemon.store.tasks.require(w.taskId).status === "done", max);
		expect(ticks).toBeLessThan(max);
	}

	const indexOfEvent = (w: World, pattern: RegExp): number => w.events.findIndex((event) => pattern.test(event));

	/** The host repository is `done` with its worktree and branch gone and its base branch on GitHub's. */
	function expectCleanHost(w: World): void {
		expect(existsSync(w.worktree)).toBe(false);
		expect(git(w.remote, "branch", "--list", w.branch)).toBe("");
		expect(git(w.remote, "worktree", "list", "--porcelain")).not.toContain(w.worktree);
		expect(git(w.remote, "rev-parse", "main")).toBe(git(w.bare, "rev-parse", "main"));
		expect(existsSync(join(w.remote, "a.txt"))).toBe(true);
		expect(git(w.local, "for-each-ref", "refs/jabbu")).toBe("");
	}

	describe("AC-11e 원격 정리의 순서와 결과", () => {
		test("원격 정리 순서: 로컬 base ff → 로컬 임시 ref 삭제 → 원격 worktree·branch 제거 → 원격 base ff → 워커 닫기, 끝은 done", async () => {
			const w = await build();
			const daemon = await w.start();
			const baseBefore = git(w.bare, "rev-parse", "main");
			await landToEnd(w, daemon);

			const order = [
				indexOfEvent(w, /^git -C \S+ merge --ff-only origin\/main$/),
				indexOfEvent(w, /^git -C \S+ update-ref -d refs\/jabbu\/task\/T-/),
				indexOfEvent(w, /^ssh git -C \S+ worktree remove --force /),
				indexOfEvent(w, /^ssh git -C \S+ branch -D task\/T-/),
				indexOfEvent(w, /^ssh git -C \S+ remote get-url origin$/),
				indexOfEvent(w, /^ssh git -C \S+ fetch origin main$/),
				indexOfEvent(w, /^ssh git -C \S+ merge --ff-only origin\/main$/),
				indexOfEvent(w, /^worker close$/),
			];
			expect(order.every((index) => index >= 0)).toBe(true);
			expect(order).toEqual([...order].sort((a, b) => a - b));
			expect(new Set(order).size).toBe(order.length);

			const row = daemon.store.tasks.require(w.taskId);
			expect(row.status).toBe("done");
			expect(daemon.store.tasks.history(w.taskId).at(-1)).toMatchObject({ toStatus: "done", actor: "core-land" });
			expect(git(w.bare, "rev-list", "--count", `${baseBefore}..main`)).toBe("1");
			expect(git(w.local, "rev-parse", "main")).toBe(git(w.bare, "rev-parse", "main"));
			expectCleanHost(w);
			// Nothing was left to tell: the landing note carries no cleanup line.
			expect(w.posts().join("\n")).not.toContain("merged-not-synced");
			expect(w.posts().join("\n")).not.toContain("정리 필요");
			expect(w.fake.callsOf("gh", "pr", "create")).toHaveLength(1);
			expect(w.fake.callsOf("gh", "pr", "merge")).toHaveLength(1);
			expect(daemon.store.listInbound()).toHaveLength(0);
		});

		test("원격 정리: 원격 base 체크아웃이 더러우면 merged-not-synced 메모만 남기고 base를 옮기지 않으며 머지·착지·done은 유지된다", async () => {
			const w = await build();
			const daemon = await w.start();
			const remoteBefore = git(w.remote, "rev-parse", "main");
			writeFileSync(join(w.remote, "wip.txt"), "wip\n");
			await landToEnd(w, daemon);

			expect(daemon.store.tasks.require(w.taskId).status).toBe("done");
			const shown = w.posts().join("\n");
			expect(shown).toContain("merged-not-synced: 원격 wsl");
			expect(shown).toContain("미커밋 변경 1건");
			expect(git(w.remote, "rev-parse", "main")).toBe(remoteBefore);
			expect(git(w.remote, "rev-parse", "main")).not.toBe(git(w.bare, "rev-parse", "main"));
			expect(indexOfEvent(w, /^ssh git -C \S+ merge --ff-only /)).toBe(-1);
			// The merge stands and the worktree and branch are gone all the same.
			expect(w.fake.prs.filter((pr) => pr.state === "MERGED")).toHaveLength(1);
			expect(existsSync(w.worktree)).toBe(false);
			expect(git(w.remote, "branch", "--list", w.branch)).toBe("");
			expect(existsSync(join(w.remote, "wip.txt"))).toBe(true);
			expect(indexOfEvent(w, /^worker close$/)).toBeGreaterThan(-1);
		});

		test("원격 정리: 원격 origin이 다른 저장소(다른 slug)면 fetch도 ff도 하지 않고 메모만 남기며 착지는 done", async () => {
			const w = await build();
			const daemon = await w.start();
			git(w.remote, "remote", "set-url", "origin", "https://github.com/other/thing.git");
			const remoteBefore = git(w.remote, "rev-parse", "main");
			await landToEnd(w, daemon);

			expect(daemon.store.tasks.require(w.taskId).status).toBe("done");
			const shown = w.posts().join("\n");
			expect(shown).toContain("merged-not-synced: 원격 wsl");
			expect(shown).toContain("other/thing");
			expect(shown).toContain("acme/widgets가 아님");
			expect(git(w.remote, "rev-parse", "main")).toBe(remoteBefore);
			expect(indexOfEvent(w, /^ssh git -C \S+ fetch origin main$/)).toBe(-1);
			expect(indexOfEvent(w, /^ssh git -C \S+ merge --ff-only /)).toBe(-1);
			expect(existsSync(w.worktree)).toBe(false);
			expect(w.fake.prs.filter((pr) => pr.state === "MERGED")).toHaveLength(1);
		});

		test("원격 정리 실패: worktree가 잠겨 제거가 실패해도 cleanup 문구에만 남고 착지는 landed·done이며 base 갱신은 계속된다", async () => {
			const w = await build();
			const daemon = await w.start();
			git(w.remote, "worktree", "lock", "--reason", "worker busy", w.worktree);
			await landToEnd(w, daemon);

			expect(daemon.store.tasks.require(w.taskId).status).toBe("done");
			const shown = w.posts().join("\n");
			expect(shown).toContain("원격 wsl 정리 필요");
			expect(shown).toContain("worktree 제거 실패");
			expect(shown).toContain("손으로: git -C");
			// The two removals are both tried, and the base branch is still brought up to date after them.
			expect(indexOfEvent(w, /^ssh git -C \S+ branch -D /)).toBeGreaterThan(-1);
			expect(git(w.remote, "rev-parse", "main")).toBe(git(w.bare, "rev-parse", "main"));
			expect(existsSync(w.worktree)).toBe(true);
			expect(w.fake.prs.filter((pr) => pr.state === "MERGED")).toHaveLength(1);
			expect(indexOfEvent(w, /^worker close$/)).toBeGreaterThan(-1);
		});

		test("원격 정리 실패: 머지 뒤 ssh가 255(호스트 불가)여도 cleanup 문구에만 남고 착지는 done, 로컬 정리는 끝난다", async () => {
			const w = await build();
			const daemon = await w.start();
			w.sshReply.value = () =>
				w.fake.prs.some((pr) => pr.state === "MERGED")
					? {
							code: 255,
							stdout: "",
							stderr: "ssh: connect to host wsl-ssh port 22: Connection refused",
							timedOut: false,
						}
					: undefined;
			await landToEnd(w, daemon);

			expect(daemon.store.tasks.require(w.taskId).status).toBe("done");
			const shown = w.posts().join("\n");
			expect(shown).toContain("원격 호스트에 닿지 못함");
			expect(shown).toContain("원격 wsl 정리 필요");
			expect(shown).toContain("merged-not-synced: 원격 wsl");
			expect(shown).toContain("손으로: git -C");
			expect(w.fake.prs.filter((pr) => pr.state === "MERGED")).toHaveLength(1);
			expect(git(w.local, "rev-parse", "main")).toBe(git(w.bare, "rev-parse", "main"));
			expect(git(w.local, "for-each-ref", "refs/jabbu")).toBe("");
			// Nothing of the host could be touched: the worktree and the old base are still there.
			expect(existsSync(w.worktree)).toBe(true);
			expect(git(w.remote, "rev-parse", "main")).not.toBe(git(w.bare, "rev-parse", "main"));
		});
	});

	describe("AC-11e 복구: synced 저장 뒤 어디서 죽어도 새 데몬의 스위퍼 틱이 멱등하게 끝낸다", () => {
		const POINTS: { moment: string; death: Death }[] = [
			{ moment: "synced 기록 직후, 정리 전", death: { at: "seam", point: "synced" } },
			{
				moment: "로컬 임시 ref 삭제 직전",
				death: { at: "git-before", label: "before-ref-drop", match: (args) => has(args, "update-ref", "-d") },
			},
			{
				moment: "원격 worktree 제거 직후, branch -D 전",
				death: { at: "ssh-after", label: "after-worktree-remove", match: (words) => has(words, "worktree", "remove") },
			},
			{
				moment: "원격 branch -D 직후, base 갱신 전",
				death: { at: "ssh-after", label: "after-branch-delete", match: (words) => has(words, "branch", "-D") },
			},
			{
				moment: "원격 base fetch 직후, ff 전",
				death: { at: "ssh-after", label: "after-base-fetch", match: (words) => has(words, "fetch", "origin", "main") },
			},
			{
				moment: "원격 base ff 직후, done 전",
				death: {
					at: "ssh-after",
					label: "after-remote-ff",
					match: (words) => has(words, "merge", "--ff-only", "origin/main"),
				},
			},
		];

		for (const { moment, death } of POINTS) {
			test(`${moment}: PR·머지 중복 0, 재판정 0, 최종 done`, async () => {
				const w = await build();
				const baseBefore = git(w.bare, "rev-parse", "main");
				const label = death.at === "seam" ? death.point : death.label;

				const doomed = await w.start(death);
				expect(await doomed.autoLand(doomed.store.tasks.require(w.taskId))).toMatchObject({ state: "pr-open" });
				for (let ticks = 0; ticks < 8 && w.deaths.length === 0; ticks++) {
					clockState.skew += PR_LAND_POLL_MS * 2;
					await doomed.sweepTasks();
				}
				expect(w.deaths).toEqual([label]);
				// The merge is on GitHub, the record says `synced` and the task is still in review.
				const record = doomed.store.tasks.require(w.taskId).land;
				expect(record).toMatchObject({ mode: "pr", state: "active" });
				expect(record?.prLand.step).toBe("synced");
				expect(doomed.store.tasks.require(w.taskId).status).toBe("review");
				expect(w.fake.prs.filter((pr) => pr.state === "MERGED")).toHaveLength(1);
				await doomed.stop();
				daemons.splice(daemons.indexOf(doomed), 1);

				// The next process: only the sweep tick.
				const judgedBefore = w.judged.calls;
				const revived = await w.start();
				const ticks = await sweepUntil(revived, () => revived.store.tasks.require(w.taskId).status === "done");
				expect(ticks).toBeLessThan(8);
				expect(revived.store.tasks.require(w.taskId).status).toBe("done");
				expect(revived.store.tasks.history(w.taskId).at(-1)).toMatchObject({ toStatus: "done", actor: "core-land" });
				expect(w.judged.calls).toBe(judgedBefore);
				expect(revived.store.listInbound()).toHaveLength(0);
				expect(w.fake.callsOf("gh", "pr", "create")).toHaveLength(1);
				expect(w.fake.callsOf("gh", "pr", "merge")).toHaveLength(1);
				expect(w.fake.prs).toHaveLength(1);
				expect(git(w.bare, "rev-list", "--count", `${baseBefore}..main`)).toBe("1");
				expect(git(w.local, "rev-parse", "main")).toBe(git(w.bare, "rev-parse", "main"));
				expectCleanHost(w);
				expect(indexOfEvent(w, /^worker close$/)).toBeGreaterThan(-1);
				expect(w.posts().join("\n")).not.toContain("merged-not-synced");
			});
		}
	});

	describe("AC-11e 셸 위험 문자와 인용", () => {
		type Calls = { words: string[]; raw: string[] }[];
		const recorder = (): { run: ProcessRunner; calls: Calls } => {
			const calls: Calls = [];
			const run: ProcessRunner = async (cmd) => {
				calls.push({ words: cmd.slice(7, -1).map(unquote), raw: cmd.slice(7, -1) });
				// The ignored-file listing of a clean worktree is empty; every other call answers with the remote's URL.
				const listing = cmd.some((word) => word.includes("ls-files"));
				return { code: 0, stdout: listing ? "" : `${GITHUB_URL}\n`, timedOut: false };
			};
			return { run, calls };
		};
		const SYNC = {
			host: HOST,
			repo: "/home/u/work/app",
			baseBranch: "main",
			remote: "origin",
			expectedSlug: SLUG,
		};
		const REMOVE = { repo: SYNC.repo, worktree: "/home/u/work/app-t-1", branch: "task/T-20261124-13" };

		test("syncRemoteBase는 baseBranch·remote·repo에 공백·;·$(·..가 있으면 아무것도 돌리지 않고 거절한다", async () => {
			const bad: [string, Partial<typeof SYNC>][] = [
				["baseBranch 공백", { baseBranch: "main branch" }],
				["baseBranch ;", { baseBranch: "main;id" }],
				["baseBranch $(", { baseBranch: "ma$(id)" }],
				["baseBranch ..", { baseBranch: "a..b" }],
				["remote 공백", { remote: "ori gin" }],
				["remote ;", { remote: "origin;id" }],
				["remote $(", { remote: "$(id)" }],
				["remote ..", { remote: "or..gin" }],
				["repo 공백", { repo: "/home/u/my app" }],
				["repo ;", { repo: "/home/u/app;id" }],
				["repo $(", { repo: "/home/u/$(id)" }],
				["repo ..", { repo: "/home/u/../etc" }],
			];
			for (const [, over] of bad) {
				const { run, calls } = recorder();
				const note = await syncRemoteBase(run, SSH_TARGET, { ...SYNC, ...over });
				expect(note).toContain("merged-not-synced");
				expect(note).toContain("거절");
				expect(calls).toHaveLength(0);
			}
		});

		test("removeRemoteWorktree도 repo·worktree·branch의 위험 문자는 거절하고 아무것도 돌리지 않는다", async () => {
			const bad = [
				{ ...REMOVE, repo: "/home/u/my app" },
				{ ...REMOVE, repo: "/home/u/app;id" },
				{ ...REMOVE, worktree: "/home/u/$(id)" },
				{ ...REMOVE, worktree: "/home/u/../x" },
				{ ...REMOVE, branch: "task/a b" },
				{ ...REMOVE, branch: "task/a;id" },
				{ ...REMOVE, branch: "task/$(id)" },
				{ ...REMOVE, branch: "task/../main" },
			];
			for (const input of bad) {
				const { run, calls } = recorder();
				expect(await removeRemoteWorktree(run, SSH_TARGET, input)).toContain("거절");
				expect(calls).toHaveLength(0);
			}
		});

		test("허용된 입력의 모든 원격 인자는 remoteShellQuote로 한 단어씩 인용되어 나간다(두 함수 모두)", async () => {
			const sync = recorder();
			await syncRemoteBase(sync.run, SSH_TARGET, { ...SYNC, baseBranch: "release/1.0", remote: "up-stream.1" });
			const remove = recorder();
			await removeRemoteWorktree(remove.run, SSH_TARGET, REMOVE);
			expect(sync.calls.length).toBeGreaterThan(0);
			expect(remove.calls).toHaveLength(3);
			for (const call of [...sync.calls, ...remove.calls]) {
				expect(call.raw).toEqual(call.words.map(remoteShellQuote));
			}
			expect(sync.calls[0]?.words).toEqual(["git", "-C", SYNC.repo, "remote", "get-url", "up-stream.1"]);
			expect(sync.calls.some((call) => call.words.includes("release/1.0"))).toBe(true);
		});
	});

	describe("AC-11e TaskHostOps.removeWorktree 불변", () => {
		test("원격 정리 함수가 생겨도 TaskHostOps.removeWorktree의 시그니처는 그대로다(타입)", () => {
			expectTypeOf<TaskHostOps["removeWorktree"]>().toEqualTypeOf<
				(input: { repo: string; worktree: string; branch: string }) => Promise<void>
			>();
		});

		test("removeWorktree는 실패한 단계 뒤 남았는지 다시 확인한다: 아무것도 남아 있지 않으면 세 단계를 돌리고 던지지 않는다", async () => {
			const seen: string[][] = [];
			const run: ProcessRunner = async (cmd) => {
				seen.push(cmd.slice(7, -1).map(unquote));
				return { code: 1, stdout: "fatal: nope", timedOut: false };
			};
			const ops = createTaskHostOps({ sshTarget: SSH_TARGET, run });
			const input = { repo: "/home/u/work/app", worktree: "/home/u/work/app-t-1", branch: "task/T-20261124-13" };
			expect(await ops.removeWorktree(input)).toBeUndefined();
			expect(seen).toEqual([
				["chmod", "-R", "u+w", "--", input.worktree],
				["git", "-C", input.repo, "worktree", "remove", "--force", input.worktree],
				["git", "-C", input.repo, "worktree", "list", "--porcelain"],
				["git", "-C", input.repo, "branch", "-D", input.branch],
				["git", "-C", input.repo, "rev-parse", "--verify", "-q", `refs/heads/${input.branch}`],
			]);
		});

		test("removeWorktree는 worktree remove가 실패하고 워크트리가 여전히 목록에 있으면 던진다", async () => {
			const run: ProcessRunner = async (cmd) => {
				if (cmd.some((part) => part.includes("list")))
					return { code: 0, stdout: "worktree /home/u/work/app-t-1\nHEAD eeeeeeee\n\n", timedOut: false };
				return { code: 1, stdout: "fatal: 't-1' is locked", timedOut: false };
			};
			const ops = createTaskHostOps({ sshTarget: SSH_TARGET, run });
			await expect(
				ops.removeWorktree({
					repo: "/home/u/work/app",
					worktree: "/home/u/work/app-t-1",
					branch: "task/T-20261124-13",
				}),
			).rejects.toThrow("/home/u/work/app-t-1 제거 실패");
		});
	});
});

// r46 F1: `remoteWorktree.cleanUp` re-checks `drift` first, like the local twin in `lanes/land.ts`: a host worktree
// that moved since the gate is left for the owner instead of being wiped with `worktree remove --force` + `branch -D`.
// The host is a stubbed ssh: the answers are matched on the joined remote line (`remoteShellQuote` single-quotes
// every argument, so the verbs survive as substrings).

const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const WORKTREE = "/tmp/r46-host/wt";
const REPO = "/tmp/r46-host/repo";
const LOCAL = "/tmp/r46-local";

function row(): TaskRow {
	return {
		taskId: "T-20261203-01",
		title: "r46 F1",
		risk: "L2",
		originKey: "test",
		threadRef: "test",
		host: "h1",
		repo: REPO,
		worktree: WORKTREE,
		branch: "task/T-20261203-01",
		agent: "test",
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
		docsDir: "/tmp/r46-host/docs",
		land: null,
		runtime: "ssh-omp",
	};
}

function mode(): RemoteLandMode {
	return { mode: "pr", localRepo: LOCAL, remoteRepo: REPO, ssh: "fakehost", config: { mode: "pr" } };
}

/** A stub ssh that answers the host's git reads and records any removal attempt. */
function fakeHost(host: { headSha: string; status: string; failHead?: boolean; badHead?: boolean; down?: boolean }): {
	run: ProcessRunner;
	removals: string[];
} {
	const removals: string[] = [];
	const ok = (stdout = ""): RunProcessResult => ({ code: 0, stdout, stderr: "", timedOut: false });
	const run: ProcessRunner = async (argv) => {
		const line = argv.join(" ").replaceAll("'", "");
		// Host down (ssh 255): every remote command fails the way the real ssh does.
		if (host.down === true)
			return {
				code: 255,
				stdout: "",
				stderr: "ssh: connect to host fakehost port 22: Connection refused",
				timedOut: false,
			};
		if (line.includes("worktree remove") || line.includes("branch -D")) {
			removals.push(line);
			return ok();
		}
		if (line.includes("remote get-url")) return ok("https://github.com/o/r\n");
		if (line.includes("fetch")) return ok();
		if (line.includes("worktree list")) return ok();
		// `syncRemoteBase` reads the base branch after the removal: no such ref on the stub host.
		if (line.includes("rev-parse") && line.includes("refs/heads/main")) return { ...ok(), code: 1 };
		// A worktree already gone: its HEAD cannot be read (`git -C` cannot change into the missing dir). The
		// path comes from the command, so a long tmp path clips the failure the same way production does.
		if (host.failHead === true && line.includes("rev-parse") && line.includes("HEAD")) {
			const wt = /-C (\S+) rev-parse/.exec(line)?.[1] ?? WORKTREE;
			return { ...ok(`fatal: cannot change to '${wt}': No such file or directory\n`), code: 1 };
		}
		// A worktree that stands but whose HEAD cannot be read (a corrupt ref): neither down nor gone.
		if (host.badHead === true && line.includes("rev-parse") && line.includes("HEAD"))
			return { ...ok("fatal: bad object HEAD\n"), code: 1 };
		if (line.includes("rev-parse") && line.includes("HEAD")) return ok(`${host.headSha}\n`);
		if (line.includes("status")) return ok(host.status);
		if (line.includes("ls-files")) return ok();
		return ok();
	};
	return { run, removals };
}

function env(host: { headSha: string; status: string; failHead?: boolean; badHead?: boolean; down?: boolean }): {
	env: RemoteLandEnv;
	removals: string[];
} {
	const { run, removals } = fakeHost(host);
	const git: GitRunner = async () => ({ code: 0, stdout: "", stderr: "" });
	const tools: PrTools = {
		git: async () => ({ code: 1, stdout: "", stderr: "unused", timedOut: false }),
		gh: async () => ({ code: 1, stdout: "", stderr: "unused", timedOut: false }),
	};
	return {
		env: { config: { dispatchHosts: { h1: { ssh: "fakehost" } }, recordsRepo: undefined }, run, tools, git },
		removals,
	};
}

describe("r72 F4: remoteWorktree.cleanUp preserves evidence on refusal", () => {
	test("a dirty host worktree collects the draft and does not run beforeCleanup", async () => {
		const { env: e, removals } = env({ headSha: SHA, status: " M a.txt\n" });
		let cleaned = 0;
		let preserved = 0;
		const wt = remoteWorktree(e, row(), mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
			beforeCleanup: async () => {
				cleaned += 1;
			},
			preserveEvidence: async () => {
				preserved += 1;
			},
		});
		const note = await wt.cleanUp();
		expect(note).toContain("지우지 않았습니다");
		expect(removals).toHaveLength(0);
		expect(preserved).toBe(1);
		expect(cleaned).toBe(0);
	});

	test("a moved host HEAD collects the draft", async () => {
		const { env: e, removals } = env({ headSha: OTHER_SHA, status: "" });
		let preserved = 0;
		const wt = remoteWorktree(e, row(), mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
			preserveEvidence: async () => {
				preserved += 1;
			},
		});
		const note = await wt.cleanUp();
		expect(note).toContain("지우지 않았습니다");
		expect(removals).toHaveLength(0);
		expect(preserved).toBe(1);
	});

	test("an unreadable HEAD collects the draft, like the local twin", async () => {
		const { env: e, removals } = env({ headSha: SHA, status: "", badHead: true });
		let cleaned = 0;
		let preserved = 0;
		const wt = remoteWorktree(e, row(), mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
			beforeCleanup: async () => {
				cleaned += 1;
			},
			preserveEvidence: async () => {
				preserved += 1;
			},
		});
		const note = await wt.cleanUp();
		expect(note).toContain("지우지 않았습니다");
		expect(removals).toHaveLength(0);
		expect(preserved).toBe(1);
		expect(cleaned).toBe(0);
	});

	test("a clean host worktree runs beforeCleanup and not preserveEvidence", async () => {
		const { env: e } = env({ headSha: SHA, status: "" });
		let cleaned = 0;
		let preserved = 0;
		const wt = remoteWorktree(e, row(), mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
			beforeCleanup: async () => {
				cleaned += 1;
			},
			preserveEvidence: async () => {
				preserved += 1;
			},
		});
		expect(await wt.cleanUp()).toBeUndefined();
		expect(cleaned).toBe(1);
		expect(preserved).toBe(0);
	});

	test("an unreachable host passes through: no draft collection, beforeCleanup runs", async () => {
		const { env: e } = env({ headSha: SHA, status: "", down: true });
		let cleaned = 0;
		let preserved = 0;
		const wt = remoteWorktree(e, row(), mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
			beforeCleanup: async () => {
				cleaned += 1;
			},
			preserveEvidence: async () => {
				preserved += 1;
			},
		});
		const note = await wt.cleanUp();
		expect(note).toContain("원격 호스트에 닿지 못함");
		expect(cleaned).toBe(1);
		expect(preserved).toBe(0);
	});
});

describe("r46 F1: remoteWorktree.cleanUp re-checks drift", () => {
	test("a dirty host worktree is left alone: note, no removal, beforeCleanup not run", async () => {
		const { env: e, removals } = env({ headSha: SHA, status: " M a.txt\n" });
		let cleaned = 0;
		const wt = remoteWorktree(e, row(), mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
			beforeCleanup: async () => {
				cleaned += 1;
			},
		});
		const note = await wt.cleanUp();
		expect(note).toContain("미커밋 변경");
		expect(note).toContain("지우지 않았습니다");
		expect(removals).toHaveLength(0);
		expect(cleaned).toBe(0);
	});

	test("a moved host HEAD is left alone: note names the HEAD, no removal", async () => {
		const { env: e, removals } = env({ headSha: OTHER_SHA, status: "" });
		const wt = remoteWorktree(e, row(), mode(), { sha: SHA, baseBranch: "main", slug: "o/r" });
		const note = await wt.cleanUp();
		expect(note).toContain(`HEAD(${OTHER_SHA.slice(0, 12)})`);
		expect(note).toContain("지우지 않았습니다");
		expect(removals).toHaveLength(0);
	});

	test("a clean host worktree at the claim is removed and synced: no note", async () => {
		const { env: e, removals } = env({ headSha: SHA, status: "" });
		let cleaned = 0;
		const wt = remoteWorktree(e, row(), mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
			beforeCleanup: async () => {
				cleaned += 1;
			},
		});
		expect(await wt.cleanUp()).toBeUndefined();
		expect(cleaned).toBe(1);
		expect(removals).toHaveLength(2);
		expect(removals[0]).toContain("worktree remove");
		expect(removals[1]).toContain("branch -D");
	});

	test("an unreachable host does not stop the cleanup: the removal reports it in its own note (r67 F2)", async () => {
		const { env: e, removals } = env({ headSha: SHA, status: "", down: true });
		let cleaned = 0;
		const wt = remoteWorktree(e, row(), mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
			beforeCleanup: async () => {
				cleaned += 1;
			},
		});
		const note = await wt.cleanUp();
		expect(note).toContain("원격 호스트에 닿지 못함");
		expect(note).toContain("원격 h1 정리 필요");
		expect(cleaned).toBe(1);
		expect(removals).toHaveLength(0);
	});

	test("a worktree already gone still gets its branch deleted: the removal runs (r67 F2)", async () => {
		const { env: e, removals } = env({ headSha: SHA, status: "", failHead: true });
		const wt = remoteWorktree(e, row(), mode(), { sha: SHA, baseBranch: "main", slug: "o/r" });
		expect(await wt.cleanUp()).toBeUndefined();
		expect(removals).toHaveLength(2);
		expect(removals[1]).toContain("branch -D");
		// A long tmp path clips the HEAD failure in the note to 200 chars (the trailing "No such file or
		// directory" is cut), but the pass-through is classified on the unclipped message, like the recovery
		// fixture's paths.
		const longWorktree = `/tmp/${"a".repeat(150)}/wt`;
		const wt2 = remoteWorktree(e, { ...row(), worktree: longWorktree }, mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
		});
		expect(await wt2.cleanUp()).toBeUndefined();
		expect(removals).toHaveLength(4);
		expect(removals[3]).toContain("branch -D");
	});

	test("a worktree whose HEAD cannot be read is left alone, like the local twin (r67 F2)", async () => {
		const { env: e, removals } = env({ headSha: SHA, status: "", badHead: true });
		let cleaned = 0;
		const wt = remoteWorktree(e, row(), mode(), {
			sha: SHA,
			baseBranch: "main",
			slug: "o/r",
			beforeCleanup: async () => {
				cleaned += 1;
			},
		});
		const note = await wt.cleanUp();
		expect(note).toContain("HEAD를 읽지 못했습니다");
		expect(note).toContain("지우지 않았습니다");
		expect(note).toContain("손으로 지우세요");
		expect(cleaned).toBe(0);
		expect(removals).toHaveLength(0);
	});
});
