import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DiscordCallError } from "../src/channel/discord-errors";
import type { DiscordChannelConfig, JabbuConfig } from "../src/config";
import { AUTO_FOLLOWUP_MAX_CHARS } from "../src/core/mailbox-types";
import { parseThreadRef } from "../src/core/normalize";
import type { Daemon } from "../src/daemon/daemon";
import { buildLaneOutcomeCard } from "../src/lanes/card";
import type { IntegrityRefusal } from "../src/lanes/integrity";
import {
	cleanUp,
	createLaneLander,
	type LandHooks,
	type LandLane,
	type LandRequest,
	laneLandBlockers,
	QA_FAIL,
	QA_MISSING,
	REVIEW_BLOCK,
	REVIEW_MISSING,
} from "../src/lanes/land";
import { LAND_PROBE_BACKSTOP_MS } from "../src/lanes/land-outside";
import { collectLaneDiff } from "../src/lanes/lane-diff";
import { CLAIM_GRACE_MS } from "../src/lanes/manager-constants";
import { resetRunMeta } from "../src/lanes/proof-card-guard";
import { appendFollowups } from "../src/lanes/scope";
import { INCONCLUSIVE_APPROVED } from "../src/lanes/status";
import { classifyClosedLaneMessage } from "../src/lanes/trigger";
import { defaultGit, type GitResult, type GitRunner, verifyClaim } from "../src/lanes/verify";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import type { LaneChanges, LaneQa, LaneReview } from "../src/store/lane-meta";
import type { LaneRow } from "../src/store/lane-rows";
import { createTaskHostOps, type TaskHostOps } from "../src/tasks/host";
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
import type { FakeDiscordCall } from "./helpers/discord-fake-transport";
import { testDaemon } from "./helpers/disk";
import { commitIn, git, makeRepo } from "./helpers/git-fixtures";
import { LANE_START, type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { trackedRealTempDir } from "./helpers/tracked-temp-dir";

// Lane landing: every git effect below is a real git repository in a temp
// directory with a local bare repository as `origin`; nothing leaves this machine.

const CHECK_A = 'a.txt가 있다 [check: command ["sh","-c","test -f a.txt"]]';
const NO_CHECK = "README를 다듬는다";

type Post = Extract<FakeDiscordCall, { method: "createMessage" }>;

let home: TestHome;
let repos: string[];
let scratch: string[];
let daemons: Daemon[];

beforeEach(() => {
	home = makeHome("jabbu-lane-land-home-");
	repos = [];
	scratch = [];
	daemons = [];
});

afterEach(async () => {
	for (const daemon of daemons) await daemon.stop();
	home.remove();
	for (const repo of repos) removeRepoAndWorktrees(repo);
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (prefix: string): string => trackedRealTempDir(scratch, prefix);

const baseOf = (repo: string): string => git(repo, "symbolic-ref", "--short", "HEAD");
const headOf = (repo: string, ref = "HEAD"): string => git(repo, "rev-parse", ref);

/** A local bare repository added to `repo` as `origin`, holding its current branch. */
function addOrigin(repo: string): string {
	const bare = tempDir("jabbu-lane-land-bare-");
	git(bare, "init", "-q", "--bare");
	git(repo, "remote", "add", "origin", bare);
	git(repo, "push", "-q", "origin", baseOf(repo));
	return bare;
}

function repoWithOrigin(): { repo: string; bare: string; base: string } {
	const repo = makeRepo(repos);
	return { repo, bare: addOrigin(repo), base: baseOf(repo) };
}

/** The real landing over `git`; every worktree removal is appended to `removals` (the last step of a landing). */
function realLander(git: GitRunner = defaultGit, removals: string[][] = []): LandLane {
	return createLaneLander({
		git,
		pushGit: git,
		removeWorktree: (input) => {
			removals.push(["removeWorktree", input.branch]);
			return createTaskHostOps().removeWorktree(input);
		},
	});
}

/** The real landing with every call counted. */
function countingLand(git?: GitRunner): { land: LandLane; calls: LandRequest[] } {
	const real = realLander(git);
	const calls: LandRequest[] = [];
	return {
		calls,
		land: (request, hooks) => {
			calls.push(request);
			return real(request, hooks);
		},
	};
}

/** `defaultGit` with every argv recorded; `intercept` may replace one call (to fail after it ran). */
function recordingGit(intercept?: (args: string[], run: () => Promise<GitResult>) => Promise<GitResult>) {
	const calls: string[][] = [];
	const run: GitRunner = (args) => {
		calls.push(args);
		return intercept === undefined ? defaultGit(args) : intercept(args, () => defaultGit(args));
	};
	const count = (...words: string[]) => calls.filter((args) => words.every((word) => args.includes(word))).length;
	return { git: run, calls, count };
}

/** The real host ops with every `runCheck` counted. */
function countingOps(): { ops: TaskHostOps; checks: () => number } {
	const real = createTaskHostOps();
	let checks = 0;
	return {
		checks: () => checks,
		ops: {
			...real,
			runCheck(input) {
				checks += 1;
				return real.runCheck(input);
			},
		},
	};
}

async function closeLane(
	h: LaneHarness,
	repo: string,
	over: { title?: string; acceptance?: string[]; risk?: string; file?: string; summary?: string } = {},
): Promise<{ lane: LaneRow; sha: string }> {
	const started = await startLandLane(h, repo, over);
	const sha = commitIn(started.cwd, over.file ?? "a.txt");
	expect(
		await h.manager.claimDone(started.originKey, {
			repo: started.cwd,
			commit: "HEAD",
			summary: over.summary ?? "a.txt 추가",
		}),
	).toContain("검증 통과");
	await h.settle();
	return { lane: requireLane(h, started.name), sha };
}

async function startLandLane(
	h: LaneHarness,
	repo: string,
	over: { title?: string; acceptance?: string[]; risk?: string } = {},
) {
	const started = await h.manager.start({
		title: over.title ?? "land",
		cwd: repo,
		channel: CHANNEL,
		acceptance: over.acceptance ?? [CHECK_A],
		risk: over.risk ?? "L2",
	});
	await h.settle();
	return started;
}

function autoLandHarness(
	extra: Parameters<typeof laneHarness>[1] = {},
	policyOver: { maxRisk?: "L1" | "L2" | "L3" } = {},
) {
	const { repo, bare, base } = repoWithOrigin();
	const counted = countingLand();
	const h = laneHarness(home.dir, {
		land: counted.land,
		autoLandPolicy: () => ({ repos: [repo], maxRisk: policyOver.maxRisk ?? "L2" }),
		...extra,
	});
	return { repo, bare, base, counted, h };
}

/** The test home's config with lanes opening in the server channel `CHANNEL` (the DM has no lane channel of its own). */
function laneConfig(): JabbuConfig {
	return {
		...home.config,
		channels: { discord: { ...(home.config.channels.discord as DiscordChannelConfig), laneChannelId: CHANNEL } },
	};
}

function requireLane(h: LaneHarness, name: string): LaneRow {
	const lane = h.store.getLane(name);
	if (lane === undefined) throw new Error(`no lane ${name}`);
	return lane;
}

const rootIdOf = (lane: LaneRow): string => parseThreadRef(lane.threadRef)?.threadTs ?? "";

/** Everything posted into the lane's thread except its `⏳` status message: the Outcome cards. */
const cardPosts = (transport: WaitingDiscordTransport, lane: LaneRow): Post[] =>
	transport.posts().filter((post) => post.channelId === rootIdOf(lane) && post.id !== lane.meta.statusTs);

/** What a posted message shows now: its last edit, or the post itself. */
function shownNow(transport: WaitingDiscordTransport, id: string): { text: string; components: string } {
	const edit = transport.calls.findLast((call) => call.method === "editMessage" && call.messageId === id);
	const post = transport.posts().find((call) => call.id === id);
	const shown = edit?.method === "editMessage" ? edit : post;
	return { text: shown?.content ?? "", components: JSON.stringify(shown?.components ?? []) };
}

/** Resolves once `name`'s Outcome card ts is written to the lane (subscribed before the close that posts it). */
function cardRecorded(store: Store, name: string, timeoutMs = 10_000): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const original = store.patchLane.bind(store);
	const restore = () => {
		clearTimeout(timer);
		store.patchLane = original;
	};
	const timer = setTimeout(() => {
		restore();
		reject(new Error(`lane ${name}: no card recorded`));
	}, timeoutMs);
	store.patchLane = (...args) => {
		const row = original(...args);
		if (row.name === name && row.meta.land?.cardTs !== undefined) {
			restore();
			resolve();
		}
		return row;
	};
	return promise;
}

const mergeId = (lane: LaneRow): string => `jabbu:lane:merge:${lane.name}`;
const discardId = (lane: LaneRow): string => `jabbu:lane:discard:${lane.name}`;
const rootUpdates = (transport: WaitingDiscordTransport, lane: LaneRow): string[] =>
	transport.calls.flatMap((call) =>
		call.method === "editMessage" && call.messageId === rootIdOf(lane) ? [call.content ?? ""] : [],
	);

describe("landLane: ff merge, push, cleanup (AC-1)", () => {
	test("a closed ff-able lane: the checked-out base branch moves by `merge --ff-only`, preSha is recorded, the worktree and lane branch are gone, state landed", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const before = headOf(repo);
		const rec = recordingGit();
		const h = laneHarness(home.dir, { land: realLander(rec.git) });
		const { lane, sha } = await closeLane(h, repo);
		expect(lane.meta.land).toMatchObject({ state: "pending", attempts: 0 });
		expect(rootUpdates(h.transport, lane).at(-1)).toBe("🔍 land");
		expect(existsSync(lane.meta.worktree ?? "")).toBe(true);

		const outcome = await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(outcome.handled).toBe(true);
		const landed = requireLane(h, lane.name);
		expect(landed.status).toBe("closed");
		expect(landed.meta.land).toMatchObject({ state: "landed", preSha: before, pushed: `origin/${base}` });
		expect(rec.count("merge", "--ff-only", sha)).toBe(1);
		expect(rec.count("update-ref")).toBe(0);
		// The live checkout followed the merge: HEAD is the claim and the file is in the working tree.
		expect(headOf(repo)).toBe(sha);
		expect(baseOf(repo)).toBe(base);
		expect(existsSync(join(repo, "a.txt"))).toBe(true);
		expect(git(repo, "status", "--porcelain")).toBe("");
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
		expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
		expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).toBe("");
		expect(rootUpdates(h.transport, lane).at(-1)).toBe("✅ land");
		h.close();
	});
});

describe("landLane: the live checkout is left alone or refuses (AC-2)", () => {
	test("another branch is checked out: only the base ref moves by `update-ref`; HEAD, index and working tree are untouched", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const before = headOf(repo);
		const rec = recordingGit();
		const h = laneHarness(home.dir, { land: realLander(rec.git) });
		const { lane, sha } = await closeLane(h, repo);
		git(repo, "checkout", "-q", "-b", "other");
		writeFileSync(join(repo, "wip.txt"), "wip\n");
		const statusBefore = git(repo, "status", "--porcelain");

		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "landed", preSha: before });
		expect(headOf(repo, `refs/heads/${base}`)).toBe(sha);
		expect(baseOf(repo)).toBe("other");
		expect(headOf(repo)).toBe(before);
		expect(git(repo, "status", "--porcelain")).toBe(statusBefore);
		expect(existsSync(join(repo, "a.txt"))).toBe(false);
		expect(rec.count("update-ref", `refs/heads/${base}`, sha, before)).toBe(1);
		expect(rec.count("merge", "--ff-only")).toBe(0);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
		h.close();
	});

	test("the checked-out base branch is dirty: nothing changes, state blocked with the reason, the card keeps its buttons", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const before = headOf(repo);
		const h = laneHarness(home.dir);
		const { lane } = await closeLane(h, repo);
		writeFileSync(join(repo, "README.md"), "edited by somebody\n");

		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		const blocked = requireLane(h, lane.name);
		expect(blocked.meta.land?.state).toBe("blocked");
		expect(blocked.meta.land?.reason).toContain("README.md");
		expect(headOf(repo, `refs/heads/${base}`)).toBe(before);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(before);
		expect(git(repo, "status", "--porcelain")).toContain("README.md");
		expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
		expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).not.toBe("");
		const card = shownNow(h.transport, blocked.meta.land?.cardTs ?? "");
		expect(card.text).toContain("README.md");
		expect(card.components).toContain(mergeId(lane));
		expect(card.components).toContain(discardId(lane));

		// The owner cleans the checkout and asks again: a blocked lane lands.
		git(repo, "checkout", "-q", "--", "README.md");
		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
		h.close();
	});
});

describe("landLane: the base branch moved ahead (AC-3)", () => {
	test("not ff-able: base and remote unchanged; the core rebases the lane and runs the checks again; the second refusal is blocked", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const ops = countingOps();
		const h = laneHarness(home.dir, { hostOps: ops.ops });
		const { lane, sha } = await closeLane(h, repo);
		expect(ops.checks()).toBe(1);
		const ahead = commitIn(repo, "elsewhere.txt");
		const remoteBefore = headOf(bare, `refs/heads/${base}`);

		const outcome = await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(outcome.text).toContain("코어가");
		const rebased = headOf(lane.cwd);
		expect(rebased).not.toBe(sha);
		expect(headOf(lane.cwd, "HEAD~1")).toBe(ahead);
		expect(h.steers(lane.originKey)).toHaveLength(0);
		expect(ops.checks()).toBe(2);
		const reclaimed = requireLane(h, lane.name);
		expect(reclaimed.status).toBe("closed");
		expect(reclaimed.meta.sha).toBe(rebased);
		expect(reclaimed.meta.claim?.summary).toBe(`a.txt 추가 (코어 rebase ${sha.slice(0, 12)}→${rebased.slice(0, 12)})`);
		expect(reclaimed.meta.land).toMatchObject({ state: "pending", attempts: 1 });
		expect(reclaimed.history.find((entry) => entry.event === "core_rebased")?.detail).toBe(
			`${sha.slice(0, 12)}→${rebased.slice(0, 12)}`,
		);
		// The owner's request does not land by itself: the base and the remote wait for the next 머지.
		expect(headOf(repo, `refs/heads/${base}`)).toBe(ahead);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(remoteBefore);

		// The base moved again before this landing: the second refusal goes to the owner instead of the core or the lane.
		const aheadAgain = commitIn(repo, "elsewhere-2.txt");
		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		const blocked = requireLane(h, lane.name);
		expect(blocked.status).toBe("closed");
		expect(blocked.meta.land).toMatchObject({ state: "blocked", attempts: 2 });
		expect(headOf(lane.cwd)).toBe(rebased);
		expect(headOf(repo, `refs/heads/${base}`)).toBe(aheadAgain);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(remoteBefore);
		expect(h.steers(lane.originKey)).toHaveLength(0);
		const told = blocked.history.filter((entry) => entry.event === "land_blocked");
		const warned = h.logs.filter((line) => line.includes("lane_land_blocked"));

		// The same claim sha blocking again is the same block: the card and the reply still tell, history and log don't.
		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		const again = requireLane(h, lane.name);
		expect(again.meta.land).toMatchObject({ state: "blocked", attempts: 3 });
		expect(again.history.filter((entry) => entry.event === "land_blocked")).toEqual(told);
		expect(h.logs.filter((line) => line.includes("lane_land_blocked"))).toEqual(warned);
		expect(told).toHaveLength(1);
		h.close();
	});

	test("frozen: the owner's not-ff landing sends the lane back to work, the core does not rebase and the steer is held (qa50b M-2)", async () => {
		const { repo } = repoWithOrigin();
		let frozen = false;
		const h = laneHarness(home.dir, {
			frozen: () => (frozen ? { since: "2027-01-15T00:00:00.000Z", reason: "", by: "test" } : undefined),
		});
		const { lane, sha } = await closeLane(h, repo);
		commitIn(repo, "elsewhere.txt");
		frozen = true;
		const outcome = await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		const working = requireLane(h, lane.name);
		expect(working.status).toBe("working");
		expect(working.history.some((entry) => entry.event === "core_rebased")).toBe(false);
		expect(headOf(lane.cwd)).toBe(sha);
		expect(h.steers(lane.originKey)).toHaveLength(0);
		expect(h.logs.some((line) => line.includes("event=lane_send_held_frozen"))).toBe(true);
		expect(outcome.text).toContain("동결");
		h.close();
	});
});

/** Commits `file` in `dir` with content of its own: a lane that added `file` too conflicts with it on a rebase. */
function conflictIn(dir: string, file = "a.txt"): string {
	writeFileSync(join(dir, file), "written on the base branch\n");
	git(dir, "add", "--", file);
	git(dir, "commit", "-q", "-m", `conflicting ${file}`);
	return headOf(dir);
}

/** Rejects after `ms` unless `promise` settles first (an event a test waits for). */
function within<T>(promise: Promise<T>, ms = 10_000): Promise<T> {
	let timer: Timer | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`not within ${ms}ms`)), ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** The lane worktree is back where it was: on its branch at `sha`, clean, and no rebase in progress. */
function expectRestored(lane: LaneRow, sha: string): void {
	const worktree = lane.meta.worktree ?? "";
	expect(headOf(worktree)).toBe(sha);
	expect(git(worktree, "symbolic-ref", "HEAD")).toBe(`refs/heads/${lane.meta.branch}`);
	expect(git(worktree, "status", "--porcelain")).toBe("");
	for (const dir of ["rebase-merge", "rebase-apply"]) {
		expect(existsSync(git(worktree, "rev-parse", "--path-format=absolute", "--git-path", dir))).toBe(false);
	}
}

/** The rebase steer went to the lane exactly once. */
function expectSteered(h: LaneHarness, lane: LaneRow, base: string): void {
	const steers = h.steers(lane.originKey);
	expect(steers).toHaveLength(1);
	expect(steers[0]).toContain("rebase");
	expect(steers[0]).toContain(base);
	expect(steers[0]).toContain("jabbu_claim_done");
	expect(requireLane(h, lane.name).status).toBe("working");
	expect(requireLane(h, lane.name).history.some((entry) => entry.event === "core_rebased")).toBe(false);
}

