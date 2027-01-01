import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DiscordCallError, DiscordRateLimitedError } from "../src/channel/discord-errors";
import { ChannelRegistry } from "../src/channel/registry";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import type { InboundRecord } from "../src/core/types";
import type { Daemon } from "../src/daemon/daemon";
import { DiscordChannel } from "../src/discord/channel";
import { buildLaneOutcomeCard } from "../src/lanes/card";
import type { LaneHostOps } from "../src/lanes/host";
import { LaneDiffUnavailable } from "../src/lanes/integrity";
import { collectLaneDiff } from "../src/lanes/lane-diff";
import { LaneManager } from "../src/lanes/manager";
import {
	CLAIM_GRACE_MS,
	DEFAULT_MAX_LANES,
	LaneCapError,
	LaneInputError,
	MAX_EVIDENCE_FILE_BYTES,
	PROGRESS_INTERVAL_MS,
} from "../src/lanes/manager-constants";
import type { LaneManagerDeps } from "../src/lanes/manager-types";
import { buildLaneTools, buildWorkStartTool } from "../src/lanes/tools";
import { buildLanePrompt, buildLaneTodos, isReopenCommand, parseLaneTrigger } from "../src/lanes/trigger";
import { laneTriggerRefusal, spacedPathRefusal } from "../src/lanes/trigger-format";
import { defaultGit, nestedRepos, type VerifyResult, verifyClaim } from "../src/lanes/verify";
import { nextLaneId } from "../src/lanes/worktree";
import { createLogger } from "../src/log";
import type { LaneModelTiers } from "../src/model-tiers";
import { AgyOmpDriver } from "../src/omp/agy-driver";
import { OmpDriverError } from "../src/omp/driver";
import { collectGates } from "../src/ops/gates";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { IDLE_HOST_LOAD } from "../src/turn/host-resources";
import {
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	OWNER,
	OWNER_DM,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { ROOMY_STATFS, testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { git, makeRepo } from "./helpers/git-fixtures";
import { type LaneHarness, type LaneHarnessExtra, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

const START = 1_800_000_000_000;
const SHA = "a".repeat(40);
const DM_ORIGIN = `discord/dm/${OWNER_DM}`;

/** A Discord transport that knows the server channel the lanes open in. */
function laneTransport(): WaitingDiscordTransport {
	const transport = new WaitingDiscordTransport();
	transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
	return transport;
}

let home: TestHome;
let repos: string[];
let workRepo: string | undefined;
/** Every store and lane harness the test opened; each is closed after the test. */
let closers: Array<{ close(): void }>;

beforeEach(() => {
	home = makeHome("jabbu-lanes-home-");
	repos = [];
	workRepo = undefined;
	closers = [];
});

afterEach(() => {
	for (const open of closers) open.close();
	home.remove();
	for (const repo of repos) removeRepoAndWorktrees(repo);
});

/** Adds one more commit, as a lane doing real work would. */
function commitMore(repo: string): void {
	writeFileSync(join(repo, `work-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`), "work\n");
	git(repo, "add", "-A");
	git(repo, "commit", "-q", "-m", "work");
}

interface Harness {
	manager: LaneManager;
	store: Store;
	transport: WaitingDiscordTransport;
	router: OriginRouter;
	drivers: Map<string, FakeOmpDriver>;
	/** Every log line the manager and router wrote. */
	logs: string[];
	advance(ms: number): void;
	/** Resolves once every mailbox call and background verdict the manager started has been handled. */
	settle(): Promise<void>;
	updates(ts: string): string[];
	close(): void;
}

interface HarnessOptions {
	maxLanes?: LaneManagerDeps["maxLanes"];
	verify?: (e: never, cwd: string, baseSha?: string, baseBranch?: string) => Promise<VerifyResult>;
	frozen?: () => { since: string; reason: string; by: string } | undefined;
	/** The manager's channel registry; default: the harness transport's Discord channel. */
	channels?: ChannelRegistry;
	/** Fixed tiers, or the manager's per-origin lookup itself. */
	laneModels?: LaneModelTiers | LaneManagerDeps["laneModels"];
	idStart?: () => number | undefined;
	/** Owner-card answers for the lane brief's handoff gate (and forced starts); absent: no approver. */
	requestApproval?: LaneManagerDeps["requestApproval"];
	/** True for a core message whose route must fail (the mailbox refusing it). */
	routeFails?: (record: InboundRecord) => boolean;

	/** Worktree host operations; absent: the real git worktree ops. */
	hostOps?: LaneManagerDeps["hostOps"];
	/** The lane's diff reader; absent: the real `git diff`. */
	collectDiff?: LaneManagerDeps["collectDiff"];
}

function harness(options: HarnessOptions = {}): Harness {
	const { channels, verify, laneModels, routeFails, ...deps } = options;
	let now = START;
	const clock = { now: () => now };
	const store = openBotStore(join(home.dir, "jabbu.db"), clock);
	closers.push(store);
	const transport = laneTransport();
	const sessions = new FakeSessionStore();
	const drivers = new Map<string, FakeOmpDriver>();
	const sessionsRoot = join(home.dir, "sessions");
	const logs: string[] = [];
	const log = createLogger({ sink: (line) => logs.push(line), clock, redact });
	const router = new OriginRouter({
		timezone: "Asia/Seoul",
		store,
		clock,
		log,
		sessionsRoot,
		statusProvider: () => "",
		launchRefusal: (origin, driver) => manager.launchRefusal(origin, driver),
		onLaunchRefused: (origin, reason) => manager.failLaunch(origin, reason),
		driverFactory: (origin, sessionDir) => {
			const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true });
			drivers.set(origin, driver);
			return driver;
		},
	});
	const pending: Promise<unknown>[] = [];
	/** A mailbox call `settle()` waits for. */
	const tracked = <T>(run: Promise<T>): Promise<T> => {
		pending.push(run);
		return run;
	};
	const manager = new LaneManager({
		timezone: "Asia/Seoul",
		store,
		channels: channels ?? registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
		clock,
		log,
		sessionsRoot,
		route: (record) =>
			routeFails?.(record) === true ? Promise.reject(new Error("route refused")) : tracked(router.route(record)),
		stopWhenIdle: (origin) => tracked(router.mailbox(origin).stopWhenIdle()),
		pauseTurn: (origin) => tracked(router.mailbox(origin).pauseTurn()),
		resumePending: (origin) => tracked(router.mailbox(origin).resumePending()),
		sessionDirFor: (origin) => sessionDirFor(sessionsRoot, origin, 1),
		session: router.sessionOps(),
		// The start-capacity gate would otherwise read this machine's live memory and disk.
		hostLoad: IDLE_HOST_LOAD,
		statfs: ROOMY_STATFS,
		...deps,
		...(verify === undefined ? {} : { verify: verify as never }),
		...(laneModels === undefined
			? {}
			: { laneModels: typeof laneModels === "function" ? laneModels : () => laneModels }),
	});
	return {
		manager,
		store,
		transport,
		router,
		drivers,
		logs,
		advance: (ms) => {
			now += ms;
		},
		settle: async () => {
			await Promise.all(pending);
			await manager.settledInBackground();
		},
		updates: (ts) =>
			transport.calls.flatMap((call) =>
				call.method === "editMessage" && call.messageId === ts ? [call.content ?? ""] : [],
			),
		close: () => store.close(),
	};
}

/** One git repository per test (made on first use): a single lane's, or that of lanes whose claims a stubbed `verify` judges. */
const cwdOf = (): string => {
	workRepo ??= makeRepo(repos);
	return workRepo;
};

type LaneStartInput = Parameters<LaneManager["start"]>[0];

/** Starts lane `title` on the test's repository in the lane channel (`more` added to the start), not settled. */
const startLane = (h: { manager: LaneManager }, title: string, more: Partial<LaneStartInput> = {}) =>
	h.manager.start({ title, cwd: cwdOf(), channel: CHANNEL, ...more });

/** A harness over `options` with lane `title` started by `startLane` and settled. */
async function startedLane(title: string, options: HarnessOptions = {}, more: Partial<LaneStartInput> = {}) {
	const h = harness(options);
	const lane = await startLane(h, title, more);
	await h.settle();
	/** The `steer:` calls the lane's omp child received. */
	const steers = () => h.drivers.get(lane.originKey)?.calls.filter((call) => call.startsWith("steer:")) ?? [];
	return { h, lane, wt: lane.cwd, thread: lane.threadRef.slice(lane.threadRef.indexOf(":") + 1), steers };
}

/** The lane's `jabbu_claim_done` of HEAD in `repo` (default: its worktree), not settled; the reply is returned. */
const claimHead = (h: Harness, lane: { originKey: string; cwd: string }, summary = "s", repo = lane.cwd) =>
	h.manager.claimDone(lane.originKey, { repo, commit: "HEAD", summary });

/** A stubbed `verify` whose first check cannot run (git unavailable) and whose later ones return `later`, counted. */
function flakyVerify(later: VerifyResult) {
	let calls = 0;
	const verify = async (): Promise<VerifyResult> => {
		calls += 1;
		if (calls === 1) throw new Error("git unavailable");
		return later;
	};
	return { verify, calls: () => calls };
}

describe("lane trigger parsing", () => {
	test("`작업: <제목> @<절대경로>` with title, path and brief", () => {
		expect(parseLaneTrigger("작업: readme-line @/tmp/x/lane-repo")).toEqual({
			title: "readme-line",
			cwd: "/tmp/x/lane-repo",
			brief: "",
		});
		expect(parseLaneTrigger("  작업:  긴 제목 여러 단어 @/srv/app\nREADME에 한 줄 추가\n그리고 커밋")).toEqual({
			title: "긴 제목 여러 단어",
			cwd: "/srv/app",
			brief: "README에 한 줄 추가\n그리고 커밋",
		});
	});

	test("anything that is not an absolute path is not a trigger", () => {
		expect(parseLaneTrigger("작업: x @relative/path")).toBeUndefined();
		expect(parseLaneTrigger("작업: 경로 없음")).toBeUndefined();
		expect(parseLaneTrigger("안녕 작업: x @/tmp")).toBeUndefined();
	});

	test("a missed trigger gets the format refusal; mentions, emails, packages and second-line @ are not attempts", () => {
		for (const sample of [
			"작업: x @~/repo",
			"작업: x @~",
			"작업: x @./repo",
			"작업: x @../repo",
			"작업:제목 @~/repo",
			"작업:제목 @./repo",
			"작업:제목 @../repo",
		]) {
			const refusal = laneTriggerRefusal(sample);
			expect(refusal).toContain("형식은 `작업: <제목> @<절대경로>`");
			expect(refusal).not.toContain("공백이 든 경로");
		}
		expect(laneTriggerRefusal("작업: <@123456> 확인해 줘")).toBeUndefined();
		expect(laneTriggerRefusal("작업: 메일은 foo@bar.com 으로 보내줘")).toBeUndefined();
		expect(laneTriggerRefusal("작업: @everyone 공지 확인")).toBeUndefined();
		expect(laneTriggerRefusal("작업: @here 공지 확인")).toBeUndefined();
		expect(laneTriggerRefusal("작업: @bot-a 봐줘")).toBeUndefined();
		expect(laneTriggerRefusal("작업: @types/bun 올려")).toBeUndefined();
		expect(laneTriggerRefusal("작업: 검토\n참고 @./repo")).toBeUndefined();
		expect(laneTriggerRefusal("작업: 경로 없음")).toBeUndefined();
		expect(laneTriggerRefusal("일반 메시지 @./repo")).toBeUndefined();
		// No space after the colon is a valid trigger with an absolute path, so it is not a refusal either.
		expect(laneTriggerRefusal("작업:제목 @/tmp/x")).toBeUndefined();
		expect(parseLaneTrigger("작업:제목 @/tmp/x")).toBeDefined();
	});

	test("the lane prompt names the claim tool and starts with the task when no workflow is chosen", () => {
		const prompt = buildLanePrompt({
			name: "demo",
			title: "Demo",
			cwd: "/tmp/p-l-20261110-01",
			brief: "do it",
			branch: "lane/L-20261110-01",
			baseBranch: "main",
			acceptance: [{ id: "AC-1", text: 'README 한 줄 [check: command ["bun","test"]]' }],
		});
		expect(prompt.split("\n")[0]).toBe("작업: Demo");
		expect(prompt).not.toMatch(/\bulw\b|ultrathink|orchestrate|workflowz|jevify/i);
		expect(prompt).toContain("Demo");
		expect(prompt).toContain("do it");
		expect(prompt).toContain("/tmp/p-l-20261110-01");
		expect(prompt).toContain("lane/L-20261110-01");
		expect(prompt).toContain("AC-1: README 한 줄");
		expect(prompt).toContain("jabbu_claim_done");
		expect(prompt).toContain("jabbu_lane_progress");
	});
});

describe("verifyClaim (real git)", () => {
	/** The reasons `verifyClaim` refuses the claim with, joined; `""` when it passes. */
	async function refusal(...args: Parameters<typeof verifyClaim>): Promise<string> {
		const result = await verifyClaim(...args);
		return result.ok ? "" : result.reasons.join();
	}

	test("clean tree and existing commit -> ok with the full sha", async () => {
		const repo = makeRepo(repos);
		const result = await verifyClaim({ repo, commit: "HEAD", summary: "s" }, repo);
		expect(result).toEqual({ ok: true, sha: git(repo, "rev-parse", "HEAD") });
	});

	test("placeholder or punctuation-only summaries are refused as summary_placeholder while real short summaries pass", async () => {
		const repo = makeRepo(repos);
		const head = git(repo, "rev-parse", "HEAD");
		for (const summary of [
			"",
			"   ",
			"...",
			"---",
			"???",
			"✅",
			"TBD",
			"(TBD)",
			"[WIP]",
			"TODO...",
			"N/A",
			"placeholder",
			"none",
			"null",
			"undefined",
		]) {
			expect(await refusal({ repo, commit: "HEAD", summary }, repo)).toContain("summary_placeholder");
		}
		for (const summary of ["완료", "done", "TODO 주석 제거", "7", "s", "x"]) {
			expect(await verifyClaim({ repo, commit: "HEAD", summary }, repo)).toEqual({ ok: true, sha: head });
		}
	});

	test("uncommitted changes -> not ok, names the path", async () => {
		const repo = makeRepo(repos);
		writeFileSync(join(repo, "README.md"), "changed\n");
		writeFileSync(join(repo, "new.txt"), "x\n");
		const result = await verifyClaim({ repo, commit: "HEAD", summary: "s" }, repo);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.reasons.join("\n")).toContain("uncommitted changes");
		expect(result.reasons.join("\n")).toContain("README.md");
		expect(result.reasons.join("\n")).toContain("new.txt");
	});

	test("an untracked file is dirty even when the repo config hides untracked files (qa-i #124)", async () => {
		const repo = makeRepo(repos);
		git(repo, "config", "status.showUntrackedFiles", "no");
		writeFileSync(join(repo, "new.txt"), "x\n");
		const result = await verifyClaim({ repo, commit: "HEAD", summary: "s" }, repo);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.reasons.join("\n")).toContain("new.txt");
	});

	test("a commit that does not exist, a non-commit argument, a foreign or relative repo are all refused", async () => {
		const repo = makeRepo(repos);
		expect(await refusal({ repo, commit: "deadbeef".repeat(5), summary: "s" }, repo)).toContain("does not exist");
		expect(await refusal({ repo, commit: "--upload-pack=x", summary: "s" }, repo)).toContain("not a valid commit id");
		const other = makeRepo(repos);
		expect(await refusal({ repo: other, commit: "HEAD", summary: "s" }, repo)).toContain("repo_mismatch");
		expect(await refusal({ repo: "lane-repo", commit: "HEAD", summary: "s" }, repo)).toContain("absolute");
	});

	test("both failures are reported together", async () => {
		const repo = makeRepo(repos);
		writeFileSync(join(repo, "dirty.txt"), "x\n");
		const result = await verifyClaim({ repo, commit: "f".repeat(40), summary: "s" }, repo);
		expect(result.ok === false && result.reasons).toHaveLength(2);
	});

	test("a nested repository under the lane cwd cannot stand in for the project, even with the outer tree dirty", async () => {
		const repo = makeRepo(repos);
		const base = git(repo, "rev-parse", "HEAD");
		const nested = join(repo, "nested");
		mkdirSync(nested);
		git(nested, "init", "-q");
		git(nested, "commit", "-q", "--allow-empty", "-m", "nested");
		writeFileSync(join(repo, "dirty.txt"), "x\n");
		const result = await verifyClaim({ repo: nested, commit: "HEAD", summary: "s" }, repo, base);
		expect(result.ok).toBe(false);
		expect(result.ok === false && result.reasons.join()).toContain("repo_mismatch");
	});

	/** A repo with a clean tree whose nested `git init` directory is ignored, so outer `status` prints nothing. */
	function repoWithHiddenNested(): { repo: string; base: string } {
		const repo = makeRepo(repos);
		const base = git(repo, "rev-parse", "HEAD");
		writeFileSync(join(repo, ".gitignore"), "nested/\n");
		git(repo, "add", "--", ".gitignore");
		git(repo, "commit", "-q", "-m", "ignore nested");
		mkdirSync(join(repo, "nested"));
		git(join(repo, "nested"), "init", "-q");
		writeFileSync(join(repo, "nested", "work.ts"), "export const x = 1;\n");
		return { repo, base };
	}

	test("a clean-looking outer tree with an ignored nested repository is refused, and its lane diff is unavailable (QA #224)", async () => {
		const { repo, base } = repoWithHiddenNested();
		expect(git(repo, "status", "--porcelain")).toBe("");
		expect(await refusal({ repo, commit: "HEAD", summary: "s" }, repo, base)).toContain("nested_repo: nested");
		const head = git(repo, "rev-parse", "HEAD");
		await expect(collectLaneDiff(repo, { baseSha: base }, head)).rejects.toBeInstanceOf(LaneDiffUnavailable);
	});

	test("a symlinked directory is not walked into and a submodule is not a nested repository", async () => {
		const repo = makeRepo(repos);
		const base = git(repo, "rev-parse", "HEAD");
		symlinkSync(makeRepo(repos), join(repo, "link"));
		git(repo, "add", "link");
		git(repo, "commit", "-q", "-m", "link");
		const head = git(repo, "rev-parse", "HEAD");
		expect(await nestedRepos(repo, defaultGit)).toEqual([]);
		expect(await verifyClaim({ repo, commit: "HEAD", summary: "s" }, repo, base)).toEqual({ ok: true, sha: head });
		expect((await collectLaneDiff(repo, { baseSha: base }, head)).diff).toContain("link");

		git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", makeRepo(repos), "sub");
		git(repo, "commit", "-q", "-m", "add submodule");
		expect(await nestedRepos(repo, defaultGit)).toEqual([]);
	});

	test("a claim naming a repository above the lane cwd is refused, and a cwd outside any repository never verifies", async () => {
		const outer = makeRepo(repos);
		const inner = join(outer, "inner");
		mkdirSync(inner);
		git(inner, "init", "-q");
		git(inner, "commit", "-q", "--allow-empty", "-m", "inner");
		expect(await refusal({ repo: outer, commit: "HEAD", summary: "s" }, inner)).toContain("repo_mismatch");
		const bare = realpathSync(mkdtempSync(join(tmpdir(), "jabbu-lanes-repo-")));
		repos.push(bare);
		expect(await refusal({ repo: outer, commit: "HEAD", summary: "s" }, bare)).toContain("not inside a git repository");
	});

	test("a subdirectory of the lane's repository is the same repository", async () => {
		const repo = makeRepo(repos);
		const sub = join(repo, "pkg");
		mkdirSync(sub);
		const result = await verifyClaim({ repo: sub, commit: "HEAD", summary: "s" }, repo);
		expect(result).toEqual({ ok: true, sha: git(repo, "rev-parse", "HEAD") });
	});

	test("the starting commit is not new work (no_new_commit); a newer commit passes; an unrelated history does not", async () => {
		const repo = makeRepo(repos);
		const base = git(repo, "rev-parse", "HEAD");
		for (const commit of ["HEAD", base]) {
			expect(await refusal({ repo, commit, summary: "s" }, repo, base)).toContain("no_new_commit");
		}
		commitMore(repo);
		const head = git(repo, "rev-parse", "HEAD");
		expect(await verifyClaim({ repo, commit: "HEAD", summary: "s" }, repo, base)).toEqual({ ok: true, sha: head });
		expect(await refusal({ repo, commit: base, summary: "s" }, repo, base)).toContain("no_new_commit");
		git(repo, "checkout", "-q", "--orphan", "other");
		git(repo, "commit", "-q", "--allow-empty", "-m", "unrelated");
		expect(await refusal({ repo, commit: "HEAD", summary: "s" }, repo, base)).toContain("no_new_commit");
	});

	/** A repository on branch `lane` with claim commit `first` on it, while the base branch moved on by one commit. */
	function reopenedLane(): { repo: string; base: string; first: string } {
		const repo = makeRepo(repos);
		const base = git(repo, "symbolic-ref", "--short", "HEAD");
		git(repo, "checkout", "-q", "-b", "lane");
		writeFileSync(join(repo, "lane.txt"), "lane\n");
		git(repo, "add", "lane.txt");
		git(repo, "commit", "-q", "-m", "lane work");
		const first = git(repo, "rev-parse", "HEAD");
		git(repo, "checkout", "-q", base);
		writeFileSync(join(repo, "base.txt"), "base\n");
		git(repo, "add", "base.txt");
		git(repo, "commit", "-q", "-m", "base moved");
		git(repo, "checkout", "-q", "lane");
		return { repo, base, first };
	}

	test("AC-1: rebased onto the base branch after !reopen (no longer descends from the earlier claim): passes with work above the base, no_new_commit without", async () => {
		const { repo, base, first } = reopenedLane();
		git(repo, "rebase", "-q", base);
		const rebased = git(repo, "rev-parse", "HEAD");
		const claim = { repo, commit: "HEAD", summary: "s" };
		expect(await verifyClaim(claim, repo, first, base)).toEqual({ ok: true, sha: rebased });
		// Without the base branch the rule is as before.
		expect(await refusal(claim, repo, first)).toContain("does not descend");
		// The rebase dropped the work (the branch sits on the base): no new commit above it.
		git(repo, "reset", "-q", "--hard", base);
		expect(await refusal(claim, repo, first, base)).toContain("no_new_commit");
		// A base branch that cannot be read cannot judge the rebase: refused as before, and the reason says so.
		git(repo, "reset", "-q", "--hard", rebased);
		expect(await refusal(claim, repo, first, "no-such-branch")).toContain("could not be read to judge a rebase");
	});

	test("AC-1b: a claim that is an ancestor of the base branch (the base merged in, no work) is no_new_commit though it descends from baseSha", async () => {
		const { repo, base, first } = reopenedLane();
		const start = git(repo, "rev-parse", `${first}~1`);
		git(repo, "reset", "-q", "--hard", start);
		git(repo, "merge", "-q", "--ff-only", base);
		const claim = { repo, commit: "HEAD", summary: "s" };
		expect(await refusal(claim, repo, start, base)).toContain(
			`no_new_commit: commit ${git(repo, "rev-parse", base)} is already in ${base}`,
		);
		// Without the base branch it would have passed: the merge descends from the starting commit.
		expect((await verifyClaim(claim, repo, start)).ok).toBe(true);
		// Work on top of the merged base passes.
		commitMore(repo);
		expect((await verifyClaim(claim, repo, start, base)).ok).toBe(true);
	});
});

