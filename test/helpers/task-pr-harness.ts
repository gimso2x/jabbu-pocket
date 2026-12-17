import { setSystemTime } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTaskOrigin, taskOriginKey } from "../../src/core/origin-prefixes";
import type { Daemon } from "../../src/daemon/daemon";
import type { PrLandCrashPoint } from "../../src/lanes/pr-land-steps";
import { defaultGit, type GitRunner } from "../../src/lanes/verify";
import { createLogger } from "../../src/log";
import { redact } from "../../src/redact";
import { checkLeaks } from "../../src/release/leak-check";
import type { TaskJudgement } from "../../src/tasks/checker";
import { acceptanceItems, docsDirOf } from "../../src/tasks/docs";
import type { TaskEvaluation } from "../../src/tasks/evaluate";
import { landTask } from "../../src/tasks/land";
import type { TaskRow } from "../../src/tasks/ledger";
import { discordBinding, GUILD, makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./bot-home";
import { testDaemon } from "./disk";
import { FakeOmpDriver, FakeSessionStore } from "./fake-driver";
import { FakeGh } from "./fake-gh";
import { git } from "./git-fixtures";

/** Own-repository PR landing of a [TASK]: real git in temp dirs, a local bare repository as GitHub's copy, a fake `gh`. */
export const SLUG = "acme/widgets";
export const GITHUB_URL = `https://github.com/${SLUG}.git`;
/** Planted denylist marker (not an owner identifier: the real denylist is never read here). */
export const PLANTED = "planted-owner-marker-7310";
export const CHANNEL = "111111111111111111";
export const THREAD = "222222222222222222";

/** The process death of a crash hook: a distinct error so a test can tell it from a real failure. */
export class Died extends Error {
	constructor(readonly point: PrLandCrashPoint) {
		super(`process died at ${point}`);
	}
}

/** A judgement that lets the tip through. */
export const passed = (over: Partial<TaskJudgement> = {}): TaskEvaluation => ({
	ok: true,
	judgement: { problems: [], integrityWarnings: [], ...over } as Partial<TaskJudgement> as TaskJudgement,
});

/** Commits `files` in `dir` (each with `content`, default its name); returns the new HEAD. */
export function commitFiles(dir: string, files: string[], content?: string, ...config: string[]): string {
	for (const file of files) {
		mkdirSync(join(dir, file, ".."), { recursive: true });
		writeFileSync(join(dir, file), content ?? `${file}\n`);
	}
	git(dir, "add", "--", ...files);
	git(dir, ...config, "commit", "-q", "-m", `add ${files.join(" ")}`);
	return git(dir, "rev-parse", "HEAD");
}

/** Initializes bare `origin.git`, local `repo` (pushed to `main`), and `records` with a planted denylist under `root`. */
export function initRepoOf(root: string): { bare: string; repo: string; records: string; denylistFile: string } {
	const setIdentity = (dir: string) => {
		for (const [key, value] of [
			["user.name", "jabbu fixture"],
			["user.email", "fixture@jabbu.invalid"],
			["commit.gpgsign", "false"],
		] as const)
			git(dir, "config", key, value);
	};
	// The bare repository's name ends in `.git`: the core refuses an origin that may be a live checkout.
	const bare = join(root, "origin.git");
	mkdirSync(bare);
	git(bare, "init", "-q", "--bare", "-b", "main");
	const repo = join(root, "repo");
	mkdirSync(repo);
	git(repo, "init", "-q", "-b", "main");
	setIdentity(repo);
	writeFileSync(join(repo, "README.md"), "hello\n");
	git(repo, "add", "--", "README.md");
	git(repo, "commit", "-q", "-m", "init");
	git(repo, "remote", "add", "origin", GITHUB_URL);
	git(repo, "config", `url.${bare}.insteadOf`, GITHUB_URL);
	git(repo, "push", "-q", "origin", "main");
	git(repo, "fetch", "-q", "origin", "main");
	const records = join(root, "records");
	mkdirSync(join(records, "release"), { recursive: true });
	git(records, "init", "-q", "-b", "main");
	setIdentity(records);
	const denylistFile = join(records, "release", "denylist.txt");
	writeFileSync(denylistFile, `# planted\n${PLANTED}\n`);
	git(records, "add", "--", "release/denylist.txt");
	git(records, "commit", "-q", "-m", "records init");
	return { bare, repo, records, denylistFile };
}

/** Someone else lands `files` on the remote base branch; returns the pushed SHA. */
export function landElsewhere(
	root: string,
	bare: string,
	files: string[] = ["elsewhere.txt"],
	content?: string,
): string {
	const scratch = mkdtempSync(join(root, "other-"));
	git(scratch, "clone", "-q", bare, "w");
	const work = join(scratch, "w");
	for (const [key, value] of [
		["user.name", "someone else"],
		["user.email", "else@jabbu.invalid"],
	] as const)
		git(work, "config", key, value);
	const sha = commitFiles(work, files, content);
	git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
	return sha;
}

export interface SeedOptions {
	/** Commits made in the task worktree after the branch was created (default: one `a.txt`). */
	commits?: (worktree: string) => void;
	acceptance?: string[];
	/** `working` leaves the task for the sweep to reach; default `review`. */
	status?: "working" | "review";
}

/** One running daemon with a pr-mode repository, its fake GitHub and every observation a test needs. */
export class TaskPrWorld {
	readonly home: TestHome;
	readonly transport: WaitingDiscordTransport;
	readonly fake: FakeGh;
	/** Every git call of the core's own landing steps (`deps.git`). */
	readonly gitCalls: string[][] = [];
	readonly leakInputs: Parameters<typeof checkLeaks>[0][] = [];
	readonly crashes: PrLandCrashPoint[] = [];
	/** Every line the daemon logged. */
	readonly logLines: string[] = [];
	readonly judgeCalls: { row: TaskRow; options: { integrityBase?: string } | undefined }[] = [];
	crashAt: PrLandCrashPoint | undefined;
	judge: (row: TaskRow, options?: { integrityBase?: string }) => Promise<TaskEvaluation> = async () => passed();
	daemon!: Daemon;
	#offset = 0;
	#base = Date.now();
	#sessions = new FakeSessionStore();
	#seq = 0n;

	private constructor(
		readonly root: string,
		readonly repo: string,
		readonly bare: string,
		readonly records: string,
		readonly denylistFile: string,
	) {
		this.home = makeHome("jabbu-task-pr-home-");
		this.transport = new WaitingDiscordTransport();
		this.fake = new FakeGh({ slug: SLUG, bare });
		this.transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		this.transport.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD });
	}

	/** Runs before every git call of the core's own landing steps (a test moves the remote base branch at a chosen call). */
	beforeGit: ((args: string[]) => void) | undefined;

	/**
	 * `autoLand`: `taskAutoLand` is on for the pr-mode repository (a `blocked` landing is then retried on a new tip);
	 * `requiredChecks`: the repository's `lanes.land` entry names the PR CI's required checks; `autoMerge`: the entry's
	 * `autoMerge` (`false`: the core leaves the merge to the owner).
	 */
	static async start(
		options: { autoLand?: boolean; requiredChecks?: string[]; autoMerge?: boolean } = {},
	): Promise<TaskPrWorld> {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "jabbu-task-pr-")));
		const { bare, repo, records, denylistFile } = initRepoOf(root);
		const world = new TaskPrWorld(root, repo, bare, records, denylistFile);
		await world.#boot(options.autoLand === true, options.requiredChecks, options.autoMerge);
		return world;
	}

	/** The test clock: starts at the real time and only moves when a test says so. */
	readonly clock = { now: () => this.#base + this.#offset };

	advance(ms: number): void {
		this.#offset += ms;
	}

	async #boot(autoLand: boolean, requiredChecks: string[] | undefined, autoMerge: boolean | undefined): Promise<void> {
		const gitSeam: GitRunner = async (args) => {
			this.gitCalls.push(args);
			this.beforeGit?.(args);
			return defaultGit(args);
		};
		this.daemon = testDaemon({
			config: {
				...this.home.config,
				recordsRepo: this.records,
				lanes: {
					land: {
						[this.repo]: {
							mode: "pr",
							...(requiredChecks === undefined ? {} : { requiredChecks }),
							...(autoMerge === undefined ? {} : { autoMerge }),
						},
					},
				},
				...(autoLand ? { taskAutoLand: { repos: [this.repo] } } : {}),
			},
			channels: [discordBinding(this.transport)],
			log: createLogger({ sink: (line) => this.logLines.push(line), clock: this.clock, redact }),
			clock: this.clock,
			taskSweepMs: 0,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: this.#sessions }),
			taskLand: (row, deps) =>
				landTask(row, {
					...deps,
					git: gitSeam,
					judge: (task, options) => {
						this.judgeCalls.push({ row: task, options });
						return this.judge(task, options);
					},
				}),
			prLand: {
				tools: this.fake.tools,
				seams: {
					git: gitSeam,
					gitleaks: this.#gitleaks(),
					checkLeaks: (input) => {
						this.leakInputs.push(input);
						return checkLeaks(input);
					},
					crash: (point) => {
						this.crashes.push(point);
						if (this.crashAt === point) throw new Died(point);
					},
				},
			},
		});
		await this.daemon.start();
	}

	/** A gitleaks that finds nothing: the leak check itself (git, denylist) is the real one. */
	#gitleaks(): string {
		this.setGitleaks("#!/bin/sh\nexit 0\n");
		return join(this.root, "gitleaks");
	}

	/**
	 * Replaces the gitleaks stub the next landing runs — e.g. one that exits 3 with a canned `gitleaks.json`
	 * report, so the gitleaks leg of the landing leak gate can fire through this harness.
	 */
	setGitleaks(script: string): void {
		const path = join(this.root, "gitleaks");
		writeFileSync(path, script);
		chmodSync(path, 0o755);
	}

	/** A reached local [TASK] in the pr-mode repository: a worktree on `task/<ID>` with its commits, docs under the records repository. */
	seed(options: SeedOptions = {}): { row: TaskRow; sha: string } {
		const tasks = this.daemon.store.tasks;
		const registered = tasks.register({
			title: "로그 회전",
			risk: "L2",
			originKey: `discord/ch/${CHANNEL}/t/${THREAD}`,
			threadRef: `${CHANNEL}:${THREAD}`,
			host: null,
			repo: this.repo,
			acceptance: acceptanceItems(options.acceptance ?? ["하나", "둘"]),
			recordsRoot: this.records,
		});
		const { worktree, branch, taskId } = registered;
		git(this.repo, "worktree", "add", "-q", "-b", branch, worktree, "main");
		tasks.setBaseSha(taskId, git(worktree, "rev-parse", "HEAD"));
		if (options.commits === undefined) this.commit(worktree, ["a.txt"]);
		else options.commits(worktree);
		const docs = docsDirOf(registered);
		mkdirSync(docs, { recursive: true });
		// The worker is alive: a headless task worker exists once its origin does.
		this.daemon.store.ensureOrigin(
			taskOriginKey(registered.agent),
			join(this.root, "worker-sessions", registered.agent),
		);
		if ((options.status ?? "review") === "review") tasks.transition(taskId, "review", "bot");
		return { row: tasks.require(taskId), sha: git(worktree, "rev-parse", "HEAD") };
	}

	/** Commits `files` in `dir` (each with `content`, default its name); returns the new HEAD. */
	commit(dir: string, files: string[], content?: string, ...config: string[]): string {
		return commitFiles(dir, files, content, ...config);
	}

	/** Someone else lands `files` on the remote base branch (the local tracking ref follows at the next fetch). */
	moveBaseAhead(files: string[] = ["elsewhere.txt"], content?: string): string {
		return landElsewhere(this.root, this.bare, files, content);
	}

	row(taskId: string): TaskRow {
		return this.daemon.store.tasks.require(taskId);
	}

	record(taskId: string) {
		return this.row(taskId).land;
	}

	/** The next sweep: past the poll interval, one tick of the task sweeper. */
	async poll(ms = 60_001): Promise<void> {
		this.advance(ms);
		await this.daemon.sweepTasks();
	}

	/** Thread posts (plain text and cards) the bot made, as text. */
	posts(): string[] {
		return this.transport.calls.flatMap((call) =>
			call.method === "createMessage" ? [JSON.stringify(call.embeds ?? call.content ?? "")] : [],
		);
	}

	/** The texts the daemon queued for the tasks' headless workers (resume prompts, reminders), oldest first. */
	workerPrompts(): string[] {
		return this.daemon.store
			.listInbound()
			.filter((row) => isTaskOrigin(row.originKey))
			.map((row) => row.textRef);
	}

	/** Inbound rows of the chat side (no model turn was started for the owner); the workers' own prompts are not these. */
	chatInbounds() {
		return this.daemon.store.listInbound().filter((row) => !isTaskOrigin(row.originKey));
	}

	/** `머지해` inbound rows (a handed-off merge turn). */
	mergeInbounds() {
		return this.daemon.store.listInbound().filter((row) => row.textRef.trim().startsWith("머지해"));
	}

	/** Shifts the real clock the freeze probe reads, so its 2 s cache is stale without waiting. */
	jumpRealClock(): void {
		setSystemTime(new Date(Date.now() + 10_000));
	}

	/** The owner presses the `머지` button of a card in the task thread. */
	async clickMerge(taskId: string): Promise<string> {
		const card = await this.transport.createMessage({ channelId: THREAD, content: "🔍 머지 대기 카드" });
		this.#seq += 1n;
		await this.transport.emitInteraction({
			id: String(800_000_000_000_000_000n + this.#seq),
			application_id: "600000000000000000",
			type: 3,
			token: `token-${this.#seq}`,
			channel_id: THREAD,
			guild_id: GUILD,
			member: { user: { id: OWNER } },
			data: { custom_id: `jabbu:task:merge:${taskId}`, component_type: 2 },
			message: { id: card.id, channel_id: THREAD },
		});
		return card.id;
	}

	async close(): Promise<void> {
		setSystemTime();
		await this.daemon.stop();
		this.home.remove();
		for (const entry of this.fake.bodyDirs) rmSync(entry, { recursive: true, force: true });
		rmSync(this.root, { recursive: true, force: true });
	}
}