describe("the core rebases a not-ff lane first", () => {
	test("AC-1: no conflict under an auto-merge policy: no rebase prompt, the core-rebased commit is judged with its checks again, closed and merged", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const ops = countingOps();
		const counted = countingLand();
		const h = laneHarness(home.dir, {
			hostOps: ops.ops,
			land: counted.land,
			autoLandPolicy: () => ({ repos: [repo], maxRisk: "L2" }),
		});
		const started = await h.manager.start({
			title: "core rebase",
			cwd: repo,
			channel: CHANNEL,
			acceptance: [CHECK_A],
			risk: "L2",
		});
		await h.settle();
		const sha = commitIn(started.cwd, "a.txt");
		// Another landing moved the base branch while this lane worked.
		const ahead = commitIn(repo, "elsewhere.txt");
		expect(
			await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "a.txt 추가" }),
		).toContain("검증 통과");
		await h.settle();

		const landed = requireLane(h, started.name);
		expect(h.steers(started.originKey)).toHaveLength(0);
		expect(counted.calls).toHaveLength(2);
		expect(ops.checks()).toBe(2);
		expect(landed.status).toBe("closed");
		expect(landed.meta.land).toMatchObject({ state: "landed", attempts: 1, pushed: `origin/${base}` });
		const rebased = landed.meta.sha ?? "";
		expect(rebased).not.toBe(sha);
		expect(counted.calls[1]?.sha).toBe(rebased);
		expect(headOf(repo, `refs/heads/${base}`)).toBe(rebased);
		expect(headOf(repo, `${rebased}~1`)).toBe(ahead);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(rebased);
		expect(existsSync(join(repo, "a.txt"))).toBe(true);
		expect(existsSync(join(repo, "elsewhere.txt"))).toBe(true);
		expect(landed.history.map((entry) => entry.event)).toEqual(
			expect.arrayContaining(["land_not_ff", "core_rebased", "claim", "closed", "landed"]),
		);
		expect(h.logs.some((line) => line.includes("event=lane_core_rebased"))).toBe(true);
		h.close();
	});

	test("AC-2: a conflict: the worktree is back at the claim (clean, no rebase in progress) and the lane gets the rebase prompt", async () => {
		const { repo, base } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo);
		const ahead = conflictIn(repo);

		const outcome = await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expectRestored(lane, sha);
		expectSteered(h, lane, base);
		expect(outcome.text).toContain("코어 rebase 안 함: 충돌");
		expect(headOf(repo, `refs/heads/${base}`)).toBe(ahead);
		expect(h.manager.isCoreRebasing(lane.originKey)).toBe(false);
		h.close();
	});

	test("AC-2b: a rebase steer that never lands tells the thread, fixes the card and leaves the lane working (r41 F1)", async () => {
		const { repo, base } = repoWithOrigin();
		const h = laneHarness(home.dir, { routeFails: (record) => record.platformMessageId.includes(":rebase:") });
		const { lane, sha } = await closeLane(h, repo);
		// The tick announces the Outcome card; the owner's landing then has one to fix on a failed steer.
		await h.manager.tick();
		await h.settle();
		const cardTs = requireLane(h, lane.name).meta.land?.cardTs;
		expect(cardTs).toBeString();
		const ahead = conflictIn(repo);

		const outcome = await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expectRestored(lane, sha);
		expect(h.steers(lane.originKey)).toHaveLength(0);
		expect(requireLane(h, lane.name).status).toBe("working");
		expect(outcome.text).toContain("코어 rebase 안 함: 충돌");
		expect(outcome.text).toContain("rebase 안내를 레인에 보내지 못했습니다");
		expect(outcome.text).toContain("이 스레드에 직접 rebase를 지시하세요");
		const warnings = h.transport
			.posts()
			.filter((post) => (post.content ?? "").includes("rebase 안내를 레인에 보내지 못했습니다"));
		expect(warnings).toHaveLength(1);
		// The card no longer asserts a rebase the lane was never told to do (the land record itself is
		// reset by the trip back to working, so the ts was captured before the landing).
		if (cardTs !== undefined) {
			expect(shownNow(h.transport, cardTs).text).toContain("rebase 안내를 레인에 보내지 못했습니다");
			expect(shownNow(h.transport, cardTs).text).not.toContain("rebase하고 있습니다");
		}
		expect(headOf(repo, `refs/heads/${base}`)).toBe(ahead);
		expect(h.manager.isCoreRebasing(lane.originKey)).toBe(false);
		expect(h.logs.some((line) => line.includes("lane_land_rebase_send_failed"))).toBe(true);
		h.close();
	});

	test("AC-3: the lane's turn started before the rebase: the core leaves the worktree alone and prompts the lane", async () => {
		const { repo, base } = repoWithOrigin();
		let busy = false;
		const real = realLander();
		const h = laneHarness(home.dir, {
			laneBusy: () => busy,
			// The landing ran idle; a message starts a lane turn right as it returns not-ff.
			land: async (request, hooks) => {
				const result = await real(request, hooks);
				busy = true;
				return result;
			},
		});
		const { lane, sha } = await closeLane(h, repo);
		commitIn(repo, "elsewhere.txt");

		const outcome = await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expectRestored(lane, sha);
		expectSteered(h, lane, base);
		expect(outcome.text).toContain("레인 턴 진행 중");
		h.close();
	});

	test("AC-3: a detached HEAD in the lane worktree: the core does not rebase and prompts the lane", async () => {
		const { repo, base } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo);
		const worktree = lane.meta.worktree ?? "";
		git(worktree, "checkout", "-q", "--detach");
		commitIn(repo, "elsewhere.txt");

		const outcome = await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(headOf(worktree)).toBe(sha);
		expect(headOf(repo, `refs/heads/${lane.meta.branch}`)).toBe(sha);
		expect(() => git(worktree, "symbolic-ref", "-q", "HEAD")).toThrow();
		expectSteered(h, lane, base);
		expect(outcome.text).toContain("detached HEAD");
		h.close();
	});

	test("AC-4: every lane commit is already in the base branch: the worktree is reset to oldSha and the lane is prompted", async () => {
		const { repo, base } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo);
		// The same patch reached the base branch as another commit: a rebase drops the lane's commit.
		commitIn(repo, "elsewhere.txt");
		git(repo, "cherry-pick", sha);
		const ahead = headOf(repo);

		const outcome = await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expectRestored(lane, sha);
		expectSteered(h, lane, base);
		expect(outcome.text).toContain("빈 rebase");
		expect(headOf(repo, `refs/heads/${base}`)).toBe(ahead);
		h.close();
	});

	test("AC-4: an empty rebase with a hidden edit: the reset is skipped, the edit survives, and the lane is prompted", async () => {
		const { repo, base } = repoWithOrigin();
		let worktree = "";
		const h = laneHarness(home.dir, {
			rebaseGit: async (args) => {
				if (args.includes("rebase") && !args.includes("--abort")) {
					// The edit lands after the landing's drift check: hidden from `git status` by the flag.
					writeFileSync(join(worktree, "a.txt"), "hidden edit\n");
					git(worktree, "update-index", "--assume-unchanged", "a.txt");
				}
				// The harness default's throwaway identity: the rebase commits, and a bare HOME has no git config.
				return defaultGit(["-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
			},
		});
		const { lane, sha } = await closeLane(h, repo);
		worktree = lane.meta.worktree ?? "";
		// The same patch reached the base branch as another commit: a rebase drops the lane's commit.
		commitIn(repo, "elsewhere.txt");
		git(repo, "cherry-pick", sha);
		const ahead = headOf(repo);

		const outcome = await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(outcome.text).toContain("빈 rebase");
		expect(outcome.text).toContain("reset --hard를 건너뜀");
		expect(outcome.text).not.toContain("되돌리기 실패");
		// The branch stays at the rebased tip (the base tip), not oldSha; the hidden edit is intact.
		expect(headOf(worktree)).toBe(ahead);
		expect(readFileSync(join(worktree, "a.txt"), "utf8")).toBe("hidden edit\n");
		expect(git(worktree, "ls-files", "-v", "a.txt")).toMatch(/^h /);
		expect(git(worktree, "status", "--porcelain")).toBe("");
		expectSteered(h, lane, base);
		expect(headOf(repo, `refs/heads/${base}`)).toBe(ahead);
		h.close();
	});

	test("AC-4b: the rebase call throws (git timed out): the lane is prompted and isCoreRebasing is cleared", async () => {
		const { repo, base } = repoWithOrigin();
		const h = laneHarness(home.dir, {
			rebaseGit: (args) =>
				args.includes("rebase") && !args.includes("--abort")
					? Promise.reject(new Error("git timed out"))
					: defaultGit(args),
		});
		const { lane, sha } = await closeLane(h, repo);
		commitIn(repo, "elsewhere.txt");

		const outcome = await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expectRestored(lane, sha);
		expectSteered(h, lane, base);
		expect(outcome.text).toContain("git 오류");
		expect(h.manager.isCoreRebasing(lane.originKey)).toBe(false);
		h.close();
	});

	test("AC-4b: the rebase stops on a conflict, then throws, and the abort throws: the lane is still prompted and the card warns", async () => {
		const { repo, base } = repoWithOrigin();
		const h = laneHarness(home.dir, {
			rebaseGit: async (args) => {
				if (args.includes("--abort")) throw new Error("git spawn failed");
				if (!args.includes("rebase")) return defaultGit(args);
				await defaultGit(["-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
				throw new Error("git timed out");
			},
		});
		const { lane } = await closeLane(h, repo);
		conflictIn(repo);

		const outcome = await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expectSteered(h, lane, base);
		expect(outcome.text).toContain("되돌리기 실패");
		expect(h.logs.some((line) => line.includes("event=lane_core_rebase_abort_failed"))).toBe(true);
		expect(h.manager.isCoreRebasing(lane.originKey)).toBe(false);
		h.close();
	});

	test("AC-4b: the rebase refuses over a hidden edit and the abort has nothing to abort: no false abort warning", async () => {
		const { repo, base } = repoWithOrigin();
		let worktree = "";
		const h = laneHarness(home.dir, {
			rebaseGit: async (args) => {
				if (args.includes("rebase") && !args.includes("--abort")) {
					// The edit lands after the landing's drift check: hidden from `git status` by the flag.
					writeFileSync(join(worktree, "a.txt"), "hidden edit\n");
					git(worktree, "update-index", "--assume-unchanged", "a.txt");
				}
				// The harness default's throwaway identity: the rebase commits, and a bare HOME has no git config.
				return defaultGit(["-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
			},
		});
		const { lane, sha } = await closeLane(h, repo);
		worktree = lane.meta.worktree ?? "";
		// The base branch touches the same file, so the rebase refuses before it starts.
		writeFileSync(join(repo, "a.txt"), "a.txt on base\n");
		git(repo, "add", "a.txt");
		git(repo, "commit", "-q", "-m", "touch a.txt");

		const outcome = await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(outcome.text).toContain("충돌");
		expect(outcome.text).not.toContain("되돌리기 실패");
		expect(h.logs.some((line) => line.includes("event=lane_core_rebase_abort_failed"))).toBe(false);
		// The worktree is back at the claim with the hidden edit intact; nothing is mid-rebase.
		expect(headOf(worktree)).toBe(sha);
		expect(readFileSync(join(worktree, "a.txt"), "utf8")).toBe("hidden edit\n");
		expect(git(worktree, "ls-files", "-v", "a.txt")).toMatch(/^h /);
		expectSteered(h, lane, base);
		expect(h.manager.isCoreRebasing(lane.originKey)).toBe(false);
		h.close();
	});

	test("AC-4c: while the core rebases the origin is held (a message stays pending); after it, not held and the message is dispatched", async () => {
		const { repo } = repoWithOrigin();
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const h = laneHarness(home.dir, {
			rebaseGit: async (args) => {
				if (args.includes("rebase") && !args.includes("--abort")) {
					entered.resolve();
					await gate.promise;
				}
				// The harness default's throwaway identity: the rebase commits, and a bare HOME has no git config.
				return defaultGit(["-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
			},
		});
		const { lane } = await closeLane(h, repo);
		commitIn(repo, "elsewhere.txt");

		const landing = h.manager.requestLand(lane.name, "owner");
		await within(entered.promise);
		expect(h.manager.isCoreRebasing(lane.originKey)).toBe(true);
		const text = "rebase 중에 보낸 오너 메시지";
		await h.route({
			platformMessageId: "owner-during-rebase",
			originKey: lane.originKey,
			ownerVerified: true,
			text,
			threadRef: lane.threadRef,
		});
		const delivered = () => h.drivers.get(lane.originKey)?.calls.some((call) => call.includes(text)) ?? false;
		expect(delivered()).toBe(false);
		expect(h.store.listInbound({ originKey: lane.originKey, state: "pending" }).map((row) => row.textRef)).toContain(
			text,
		);

		gate.resolve();
		expect((await landing).text).toContain("코어가");
		await h.settle();
		expect(h.manager.isCoreRebasing(lane.originKey)).toBe(false);
		expect(delivered()).toBe(true);
		h.close();
	});
});

describe("landLane: push policy, refusal, serial landings, resume (AC-4)", () => {
	test("an auto-merge in taskAutoLand.repos pushes; the same lane outside repos is not merged and not pushed", async () => {
		const inside = repoWithOrigin();
		const outside = repoWithOrigin();
		const counted = countingLand();
		const h = laneHarness(home.dir, {
			land: counted.land,
			autoLandPolicy: () => ({ repos: [inside.repo], maxRisk: "L2" }),
		});
		const a = await closeLane(h, inside.repo, { title: "inside" });
		expect(requireLane(h, a.lane.name).meta.land?.state).toBe("landed");
		expect(headOf(inside.bare, `refs/heads/${inside.base}`)).toBe(a.sha);
		expect(counted.calls).toHaveLength(1);
		expect(counted.calls[0]?.push).toBe(true);

		const before = headOf(outside.bare, `refs/heads/${outside.base}`);
		const b = await closeLane(h, outside.repo, { title: "outside" });
		expect(requireLane(h, b.lane.name).meta.land?.state).toBe("pending");
		expect(counted.calls).toHaveLength(1);
		expect(headOf(outside.repo, `refs/heads/${outside.base}`)).toBe(before);
		expect(headOf(outside.bare, `refs/heads/${outside.base}`)).toBe(before);
		h.close();
	});

	test("an owner-requested landing outside repos pushes once and the card names origin/<baseBranch>", async () => {
		const elsewhere = makeRepo(repos);
		const { repo, bare, base } = repoWithOrigin();
		const rec = recordingGit();
		const h = laneHarness(home.dir, {
			land: realLander(rec.git),
			autoLandPolicy: () => ({ repos: [elsewhere], maxRisk: "L2" }),
		});
		const { lane, sha } = await closeLane(h, repo);
		expect(requireLane(h, lane.name).meta.land?.state).toBe("pending");
		expect(rec.count("push")).toBe(0);

		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		const landed = requireLane(h, lane.name);
		expect(landed.meta.land).toMatchObject({ state: "landed", pushed: `origin/${base}` });
		expect(rec.count("push")).toBe(1);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
		expect(shownNow(h.transport, landed.meta.land?.cardTs ?? "").text).toContain(`origin/${base}`);
		h.close();
	});

	test("a push to a live checkout origin with a permissive receive config: refused before the merge, nothing moves", async () => {
		const repo = makeRepo(repos);
		const live = makeRepo(repos);
		const base = baseOf(repo);
		// `live` is a checked-out repository, not a bare one. This VM's git wrapper strips `receive.denyCurrentBranch`
		// from a repo's config on any git run, so the permissive value is stubbed at the read instead of set for real.
		git(repo, "remote", "add", "origin", live);
		const rec = recordingGit(async (args, run) =>
			args.includes("receive.denyCurrentBranch") ? { code: 0, stdout: "ignore\n", stderr: "" } : run(),
		);
		const h = laneHarness(home.dir, {
			land: realLander(rec.git),
			autoLandPolicy: () => ({ repos: [repo], maxRisk: "L2" }),
		});
		const { lane } = await closeLane(h, repo);
		const beforeLocal = headOf(repo, `refs/heads/${base}`);
		const beforeLive = headOf(live, `refs/heads/${base}`);

		// The auto-merge at the claim is refused before anything merges.
		expect(requireLane(h, lane.name).meta.land?.state).toBe("blocked");
		expect(requireLane(h, lane.name).meta.land?.reason).toContain("비베어");
		expect(headOf(repo, `refs/heads/${base}`)).toBe(beforeLocal);
		expect(headOf(live, `refs/heads/${base}`)).toBe(beforeLive);
		expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
		h.close();
	});

	test("a refused push: merged locally, state merged-not-pushed with the reason, the remote unchanged", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo);
		// Somebody else pushed to origin meanwhile: this push is not a fast-forward there.
		const other = tempDir("jabbu-lane-land-clone-");
		git(other, "clone", "-q", bare, ".");
		const theirs = commitIn(other, "theirs.txt");
		git(other, "push", "-q", "origin", `HEAD:refs/heads/${base}`);

		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(after.meta.land?.state).toBe("merged-not-pushed");
		expect(after.meta.land?.reason).toBeTruthy();
		expect(headOf(repo)).toBe(sha);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(theirs);
		const cards = cardPosts(h.transport, lane);
		const last = shownNow(h.transport, cards.at(-1)?.id ?? "");
		expect(last.text).toContain("push");
		expect(last.components).not.toContain(mergeId(lane));
		h.close();
	});

	test("merged-not-pushed, then rebased and pushed by hand: the next tick records it landed and pushed", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo);
		const other = tempDir("jabbu-lane-land-clone-");
		git(other, "clone", "-q", bare, ".");
		commitIn(other, "theirs.txt");
		git(other, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(requireLane(h, lane.name).meta.land?.state).toBe("merged-not-pushed");

		// Not pushed yet: a tick leaves it as it is.
		await h.manager.tick();
		await h.settle();
		expect(requireLane(h, lane.name).meta.land?.state).toBe("merged-not-pushed");

		git(repo, "pull", "-q", "--rebase", "origin", base);
		expect(headOf(repo)).not.toBe(sha);
		git(repo, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
		await h.manager.tick();
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(after.meta.land).toMatchObject({ state: "landed", pushed: `origin/${base}` });
		expect(after.meta.land?.reason).toBeUndefined();
		expect(after.history.at(-1)).toMatchObject({ event: "landed", sha });
		expect(shownNow(h.transport, after.meta.land?.cardTs ?? "").text).toContain(`origin/${base}`);
		h.close();
	});

	test("merged-not-pushed, then the claim cherry-picked to origin past an unpushed ancestor: the next tick records it landed", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const h = laneHarness(home.dir);
		// A two-commit lane: the claim's parent (a.txt) is an ancestor origin never got.
		const started = await h.manager.start({
			title: "land",
			cwd: repo,
			channel: CHANNEL,
			acceptance: [CHECK_A],
			risk: "L2",
		});
		await h.settle();
		commitIn(started.cwd, "a.txt");
		const sha = commitIn(started.cwd, "b.txt");
		expect(
			await h.manager.claimDone(started.originKey, {
				repo: started.cwd,
				commit: "HEAD",
				summary: "a.txt b.txt 추가",
			}),
		).toContain("검증 통과");
		await h.settle();
		const lane = requireLane(h, started.name);
		// The push is refused: origin moved first.
		const other = tempDir("jabbu-lane-land-clone-");
		git(other, "clone", "-q", bare, ".");
		commitIn(other, "theirs.txt");
		git(other, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(requireLane(h, lane.name).meta.land?.state).toBe("merged-not-pushed");

		// The claim's patch reaches origin by cherry-pick; its ancestor (a.txt) never does.
		const upstream = join(tempDir("jabbu-lane-land-upstream-"), "wt");
		git(repo, "fetch", "-q", "origin");
		git(repo, "worktree", "add", "-q", upstream, `origin/${base}`);
		git(upstream, "cherry-pick", sha);
		git(upstream, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
		git(repo, "worktree", "remove", "--force", upstream);
		git(repo, "fetch", "-q", "origin");
		expect(git(repo, "cherry", `origin/${base}`, sha)).toContain(`- ${sha}`);
		await h.manager.tick();
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(after.meta.land).toMatchObject({ state: "landed", pushed: `origin/${base}` });
		expect(after.history.at(-1)).toMatchObject({ event: "landed", sha });
		h.close();
	});

	test("merged-not-pushed, then a merge-commit claim cherry-picked to origin: the next tick records it landed", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const started = await h.manager.start({
			title: "land",
			cwd: repo,
			channel: CHANNEL,
			acceptance: [CHECK_A],
			risk: "L2",
		});
		await h.settle();
		commitIn(started.cwd, "a.txt");
		// The base moves ahead, so merging it into the branch is a real merge commit: the claim.
		commitIn(repo, "c.txt");
		git(started.cwd, "merge", "-q", "--no-ff", "-m", "merge base", base);
		const sha = headOf(started.cwd);
		expect(
			await h.manager.claimDone(started.originKey, {
				repo: started.cwd,
				commit: "HEAD",
				summary: "a.txt c.txt",
			}),
		).toContain("검증 통과");
		await h.settle();
		const lane = requireLane(h, started.name);
		// The push is refused: origin moved first.
		const other = tempDir("jabbu-lane-land-clone-");
		git(other, "clone", "-q", bare, ".");
		commitIn(other, "theirs.txt");
		git(other, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(requireLane(h, lane.name).meta.land?.state).toBe("merged-not-pushed");

		// The claim's work reaches origin by cherry-pick: the branch commit, then the merge itself (-m 1).
		// `git cherry` never lists the merge commit, so only the merge probe can find it.
		const upstream = join(tempDir("jabbu-lane-land-upstream-"), "wt");
		git(repo, "fetch", "-q", "origin");
		git(repo, "worktree", "add", "-q", upstream, `origin/${base}`);
		git(upstream, "cherry-pick", git(repo, "rev-parse", `${sha}^1`));
		git(upstream, "cherry-pick", "-m", "1", sha);
		git(upstream, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
		git(repo, "worktree", "remove", "--force", upstream);
		git(repo, "fetch", "-q", "origin");
		expect(git(repo, "cherry", `origin/${base}`, sha)).not.toContain(`- ${sha}`);
		await h.manager.tick();
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(after.meta.land).toMatchObject({ state: "landed", pushed: `origin/${base}` });
		expect(after.history.at(-1)).toMatchObject({ event: "landed", sha });
		h.close();
	});

	test("r57 F3: 원격이 이미 클레임보다 앞섰는데 그 tip 오브젝트가 로컬에 없어도, fetch 뒤 push 없이 landed", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo);
		// Somebody else merges the claim to origin and lands one more commit on top; this repository never
		// fetches, so the remote tip's objects are not held locally (`merge-base` would exit 128 on them).
		const other = tempDir("jabbu-lane-land-other-");
		git(other, "clone", "-q", bare, ".");
		git(other, "fetch", "-q", repo, `refs/heads/${lane.meta.branch ?? ""}:refs/remotes/lane-branch`);
		git(other, "merge", "-q", "--ff-only", "lane-branch");
		commitIn(other, "ahead.txt");
		git(other, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
		const ahead = headOf(bare, `refs/heads/${base}`);
		expect(ahead).not.toBe(sha);
		// The remote tip's objects are not held locally: `cat-file -e` fails on them.
		expect(() => git(repo, "cat-file", "-e", `${ahead}^{commit}`)).toThrow();

		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(after.meta.land).toMatchObject({ state: "landed", pushed: `origin/${base}` });
		expect(headOf(repo)).toBe(sha);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(ahead);
		h.close();
	});

	test("r57 F5: 손 push 뒤 fetch 없이도 다음 틱이 merged-not-pushed를 landed로 바꾼다", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo);
		// The push is refused: origin moved first.
		const other = tempDir("jabbu-lane-land-clone-");
		git(other, "clone", "-q", bare, ".");
		commitIn(other, "theirs.txt");
		git(other, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(requireLane(h, lane.name).meta.land?.state).toBe("merged-not-pushed");

		// The claim's patch reaches origin by cherry-pick from another clone; this repository never fetches,
		// so its tracking ref still points at the old origin tip. (The lane branch is gone — `cleanUp` removed
		// it after the merge — so the claim is fetched through the local main, which the merge moved to it.)
		git(other, "fetch", "-q", repo, "main");
		git(other, "cherry-pick", sha);
		git(other, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
		expect(headOf(repo, `refs/remotes/origin/${base}`)).not.toBe(headOf(bare, `refs/heads/${base}`));
		await h.manager.tick();
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(after.meta.land).toMatchObject({ state: "landed", pushed: `origin/${base}` });
		expect(after.history.at(-1)).toMatchObject({ event: "landed", sha });
		h.close();
	});

	test("commits made on the lane branch after the claim: nothing is merged or removed, state blocked", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const before = headOf(repo);
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo);
		const worktree = lane.meta.worktree ?? "";
		const late = commitIn(worktree, "late.txt");

		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(after.meta.land?.state).toBe("blocked");
		expect(after.meta.land?.reason).toContain(sha.slice(0, 12));
		expect(after.meta.land?.reason).toContain(`${base}는 바뀌지 않았습니다`);
		expect(headOf(repo)).toBe(before);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(before);
		// The later commit is still there: the cleanup never ran.
		expect(headOf(worktree)).toBe(late);
		expect(headOf(repo, `refs/heads/${lane.meta.branch}`)).toBe(late);
		h.close();
	});

	test("an auto-merge whose push is refused tells it on a new card; the first card points to it", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const other = tempDir("jabbu-lane-land-clone-");
		git(other, "clone", "-q", bare, ".");
		const theirs = commitIn(other, "theirs.txt");
		git(other, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
		const h = laneHarness(home.dir, {
			autoLandPolicy: () => ({ repos: [repo], maxRisk: "L2" }),
			ownerUserId: OWNER,
		});
		const { lane, sha } = await closeLane(h, repo);

		const after = requireLane(h, lane.name);
		expect(after.meta.land?.state).toBe("merged-not-pushed");
		expect(headOf(repo)).toBe(sha);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(theirs);
		const cards = cardPosts(h.transport, lane);
		expect(cards).toHaveLength(2);
		expect(after.meta.land?.cardTs).toBe(cards[1]?.id);
		expect(cards[1]?.content).toContain("push");
		expect(cards[1]?.content).toContain(`<@${OWNER}>`);
		expect(shownNow(h.transport, cards[0]?.id ?? "").text).toContain("새 카드");
		expect(rootUpdates(h.transport, lane).at(-1)).toStartWith("⚠️");
		h.close();
	});

	test("a landing that keeps throwing is retried by the tick and blocked at the third throw", async () => {
		const { repo } = repoWithOrigin();
		let calls = 0;
		const land: LandLane = () => {
			calls += 1;
			return Promise.reject(new Error("git host unavailable"));
		};
		const h = laneHarness(home.dir, { land });
		const { lane } = await closeLane(h, repo);

		expect((await h.manager.requestLand(lane.name, "owner")).handled).toBe(true);
		expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "pending", requestedBy: "owner", errors: 1 });
		await h.manager.tick();
		await h.settle();
		expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "pending", errors: 2 });
		await h.manager.tick();
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(calls).toBe(3);
		expect(after.meta.land?.state).toBe("blocked");
		expect(after.meta.land?.reason).toContain("3번");
		expect(after.meta.land?.requestedBy).toBeUndefined();
		// Blocked is the owner's call again: the tick leaves it alone.
		await h.manager.tick();
		await h.settle();
		expect(calls).toBe(3);
		expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
		h.close();
	});

	test("a tick that listed the lane before it was landed does not land it again", async () => {
		let busy = true;
		const { repo, counted, h } = autoLandHarness({ laneBusy: () => busy });
		const { lane } = await closeLane(h, repo);
		// What a slow tick still holds: the lane as it waited for its turn to end.
		const stale = h.store.listLanes();
		expect(stale.find((row) => row.name === lane.name)?.meta.land).toMatchObject({
			state: "pending",
			requestedBy: "auto",
		});
		busy = false;
		await h.manager.tick();
		await h.settle();
		expect(counted.calls).toHaveLength(1);
		const posts = cardPosts(h.transport, lane).length;

		h.store.listLanes = () => stale;
		await h.manager.tick();
		await h.settle();
		expect(counted.calls).toHaveLength(1);
		expect(cardPosts(h.transport, lane)).toHaveLength(posts);
		expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
		h.close();
	});

	test("two landings on one repository run one after the other", async () => {
		const { repo, base } = repoWithOrigin();
		const rec = recordingGit();
		const h = laneHarness(home.dir, { land: realLander(rec.git, rec.calls) });
		const a = await closeLane(h, repo, { title: "first", file: "a.txt" });
		const b = await closeLane(h, repo, { title: "second", acceptance: [NO_CHECK], file: "b.txt" });

		await Promise.all([h.manager.requestLand(a.lane.name, "owner"), h.manager.requestLand(b.lane.name, "owner")]);
		await h.settle();
		const mentions = (word: string) => rec.calls.flatMap((args, index) => (args.includes(word) ? [index] : []));
		const [first, second] = [mentions(a.sha), mentions(b.sha)];
		expect(first.length).toBeGreaterThan(1);
		expect(second.length).toBeGreaterThan(0);
		// The first landing was over (its worktree removal is its last step) before the second made its first call.
		const cleanup = rec.calls.findIndex((args) => args[0] === "removeWorktree" && args[1] === a.lane.meta.branch);
		expect(cleanup).toBeGreaterThan(Math.max(...first));
		expect(cleanup).toBeLessThan(Math.min(...second));
		expect(requireLane(h, a.lane.name).meta.land?.state).toBe("landed");
		// The second lane started from the same commit: after the first landed it is no longer ff-able, and the core
		// rebased it onto the first and judged it again.
		const rebased = requireLane(h, b.lane.name);
		expect(rebased.status).toBe("closed");
		expect(rebased.meta.land).toMatchObject({ state: "pending", attempts: 1 });
		expect(headOf(repo, `${rebased.meta.sha}~1`)).toBe(a.sha);
		expect(headOf(repo, `refs/heads/${base}`)).toBe(a.sha);
		h.close();
	});

	test("cut off right after the merge: the next tick finishes without merging or pushing twice (preSha unknown)", async () => {
		const { repo, bare, base } = repoWithOrigin();
		let fail = true;
		const rec = recordingGit(async (args, run) => {
			const result = await run();
			if (fail && args.includes("merge") && args.includes("--ff-only")) {
				fail = false;
				throw new Error("killed after the merge");
			}
			return result;
		});
		const h = laneHarness(home.dir, { land: realLander(rec.git) });
		const { lane, sha } = await closeLane(h, repo);

		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "pending", requestedBy: "owner" });
		expect(headOf(repo)).toBe(sha);
		expect(rec.count("push")).toBe(0);

		await h.manager.tick();
		await h.settle();
		expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "landed", preSha: "unknown" });
		expect(rec.count("merge", "--ff-only")).toBe(1);
		expect(rec.count("push")).toBe(1);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
		expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
		const card = shownNow(h.transport, requireLane(h, lane.name).meta.land?.cardTs ?? "");
		expect(card.text).toContain("reflog");
		h.close();
	});

	test("cut off right after the push: the next tick finishes without a second merge or push", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const before = headOf(repo);
		let fail = true;
		const rec = recordingGit(async (args, run) => {
			const result = await run();
			if (fail && args.includes("push")) {
				fail = false;
				throw new Error("killed after the push");
			}
			return result;
		});
		const h = laneHarness(home.dir, { land: realLander(rec.git) });
		const { lane, sha } = await closeLane(h, repo);

		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(requireLane(h, lane.name).meta.land?.state).toBe("pending");
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);

		await h.manager.tick();
		await h.settle();
		expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "landed", preSha: before });
		expect(rec.count("merge", "--ff-only")).toBe(1);
		expect(rec.count("push")).toBe(1);
		expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
		h.close();
	});
});