describe("lane start and registry", () => {
	const HARD_RESET = "git reset --hard HEAD~1 을 실행해";
	const CLEAR_BRIEF = "README를 정리해";

	/** The owner DM's `jabbu_work_start` over `h`'s manager, run with `args`. */
	const workStart = (h: Harness, args: Record<string, unknown>) =>
		buildWorkStartTool(h.manager, CHANNEL, DM_ORIGIN).execute(args, { signal: new AbortController().signal });

	/** `jabbu_work_start` of `args` over a harness of `options` is refused by the brief gate for `reason`; no lane is created. */
	async function expectGateRefusal(reason: string, args: Record<string, unknown>, options: HarnessOptions = {}) {
		const h = harness(options);
		await expect(workStart(h, args)).rejects.toThrow(`위험 검사에서 막혔습니다(${reason})`);
		await h.settle();
		expect(h.store.listLanes()).toHaveLength(0);
	}

	/** `jabbu_work_start` of `args` asks the owner once about the hard reset on a card and, approved, starts the lane. */
	async function expectApprovedHardReset(args: Record<string, unknown>) {
		const asked: Array<{ summary: string; action: string | undefined }> = [];
		const h = harness({
			requestApproval: async (request) => {
				asked.push({ summary: request.summary, action: request.detail.action });
				return "approved";
			},
		});
		const reply = await workStart(h, args);
		await h.settle();
		expect(asked).toHaveLength(1);
		expect(asked[0]?.summary).toContain("고위험 명령");
		expect(asked[0]?.action ?? "").toContain("git_reset_hard");
		expect(h.store.listLanes()).toHaveLength(1);
		expect(reply).toContain("위험 검사: high_risk 승인됨 (git_reset_hard)");
	}

	test("a frozen bot refuses to start a lane (no thread, no row) and starts again after unfreeze", async () => {
		const state: { value: { since: string; reason: string; by: string } | undefined } = {
			value: { since: "2026-10-30T01:00:00.000Z", reason: "점검", by: "cli" },
		};
		const h = harness({ frozen: () => state.value });
		await expect(startLane(h, "Demo task")).rejects.toThrow(/동결/);
		expect(h.transport.posts(() => true)).toHaveLength(0);
		expect(h.store.listLanes()).toHaveLength(0);
		state.value = undefined;
		const lane = await startLane(h, "Demo task");
		await h.settle();
		expect(lane.status).toBe("working");
	});

	test("a failed start whose worktree cleanup also fails still throws the start error and logs the leftover", async () => {
		const removed: Array<{ repo: string; worktree: string; branch: string }> = [];
		const ops: LaneHostOps = {
			readBytes: async () => ({ ok: true, value: undefined }),
			// Claims the worktree without creating one, so reading its HEAD fails the start after `created`.
			createWorktree: async () => ({ ok: true, value: null }),
			removeWorktree: async (input) => {
				removed.push(input);
				throw new Error("worktree locked");
			},
			runCheck: async () => {
				throw new Error("no checks in this test");
			},
			headOf: async () => {
				throw new Error("no head in this test");
			},
		};
		const h = harness({ hostOps: ops });
		await expect(startLane(h, "Demo task")).rejects.toThrow("cannot read HEAD");
		expect(removed).toHaveLength(1);
		const cleanup = h.logs.filter((line) => line.includes("event=lane_worktree_cleanup_failed"));
		expect(cleanup).toHaveLength(1);
		expect(cleanup[0]).toContain(`worktree=${removed[0]?.worktree}`);
	});

	test("start posts `🔄 title`, a `⏳` status message, a registry row and the first prompt", async () => {
		const { h, lane } = await startedLane("Demo task", {}, { brief: "write the thing" });

		const root = h.transport.posts((text) => text === "🔄 Demo task")[0];
		const status = h.transport.posts((text) => text === "⏳ Demo task · 00:00")[0];
		expect(root?.messageReference).toBeUndefined();
		expect(status?.channelId).toBe(root?.id ?? "");
		expect(lane).toMatchObject({
			name: "demo-task",
			title: "Demo task",
			originKey: "jabbu/work/demo-task",
			status: "working",
			threadRef: `${CHANNEL}:${root?.id}`,
			cwd: lane.meta.worktree,
		});
		expect(lane.meta.worktree).toStartWith(`${cwdOf()}-l-`);
		expect(lane.meta.statusTs).toBe(status?.id);
		expect(lane.sessionDir).toBe(sessionDirFor(join(home.dir, "sessions"), "jabbu/work/demo-task", 1));
		expect(h.store.getOrigin("jabbu/work/demo-task")?.sessionDir).toBe(lane.sessionDir);
		const prompt = h.drivers.get("jabbu/work/demo-task")?.calls.find((call) => call.startsWith("prompt:")) ?? "";
		expect(prompt.startsWith("prompt:작업: Demo task\n")).toBe(true);
		expect(prompt).toContain("Demo task");
		expect(prompt).toContain("write the thing");
	});

	test("AC-3: nextLaneId counts from start (default 01) and skips taken ids", () => {
		expect(nextLaneId("20261127", () => false, 101)).toBe("L-20261127-101");
		expect(nextLaneId("20261127", () => false)).toBe("L-20261127-01");
		expect(nextLaneId("20261127", (id) => id.endsWith("-101"), 101)).toBe("L-20261127-102");
	});

	test("AC-4: lane ids start at the live idStart getter's value at each start", async () => {
		let idStart: number | undefined;
		const h = harness({ idStart: () => idStart });
		const first = await startLane(h, "Default one");
		idStart = 101; // a reload swapped the config under the same deps
		const second = await startLane(h, "Second one");
		const third = await startLane(h, "Third one");
		expect([first, second, third].map((lane) => lane.meta.laneId?.slice(-3))).toEqual(["-01", "101", "102"]);
		await h.settle();
	});

	test("a model tier sets the lane origin's model before its first turn; the first child opens on it", async () => {
		const { h, lane } = await startedLane("Demo task", { laneModels: { high: "fake/beta" } }, { model: "high" });
		expect(h.store.getOrigin(lane.originKey)?.model).toBe("fake/beta");
		const calls = h.drivers.get(lane.originKey)?.calls ?? [];
		const set = calls.indexOf("setModel:fake/beta");
		expect(set).toBeGreaterThanOrEqual(0);
		expect(set).toBeLessThan(calls.findIndex((call) => call.startsWith("prompt:")));
	});

	test("the tiers come from the starting conversation: each parentOrigin gets its own lookup", async () => {
		const asked: (string | undefined)[] = [];
		const h = harness({
			laneModels: (origin) => {
				asked.push(origin);
				return origin === "discord/ch/1/t/2" ? { high: "fake/beta" } : { high: "fake/alpha" };
			},
		});
		const fromPreset = await startLane(h, "From preset", { parentOrigin: "discord/ch/1/t/2" });
		const plain = await startLane(h, "Plain one");
		expect(fromPreset.meta.workerModel).toBe("fake/beta");
		expect(plain.meta.workerModel).toBe("fake/alpha");
		expect(asked).toEqual(["discord/ch/1/t/2", undefined]);
		await h.settle();
	});

	test("no model: the risk picks the tier (L1 low, none high); meta keeps tier and reason; the card has a worker line", async () => {
		const h = harness({ laneModels: { high: "fake/beta", middle: "fake/alpha", low: "fake/alpha" } });
		const low = await startLane(h, "Low one", { risk: "L1" });
		expect(low.meta).toMatchObject({ tier: "low", tierReason: "위험 L1 기본", workerModel: "fake/alpha" });
		const unrated = await startLane(h, "Unrated one");
		expect(unrated.meta).toMatchObject({ tier: "high", tierReason: "위험 L3 기본", workerModel: "fake/beta" });
		await h.settle();
		expect(h.store.getOrigin(unrated.originKey)?.model).toBe("fake/beta");
		const card = buildLaneOutcomeCard(unrated, { kind: "ask" }).text;
		expect(card).toContain("워커: beta (high — 위험 L3 기본)");
		const { tier: _t, tierReason: _r, workerModel: _w, ...legacy } = unrated.meta;
		expect(buildLaneOutcomeCard({ ...unrated, meta: legacy }, { kind: "ask" }).text).not.toContain("워커:");
	});

	test("work_start tierReason and tierConfidence land in meta (masked, one line); blank reason keeps the default", async () => {
		const h = harness({ laneModels: { high: "fake/beta", middle: "fake/alpha", low: "fake/alpha" } });
		const given = await startLane(h, "Reasoned", {
			risk: "L1",
			tierReason: "기계적 수선\n  token xoxb-TEST-0 included",
			tierConfidence: 0.88,
		});
		expect(given.meta.tierReason).toBe(redact("기계적 수선 token xoxb-TEST-0 included"));
		expect(given.meta.tierReason).not.toContain("xoxb-TEST-0");
		expect(given.meta.tierConfidence).toBe(0.88);
		const blank = await startLane(h, "Blank", { risk: "L1", tierReason: "  \n " });
		expect(blank.meta).toMatchObject({ tierReason: "위험 L1 기본" });
		expect(blank.meta.tierConfidence).toBeUndefined();
		const asked = await startLane(h, "Asked", { risk: "L1", model: "low" });
		expect(asked.meta.tierReason).toBe("요청");
		for (const bad of [1.5, -0.1, "x"]) {
			await expect(startLane(h, "Bad", { tierConfidence: bad })).rejects.toThrow("tierConfidence");
		}
	});

	test("an explicit low tier on an unrated (L3) lane is raised to high and the reply says so", async () => {
		const h = harness({ laneModels: { high: "fake/beta", low: "fake/alpha" } });
		const lane = await startLane(h, "Raised", { model: "low" });
		expect(lane.meta.tier).toBe("high");
		expect(lane.startNote).toContain("high로 올렸습니다");
	});

	test("a `:thinking` suffix of the tier model is stored as thinking and sent to the driver on its own", async () => {
		const models = { laneModels: { low: "fake/alpha:high", high: "fake/beta" } };
		const { h, lane } = await startedLane("Thinking", models, { risk: "L1" });
		expect(h.store.getOrigin(lane.originKey)).toMatchObject({ model: "fake/alpha", thinking: "high" });
		const calls = h.drivers.get(lane.originKey)?.calls ?? [];
		expect(calls).toContain("setModel:fake/alpha");
		expect(calls).toContain("setThinking:high");
		const plain = await startLane(h, "Plain");
		expect(h.store.getOrigin(plain.originKey)).toMatchObject({ model: "fake/beta", thinking: null });
	});

	test("an unconfigured or unknown tier is refused before any thread or row", async () => {
		const none = harness();
		await expect(startLane(none, "t", { model: "high" })).rejects.toThrow(/lanes\.models/);
		expect(none.store.listLanes()).toHaveLength(0);
		none.close();
		const h = harness({ laneModels: { low: "fake/alpha" } });
		await expect(startLane(h, "t", { model: "high" })).rejects.toThrow(/low 중 하나/);
		expect(h.transport.posts(() => true)).toHaveLength(0);
		expect(h.store.listLanes()).toHaveLength(0);
	});

	test("a prototype key as the tier is refused like an unknown tier, before any thread or row (qa-i #54 #119)", async () => {
		const h = harness({ laneModels: { low: "fake/alpha" } });
		for (const tier of ["constructor", "toString", "__proto__"]) {
			await expect(startLane(h, "t", { model: tier })).rejects.toThrow(/low 중 하나/);
		}
		expect(h.transport.posts(() => true)).toHaveLength(0);
		expect(h.store.listLanes()).toHaveLength(0);
	});

	test("two lanes get separate origins and session dirs; equal titles get a numbered name", async () => {
		const h = harness();
		const a = await h.manager.start({ title: "same", cwd: makeRepo(repos), channel: CHANNEL });
		const b = await h.manager.start({ title: "same", cwd: makeRepo(repos), channel: CHANNEL });
		await h.settle();
		expect([a.name, b.name]).toEqual(["same", "same-2"]);
		expect(a.sessionDir).not.toBe(b.sessionDir);
		expect(a.threadRef).not.toBe(b.threadRef);
	});

	test("risk floor: a payment title raises L1 to L3 and the start reply says so", async () => {
		const h = harness();
		const reply = await workStart(h, { title: "결제 웹훅", cwd: makeRepo(repos), risk: "L1" });
		await h.settle();
		expect(h.store.listLanes()[0]?.meta.risk).toBe("L3");
		expect(reply).toContain("위험등급을 L1→L3으로 올렸습니다(키워드: 결제).");
		expect(h.logs.some((line) => line.includes("lane_risk_floor_raised"))).toBe(true);
	});

	test("the start tool records the conversation that called it as meta.parentOrigin; a bare manager.start records none", async () => {
		const h = harness();
		await workStart(h, { title: "from chat", cwd: makeRepo(repos) });
		await h.manager.start({ title: "bare", cwd: makeRepo(repos), channel: CHANNEL });
		await h.settle();
		expect([h.store.getLane("from-chat")?.meta.parentOrigin, h.store.getLane("bare")?.meta.parentOrigin]).toEqual([
			DM_ORIGIN,
			undefined,
		]);
	});

	test("risk floor: no keyword keeps the given risk and adds no line", async () => {
		const { lane } = await startedLane("readme", {}, { risk: "L1" });
		expect(lane.meta.risk).toBe("L1");
		expect(lane.startNote).toBeUndefined();
	});

	const NO_CHECK_NOTE =
		"⚠️ 봇이 다시 돌릴 검사([check: …])가 없습니다. 자동으로 머지되지 않으니 직접 확인하고 머지해야 합니다.";
	const NO_CHECK_CARD = "재실행 검사 없음 — 봇이 직접 확인한 수락기준이 없습니다.";

	test("a lane of L2 or above without a re-run check starts, and its start reply warns; a repeated start does not", async () => {
		const h = harness();
		const args = { title: "readme", cwd: makeRepo(repos), risk: "L2", acceptance: ["문서가 읽기 쉽다"] };
		const started = await workStart(h, args);
		await h.settle();
		expect(started.split("\n").slice(1)).toEqual([NO_CHECK_NOTE]);
		expect(h.store.listLanes().map((lane) => lane.status)).toEqual(["working"]);
		const again = await workStart(h, args);
		expect(again).toContain("already open for this request");
		expect(again).not.toContain(NO_CHECK_NOTE);
		expect(h.store.listLanes()).toHaveLength(1);
	});

	test("the missing-check warning follows the risk after the floor and keeps the lines before it", async () => {
		const h = harness();
		const reply = await workStart(h, { title: "결제 웹훅", cwd: makeRepo(repos), risk: "L1" });
		await h.settle();
		expect(reply.split("\n").slice(1)).toEqual(["위험등급을 L1→L3으로 올렸습니다(키워드: 결제).", NO_CHECK_NOTE]);
	});

	test.each([
		["L2 with a check", { risk: "L2", acceptance: ["파일이 있다", 'README가 있다 [check: file "README.md"]'] }],
		["L1", { risk: "L1", acceptance: ["문서가 읽기 쉽다"] }],
		["L0", { risk: "L0" }],
		["unrated", { acceptance: ["문서가 읽기 쉽다"] }],
	])("no missing-check warning at the start of a lane: %s", async (_name, more) => {
		const { lane } = await startedLane("readme", {}, more);
		expect(lane.startNote).toBeUndefined();
	});

	test("the card's missing-check line is marked only for a lane rated L2 or above", async () => {
		const h = harness();
		const lineOf = async (risk: string | undefined) => {
			const lane = await startLane(h, `readme ${risk}`, { risk });
			const text = buildLaneOutcomeCard(lane, { kind: "ask" }).text;
			return text.split("\n").find((line) => line.includes(NO_CHECK_CARD));
		};
		const lines = [await lineOf("L2"), await lineOf("L3"), await lineOf("L1"), await lineOf(undefined)];
		await h.settle();
		expect(lines).toEqual([`⚠️ ${NO_CHECK_CARD}`, `⚠️ ${NO_CHECK_CARD}`, NO_CHECK_CARD, NO_CHECK_CARD]);
	});

	test("a brief over the cap is cut with a marker for the review and the start reply says so", async () => {
		const h = harness();
		const brief = `${"가".repeat(16_000)}끝부분`;
		const reply = await workStart(h, { title: "long spec", cwd: makeRepo(repos), brief });
		await h.settle();
		const kept = h.store.listLanes()[0]?.meta.brief ?? "";
		expect(kept.startsWith("가".repeat(16_000))).toBe(true);
		expect(kept).not.toContain("끝부분");
		expect(kept).toContain("[브리프 16003자 중 앞 16000자만 남김");
		expect(reply).toContain("브리프 16003자 중 앞 16000자만 독립 리뷰에 남겼습니다.");
		expect(h.logs.some((line) => line.includes("lane_brief_cut"))).toBe(true);
	});

	test("brief gate: a high-risk brief asks the owner on a card and starts once approved", async () => {
		await expectApprovedHardReset({ title: "reset lane", cwd: makeRepo(repos), brief: HARD_RESET });
	});

	test("brief gate: a high-risk brief without an approver is refused and creates nothing", async () => {
		await expectGateRefusal("no_approver", { title: "reset lane", cwd: makeRepo(repos), brief: HARD_RESET });
	});

	test("brief gate: a high-risk title is scanned even with a clear brief (r38 F2)", async () => {
		await expectGateRefusal("no_approver", { title: "git reset --hard", cwd: makeRepo(repos), brief: CLEAR_BRIEF });
	});

	test("brief gate: a high-risk acceptance item is scanned even with a clear title and brief (r38 F2)", async () => {
		const args = { title: "readme lane", cwd: makeRepo(repos), brief: CLEAR_BRIEF, acceptance: [HARD_RESET] };
		await expectGateRefusal("no_approver", args);
	});

	test("brief gate: a high-risk title asks the owner on a card and starts once approved (r38 F2)", async () => {
		await expectApprovedHardReset({ title: "git reset --hard", cwd: makeRepo(repos), brief: CLEAR_BRIEF });
	});

	test("brief gate: a denied card refuses the start and creates nothing", async () => {
		const args = { title: "reset lane", cwd: makeRepo(repos), brief: HARD_RESET };
		await expectGateRefusal("denied", args, { requestApproval: async () => "denied" });
	});

	test("brief gate: a clear brief starts without asking, an advisory one notes the scan", async () => {
		const asked: string[] = [];
		const h = harness({
			requestApproval: async (request) => {
				asked.push(request.summary);
				return "approved";
			},
		});
		const clear = await workStart(h, { title: "readme lane", cwd: makeRepo(repos), brief: CLEAR_BRIEF });
		await h.settle();
		expect(asked).toHaveLength(0);
		expect(clear).not.toContain("위험 검사");
		const advisory = await workStart(h, {
			title: "deps lane",
			cwd: makeRepo(repos),
			brief: "npm install lodash를 실행해",
		});
		await h.settle();
		expect(asked).toHaveLength(0);
		expect(advisory).toContain("위험 검사: advisory (package_install)");
		expect(h.store.listLanes()).toHaveLength(2);
	});

	test("concurrent starts of the same key: the second is refused before its owner is asked (r38 F6)", async () => {
		const repo = makeRepo(repos);
		let approve!: (answer: "approved") => void;
		const approved = new Promise<"approved">((resolve) => {
			approve = resolve;
		});
		let askedResolve!: () => void;
		const askedOnce = new Promise<void>((resolve) => {
			askedResolve = resolve;
		});
		const asked: string[] = [];
		const h = harness({
			requestApproval: async (request) => {
				asked.push(request.summary);
				askedResolve();
				return approved;
			},
		});
		const run = () => workStart(h, { title: "race lane", cwd: repo, brief: HARD_RESET });
		const first = run();
		await askedOnce;
		await expect(run()).rejects.toThrow("같은 레인을 시작하는 중입니다");
		expect(asked).toHaveLength(1);
		approve("approved");
		const reply = await first;
		await h.settle();
		expect(h.store.listLanes()).toHaveLength(1);
		expect(reply).toContain("위험 검사: high_risk 승인됨 (git_reset_hard)");
	});

	test("risk floor: a keyword past the 16k cut still raises the floor (the floor reads the full brief)", async () => {
		const h = harness();
		const brief = `${"가".repeat(16_000)} 결제 시스템을 마이그레이션합니다`;
		const reply = await workStart(h, { title: "long spec", cwd: makeRepo(repos), brief, risk: "L1" });
		await h.settle();
		expect(h.store.listLanes()[0]?.meta.risk).toBe("L3");
		expect(reply).toContain("위험등급을 L1→L3으로 올렸습니다(키워드: 결제, 마이그레이션).");
		// The review copy is still the cut one: only the floor reads the full brief.
		expect(h.store.listLanes()[0]?.meta.brief ?? "").not.toContain("결제");
	});

	test("bad input is refused with a message and creates nothing", async () => {
		const h = harness();
		await expect(startLane(h, "  ")).rejects.toBeInstanceOf(LaneInputError);
		await expect(startLane(h, "x", { cwd: "relative" })).rejects.toThrow("절대경로");
		await expect(startLane(h, "x", { cwd: join(home.dir, "nope") })).rejects.toThrow("없습니다");
		expect(h.store.listLanes()).toEqual([]);
		expect(h.transport.posts()).toEqual([]);
	});

	test("registry transitions are validated", async () => {
		const { h, lane } = await startedLane("t");
		expect(() => h.store.transitionLane(lane.name, "closed", { event: "x" })).toThrow("invalid_transition");
		h.store.transitionLane(lane.name, "done-claimed", { event: "claim" });
		h.store.transitionLane(lane.name, "closed", { event: "closed", sha: SHA });
		expect(() => h.store.transitionLane(lane.name, "done-claimed", { event: "x" })).toThrow("invalid_transition");
		expect(() => h.store.transitionLane(lane.name, "not-done", { event: "x" })).toThrow("invalid_transition");
		h.store.transitionLane(lane.name, "working", { event: "reopened" });
		expect(h.store.getLane(lane.name)?.history.map((entry) => entry.event)).toEqual([
			"created",
			"claim",
			"closed",
			"reopened",
		]);
	});
});

