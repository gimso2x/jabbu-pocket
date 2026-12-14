import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DiscordChannelConfig, JabbuConfig } from "../src/config";
import { parseThreadRef } from "../src/core/normalize";
import type { Daemon } from "../src/daemon/daemon";
import type { TaskRisk } from "../src/lane-meta-deps";
import {
	createLaneLander,
	type LandLane,
	type LandRequest,
	laneLandBlockers,
	QA_FAIL,
	QA_MISSING,
} from "../src/lanes/land";
import { parseQaVerdict } from "../src/lanes/qa";
import {
	cleanQaWorktrees,
	createOvnfsRunner,
	createQaCopy,
	defaultOvnfsBin,
	OVNFS_MARKER_SUFFIX,
	type OvnfsRunner,
	removeQaCopy,
	resolveOvnfsRunner,
} from "../src/lanes/qa-copy";
import {
	buildReviewPrompt,
	ISOLATION_OVERLAY_YAML,
	type LaneReviewDeps,
	parseReviewVerdict,
	REVIEW_DIFF_PROMPT_MAX,
	REVIEW_DISABLED_DISCOVERY,
	REVIEW_OVERLAY_YAML,
	REVIEW_SECTIONS,
	reviewIsolationPaths,
	reviewLane,
} from "../src/lanes/review";
import { bootRuntime, overlayHash } from "../src/lanes/runtime";
import { defaultGit, type GitResult, type GitRunner } from "../src/lanes/verify";
import { createLogger, type Logger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import type { ProcessRunner, RunProcessOptions, RunProcessResult } from "../src/omp/process-runner-types";
import { byteLength, redact } from "../src/redact";
import type { LaneRow } from "../src/store/lane-rows";
import type { AutoLandPolicy } from "../src/tasks/auto-land-policy";
import { createTaskHostOps } from "../src/tasks/host";
import {
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	OWNER_DM,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import type { FakeDiscordCall } from "./helpers/discord-fake-transport";
import { testDaemon } from "./helpers/disk";
import { commitIn, git, makeRepo } from "./helpers/git-fixtures";
import { type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

describe("lane-review", () => {
	// The independent review before a lane's auto-merge. Git is real (temp
	// repositories); the reviewer's `omp -p` is a fake process runner.

	const CHECK_A = 'a.txt가 있다 [check: command ["sh","-c","test -f a.txt"]]';
	const MODEL = "test/reviewer";
	const REVIEW = { model: MODEL, timeoutMs: 60_000 };

	type Post = Extract<FakeDiscordCall, { method: "createMessage" }>;

	let home: TestHome;
	let repos: string[];
	let daemons: Daemon[];
	let harnesses: LaneHarness[];

	beforeEach(() => {
		home = makeHome("jabbu-lane-review-home-");
		repos = [];
		daemons = [];
		harnesses = [];
	});

	afterEach(async () => {
		for (const daemon of daemons) await daemon.stop();
		for (const h of harnesses) h.close();
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	interface ReviewCall {
		cmd: string[];
		opts: RunProcessOptions;
	}

	/** A fake `omp -p`: every call is recorded and answered by `answer`. */
	function fakeRunner(answer: (call: ReviewCall) => RunProcessResult | Promise<RunProcessResult>): {
		run: ProcessRunner;
		calls: ReviewCall[];
	} {
		const calls: ReviewCall[] = [];
		return {
			calls,
			run: async (cmd, opts) => {
				const call = { cmd, opts };
				calls.push(call);
				return answer(call);
			},
		};
	}

	const says = (stdout: string, over: Partial<RunProcessResult> = {}) =>
		fakeRunner(() => ({ code: 0, stdout, timedOut: false, ...over }));

	/** The real landing, every call counted. */
	function countingLand(): { land: LandLane; calls: LandRequest[] } {
		const real = createLaneLander({ removeWorktree: (input) => createTaskHostOps().removeWorktree(input) });
		const calls: LandRequest[] = [];
		return {
			calls,
			land: (request, hooks) => {
				calls.push(request);
				return real(request, hooks);
			},
		};
	}

	const reviewsDir = (): string => join(home.dir, "reviews");
	const qaDir = (): string => join(home.dir, "qa-worktrees");

	/** A lane harness with `run` as the reviewer (closed after the test); `qa` gives it the QA copies' directory. */
	function harness(
		run: ProcessRunner,
		policy: AutoLandPolicy | undefined,
		extra: { git?: GitRunner; land?: LandLane; qa?: boolean; laneBusy?: () => boolean } = {},
	): LaneHarness {
		const h = laneHarness(home.dir, {
			...(extra.land === undefined ? {} : { land: extra.land }),
			...(extra.laneBusy === undefined ? {} : { laneBusy: extra.laneBusy }),
			...(policy === undefined ? {} : { autoLandPolicy: () => policy }),
			reviewer: {
				ompBin: "/bin/omp-fake",
				systemPromptAppendix: "FLOORS",
				reviewsDir: reviewsDir(),
				run,
				...(extra.git === undefined ? {} : { git: extra.git }),
			},
			...(extra.qa === true ? { qaWorktreesDir: qaDir() } : {}),
		});
		harnesses.push(h);
		return h;
	}

	const reviewPolicy = (repo: string): AutoLandPolicy => ({ repos: [repo], maxRisk: "L2", review: REVIEW });

	/** A fixture repo, a harness under `policyOf(repo)` with a counted landing, and a lane closed in it (`closeLane`). */
	async function closedLane<P extends AutoLandPolicy | undefined>(
		run: ProcessRunner,
		policyOf: (repo: string) => P,
		opts: { git?: GitRunner; qa?: boolean; settle?: boolean; risk?: TaskRisk; title?: string } = {},
	) {
		const repo = makeRepo(repos);
		const counted = countingLand();
		const policy = policyOf(repo);
		const h = harness(run, policy, { land: counted.land, git: opts.git, qa: opts.qa });
		return { repo, counted, policy, h, ...(await closeLane(h, repo, opts.settle, opts.risk, opts.title)) };
	}

	/** The Outcome card cannot be posted: the lane stays without a card for the next announce. */
	function failMergeCards(h: LaneHarness): void {
		const post = h.transport.createMessage.bind(h.transport);
		h.transport.createMessage = async (args) => {
			if (args.content?.includes("머지 대기")) throw new Error("discord down");
			return post(args);
		};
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

	/** Starts a lane, commits `a.txt` and claims it; `settle` false leaves the background work (the review) running. */
	async function closeLane(
		h: LaneHarness,
		repo: string,
		settle = true,
		risk: TaskRisk = "L2",
		title = "review",
	): Promise<{ lane: LaneRow; sha: string }> {
		const started = await h.manager.start({
			title,
			cwd: repo,
			channel: CHANNEL,
			brief: "a.txt를 만든다",
			acceptance: [CHECK_A],
			risk,
		});
		await h.settle();
		const sha = commitIn(started.cwd, "a.txt");
		expect(
			await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "a.txt 추가" }),
		).toContain("검증 통과");
		if (settle) await h.settle();
		return { lane: requireLane(h, started.name), sha };
	}

	const rootIdOf = (lane: LaneRow): string => parseThreadRef(lane.threadRef)?.threadTs ?? "";
	const cardPosts = (transport: WaitingDiscordTransport, lane: LaneRow): Post[] =>
		transport.posts().filter((post) => post.channelId === rootIdOf(lane) && post.id !== lane.meta.statusTs);
	const diffFiles = (lane: LaneRow): string[] =>
		existsSync(reviewsDir())
			? readdirSync(reviewsDir()).filter((entry) => entry.startsWith(`${lane.meta.laneId}-`))
			: [];
	/** The argument after `flag` in an argv. */
	const argOf = (cmd: string[], flag: string): string | undefined => cmd[cmd.indexOf(flag) + 1];
	const ISOLATION_FLAGS = ["--no-extensions", "--no-skills", "--no-rules", "--no-context-files"];

	/** What the reviewer's isolation looked like when the runner was called (lane-review-isolation AC-2·AC-3). */
	interface IsolationSeen {
		cwd: string;
		cwdEntries: string[];
		cwdMode: number;
		configPath: string;
		configMode: number;
		config: unknown;
	}

	function seeIsolation(call: ReviewCall): IsolationSeen {
		const cwd = call.opts.cwd ?? "";
		const configPath = argOf(call.cmd, "--config") ?? "";
		return {
			cwd,
			cwdEntries: readdirSync(cwd),
			cwdMode: statSync(cwd).mode & 0o777,
			configPath,
			configMode: statSync(configPath).mode & 0o777,
			config: Bun.YAML.parse(readFileSync(configPath, "utf8")),
		};
	}

	describe("without taskAutoLand.review nothing changes (AC-1)", () => {
		test.each([
			["no review key", { repos: [] as string[], maxRisk: "L2" as const }],
			["no taskAutoLand at all", undefined],
		])("%s: the reviewer is never run", async (_name, policyShape) => {
			const fake = says("VERDICT: CLEAR");
			const { h, lane, counted, policy } = await closedLane(fake.run, (repo) =>
				policyShape === undefined ? undefined : { ...policyShape, repos: [repo] },
			);
			await h.manager.tick();
			await h.settle();
			expect(fake.calls).toHaveLength(0);
			expect(requireLane(h, lane.name).meta.review).toBeUndefined();
			// With the policy the lane lands as before; without it the card asks.
			expect(counted.calls).toHaveLength(policy === undefined ? 0 : 1);
			expect(cardPosts(h.transport, lane)).toHaveLength(1);
		});
	});

	describe("review before auto-merge", () => {
		test("AC-2: CLEAR — one run in the worktree with --model and read-only tools, the receipt is stored, the lane lands once", async () => {
			const seen: IsolationSeen[] = [];
			const fake = fakeRunner((call) => {
				seen.push(seeIsolation(call));
				return { code: 0, stdout: "diff가 스펙을 충족한다.\nVERDICT: CLEAR\n", timedOut: false };
			});
			const { h, lane, sha, counted } = await closedLane(fake.run, reviewPolicy);
			expect(fake.calls).toHaveLength(1);
			const call = fake.calls[0] as ReviewCall;
			// lane-review-isolation AC-2: the cwd is an empty directory under reviewsDir, never the worktree.
			const isolation = reviewIsolationPaths(reviewsDir(), lane, sha);
			expect(call.opts.cwd).not.toBe(lane.meta.worktree);
			expect(call.opts.cwd).toBe(isolation.cwd);
			expect(call.opts.cwd?.startsWith(`${reviewsDir()}/`)).toBe(true);
			expect(seen[0]).toMatchObject({ cwdEntries: [], cwdMode: 0o700, configPath: isolation.configPath });
			const at = call.cmd.indexOf("--no-session");
			expect(call.cmd.slice(at + 1, at + 7)).toEqual(["--config", isolation.configPath, ...ISOLATION_FLAGS]);
			expect(argOf(call.cmd, "--model")).toBe(MODEL);
			expect(argOf(call.cmd, "--tools")).toBe("read,grep,glob");
			expect(call.opts.timeoutMs).toBe(REVIEW.timeoutMs);
			const after = requireLane(h, lane.name);
			expect(after.meta.review).toMatchObject({
				sha,
				verdict: "CLEAR",
				model: MODEL,
				notes: "diff가 스펙을 충족한다.",
			});
			expect(after.meta.review?.runtime).toMatchObject({
				head: sha,
				os: process.platform,
				arch: process.arch,
				overlay: overlayHash(REVIEW_OVERLAY_YAML),
			});
			expect(after.meta.checks?.runtime).toMatchObject({ head: sha, os: process.platform, arch: process.arch });
			expect(after.history.some((entry) => entry.event === "review" && entry.detail === `CLEAR · ${MODEL}`)).toBe(true);
			expect(counted.calls).toHaveLength(1);
			expect(after.meta.land?.state).toBe("landed");
			const cards = cardPosts(h.transport, lane);
			expect(cards).toHaveLength(1);
			expect(cards[0]?.content).toContain(`🔎 독립 리뷰 CLEAR · ${MODEL}`);
			// AC-12: the landing removed the review's diff file.
			expect(diffFiles(lane)).toEqual([]);
			await h.manager.tick();
			await h.settle();
			expect(fake.calls).toHaveLength(1);
		});

		test("AC-3·AC-7·AC-12: BLOCK — no landing, the card asks and quotes the findings; the owner's 머지 still lands and the diff file goes", async () => {
			const fake = says("src/a.ts:3 — 테스트를 지웠다\nVERDICT: BLOCK");
			const { h, lane, sha, counted } = await closedLane(fake.run, reviewPolicy);
			expect(fake.calls).toHaveLength(1);
			expect(counted.calls).toHaveLength(0);
			const blocked = requireLane(h, lane.name);
			expect(blocked.meta.review).toMatchObject({ sha, verdict: "BLOCK" });
			expect(blocked.meta.land?.state).toBe("pending");
			const cards = cardPosts(h.transport, lane);
			expect(cards).toHaveLength(1);
			expect(cards[0]?.content).toContain("자동 머지 안 함: 독립 리뷰 BLOCK");
			expect(cards[0]?.content).toContain("*리뷰 지적*");
			expect(cards[0]?.content).toContain("테스트를 지웠다");
			expect(JSON.stringify(cards[0]?.components ?? [])).toContain(`jabbu:lane:merge:${lane.name}`);
			expect(diffFiles(lane)).toEqual([]);

			const outcome = await h.manager.requestLand(lane.name, "owner");
			await h.settle();
			expect(outcome.handled).toBe(true);
			expect(counted.calls).toHaveLength(1);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
			expect(diffFiles(lane)).toEqual([]);
		});

		// A malformed VERDICT line is the one inconclusive that is run a second time (T-20261210-101); the third is never.
		test.each([
			["timed out", { code: null, stdout: "절반", timedOut: true }, "시간 초과", 1],
			["exit code 1", { code: 1, stdout: "boom\nVERDICT: CLEAR", timedOut: false }, "종료 코드 1", 1],
			[
				"exit code 1 with a provider refusal on stderr",
				{
					code: 1,
					stdout: "",
					stderr: "Working...\n429 Weekly/Monthly Limit Exhausted (xoxb-TEST-0)\n",
					timedOut: false,
				},
				"종료 코드 1: 429 Weekly/Monthly Limit Exhausted ([REDACTED])",
				1,
			],
			["no VERDICT line", { code: 0, stdout: "다 좋아 보입니다", timedOut: false }, "VERDICT 없음", 2],
			[
				"two VERDICT lines",
				{ code: 0, stdout: "VERDICT: BLOCK\n다시 보니\nVERDICT: CLEAR", timedOut: false },
				"VERDICT 여러 줄",
				2,
			],
		])(
			"AC-4: %s is inconclusive, run once more only for a malformed VERDICT line, and nothing lands",
			async (_name, result, reason, runs) => {
				const fake = fakeRunner(() => result);
				const { h, lane, sha, counted } = await closedLane(fake.run, reviewPolicy);
				expect(fake.calls).toHaveLength(runs);
				expect(requireLane(h, lane.name).meta.review).toMatchObject({
					sha,
					verdict: "inconclusive",
					reason,
					attempts: runs,
				});
				expect(counted.calls).toHaveLength(0);
				expect(requireLane(h, lane.name).meta.land?.state).toBe("pending");
				expect(cardPosts(h.transport, lane)[0]?.content).toContain(`독립 리뷰 확인 불가(${reason})`);
			},
		);

		test("a receipt made on another omp major.minor is reviewed again after a restart; a patch bump is not", async () => {
			const unknownRuntime = () =>
				bootRuntime({
					omp: "unknown",
					sourceDir: "/nonexistent",
					git: async () => ({ code: 1, stdout: "", stderr: "" }),
				});
			const repo = makeRepo(repos);
			const fake = says("src/a.ts:1 — 범위 밖\nVERDICT: BLOCK");
			const policy = reviewPolicy(repo);
			try {
				await bootRuntime({ omp: "omp 18.18.7", sourceDir: makeRepo(repos) });
				const first = harness(fake.run, policy);
				failMergeCards(first);
				const { lane } = await closeLane(first, repo);
				expect(fake.calls).toHaveLength(1);
				expect(requireLane(first, lane.name).meta.review?.runtime?.omp).toBe("omp 18.18.7");
				first.close();

				await bootRuntime({ omp: "omp 18.18.9", sourceDir: makeRepo(repos) });
				const patched = harness(fake.run, policy);
				patched.transport.setChannel({ id: rootIdOf(lane), type: 11, parentId: CHANNEL, guildId: GUILD });
				failMergeCards(patched);
				await patched.manager.tick();
				await patched.settle();
				expect(fake.calls).toHaveLength(1);
				patched.close();

				await bootRuntime({ omp: "omp 18.19.0", sourceDir: makeRepo(repos) });
				const minor = harness(fake.run, policy);
				minor.transport.setChannel({ id: rootIdOf(lane), type: 11, parentId: CHANNEL, guildId: GUILD });
				await minor.manager.tick();
				await minor.settle();
				expect(fake.calls).toHaveLength(2);
				const redone = requireLane(minor, lane.name);
				expect(redone.meta.review?.runtime?.omp).toBe("omp 18.19.0");
				expect(
					redone.history.some(
						(entry) => entry.event === "review" && entry.detail?.includes("재검사(omp 18.18 → 18.19)"),
					),
				).toBe(true);
			} finally {
				await unknownRuntime();
			}
		});

		test("an auto-merge deferred behind the lane's turn whose CLEAR went stale over a restart is reviewed again and lands, not left asking", async () => {
			const unknownRuntime = () =>
				bootRuntime({
					omp: "unknown",
					sourceDir: "/nonexistent",
					git: async () => ({ code: 1, stdout: "", stderr: "" }),
				});
			const repo = makeRepo(repos);
			const fake = says("diff가 스펙을 충족한다.\nVERDICT: CLEAR\n");
			const policy = reviewPolicy(repo);
			try {
				await bootRuntime({ omp: "omp 18.18.7", sourceDir: makeRepo(repos) });
				const first = harness(fake.run, policy, { laneBusy: () => true });
				const { lane } = await closeLane(first, repo);
				expect(fake.calls).toHaveLength(1);
				const deferred = requireLane(first, lane.name).meta.land;
				expect(deferred).toMatchObject({ state: "pending", requestedBy: "auto" });
				const staleCard = deferred?.cardTs;
				expect(staleCard).toBeDefined();
				first.close();

				await bootRuntime({ omp: "omp 18.19.0", sourceDir: makeRepo(repos) });
				const counted = countingLand();
				const second = harness(fake.run, policy, { land: counted.land });
				second.transport.setChannel({ id: rootIdOf(lane), type: 11, parentId: CHANNEL, guildId: GUILD });
				// The resumed landing finds the receipt stale: it withdraws and goes back to the announcement.
				await second.manager.tick();
				await second.settle();
				const rewound = requireLane(second, lane.name);
				expect(rewound.history.some((entry) => entry.event === "auto_land_rereview")).toBe(true);
				expect(rewound.meta.guard?.retiredCardTs).toContain(staleCard);
				// The next announce reviews the same commit on this runtime and the fresh CLEAR lands it.
				await second.manager.tick();
				await second.settle();
				expect(fake.calls).toHaveLength(2);
				expect(requireLane(second, lane.name).meta.review?.runtime?.omp).toBe("omp 18.19.0");
				expect(counted.calls).toHaveLength(1);
			} finally {
				await unknownRuntime();
			}
		});

		test("AC-5: a receipt for the same commit is not reviewed again when the lane is announced again after a restart", async () => {
			const repo = makeRepo(repos);
			const fake = says("src/a.ts:1 — 범위 밖\nVERDICT: BLOCK");
			const policy = reviewPolicy(repo);
			const first = harness(fake.run, policy);
			failMergeCards(first);
			const { lane, sha } = await closeLane(first, repo);
			expect(fake.calls).toHaveLength(1);
			expect(requireLane(first, lane.name).meta.review).toMatchObject({ sha, verdict: "BLOCK" });
			expect(requireLane(first, lane.name).meta.land?.cardTs).toBeUndefined();
			first.close();

			const second = harness(fake.run, policy);
			// A fresh port after the restart: the lane thread is known to Discord, not to this transport yet.
			second.transport.setChannel({ id: rootIdOf(lane), type: 11, parentId: CHANNEL, guildId: GUILD });
			await second.manager.tick();
			await second.settle();
			expect(fake.calls).toHaveLength(1);
			const shown = requireLane(second, lane.name);
			expect(shown.meta.land?.cardTs).toBeDefined();
			expect(cardPosts(second.transport, shown)[0]?.content).toContain("독립 리뷰 BLOCK");
			await second.manager.tick();
			await second.settle();
			expect(fake.calls).toHaveLength(1);
		});

		test("AC-6: a receipt of another commit is no receipt; the auto request re-checks right before landing", async () => {
			const { h, lane, sha, counted, policy, repo } = await closedLane(says("VERDICT: BLOCK").run, reviewPolicy);
			const clear = { sha, verdict: "CLEAR" as const, model: MODEL, at: 0, notes: "" };
			const cleared = { ...lane, meta: { ...lane.meta, review: clear } };
			expect(laneLandBlockers(cleared, policy, true, false)).toEqual([]);
			const stale = { ...lane, meta: { ...lane.meta, review: { ...clear, sha: "0".repeat(40) } } };
			expect(laneLandBlockers(stale, policy, true, false)).toEqual(["독립 리뷰 없음"]);
			const none = { ...lane, meta: { ...lane.meta, review: undefined } };
			expect(laneLandBlockers(none, policy, true, false)).toEqual(["독립 리뷰 없음"]);
			expect(laneLandBlockers(none, { repos: [repo], maxRisk: "L2" }, true, false)).toEqual([]);

			// The BLOCK receipt stands: an auto request lands nothing and the card keeps asking with the reason.
			const outcome = await h.manager.requestLand(lane.name, "auto");
			await h.settle();
			expect(outcome.text).toContain("독립 리뷰 BLOCK");
			expect(counted.calls).toHaveLength(0);
			const after = requireLane(h, lane.name);
			expect(after.meta.land).toMatchObject({ state: "pending" });
			expect(after.meta.land?.requestedBy).toBeUndefined();
		});

		test("AC-10: stop() aborts the running review and no receipt is stored", async () => {
			const started = Promise.withResolvers<AbortSignal>();
			const fake = fakeRunner(({ opts }) => {
				const signal = opts.signal as AbortSignal;
				started.resolve(signal);
				const ended = Promise.withResolvers<RunProcessResult>();
				signal.addEventListener("abort", () => ended.resolve({ code: null, stdout: "", timedOut: false }));
				return ended.promise;
			});
			const { h, lane, counted } = await closedLane(fake.run, reviewPolicy, { settle: false });
			const signal = await started.promise;
			expect(signal.aborted).toBe(false);
			h.manager.stop();
			expect(signal.aborted).toBe(true);
			await h.settle();
			const after = requireLane(h, lane.name);
			expect(after.meta.review).toBeUndefined();
			expect(after.history.some((entry) => entry.event === "review")).toBe(false);
			expect(counted.calls).toHaveLength(0);
			expect(cardPosts(h.transport, lane)).toHaveLength(0);
		});

		test("AC-11: the tick returns while the review runs; the result then lands the lane", async () => {
			const called = Promise.withResolvers<void>();
			const answer = Promise.withResolvers<RunProcessResult>();
			const fake = fakeRunner(() => {
				called.resolve();
				return answer.promise;
			});
			const { h, lane, counted } = await closedLane(fake.run, reviewPolicy, { settle: false });
			await called.promise;
			await h.manager.tick();
			await h.manager.tick();
			expect(fake.calls).toHaveLength(1);
			expect(cardPosts(h.transport, lane)).toHaveLength(0);
			expect(counted.calls).toHaveLength(0);

			answer.resolve({ code: 0, stdout: "VERDICT: CLEAR", timedOut: false });
			await h.settle();
			expect(counted.calls).toHaveLength(1);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
		});

		test("AC-11·AC-12: after !reopen the second review diffs from merge-base <baseBranch> <sha>, not from the old claim; reopen drops the receipt and diff file", async () => {
			const calls: string[][] = [];
			const recording: GitRunner = (args) => {
				calls.push(args);
				return defaultGit(args);
			};
			let verdict = "VERDICT: BLOCK";
			const fake = fakeRunner(() => ({ code: 0, stdout: verdict, timedOut: false }));
			const { h, lane, sha: first, counted, repo } = await closedLane(fake.run, reviewPolicy, { git: recording });
			// The BLOCK left the repository untouched: its branch and head are the lane's fork point.
			const base = git(repo, "symbolic-ref", "--short", "HEAD");
			const forkPoint = git(repo, "rev-parse", "HEAD");
			// The review took its diff file away itself; a leftover of a killed daemon is what the reopen drops.
			expect(diffFiles(lane)).toEqual([]);
			mkdirSync(reviewsDir(), { recursive: true });
			writeFileSync(join(reviewsDir(), `${lane.meta.laneId}-${first.slice(0, 12)}.diff`), "x");
			expect(diffFiles(lane)).toHaveLength(1);

			h.manager.onOwnerMessage(requireLane(h, lane.name), "!reopen b.txt도 추가");
			await h.settle();
			const reopened = requireLane(h, lane.name);
			expect(reopened.status).toBe("working");
			expect(reopened.meta.baseSha).toBe(first);
			expect(reopened.meta.review).toBeUndefined();
			expect(diffFiles(lane)).toEqual([]);

			verdict = "VERDICT: CLEAR";
			calls.length = 0;
			const second = commitIn(reopened.cwd, "b.txt");
			await h.manager.claimDone(reopened.originKey, { repo: reopened.cwd, commit: "HEAD", summary: "b.txt 추가" });
			await h.settle();
			expect(fake.calls).toHaveLength(2);
			const mergeBase = calls.filter((args) => args.includes("merge-base"));
			expect(mergeBase).toEqual([["-C", lane.meta.repo ?? "", "merge-base", `refs/heads/${base}`, second]]);
			const diffs = calls.filter((args) => args.includes("diff"));
			expect(diffs).toHaveLength(2);
			for (const args of diffs) expect(args.at(-1)).toBe(`${forkPoint}..${second}`);
			expect(calls.flat().some((arg) => arg.includes(first))).toBe(false);
			// The prompt holds both commits' work.
			const prompt = fake.calls[1]?.cmd.at(-1) ?? "";
			expect(prompt).toContain("a.txt");
			expect(prompt).toContain("b.txt");
			expect(counted.calls).toHaveLength(1);
		});

		test("AC-12: a discarded lane's diff file is gone", async () => {
			const { h, lane, sha } = await closedLane(says("VERDICT: BLOCK").run, reviewPolicy);
			expect(diffFiles(lane)).toEqual([]);
			// lane-review-isolation AC-6: a leftover diff, overlay and cwd (a killed daemon's) go with it, the cwd recursively.
			const leftover = reviewIsolationPaths(reviewsDir(), lane, sha);
			writeFileSync(join(reviewsDir(), `${lane.meta.laneId}-${sha.slice(0, 12)}.diff`), "x");
			writeFileSync(leftover.configPath, "x");
			mkdirSync(join(leftover.cwd, "sub"), { recursive: true });
			writeFileSync(join(leftover.cwd, "sub", "f"), "x");
			expect(diffFiles(lane)).toHaveLength(3);
			expect((await h.manager.discard(lane.name)).handled).toBe(true);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("discarded");
			expect(diffFiles(lane)).toEqual([]);
		});

		test("AC-12 (r45 F6): discarding lane `foo` leaves lane `foo-bar`'s review files alone", async () => {
			const { h, lane, sha } = await closedLane(says("VERDICT: BLOCK").run, reviewPolicy, { title: "foo" });
			expect(lane.name).toBe("foo");
			// A legacy lane predates laneId, so its review files are named by lane name.
			h.store.patchLane(lane.name, undefined, { laneId: undefined });
			expect(existsSync(reviewsDir()) ? readdirSync(reviewsDir()) : []).toEqual([]);
			mkdirSync(reviewsDir(), { recursive: true });
			const otherSha = "0123456789ab";
			for (const [id, s] of [
				["foo", sha.slice(0, 12)],
				["foo-bar", otherSha],
			] as const) {
				writeFileSync(join(reviewsDir(), `${id}-${s}.diff`), "x");
				writeFileSync(join(reviewsDir(), `${id}-${s}.omp.yml`), "x");
				writeFileSync(join(reviewsDir(), `${id}-${s}.qa.omp.yml`), "x");
				mkdirSync(join(reviewsDir(), `${id}-${s}.cwd`, "sub"), { recursive: true });
				writeFileSync(join(reviewsDir(), `${id}-${s}.cwd`, "sub", "f"), "x");
			}
			expect((await h.manager.discard(lane.name)).handled).toBe(true);
			expect(requireLane(h, lane.name).meta.land?.state).toBe("discarded");
			expect(readdirSync(reviewsDir()).sort()).toEqual(
				[
					`foo-bar-${otherSha}.diff`,
					`foo-bar-${otherSha}.omp.yml`,
					`foo-bar-${otherSha}.qa.omp.yml`,
					`foo-bar-${otherSha}.cwd`,
				].sort(),
			);
			expect(readFileSync(join(reviewsDir(), `foo-bar-${otherSha}.cwd`, "sub", "f"), "utf8")).toBe("x");
		});
	});

	describe("run QA after the review", () => {
		const QA_MODEL = "zai/test-qa:high";
		const CLEAR = "스펙 충족\nCONFIDENCE: 0.90\nVERDICT: CLEAR";
		const isQa = (call: ReviewCall): boolean => argOf(call.cmd, "--model") === QA_MODEL;
		const pass = (finding = "bun test 통과"): RunProcessResult => ({
			code: 0,
			stdout: `실행함\n${JSON.stringify({ verdict: "PASS", findings: [finding] })}`,
			timedOut: false,
		});

		function qaOverlay(): string {
			const path = join(home.dir, "qa.omp.yml");
			writeFileSync(path, "modelRoles:\n  default: zai/test-qa:high\n");
			return path;
		}

		/** Review (confident band up to L3) and QA from L3, as the primary bot will set them after the merge. */
		function qaPolicy(repo: string, withQa = true): AutoLandPolicy {
			return {
				repos: [repo],
				maxRisk: "L2",
				review: { ...REVIEW, confident: { maxRisk: "L3", minConfidence: 0.8 } },
				...(withQa ? { qa: { minRisk: "L3" as const, overlay: qaOverlay(), model: QA_MODEL, timeoutMs: 60_000 } } : {}),
			};
		}

		/** Linked worktrees of `repo` as `git worktree list` names them. */
		const worktreeList = (repo: string): string => git(repo, "worktree", "list", "--porcelain");
		const leftCopies = (): string[] => (existsSync(qaDir()) ? readdirSync(qaDir()) : []);

		test("AC-1·AC-5·AC-6: an L3 lane is reviewed, then QA'd once in a detached copy of its sha; PASS frees it and it lands", async () => {
			const repo = makeRepo(repos);
			const order: string[] = [];
			let atQa: { exists: boolean; head: string; laneHead: string; laneStatus: string } | undefined;
			let h: LaneHarness | undefined;
			const fake = fakeRunner((call) => {
				if (!isQa(call)) {
					order.push("review");
					return { code: 0, stdout: CLEAR, timedOut: false };
				}
				order.push("qa");
				const cwd = call.opts.cwd ?? "";
				const laneWorktree = h?.store.listLanes()[0]?.meta.worktree ?? "";
				atQa = {
					exists: existsSync(cwd),
					head: git(cwd, "rev-parse", "HEAD"),
					laneHead: git(laneWorktree, "rev-parse", "HEAD"),
					laneStatus: git(laneWorktree, "status", "--porcelain"),
				};
				return pass();
			});
			const counted = countingLand();
			const policy = qaPolicy(repo);
			h = harness(fake.run, policy, { land: counted.land, qa: true });
			const { lane, sha } = await closeLane(h, repo, true, "L3");
			// AC-5: review → CLEAR → QA → PASS → merge, in one go.
			expect(order).toEqual(["review", "qa"]);
			const call = fake.calls.find(isQa) as ReviewCall;
			const copy = join(qaDir(), `${lane.meta.laneId ?? lane.name}-${sha}`);
			expect(copy).toBe(join(home.dir, "qa-worktrees", `${lane.meta.laneId ?? lane.name}-${sha}`));
			expect(call.opts.cwd).toBe(copy);
			expect(call.opts.timeoutMs).toBe(60_000);
			// AC-6: --model <qa.model>, the reviewer's isolation overlay and then qa.overlay; the default tools (bash).
			const at = call.cmd.indexOf("--no-session");
			expect(call.cmd.slice(at + 1, at + 9)).toEqual([
				"--config",
				join(reviewsDir(), `${lane.meta.laneId ?? lane.name}-${sha.slice(0, 12)}.qa.omp.yml`),
				...ISOLATION_FLAGS,
				"--config",
				policy.qa?.overlay ?? "",
			]);
			expect(argOf(call.cmd, "--model")).toBe(QA_MODEL);
			expect(call.cmd).not.toContain("--tools");
			expect(call.cmd.at(-1)).toContain("a.txt가 있다");
			// The copy held the claim commit; the lane worktree stayed at it, clean.
			expect(atQa).toEqual({ exists: true, head: sha, laneHead: sha, laneStatus: "" });
			const after = requireLane(h, lane.name);
			expect(after.meta.qa).toMatchObject({ sha, verdict: "PASS", findings: ["bun test 통과"], model: QA_MODEL });
			expect(after.meta.qa?.runtime).toMatchObject({ head: sha, os: process.platform, arch: process.arch });
			expect(after.meta.qa?.runtime?.overlay).toMatch(/^[0-9a-f]{16}$/);
			expect(after.history.some((entry) => entry.event === "qa" && entry.detail === `PASS · ${QA_MODEL}`)).toBe(true);
			expect(laneLandBlockers(after, policy, true, false)).toEqual([]);
			expect(counted.calls).toHaveLength(1);
			expect(after.meta.land?.state).toBe("landed");
			const cards = cardPosts(h.transport, lane);
			expect(cards).toHaveLength(1);
			expect(cards[0]?.content).toContain("🧪 실행 QA(test-qa): PASS");
			// AC-6: the copy is gone, from disk and from git's worktree list.
			expect(leftCopies()).toEqual([]);
			expect(worktreeList(repo)).not.toContain(copy);
			await h.manager.tick();
			await h.settle();
			expect(fake.calls).toHaveLength(2);
		});

		test.each([
			["FAIL", { code: 0, stdout: '{"verdict":"FAIL","findings":["bun test 3 fail"]}', timedOut: false }, QA_FAIL],
			["a timeout", { code: null, stdout: "", timedOut: true }, "실행 QA 확인 불가(시간 초과)"],
			[
				"an unparsable last line",
				{ code: 0, stdout: "다 돌려 봤다\nPASS", timedOut: false },
				"실행 QA 확인 불가(마지막 줄이 JSON 아님)",
			],
		] as const)(
			"AC-2·AC-6: %s holds the merge, the copy goes, the lane worktree is untouched",
			async (_name, answer, reason) => {
				const fake = fakeRunner((call) => (isQa(call) ? { ...answer } : { code: 0, stdout: CLEAR, timedOut: false }));
				const { h, lane, sha, counted, policy, repo } = await closedLane(fake.run, qaPolicy, { qa: true, risk: "L3" });
				expect(fake.calls.filter(isQa)).toHaveLength(1);
				const after = requireLane(h, lane.name);
				expect(after.meta.qa?.sha).toBe(sha);
				expect(laneLandBlockers(after, policy, true, false)).toEqual([reason]);
				expect(counted.calls).toHaveLength(0);
				expect(after.meta.land?.state).toBe("pending");
				const cards = cardPosts(h.transport, lane);
				expect(cards).toHaveLength(1);
				expect(cards[0]?.content).toContain(`자동 머지 안 함: ${reason}`);
				expect(leftCopies()).toEqual([]);
				expect(worktreeList(repo)).not.toContain(join(qaDir(), `${lane.meta.laneId ?? lane.name}-${sha}`));
				const worktree = after.meta.worktree ?? "";
				expect(git(worktree, "rev-parse", "HEAD")).toBe(sha);
				expect(git(worktree, "status", "--porcelain")).toBe("");
				// One commit is run once: the tick after does not run it again.
				await h.manager.tick();
				await h.settle();
				expect(fake.calls.filter(isQa)).toHaveLength(1);
			},
		);

		test.each([
			["an L2 lane with qa set", "L2" as const, true],
			["an L3 lane without qa", "L3" as const, false],
		])("AC-4: %s is never QA'd and lands on its review alone", async (_name, risk, withQa) => {
			const fake = says(CLEAR);
			const { h, lane, counted } = await closedLane(fake.run, (repo) => qaPolicy(repo, withQa), { qa: true, risk });
			expect(fake.calls).toHaveLength(1);
			expect(fake.calls.filter(isQa)).toHaveLength(0);
			const after = requireLane(h, lane.name);
			expect(after.meta.qa).toBeUndefined();
			expect(counted.calls).toHaveLength(1);
			expect(cardPosts(h.transport, lane)[0]?.content).not.toContain("실행 QA");
		});

		test("AC-5: an L4 (unreviewable) lane is neither reviewed nor QA'd and asks for its risk only", async () => {
			const fake = says(CLEAR);
			const { h, lane, counted } = await closedLane(fake.run, qaPolicy, { qa: true, risk: "L4" });
			expect(fake.calls).toHaveLength(0);
			expect(counted.calls).toHaveLength(0);
			const text = cardPosts(h.transport, lane)[0]?.content ?? "";
			expect(text).toContain("자동 머지 안 함: 위험 L4 > L2");
			expect(text).not.toContain("실행 QA");
		});

		test.each([
			["the owner's 머지", "land"],
			["폐기", "discard"],
		] as const)("AC-7: %s during the QA aborts it; no receipt is written and the copy goes", async (_name, action) => {
			const started = Promise.withResolvers<string>();
			const aborted: boolean[] = [];
			const fake = fakeRunner((call) => {
				if (!isQa(call)) return { code: 0, stdout: CLEAR, timedOut: false };
				const signal = call.opts.signal;
				// Ends only when the core aborts it (like a long QA run killed by its abort switch).
				const ended = Promise.withResolvers<RunProcessResult>();
				signal?.addEventListener("abort", () => {
					aborted.push(true);
					ended.resolve({ code: null, stdout: "", timedOut: false });
				});
				started.resolve(call.opts.cwd ?? "");
				return ended.promise;
			});
			const { h, lane, repo } = await closedLane(fake.run, qaPolicy, { qa: true, settle: false, risk: "L3" });
			const copy = await started.promise;
			expect(existsSync(copy)).toBe(true);
			const outcome =
				action === "land" ? await h.manager.requestLand(lane.name, "owner") : await h.manager.discard(lane.name);
			await h.settle();
			expect(outcome.handled).toBe(true);
			expect(aborted).toEqual([true]);
			const after = requireLane(h, lane.name);
			expect(after.meta.qa).toBeUndefined();
			expect(after.history.some((entry) => entry.event === "qa")).toBe(false);
			expect(after.meta.land?.state).toBe(action === "land" ? "landed" : "discarded");
			expect(existsSync(copy)).toBe(false);
			expect(worktreeList(repo)).not.toContain(copy);
			expect(h.logs.some((line) => line.includes("lane_qa_stopped"))).toBe(true);
		});

		test("AC-7: a receipt whose lane moved to another sha meanwhile is dropped", async () => {
			const repo = makeRepo(repos);
			let h: LaneHarness | undefined;
			const fake = fakeRunner((call) => {
				if (!isQa(call)) return { code: 0, stdout: CLEAR, timedOut: false };
				const name = h?.store.listLanes()[0]?.name ?? "";
				h?.store.patchLane(name, undefined, { sha: "f".repeat(40) });
				return pass();
			});
			const counted = countingLand();
			h = harness(fake.run, qaPolicy(repo), { land: counted.land, qa: true });
			const { lane } = await closeLane(h, repo, true, "L3");
			expect(fake.calls.filter(isQa)).toHaveLength(1);
			const after = requireLane(h, lane.name);
			expect(after.meta.qa).toBeUndefined();
			expect(h.logs.some((line) => line.includes("lane_qa_stale"))).toBe(true);
			expect(counted.calls).toHaveLength(0);
			expect(leftCopies()).toEqual([]);
		});

		test("AC-7: copies left in qa-worktrees are removed when the manager starts, from disk and git's list", async () => {
			const repo = makeRepo(repos);
			const sha = git(repo, "rev-parse", "HEAD");
			const leftover = join(qaDir(), `L-20270115-01-${sha}`);
			mkdirSync(qaDir(), { recursive: true });
			git(repo, "worktree", "add", "--detach", leftover, sha);
			writeFileSync(join(leftover, "untracked.txt"), "x");
			const broken = join(qaDir(), "not-a-worktree");
			mkdirSync(broken);
			expect(worktreeList(repo)).toContain(leftover);
			const h = harness(says(CLEAR).run, qaPolicy(repo), { qa: true });
			await h.settle();
			expect(leftCopies()).toEqual([]);
			expect(worktreeList(repo)).not.toContain(leftover);
		});

		test("parseQaVerdict: the last line only; a closing fence is skipped; findings are capped and redacted", () => {
			expect(parseQaVerdict('a\n{"verdict":"PASS","findings":["ok"]}\n```\n')).toEqual({
				verdict: "PASS",
				findings: ["ok"],
			});
			expect(parseQaVerdict('{"verdict":"FAIL"}')).toEqual({ verdict: "FAIL", findings: [] });
			expect(parseQaVerdict('{"verdict":"PASS","findings":["x"]}\n끝')).toEqual({ reason: "마지막 줄이 JSON 아님" });
			expect(parseQaVerdict('{"verdict":"OK"}')).toEqual({ reason: "verdict가 PASS·FAIL 아님" });
			expect(parseQaVerdict('{"verdict":"PASS","findings":"x"}')).toEqual({ reason: "findings가 배열 아님" });
			expect(parseQaVerdict("")).toEqual({ reason: "마지막 줄 없음" });
			const many = parseQaVerdict(
				JSON.stringify({ verdict: "FAIL", findings: Array.from({ length: 12 }, (_, i) => `${i}${"x".repeat(300)}`) }),
			);
			expect("findings" in many && many.findings).toHaveLength(10);
			expect("findings" in many && many.findings[0]).toHaveLength(200);
			const token = ["xoxb", "TEST", "0"].join("-");
			expect(parseQaVerdict(JSON.stringify({ verdict: "FAIL", findings: [`leak ${token}`] }))).toEqual({
				verdict: "FAIL",
				findings: [redact(`leak ${token}`)],
			});
		});

		test("AC-3: a receipt of the previous claim commit holds the lane as 실행 QA 없음", async () => {
			const fake = fakeRunner((call) => (isQa(call) ? pass() : { code: 0, stdout: CLEAR, timedOut: false }));
			const { h, lane, sha, policy } = await closedLane(fake.run, qaPolicy, { qa: true, settle: false, risk: "L3" });
			h.close();
			const next = "e".repeat(40);
			const reclaimed: LaneRow = {
				...lane,
				meta: {
					...lane.meta,
					sha: next,
					checks: { head: next, results: lane.meta.checks?.results ?? [] },
					review: { sha: next, verdict: "CLEAR", model: MODEL, at: 0, notes: "", confidence: 0.9 },
					qa: { sha, verdict: "PASS", findings: [], model: QA_MODEL, at: 0 },
				},
			};
			expect(laneLandBlockers(reclaimed, policy, true, false)).toEqual([QA_MISSING]);
		});
	});

	describe("reviewLane: the prompt and the diff file (AC-8)", () => {
		const SHA = "c".repeat(40);
		const lane = (over: Partial<LaneRow["meta"]> = {}): LaneRow => ({
			name: "review",
			title: "리뷰 제목",
			threadRef: `${CHANNEL}:900000000000000001`,
			originKey: "jabbu/work/review",
			cwd: "/wt",
			sessionDir: "/s",
			status: "closed",
			history: [],
			createdAt: 0,
			updatedAt: 0,
			meta: {
				startedAt: 0,
				lastProgressAt: 0,
				steerSeq: 0,
				sha: SHA,
				baseSha: "b".repeat(40),
				laneId: "L-20270115-01",
				repo: "/repo",
				worktree: "/wt",
				baseBranch: "main",
				brief: "브리프 본문",
				acceptance: [{ id: "AC-1", text: "수락기준 하나" }],
				checks: { head: SHA, results: [{ id: "AC-1", signal: "s", ok: true, detail: "통과 상세" }] },
				claim: { repo: "/wt", commit: SHA, summary: "구현자 요약", claimedAt: 0 },
				...over,
			},
		});

		/** `reviewLane` of `lane()` for 1 s with `run` as the reviewer and a fake git whose diff is `diff`; `over` replaces deps. */
		function review(
			run: ProcessRunner,
			{
				diff = "+x\n",
				over = {},
				...input
			}: { diff?: string; over?: Partial<LaneReviewDeps>; lane?: LaneRow; signal?: AbortSignal } = {},
		) {
			const git: GitRunner = async (args) => {
				if (args.includes("merge-base")) return { code: 0, stdout: `${"a".repeat(40)}\n`, stderr: "" };
				if (args.includes("--stat")) return { code: 0, stdout: " a.ts | 1 +\n", stderr: "" };
				return { code: 0, stdout: diff, stderr: "" };
			};
			return reviewLane(
				{ lane: lane(), model: MODEL, timeoutMs: 1000, ...input },
				{
					ompBin: "/bin/omp-fake",
					systemPromptAppendix: "FLOORS",
					reviewsDir: reviewsDir(),
					headOf: async () => ({ sha: SHA, clean: true }),
					now: () => 1,
					git,
					run,
					...over,
				},
			);
		}

		test("omp-isolation AC-2: the reviewer runs in the bot's ompProfile, without the inherited agent dir", async () => {
			const fake = says("VERDICT: CLEAR");
			await review(fake.run, {
				over: { ompProfile: "jabbu", inheritedEnv: { PATH: "/usr/bin", PI_CODING_AGENT_DIR: "/custom/agent" } },
			});
			expect(fake.calls[0]?.opts.env?.OMP_PROFILE).toBe("jabbu");
			expect(fake.calls[0]?.opts.env).not.toHaveProperty("PI_CODING_AGENT_DIR");
		});

		test("the four sections come in order: spec → diff → checks → the lane's report", async () => {
			const fake = says("VERDICT: CLEAR");
			const receipt = await review(fake.run, { diff: "+marker-line\n" });
			expect(receipt.verdict).toBe("CLEAR");
			const prompt = fake.calls[0]?.cmd.at(-1) ?? "";
			const at = [
				prompt.indexOf(REVIEW_SECTIONS.spec),
				prompt.indexOf("브리프 본문"),
				prompt.indexOf("수락기준 하나"),
				prompt.indexOf(REVIEW_SECTIONS.diff),
				prompt.indexOf("+marker-line"),
				prompt.indexOf(REVIEW_SECTIONS.checks),
				prompt.indexOf("통과 상세"),
				prompt.indexOf(REVIEW_SECTIONS.claim),
				prompt.indexOf("구현자 요약"),
			];
			expect(at.every((index) => index >= 0)).toBe(true);
			expect([...at].sort((a, b) => a - b)).toEqual(at);
			// A short diff is whole in the prompt: no pointer to the file.
			expect(prompt).not.toContain(reviewsDir());
		});

		test("a diff over 60000 characters is cut, the prompt names the diff file, and the file is 0600 in a 0700 directory", async () => {
			const path = join(reviewsDir(), `L-20270115-01-${SHA.slice(0, 12)}.diff`);
			let modes: { file: number; dir: number; text: string } | undefined;
			const fake = fakeRunner(() => {
				modes = {
					file: statSync(path).mode & 0o777,
					dir: statSync(reviewsDir()).mode & 0o777,
					text: readFileSync(path, "utf8"),
				};
				return { code: 0, stdout: "VERDICT: CLEAR", timedOut: false };
			});
			const big = `${"+x\n".repeat(30_000)}+tail-marker\n`;
			await review(fake.run, { diff: big });
			const prompt = fake.calls[0]?.cmd.at(-1) ?? "";
			expect(prompt).toContain(path);
			expect(prompt).not.toContain("tail-marker");
			expect(prompt.length).toBeLessThan(big.length);
			expect(modes).toEqual({ file: 0o600, dir: 0o700, text: expect.stringContaining("tail-marker") });
			expect(existsSync(path)).toBe(false);
			// The prompt's diff block holds at most REVIEW_DIFF_PROMPT_MAX characters.
			const block = buildReviewPrompt({ lane: lane(), diff: big, diffPath: path });
			const diffPart = block.slice(block.indexOf("```diff\n") + 8, block.indexOf("\n```", block.indexOf("```diff\n")));
			expect(diffPart.length).toBeLessThanOrEqual(REVIEW_DIFF_PROMPT_MAX);
		});

		test("a 200 KiB brief is clipped: the prompt stays under the argv limit and keeps the diff", () => {
			const prompt = buildReviewPrompt({
				lane: lane({ brief: "x".repeat(200_000) }),
				diff: "+marker-line\n",
				diffPath: "/r/L.diff",
			});
			expect(byteLength(prompt)).toBeLessThanOrEqual(131_072);
			expect(prompt).toContain("+marker-line");
			expect(prompt).not.toContain("diff가 길어");
		});

		test("a long brief and a long diff blame the brief, not the diff", () => {
			const prompt = buildReviewPrompt({
				lane: lane({
					brief: "x".repeat(200_000),
					acceptance: Array.from({ length: 10 }, (_, i) => ({ id: `AC-${i + 1}`, text: "y".repeat(10_000) })),
					claim: { repo: "/wt", commit: SHA, summary: "z".repeat(20_000), claimedAt: 0 },
				}),
				diff: `${"+x\n".repeat(30_000)}+tail-marker\n`,
				diffPath: "/r/L.diff",
			});
			expect(byteLength(prompt)).toBeLessThanOrEqual(131_072);
			expect(prompt).toContain("brief가 길어");
			expect(prompt).not.toContain("diff가 길어");
			expect(prompt).not.toContain("tail-marker");
		});

		test("lane-review-isolation AC-3: the overlay is 0600 at the call, disables discovery and persistent state; one run", async () => {
			const seen: IsolationSeen[] = [];
			const fake = fakeRunner((call) => {
				seen.push(seeIsolation(call));
				return { code: 0, stdout: "VERDICT: CLEAR", timedOut: false };
			});
			await review(fake.run);
			expect(fake.calls).toHaveLength(1);
			const path = join(reviewsDir(), `L-20270115-01-${SHA.slice(0, 12)}.omp.yml`);
			expect(seen[0]?.configPath).toBe(path);
			expect(seen[0]?.configMode).toBe(0o600);
			expect(seen[0]?.config).toMatchObject({
				disabledProviders: [...REVIEW_DISABLED_DISCOVERY],
				mcp: { enableProjectConfig: false },
				autolearn: { enabled: false },
				memory: { backend: "off" },
				async: { printWake: false },
				// review confidence AC-4: the reviewer answers with its --model only.
				retry: { modelFallback: false },
			});
			expect(seen[0]?.config).toHaveProperty("disabledProviders", [...REVIEW_DISABLED_DISCOVERY]);
			expect(REVIEW_DISABLED_DISCOVERY).toContain("skillshare");
			expect(REVIEW_DISABLED_DISCOVERY).toContain("ssh-config");
		});

		test("lane-review-isolation AC-5: the prompt names the worktree's absolute path and tells grep·glob to pass it as path", async () => {
			const fake = says("VERDICT: CLEAR");
			await review(fake.run, { lane: lane({ worktree: "/abs/work/tree-1" }) });
			const prompt = fake.calls[0]?.cmd.at(-1) ?? "";
			expect(prompt).toContain("/abs/work/tree-1의 파일을 read·grep·glob으로 확인");
			expect(prompt).toContain("grep·glob을 부를 때는 path에 반드시 위 worktree 절대경로(/abs/work/tree-1)를 넘겨라");
			const at = Object.values(REVIEW_SECTIONS).map((section) => prompt.indexOf(section));
			expect(at.every((index) => index >= 0)).toBe(true);
			expect([...at].sort((a, b) => a - b)).toEqual(at);
		});

		test.each([
			["CLEAR", () => ({ code: 0, stdout: "VERDICT: CLEAR", timedOut: false }), "CLEAR"],
			["BLOCK", () => ({ code: 0, stdout: "VERDICT: BLOCK", timedOut: false }), "BLOCK"],
			["timeout", () => ({ code: null, stdout: "절반", timedOut: true }), "inconclusive"],
			["abort", "abort", "inconclusive"],
			["a runner that throws", "throw", "inconclusive"],
		] as const)(
			"lane-review-isolation AC-6: after %s the overlay and the cwd are gone",
			async (_name, end, verdict) => {
				const abort = new AbortController();
				const isolation = reviewIsolationPaths(reviewsDir(), lane(), SHA);
				const fake = fakeRunner((call) => {
					expect(existsSync(isolation.configPath)).toBe(true);
					expect(call.opts.cwd).toBe(isolation.cwd);
					// Something the reviewer left in its cwd is removed with it.
					writeFileSync(join(isolation.cwd, "left.txt"), "x");
					if (end === "throw") throw new Error("spawn boom");
					if (end === "abort") {
						abort.abort();
						return { code: null, stdout: "", timedOut: false };
					}
					return end();
				});
				const receipt = await review(fake.run, { signal: abort.signal });
				expect(fake.calls).toHaveLength(1);
				expect(receipt.verdict).toBe(verdict);
				expect(existsSync(isolation.configPath)).toBe(false);
				expect(existsSync(isolation.cwd)).toBe(false);
				expect(readdirSync(reviewsDir())).toEqual([]);
			},
		);

		test("no merge-base and a worktree off the claim are inconclusive without running the reviewer", async () => {
			const fake = says("VERDICT: CLEAR");
			const noBase: GitRunner = async () => ({ code: 1, stdout: "", stderr: "fatal" });
			const lost = await review(fake.run, { over: { git: noBase } });
			expect(lost).toMatchObject({ verdict: "inconclusive", reason: "diff 기준점 없음", sha: SHA });
			const moved = await review(fake.run, {
				diff: "",
				over: { headOf: async () => ({ sha: "d".repeat(40), clean: true }) },
			});
			expect(moved.verdict).toBe("inconclusive");
			expect(fake.calls).toHaveLength(0);
		});
	});

	describe("review confidence", () => {
		test.each([
			["present", "지적 하나\nCONFIDENCE: 0.92\nVERDICT: CLEAR", "CLEAR", 0.92, "지적 하나"],
			["present after a blank line", "지적\nCONFIDENCE: 0.9 \n\nVERDICT: BLOCK\n", "BLOCK", 0.9, "지적"],
			["1", "CONFIDENCE: 1\nVERDICT: CLEAR", "CLEAR", 1, ""],
			["1.00", "CONFIDENCE:1.00\nVERDICT: CLEAR", "CLEAR", 1, ""],
			["0", "CONFIDENCE: 0\nVERDICT: BLOCK", "BLOCK", 0, ""],
			["absent", "지적 하나\nVERDICT: BLOCK", "BLOCK", undefined, "지적 하나"],
			["a percentage", "지적\nCONFIDENCE: 92%\nVERDICT: CLEAR", "CLEAR", undefined, "지적"],
			["above 1", "지적\nCONFIDENCE: 1.5\nVERDICT: CLEAR", "CLEAR", undefined, "지적"],
			["no leading digit", "지적\nCONFIDENCE: .9\nVERDICT: CLEAR", "CLEAR", undefined, "지적"],
			["a word", "지적\nCONFIDENCE: high\nVERDICT: CLEAR", "CLEAR", undefined, "지적"],
			["two lines", "CONFIDENCE: 0.5\n지적\nCONFIDENCE: 0.9\nVERDICT: CLEAR", "CLEAR", undefined, "지적"],
			["not right above VERDICT", "CONFIDENCE: 0.9\n지적\nVERDICT: CLEAR", "CLEAR", undefined, "지적"],
		] as const)("AC-3: CONFIDENCE %s", (_name, output, verdict, confidence, notes) => {
			const parsed = parseReviewVerdict(output);
			expect(parsed).toEqual({ verdict, notes, ...(confidence === undefined ? {} : { confidence }) });
		});

		test("AC-3: a malformed CONFIDENCE never makes the verdict inconclusive, and VERDICT rules stay", () => {
			expect(parseReviewVerdict("CONFIDENCE: 0.9\nVERDICT: CLEAR\nCONFIDENCE: 0.9")).toEqual({
				reason: "VERDICT 없음",
			});
			expect(parseReviewVerdict("CONFIDENCE: x\nCONFIDENCE: y\nVERDICT: BLOCK")).toEqual({
				verdict: "BLOCK",
				notes: "",
			});
		});

		test("AC-3: the prompt asks for the CONFIDENCE line; the receipt keeps its value and notes drop the line", async () => {
			const fake = says("지적 없음\nCONFIDENCE: 0.8\nVERDICT: BLOCK");
			const { h, lane, sha } = await closedLane(fake.run, reviewPolicy);
			expect(fake.calls[0]?.cmd.at(-1)).toContain("마지막 줄 바로 위에는 `CONFIDENCE: <0.00~1.00>` 한 줄을 쓴다.");
			const after = requireLane(h, lane.name);
			expect(after.meta.review).toMatchObject({ sha, verdict: "BLOCK", confidence: 0.8, notes: "지적 없음" });
			expect(after.history.some((entry) => entry.event === "review" && entry.detail === `BLOCK 0.80 · ${MODEL}`)).toBe(
				true,
			);
		});

		test("AC-4: only the reviewer's overlay turns the model fallback off; the isolation overlay keeps it", () => {
			expect(Bun.YAML.parse(REVIEW_OVERLAY_YAML)).toMatchObject({ retry: { modelFallback: false } });
			expect(REVIEW_OVERLAY_YAML).toContain("modelFallback: false");
			expect(ISOLATION_OVERLAY_YAML).not.toContain("modelFallback");
			expect(Bun.YAML.parse(ISOLATION_OVERLAY_YAML)).not.toHaveProperty("retry");
			expect(REVIEW_OVERLAY_YAML.startsWith(ISOLATION_OVERLAY_YAML)).toBe(true);
		});
	});

	describe("through the daemon: #autoLandPolicy hands taskAutoLand.review to the lanes (AC-12)", () => {
		/** A started daemon whose `taskAutoLand` reviews a fixture repo's lanes with `review` by `run`; landings succeed. */
		async function reviewDaemon(run: ProcessRunner, review: NonNullable<JabbuConfig["taskAutoLand"]>["review"]) {
			const repo = makeRepo(repos);
			const transport = new WaitingDiscordTransport();
			transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
			const sessions = new FakeSessionStore();
			const clock = { now: () => Date.now() };
			const daemon = testDaemon({
				config: { ...laneConfig(), taskAutoLand: { repos: [repo], review } },
				channels: [discordBinding(transport)],
				log: createLogger({ sink: () => {}, clock, redact }),
				landLane: async () => ({ state: "landed", preSha: "unknown" }),
				laneReviewRun: run,
				driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
			});
			daemons.push(daemon);
			await daemon.start();
			const signal = new AbortController().signal;
			const start = daemon.hostToolsFor(`discord/dm/${OWNER_DM}`).find((tool) => tool.name === "jabbu_work_start");
			/** Starts lane `title` by `jabbu_work_start`, commits `a.txt` in it and claims it by `jabbu_claim_done`. */
			const closeWith = async (
				title: string,
				risk: string | undefined,
				brief = `${title} 브리프`,
			): Promise<LaneRow> => {
				await start?.execute(
					{ title, cwd: repo, brief, acceptance: [CHECK_A], ...(risk === undefined ? {} : { risk }) },
					{ signal },
				);
				const lane = daemon.store.getLane(title);
				if (lane === undefined) throw new Error(`no lane ${title}`);
				commitIn(lane.cwd, "a.txt");
				const claim = daemon.hostToolsFor(lane.originKey).find((tool) => tool.name === "jabbu_claim_done");
				expect(await claim?.execute({ repo: lane.cwd, commit: "HEAD", summary: "a.txt 추가" }, { signal })).toContain(
					"검증 통과",
				);
				return lane;
			};
			return { daemon, transport, closeWith };
		}

		test("the configured model and the default timeout reach the reviewer", async () => {
			const called = Promise.withResolvers<ReviewCall>();
			const fake = fakeRunner((call) => {
				called.resolve(call);
				return { code: 0, stdout: "VERDICT: CLEAR", timedOut: false };
			});
			const { daemon, transport, closeWith } = await reviewDaemon(fake.run, { model: "daemon/model" });
			const lane = await closeWith("daemon-review", "L2", "데몬 브리프");
			expect(lane.meta.brief).toBe("데몬 브리프");
			const call = await called.promise;
			expect(argOf(call.cmd, "--model")).toBe("daemon/model");
			expect(call.opts.timeoutMs).toBe(600_000);
			expect(call.cmd.at(-1)).toContain("데몬 브리프");
			// The CLEAR receipt makes the card the auto-merge one (the landing itself is lane-land's subject).
			await transport.waitForPosts((text) => text.includes("독립 리뷰 CLEAR"));
			expect(transport.posts((text) => text.includes("자동 머지 ·"))).toHaveLength(1);
			expect(daemon.store.getLane("daemon-review")?.meta.review).toMatchObject({
				verdict: "CLEAR",
				model: "daemon/model",
			});
		});

		test("review confidence AC-7: review.confident reaches the lanes — explicit L3 is reviewed and auto-merged on CLEAR 0.90; no risk and L4 ask unreviewed", async () => {
			const fake = says("확인함\nCONFIDENCE: 0.90\nVERDICT: CLEAR");
			const { daemon, transport, closeWith } = await reviewDaemon(fake.run, {
				model: "daemon/model",
				confident: { maxRisk: "L3", minConfidence: 0.85 },
			});

			const unrated = await closeWith("confident-none", undefined);
			expect(unrated.meta.risk).toBeUndefined();
			await transport.waitForPosts((text) => text.includes("머지 대기 · confident-none"));
			const l4 = await closeWith("confident-l4", "L4");
			await transport.waitForPosts((text) => text.includes("머지 대기 · confident-l4"));
			expect(fake.calls).toHaveLength(0);
			for (const [title, risk] of [
				["confident-none", "L3"],
				["confident-l4", "L4"],
			] as const) {
				const [card] = transport.posts((text) => text.includes(`머지 대기 · ${title}`));
				expect(card?.content).toContain(`자동 머지 안 함: 위험 ${risk} > L2`);
				expect(card?.content).not.toContain("독립 리뷰");
				expect(daemon.store.getLane(title)?.meta.review).toBeUndefined();
			}
			expect(l4.meta.risk).toBe("L4");

			await closeWith("confident-l3", "L3");
			await transport.waitForPosts((text) => text.includes("자동 머지 · confident-l3"));
			expect(fake.calls).toHaveLength(1);
			expect(argOf(fake.calls[0]?.cmd ?? [], "--model")).toBe("daemon/model");
			expect(fake.calls[0]?.cmd.at(-1)).toContain("confident-l3 브리프");
			const [auto] = transport.posts((text) => text.includes("자동 머지 · confident-l3"));
			expect(auto?.content).toContain("🔎 독립 리뷰 CLEAR 0.90 · daemon/model");
			expect(daemon.store.getLane("confident-l3")?.meta.review).toMatchObject({ verdict: "CLEAR", confidence: 0.9 });
			expect(transport.posts((text) => text.includes("머지 대기 · confident-l3"))).toHaveLength(0);
			expect(fake.calls).toHaveLength(1);
		});
	});
});

describe("lane-qa-abort", () => {
	// A run QA waiting for the review slot ends at once when a landing or discard aborts it, and the slot it queued for is
	// given back when it comes, so the queue behind it keeps moving.

	const QA_MODEL = "zai/test-qa:high";
	const CLEAR = "스펙 충족\nCONFIDENCE: 0.90\nVERDICT: CLEAR";
	const CHECK_A = 'a.txt가 있다 [check: command ["sh","-c","test -f a.txt"]]';
	const PASS: RunProcessResult = {
		code: 0,
		stdout: `실행함\n${JSON.stringify({ verdict: "PASS", findings: ["bun test 통과"] })}`,
		timedOut: false,
	};

	let home: TestHome;
	let repos: string[];

	beforeEach(() => {
		home = makeHome("jabbu-lane-qa-abort-");
		repos = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	/** One macrotask turn: every microtask queued before it (an `await` continuation) has run. */
	async function nextTurn(): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}

	/** Resolves once `cond` holds; yields to the event loop, bounded by a deadline (never a fixed wait). */
	async function until(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
		for (const deadline = Date.now() + timeoutMs; !cond() && Date.now() < deadline; ) await nextTurn();
		expect(cond()).toBeTrue();
	}

	/** Starts an L3 lane titled `title` and commits `a.txt` in its worktree. */
	async function startLane(h: LaneHarness, repo: string, title: string): Promise<LaneRow> {
		const started = await h.manager.start({
			title,
			cwd: repo,
			channel: CHANNEL,
			brief: "a.txt를 만든다",
			acceptance: [CHECK_A],
			risk: "L3",
		});
		writeFileSync(join(started.cwd, "a.txt"), "a.txt\n");
		git(started.cwd, "add", "--", "a.txt");
		git(started.cwd, "commit", "-q", "-m", "add a.txt");
		const lane = h.store.getLane(started.name);
		if (lane === undefined) throw new Error(`no lane ${started.name}`);
		return lane;
	}

	/** Claims the lane's commit; the review and QA the claim starts keep running in the background. */
	async function claim(h: LaneHarness, lane: LaneRow): Promise<void> {
		expect(
			await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "HEAD", summary: "a.txt 추가" }),
		).toContain("검증 통과");
	}

	describe("run QA aborted while it waits for the review slot", () => {
		test("a discard ends the waiting QA at once; the slot it queued for is given back to the next QA", async () => {
			const repoA = makeRepo(repos);
			const repoB = makeRepo(repos);
			const reviewA = Promise.withResolvers<void>();
			const reviewB = Promise.withResolvers<void>();
			const reviewBStarted = Promise.withResolvers<void>();
			const reviews: string[] = [];
			const qaRuns: string[] = [];
			const run: ProcessRunner = async (cmd: string[], opts: RunProcessOptions) => {
				if (cmd[cmd.indexOf("--model") + 1] === QA_MODEL) {
					qaRuns.push(opts.cwd ?? "");
					return PASS;
				}
				reviews.push(cmd.at(-1) ?? "");
				if (reviews.length === 1) await reviewA.promise;
				else {
					reviewBStarted.resolve();
					await reviewB.promise;
				}
				return { code: 0, stdout: CLEAR, timedOut: false };
			};
			let matches = 0;
			const overlay = join(home.dir, "qa.omp.yml");
			writeFileSync(overlay, "modelRoles:\n  default: zai/test-qa:high\n");
			const policy: AutoLandPolicy = {
				repos: [repoA, repoB],
				maxRisk: "L2",
				review: { model: "test/reviewer", timeoutMs: 60_000, confident: { maxRisk: "L3", minConfidence: 0.8 } },
				qa: { minRisk: "L3", overlay, model: QA_MODEL, timeoutMs: 60_000 },
			};
			const h = laneHarness(home.dir, {
				autoLandPolicy: () => policy,
				// Counts each announce's repo check: what follows it up to the review or QA start runs without another await.
				repoMatches: async () => {
					matches += 1;
					return true;
				},
				reviewer: {
					ompBin: "/bin/omp-fake",
					systemPromptAppendix: "FLOORS",
					reviewsDir: join(home.dir, "reviews"),
					run,
				},
				qaWorktreesDir: join(home.dir, "qa-worktrees"),
			});
			try {
				// A's review holds the slot; B's review queues behind it. A start's own repo check (qa-z same-repo lanes)
				// is not part of a segment: each segment counts exactly the one announce check it waits for.
				const a = await startLane(h, repoA, "qa-a");
				const b = await startLane(h, repoB, "qa-b");
				await h.settle();
				matches = 0;
				await claim(h, a);
				await until(() => reviews.length === 1 && matches === 1);
				matches = 0;
				await claim(h, b);
				await until(() => matches === 1);
				await nextTurn();
				// A's review ends: B's review takes the slot and A's QA queues behind it.
				matches = 0;
				reviewA.resolve();
				await reviewBStarted.promise;
				await until(() => matches === 1);
				await nextTurn();
				expect(h.store.getLane(a.name)?.meta.review?.verdict).toBe("CLEAR");

				let discarded = false;
				const discarding = h.manager.discard(a.name).then((outcome) => {
					discarded = true;
					return outcome;
				});
				// B's review still holds the slot: the discard must not wait for it.
				await until(() => discarded);
				expect((await discarding).handled).toBe(true);
				expect(h.store.getLane(a.name)?.meta.land?.state).toBe("discarded");
				expect(h.logs.some((line) => line.includes("lane_qa_aborted") && line.includes(a.name))).toBe(true);
				expect(h.logs.some((line) => line.includes("lane_qa_stopped") && line.includes(a.name))).toBe(true);
				expect(qaRuns).toEqual([]);

				// B's review ends: its QA gets the slot past A's abandoned turn, runs and records its receipt.
				reviewB.resolve();
				await h.settle();
				expect(qaRuns).toHaveLength(1);
				expect(h.store.getLane(b.name)?.meta.qa).toMatchObject({ verdict: "PASS", model: QA_MODEL });
				expect(h.store.getLane(a.name)?.meta.qa).toBeUndefined();
			} finally {
				reviewA.resolve();
				reviewB.resolve();
				await h.settle();
				h.close();
			}
		}, 30_000);
	});
});

describe("lane-qa-ovnfs", () => {
	// QA 사본은 ovnfs 체크아웃으로 뜨고, ovnfs가 없거나 실패하면 detached 워크트리로 되돌아간다. 체크아웃 이름은
	// `<사본>.ovnfs` 마커에 남아 정리 때 그대로 다시 쓰이며, 마커가 있으면 git은 건드리지 않는다.

	/** QA가 실제로 만드는 체크아웃 이름: `qa-<줄기>-<8 hex>`, 전부 소문자. */
	const COPY_NAME = /^qa-[a-z0-9._-]+-[0-9a-f]{8}$/;

	let scratch: string;
	let repos: string[];
	/** 실제 ovnfs가 만든 체크아웃: 테스트가 정리를 놓쳐도 ~/checkouts에 남기지 않는 안전망. */
	let leftovers: Array<{ bin: string; name: string }>;

	beforeEach(() => {
		scratch = mkdtempSync(join(tmpdir(), "jabbu-qa-ovnfs-"));
		repos = [];
		leftovers = [];
	});

	afterEach(async () => {
		for (const entry of leftovers) {
			try {
				await createOvnfsRunner(entry.bin)(["rm", entry.name, "--force"]);
			} catch {
				// catch-ok: 안전망일 뿐이라 정리 실패로 테스트 결과를 바꾸지 않는다
			}
		}
		leftovers = [];
		for (const repo of repos) removeRepoAndWorktrees(repo);
		rmSync(scratch, { recursive: true, force: true });
	});

	/** `warn`만 모으는 로거: 어떤 이벤트가 기록됐는지 본다. */
	function warnLog(): { log: Pick<Logger, "warn">; events: string[] } {
		const events: string[] = [];
		return { log: { warn: (event: string) => void events.push(event) }, events };
	}

	interface OvnfCopy {
		copy: string;
		checkout: string;
		calls: string[][];
		ovnfs: OvnfsRunner;
	}

	/** ovnfs 성공 경로로 사본 하나를 만든다: 체크아웃은 스크래치 안의 실제 디렉터리다. */
	async function makeOvnfsCopy(repo: string, sha: string, label: string): Promise<OvnfCopy> {
		const checkout = realpathSync(mkdtempSync(join(scratch, `checkout-${label}-`)));
		const calls: string[][] = [];
		const ovnfs: OvnfsRunner = async (args) => {
			calls.push(args);
			return { code: 0, stdout: `${checkout}\n`, stderr: "" };
		};
		const copy = join(scratch, `copy-${label}`);
		const result = await createQaCopy({ repo, sha, copy, git: defaultGit, ovnfs, log: warnLog().log });
		expect(result).toEqual({ ok: true, via: "ovnfs" });
		return { copy, checkout, calls, ovnfs };
	}

	describe("QA 사본: ovnfs 체크아웃", () => {
		test("성공하면 체크아웃을 가리키는 심링크와 0600 마커를 남긴다", async () => {
			const repo = makeRepo(repos);
			const sha = git(repo, "rev-parse", "HEAD");
			const { copy, checkout, calls } = await makeOvnfsCopy(repo, sha, "ok");

			expect(calls).toHaveLength(1);
			const argv = calls[0] ?? [];
			expect(argv.slice(0, 4)).toEqual(["new", "--rev", sha, "--name"]);
			expect(argv[5]).toBe(repo);
			const name = argv[4] ?? "";
			expect(name).toMatch(COPY_NAME);
			expect(name).toBe(name.toLowerCase());

			const marker = `${copy}${OVNFS_MARKER_SUFFIX}`;
			expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({ name, path: checkout });
			expect(statSync(marker).mode & 0o777).toBe(0o600);
			expect(lstatSync(copy).isSymbolicLink()).toBeTrue();
			expect(realpathSync(copy)).toBe(checkout);
		});

		test("정리하면 마커 이름으로 ovnfs에 rm을 한 번 보내고 git은 부르지 않는다", async () => {
			const repo = makeRepo(repos);
			const sha = git(repo, "rev-parse", "HEAD");
			const { copy, calls, ovnfs } = await makeOvnfsCopy(repo, sha, "remove");
			const name = calls[0]?.[4] ?? "";
			const gitCalls: string[][] = [];
			const gitStub: GitRunner = async (args) => {
				gitCalls.push(args);
				return { code: 0, stdout: "", stderr: "" };
			};

			await removeQaCopy(copy, gitStub, warnLog().log, ovnfs);

			expect(calls.filter((args) => args[0] === "rm")).toEqual([["rm", name, "--force"]]);
			expect(existsSync(copy)).toBeFalse();
			expect(existsSync(`${copy}${OVNFS_MARKER_SUFFIX}`)).toBeFalse();
			expect(gitCalls).toHaveLength(0);
		});

		const failures: Array<[string, OvnfsRunner]> = [
			["0이 아닌 코드로 끝난다", async (): Promise<GitResult> => ({ code: 1, stdout: "", stderr: "fuse: no mount" })],
			[
				"실행 자체가 예외로 끝난다",
				async (): Promise<GitResult> => {
					throw new Error("ovnfs missing");
				},
			],
		];
		for (const [label, fail] of failures) {
			test(`ovnfs가 ${label}: worktree로 되돌아가고 흔적을 남기지 않는다`, async () => {
				const repo = makeRepo(repos);
				const sha = git(repo, "rev-parse", "HEAD");
				const calls: string[][] = [];
				const ovnfs: OvnfsRunner = async (args) => {
					calls.push(args);
					return fail(args);
				};
				const copy = join(scratch, "copy-fallback");
				const { log, events } = warnLog();

				const result = await createQaCopy({ repo, sha, copy, git: defaultGit, ovnfs, log });

				expect(result).toEqual({ ok: true, via: "worktree" });
				expect(statSync(copy).isDirectory()).toBeTrue();
				expect(git(copy, "rev-parse", "HEAD")).toBe(sha);
				expect(git(copy, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
				expect(existsSync(`${copy}${OVNFS_MARKER_SUFFIX}`)).toBeFalse();
				expect(calls).toContainEqual(["rm", calls[0]?.[4] ?? "", "--force"]);
				expect(events).toContain("lane_qa_ovnfs_fallback");
			});
		}
	});

	describe("QA 사본: 작업 디렉터리 청소", () => {
		test("마커 있는 사본·끊긴 심링크·평범한 worktree를 모두 지운다", async () => {
			const repo = makeRepo(repos);
			const sha = git(repo, "rev-parse", "HEAD");
			const dir = join(scratch, "worktrees");
			mkdirSync(dir);
			const checkout = mkdtempSync(join(scratch, "checkout-a-"));
			const gone = join(scratch, "checkout-gone");
			symlinkSync(checkout, join(dir, "a-copy"));
			symlinkSync(gone, join(dir, "b-copy"));
			writeFileSync(
				join(dir, `a-copy${OVNFS_MARKER_SUFFIX}`),
				`${JSON.stringify({ name: "qa-alpha-0123abcd", path: checkout })}\n`,
			);
			writeFileSync(
				join(dir, `b-copy${OVNFS_MARKER_SUFFIX}`),
				`${JSON.stringify({ name: "qa-beta-deadbeef", path: gone })}\n`,
			);
			git(repo, "worktree", "add", "--detach", join(dir, "c-copy"), sha);
			const calls: string[][] = [];
			const ovnfs: OvnfsRunner = async (args) => {
				calls.push(args);
				return { code: 0, stdout: "", stderr: "" };
			};
			const { log, events } = warnLog();

			await cleanQaWorktrees(dir, defaultGit, log, ovnfs);

			expect(readdirSync(dir)).toEqual([]);
			expect(calls.map((args) => args[1]).sort()).toEqual(["qa-alpha-0123abcd", "qa-beta-deadbeef"]);
			expect(events).not.toContain("lane_qa_worktrees_unreadable");
		});
	});

	describe("QA 사본: ovnfs 실행기 선택", () => {
		test("false·직접 준 실행기·직접 준 git 순서로 우선한다", () => {
			const mine: OvnfsRunner = async () => ({ code: 0, stdout: "", stderr: "" });
			const customGit: GitRunner = async () => ({ code: 0, stdout: "", stderr: "" });

			expect(resolveOvnfsRunner({ ovnfs: false })).toBeUndefined();
			expect(resolveOvnfsRunner({ ovnfs: mine })).toBe(mine);
			expect(resolveOvnfsRunner({ git: customGit })).toBeUndefined();
			// 설치 여부는 호스트마다 다르다: 이 호스트의 탐지 결과와 같은지만 본다.
			expect(typeof resolveOvnfsRunner({})).toBe(defaultOvnfsBin() === undefined ? "undefined" : "function");
		});
	});

	const bin = defaultOvnfsBin();
	test.skipIf(bin === undefined)("실제 ovnfs: 체크아웃이 sha를 가리키고 정리 뒤 흔적이 없다", async () => {
		if (bin === undefined) return;
		const repo = makeRepo(repos);
		const sha = git(repo, "rev-parse", "HEAD");
		const copy = join(scratch, "copy-real");
		const real = createOvnfsRunner(bin);
		const calls: string[][] = [];
		const ovnfs: OvnfsRunner = async (args) => {
			calls.push(args);
			return real(args);
		};
		const { log } = warnLog();

		const result = await createQaCopy({ repo, sha, copy, git: defaultGit, ovnfs, log });

		expect(result).toEqual({ ok: true, via: "ovnfs" });
		expect(git(copy, "rev-parse", "HEAD")).toBe(sha);
		const name = calls[0]?.[4];
		if (name !== undefined) leftovers.push({ bin, name });
		await removeQaCopy(copy, defaultGit, log, ovnfs);
		expect(existsSync(copy)).toBeFalse();
		expect(existsSync(`${copy}${OVNFS_MARKER_SUFFIX}`)).toBeFalse();
	});
});