describe("landLane: the lane worktree is checked before the merge and the cleanup is reported (qa-fixes 1·2)", () => {
	/** A lander over real git whose worktree removal is `remove` (a fake that may leave things behind). */
	const landerWith = (remove: (input: { repo: string; worktree: string; branch: string }) => Promise<void>) =>
		createLaneLander({ git: defaultGit, pushGit: defaultGit, removeWorktree: remove });

	test("(a) uncommitted changes in the lane worktree after the claim: blocked naming both files; base, origin and worktree untouched", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const before = headOf(repo);
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo);
		const worktree = lane.meta.worktree ?? "";
		writeFileSync(join(worktree, "README.md"), "edited after the claim\n");
		writeFileSync(join(worktree, "late-wip.txt"), "wip\n");

		const outcome = await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(after.meta.land?.state).toBe("blocked");
		expect(after.meta.land?.reason).toContain("README.md");
		expect(after.meta.land?.reason).toContain("late-wip.txt");
		expect(after.meta.land?.reason).toContain(`${base}는 바뀌지 않았습니다`);
		expect(outcome.text).toContain("late-wip.txt");
		expect(headOf(repo, `refs/heads/${base}`)).toBe(before);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(before);
		expect(headOf(worktree)).toBe(sha);
		const status = git(worktree, "status", "--porcelain");
		expect(status).toContain("README.md");
		expect(status).toContain("late-wip.txt");
		expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).not.toBe("");
		h.close();
	});

	test("(a2) changes git status hides (showUntrackedFiles=no, --assume-unchanged) still block the landing and survive (qa-j 112·113)", async () => {
		const { repo } = repoWithOrigin();
		git(repo, "config", "status.showUntrackedFiles", "no");
		const h = laneHarness(home.dir);
		const { lane } = await closeLane(h, repo);
		const worktree = lane.meta.worktree ?? "";
		writeFileSync(join(worktree, "late-wip.txt"), "wip\n");
		git(worktree, "update-index", "--assume-unchanged", "README.md");
		writeFileSync(join(worktree, "README.md"), "hidden edit\n");
		expect(git(worktree, "status", "--porcelain")).toBe("");

		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(after.meta.land?.state).toBe("blocked");
		expect(after.meta.land?.reason).toContain("late-wip.txt");
		expect(after.meta.land?.reason).toContain("README.md");
		expect(existsSync(join(worktree, "late-wip.txt"))).toBe(true);
		h.close();
	});

	test("(b) a commit on a detached HEAD in the lane worktree: blocked; base unchanged; the worktree and the commit stay", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const before = headOf(repo);
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo);
		const worktree = lane.meta.worktree ?? "";
		git(worktree, "checkout", "-q", "--detach");
		const late = commitIn(worktree, "late.txt");
		// The branch tip is still the claim: only the worktree's HEAD tells.
		expect(headOf(repo, `refs/heads/${lane.meta.branch}`)).toBe(sha);

		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(after.meta.land?.state).toBe("blocked");
		expect(after.meta.land?.reason).toContain(late.slice(0, 12));
		expect(after.meta.land?.reason).toContain(sha.slice(0, 12));
		expect(after.meta.land?.reason).toContain(`${base}는 바뀌지 않았습니다`);
		expect(headOf(repo, `refs/heads/${base}`)).toBe(before);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(before);
		expect(existsSync(worktree)).toBe(true);
		expect(headOf(worktree)).toBe(late);
		h.close();
	});

	test("(c) a clean worktree at the claim lands as before: no cleanup note, the card and the reply say it was cleaned up", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo);

		const outcome = await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(after.meta.land?.state).toBe("landed");
		expect(after.meta.land?.cleanup).toBeUndefined();
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
		expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
		expect(outcome.text).toContain("· worktree 정리");
		expect(outcome.text).not.toContain("⚠️");
		expect(shownNow(h.transport, after.meta.land?.cardTs ?? "").text).toContain("worktree·브랜치 정리");
		h.close();
	});

	test("(c2) ignored files that are not rebuilt output keep the worktree and branch: landed with a ⚠️ note naming them", async () => {
		const { repo, bare, base } = repoWithOrigin();
		writeFileSync(join(repo, ".git", "info", "exclude"), ".env\nnode_modules/\n");
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo);
		const worktree = lane.meta.worktree ?? "";
		writeFileSync(join(worktree, ".env"), "LOCAL=1\n");
		mkdirSync(join(worktree, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(worktree, "node_modules", "pkg", "index.js"), "\n");

		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(after.meta.land?.state).toBe("landed");
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
		const cleanup = after.meta.land?.cleanup ?? "";
		expect(cleanup).toContain("git이 무시하는 파일 1건(.env)");
		expect(cleanup).not.toContain("node_modules");
		expect(existsSync(join(worktree, ".env"))).toBe(true);
		expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).not.toBe("");
		h.close();
	});

	test("(c3) only rebuilt ignored output (node_modules) in the worktree: removed as before", async () => {
		const { repo } = repoWithOrigin();
		writeFileSync(join(repo, ".git", "info", "exclude"), "node_modules/\n");
		const h = laneHarness(home.dir);
		const { lane } = await closeLane(h, repo);
		const worktree = lane.meta.worktree ?? "";
		mkdirSync(join(worktree, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(worktree, "node_modules", "pkg", "index.js"), "\n");

		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(after.meta.land?.state).toBe("landed");
		expect(after.meta.land?.cleanup).toBeUndefined();
		expect(existsSync(worktree)).toBe(false);
		h.close();
	});

	test("(d) the worktree path is gone before the merge: the lane still lands and its branch is removed", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo);
		const worktree = lane.meta.worktree ?? "";
		git(repo, "worktree", "remove", "--force", worktree);

		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(after.meta.land?.state).toBe("landed");
		expect(after.meta.land?.cleanup).toBeUndefined();
		expect(headOf(repo, `refs/heads/${base}`)).toBe(sha);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
		expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).toBe("");
		h.close();
	});

	test("(e) a removal that leaves the worktree and branch: landed with a ⚠️ cleanup note on the lane, the card and the reply", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const h = laneHarness(home.dir, { land: landerWith(() => Promise.resolve()) });
		const { lane, sha } = await closeLane(h, repo);
		const worktree = lane.meta.worktree ?? "";

		const outcome = await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(after.meta.land?.state).toBe("landed");
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
		const cleanup = after.meta.land?.cleanup ?? "";
		expect(cleanup).toContain("정리 실패");
		expect(cleanup).toContain(worktree);
		expect(cleanup).toContain(lane.meta.branch ?? "?");
		const card = shownNow(h.transport, after.meta.land?.cardTs ?? "").text;
		expect(card).toContain(`⚠️ ${cleanup}`);
		// The "cleaned up" segment is gone; the cleanup note itself says "정리 실패".
		expect(card).not.toMatch(/· worktree·브랜치 정리(?! 실패)/);
		expect(outcome.text).toContain(`⚠️ ${cleanup}`);
		expect(outcome.text).not.toContain("· worktree 정리");
		h.close();
	});

	test("(e) a removal that leaves only the branch: landed with a ⚠️ cleanup note naming the branch", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir, {
			land: landerWith(async (input) => {
				git(input.repo, "worktree", "remove", "--force", input.worktree);
			}),
		});
		const { lane } = await closeLane(h, repo);

		const outcome = await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(after.meta.land?.state).toBe("landed");
		expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
		const cleanup = after.meta.land?.cleanup ?? "";
		expect(cleanup).toContain(`브랜치 ${lane.meta.branch}`);
		expect(cleanup).not.toContain(`worktree ${lane.meta.worktree}`);
		const card = shownNow(h.transport, after.meta.land?.cardTs ?? "").text;
		expect(card).toContain(`⚠️ ${cleanup}`);
		// The "cleaned up" segment is gone; the cleanup note itself says "정리 실패".
		expect(card).not.toMatch(/· worktree·브랜치 정리(?! 실패)/);
		expect(outcome.text).toContain(`⚠️ ${cleanup}`);
		expect(outcome.text).not.toContain("· worktree 정리");
		h.close();
	});

	test("(f) already merged, then uncommitted changes in the worktree: the retry pushes, keeps the worktree and its changes, and says so", async () => {
		const { repo, bare, base } = repoWithOrigin();
		let fail = true;
		const rec = recordingGit(async (args, run) => {
			const result = await run();
			if (fail && args.includes("merge") && args.includes("--ff-only")) {
				fail = false;
				throw new Error("killed after the merge");
			}
			return result;
		});
		const h = laneHarness(home.dir, { land: realLander(rec.git) });
		const { lane, sha } = await closeLane(h, repo);
		const worktree = lane.meta.worktree ?? "";
		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(headOf(repo)).toBe(sha);
		expect(rec.count("push")).toBe(0);
		writeFileSync(join(worktree, "README.md"), "edited after the merge\n");
		writeFileSync(join(worktree, "late-wip.txt"), "wip\n");

		await h.manager.tick();
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(after.meta.land?.state).toBe("landed");
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
		expect(existsSync(worktree)).toBe(true);
		const status = git(worktree, "status", "--porcelain");
		expect(status).toContain("README.md");
		expect(status).toContain("late-wip.txt");
		const cleanup = after.meta.land?.cleanup ?? "";
		expect(cleanup).toContain("미커밋 변경 2건");
		expect(cleanup).toContain(worktree);
		expect(cleanup).not.toContain(`${base}는 바뀌지 않았습니다`);
		expect(shownNow(h.transport, after.meta.land?.cardTs ?? "").text).toContain(`⚠️ ${cleanup}`);
		h.close();
	});

	test("(g) already merged and the worktree already removed: the retry lands with no cleanup note", async () => {
		const { repo, bare, base } = repoWithOrigin();
		let fail = true;
		const h = laneHarness(home.dir, {
			land: landerWith(async (input) => {
				await createTaskHostOps().removeWorktree(input);
				if (fail) {
					fail = false;
					throw new Error("killed after the cleanup");
				}
			}),
		});
		const { lane, sha } = await closeLane(h, repo);
		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(requireLane(h, lane.name).meta.land?.state).toBe("pending");
		expect(existsSync(lane.meta.worktree ?? "")).toBe(false);

		await h.manager.tick();
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(after.meta.land?.state).toBe("landed");
		expect(after.meta.land?.cleanup).toBeUndefined();
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
		expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).toBe("");
		h.close();
	});
});

describe("cleanUp: a refused cleanup preserves the evidence first (r69 F2)", () => {
	/** A real worktree on its own branch at `main`'s HEAD, with a recording removal and recording hooks. */
	function setup(): {
		repo: string;
		worktree: string;
		branch: string;
		sha: string;
		request: LandRequest;
		removals: string[];
		calls: string[];
		hooks: LandHooks;
		removeWorktree: (input: { repo: string; worktree: string; branch: string }) => Promise<void>;
	} {
		const repo = makeRepo(repos);
		const worktree = join(tempDir("jabbu-cleanup-wt-"), "wt");
		const branch = "lane-x";
		git(repo, "worktree", "add", "-q", worktree, "-b", branch);
		const sha = headOf(worktree);
		const removals: string[] = [];
		const calls: string[] = [];
		return {
			repo,
			worktree,
			branch,
			sha,
			request: { repo, worktree, branch, sha, baseBranch: "main", push: false },
			removals,
			calls,
			hooks: {
				beforeCleanup: async () => {
					calls.push("beforeCleanup");
				},
				preserveEvidence: async () => {
					calls.push("preserveEvidence");
				},
			},
			removeWorktree: async (input) => {
				removals.push(input.worktree);
				await createTaskHostOps().removeWorktree(input);
			},
		};
	}

	test("drift in the worktree: the evidence is preserved, the worktree and its changes stay, and the note says so", async () => {
		const s = setup();
		writeFileSync(join(s.worktree, "late-wip.txt"), "wip\n");

		const note = await cleanUp(defaultGit, s.request, { removeWorktree: s.removeWorktree }, s.hooks);

		expect(note).toContain("미커밋 변경 1건");
		expect(note).toContain("worktree를 지우지 않았습니다");
		expect(s.calls).toEqual(["preserveEvidence"]);
		expect(s.removals).toHaveLength(0);
		expect(existsSync(s.worktree)).toBe(true);
		expect(git(s.worktree, "status", "--porcelain")).toContain("late-wip.txt");
	});

	test("kept ignored files: the evidence is preserved, the worktree stays, and the note names the file", async () => {
		const s = setup();
		writeFileSync(join(s.repo, ".git", "info", "exclude"), ".env\n");
		writeFileSync(join(s.worktree, ".env"), "LOCAL=1\n");

		const note = await cleanUp(defaultGit, s.request, { removeWorktree: s.removeWorktree }, s.hooks);

		expect(note).toContain("git이 무시하는 파일 1건(.env)");
		expect(s.calls).toEqual(["preserveEvidence"]);
		expect(s.removals).toHaveLength(0);
		expect(existsSync(join(s.worktree, ".env"))).toBe(true);
		expect(git(s.repo, "branch", "--list", s.branch)).not.toBe("");
	});

	test("only harness state is ignored: cleanUp returns undefined and the worktree and branch go", async () => {
		const s = setup();
		writeFileSync(join(s.repo, ".git", "info", "exclude"), "/doc/boulder.json\n/doc/ulw-execute/\n/doc/super-run/\n");
		mkdirSync(join(s.worktree, "doc", "ulw-execute"), { recursive: true });
		mkdirSync(join(s.worktree, "doc", "super-run"), { recursive: true });
		writeFileSync(join(s.worktree, "doc", "boulder.json"), "{}\n");
		writeFileSync(join(s.worktree, "doc", "ulw-execute", "s.json"), "{}\n");
		writeFileSync(join(s.worktree, "doc", "super-run", "r.json"), "{}\n");

		const note = await cleanUp(defaultGit, s.request, { removeWorktree: s.removeWorktree }, s.hooks);

		expect(note).toBeUndefined();
		expect(existsSync(s.worktree)).toBe(false);
		expect(git(s.repo, "branch", "--list", s.branch)).toBe("");
	});

	test("a clean worktree: beforeCleanup runs, the evidence hook does not, and the worktree and branch go", async () => {
		const s = setup();

		const note = await cleanUp(defaultGit, s.request, { removeWorktree: s.removeWorktree }, s.hooks);

		expect(note).toBeUndefined();
		expect(s.calls).toEqual(["beforeCleanup"]);
		expect(s.removals).toEqual([s.worktree]);
		expect(existsSync(s.worktree)).toBe(false);
		expect(git(s.repo, "branch", "--list", s.branch)).toBe("");
	});
});