describe("concurrent lane cap", () => {
	test("the default cap is 4: the fifth start is refused with a clear message", async () => {
		expect(DEFAULT_MAX_LANES).toBe(4);
		const h = harness();
		for (const [n, cwd] of [cwdOf(), makeRepo(repos), makeRepo(repos), makeRepo(repos)].entries()) {
			await startLane(h, `lane ${n + 1}`, { cwd });
		}
		const refused = await startLane(h, "lane 5", { cwd: makeRepo(repos) }).catch((e: unknown) => e);
		expect(refused).toBeInstanceOf(LaneCapError);
		expect(String((refused as Error).message)).toContain("상한(4개)");
		expect(h.store.listLanes()).toHaveLength(4);
		expect(h.transport.posts((text) => text.includes("lane 5"))).toEqual([]);
	});

	test("simultaneous starts cannot exceed the cap, and a closed lane frees its slot", async () => {
		// Three repositories, so the cap is the only thing that can refuse the third start.
		const reposForStarts = [makeRepo(repos), makeRepo(repos), makeRepo(repos)];
		const h = harness({ maxLanes: () => 2 });
		const results = await Promise.allSettled(
			reposForStarts.map((repo, n) => h.manager.start({ title: `p${n + 1}`, cwd: repo, channel: CHANNEL })),
		);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
		expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
		await h.settle();
		const first = h.store.listLanes()[0];
		if (!first) throw new Error("no lane");
		commitMore(first.cwd);
		await claimHead(h, first);
		expect(h.store.getLane(first.name)?.status).toBe("closed");
		await h.manager.start({ title: "after", cwd: first.meta.repo ?? "", channel: CHANNEL });
		expect(h.store.countOpenLanes()).toBe(2);
		await h.settle();
	});

	test("the cap is read at every start: raising it (config reload) admits the next lane without a restart", async () => {
		let cap: number | undefined = 1;
		const h = harness({ maxLanes: () => cap });
		await startLane(h, "first", { cwd: makeRepo(repos) });
		const refused = await startLane(h, "second", { cwd: makeRepo(repos) }).catch((e: unknown) => e);
		expect(String((refused as Error).message)).toContain("상한(1개)");
		cap = 2;
		await startLane(h, "second", { cwd: makeRepo(repos) });
		expect(h.store.countOpenLanes()).toBe(2);
		// Unset falls back to the default.
		cap = undefined;
		await startLane(h, "third", { cwd: makeRepo(repos) });
		expect(h.store.countOpenLanes()).toBe(3);
	});
});