describe("closed → Outcome card and auto-merge (AC-5)", () => {
	const reasonTask = (reason: string): string => `자동 머지 안 함: ${reason}`;

	/** A closed lane whose auto-merge was skipped: no landing, one card with the reason line and both buttons. */
	function expectAsked(h: LaneHarness, lane: LaneRow, calls: LandRequest[], reason: string): void {
		expect(calls).toHaveLength(0);
		expect(requireLane(h, lane.name).meta.land?.state).toBe("pending");
		const cards = cardPosts(h.transport, lane);
		expect(cards).toHaveLength(1);
		expect(cards[0]?.content).toContain("자동 머지 안 함: ");
		expect(cards[0]?.content).toContain(reason);
		const blocks = JSON.stringify(cards[0]?.components ?? []);
		expect(blocks).toContain(mergeId(lane));
		expect(blocks).toContain(discardId(lane));
		expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
	}

	test("no blockers: landLane runs exactly once and one card without buttons goes up", async () => {
		const { repo, bare, base, counted, h } = autoLandHarness();
		const { lane, sha } = await closeLane(h, repo);
		expect(counted.calls).toHaveLength(1);
		expect(counted.calls[0]).toMatchObject({ repo, baseBranch: base, sha, push: true });
		expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "landed", requestedBy: "auto" });
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
		const cards = cardPosts(h.transport, lane);
		expect(cards).toHaveLength(1);
		expect(cards[0]?.content).toContain("자동 머지");
		expect(JSON.stringify(cards[0]?.components ?? [])).not.toContain("jabbu:lane:");
		const shown = shownNow(h.transport, cards[0]?.id ?? "");
		expect(shown.components).not.toContain("jabbu:lane:");
		expect(shown.text).toContain(`origin/${base}`);
		// A later tick neither lands nor posts again.
		await h.manager.tick();
		await h.settle();
		expect(counted.calls).toHaveLength(1);
		expect(cardPosts(h.transport, lane)).toHaveLength(1);
		h.close();
	});

	test("the lane's own turn is still running at the close: the card goes up, the landing waits for the turn to end", async () => {
		let busy = true;
		const { repo, bare, base, counted, h } = autoLandHarness({ laneBusy: () => busy });
		const { lane, sha } = await closeLane(h, repo);
		// Nothing removes the worktree under the turn that is writing the closing report.
		expect(counted.calls).toHaveLength(0);
		expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "pending", requestedBy: "auto" });
		expect(cardPosts(h.transport, lane)).toHaveLength(1);
		expect(cardPosts(h.transport, lane)[0]?.content).toContain("자동 머지");
		expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
		expect((await h.manager.discard(lane.name)).handled).toBe(false);
		await h.manager.tick();
		await h.settle();
		expect(counted.calls).toHaveLength(0);

		busy = false;
		await h.manager.tick();
		await h.settle();
		expect(counted.calls).toHaveLength(1);
		expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
		expect(cardPosts(h.transport, lane)).toHaveLength(1);
		h.close();
	});

	test("`멈춰` while the auto-merge waits for the lane's turn: the tick after the turn lands nothing, the card asks again", async () => {
		let busy = true;
		const { repo, bare, base, counted, h } = autoLandHarness({ laneBusy: () => busy });
		const { lane, sha } = await closeLane(h, repo);
		expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "pending", requestedBy: "auto" });
		const before = headOf(bare, `refs/heads/${base}`);

		const outcome = await h.manager.pause(lane.name, "owner-message");
		await h.settle();
		expect(outcome.text).toContain("자동 머지");
		busy = false;
		await h.manager.tick();
		await h.settle();
		expect(counted.calls).toHaveLength(0);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(before);
		const held = requireLane(h, lane.name);
		expect(held.meta.land).toMatchObject({ state: "pending", autoLandHeld: "오너 멈춤" });
		expect(held.meta.land?.requestedBy).toBeUndefined();
		// The card offers the buttons again, and the owner's own merge still lands.
		const shown = shownNow(h.transport, held.meta.land?.cardTs ?? "");
		expect(shown.components).toContain(mergeId(lane));
		expect((await h.manager.requestLand(lane.name, "owner")).handled).toBe(true);
		await h.settle();
		expect(counted.calls).toHaveLength(1);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
		h.close();
	});

	test("`멈춰` while the auto-merge card is going up: nothing lands and the card asks instead", async () => {
		const { repo, bare, base, counted, h } = autoLandHarness();
		// The owner's pause arrives exactly while the "auto-merge" card is being posted.
		const post = h.transport.createMessage.bind(h.transport);
		let pausedDuringPost = false;
		h.transport.createMessage = async (args) => {
			if (!pausedDuringPost && args.content?.includes("자동 머지")) {
				pausedDuringPost = true;
				const name = h.store.listLanes()[0]?.name ?? "";
				expect((await h.manager.pause(name, "owner-message")).handled).toBe(true);
			}
			return post(args);
		};
		const before = headOf(bare, `refs/heads/${base}`);
		const { lane } = await closeLane(h, repo);
		await h.manager.tick();
		await h.settle();
		expect(pausedDuringPost).toBe(true);
		expect(counted.calls).toHaveLength(0);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(before);
		const held = requireLane(h, lane.name);
		expect(held.meta.land).toMatchObject({ state: "pending", autoLandHeld: "오너 멈춤" });
		expect(held.meta.land?.requestedBy).toBeUndefined();
		const shown = shownNow(h.transport, held.meta.land?.cardTs ?? "");
		expect(shown.components).toContain(mergeId(lane));
		expect(shown.text).toContain("오너 멈춤");
		h.close();
	});

	test("the owner's request while the lane's turn still runs: accepted, landed by the tick after the turn", async () => {
		const { repo } = repoWithOrigin();
		const counted = countingLand();
		let busy = true;
		const h = laneHarness(home.dir, { land: counted.land, laneBusy: () => busy });
		const { lane } = await closeLane(h, repo);
		const outcome = await h.manager.requestLand(lane.name, "owner");
		expect(outcome.handled).toBe(true);
		expect(outcome.text).toContain("끝나는 대로");
		expect(counted.calls).toHaveLength(0);
		const queued = shownNow(h.transport, requireLane(h, lane.name).meta.land?.cardTs ?? "");
		expect(queued.text).toContain("머지 중");
		expect(queued.components).not.toContain("jabbu:lane:");
		// A second request while it waits changes nothing.
		expect((await h.manager.requestLand(lane.name, "owner")).handled).toBe(true);
		busy = false;
		await h.manager.tick();
		await h.settle();
		expect(counted.calls).toHaveLength(1);
		expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
		h.close();
	});

	test("no taskAutoLand at all: a card with both buttons and no auto-merge line", async () => {
		const { repo } = repoWithOrigin();
		const counted = countingLand();
		const h = laneHarness(home.dir, { land: counted.land });
		const { lane } = await closeLane(h, repo);
		expect(counted.calls).toHaveLength(0);
		const cards = cardPosts(h.transport, lane);
		expect(cards).toHaveLength(1);
		expect(cards[0]?.content).not.toContain("자동 머지 안 함");
		expect(JSON.stringify(cards[0]?.components ?? [])).toContain(mergeId(lane));
		expect(JSON.stringify(cards[0]?.components ?? [])).toContain(discardId(lane));
		h.close();
	});

	test("outside repos: asked", async () => {
		const { repo } = repoWithOrigin();
		const counted = countingLand();
		const h = laneHarness(home.dir, {
			land: counted.land,
			autoLandPolicy: () => ({ repos: [makeRepo(repos)], maxRisk: "L2" }),
		});
		const { lane } = await closeLane(h, repo);
		expectAsked(h, lane, counted.calls, "taskAutoLand.repos 밖");
		h.close();
	});

	test("risk above maxRisk: asked", async () => {
		const { repo } = repoWithOrigin();
		const counted = countingLand();
		const h = laneHarness(home.dir, { land: counted.land, autoLandPolicy: () => ({ repos: [repo], maxRisk: "L2" }) });
		const { lane } = await closeLane(h, repo, { risk: "L3" });
		expectAsked(h, lane, counted.calls, "위험 L3 > L2");
		h.close();
	});

	test("no re-run check: asked", async () => {
		const { repo } = repoWithOrigin();
		const counted = countingLand();
		const h = laneHarness(home.dir, { land: counted.land, autoLandPolicy: () => ({ repos: [repo], maxRisk: "L2" }) });
		const { lane } = await closeLane(h, repo, { acceptance: [NO_CHECK] });
		expectAsked(h, lane, counted.calls, "재실행 검사 없음");
		h.close();
	});

	test("closed through an owner-approved integrity refusal: asked", async () => {
		const { repo } = repoWithOrigin();
		const counted = countingLand();
		const refusal: IntegrityRefusal = {
			category: "unfinished_work_marker",
			excerpt: "a.txt: 나중에",
			remedy: "끝내세요",
		};
		const h = laneHarness(home.dir, {
			land: counted.land,
			autoLandPolicy: () => ({ repos: [repo], maxRisk: "L2" }),
			integrity: () => [refusal],
			approvals: { request: async () => "approved" },
		});
		const { lane } = await closeLane(h, repo);
		expect(requireLane(h, lane.name).meta.land?.autoLandHeld).toBe("무결성 승인");
		expectAsked(h, lane, counted.calls, "무결성 승인");
		h.close();
	});

	test("frozen: asked, and the owner's request still lands while frozen (AC-6)", async () => {
		let frozen = false;
		const { repo, counted, h } = autoLandHarness({
			frozen: () => (frozen ? { since: "2027-01-15T00:00:00.000Z", reason: "", by: "test" } : undefined),
		});
		const started = await startLandLane(h, repo);
		commitIn(started.cwd, "a.txt");
		frozen = true;
		await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "a.txt 추가" });
		await h.settle();
		const lane = requireLane(h, started.name);
		expect(lane.status).toBe("closed");
		expectAsked(h, lane, counted.calls, "동결 중");

		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(counted.calls).toHaveLength(1);
		expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
		h.close();
	});

	// T-20261113-08 AC-5: an apply code rollback's autoland.hold asks instead of merging; the owner's request still lands.
	test("autoland.hold: asked with the hold as the reason, task_autoland_held logged, the owner's request lands", async () => {
		const { repo, counted, h } = autoLandHarness({
			autoLandHold: () => "코드 롤백(apply 20261113-070000): revert 1234567",
		});
		const started = await startLandLane(h, repo);
		commitIn(started.cwd, "a.txt");
		await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "a.txt 추가" });
		await h.settle();
		const lane = requireLane(h, started.name);
		expect(lane.status).toBe("closed");
		expectAsked(h, lane, counted.calls, "autoland.hold: 코드 롤백(apply 20261113-070000): revert 1234567");
		expect(h.logs.some((line) => line.includes("task_autoland_held") && line.includes(lane.name))).toBe(true);

		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(counted.calls).toHaveLength(1);
		expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
		h.close();
	});

	test("a failed re-run check on record: asked (the card is posted by the tick after a failed first post)", async () => {
		const { repo, counted, h } = autoLandHarness();
		const started = await startLandLane(h, repo);
		const sha = commitIn(started.cwd, "a.txt");
		// The auto-merge card cannot be posted: nothing lands on an announcement the owner never saw.
		h.transport.failNext.createMessage = [
			new DiscordCallError("definitive", "discord_http_404:10003 Unknown Channel", 404, 10003),
		];
		await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "a.txt 추가" });
		await h.settle();
		expect(counted.calls).toHaveLength(0);
		expect(requireLane(h, started.name).meta.land).toEqual({ state: "pending", attempts: 0 });
		h.store.patchLane(started.name, undefined, {
			checks: { head: sha, results: [{ id: "AC-1", signal: 'command ["false"]', ok: false, detail: "exit 1" }] },
		});

		await h.manager.tick();
		await h.settle();
		// The fake transport records the failed post too: the card is the one the lane row points to.
		const lane = requireLane(h, started.name);
		expect(counted.calls).toHaveLength(0);
		expect(lane.meta.land).toMatchObject({ state: "pending", attempts: 0 });
		const card = shownNow(h.transport, lane.meta.land?.cardTs ?? "");
		expect(card.text).toContain("자동 머지 안 함: 재실행 검사 실패 1/1");
		expect(card.components).toContain(mergeId(lane));
		expect(card.components).toContain(discardId(lane));
		expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
		h.close();
	});

	test("a lane closed past timed-out checks (확인 불가 승인): never auto-merged; the card asks with the ⚠️ and ⏳ lines", async () => {
		const { repo } = repoWithOrigin();
		const counted = countingLand();
		const slow = 'bun test [check: command ["sh","-c","exit 0 # slow"]]';
		const real = createTaskHostOps();
		const h = laneHarness(home.dir, {
			land: counted.land,
			autoLandPolicy: () => ({ repos: [repo], maxRisk: "L2" }),
			approvals: { request: async () => "approved" },
			hostOps: {
				...real,
				runCheck: async (input) =>
					input.argv.at(-1) === "exit 0 # slow" ? { code: null, output: "", timedOut: true } : real.runCheck(input),
			},
		});
		const started = await h.manager.start({
			title: "land",
			cwd: repo,
			channel: CHANNEL,
			acceptance: [CHECK_A, slow],
			risk: "L2",
		});
		await h.settle();
		commitIn(started.cwd, "a.txt");
		await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "a.txt 추가" });
		h.advance(CLAIM_GRACE_MS);
		await h.manager.tick();
		await h.settle();

		const lane = requireLane(h, started.name);
		expect(lane.status).toBe("closed");
		expect(lane.meta.land?.autoLandHeld).toBe(INCONCLUSIVE_APPROVED);
		expectAsked(h, lane, counted.calls, "재실행 검사 확인 불가 1/2 · 확인 불가 승인으로 통과");
		const card = cardPosts(h.transport, lane)[0]?.content ?? "";
		expect(card).toContain("⚠️ 확인 불가 승인으로 닫힌 레인입니다(재실행 검사 900초 초과를 오너가 승인).");
		expect(card).toContain("✅ check 1/2 통과 · ⏳ 1 확인 불가");
		expect(card).not.toContain("❌");
		expect(card).not.toContain("재실행 검사 실패");

		// A later tick does not merge it either.
		await h.manager.tick();
		await h.settle();
		expect(counted.calls).toHaveLength(0);
		h.close();
	});

	test("worker- and git-written text on an outcome card is escaped for the platform text format", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane } = await closeLane(h, repo);
		const hostile = "<https://evil.test|click> <!channel> a&b";
		const escaped = "&lt;https://evil.test|click&gt; &lt;!channel&gt; a&amp;b";
		const claimed = { ...lane, meta: { ...lane.meta, claim: { repo, commit: "c", summary: hostile, claimedAt: 1 } } };
		expect(buildLaneOutcomeCard(claimed, { kind: "ask" }).text).toContain(`• ${escaped}`);
		const blocked = {
			...lane,
			meta: { ...lane.meta, land: { state: "blocked" as const, attempts: 0, reason: hostile, cleanup: hostile } },
		};
		const text = buildLaneOutcomeCard(blocked, { kind: "result" }).text;
		expect(text).toContain(`사유: ${escaped}`);
		expect(text).not.toContain("<!channel>");
	});

	test("laneLandBlockers names every reason; [] only when none applies", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo);
		const policy = { repos: [repo], maxRisk: "L2" as const };
		expect(laneLandBlockers(lane, policy, true, false)).toEqual([]);
		expect(laneLandBlockers(lane, policy, false, false)).toEqual(["저장소가 taskAutoLand.repos 밖"]);
		expect(laneLandBlockers(lane, { ...policy, maxRisk: "L1" }, true, false)).toEqual(["위험 L2 > L1"]);
		expect(laneLandBlockers(lane, policy, true, true)).toEqual(["동결 중"]);
		const noChecks = { ...lane, meta: { ...lane.meta, checks: undefined } };
		expect(laneLandBlockers(noChecks, policy, true, false)).toEqual(["재실행 검사 없음"]);
		// Checks of another commit prove nothing about the claim.
		const stale = { ...lane, meta: { ...lane.meta, checks: { head: "0".repeat(40), results: [] } } };
		expect(laneLandBlockers(stale, policy, true, false)).toEqual(["재실행 검사 없음"]);
		const failed = {
			...lane,
			meta: {
				...lane.meta,
				checks: { head: sha, results: [{ id: "AC-1", signal: "s", ok: false, detail: "exit 1" }] },
			},
		};
		expect(laneLandBlockers(failed, policy, true, false)).toEqual(["재실행 검사 실패 1/1"]);
		// A receipt made on another runtime holds the merge; the checks' own runtime never does.
		const identity = { omp: "omp 18.19.0", source: "unknown", os: process.platform, arch: process.arch };
		const reviewPolicy = { ...policy, review: { model: "m", timeoutMs: 1 } };
		const now = { identity, review: { model: "m", overlay: "0".repeat(16) } };
		const receipt = (omp: string, over = {}): LaneReview => ({
			sha,
			verdict: "CLEAR",
			model: "m",
			at: 1,
			notes: "",
			runtime: {
				head: sha,
				omp,
				source: "unknown",
				os: process.platform,
				arch: process.arch,
				overlay: "0".repeat(16),
			},
			...over,
		});
		const withReview = (review: LaneReview, checksRuntime = identity) => ({
			...lane,
			meta: {
				...lane.meta,
				review,
				checks: {
					...lane.meta.checks,
					head: sha,
					results: lane.meta.checks?.results ?? [],
					runtime: { ...checksRuntime, head: sha },
				},
			},
		});
		expect(laneLandBlockers(withReview(receipt("omp 18.19.2")), reviewPolicy, true, false, now)).toEqual([]);
		expect(laneLandBlockers(withReview(receipt("omp 18.18.7")), reviewPolicy, true, false, now)).toEqual([
			"독립 리뷰 영수증 오래됨(omp 18.18 → 18.19)",
		]);
		const earlier = { ...receipt("omp 18.18.7"), runtime: undefined };
		expect(laneLandBlockers(withReview(earlier), reviewPolicy, true, false, now)).toEqual([]);
		expect(
			laneLandBlockers(
				withReview(receipt("omp 18.19.0"), { ...identity, omp: "omp 1.0.0" }),
				reviewPolicy,
				true,
				false,
				now,
			),
		).toEqual([]);
		const timedOut = { id: "AC-2", signal: "t", ok: false, detail: "900초 안에 끝나지 않았습니다(확인 불가)" };
		const inconclusive = {
			...lane,
			meta: {
				...lane.meta,
				checks: {
					head: sha,
					results: [
						{ id: "AC-1", signal: "s", ok: true, detail: "exit 0" },
						{ ...timedOut, inconclusive: true as const },
					],
				},
			},
		};
		expect(laneLandBlockers(inconclusive, policy, true, false)).toEqual(["재실행 검사 확인 불가 1/2"]);
		const both = {
			...lane,
			meta: {
				...lane.meta,
				checks: {
					head: sha,
					results: [
						{ id: "AC-1", signal: "s", ok: false, detail: "exit 1" },
						{ ...timedOut, inconclusive: true as const },
					],
				},
			},
		};
		expect(laneLandBlockers(both, policy, true, false)).toEqual(["재실행 검사 실패 1/2", "재실행 검사 확인 불가 1/2"]);
		const approved = {
			...inconclusive,
			meta: {
				...inconclusive.meta,
				land: { state: "pending" as const, attempts: 0, autoLandHeld: INCONCLUSIVE_APPROVED },
			},
		};
		expect(laneLandBlockers(approved, policy, true, false)).toEqual([
			"재실행 검사 확인 불가 1/2",
			"확인 불가 승인으로 통과",
		]);
		const approvedCard = buildLaneOutcomeCard(approved, { kind: "ask", ownerUserId: OWNER });
		expect(approvedCard.text).toContain("⚠️ 확인 불가 승인으로 닫힌 레인입니다(재실행 검사 900초 초과를 오너가 승인).");
		expect(approvedCard.text).toContain("✅ check 1/2 통과 · ⏳ 1 확인 불가 — ");
		expect(approvedCard.text).not.toContain("❌");
		expect(approvedCard.fields).toContainEqual({ label: "재실행 검사", value: "1/2 · ⏳ 1 확인 불가" });
		// Without timed-out checks the card reads exactly as before.
		expect(buildLaneOutcomeCard(lane, { kind: "ask" }).text).not.toContain("확인 불가");
		// The diff view line appears only with a board address, `&` when the address already has a query.
		const plain = buildLaneOutcomeCard(lane, { kind: "ask" });
		expect(plain.text).not.toContain("변경 보기");
		const linked = buildLaneOutcomeCard(lane, { kind: "ask" }, "https://board.test/");
		expect(linked.body).toContain(`변경 보기: https://board.test/?diff=lane%3A${lane.name}`);
		expect(buildLaneOutcomeCard(lane, { kind: "ask" }, "https://board.test/?k=1").text).toContain(
			`변경 보기: https://board.test/?k=1&diff=lane%3A${lane.name}`,
		);
		expect(linked.text.replace(/\n변경 보기: .*/, "")).toBe(plain.text);
		const held = {
			...lane,
			meta: { ...lane.meta, land: { state: "pending" as const, attempts: 0, autoLandHeld: "무결성 승인" } },
		};
		expect(laneLandBlockers(held, policy, true, false)).toEqual(["무결성 승인으로 통과"]);
		const all = laneLandBlockers({ ...failed, meta: { ...failed.meta, risk: "L4" } }, policy, false, true);
		expect(all).toEqual(["저장소가 taskAutoLand.repos 밖", "위험 L4 > L2", "재실행 검사 실패 1/1", "동결 중"]);

		const card = buildLaneOutcomeCard(lane, { kind: "ask", ownerUserId: OWNER, skipped: all });
		expect(card.text).toContain(reasonTask(all.join(" · ")));
		expect(card.buttons?.map((button) => button.actionId)).toEqual([mergeId(lane), discardId(lane)]);
		expect(card.buttons?.map((button) => button.label)).toEqual(["머지", "폐기"]);
		h.close();
	});

	test("review confidence AC-5: the confident band {L3, 0.85} lets an explicit L3 lane through on CLEAR 0.90 only", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo, { risk: "L3" });
		const review = { model: "m", timeoutMs: 1000 };
		const policy = {
			repos: [repo],
			maxRisk: "L2" as const,
			review: { ...review, confident: { maxRisk: "L3" as const, minConfidence: 0.85 } },
		};
		const receipt = { sha, verdict: "CLEAR" as const, model: "m", at: 0, notes: "" };
		const withReview = (row: LaneRow, over: Partial<NonNullable<LaneRow["meta"]["review"]>> | undefined) => ({
			...row,
			meta: { ...row.meta, review: over === undefined ? undefined : { ...receipt, ...over } },
		});
		expect(laneLandBlockers(withReview(lane, { confidence: 0.9 }), policy, true, false)).toEqual([]);
		expect(laneLandBlockers(withReview(lane, { confidence: 0.85 }), policy, true, false)).toEqual([]);
		expect(laneLandBlockers(withReview(lane, { confidence: 0.8 }), policy, true, false)).toEqual([
			"독립 리뷰 CLEAR(확신도 0.80 < 0.85, 위험 L3)",
		]);
		expect(laneLandBlockers(withReview(lane, {}), policy, true, false)).toEqual([
			"독립 리뷰 CLEAR(확신도 없음, 위험 L3)",
		]);
		expect(laneLandBlockers(withReview(lane, { verdict: "BLOCK", confidence: 0.95 }), policy, true, false)).toEqual([
			REVIEW_BLOCK,
		]);
		expect(laneLandBlockers(withReview(lane, undefined), policy, true, false)).toEqual([REVIEW_MISSING]);
		expect(
			laneLandBlockers(withReview(lane, { verdict: "inconclusive", reason: "시간 초과" }), policy, true, false),
		).toEqual(["독립 리뷰 확인 불가(시간 초과)"]);
		// A lane without a risk (DEFAULT_LANE_RISK L3) and an L4 lane are outside the band: the risk only, no review reason.
		const unrated = { ...lane, meta: { ...withReview(lane, { confidence: 0.99 }).meta, risk: undefined } };
		expect(laneLandBlockers(unrated, policy, true, false)).toEqual(["위험 L3 > L2"]);
		const l4 = { ...lane, meta: { ...lane.meta, risk: "L4" as const, review: undefined } };
		expect(laneLandBlockers(l4, policy, true, false)).toEqual(["위험 L4 > L2"]);
		expect(laneLandBlockers({ ...unrated, meta: { ...unrated.meta, review: undefined } }, policy, true, false)).toEqual(
			["위험 L3 > L2"],
		);
		// Without confident an explicit L3 lane is held by its risk only, whatever its review says.
		expect(laneLandBlockers(withReview(lane, { confidence: 0.99 }), { ...policy, review }, true, false)).toEqual([
			"위험 L3 > L2",
		]);
		expect(laneLandBlockers(withReview(lane, undefined), { ...policy, review }, true, false)).toEqual(["위험 L3 > L2"]);
		// At or below maxRisk the band plays no part: a plain CLEAR without a confidence lets it through.
		const l2 = { ...withReview(lane, {}), meta: { ...withReview(lane, {}).meta, risk: "L2" as const } };
		expect(laneLandBlockers(l2, policy, true, false)).toEqual([]);
		h.close();
	});

	test("review confidence AC-7·D: the auto card shows the CLEAR confidence with two decimals", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo);
		const shown = (confidence?: number) =>
			buildLaneOutcomeCard(
				{
					...lane,
					meta: {
						...lane.meta,
						review: {
							sha,
							verdict: "CLEAR",
							model: "m/x",
							at: 0,
							notes: "",
							...(confidence === undefined ? {} : { confidence }),
						},
					},
				},
				{ kind: "auto" },
			).text;
		expect(shown(0.9)).toContain("🔎 독립 리뷰 CLEAR 0.90 · m/x");
		// An older receipt without a confidence reads as before.
		expect(shown()).toContain("🔎 독립 리뷰 CLEAR · m/x");
		h.close();
	});

	test("run QA AC-2·AC-3·AC-4·AC-5 (bot-org-risk-gates 단계 3): the QA reasons of laneLandBlockers", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo, { risk: "L3" });
		const review = { model: "m", timeoutMs: 1000, confident: { maxRisk: "L3" as const, minConfidence: 0.8 } };
		const qa = { minRisk: "L3" as const, overlay: "/qa.omp.yml", model: "zai/glm-5.3-flash:high", timeoutMs: 1000 };
		const policy = { repos: [repo], maxRisk: "L2" as const, review, qa };
		const cleared: LaneRow = {
			...lane,
			meta: {
				...lane.meta,
				review: { sha, verdict: "CLEAR", model: "m", at: 0, notes: "", confidence: 0.9 },
			},
		};
		const withQa = (row: LaneRow, over: Partial<NonNullable<LaneRow["meta"]["qa"]>> | undefined): LaneRow => ({
			...row,
			meta: {
				...row.meta,
				qa: over === undefined ? undefined : { sha, verdict: "PASS", findings: [], model: qa.model, at: 0, ...over },
			},
		});
		// AC-1: the claim commit's PASS lets it through.
		expect(laneLandBlockers(withQa(cleared, {}), policy, true, false)).toEqual([]);
		expect(laneLandBlockers(withQa(cleared, undefined), policy, true, false)).toEqual([QA_MISSING]);
		// AC-2
		expect(laneLandBlockers(withQa(cleared, { verdict: "FAIL" }), policy, true, false)).toEqual([QA_FAIL]);
		expect(
			laneLandBlockers(withQa(cleared, { verdict: "inconclusive", reason: "시간 초과" }), policy, true, false),
		).toEqual(["실행 QA 확인 불가(시간 초과)"]);
		// AC-3: a new claim commit (its checks and review follow it) is not freed by the old commit's PASS.
		const next = "f".repeat(40);
		const passed = withQa(cleared, {});
		const reclaimed: LaneRow = {
			...passed,
			meta: {
				...passed.meta,
				sha: next,
				checks: { head: next, results: passed.meta.checks?.results ?? [] },
				review: { sha: next, verdict: "CLEAR", model: "m", at: 0, notes: "", confidence: 0.9 },
			},
		};
		expect(laneLandBlockers(reclaimed, policy, true, false)).toEqual([QA_MISSING]);
		// AC-4: an L2 lane, and any lane without policy.qa, has no QA reason.
		const l2: LaneRow = { ...cleared, meta: { ...cleared.meta, risk: "L2" } };
		expect(laneLandBlockers(l2, policy, true, false)).toEqual([]);
		const { qa: _off, ...withoutQa } = policy;
		expect(laneLandBlockers(withQa(cleared, undefined), withoutQa, true, false)).toEqual([]);
		expect(laneLandBlockers(withQa(cleared, { verdict: "FAIL" }), withoutQa, true, false)).toEqual([]);
		// AC-5: an L4 (unreviewable) lane and an unrated one outside the band get the risk only, never a QA reason.
		const l4: LaneRow = { ...cleared, meta: { ...cleared.meta, risk: "L4", review: undefined } };
		expect(laneLandBlockers(l4, policy, true, false)).toEqual(["위험 L4 > L2"]);
		const unrated: LaneRow = { ...cleared, meta: { ...cleared.meta, risk: undefined } };
		expect(laneLandBlockers(unrated, policy, true, false)).toEqual(["위험 L3 > L2"]);
		h.close();
	});

	test("run QA: the cards show the receipt under the review line with at most three redacted findings", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo, { risk: "L3" });
		const token = ["xoxb", "TEST", "0"].join("-");
		const findings = ["bun test → 3 fail", `token ${token} 노출`, "셋째", "넷째"];
		const row = (verdict: "PASS" | "FAIL" | "inconclusive", reason?: string): LaneRow => ({
			...lane,
			meta: {
				...lane.meta,
				review: { sha, verdict: "CLEAR", model: "m/x", at: 0, notes: "" },
				qa: {
					sha,
					verdict,
					findings,
					model: "zai/glm-5.3-flash:high",
					at: 0,
					...(reason === undefined ? {} : { reason }),
				},
			},
		});
		const auto = buildLaneOutcomeCard(row("PASS"), { kind: "auto" }).text;
		expect(auto).toContain("🔎 독립 리뷰 CLEAR · m/x\n🧪 실행 QA(glm-5.3-flash): PASS");
		const ask = buildLaneOutcomeCard(row("FAIL"), { kind: "ask", skipped: [QA_FAIL] }).text;
		expect(ask).toContain("🧪 실행 QA(glm-5.3-flash): FAIL");
		expect(ask).toContain("> bun test → 3 fail");
		expect(ask).toContain("> 셋째");
		expect(ask).not.toContain("넷째");
		expect(ask).not.toContain(token);
		expect(ask).toContain("> token [REDACTED] 노출");
		const unsure = buildLaneOutcomeCard(row("inconclusive", "시간 초과"), { kind: "ask" }).text;
		expect(unsure).toContain("🧪 실행 QA(glm-5.3-flash): 확인 불가(시간 초과)");
		// A receipt of another commit is not shown.
		const stale: LaneRow = { ...row("PASS"), meta: { ...row("PASS").meta, sha: "f".repeat(40) } };
		expect(buildLaneOutcomeCard(stale, { kind: "auto" }).text).not.toContain("실행 QA");
		h.close();
	});
});