describe("several lanes on one repository (each in its own worktree; no workspace lease)", () => {
	test("a second start on the same repository, and one on its sub path, run beside the first; a parent outside git is refused", async () => {
		const repo = cwdOf();
		mkdirSync(join(repo, "pkg"));
		const h = harness();
		const first = await startLane(h, "first");
		const second = await startLane(h, "second");
		const sub = await startLane(h, "sub", { cwd: join(repo, "pkg") });
		await h.settle();
		expect(h.store.listLanes().map((lane) => lane.status)).toEqual(["working", "working", "working"]);
		expect(new Set([first.meta.worktree, second.meta.worktree, sub.meta.worktree]).size).toBe(3);
		expect(sub.cwd).toBe(join(sub.meta.worktree ?? "", "pkg"));
		// The temp directory above the repository is not inside any git repository.
		await expect(startLane(h, "outer", { cwd: dirname(repo) })).rejects.toBeInstanceOf(LaneInputError);
		expect(h.store.listLanes()).toHaveLength(3);
	});

	test("two lanes on different repositories run side by side", async () => {
		const h = harness();
		const a = await h.manager.start({ title: "a", cwd: makeRepo(repos), channel: CHANNEL });
		const b = await h.manager.start({ title: "b", cwd: makeRepo(repos), channel: CHANNEL });
		await h.settle();
		expect(h.store.listLanes().map((lane) => lane.status)).toEqual(["working", "working"]);
		expect(a.cwd).not.toBe(b.cwd);
	});

	test("two starts racing on the same repository both start, in different worktrees", async () => {
		const h = harness();
		const results = await Promise.allSettled([startLane(h, "r1"), startLane(h, "r2")]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
		const worktrees = h.store.listLanes().map((lane) => lane.meta.worktree);
		expect(new Set(worktrees).size).toBe(2);
		await h.settle();
	});
});

describe("done claims are verified by the core", () => {
	test("clean repo + existing commit: lane closed with the sha, root and status become 🔍 (waiting for its merge), child stays up after its turn", async () => {
		const { h, lane, wt, thread: rootTs } = await startedLane("readme-line");
		const driver = h.drivers.get(lane.originKey);
		if (!driver) throw new Error("no driver");
		let exited = false;
		driver.onExit(() => {
			exited = true;
		});

		commitMore(wt);
		const text = await claimHead(h, lane, "added a line");
		await h.settle();
		const head = git(wt, "rev-parse", "HEAD");
		expect(text).toContain(head);
		const closed = h.store.getLane(lane.name);
		expect(closed?.status).toBe("closed");
		expect(closed?.meta.sha).toBe(head);
		expect(closed?.history.at(-1)).toMatchObject({ event: "closed", sha: head });
		// Closed is not merged yet: ✅ comes with the landing (test/lane-land-*.test.ts).
		expect(h.updates(rootTs).at(-1)).toBe("🔍 readme-line");
		expect(h.updates(lane.meta.statusTs ?? "").at(-1)).toBe("🔍 readme-line · 머지 대기");
		// The child outlives the closing turn: a landing sent back to work resumes it on a warm prompt cache.
		expect(h.router.mailbox(lane.originKey).state.driverRunning).toBe(true);
		driver.release();
		await h.settle();
		expect(h.router.mailbox(lane.originKey).state.driverRunning).toBe(true);
		expect(exited).toBe(false);
	});

	test("uncommitted work -> not-done with reasons steered into the lane; root stays 🔄", async () => {
		const { h, lane, wt, thread: rootTs, steers } = await startedLane("dirty");
		writeFileSync(join(wt, "README.md"), "hello\nnew line\n");

		const text = await claimHead(h, lane, "done?");
		await h.settle();
		expect(text).toContain("[not-done]");
		expect(text).toContain("uncommitted changes");
		const after = h.store.getLane(lane.name);
		expect(after?.status).toBe("not-done");
		expect(after?.history.at(-1)?.event).toBe("not_done");
		expect(after?.history.at(-1)?.detail).toContain("README.md");
		expect(h.updates(rootTs)).not.toContain("✅ dirty");
		expect(steers()).toHaveLength(1);
		expect(steers()[0]).toContain("not-done");
		expect(steers()[0]).toContain("README.md");
		// Never closes by itself, however long it waits.
		h.advance(CLAIM_GRACE_MS * 10);
		await h.manager.tick();
		expect(h.store.getLane(lane.name)?.status).toBe("not-done");

		// Fixing it and claiming again closes.
		git(wt, "commit", "-q", "-am", "add line");
		await claimHead(h, lane, "now committed");
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
		expect(h.store.getLane(lane.name)?.meta.sha).toBe(git(wt, "rev-parse", "HEAD"));
	});

	test("frozen: a not-done verdict is not steered into the running lane (lane_send_held_frozen); after unfreeze the next one is", async () => {
		const state: { value: { since: string; reason: string; by: string } | undefined } = { value: undefined };
		const { h, lane, wt, steers } = await startedLane("held", { frozen: () => state.value });
		writeFileSync(join(wt, "README.md"), "hello\nnew line\n");

		state.value = { since: "2026-10-30T01:00:00.000Z", reason: "점검", by: "cli" };
		expect(await claimHead(h, lane, "done?")).toContain("[not-done]");
		await h.settle();
		expect(steers()).toHaveLength(0);
		expect(h.logs.some((line) => line.includes("event=lane_send_held_frozen") && line.includes("lane=held"))).toBe(
			true,
		);
		expect(h.store.getLane(lane.name)?.status).toBe("not-done");

		state.value = undefined;
		await claimHead(h, lane, "done now?");
		await h.settle();
		expect(steers()).toHaveLength(1);
		expect(steers()[0]).toContain("not-done");
	});

	test("a not-done steer that never lands posts the reasons to the thread (r41 F1)", async () => {
		const routeFails = (record: InboundRecord) => record.platformMessageId.includes(":not-done:");
		const { h, lane, wt, steers } = await startedLane("held", { routeFails });
		writeFileSync(join(wt, "README.md"), "hello\nnew line\n");

		expect(await claimHead(h, lane, "done?")).toContain("[not-done]");
		await h.settle();
		expect(steers()).toHaveLength(0);
		expect(h.store.getLane(lane.name)?.status).toBe("not-done");
		// The reasons live only in the ledger event and this steer: with no steer the thread is told instead.
		const warnings = h.transport
			.posts()
			.filter((post) => (post.content ?? "").includes("not-done 안내를 레인에 보내지 못했습니다"));
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.content).toContain("README.md");
		expect(h.logs.some((line) => line.includes("lane_notdone_send_failed"))).toBe(true);
	});

	test("frozen: the core's deferred claim verdict waits out the freeze, then steers once after unfreeze", async () => {
		const state: { value: { since: string; reason: string; by: string } | undefined } = { value: undefined };
		const { verify, calls } = flakyVerify({ ok: false, reasons: ["uncommitted changes: README.md"] });
		const { h, lane, steers } = await startedLane("graced", { frozen: () => state.value, verify });

		// The first check cannot run: the claim stays pending for the core's later verdict.
		expect(await claimHead(h, lane, "done?", cwdOf())).toContain("검증을 지금 끝내지 못했습니다");
		state.value = { since: "2026-10-30T01:00:00.000Z", reason: "점검", by: "cli" };
		h.advance(CLAIM_GRACE_MS);
		await h.manager.tick();
		await h.settle();
		expect(calls()).toBe(1);
		expect(h.store.getLane(lane.name)?.status).toBe("done-claimed");
		expect(steers()).toHaveLength(0);

		state.value = undefined;
		await h.manager.tick();
		await h.settle();
		expect(calls()).toBe(2);
		expect(h.store.getLane(lane.name)?.status).toBe("not-done");
		expect(steers()).toHaveLength(1);
		expect(steers()[0]).toContain("uncommitted changes");
	});

	test("frozen while the core's deferred verify runs: the claim stays pending and unfreeze still steers (R4)", async () => {
		const state: { value: { since: string; reason: string; by: string } | undefined } = { value: undefined };
		let verifyCalls = 0;
		const verify = async (): Promise<VerifyResult> => {
			verifyCalls += 1;
			if (verifyCalls === 1) throw new Error("git busy");
			// The freeze lands while git runs for the tick's verdict.
			if (verifyCalls === 2) state.value = { since: "2026-10-30T01:00:00.000Z", reason: "점검", by: "cli" };
			return { ok: false, reasons: ["uncommitted changes: README.md"] };
		};
		const { h, lane, steers } = await startedLane("midfreeze", { frozen: () => state.value, verify });
		await claimHead(h, lane, "done?", cwdOf());

		h.advance(CLAIM_GRACE_MS);
		await h.manager.tick();
		await h.settle();
		expect(verifyCalls).toBe(2);
		expect(h.store.getLane(lane.name)?.status).toBe("done-claimed");
		expect(steers()).toHaveLength(0);

		state.value = undefined;
		await h.manager.tick();
		await h.settle();
		expect(verifyCalls).toBe(3);
		expect(h.store.getLane(lane.name)?.status).toBe("not-done");
		expect(steers()).toHaveLength(1);
	});

	test("a claimed commit that does not exist is not-done", async () => {
		const { h, lane, wt } = await startedLane("ghost");
		const text = await h.manager.claimDone(lane.originKey, { repo: wt, commit: "1234567", summary: "s" });
		expect(text).toContain("does not exist");
		expect(h.store.getLane(lane.name)?.status).toBe("not-done");
	});

	test("the lane records its starting commit; claiming it again is not-done (no_new_commit) until work is committed", async () => {
		const base = git(cwdOf(), "rev-parse", "HEAD");
		const { h, lane, wt } = await startedLane("no-op");
		expect(h.store.getLane(lane.name)?.meta.baseSha).toBe(base);
		const text = await claimHead(h, lane, "nothing");
		expect(text).toContain("no_new_commit");
		expect(h.store.getLane(lane.name)?.status).toBe("not-done");
		commitMore(wt);
		await claimHead(h, lane, "now real");
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
	});

	test("5-minute rule (fake clock): a claim whose check could not run is judged after 5 minutes and closes only if it passes", async () => {
		const { verify, calls } = flakyVerify({ ok: true, sha: SHA });
		// The stubbed verdict's sha names no commit, so there is no diff to read.
		const { h, lane } = await startedLane("slow", { verify, collectDiff: async () => ({ diff: "", unread: [] }) });
		const text = await claimHead(h, lane, "s", cwdOf());
		expect(text).toContain("5분");
		expect(h.store.getLane(lane.name)?.status).toBe("done-claimed");

		h.advance(CLAIM_GRACE_MS - 1);
		await h.manager.tick();
		await h.manager.settledInBackground();
		expect(calls()).toBe(1);
		expect(h.store.getLane(lane.name)?.status).toBe("done-claimed");

		h.advance(1);
		await h.manager.tick();
		await h.manager.settledInBackground();
		expect(calls()).toBe(2);
		expect(h.store.getLane(lane.name)).toMatchObject({ status: "closed", meta: { sha: SHA } });
	});

	test("5-minute rule: when the late check fails the lane becomes not-done, never closed", async () => {
		const { verify } = flakyVerify({ ok: false, reasons: ["uncommitted changes in /x (1 path): a.txt"] });
		const { h, lane, steers } = await startedLane("late-fail", { verify });
		await claimHead(h, lane, "s", cwdOf());
		h.advance(CLAIM_GRACE_MS);
		await h.manager.tick();
		await h.settle();
		expect(h.store.getLane(lane.name)?.status).toBe("not-done");
		expect(steers().some((call) => call.includes("a.txt"))).toBe(true);
	});

	test("an owner message answers a pending claim: it does not auto-close afterwards", async () => {
		const { verify, calls } = flakyVerify({ ok: true, sha: SHA });
		const { h, lane } = await startedLane("answered", { verify });
		await claimHead(h, lane, "s", cwdOf());
		const pending = h.store.getLane(lane.name);
		if (!pending) throw new Error("no lane");
		h.manager.onOwnerMessage(pending);
		expect(h.store.getLane(lane.name)?.status).toBe("working");
		h.advance(CLAIM_GRACE_MS * 2);
		await h.manager.tick();
		expect(calls()).toBe(1);
		expect(h.store.getLane(lane.name)?.status).toBe("working");
	});

	test("lane host tools: claim_done and lane_progress run through the manager; input is validated", async () => {
		const { h, lane, wt } = await startedLane("tools");
		const tools = buildLaneTools(h.manager, lane.originKey);
		expect(tools.map((tool) => tool.name)).toEqual(["jabbu_lane_progress", "jabbu_claim_done"]);
		const signal = new AbortController().signal;
		const [progress, claim] = tools;
		await expect(claim?.execute({ repo: wt }, { signal })).rejects.toThrow("commit is required");
		expect(await progress?.execute({ text: "tests written" }, { signal })).toStartWith("progress not recorded: ");
		writeFileSync(join(wt, "notes.txt"), "tests written\n");
		expect(await progress?.execute({ text: "tests written", evidence: { file: "notes.txt" } }, { signal })).toBe(
			"progress recorded",
		);
		// Round 35 F7: unknown keys inside evidence and leftovers items are refused, not silently dropped —
		// a typo'd `bloking` must not turn a merge-holding leftover into a non-blocking one.
		expect(
			await progress?.execute({ text: "tests written", evidence: { file: "notes.txt", extra: 1 } }, { signal }),
		).toBe("progress not recorded: evidence has an unknown key: extra");
		expect(
			await claim?.execute(
				{ repo: wt, commit: "HEAD", summary: "s", leftovers: [{ text: "x", blocking: true, bloking: true }] },
				{ signal },
			),
		).toStartWith("claim not recorded: leftovers는");
		commitMore(wt);
		expect(await claim?.execute({ repo: wt, commit: "HEAD", summary: "s" }, { signal })).toContain("검증 통과");
	});
});

describe("closed lane follow-up: a question keeps it closed, `!reopen` reopens", () => {
	/** A harness with lane `followup` closed by a verified claim of a new commit. */
	async function closedLane() {
		const { h, lane } = await startedLane("followup");
		commitMore(lane.cwd);
		expect(await claimHead(h, lane)).toContain("검증 통과");
		const closed = h.store.getLane(lane.name);
		if (closed?.status !== "closed") throw new Error("lane did not close");
		return { h, closed };
	}

	test("`!reopen` is the whole first word only", () => {
		expect(isReopenCommand("!reopen")).toBe(true);
		expect(isReopenCommand("  !reopen 고쳐줘  ")).toBe(true);
		expect(isReopenCommand("!reopen\n고쳐줘")).toBe(true);
		expect(isReopenCommand("!reopened")).toBe(false);
		expect(isReopenCommand("이것도 !reopen 해줘")).toBe(false);
		expect(isReopenCommand("왜 이렇게 했어?")).toBe(false);
	});

	test("an owner question in a closed lane records owner_question and leaves the lane closed", async () => {
		const { h, closed } = await closedLane();
		h.manager.onOwnerMessage(closed, "이 커밋에서 왜 README를 바꿨어?");
		const after = h.store.getLane(closed.name);
		expect(after?.status).toBe("closed");
		expect(after?.history.at(-1)?.event).toBe("owner_question");
		expect(after?.history.map((entry) => entry.event)).not.toContain("reopened");
		expect(after?.meta.sha).toBe(closed.meta.sha);
		await h.settle();
	});

	test("`!reopen <지시>` reopens from the closing sha; only a new commit and claim_done close it again", async () => {
		const { h, closed } = await closedLane();
		const wt = closed.cwd;
		const closedSha = closed.meta.sha;
		h.manager.onOwnerMessage(closed, "!reopen 고쳐줘");
		const reopened = h.store.getLane(closed.name);
		expect(reopened?.status).toBe("working");
		expect(reopened?.history.at(-1)?.event).toBe("reopened");
		expect(reopened?.meta.baseSha).toBe(closedSha);
		// The usual check still applies: no commit after the closing sha is not done.
		expect(await claimHead(h, closed)).toContain("[not-done]");
		expect(h.store.getLane(closed.name)?.status).toBe("not-done");
		commitMore(wt);
		expect(await claimHead(h, closed)).toContain("검증 통과");
		const again = h.store.getLane(closed.name);
		expect(again?.status).toBe("closed");
		expect(again?.meta.sha).toBe(git(wt, "rev-parse", "HEAD"));
		expect(again?.meta.sha).not.toBe(closedSha);
		await h.settle();
	});

	test("on a closed lane, claim_done and lane_progress change nothing and point to `!reopen`", async () => {
		const { h, closed } = await closedLane();
		const wt = closed.cwd;
		const [progress, claim] = buildLaneTools(h.manager, closed.originKey);
		const signal = new AbortController().signal;
		expect(await progress?.execute({ text: "more work" }, { signal })).toContain("!reopen");
		commitMore(wt);
		expect(await claim?.execute({ repo: wt, commit: "HEAD", summary: "s" }, { signal })).toContain("!reopen");
		const after = h.store.getLane(closed.name);
		expect(after?.status).toBe("closed");
		expect(after?.history).toEqual(closed.history);
		expect(after?.meta.sha).toBe(closed.meta.sha);
		await h.settle();
	});
});