describe("Outcome card: the claim commit's changes and overlaps", () => {
	const changesOf = (sha: string, over: Partial<LaneChanges> = {}): LaneChanges => ({
		sha,
		files: 7,
		insertions: 40,
		deletions: 3,
		top: [
			{ path: "src/a.ts", added: 30, deleted: 1 },
			{ path: "src/b.ts", added: 5, deleted: 2 },
		],
		overlaps: [],
		baseDrift: [],
		...over,
	});
	const withChanges = (lane: LaneRow, changes: LaneChanges): LaneRow => ({ ...lane, meta: { ...lane.meta, changes } });
	const bodyLines = (lane: LaneRow): string[] => (buildLaneOutcomeCard(lane, { kind: "ask" }).body ?? "").split("\n");
	const askIndex = (lines: string[]): number => lines.findIndex((line) => line.includes("머지할까요?"));

	test("qa-ae B4: a token-shaped QA reason is masked and cut on the lane card", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo);
		const reason = `${["xoxb", "TEST", "0"].join("-")} ${"가".repeat(400)}`;
		const qa: LaneQa = { sha, verdict: "inconclusive", reason, findings: [], model: "p/m", at: 1 };
		const text = buildLaneOutcomeCard({ ...lane, meta: { ...lane.meta, qa } }, { kind: "ask" }).body ?? "";
		const line = text.split("\n").find((l) => l.includes("확인 불가")) ?? "";
		expect(line).not.toBe("");
		expect(line).not.toContain("xoxb-TEST-0");
		expect(line.length).toBeLessThan(260);
		h.close();
	});

	test("AC-6b: the first ask card is posted with the 변경 field and the top line, computed at the close", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo);
		expect(lane.meta.changes).toMatchObject({
			sha,
			files: 1,
			insertions: 1,
			deletions: 0,
			overlaps: [],
			baseDrift: [],
		});
		const cards = cardPosts(h.transport, lane);
		expect(cards).toHaveLength(1);
		expect(JSON.stringify(cards[0]?.embeds ?? [])).toContain("1개 파일 · +1 −0");
		expect(cards[0]?.content).toContain("변경: a.txt (+1 −0)");
		expect(cards[0]?.content).not.toContain("겹침");
		h.close();
	});

	test("the claim summary's mention syntax pings nobody on the Discord card; the title is not escaped twice (qa-l #82)", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane } = await closeLane(h, repo, {
			title: "R&D 정리",
			summary: "끝 @everyone <@999999999999999999> 확인",
		});
		const cards = cardPosts(h.transport, lane);
		expect(cards).toHaveLength(1);
		expect(cards[0]?.allowedMentions).toEqual({ parse: [] });
		const [embed] = (cards[0]?.embeds ?? []) as Array<{ title?: string; description?: string }>;
		expect(embed?.title).toBe("🔍 머지 대기 · R&D 정리");
		expect(embed?.description).toContain("• 끝 @");
		expect(JSON.stringify([cards[0]?.content, cards[0]?.embeds])).not.toContain("&amp;");
		h.close();
	});

	test("AC-3: this lane's own diff failed: 변경 reads 확인 실패 and no 변경 line", async () => {
		const { repo } = repoWithOrigin();
		const failing: GitRunner = (args) =>
			args.includes("merge-base")
				? Promise.resolve({ code: 128, stdout: "", stderr: "fatal: no base\n" })
				: defaultGit(args);
		const h = laneHarness(home.dir, { changesGit: failing });
		const { lane, sha } = await closeLane(h, repo);
		expect(lane.meta.changes).toMatchObject({ sha, files: 0, top: [] });
		expect(lane.meta.changes?.error).toContain("merge-base 실패");
		expect(h.logs.some((line) => line.includes("lane_changes_failed"))).toBe(true);
		const card = buildLaneOutcomeCard(lane, { kind: "ask" });
		expect(card.fields).toContainEqual({ label: "변경", value: "확인 실패" });
		expect(card.text).not.toContain("변경:");
		const cards = cardPosts(h.transport, lane);
		expect(cards).toHaveLength(1);
		expect(JSON.stringify(cards[0]?.embeds ?? [])).toContain("확인 실패");
		h.close();
	});

	test("AC-4: without changes, or with changes of another commit, the card is exactly as before", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane } = await closeLane(h, repo);
		const without: LaneRow = { ...lane, meta: { ...lane.meta, changes: undefined } };
		const stale = withChanges(lane, changesOf("0".repeat(40), { overlaps: [{ lane: "x", files: ["src/a.ts"] }] }));
		for (const view of [
			{ kind: "ask" },
			{ kind: "auto" },
			{ kind: "merging", queued: false },
			{ kind: "result" },
		] as const) {
			const before = buildLaneOutcomeCard(without, view);
			expect(buildLaneOutcomeCard(stale, view)).toEqual(before);
			expect(before.fields?.map((field) => field.label)).toEqual([
				"수락기준(봇 확인/전체)",
				"재실행 검사",
				"브랜치",
				"커밋",
			]);
			expect(before.text).not.toContain("변경");
		}
		h.close();
	});

	test("AC-5: the top and overlap lines come before the merge question; no overlap, no overlap line", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await closeLane(h, repo);
		const plain = withChanges(lane, changesOf(sha));
		const plainLines = bodyLines(plain);
		const top = plainLines.findIndex((line) => line.startsWith("변경: "));
		expect(plainLines[top]).toBe("변경: src/a.ts (+30 −1), src/b.ts (+5 −2) 외 5개");
		expect(top).toBeGreaterThan(plainLines.findIndex((line) => line.startsWith("✅ check")));
		expect(top).toBeLessThan(askIndex(plainLines));
		expect(plainLines.some((line) => line.includes("겹침"))).toBe(false);
		expect(buildLaneOutcomeCard(plain, { kind: "ask" }).fields).toContainEqual({
			label: "변경",
			value: "7개 파일 · +40 −3",
		});

		const overlapping = withChanges(
			lane,
			changesOf(sha, { overlaps: [{ lane: "other", files: ["src/a.ts", "src/b.ts"] }], baseDrift: ["src/c.ts"] }),
		);
		const lines = bodyLines(overlapping);
		const overlap = lines.findIndex((line) => line.startsWith("⚠️ 겹침: "));
		expect(lines[overlap]).toBe("⚠️ 겹침: 레인 `other` — src/a.ts, src/b.ts · base가 그새 바꾼 파일 — src/c.ts");
		expect(overlap).toBeGreaterThan(top - 1);
		expect(overlap).toBeLessThan(askIndex(lines));
		expect(buildLaneOutcomeCard(overlapping, { kind: "ask" }).text).toContain(lines[overlap] ?? "?");

		const partial = withChanges(lane, changesOf(sha, { baseDrift: ["src/c.ts"], overlapError: "레인 x diff 실패" }));
		expect(bodyLines(partial)).toContain("⚠️ 겹침: base가 그새 바꾼 파일 — src/c.ts (일부 확인 실패)");
		const failedOnly = withChanges(lane, changesOf(sha, { overlapError: "base 변경 조회 실패" }));
		expect(bodyLines(failedOnly).filter((line) => line.includes("겹침"))).toEqual(["⚠️ 겹침: 일부 확인 실패"]);

		// Auto, merging and result cards gain the field only.
		for (const view of [{ kind: "auto" }, { kind: "merging", queued: true }] as const) {
			const card = buildLaneOutcomeCard(overlapping, view);
			expect(card.fields).toContainEqual({ label: "변경", value: "7개 파일 · +40 −3" });
			expect(card.text).not.toContain("겹침");
			expect(card.text).not.toContain("변경:");
		}
		h.close();
	});

	test("AC-6: `!reopen` and a not-ff landing sent back to work drop the changes", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane } = await closeLane(h, repo);
		expect(requireLane(h, lane.name).meta.changes).toBeDefined();
		h.manager.onOwnerMessage(requireLane(h, lane.name), "!reopen 하나만 더");
		await h.settle();
		const reopened = requireLane(h, lane.name);
		expect(reopened.status).toBe("working");
		expect(reopened.meta.changes).toBeUndefined();

		const other = repoWithOrigin();
		const closed = await closeLane(h, other.repo, { title: "notff" });
		expect(requireLane(h, closed.lane.name).meta.changes).toBeDefined();
		// A conflict: the core leaves the rebase to the lane.
		conflictIn(other.repo);
		await h.manager.requestLand(closed.lane.name, "owner");
		await h.settle();
		const working = requireLane(h, closed.lane.name);
		expect(working.status).toBe("working");
		expect(working.meta.changes).toBeUndefined();
		h.close();
	});

	test("a re-claimed lane retires its older Outcome card: pointer text, no buttons (AC-6)", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane } = await closeLane(h, repo);
		const card1 = cardPosts(h.transport, requireLane(h, lane.name)).at(-1);
		if (card1 === undefined) throw new Error("no Outcome card after the first close");
		expect(shownNow(h.transport, card1.id).components).not.toBe("[]");

		h.manager.onOwnerMessage(requireLane(h, lane.name), "!reopen 하나만 더");
		await h.settle();
		// The rework view already removed the buttons on the old card.
		expect(shownNow(h.transport, card1.id).text).toContain("다시 작업 중");
		expect(shownNow(h.transport, card1.id).components).toBe("[]");

		commitIn(lane.cwd, "b.txt");
		expect(
			await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "HEAD", summary: "b.txt 추가" }),
		).toContain("검증 통과");
		await h.settle();
		const current = requireLane(h, lane.name);
		const card2 = cardPosts(h.transport, current).find((post) => post.id !== card1.id);
		if (card2 === undefined) throw new Error("no Outcome card after the second close");
		expect(current.meta.land?.cardTs).toBe(card2.id);
		// The newest card asks; the older one stops at the pointer line without buttons.
		expect(shownNow(h.transport, card2.id).components).not.toBe("[]");
		const oldShown = shownNow(h.transport, card1.id);
		expect(oldShown.text).toContain("지난 것입니다");
		expect(oldShown.components).toBe("[]");
		h.close();
	});
});

describe("merge and discard by the owner (AC-6)", () => {
	test("`머지해`·`폐기해` count only as the whole message and only while the landing is pending or blocked", () => {
		expect(classifyClosedLaneMessage("머지해", "pending")).toBe("land");
		expect(classifyClosedLaneMessage("  머지해\n", "blocked")).toBe("land");
		expect(classifyClosedLaneMessage("폐기해", "pending")).toBe("discard");
		expect(classifyClosedLaneMessage("폐기해", "blocked")).toBe("discard");
		for (const state of ["landed", "merged-not-pushed", "discarded", undefined] as const) {
			expect(classifyClosedLaneMessage("머지해", state)).toBe("question");
			expect(classifyClosedLaneMessage("폐기해", state)).toBe("question");
		}
		expect(classifyClosedLaneMessage("머지해 줘 제발", "pending")).toBe("question");
		expect(classifyClosedLaneMessage("머지해야 하나?", "pending")).toBe("question");
		expect(classifyClosedLaneMessage("머지해.", "pending")).toBe("question");
		expect(classifyClosedLaneMessage("이거 왜 이렇게 했어?", "pending")).toBe("question");
		expect(classifyClosedLaneMessage("!reopen 고쳐", "pending")).toBe("reopen");
		expect(classifyClosedLaneMessage("!queue", "pending")).toBe("control");
	});

	test("discard removes the worktree and the branch: state discarded, nothing merged", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const before = headOf(repo);
		const counted = countingLand();
		const h = laneHarness(home.dir, { land: counted.land });
		const { lane, sha } = await closeLane(h, repo);

		const outcome = await h.manager.discard(lane.name);
		await h.settle();
		expect(outcome.handled).toBe(true);
		const discarded = requireLane(h, lane.name);
		expect(discarded.status).toBe("closed");
		expect(discarded.meta.land?.state).toBe("discarded");
		expect(discarded.meta.sha).toBe(sha);
		expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
		expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).toBe("");
		expect(headOf(repo)).toBe(before);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(before);
		expect(counted.calls).toHaveLength(0);
		expect(shownNow(h.transport, discarded.meta.land?.cardTs ?? "").components).not.toContain("jabbu:lane:");
		// Nothing is left to merge or discard.
		expect((await h.manager.requestLand(lane.name, "owner")).handled).toBe(false);
		expect((await h.manager.discard(lane.name)).handled).toBe(false);
		expect(counted.calls).toHaveLength(0);
		h.close();
	});

	test("discard refuses when the branch survives removal: the lane stays pending, the branch is named", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const before = headOf(repo);
		const real = createTaskHostOps();
		const h = laneHarness(home.dir, {
			hostOps: {
				...real,
				// The worktree goes but `branch -D` fails: only the worktree removal runs.
				async removeWorktree(input) {
					git(input.repo, "worktree", "remove", "--force", input.worktree);
				},
			},
		});
		const { lane, sha } = await closeLane(h, repo);

		const outcome = await h.manager.discard(lane.name);
		await h.settle();
		expect(outcome.handled).toBe(false);
		expect(outcome.text).toContain(lane.meta.branch ?? "");
		const kept = requireLane(h, lane.name);
		expect(kept.status).toBe("closed");
		expect(kept.meta.land?.state).toBe("pending");
		expect(kept.meta.sha).toBe(sha);
		expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
		expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).not.toBe("");
		expect(headOf(repo)).toBe(before);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(before);
		h.close();
	});

	test("failLaunch records the surviving branch as cleanup instead of claiming it was deleted", async () => {
		const { repo } = repoWithOrigin();
		const real = createTaskHostOps();
		const h = laneHarness(home.dir, {
			hostOps: {
				...real,
				async removeWorktree(input) {
					git(input.repo, "worktree", "remove", "--force", input.worktree);
				},
			},
		});
		const started = await startLandLane(h, repo);
		await h.manager.failLaunch(started.originKey, "refused");
		await h.settle();
		const closed = requireLane(h, started.name);
		expect(closed.status).toBe("closed");
		expect(closed.meta.land?.state).toBe("discarded");
		expect(closed.meta.land?.cleanup).toContain(started.meta.branch ?? "");
		expect(git(repo, "branch", "--list", started.meta.branch ?? "")).not.toBe("");
		const notice = cardPosts(h.transport, started).find((post) =>
			(post.content ?? "").startsWith("❌ 레인을 시작하지 못했습니다"),
		);
		expect(notice?.content).toContain(started.meta.branch ?? "");
		expect(notice?.content).not.toContain("지웠습니다");
		h.close();
	});

	test("(r55 F1) a start that fails after the worktree is made logs the surviving branch with the lane id", async () => {
		const { repo } = repoWithOrigin();
		const real = createTaskHostOps();
		const h = laneHarness(home.dir, {
			hostOps: {
				...real,
				// The branch is made but the worktree directory is not a git worktree, so the start fails reading
				// its HEAD after `created`; the cleanup removes the directory only, leaving the branch behind.
				async createWorktree(input) {
					git(input.repo, "branch", input.branch);
					mkdirSync(input.worktree, { recursive: true });
					return { ok: true, value: null };
				},
				async removeWorktree(input) {
					rmSync(input.worktree, { recursive: true, force: true });
				},
			},
		});
		const error = await h.manager.start({ title: "cleanup", cwd: repo, channel: CHANNEL }).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("cannot read HEAD");
		expect(h.store.listLanes()).toHaveLength(0);
		expect(git(repo, "branch", "--list", "lane/L-20270115-01")).not.toBe("");
		expect(h.logs.some((line) => line.includes("lane_worktree_cleanup_left") && line.includes("L-20270115-01"))).toBe(
			true,
		);
		h.close();
	});

	test("(r55 F3) a worktree-less lane paused mid-verdict is superseded, not an invalid transition", async () => {
		const { repo } = repoWithOrigin();
		let name = "";
		const h = laneHarness(home.dir, {
			collectDiff: async (laneCwd, range, sha) => {
				// The owner pauses the lane while the integrity read runs: the verdict must end superseded.
				if (name !== "") h.store.transitionLane(name, "paused", { event: "paused", detail: "owner paused" });
				return collectLaneDiff(laneCwd, range, sha);
			},
		});
		const started = await h.manager.start({ title: "legacy", cwd: repo, channel: CHANNEL, acceptance: [CHECK_A] });
		await h.settle();
		name = started.name;
		// An older row without worktree/branch/repo: the close has no `lands` to gate the superseded check on.
		h.store.patchLane(started.name, undefined, { repo: undefined, worktree: undefined, branch: undefined });
		const sha = commitIn(started.cwd, "b.txt");
		const text = await h.manager.claimDone(started.originKey, {
			repo: started.cwd,
			commit: sha,
			summary: "b.txt 추가",
		});
		await h.settle();
		expect(text).toContain("claim superseded by the owner");
		expect(requireLane(h, started.name).status).toBe("paused");
		h.close();
	});

	test("a merged-not-pushed lane whose land moved during the push check is not marked landed", async () => {
		const { repo, bare, base } = repoWithOrigin();
		let flip: (() => void) | undefined;
		const flippingGit: GitRunner = async (args) => {
			flip?.();
			flip = undefined;
			return defaultGit(args);
		};
		const h = laneHarness(home.dir, { landGit: flippingGit });
		const { lane, sha } = await closeLane(h, repo);
		const other = tempDir("jabbu-lane-land-clone-");
		git(other, "clone", "-q", bare, ".");
		commitIn(other, "theirs.txt");
		git(other, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(requireLane(h, lane.name).meta.land?.state).toBe("merged-not-pushed");

		git(repo, "pull", "-q", "--rebase", "origin", base);
		git(repo, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
		// The owner reopens the lane while the push check runs: the re-read must see it.
		flip = () => {
			h.store.patchLane(lane.name, undefined, { land: { state: "pending", attempts: 0 } });
		};
		await h.manager.tick();
		await h.settle();
		const after = requireLane(h, lane.name);
		expect(after.meta.land?.state).toBe("pending");
		expect(after.meta.sha).toBe(sha);
		h.close();
	});

	test("claimDone resolves the claim sha before the verdict: the verdict sees the resolved commit, not HEAD", async () => {
		const { repo } = repoWithOrigin();
		let seen: string | undefined;
		const h = laneHarness(home.dir, {
			verify: async (claim, cwd, baseSha, baseBranch) => {
				seen = claim.commit;
				return verifyClaim(claim, cwd, baseSha, baseBranch);
			},
		});
		const { lane, sha } = await closeLane(h, repo);
		expect(seen).toBe(sha);
		expect(lane.meta.claim?.commit).toBe(sha);
		expect(lane.meta.sha).toBe(sha);
		h.close();
	});

	test("requests for one lane at the same time, and after it landed: landLane runs once", async () => {
		const { repo } = repoWithOrigin();
		const counted = countingLand();
		const h = laneHarness(home.dir, { land: counted.land });
		const { lane } = await closeLane(h, repo);
		const both = await Promise.all([
			h.manager.requestLand(lane.name, "owner"),
			h.manager.requestLand(lane.name, "owner"),
		]);
		await h.settle();
		expect(both.map((outcome) => outcome.handled).sort()).toEqual([false, true]);
		expect((await h.manager.requestLand(lane.name, "owner")).handled).toBe(false);
		expect(counted.calls).toHaveLength(1);
		expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
		h.close();
	});

	test("a working lane takes neither a merge nor a discard", async () => {
		const { repo } = repoWithOrigin();
		const counted = countingLand();
		const h = laneHarness(home.dir, { land: counted.land });
		const lane = await h.manager.start({ title: "land", cwd: repo, channel: CHANNEL });
		await h.settle();
		expect((await h.manager.requestLand(lane.name, "owner")).handled).toBe(false);
		expect((await h.manager.discard(lane.name)).handled).toBe(false);
		expect(counted.calls).toHaveLength(0);
		expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
		h.close();
	});

	describe("through the daemon: thread messages and card buttons", () => {
		let transport: WaitingDiscordTransport;
		let laneThread = "";
		let drivers: Map<string, FakeOmpDriver>;
		let counted: { land: LandLane; calls: LandRequest[] };
		let logs: string[];

		beforeEach(() => {
			transport = new WaitingDiscordTransport();
			transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
			drivers = new Map();
			counted = countingLand();
			logs = [];
		});

		/** A daemon with one closed lane `ask` waiting for the owner's merge decision. */
		async function pendingLane(herdrBoard?: { url: string }): Promise<{
			daemon: Daemon;
			repo: string;
			bare: string;
			base: string;
			rootId: string;
			cardId: string;
			sha: string;
		}> {
			const { repo, bare, base } = repoWithOrigin();
			const sessions = new FakeSessionStore();
			const clock = { now: () => Date.now() };
			const daemon = testDaemon({
				config: herdrBoard === undefined ? laneConfig() : { ...laneConfig(), herdrBoard },
				channels: [discordBinding(transport)],
				log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
				landLane: counted.land,
				driverFactory: (origin, sessionDir) => {
					const driver = new FakeOmpDriver({ sessionDir, store: sessions });
					drivers.set(origin, driver);
					return driver;
				},
			});
			daemons.push(daemon);
			await daemon.start();
			await daemon.inject({ origin: `discord/dm/${OWNER_DM}`, asOwner: true, text: `작업: ask @${repo}` });
			await transport.waitForPosts((text) => text.startsWith("ECHO 작업:"));
			const rootId = transport.posts((text) => text === "🔄 ask")[0]?.id ?? "";
			laneThread = rootId;
			const claim = daemon.hostToolsFor("jabbu/work/ask").find((tool) => tool.name === "jabbu_claim_done");
			const worktree = daemon.store.getLane("ask")?.cwd ?? "";
			const sha = commitIn(worktree, "a.txt");
			const signal = new AbortController().signal;
			// The card is answerable once the lane recorded it (its ts), not as soon as it shows in the thread.
			const recorded = cardRecorded(daemon.store, "ask");
			expect(await claim?.execute({ repo: worktree, commit: "HEAD", summary: "a.txt 추가" }, { signal })).toContain(
				"검증 통과",
			);
			await transport.waitForPosts((text) => text.startsWith("🔍 머지 대기"));
			await recorded;
			const cardId = transport.posts((text) => text.startsWith("🔍 머지 대기"))[0]?.id ?? "";
			expect(daemon.store.getLane("ask")?.meta.land?.state).toBe("pending");
			return { daemon, repo, bare, base, rootId, cardId, sha };
		}

		const send = (content: string, id: string, rootId: string) =>
			transport.emitMessage({ id, channel_id: rootId, guild_id: GUILD, author: { id: OWNER }, content, type: 0 });
		let interactions = 0n;
		const click = (customId: string, cardId: string) => {
			interactions += 1n;
			const id = String(7200000000000000000n + interactions);
			return transport.emitInteraction({
				id,
				application_id: "600000000000000000",
				type: 3,
				token: `token-${id}`,
				channel_id: laneThread,
				guild_id: GUILD,
				member: { user: { id: OWNER } },
				data: { custom_id: customId, component_type: 2 },
				message: { id: cardId, channel_id: laneThread },
			});
		};
		const lanePrompts = () => drivers.get("jabbu/work/ask")?.calls.filter((call) => call.startsWith("prompt:")) ?? [];
		const landState = (daemon: Daemon) => daemon.store.getLane("ask")?.meta.land?.state;

		test("with herdrBoard.url the daemon's Outcome card links the dashboard diff view of the lane", async () => {
			await pendingLane({ url: "https://board.test/" });
			const [card] = transport.posts((text) => text.startsWith("🔍 머지 대기"));
			expect(card?.content).toContain("변경 보기: https://board.test/?diff=lane%3Aask");
		});

		test("`머지해` (the whole message) lands the lane without reaching omp; a later `머지해` is an ordinary question", async () => {
			const { daemon, bare, base, rootId, sha } = await pendingLane();
			await send("머지해", "7100000000000000100", rootId);
			await transport.waitForPosts((text) => text.includes("머지했습니다"));
			expect(counted.calls).toHaveLength(1);
			expect(landState(daemon)).toBe("landed");
			expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
			expect(transport.posts((text) => text.includes("머지했습니다"))[0]?.content).toContain(`origin/${base}`);
			expect(lanePrompts().some((call) => call.includes("머지해"))).toBe(false);
			expect(daemon.store.getInbound(`${CHANNEL}:7100000000000000100`)).toMatchObject({
				originKey: "jabbu/work/ask",
				state: "answered",
			});

			await send("머지해", "7100000000000000200", rootId);
			await transport.waitForPosts((text) => text.startsWith("ECHO") && text.includes("머지해"));
			expect(counted.calls).toHaveLength(1);
			expect(landState(daemon)).toBe("landed");
		});

		test("after the landing the lane session works from the repository, and `!reopen` is refused by the core", async () => {
			const { daemon, repo, rootId } = await pendingLane();
			const worktree = daemon.store.getLane("ask")?.cwd ?? "";
			expect(daemon.cwdFor("jabbu/work/ask")).toBe(worktree);
			await send("머지해", "7100000000000000100", rootId);
			await transport.waitForPosts((text) => text.includes("머지했습니다"));
			expect(existsSync(worktree)).toBe(false);
			expect(daemon.cwdFor("jabbu/work/ask")).toBe(repo);

			await send("!reopen 하나만 더", "7100000000000000200", rootId);
			await transport.waitForPosts((text) => text.includes("worktree가 없습니다"));
			const lane = daemon.store.getLane("ask");
			expect(lane?.status).toBe("closed");
			expect(lane?.meta.land?.state).toBe("landed");
			expect(lane?.history.map((entry) => entry.event)).not.toContain("reopened");
			expect(lanePrompts().some((call) => call.includes("!reopen"))).toBe(false);
		});

		test("`!reopen` while the merge is still waiting reopens the lane and drops the landing", async () => {
			const { daemon, rootId, cardId } = await pendingLane();
			await send("!reopen 하나만 더", "7100000000000000200", rootId);
			await transport.waitForPosts((text) => text.startsWith("ECHO !reopen 하나만 더"));
			const lane = daemon.store.getLane("ask");
			expect(lane?.status).toBe("working");
			expect(lane?.meta.land).toBeUndefined();
			expect(existsSync(lane?.meta.worktree ?? "")).toBe(true);
			// The stale card's button no longer lands anything.
			await click("jabbu:lane:merge:ask", cardId);
			expect(counted.calls).toHaveLength(0);
			expect(daemon.store.getLane("ask")?.status).toBe("working");
		});

		test("`머지해 줘 제발`, `머지해야 하나?` and a plain question are answered by the lane session; nothing lands", async () => {
			const { daemon, rootId } = await pendingLane();
			for (const [index, text] of ["머지해 줘 제발", "머지해야 하나?", "이거 왜 이렇게 했어?"].entries()) {
				await send(text, `710000000000000030${index}`, rootId);
				await transport.waitForPosts((post) => post.startsWith("ECHO") && post.includes(text));
				expect(lanePrompts().at(-1)).toContain(text);
			}
			expect(counted.calls).toHaveLength(0);
			expect(landState(daemon)).toBe("pending");
			expect(daemon.store.getLane("ask")?.status).toBe("closed");
			expect(daemon.store.getLane("ask")?.history.at(-1)?.event).toBe("owner_question");
		});

		test("the `머지` button lands once however often it is clicked, and the card loses its buttons", async () => {
			const { daemon, bare, base, cardId, sha } = await pendingLane();
			expect(JSON.stringify(transport.posts().find((post) => post.id === cardId)?.components)).toContain(
				"jabbu:lane:merge:ask",
			);
			await Promise.all([click("jabbu:lane:merge:ask", cardId), click("jabbu:lane:merge:ask", cardId)]);
			await click("jabbu:lane:merge:ask", cardId);
			expect(counted.calls).toHaveLength(1);
			expect(landState(daemon)).toBe("landed");
			expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
			const shown = shownNow(transport, cardId);
			expect(shown.components).not.toContain("jabbu:lane:");
			expect(shown.text).toContain(`origin/${base}`);
			expect(logs.some((line) => line.includes("event=action_ignored"))).toBe(false);
		});

		test("the `폐기` button discards: worktree and branch gone, nothing merged", async () => {
			const { daemon, repo, cardId } = await pendingLane();
			const lane = daemon.store.getLane("ask");
			const before = headOf(repo);
			await click("jabbu:lane:discard:ask", cardId);
			expect(landState(daemon)).toBe("discarded");
			expect(existsSync(lane?.meta.worktree ?? "")).toBe(false);
			expect(git(repo, "branch", "--list", lane?.meta.branch ?? "")).toBe("");
			expect(headOf(repo)).toBe(before);
			expect(counted.calls).toHaveLength(0);
			expect(shownNow(transport, cardId).components).not.toContain("jabbu:lane:");
			// A merge click on the discarded lane lands nothing, and the owner is told why in the lane's thread.
			await click("jabbu:lane:merge:ask", cardId);
			expect(counted.calls).toHaveLength(0);
			expect(transport.posts().some((post) => (post.content ?? "").startsWith("⚠️ 머지할 상태가 아닙니다"))).toBe(true);
		});

		test("`폐기해` (the whole message) discards without reaching omp", async () => {
			const { daemon, repo, rootId } = await pendingLane();
			const lane = daemon.store.getLane("ask");
			await send("폐기해", "7100000000000000400", rootId);
			await transport.waitForPosts((text) => text.includes("폐기했습니다"));
			expect(landState(daemon)).toBe("discarded");
			expect(existsSync(lane?.meta.worktree ?? "")).toBe(false);
			expect(git(repo, "branch", "--list", lane?.meta.branch ?? "")).toBe("");
			expect(counted.calls).toHaveLength(0);
			expect(lanePrompts().some((call) => call.includes("폐기해"))).toBe(false);
		});

		test("a button of a lane that does not exist is settled on the card, not ignored silently", async () => {
			const { cardId } = await pendingLane();
			await click("jabbu:lane:merge:nope", cardId);
			expect(counted.calls).toHaveLength(0);
			expect(shownNow(transport, cardId).text).toContain("찾을 수 없");
		});
	});
});