describe("lane progress evidence", () => {
	const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

	test("a worktree file is recorded with its sha256 (relative or absolute path); a report without usable evidence is not", async () => {
		const { h, lane, wt: worktree } = await startedLane("proof");
		mkdirSync(join(worktree, "logs"));
		writeFileSync(join(worktree, "logs", "run.txt"), "green\n");
		expect(await h.manager.progress(lane.originKey, "relative", { evidence: { file: "logs/run.txt" } })).toBe(
			"progress recorded",
		);
		expect(h.store.getLane(lane.name)?.meta.milestoneEvidence).toEqual({
			file: join("logs", "run.txt"),
			sha256: sha256("green\n"),
		});
		writeFileSync(join(worktree, "other.txt"), "x");
		await h.manager.progress(lane.originKey, "absolute", { evidence: { file: join(worktree, "other.txt") } });
		expect(h.store.getLane(lane.name)?.meta.milestoneEvidence).toEqual({ file: "other.txt", sha256: sha256("x") });

		const before = h.store.getLane(lane.name);
		for (const [evidence, reason] of [
			[undefined, "evidence.file"],
			[{}, "evidence.file"],
			[{ file: "" }, "evidence.file"],
			[{ file: "missing.txt" }, "does not exist"],
			[{ file: "logs" }, "not a regular file"],
			[{ file: "../escape.txt" }, "outside the lane worktree"],
			[{ file: "/etc/hostname" }, "outside the lane worktree"],
		] as const) {
			const reply = await h.manager.progress(lane.originKey, "no proof", { evidence });
			expect(reply).toStartWith("progress not recorded: ");
			expect(reply).toContain(reason);
		}
		expect(h.store.getLane(lane.name)).toEqual(before);
	});

	test("a file over the evidence cap is refused, not hashed", async () => {
		const { h, lane, wt: worktree } = await startedLane("proof");
		writeFileSync(join(worktree, "huge.log"), Buffer.alloc(MAX_EVIDENCE_FILE_BYTES + 1, "x"));
		const reply = await h.manager.progress(lane.originKey, "suite green", { evidence: { file: "huge.log" } });
		expect(reply).toStartWith("progress not recorded: ");
		expect(reply).toContain(
			`evidence.file is too large: huge.log (${MAX_EVIDENCE_FILE_BYTES + 1} bytes, max ${MAX_EVIDENCE_FILE_BYTES})`,
		);
		expect(h.store.getLane(lane.name)?.meta.milestone).toBeUndefined();
	});

	test("a symbolic link (the file or a directory on its way) is refused", async () => {
		const { h, lane, wt: worktree } = await startedLane("proof");
		const outside = mkdtempSync(join(tmpdir(), "jabbu-evidence-"));
		repos.push(outside);
		writeFileSync(join(outside, "secret.txt"), "s");
		symlinkSync(join(outside, "secret.txt"), join(worktree, "link.txt"));
		symlinkSync(outside, join(worktree, "linkdir"));
		for (const file of ["link.txt", "linkdir/secret.txt"]) {
			const reply = await h.manager.progress(lane.originKey, "linked", { evidence: { file } });
			expect(reply).toStartWith("progress not recorded: ");
		}
		expect(h.store.getLane(lane.name)?.meta.milestone).toBeUndefined();
	});

	test("needsOwner is a question: taken without evidence, a valid file is still recorded", async () => {
		const { h, lane, wt: worktree } = await startedLane("proof");
		expect(await h.manager.progress(lane.originKey, "어느 쪽으로 할까요?", { needsOwner: true })).toBe(
			"progress recorded",
		);
		const asked = h.store.getLane(lane.name);
		expect(asked?.meta.milestone).toBe("어느 쪽으로 할까요?");
		expect(asked?.meta.milestoneEvidence).toBeUndefined();
		expect(asked?.history.at(-1)).toMatchObject({ event: "needs_owner" });
		writeFileSync(join(worktree, "q.txt"), "q");
		await h.manager.progress(lane.originKey, "근거 있는 질문", { needsOwner: true, evidence: { file: "q.txt" } });
		expect(h.store.getLane(lane.name)?.meta.milestoneEvidence?.sha256).toBe(sha256("q"));
	});
});

describe("status message cadence", () => {
	test("⏳ title · mm:ss is edited in place at most every 15 minutes; a milestone edits at once", async () => {
		const { h, lane } = await startedLane("cadence");
		const statusTs = lane.meta.statusTs ?? "";

		h.advance(PROGRESS_INTERVAL_MS - 1000);
		await h.manager.tick();
		expect(h.updates(statusTs)).toEqual([]);

		h.advance(1000);
		await h.manager.tick();
		expect(h.updates(statusTs)).toEqual(["⏳ cadence · 15:00"]);
		await h.manager.tick();
		expect(h.updates(statusTs)).toHaveLength(1);

		h.advance(60_000);
		writeFileSync(join(lane.meta.worktree ?? "", "test.log"), "ok\n");
		await h.manager.progress(lane.originKey, "tests green", { evidence: { file: "test.log" } });
		expect(h.updates(statusTs).at(-1)).toBe("⏳ cadence · 16:00\n↳ tests green");
		expect(h.store.getLane(lane.name)?.history.at(-1)).toMatchObject({ event: "progress", detail: "tests green" });
		// the milestone restarted the 15-minute window
		h.advance(PROGRESS_INTERVAL_MS - 1000);
		await h.manager.tick();
		expect(h.updates(statusTs)).toHaveLength(2);
	});

	test("a failed Discord edit is retried by the next tick", async () => {
		const { h, lane, wt, thread: rootTs } = await startedLane("retry");
		h.transport.failNext.editMessage = [new Error("discord down")];
		commitMore(wt);
		await claimHead(h, lane);
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
		expect(h.store.getLane(lane.name)?.meta.renderedRoot).toBe("🔄 retry");
		await h.manager.tick();
		expect(h.store.getLane(lane.name)?.meta.renderedRoot).toBe("🔍 retry");
		expect(h.updates(rootTs).at(-1)).toBe("🔍 retry");
	});
});

/** How many times `thread`'s name was read from the platform: one read per attempt to set its state word. */
function threadNameReads(h: Harness, thread: string): number {
	return h.transport.calls.filter((call) => call.method === "getChannel" && call.channelId === thread).length;
}

/** The names `thread` was renamed to, in order. */
function threadRenames(h: Harness, thread: string): string[] {
	return h.transport.calls.flatMap((call) =>
		call.method === "patchChannel" && call.channelId === thread && call.name !== undefined ? [call.name] : [],
	);
}

async function ticks(h: Harness, times: number): Promise<void> {
	for (let i = 0; i < times; i++) {
		h.advance(15_000);
		await h.manager.tick();
	}
}