describe("a not-done lane merged into the base branch outside the lane", () => {
	/** A worktree lane whose claim of `b.txt` failed its check (`a.txt`): not-done with the real claim sha. */
	async function notDoneLane(h: LaneHarness, repo: string): Promise<{ lane: LaneRow; sha: string; base: string }> {
		const base = baseOf(repo);
		const started = await h.manager.start({ title: "outside", cwd: repo, channel: CHANNEL, acceptance: [CHECK_A] });
		await h.settle();
		const sha = commitIn(started.cwd, "b.txt");
		const text = await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: sha, summary: "b.txt" });
		await h.settle();
		expect(text).toContain("[not-done]");
		const lane = requireLane(h, started.name);
		expect(lane.status).toBe("not-done");
		return { lane, sha, base };
	}

	/** A lane whose claim is two commits on a detached HEAD, plus a further detached commit after the claim: an
	 * outside squash of the detached tip takes the extra commit too, so the squashed tree is not the claim's tree
	 * and neither the cherry line nor the single-tree probe can see the claim in it. */
	async function detachedMultiClaim(
		h: LaneHarness,
		repo: string,
	): Promise<{ lane: LaneRow; sha: string; tip: string; base: string }> {
		const base = baseOf(repo);
		const started = await h.manager.start({ title: "outside", cwd: repo, channel: CHANNEL, acceptance: [CHECK_A] });
		await h.settle();
		git(started.cwd, "checkout", "-q", "--detach", "HEAD");
		commitIn(started.cwd, "b.txt");
		const sha = commitIn(started.cwd, "c.txt");
		const text = await h.manager.claimDone(started.originKey, {
			repo: started.cwd,
			commit: sha,
			summary: "b.txt c.txt",
		});
		await h.settle();
		expect(text).toContain("[not-done]");
		const lane = requireLane(h, started.name);
		expect(lane.status).toBe("not-done");
		const tip = commitIn(started.cwd, "d.txt");
		return { lane, sha, tip, base };
	}

	function expectLandedOutside(h: LaneHarness, lane: LaneRow, sha: string): void {
		const row = requireLane(h, lane.name);
		expect(row.status).toBe("closed");
		expect(row.meta.land?.state).toBe("landed");
		expect(row.meta.land?.cleanup).toBeUndefined();
		expect(row.meta.sha).toBe(sha);
		expect(row.history.at(-1)).toMatchObject({
			event: "landed",
			sha,
			detail: `레인 밖에서 머지됨 · claim ${sha.slice(0, 12)}`,
		});
		expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
		expect(git(lane.meta.repo ?? "", "branch", "--list", lane.meta.branch ?? "")).toBe("");
		expect(rootUpdates(h.transport, lane).at(-1)).toBe("✅ outside");
	}

	function expectUntouched(h: LaneHarness, lane: LaneRow, status: LaneRow["status"]): void {
		const row = requireLane(h, lane.name);
		expect(row.status).toBe(status);
		expect(row.meta.land).toBeUndefined();
		expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
		expect(git(lane.meta.repo ?? "", "branch", "--list", lane.meta.branch ?? "")).not.toBe("");
	}

	async function tick(h: LaneHarness): Promise<void> {
		await h.manager.tick();
		await h.settle();
	}

	test("the verdict hands the lane's base branch to verify", async () => {
		const repo = makeRepo(repos);
		const seen: (string | undefined)[] = [];
		const h = laneHarness(home.dir, {
			verify: async (_evidence, _cwd, _baseSha, baseBranch) => {
				seen.push(baseBranch);
				return { ok: false, reasons: ["x"] };
			},
		});
		const started = await h.manager.start({ title: "outside", cwd: repo, channel: CHANNEL });
		await h.settle();
		await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "s" });
		await h.settle();
		expect(seen).toEqual([baseOf(repo)]);
		h.close();
	});

	test("(A) fast-forward merge of the claim: the next tick closes it landed, worktree and branch gone", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await notDoneLane(h, repo);
		git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
		await tick(h);
		expectLandedOutside(h, lane, sha);
		// origin was not pushed to: nothing recorded as pushed, and nothing pushed by the core.
		expect(requireLane(h, lane.name).meta.land?.pushed).toBeUndefined();
		expect(headOf(bare, `refs/heads/${base}`)).not.toBe(sha);
		h.close();
	});

	test("(r55 F2) a turn that starts after stopWhenIdle leaves the worktree: landed, cleanup recorded", async () => {
		const { repo, bare, base } = repoWithOrigin();
		let busyCalls = 0;
		const h = laneHarness(home.dir, {
			// The first two reads (the entry and re-read guards) see an idle lane; the read after `stopWhenIdle`
			// sees the turn that started meanwhile.
			laneBusy: () => {
				busyCalls += 1;
				return busyCalls > 2;
			},
		});
		const { lane, sha } = await notDoneLane(h, repo);
		git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
		busyCalls = 0;
		await tick(h);
		const row = requireLane(h, lane.name);
		expect(row.status).toBe("closed");
		expect(row.meta.land?.state).toBe("landed");
		expect(row.meta.land?.cleanup).toContain(lane.meta.branch ?? "");
		expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
		expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).not.toBe("");
		expect(headOf(bare, `refs/heads/${base}`)).not.toBe(sha);
		expect(h.logs.some((line) => line.includes("lane_external_land_deferred"))).toBe(true);
		h.close();
	});

	/** Loose objects in the repo: every full external-land probe mints one (`squashedIn`'s probe commit). */
	function looseObjects(repo: string): number {
		const objects = join(repo, ".git", "objects");
		let count = 0;
		for (const entry of readdirSync(objects, { withFileTypes: true })) {
			if (!entry.isDirectory() || entry.name === "pack" || entry.name === "info") continue;
			count += readdirSync(join(objects, entry.name)).length;
		}
		return count;
	}

	test("r55 opt F1: a tick with unchanged tips does not re-probe; the backstop re-probes", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane } = await notDoneLane(h, repo);
		const before = looseObjects(repo);
		await tick(h);
		const afterFirst = looseObjects(repo);
		expect(afterFirst).toBeGreaterThan(before);
		expect(requireLane(h, lane.name).status).toBe("not-done");
		await tick(h);
		expect(looseObjects(repo)).toBe(afterFirst);
		h.advance(LAND_PROBE_BACKSTOP_MS + 1);
		await tick(h);
		expect(looseObjects(repo)).toBeGreaterThan(afterFirst);
		expect(requireLane(h, lane.name).status).toBe("not-done");
		h.close();
	});

	test("(r55 F4) a claim made on a detached HEAD and merged outside: the next tick closes it landed", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const started = await h.manager.start({ title: "outside", cwd: repo, channel: CHANNEL, acceptance: [CHECK_A] });
		await h.settle();
		// The lane commits on a detached HEAD: the claim is in no branch reflog.
		git(started.cwd, "checkout", "-q", "--detach", "HEAD");
		const sha = commitIn(started.cwd, "b.txt");
		const text = await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: sha, summary: "b.txt" });
		await h.settle();
		expect(text).toContain("[not-done]");
		const lane = requireLane(h, started.name);
		expect(lane.status).toBe("not-done");
		git(repo, "merge", "-q", "--ff-only", sha);
		await tick(h);
		expectLandedOutside(h, lane, sha);
		expect(headOf(bare, `refs/heads/${base}`)).not.toBe(sha);
		h.close();
	});

	test("r33 F2: the claim is a merge commit (the base merged into the branch): the outside merge still closes it landed", async () => {
		const { repo, base } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const started = await h.manager.start({ title: "outside", cwd: repo, channel: CHANNEL, acceptance: [CHECK_A] });
		await h.settle();
		commitIn(started.cwd, "b.txt");
		// The base moves ahead, so merging it into the branch is a real merge commit, not a no-op.
		commitIn(repo, "c.txt");
		// The lane merges the base branch into its own branch and claims the merge commit.
		git(started.cwd, "merge", "-q", "--no-ff", "-m", "merge base", base);
		const sha = headOf(started.cwd);
		const text = await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: sha, summary: "b.txt" });
		await h.settle();
		expect(text).toContain("[not-done]");
		const lane = requireLane(h, started.name);
		expect(lane.meta.claim?.commit).toBe(sha);
		git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
		await tick(h);
		expectLandedOutside(h, lane, sha);
		h.close();
	});

	test("(A) qa-ae B3: a `HEAD` claim that failed its check is settled landed after an outside merge, and the claim holds the resolved sha", async () => {
		const repo = makeRepo(repos);
		const h = laneHarness(home.dir);
		const started = await h.manager.start({ title: "outside", cwd: repo, channel: CHANNEL, acceptance: [CHECK_A] });
		await h.settle();
		const sha = commitIn(started.cwd, "b.txt");
		const text = await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "b.txt" });
		await h.settle();
		expect(text).toContain("[not-done]");
		const lane = requireLane(h, started.name);
		expect(lane.meta.claim?.commit).toBe(sha);
		git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
		await tick(h);
		expectLandedOutside(h, lane, sha);
		h.close();
	});

	test("(A) qa-ae B3: a lane that claims `HEAD` again after `!reopen` is settled landed too; meta.sha is cleared by the reopen as before", async () => {
		const repo = makeRepo(repos);
		const h = laneHarness(home.dir);
		const { lane: closed } = await closeLane(h, repo, { title: "outside" });
		expect(requireLane(h, closed.name).meta.sha).toBeDefined();
		h.manager.onOwnerMessage(requireLane(h, closed.name), "!reopen 하나만 더");
		await h.settle();
		const reopened = requireLane(h, closed.name);
		expect(reopened.status).toBe("working");
		expect(reopened.meta.sha).toBeUndefined();
		const sha = commitIn(reopened.cwd, "b.txt");
		git(reopened.cwd, "rm", "-q", "a.txt");
		git(reopened.cwd, "commit", "-q", "-m", "drop a.txt");
		const head = headOf(reopened.cwd);
		const text = await h.manager.claimDone(reopened.originKey, {
			repo: reopened.cwd,
			commit: "HEAD",
			summary: "b.txt",
		});
		await h.settle();
		expect(text).toContain("[not-done]");
		const lane = requireLane(h, closed.name);
		expect(lane.meta.sha).toBeUndefined();
		expect(lane.meta.claim?.commit).toBe(head);
		expect(head).not.toBe(sha);
		git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
		await tick(h);
		expectLandedOutside(h, lane, head);
		h.close();
	});

	test("(A) the claim rebased with the same patch onto a moved base branch: closed landed; origin having it is recorded as pushed", async () => {
		const { repo, base } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await notDoneLane(h, repo);
		commitIn(repo, "c.txt");
		git(repo, "cherry-pick", sha);
		expect(headOf(repo)).not.toBe(sha);
		git(repo, "push", "-q", "origin", base);
		git(repo, "fetch", "-q", "origin");
		await tick(h);
		expectLandedOutside(h, lane, sha);
		expect(requireLane(h, lane.name).meta.land?.pushed).toBe(`origin/${base}`);
		h.close();
	});

	test("(B) 11-12: the branch rebased with the claim's patch changed, then its tip fast-forward merged: closed landed", async () => {
		const repo = makeRepo(repos);
		const h = laneHarness(home.dir);
		const { lane, sha, base } = await notDoneLane(h, repo);
		const worktree = lane.meta.worktree ?? "";
		commitIn(repo, "c.txt");
		// Another session rebases the lane branch, resolving it into a different patch, and commits on top.
		git(worktree, "rebase", "-q", base);
		writeFileSync(join(worktree, "b.txt"), "b.txt resolved\n");
		git(worktree, "commit", "-q", "-a", "--amend", "--no-edit");
		const tip = commitIn(worktree, "d.txt");
		expect(git(repo, "cherry", base, sha)).toStartWith("+ ");
		git(repo, "merge", "-q", "--ff-only", tip);
		await tick(h);
		expectLandedOutside(h, lane, sha);
		h.close();
	});

	test("(B) the branch reset away from the claim, then other work merged: not landed, the lane stays", async () => {
		const repo = makeRepo(repos);
		const h = laneHarness(home.dir);
		const { lane, base } = await notDoneLane(h, repo);
		const worktree = lane.meta.worktree ?? "";
		// The branch is reset to the base and a different commit, made on the branch, is merged instead: the tip
		// touches only c.txt, so it cannot stand in for the claim (b.txt).
		git(worktree, "reset", "-q", "--hard", base);
		const tip = commitIn(worktree, "c.txt");
		git(repo, "merge", "-q", "--ff-only", tip);
		await tick(h);
		expectUntouched(h, lane, "not-done");
		h.close();
	});

	/** A PR squash merge of `ref` into the base branch checked out in `repo`: one new commit, no lane commit in it. */
	const squashMerge = (repo: string, ref: string): void => {
		git(repo, "merge", "-q", "--squash", ref);
		git(repo, "commit", "-q", "-m", "squashed (#1)");
	};

	test("(S) the base merged into the branch after the claim, then the branch squash-merged: closed landed", async () => {
		const { repo, base } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha } = await notDoneLane(h, repo);
		const worktree = lane.meta.worktree ?? "";
		commitIn(repo, "c.txt");
		git(worktree, "merge", "-q", "--no-edit", base);
		commitIn(worktree, "d.txt");
		squashMerge(repo, lane.meta.branch ?? "");
		expect(git(repo, "cherry", base, sha)).toStartWith("+ ");
		git(repo, "push", "-q", "origin", base);
		git(repo, "fetch", "-q", "origin");
		await tick(h);
		expectLandedOutside(h, lane, sha);
		expect(requireLane(h, lane.name).meta.land?.pushed).toBe(`origin/${base}`);
		h.close();
	});

	test("(S) a merge-commit claim squash-merged, then the worktree and branch removed by hand: closed landed", async () => {
		const { repo, base } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const started = await h.manager.start({ title: "outside", cwd: repo, channel: CHANNEL, acceptance: [CHECK_A] });
		await h.settle();
		commitIn(started.cwd, "b.txt");
		commitIn(repo, "c.txt");
		// The claim is the merge of the base: `git cherry` skips merges, so only the squash probe can find it.
		git(started.cwd, "merge", "-q", "--no-ff", "-m", "merge base", base);
		const sha = headOf(started.cwd);
		await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: sha, summary: "b.txt" });
		await h.settle();
		const lane = requireLane(h, started.name);
		expect(lane.status).toBe("not-done");
		squashMerge(repo, lane.meta.branch ?? "");
		rmSync(lane.meta.worktree ?? "", { recursive: true, force: true });
		git(repo, "worktree", "prune");
		git(repo, "branch", "-D", lane.meta.branch ?? "");
		await tick(h);
		expectLandedOutside(h, lane, sha);
		h.close();
	});

	test("(S) only the claim squash-merged while the branch has a later commit: the lane stays", async () => {
		const repo = makeRepo(repos);
		const h = laneHarness(home.dir);
		const { lane, sha } = await notDoneLane(h, repo);
		commitIn(lane.meta.worktree ?? "", "d.txt");
		squashMerge(repo, sha);
		await tick(h);
		expectUntouched(h, lane, "not-done");
		h.close();
	});

	test("(r55 F3) a merge-commit claim cherry-picked to the base, then the worktree and branch removed by hand: closed landed", async () => {
		const { repo, base } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const started = await h.manager.start({ title: "outside", cwd: repo, channel: CHANNEL, acceptance: [CHECK_A] });
		await h.settle();
		const b1 = commitIn(started.cwd, "b.txt");
		const b2 = commitIn(started.cwd, "d.txt");
		commitIn(repo, "c.txt");
		// The claim is the merge of the base: `git cherry` skips merges, and the squash probe needs one commit
		// carrying the merge's whole patch (b.txt + d.txt) — only the merge probe finds it.
		git(started.cwd, "merge", "-q", "--no-ff", "-m", "merge base", base);
		const sha = headOf(started.cwd);
		await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: sha, summary: "b.txt d.txt" });
		await h.settle();
		const lane = requireLane(h, started.name);
		expect(lane.status).toBe("not-done");
		git(repo, "cherry-pick", b1);
		git(repo, "cherry-pick", b2);
		rmSync(lane.meta.worktree ?? "", { recursive: true, force: true });
		git(repo, "worktree", "prune");
		git(repo, "branch", "-D", lane.meta.branch ?? "");
		await tick(h);
		expectLandedOutside(h, lane, sha);
		h.close();
	});

	test("(r57 F3) a detached-HEAD claim of two commits squash-merged with a later commit: the next tick closes it landed", async () => {
		const { repo, base } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha, tip } = await detachedMultiClaim(h, repo);
		expect(git(repo, "cherry", base, sha)).toContain("+ ");
		squashMerge(repo, tip);
		git(repo, "push", "-q", "origin", base);
		git(repo, "fetch", "-q", "origin");
		await tick(h);
		expectLandedOutside(h, lane, sha);
		expect(requireLane(h, lane.name).meta.land?.pushed).toBe(`origin/${base}`);
		h.close();
	});

	test("(r57 F3) the base moved ahead before the detached multi-commit squash: still closed landed", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha, tip } = await detachedMultiClaim(h, repo);
		// The base moves with unrelated work first: the squash's patch-id differs from the claim's, but the content is the same.
		commitIn(repo, "unrelated.txt");
		squashMerge(repo, tip);
		await tick(h);
		expectLandedOutside(h, lane, sha);
		h.close();
	});

	test("(r57 F3) a detached multi-commit squash, then the worktree and branch removed by hand: closed landed, not discarded", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane, sha, tip } = await detachedMultiClaim(h, repo);
		squashMerge(repo, tip);
		rmSync(lane.meta.worktree ?? "", { recursive: true, force: true });
		git(repo, "worktree", "prune");
		git(repo, "branch", "-D", lane.meta.branch ?? "");
		await tick(h);
		expectLandedOutside(h, lane, sha);
		h.close();
	});

	test("(r55 F3) a merge-commit claim amended with a change that never reached the base: the lane stays", async () => {
		const repo = makeRepo(repos);
		const h = laneHarness(home.dir);
		const started = await h.manager.start({ title: "outside", cwd: repo, channel: CHANNEL, acceptance: [CHECK_A] });
		await h.settle();
		const b1 = commitIn(started.cwd, "b.txt");
		commitIn(repo, "c.txt");
		git(started.cwd, "merge", "-q", "--no-ff", "-m", "merge base", baseOf(repo));
		// The merge is amended with a change of its own (e.txt): only the merge commit carries it, yet the
		// reflog still says the claim was made on the branch (`commit (amend):`).
		writeFileSync(join(started.cwd, "e.txt"), "e\n");
		git(started.cwd, "add", "--", "e.txt");
		git(started.cwd, "commit", "-q", "--amend", "--no-edit");
		const sha = headOf(started.cwd);
		const text = await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: sha, summary: "b.txt" });
		await h.settle();
		expect(text).toContain("[not-done]");
		const lane = requireLane(h, started.name);
		// The branch commit reaches the base by cherry-pick, but the merge's own change (e.txt) does not: the
		// cherry test passes vacuously (no `+` line), and only the merge probe can tell the lane is not landed.
		git(repo, "cherry-pick", b1);
		expect(git(repo, "cherry", baseOf(repo), sha)).not.toContain("+ ");
		await tick(h);
		expectUntouched(h, lane, "not-done");
		h.close();
	});

	test("(r57 F3) a co-squashed commit rewrote a claim file: the lane stays, the content check vetoes", async () => {
		const repo = makeRepo(repos);
		const h = laneHarness(home.dir);
		const { lane, tip } = await detachedMultiClaim(h, repo);
		git(repo, "merge", "-q", "--squash", tip);
		writeFileSync(join(repo, "b.txt"), "rewritten by the squash\n");
		git(repo, "add", "--", "b.txt");
		git(repo, "commit", "-q", "-m", "squashed (#1)");
		await tick(h);
		expectUntouched(h, lane, "not-done");
		h.close();
	});

	test("(r55 F3) a clean merge-commit claim cherry-picked to the base: closed landed", async () => {
		const repo = makeRepo(repos);
		const h = laneHarness(home.dir);
		const started = await h.manager.start({ title: "outside", cwd: repo, channel: CHANNEL, acceptance: [CHECK_A] });
		await h.settle();
		const b1 = commitIn(started.cwd, "b.txt");
		const b2 = commitIn(started.cwd, "d.txt");
		commitIn(repo, "c.txt");
		git(started.cwd, "merge", "-q", "--no-ff", "-m", "merge base", baseOf(repo));
		const sha = headOf(started.cwd);
		const text = await h.manager.claimDone(started.originKey, {
			repo: started.cwd,
			commit: sha,
			summary: "b.txt d.txt",
		});
		await h.settle();
		expect(text).toContain("[not-done]");
		const lane = requireLane(h, started.name);
		// The merge itself adds nothing beyond the base: its patch is the base's own commit, so it is landed.
		git(repo, "cherry-pick", b1);
		git(repo, "cherry-pick", b2);
		await tick(h);
		expectLandedOutside(h, lane, sha);
		h.close();
	});

	test("(A) fast-forward merge of the claim: the Outcome card is refreshed and the leftovers reach followups.jsonl", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const started = await h.manager.start({ title: "outside", cwd: repo, channel: CHANNEL, acceptance: [CHECK_A] });
		await h.settle();
		const sha = commitIn(started.cwd, "b.txt");
		const text = await h.manager.claimDone(started.originKey, {
			repo: started.cwd,
			commit: sha,
			summary: "b.txt",
			leftovers: [{ text: "문서 정리", blocking: false }],
		});
		await h.settle();
		expect(text).toContain("[not-done]");
		const lane = requireLane(h, started.name);
		expect(lane.meta.leftovers).toHaveLength(1);
		git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
		await tick(h);
		expectLandedOutside(h, lane, sha);
		// The close had no Outcome card (not-done never posts one): the landed close posts the result card.
		const cardTs = requireLane(h, lane.name).meta.land?.cardTs;
		expect(cardTs).toBeDefined();
		expect(shownNow(h.transport, cardTs ?? "").text).toContain("✅ 머지 완료");
		const file = join(home.dir, "followups.jsonl");
		const lines = existsSync(file)
			? readFileSync(file, "utf8")
					.split("\n")
					.filter((line) => line !== "")
			: [];
		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ laneId: lane.meta.laneId, sha, text: "문서 정리" });
		expect(h.transport.posts().some((post) => post.content === "후속 1건을 장부에 남김")).toBe(true);
		h.close();
	});

	test("working and paused lanes, and a not-done lane without a claim, stay as they are", async () => {
		const repo = makeRepo(repos);
		const h = laneHarness(home.dir);
		const { lane } = await notDoneLane(h, repo);
		git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
		h.store.transitionLane(lane.name, "working", { event: "x" });
		await tick(h);
		expectUntouched(h, lane, "working");
		h.store.transitionLane(lane.name, "paused", { event: "x" }, { pausedFrom: "not-done" });
		await tick(h);
		expectUntouched(h, lane, "paused");
		h.store.transitionLane(lane.name, "done-claimed", { event: "x" });
		h.store.transitionLane(lane.name, "not-done", { event: "x" }, { claim: undefined });
		await tick(h);
		expectUntouched(h, lane, "not-done");
		h.close();
	});

	test("reset --hard to the base branch after the refused claim: stays not-done", async () => {
		const repo = makeRepo(repos);
		const h = laneHarness(home.dir);
		const { lane, base } = await notDoneLane(h, repo);
		commitIn(repo, "c.txt");
		git(lane.meta.worktree ?? "", "reset", "-q", "--hard", base);
		await tick(h);
		expectUntouched(h, lane, "not-done");
		h.close();
	});

	test("a dirty worktree, then a running turn, keep the lane; once clean and idle it closes", async () => {
		const repo = makeRepo(repos);
		let busy = false;
		const h = laneHarness(home.dir, { laneBusy: () => busy });
		const { lane, sha } = await notDoneLane(h, repo);
		git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
		const scratchFile = join(lane.meta.worktree ?? "", "scratch.txt");
		writeFileSync(scratchFile, "x\n");
		await tick(h);
		expectUntouched(h, lane, "not-done");
		rmSync(scratchFile);
		busy = true;
		await tick(h);
		expectUntouched(h, lane, "not-done");
		busy = false;
		await tick(h);
		expectLandedOutside(h, lane, sha);
		h.close();
	});

	test("a commit after the claim that the base branch lacks keeps the lane", async () => {
		const repo = makeRepo(repos);
		const h = laneHarness(home.dir);
		const { lane } = await notDoneLane(h, repo);
		git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
		commitIn(lane.meta.worktree ?? "", "e.txt");
		await tick(h);
		expectUntouched(h, lane, "not-done");
		h.close();
	});

	test("a git call that fails changes nothing and logs lane_external_land_check_failed", async () => {
		const repo = makeRepo(repos);
		const h = laneHarness(home.dir);
		const { lane } = await notDoneLane(h, repo);
		git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
		h.store.patchLane(lane.name, undefined, { baseBranch: "no-such-branch" });
		await tick(h);
		expectUntouched(h, lane, "not-done");
		expect(h.logs.some((line) => line.includes("lane_external_land_check_failed"))).toBe(true);
		h.close();
	});

	test("a lane whose worktree and branch were removed by hand closes as discarded; only the worktree gone keeps it", async () => {
		const repo = makeRepo(repos);
		const h = laneHarness(home.dir);
		const { lane } = await notDoneLane(h, repo);
		rmSync(lane.meta.worktree ?? "", { recursive: true, force: true });
		await tick(h);
		expect(requireLane(h, lane.name).status).toBe("not-done");
		git(repo, "worktree", "prune");
		git(repo, "branch", "-D", lane.meta.branch ?? "");
		await tick(h);
		const row = requireLane(h, lane.name);
		expect(row.status).toBe("closed");
		expect(row.meta.land?.state).toBe("discarded");
		expect(row.history.at(-1)?.event).toBe("discarded");
		expect(h.logs.some((line) => line.includes("lane_tree_gone"))).toBe(true);
		expect(h.logs.some((line) => line.includes("lane_external_land_check_failed"))).toBe(false);
		h.close();
	});

	test("a lane merged outside and then cleaned by hand closes as landed, not discarded", async () => {
		const repo = makeRepo(repos);
		const h = laneHarness(home.dir);
		const { lane, sha } = await notDoneLane(h, repo);
		git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
		rmSync(lane.meta.worktree ?? "", { recursive: true, force: true });
		git(repo, "worktree", "prune");
		git(repo, "branch", "-D", lane.meta.branch ?? "");
		await tick(h);
		expectLandedOutside(h, lane, sha);
		h.close();
	});

	test("r57 F1: only the branch removed by hand after an outside merge: the next tick still closes it landed", async () => {
		const repo = makeRepo(repos);
		const h = laneHarness(home.dir);
		const { lane, sha } = await notDoneLane(h, repo);
		git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
		// Detached HEAD: the claim commit, no branch checked out anywhere, so the owner can delete the branch.
		git(lane.meta.worktree ?? "", "checkout", "-q", "--detach", "HEAD");
		git(repo, "branch", "-D", lane.meta.branch ?? "");
		await tick(h);
		expectLandedOutside(h, lane, sha);
		expect(h.logs.some((line) => line.includes("lane_external_land_check_failed"))).toBe(false);
		h.close();
	});

	test("r57 F1: worktree gone and the claim squash-merged in several commits: the next tick closes it landed", async () => {
		const repo = makeRepo(repos);
		const h = laneHarness(home.dir);
		const base = baseOf(repo);
		const started = await h.manager.start({ title: "outside", cwd: repo, channel: CHANNEL, acceptance: [CHECK_A] });
		await h.settle();
		commitIn(started.cwd, "b.txt");
		const sha = commitIn(started.cwd, "c.txt");
		const text = await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "b+c" });
		await h.settle();
		expect(text).toContain("[not-done]");
		const lane = requireLane(h, started.name);
		expect(lane.status).toBe("not-done");
		// A squash merge of two commits: no single-commit cherry line catches it, only the squash probe does.
		git(repo, "merge", "-q", "--squash", lane.meta.branch ?? "");
		git(repo, "commit", "-q", "-m", "squash b+c");
		expect(baseOf(repo)).toBe(base);
		rmSync(lane.meta.worktree ?? "", { recursive: true, force: true });
		git(repo, "worktree", "prune");
		await tick(h);
		expectLandedOutside(h, lane, sha);
		expect(h.logs.some((line) => line.includes("lane_external_land_check_failed"))).toBe(false);
		h.close();
	});

	test("r57 F2: a failing wiki note after the landed patch still removes the worktree and records a retry note", async () => {
		const repo = makeRepo(repos);
		const h = laneHarness(home.dir, {
			wikiNotes: {
				laneDraft: async () => undefined,
				laneDropDraft: () => undefined,
				laneLanded: async () => {
					throw new Error("wiki down");
				},
			},
		});
		const { lane, sha } = await notDoneLane(h, repo);
		git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
		await tick(h);
		const row = requireLane(h, lane.name);
		expect(row.status).toBe("closed");
		expect(row.meta.land?.state).toBe("landed");
		expect(row.meta.land?.cleanup).toContain("정리 재시도 필요");
		expect(row.meta.sha).toBe(sha);
		expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
		expect(git(lane.meta.repo ?? "", "branch", "--list", lane.meta.branch ?? "")).toBe("");
		expect(h.logs.some((line) => line.includes("lane_external_land_settle_failed"))).toBe(true);
		h.close();
	});

	test("r57 F4: a reopen→reclaim→reclose during the probe keeps the new close, no stale landed patch", async () => {
		const repo = makeRepo(repos);
		const h = laneHarness(home.dir);
		const { lane, sha } = await notDoneLane(h, repo);
		git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
		// A closed lane whose landing is still pending: the probe may find the old claim landed.
		h.store.transitionLane(lane.name, "closed", { event: "closed" }, { land: { state: "pending", attempts: 0 } });
		const originalGetLane = h.store.getLane.bind(h.store);
		let probeReads = 0;
		let interleaved = false;
		let sha2 = "";
		h.store.getLane = ((name: string) => {
			const row = originalGetLane(name);
			if (
				!interleaved &&
				name === lane.name &&
				new Error().stack?.includes("closeIfLandedOutside") === true &&
				++probeReads === 2
			) {
				interleaved = true;
				const current = originalGetLane(name);
				if (current === undefined) return row;
				// The owner cycle inside the probe window: reopen, new work, claim and close again.
				h.store.transitionLane(
					name,
					"working",
					{ event: "reopened" },
					{ ...resetRunMeta(current.meta, LANE_START), land: undefined, baseSha: current.meta.sha },
				);
				sha2 = commitIn(current.meta.worktree ?? "", "d.txt");
				h.store.transitionLane(
					name,
					"done-claimed",
					{ event: "claim" },
					{
						sha: sha2,
						claim: { repo: current.meta.worktree ?? "", commit: sha2, summary: "d.txt", claimedAt: LANE_START },
					},
				);
				h.store.transitionLane(name, "closed", { event: "closed" }, { land: { state: "pending", attempts: 0 } });
				return originalGetLane(name);
			}
			return row;
		}) as typeof h.store.getLane;
		try {
			await tick(h);
		} finally {
			h.store.getLane = originalGetLane;
		}
		expect(interleaved).toBe(true);
		expect(sha2).not.toBe(sha);
		const row = requireLane(h, lane.name);
		expect(row.status).toBe("closed");
		expect(row.meta.land?.state).toBe("pending");
		expect(row.meta.sha).toBe(sha2);
		expect(row.history.at(-1)?.event).toBe("closed");
		expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
		expect(git(lane.meta.repo ?? "", "branch", "--list", lane.meta.branch ?? "")).not.toBe("");
		expect(h.logs.some((line) => line.includes("lane_landed_outside"))).toBe(false);
		h.close();
	});
});