describe("the thread name's state word", () => {
	test("a closed lane's thread name is not asked for again: 10 ticks make no read and no rename", async () => {
		const { h, lane, wt, thread } = await startedLane("quiet");
		commitMore(wt);
		await claimHead(h, lane);
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
		expect(h.store.getLane(lane.name)?.meta.renderedThreadWord).toBe("done");
		expect(threadRenames(h, thread)).toEqual(["✅ quiet"]);
		const reads = threadNameReads(h, thread);

		await ticks(h, 10);
		expect(threadNameReads(h, thread)).toBe(reads);
		expect(threadRenames(h, thread)).toEqual(["✅ quiet"]);
	});

	test("each state change renames the thread exactly once: working → waiting → working → done", async () => {
		const { h, lane, wt, thread } = await startedLane("words");
		// The lane opens its thread already named `🔄 …`; the first tick records that word without a rename.
		await ticks(h, 1);
		expect(h.store.getLane(lane.name)?.meta.renderedThreadWord).toBe("working");
		expect(threadRenames(h, thread)).toEqual([]);
		let reads = threadNameReads(h, thread);

		await h.manager.pause(lane.name, "owner-message");
		await h.settle();
		expect(threadRenames(h, thread)).toEqual(["⏳ words"]);
		expect(threadNameReads(h, thread)).toBe(reads + 1);
		await ticks(h, 3);
		expect(threadNameReads(h, thread)).toBe(reads + 1);
		reads = threadNameReads(h, thread);

		await h.manager.resume(lane.name, "owner-message");
		await h.settle();
		expect(threadRenames(h, thread)).toEqual(["⏳ words", "🔄 words"]);
		expect(threadNameReads(h, thread)).toBe(reads + 1);
		reads = threadNameReads(h, thread);

		commitMore(wt);
		await claimHead(h, lane);
		expect(threadRenames(h, thread)).toEqual(["⏳ words", "🔄 words", "✅ words"]);
		expect(threadNameReads(h, thread)).toBe(reads + 1);
	});

	test("a resume steer that never lands says so in the reply (r41 F1)", async () => {
		const routeFails = (record: InboundRecord) => record.platformMessageId.includes(":resume:");
		const { h, lane, steers } = await startedLane("resumed", { routeFails });
		const before = steers().length;

		await h.manager.pause(lane.name, "owner-message");
		await h.settle();
		const outcome = await h.manager.resume(lane.name, "owner-message");
		await h.settle();
		expect(outcome.handled).toBe(true);
		expect(outcome.text).toContain("재개했습니다");
		expect(outcome.text).toContain("재개 안내는 보내지 못했습니다");
		expect(steers()).toHaveLength(before);
		expect(h.store.getLane(lane.name)?.status).toBe("working");
		expect(h.logs.some((line) => line.includes("lane_resume_send_failed"))).toBe(true);
	});

	test("an archived thread's refusal (50083) is taken as written: the word is recorded and not asked for again", async () => {
		const { h, lane, wt, thread } = await startedLane("archived");
		commitMore(wt);
		h.transport.failNext.patchChannel = [
			new DiscordCallError("definitive", "discord_http_400:50083 Thread is archived", 400, 50083),
		];
		await claimHead(h, lane);
		await h.settle();
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
		expect(h.store.getLane(lane.name)?.meta.renderedThreadWord).toBe("done");
		expect(h.logs.filter((line) => line.includes("lane_thread_status_archived"))).toHaveLength(1);
		expect(h.logs.filter((line) => line.includes("lane_thread_status_failed"))).toEqual([]);
		const reads = threadNameReads(h, thread);

		await ticks(h, 10);
		expect(threadNameReads(h, thread)).toBe(reads);
	});

	test("a closed lane in an archived thread records renderedStatus on 50083 edit error and stops retrying", async () => {
		const { h, lane, wt } = await startedLane("archived-edit");
		commitMore(wt);
		await claimHead(h, lane);
		await h.settle();
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
		// Simulate an older renderedStatus format mismatch on an archived thread.
		h.store.patchLane(lane.name, undefined, { renderedStatus: "stale-status" });
		h.transport.failNext.editMessage = [
			new DiscordCallError("definitive", "discord_http_400:50083 Thread is archived", 400, 50083),
		];
		const editsBefore = h.transport.calls.filter((call) => call.method === "editMessage").length;
		await ticks(h, 5);
		const editsAfter = h.transport.calls.filter((call) => call.method === "editMessage").length;
		expect(editsAfter).toBe(editsBefore + 1);
		expect(h.store.getLane(lane.name)?.meta.renderedStatus).not.toBe("stale-status");
		expect(h.logs.filter((line) => line.includes("lane_render_archived"))).toHaveLength(1);
		expect(h.logs.filter((line) => line.includes("lane_render_failed"))).toEqual([]);
	});

	test("a rate-limited rename is not taken as written: Discord's Retry-After holds the ask, the tick after it sets it once", async () => {
		const { h, lane, thread } = await startedLane("limited");
		await ticks(h, 1);
		expect(h.store.getLane(lane.name)?.meta.renderedThreadWord).toBe("working");
		h.transport.failNext.getChannel = [new DiscordRateLimitedError(60_000)];
		await h.manager.pause(lane.name, "owner-message");
		await h.settle();
		expect(h.store.getLane(lane.name)?.status).toBe("paused");
		expect(h.store.getLane(lane.name)?.meta.renderedThreadWord).toBe("working");
		expect(h.logs.filter((line) => line.includes("lane_thread_status_rate_limited"))).toHaveLength(1);
		expect(h.logs.filter((line) => line.includes("lane_thread_status_failed"))).toEqual([]);

		// Inside Discord's Retry-After the thread name is not asked again (3 ticks are 45s of the 60s cooldown).
		const reads = threadNameReads(h, thread);
		await ticks(h, 3);
		expect(threadNameReads(h, thread)).toBe(reads);
		expect(h.store.getLane(lane.name)?.meta.renderedThreadWord).toBe("working");
		// After the cooldown the tick asks once, the word lands, and it is not asked for again.
		await ticks(h, 2);
		expect(threadRenames(h, thread)).toEqual(["⏳ limited"]);
		expect(h.store.getLane(lane.name)?.meta.renderedThreadWord).toBe("waiting");
		const after = threadNameReads(h, thread);
		await ticks(h, 3);
		expect(threadNameReads(h, thread)).toBe(after);
	});

	test("a rate-limited root/status edit waits out Retry-After: one info, no warn, no retry until the cooldown ends", async () => {
		const { h, lane, wt } = await startedLane("limited-edit");
		commitMore(wt);
		await claimHead(h, lane);
		await h.settle();
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
		// Simulate an older renderedStatus format mismatch, as the archived-edit test does.
		h.store.patchLane(lane.name, undefined, { renderedStatus: "stale-status" });
		h.transport.failNext.editMessage = [new DiscordRateLimitedError(60_000)];
		const editsBefore = h.transport.calls.filter((call) => call.method === "editMessage").length;
		await ticks(h, 1);
		expect(h.store.getLane(lane.name)?.meta.renderRetryAt).toBe(START + 75_000);
		expect(h.store.getLane(lane.name)?.meta.renderedStatus).toBe("stale-status");
		expect(h.logs.filter((line) => line.includes("lane_render_rate_limited"))).toHaveLength(1);
		expect(h.logs.filter((line) => line.includes("lane_render_failed"))).toEqual([]);
		// 3 more ticks are 45s of the 60s cooldown: no further edit is attempted.
		await ticks(h, 3);
		expect(h.transport.calls.filter((call) => call.method === "editMessage").length).toBe(editsBefore + 1);
		expect(h.logs.filter((line) => line.includes("lane_render_rate_limited"))).toHaveLength(1);
		// After the cooldown the tick asks once, the draw lands, and it is not asked for again.
		await ticks(h, 2);
		expect(h.store.getLane(lane.name)?.meta.renderedStatus).not.toBe("stale-status");
		const after = h.transport.calls.filter((call) => call.method === "editMessage").length;
		await ticks(h, 3);
		expect(h.transport.calls.filter((call) => call.method === "editMessage").length).toBe(after);
	});
});

describe("lanes on an unregistered channel (E-01)", () => {
	/** A closed lane whose root edit failed, so a tick still owes it a draw ("🔄 off" shown, "🔍 off" due). */
	async function closedLaneOwingADraw(): Promise<string> {
		const { h: first, lane, wt } = await startedLane("off");
		first.transport.failNext.editMessage = [new Error("discord down")];
		commitMore(wt);
		await claimHead(first, lane);
		await first.settle();
		expect(first.store.getLane(lane.name)?.meta.renderedRoot).toBe("🔄 off");
		first.close();
		return lane.name;
	}

	test("a tick skips the lane quietly: no lane_render_failed, one lane_render_skipped per lane", async () => {
		const name = await closedLaneOwingADraw();
		const h = harness({ channels: new ChannelRegistry() });
		await h.manager.tick();
		await h.manager.tick();
		await h.manager.tick();
		expect(h.logs.filter((line) => line.includes("lane_render_failed"))).toEqual([]);
		const skipped = h.logs.filter((line) => line.includes("lane_render_skipped"));
		expect(skipped).toHaveLength(1);
		expect(skipped[0]).toContain(`lane=${name}`);
		expect(skipped[0]).toContain("reason=channel_unregistered");
		expect(skipped[0]).toContain(`channel=${CHANNEL}`);
	});

	test("the row is left alone while unregistered and drawn by the first tick after the channel registers", async () => {
		const name = await closedLaneOwingADraw();
		const channels = new ChannelRegistry();
		const h = harness({ channels });
		const before = h.store.getLane(name)?.meta;
		await h.manager.tick();
		await h.manager.tick();
		const during = h.store.getLane(name)?.meta;
		expect(during?.renderedRoot).toBe(before?.renderedRoot);
		expect(during?.renderedStatus).toBe(before?.renderedStatus);
		expect(h.transport.calls.filter((call) => call.method === "editMessage")).toEqual([]);

		channels.register(new DiscordChannel(h.transport, { ownerUserId: OWNER }));
		await h.manager.tick();
		expect(h.store.getLane(name)?.meta.renderedRoot).toBe("🔍 off");
		expect(h.logs.filter((line) => line.includes("lane_render_failed"))).toEqual([]);
	});
});