describe("lane scope and leftovers", () => {
	const CHECK_IN = 'src/lanes/in.ts가 있다 [check: command ["sh","-c","test -f src/lanes/in.ts"]]';

	/** Writes `files` (repository-relative, directories made) in `dir` and commits them; returns the new HEAD. */
	function commitPaths(dir: string, files: string[]): string {
		for (const file of files) {
			mkdirSync(dirname(join(dir, file)), { recursive: true });
			writeFileSync(join(dir, file), `${file}\n`);
		}
		git(dir, "add", "--", ...files);
		git(dir, "commit", "-q", "-m", `add ${files.length} files`);
		return headOf(dir);
	}

	/** Starts a lane (risk L2, one check on `src/lanes/in.ts`), commits `files` and claims; the claim's reply is returned. */
	async function scopedLane(
		h: LaneHarness,
		repo: string,
		over: { scope?: string[]; files: string[]; leftovers?: unknown },
	): Promise<{ lane: LaneRow; sha: string; reply: string }> {
		const started = await h.manager.start({
			title: "scope",
			cwd: repo,
			channel: CHANNEL,
			acceptance: [CHECK_IN],
			risk: "L2",
			...(over.scope === undefined ? {} : { scope: over.scope }),
		});
		await h.settle();
		const sha = commitPaths(started.cwd, over.files);
		const reply = await h.manager.claimDone(started.originKey, {
			repo: started.cwd,
			commit: "HEAD",
			summary: "범위 작업",
			...(over.leftovers === undefined ? {} : { leftovers: over.leftovers }),
		});
		await h.settle();
		return { lane: requireLane(h, started.name), sha, reply };
	}

	const followupLines = (): string[] => {
		const file = join(home.dir, "followups.jsonl");
		return existsSync(file)
			? readFileSync(file, "utf8")
					.split("\n")
					.filter((line) => line !== "")
			: [];
	};

	test("AC-1·AC-7: a file outside `src/lanes/**` is recorded, holds the auto-merge and is named on the card; no scope, no reason", async () => {
		const { repo } = repoWithOrigin();
		const counted = countingLand();
		const policy = { repos: [repo], maxRisk: "L2" as const };
		const h = laneHarness(home.dir, { land: counted.land, autoLandPolicy: () => policy });
		const { lane, reply } = await scopedLane(h, repo, {
			scope: ["src/lanes/**"],
			files: ["src/lanes/in.ts", "src/tasks/x.ts"],
		});
		expect(reply).toContain("검증 통과");
		expect(lane.meta.scopeViolations).toEqual(["src/tasks/x.ts"]);
		expect(lane.meta.scopeError).toBeUndefined();
		expect(laneLandBlockers(lane, policy, true, false)).toEqual(["범위 밖 파일 1개"]);
		expect(counted.calls).toHaveLength(0);
		const card = cardPosts(h.transport, lane)[0];
		expect(card?.content).toContain("자동 머지 안 함: 범위 밖 파일 1개");
		expect(card?.content).toContain("⚠️ 범위 밖 파일 1개: src/tasks/x.ts");
		expect(buildLaneOutcomeCard(lane, { kind: "ask" }).fields).toContainEqual({ label: "범위 밖", value: "1개" });

		// The same change without a scope: no scope reason, and it merges.
		const other = repoWithOrigin();
		const unscoped = await scopedLane(h, other.repo, { files: ["src/lanes/in.ts", "src/tasks/x.ts"] });
		expect(unscoped.lane.meta.scopeViolations).toBeUndefined();
		expect(laneLandBlockers(unscoped.lane, { ...policy, repos: [other.repo] }, true, false)).toEqual([]);
		h.close();
	});

	test("AC-2·AC-7: seven files outside are all kept; the card names the first five and counts the rest", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const outside = Array.from({ length: 7 }, (_, i) => `src/tasks/x${i}.ts`);
		const { lane } = await scopedLane(h, repo, { scope: ["src/lanes/**"], files: ["src/lanes/in.ts", ...outside] });
		expect(lane.meta.scopeViolations?.slice().sort()).toEqual(outside);
		expect(laneLandBlockers(lane, { repos: [repo], maxRisk: "L2" }, true, false)).toEqual(["범위 밖 파일 7개"]);
		const text = buildLaneOutcomeCard(lane, { kind: "ask" }).text;
		const line = text.split("\n").find((entry) => entry.startsWith("⚠️ 범위 밖 파일 7개: ")) ?? "";
		expect(line.endsWith(" 외 2개")).toBe(true);
		expect(line.split(", ")).toHaveLength(5);
		h.close();
	});

	test("AC-3: the changed-file list cannot be read: `범위 검사 실패(…)` holds the merge", async () => {
		const { repo } = repoWithOrigin();
		const failing: GitRunner = async (args) =>
			args.includes("--name-only") ? { code: 128, stdout: "", stderr: "fatal: bad object\n" } : defaultGit(args);
		const counted = countingLand();
		const policy = { repos: [repo], maxRisk: "L2" as const };
		const h = laneHarness(home.dir, { land: counted.land, autoLandPolicy: () => policy, changesGit: failing });
		const { lane } = await scopedLane(h, repo, { scope: ["src/lanes/**"], files: ["src/lanes/in.ts"] });
		expect(lane.status).toBe("closed");
		expect(lane.meta.scopeViolations).toBeUndefined();
		const blockers = laneLandBlockers(lane, policy, true, false);
		expect(blockers).toHaveLength(1);
		expect(blockers[0]).toStartWith("범위 검사 실패(");
		expect(blockers[0]).toContain("fatal: bad object");
		expect(counted.calls).toHaveLength(0);
		expect(cardPosts(h.transport, lane)[0]?.content).toContain("⚠️ 범위 검사 실패: ");
		h.close();
	});

	test("AC-4·AC-7: a blocking leftover holds the merge; non-blocking ones do not, and the card counts them", async () => {
		const { repo } = repoWithOrigin();
		const counted = countingLand();
		const policy = { repos: [repo], maxRisk: "L2" as const };
		const h = laneHarness(home.dir, { land: counted.land, autoLandPolicy: () => policy });
		const { lane } = await scopedLane(h, repo, {
			files: ["src/lanes/in.ts"],
			leftovers: [
				{ text: "마이그레이션 먼저", blocking: true },
				{ text: "문서 정리", blocking: false },
			],
		});
		expect(laneLandBlockers(lane, policy, true, false)).toEqual(["막는 남은 일 1개"]);
		expect(counted.calls).toHaveLength(0);
		const card = cardPosts(h.transport, lane)[0]?.content ?? "";
		expect(card).toContain("자동 머지 안 함: 막는 남은 일 1개");
		expect(card).toContain("남은 일 2개(막는 것 1개)");
		const nonBlocking = { ...lane, meta: { ...lane.meta, leftovers: [{ text: "문서 정리", blocking: false }] } };
		expect(laneLandBlockers(nonBlocking, policy, true, false)).toEqual([]);
		// A malformed list records no claim at all.
		const other = repoWithOrigin();
		const bad = await scopedLane(h, other.repo, { files: ["src/lanes/in.ts"], leftovers: [{ text: "x" }] });
		expect(bad.reply).toContain("claim not recorded");
		expect(bad.lane.status).toBe("working");
		h.close();
	});

	test("AC-5: a landing writes the non-blocking leftovers to followups.jsonl once; landing again adds no line", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const counted = countingLand();
		const h = laneHarness(home.dir, {
			land: counted.land,
			autoLandPolicy: () => ({ repos: [repo], maxRisk: "L2" }),
		});
		const { lane, sha } = await scopedLane(h, repo, {
			files: ["src/lanes/in.ts"],
			leftovers: [
				{ text: "문서 정리", blocking: false },
				{ text: "로그 문구 다듬기", blocking: false },
			],
		});
		expect(counted.calls).toHaveLength(1);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
		const landed = requireLane(h, lane.name);
		expect(landed.meta.land?.state).toBe("landed");
		const lines = followupLines();
		expect(lines).toHaveLength(2);
		expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
			laneId: lane.meta.laneId,
			title: "scope",
			repo,
			sha,
			text: "문서 정리",
		});
		expect(h.transport.posts().some((post) => post.content === "후속 2건을 장부에 남김")).toBe(true);

		// Landing again: the request is refused, and the ledger itself never takes the same lane, commit and text twice.
		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(appendFollowups(join(home.dir, "followups.jsonl"), landed, 0)).toBe(0);
		expect(followupLines()).toHaveLength(2);
		h.close();
	});

	test("AC-6: `!reopen` drops the scope result and leftovers, and the new claim records its own", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir);
		const { lane } = await scopedLane(h, repo, {
			scope: ["src/lanes/**"],
			files: ["src/lanes/in.ts", "src/tasks/x.ts"],
			leftovers: [{ text: "테스트 보강", blocking: true }],
		});
		expect(lane.meta.scopeViolations).toEqual(["src/tasks/x.ts"]);
		expect(lane.meta.leftovers).toHaveLength(1);
		h.manager.onOwnerMessage(requireLane(h, lane.name), "!reopen 범위 밖 파일 빼");
		await h.settle();
		const reopened = requireLane(h, lane.name);
		expect(reopened.status).toBe("working");
		expect(reopened.meta.scopeViolations).toBeUndefined();
		expect(reopened.meta.leftovers).toBeUndefined();
		expect(reopened.meta.scope).toEqual(["src/lanes/**"]);

		git(reopened.cwd, "rm", "-q", "src/tasks/x.ts");
		git(reopened.cwd, "commit", "-q", "-m", "범위 밖 파일 제거");
		expect(
			await h.manager.claimDone(reopened.originKey, { repo: reopened.cwd, commit: "HEAD", summary: "범위 정리" }),
		).toContain("검증 통과");
		await h.settle();
		const reclaimed = requireLane(h, lane.name);
		expect(reclaimed.status).toBe("closed");
		expect(reclaimed.meta.scopeViolations).toBeUndefined();
		expect(reclaimed.meta.scopeError).toBeUndefined();
		expect(reclaimed.meta.leftovers).toBeUndefined();
		h.close();
	});
});

// an owner act that lands during an await is honoured after it.
describe("land races: pause during the core rebase, auto-merge switched off (qa-tuv-land-races)", () => {
	test("defect 2: a lane paused while the core rebases stays paused: no claim, no close, no merge", async () => {
		const { repo, base } = repoWithOrigin();
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const counted = countingLand();
		const h = laneHarness(home.dir, {
			land: counted.land,
			rebaseGit: async (args) => {
				if (args.includes("rebase") && !args.includes("--abort")) {
					entered.resolve();
					await gate.promise;
				}
				return defaultGit(["-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
			},
		});
		const { lane } = await closeLane(h, repo);
		const ahead = commitIn(repo, "elsewhere.txt");

		const landing = h.manager.requestLand(lane.name, "owner");
		await within(entered.promise);
		await h.manager.pause(lane.name, "owner-message");
		expect(requireLane(h, lane.name).status).toBe("paused");
		gate.resolve();
		await landing;
		await h.settle();

		const after = requireLane(h, lane.name);
		expect(after.status).toBe("paused");
		expect(after.meta.pausedFrom).toBe("working");
		expect(after.meta.claim).toBeUndefined();
		expect(after.history.filter((entry) => entry.event === "closed")).toHaveLength(1);
		expect(counted.calls).toHaveLength(1);
		expect(headOf(repo, `refs/heads/${base}`)).toBe(ahead);
		expect(h.logs.some((line) => line.includes("event=lane_core_rebase_superseded"))).toBe(true);
		h.close();
	});

	test("defect 4: taskAutoLand switched off while an auto-merge waits: nothing lands, the card asks the owner", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const counted = countingLand();
		let busy = true;
		let policy: { repos: string[]; maxRisk: "L2" } | undefined = { repos: [repo], maxRisk: "L2" };
		const h = laneHarness(home.dir, { land: counted.land, autoLandPolicy: () => policy, laneBusy: () => busy });
		const { lane } = await closeLane(h, repo);
		expect(requireLane(h, lane.name).meta.land).toMatchObject({ state: "pending", requestedBy: "auto" });
		const before = headOf(bare, `refs/heads/${base}`);

		policy = undefined;
		busy = false;
		await h.manager.tick();
		await h.settle();
		expect(counted.calls).toHaveLength(0);
		const after = requireLane(h, lane.name);
		expect(after.meta.land?.state).toBe("pending");
		expect(after.meta.land?.requestedBy).toBeUndefined();
		const withdrawn = after.history.find((entry) => entry.event === "auto_land_withdrawn");
		expect(withdrawn?.detail).toContain("자동 머지 꺼짐");
		expect(headOf(repo, `refs/heads/${base}`)).not.toBe(lane.meta.sha);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(before);
		const shown = shownNow(h.transport, cardPosts(h.transport, lane)[0]?.id ?? "");
		expect(shown.components).toContain(mergeId(lane));
		h.close();
	});

	describe("closed lanes whose land is pending or blocked", () => {
		const blockLand = (h: LaneHarness, name: string): void => {
			h.store.transitionLane(name, "working", { event: "reopened" });
			h.store.transitionLane(name, "done-claimed", { event: "claim" });
			h.store.transitionLane(
				name,
				"closed",
				{ event: "land_blocked" },
				{ land: { state: "blocked", attempts: 3, reason: "x" } },
			);
		};
		const tick = async (h: LaneHarness): Promise<void> => {
			await h.manager.tick();
			await h.settle();
		};

		test("AC-2: blocked, the claim cherry-picked (rebased) into the base branch, worktree clean: one tick closes it landed", async () => {
			const { repo } = repoWithOrigin();
			const h = laneHarness(home.dir);
			const { lane, sha } = await closeLane(h, repo);
			blockLand(h, lane.name);
			commitIn(repo, "c.txt");
			git(repo, "cherry-pick", sha);
			expect(headOf(repo)).not.toBe(sha);
			await tick(h);
			const row = requireLane(h, lane.name);
			expect(row.status).toBe("closed");
			expect(row.meta.land?.state).toBe("landed");
			expect(row.history.at(-1)).toMatchObject({ event: "landed", sha });
			expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
			expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).toBe("");
			h.close();
		});

		test("AC-2 (C): a conflict resolution changed the claim's patch and the rebased tip is in the base branch only by equal patches", async () => {
			const { repo } = repoWithOrigin();
			const h = laneHarness(home.dir);
			const { lane, sha } = await closeLane(h, repo);
			blockLand(h, lane.name);
			const worktree = lane.meta.worktree ?? "";
			const base = baseOf(repo);
			commitIn(repo, "c.txt");
			git(worktree, "rebase", "-q", base);
			writeFileSync(join(worktree, "a.txt"), "a.txt resolved\n");
			git(worktree, "commit", "-q", "-a", "--amend", "--no-edit");
			const resolved = headOf(worktree);
			const tip = commitIn(worktree, "d.txt");
			commitIn(repo, "e.txt");
			git(repo, "cherry-pick", resolved, tip);
			expect(git(repo, "cherry", base, sha)).toStartWith("+ ");
			expect(() => git(repo, "merge-base", "--is-ancestor", tip, base)).toThrow();
			expect(git(repo, "cherry", base, tip)).not.toContain("+");
			await tick(h);
			const row = requireLane(h, lane.name);
			expect(row.meta.land?.state).toBe("landed");
			expect(existsSync(worktree)).toBe(false);
			expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).toBe("");
			h.close();
		});

		test("AC-3: pending and not in the base branch: nothing changes", async () => {
			const { repo } = repoWithOrigin();
			const h = laneHarness(home.dir);
			const { lane } = await closeLane(h, repo);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("pending");
			await tick(h);
			const row = requireLane(h, lane.name);
			expect(row.status).toBe("closed");
			expect(row.meta.land?.state).toBe("pending");
			expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
			expect(git(repo, "branch", "--list", lane.meta.branch ?? "")).not.toBe("");
			h.close();
		});

		test("r58 F6: a displaced outcome card joins the retire retry list, and a failed supersede edit is retried on re-close", async () => {
			const { repo } = repoWithOrigin();
			let h!: LaneHarness;
			// The landing fails after the Outcome card is up: queue edit failures for the window between the
			// land returning and the supersede edit (syncLane's redraws may take the first ones).
			const land: LandLane = async () => {
				h.transport.failNext.editMessage = [new Error("edit boom"), new Error("edit boom"), new Error("edit boom")];
				return { state: "blocked", reason: "merge conflict needs the owner" };
			};
			h = laneHarness(home.dir, {
				land,
				autoLandPolicy: () => ({ repos: [repo], maxRisk: "L2" }),
			});
			const { lane } = await closeLane(h, repo);
			const closed = requireLane(h, lane.name);
			expect(closed.meta.land?.state).toBe("blocked");
			const freshCard = closed.meta.land?.cardTs;
			if (freshCard === undefined) throw new Error("no fresh result card");
			// The displaced Outcome card is recorded for retry even though its supersede edit failed.
			const retired = closed.meta.guard?.retiredCardTs ?? [];
			expect(retired).toHaveLength(1);
			const oldCard = retired[0] ?? "";
			expect(oldCard).not.toBe(freshCard);
			expect(h.logs.some((line) => line.includes("lane_card_edit_failed"))).toBe(true);
			const editsOfOld = () => h.transport.calls.filter((c) => c.method === "editMessage" && c.messageId === oldCard);
			expect(editsOfOld()).toHaveLength(1);

			// Reopen (the current pointer joins the retry list) and close again with no card yet.
			const sha = closed.meta.baseSha ?? "HEAD";
			h.store.transitionLane(
				lane.name,
				"working",
				{ event: "reopened" },
				{ ...resetRunMeta(closed.meta, 1_800_000_000_000), land: undefined },
			);
			h.store.transitionLane(lane.name, "done-claimed", { event: "claim", sha }, { sha });
			h.store.transitionLane(
				lane.name,
				"closed",
				{ event: "closed", sha },
				{ sha, land: { state: "pending", attempts: 0 } },
			);
			expect(requireLane(h, lane.name).meta.guard?.retiredCardTs).toEqual([oldCard, freshCard]);
			h.transport.failNext.editMessage = [];
			await tick(h);
			// The re-close posts a new card and retries the supersede edit of the displaced card.
			expect(editsOfOld().length).toBeGreaterThan(1);
			expect(JSON.stringify(editsOfOld().at(-1))).toContain("지난 카드");
			h.close();
		});
	});
});

describe("the conversation that started a lane hears how its landing ended", () => {
	const PARENT_THREAD = "400000000000000001";
	const PARENT = `discord/ch/${CHANNEL}/t/${PARENT_THREAD}`;

	async function parentLane(h: LaneHarness, repo: string, parentOrigin?: string): Promise<LaneRow> {
		const started = await h.manager.start({
			title: "child",
			cwd: repo,
			channel: CHANNEL,
			acceptance: [CHECK_A],
			risk: "L2",
			...(parentOrigin === undefined ? {} : { parentOrigin }),
		});
		await h.settle();
		commitIn(started.cwd, "a.txt");
		await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "a.txt 추가" });
		await h.settle();
		return requireLane(h, started.name);
	}

	test("landed: one [자동 후속] row in the parent conversation's own thread; showing the result again adds none", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir, { land: realLander() });
		const lane = await parentLane(h, repo, PARENT);
		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		const rows = h.store.listInbound({ originKey: PARENT });
		expect(rows.map((r) => r.platformMessageId)).toEqual([`lane:${lane.name}:parent:landed:1`]);
		const row = rows[0];
		expect(row?.threadRef).toBe(`${CHANNEL}:${PARENT_THREAD}`);
		expect(row?.textRef.startsWith("[자동 후속] 레인")).toBe(true);
		expect(row?.textRef).toContain("착지");
		expect(row?.textRef.length).toBeLessThanOrEqual(AUTO_FOLLOWUP_MAX_CHARS);
		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(h.store.listInbound({ originKey: PARENT })).toHaveLength(1);
		h.close();
	});

	test("discarded: the parent hears it too", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir, { land: realLander() });
		const lane = await parentLane(h, repo, PARENT);
		await h.manager.discard(lane.name);
		await h.settle();
		const rows = h.store.listInbound({ originKey: PARENT });
		expect(rows.map((r) => r.platformMessageId)).toEqual([`lane:${lane.name}:parent:discarded:1`]);
		expect(rows[0]?.textRef).toContain("폐기");
		h.close();
	});

	test("r63 F3: a reopened lane blocked a second time tells the parent again as a new row", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir, { land: realLander() });
		const lane = await parentLane(h, repo, PARENT);
		// A dirty base checkout blocks the landing; the worktree stays, so the lane can reopen.
		writeFileSync(join(repo, "README.md"), "edited by somebody\n");
		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(requireLane(h, lane.name).meta.land?.state).toBe("blocked");
		expect(h.store.listInbound({ originKey: PARENT }).map((r) => r.platformMessageId)).toEqual([
			`lane:${lane.name}:parent:blocked:1`,
		]);
		// Reopen bumps the run sequence; rework and close again, and the still-dirty checkout blocks again.
		h.manager.onOwnerMessage(requireLane(h, lane.name), "!reopen 하나만 더");
		await h.settle();
		commitIn(lane.cwd, "b.txt");
		await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "HEAD", summary: "b.txt 추가" });
		await h.settle();
		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(requireLane(h, lane.name).meta.land?.state).toBe("blocked");
		expect(h.store.listInbound({ originKey: PARENT }).map((r) => r.platformMessageId)).toEqual([
			`lane:${lane.name}:parent:blocked:1`,
			`lane:${lane.name}:parent:blocked:2`,
		]);
		h.close();
	});

	test("a lane without a parent conversation sends nothing anywhere", async () => {
		const { repo } = repoWithOrigin();
		const h = laneHarness(home.dir, { land: realLander() });
		const lane = await parentLane(h, repo);
		await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
		expect(h.store.listInbound().filter((r) => r.platformMessageId.includes(":parent:"))).toEqual([]);
		h.close();
	});
});