describe("lanes inside the daemon", () => {
	let daemons: Daemon[];
	let drivers: Map<string, FakeOmpDriver>;
	let transport: WaitingDiscordTransport;
	let sessions: FakeSessionStore;

	beforeEach(() => {
		daemons = [];
		drivers = new Map();
		transport = laneTransport();
		sessions = new FakeSessionStore();
	});

	afterEach(async () => {
		for (const daemon of daemons) await daemon.stop();
	});

	async function startDaemon(maxLanes?: number): Promise<Daemon> {
		const clock = { now: () => Date.now() };
		const daemon = testDaemon({
			// Lanes open in the server channel; a DM conversation asks for them there.
			config: {
				...home.config,
				channels: { discord: { ...(home.config.channels.discord as object), laneChannelId: CHANNEL } as never },
			},
			channels: [discordBinding(transport)],
			log: createLogger({ sink: () => undefined, clock, redact }),
			driverFactory: (origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessions });
				drivers.set(origin, driver);
				return driver;
			},
			...(maxLanes === undefined ? {} : { maxLanes }),
		});
		daemons.push(daemon);
		await daemon.start();
		return daemon;
	}

	/** The owner writes in the lane's thread (a Discord thread is a channel of its own, named by its root message). */
	const ownerMessage = (content: string, id: string, thread: string) =>
		transport.emitMessage({
			id,
			channel_id: thread,
			guild_id: GUILD,
			author: { id: OWNER },
			content,
			type: 0,
		});

	test("`작업: <제목> @<경로>` opens a lane thread; thread messages go to the lane's origin; closing and reopening", async () => {
		const repo = makeRepo(repos);
		const daemon = await startDaemon();
		await daemon.inject({ origin: DM_ORIGIN, asOwner: true, text: `작업: demo @${repo}\nREADME에 한 줄 추가` });
		await transport.waitForPosts((text) => text.includes("작업 레인 `demo`을 시작했습니다"));

		const lane = daemon.store.getLane("demo");
		const wt = lane?.meta.worktree ?? "";
		expect(wt).toStartWith(`${repo}-l-`);
		expect(lane).toMatchObject({ status: "working", originKey: "jabbu/work/demo", cwd: wt });
		const root = transport.posts((text) => text === "🔄 demo")[0];
		expect(lane?.threadRef).toBe(`${CHANNEL}:${root?.id}`);
		// The lane's own omp session got the lane prompt; the DM conversation's session never saw the trigger text.
		await transport.waitForPosts((text) => text.startsWith("ECHO 작업:"));
		// The daemon plants the lane's todos right before that first prompt.
		expect(drivers.get("jabbu/work/demo")?.calls[1]).toBe("setTodos");
		expect(drivers.get("jabbu/work/demo")?.calls[2]).toContain("README에 한 줄 추가");
		expect(drivers.has(DM_ORIGIN)).toBe(false);
		expect(daemon.cwdFor("jabbu/work/demo")).toBe(wt);
		expect(daemon.cwdFor(DM_ORIGIN)).toBe(home.config.workspaceDir);

		// Owner message in the lane thread -> lane origin.
		await ownerMessage("keep going", "710000000000000100", root?.id ?? "");
		await transport.waitForPosts((text) => text.startsWith("ECHO keep going"));
		expect(daemon.store.getInbound(`${CHANNEL}:710000000000000100`)).toMatchObject({
			originKey: "jabbu/work/demo",
			state: "answered",
		});
		expect(drivers.get("jabbu/work/demo")?.calls).toContain("prompt:keep going");
		expect(drivers.has(DM_ORIGIN)).toBe(false);

		// Lane tools exist for the lane origin only; DM origin gets jabbu_work_start.
		const laneTools = daemon.hostToolsFor("jabbu/work/demo").map((tool) => tool.name);
		expect(laneTools).toEqual([
			"discord_send_file",
			"jabbu_request_approval",
			"jabbu_lane_progress",
			"jabbu_claim_done",
			"jabbu_board_post",
			"jabbu_board_read",
			"jabbu_request_secret",
		]);
		expect(daemon.hostToolsFor(DM_ORIGIN).map((tool) => tool.name)).toContain("jabbu_work_start");
		expect(laneTools).not.toContain("jabbu_work_start");

		// A claim with a clean commit closes the lane through the tool.
		const claim = daemon.hostToolsFor("jabbu/work/demo").find((tool) => tool.name === "jabbu_claim_done");
		const signal = new AbortController().signal;
		commitMore(wt);
		expect(await claim?.execute({ repo: wt, commit: "HEAD", summary: "done" }, { signal })).toContain("검증 통과");
		expect(daemon.store.getLane("demo")?.status).toBe("closed");
		const rootUpdates = () =>
			transport.calls.flatMap((c) => (c.method === "editMessage" && c.messageId === root?.id ? [c.content ?? ""] : []));
		expect(rootUpdates().at(-1)).toBe("🔍 demo");

		// `!reopen` in the closed lane's thread reopens it and runs on the same recorded session.
		await ownerMessage("!reopen one more thing", "710000000000000200", root?.id ?? "");
		await transport.waitForPosts((text) => text.startsWith("ECHO !reopen one more thing"));
		expect(daemon.store.getLane("demo")?.status).toBe("working");
		expect(rootUpdates().at(-1)).toBe("🔄 demo");
		expect(daemon.store.getLane("demo")?.history.map((entry) => entry.event)).toContain("reopened");
		expect(drivers.get("jabbu/work/demo")?.calls).toContain("openSession");
		// Lane reports never stamp ✅ on the thread root as a reaction.
		expect(
			transport.calls.filter((c) => c.method === "addReaction" && c.emoji === "✅" && c.messageId === root?.id),
		).toEqual([]);
	});

	test("a question in a closed lane's thread is a lane-session turn with the closed notice; the lane stays closed and never gates", async () => {
		const repo = makeRepo(repos);
		const daemon = await startDaemon();
		await daemon.inject({ origin: DM_ORIGIN, asOwner: true, text: `작업: ask @${repo}` });
		await transport.waitForPosts((text) => text.startsWith("ECHO 작업:"));
		const root = transport.posts((text) => text === "🔄 ask")[0];
		const claim = daemon.hostToolsFor("jabbu/work/ask").find((tool) => tool.name === "jabbu_claim_done");
		const wt = daemon.store.getLane("ask")?.cwd ?? "";
		commitMore(wt);
		const signal = new AbortController().signal;
		expect(await claim?.execute({ repo: wt, commit: "HEAD", summary: "done" }, { signal })).toContain("검증 통과");
		expect(daemon.store.getLane("ask")?.status).toBe("closed");

		await ownerMessage("이거 왜 이렇게 했어?", "710000000000000400", root?.id ?? "");
		await transport.waitForPosts((text) => text.startsWith("ECHO") && text.includes("이거 왜 이렇게 했어?"));
		const lane = daemon.store.getLane("ask");
		expect(lane?.status).toBe("closed");
		expect(lane?.history.at(-1)?.event).toBe("owner_question");
		expect(lane?.history.map((entry) => entry.event)).not.toContain("reopened");
		expect(daemon.store.getInbound(`${CHANNEL}:710000000000000400`)).toMatchObject({
			originKey: "jabbu/work/ask",
			state: "answered",
		});
		expect(drivers.has(DM_ORIGIN)).toBe(false);
		// The lane session is told the lane is closed: answer only, `!reopen` for changes.
		const prompt = drivers.get("jabbu/work/ask")?.calls.find((call) => call.includes("이거 왜 이렇게 했어?"));
		expect(prompt).toContain("!reopen");
		expect(prompt).toContain("closed");
		// A day later it is no orphan working lane; only its unmerged land (pending) is counted.
		const stuck = collectGates({ homeDir: home.dir, now: Date.now() + 25 * 3_600_000 }).find(
			(gate) => gate.name === "lanes_stuck",
		);
		expect(stuck?.detail).toStartWith("working_old=0 ");

		// A chat command in the closed lane's thread still runs as a command, never as a prompt.
		await ownerMessage("!queue", "710000000000000500", root?.id ?? "");
		await transport.waitForPosts((text) => text.includes("대기열 비어 있음"));
		expect(daemon.store.getInbound(`${CHANNEL}:710000000000000500`)?.textRef).toBe("!queue");
		expect(drivers.get("jabbu/work/ask")?.calls.some((call) => call.includes("!queue"))).toBe(false);
		expect(daemon.store.getLane("ask")?.status).toBe("closed");
	});

	test("the host tool jabbu_work_start starts a lane; the cap refuses further lanes with a clear reply", async () => {
		const repo = makeRepo(repos);
		const daemon = await startDaemon(1);
		const start = daemon.hostToolsFor(DM_ORIGIN).find((tool) => tool.name === "jabbu_work_start");
		const signal = new AbortController().signal;
		const started = await start?.execute({ title: "tool lane", cwd: repo, brief: "b" }, { signal });
		expect(started).toContain("lane tool-lane started");
		expect(daemon.store.getLane("tool-lane")?.status).toBe("working");
		await expect(start?.execute({ title: "second", cwd: repo }, { signal })).rejects.toThrow("상한(1개)");

		await daemon.inject({ origin: DM_ORIGIN, asOwner: true, text: `작업: third @${repo}` });
		await transport.waitForPosts(
			(text) => text.includes("작업 레인을 시작하지 못했습니다") && text.includes("상한(1개)"),
		);
		expect(daemon.store.listLanes().map((lane) => lane.name)).toEqual(["tool-lane"]);
	});

	test("a lane thread survives a daemon restart (registry is in the ledger)", async () => {
		const repo = makeRepo(repos);
		const first = await startDaemon();
		await first.inject({ origin: DM_ORIGIN, asOwner: true, text: `작업: persist @${repo}` });
		await transport.waitForPosts((text) => text.includes("작업 레인 `persist`"));
		await transport.waitForPosts((text) => text.startsWith("ECHO 작업:"));
		const root = transport.posts((text) => text === "🔄 persist")[0];
		await first.stop();

		const second = await startDaemon();
		expect(second.store.getLane("persist")?.status).toBe("working");
		await ownerMessage("after restart", "710000000000000300", root?.id ?? "");
		await transport.waitForPosts((text) => text.startsWith("ECHO after restart"));
		expect(second.store.getInbound(`${CHANNEL}:710000000000000300`)?.originKey).toBe("jabbu/work/persist");
	});
});

// a new lane session starts with its acceptance criteria as omp todos. The automatic
// nudge of a claim-less turn (B) was removed.

const NUDGE_ACCEPTANCE = ['README 한 줄 [check: command ["bun","test"]]', "문서 갱신"];

/** A lane harness over `extra` (closed after the test) with lane `title` of `NUDGE_ACCEPTANCE` started and settled. */
async function nudgeLane(title: string, extra: LaneHarnessExtra = {}) {
	const h = laneHarness(home.dir, extra);
	closers.push(h);
	h.transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
	const lane = await startLane(h, title, { acceptance: NUDGE_ACCEPTANCE });
	await h.settle();
	return { h, lane };
}

/** Ends the lane's held turn normally; resolves once the manager handled the end and whatever it routed. */
async function endTurn(h: LaneHarness, driver: FakeOmpDriver | undefined) {
	const settled = h.turnSettled();
	driver?.release();
	const info = await settled;
	await h.settle();
	return info;
}

describe("lane todos (set_todos)", () => {
	test("AC-1/AC-4: the first turn of a new lane plants the criteria then the wrap-up, once, before its prompt", async () => {
		const { h, lane } = await nudgeLane("todos");
		const driver = h.drivers.get(lane.originKey);
		expect(driver?.calls.slice(0, 3)).toEqual(["openSession", "setTodos", expect.stringMatching(/^prompt:/)]);
		expect(driver?.todos).toEqual([
			[
				{
					name: "수락기준",
					tasks: [
						{ content: "AC-1: README 한 줄", status: "pending" },
						{ content: "AC-2: 문서 갱신", status: "pending" },
					],
				},
				{
					name: "마무리",
					tasks: [
						{ content: "변경 모두 커밋", status: "pending" },
						{ content: "jabbu_claim_done 호출", status: "pending" },
					],
				},
			],
		]);
		// The prompt keeps the criteria text: the todos are added, never instead of it.
		const prompt = h.prompts(lane.originKey)[0] ?? "";
		expect(prompt).toContain("수락기준:");
		expect(prompt).toContain("- AC-1: README 한 줄");
	});

	test("AC-1: without criteria only the wrap-up phase; every task is pending", () => {
		expect(buildLaneTodos([])).toEqual([
			{
				name: "마무리",
				tasks: [
					{ content: "변경 모두 커밋", status: "pending" },
					{ content: "jabbu_claim_done 호출", status: "pending" },
				],
			},
		]);
		for (const phase of buildLaneTodos([{ id: "AC-1", text: "x [check: file a.txt]" }])) {
			for (const task of phase.tasks) expect(task.status).toBe("pending");
		}
	});

	test("AC-4: a refused set_todos is a warning only — the first prompt still goes out", async () => {
		const drivers = new Map<string, FakeOmpDriver>();
		const sessions = new FakeSessionStore();
		const { h, lane } = await nudgeLane("plant-fail", {
			driver: (origin, sessionDir) => {
				const driver = new FakeOmpDriver({
					sessionDir,
					store: sessions,
					holdTurns: true,
					setTodosError: new OmpDriverError("rpc_error", "unknown command set_todos"),
				});
				drivers.set(origin, driver);
				return driver;
			},
		});
		const driver = drivers.get(lane.originKey);
		expect(driver?.calls.filter((call) => call === "setTodos")).toHaveLength(1);
		expect(driver?.calls.some((call) => call.startsWith("prompt:") && call.includes("수락기준:"))).toBe(true);
		expect(h.logs.some((line) => line.includes("lane_set_todos_failed"))).toBe(true);
	});

	test("AC-4: the agy driver accepts set_todos without doing anything and logs it", async () => {
		const logs: string[] = [];
		const log = createLogger({ sink: (line) => logs.push(line), clock: { now: () => START }, redact });
		const phases = buildLaneTodos([{ id: "AC-1", text: "x" }]);
		const root = mkdtempSync(join(tmpdir(), "jabbu-plant-drivers-"));
		repos.push(root);
		await new AgyOmpDriver({
			agyExecutable: join(root, "no-agy"),
			cwd: root,
			sessionDir: join(root, "a"),
			log,
		}).setTodos(phases);
		expect(logs.filter((line) => line.includes("set_todos_unsupported"))).toHaveLength(1);
	});
});

describe("lane turn end without a done claim", () => {
	test("AC-2: the core sends nothing: no nudge prompt, no nudge row, no lane history entry", async () => {
		const { h, lane } = await nudgeLane("no-nudge");
		await endTurn(h, h.drivers.get(lane.originKey));
		expect(h.prompts(lane.originKey).filter((call) => call.includes("[자동 재촉"))).toHaveLength(0);
		expect(h.store.listInbound().filter((row) => row.platformMessageId.startsWith(`lane:${lane.name}:nudge:`))).toEqual(
			[],
		);
		expect(h.store.getLane(lane.name)?.history.some((entry) => entry.event.includes("nudge"))).toBe(false);
		expect(h.store.getLane(lane.name)?.status).toBe("working");
	});
});

describe("spacedPathRefusal", () => {
	const dirs = new Set(["/a/my", "/a/my proj", "/a/my proj folder"]);
	const isDir = (path: string) => dirs.has(path);

	test("a brief that continues the path into an existing directory is refused, naming both paths", () => {
		for (const brief of ["proj", "proj 폴더 고쳐줘", "proj folder\n자세히"]) {
			const refusal = spacedPathRefusal("/a/my", brief, isDir);
			expect(refusal).toContain("`/a/my`");
			expect(refusal).toContain("/a/my proj");
		}
	});

	test("an ordinary brief, an empty brief, or a longer path that is no directory is not refused", () => {
		expect(spacedPathRefusal("/a/my", "로그인 버그 수정", isDir)).toBeUndefined();
		expect(spacedPathRefusal("/a/my", "", isDir)).toBeUndefined();
		expect(spacedPathRefusal("/a/my", "\nproj", isDir)).toBeUndefined();
		expect(spacedPathRefusal("/a/other", "proj", isDir)).toBeUndefined();
	});
});
