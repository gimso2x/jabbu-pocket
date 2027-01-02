import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Daemon } from "../src/daemon/daemon";
import { claimCoveredByTip } from "../src/lanes/hidden-changes";
import { createLaneHostOps } from "../src/lanes/host";
import type { LandLane, LandRequest } from "../src/lanes/land";
import { LAND_PROBE_BACKSTOP_MS, LandProbeCache } from "../src/lanes/land-outside";
import { collectLaneDiff } from "../src/lanes/lane-diff";
import { classifyClosedLaneMessage } from "../src/lanes/trigger";
import { defaultGit, type GitRunner, verifyClaim } from "../src/lanes/verify";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { LaneLand } from "../src/store/lane-meta";
import type { LaneRow } from "../src/store/lane-rows";
import { CHANNEL, discordBinding, GUILD, OWNER, OWNER_DM, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { commitIn, git, makeRepo } from "./helpers/git-fixtures";
import { CHECK_A, cardPosts, countingLand, laneConfig, requireLane } from "./helpers/lane-fixtures-a";
import { type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { useLandWorld } from "./helpers/lane-land-world";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("lane-land", () => {
	const {
		home,
		daemons,
		harness,
		tick,
		headOf,
		repoWithOrigin,
		claim,
		closeLane,
		closedLane,
		startLandLane,
		countedHarness,
		mergedNotPushed,
		branchKeepingOps,
		shownNow,
		cardRecorded,
	} = useLandWorld();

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
			const { repo, bare, base, counted, h } = countedHarness();
			const { lane, sha } = await closeLane(h, repo);
			const before = headOf(repo);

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
		});

		test("discard refuses when the branch survives removal: the lane stays pending, the branch is named", async () => {
			// The worktree goes but `branch -D` fails: only the worktree removal runs.
			const { repo, bare, base, h, lane, sha } = await closedLane({ hostOps: branchKeepingOps() });
			const before = headOf(repo);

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
		});

		test("failLaunch records the surviving branch as cleanup instead of claiming it was deleted", async () => {
			const { repo } = repoWithOrigin();
			const h = harness({ hostOps: branchKeepingOps() });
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
		});

		test.each([
			["an uncommitted file", "late.txt", "미커밋 변경 1건"],
			["an ignored file worth keeping", ".env", "git이 무시하는 파일 1건(.env)"],
		])("failLaunch leaves a worktree that holds %s, and says so", async (_what, file, told) => {
			const { repo } = repoWithOrigin();
			writeFileSync(join(repo, ".git", "info", "exclude"), ".env\n");
			const h = harness();
			const started = await startLandLane(h, repo);
			const worktree = started.meta.worktree ?? "";
			writeFileSync(join(worktree, file), "mine\n");
			await h.manager.failLaunch(started.originKey, "refused");
			await h.settle();
			const closed = requireLane(h, started.name);
			expect(closed.status).toBe("closed");
			expect(closed.meta.land?.cleanup).toStartWith(told);
			expect(readFileSync(join(worktree, file), "utf8")).toBe("mine\n");
			expect(git(repo, "branch", "--list", started.meta.branch ?? "")).not.toBe("");
			const notice = cardPosts(h.transport, started).find((post) =>
				(post.content ?? "").startsWith("❌ 레인을 시작하지 못했습니다"),
			);
			expect(notice?.content).toContain(told);
			expect(notice?.content).not.toContain("브랜치를 지웠습니다");
		});

		test("failLaunch removes a clean worktree and its branch", async () => {
			const { repo } = repoWithOrigin();
			const h = harness();
			const started = await startLandLane(h, repo);
			await h.manager.failLaunch(started.originKey, "refused");
			await h.settle();
			expect(requireLane(h, started.name).meta.land?.cleanup).toBeUndefined();
			expect(existsSync(started.meta.worktree ?? "")).toBe(false);
			expect(git(repo, "branch", "--list", started.meta.branch ?? "")).toBe("");
		});

		test("(r55 F1) a start that fails after the worktree is made logs the surviving branch with the lane id", async () => {
			const { repo } = repoWithOrigin();
			const real = createLaneHostOps();
			const h = harness({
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
		});

		test("(r55 F3) a worktree-less lane paused mid-verdict is superseded, not an invalid transition", async () => {
			const { repo } = repoWithOrigin();
			let name = "";
			const h = harness({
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
			expect(await claim(h, started, "b.txt 추가", sha)).toContain("claim superseded by the owner");
			expect(requireLane(h, started.name).status).toBe("paused");
		});

		test("a merged-not-pushed lane whose land moved during the push check is not marked landed", async () => {
			let flip: (() => void) | undefined;
			const flippingGit: GitRunner = async (args) => {
				flip?.();
				flip = undefined;
				return defaultGit(args);
			};
			const { repo, bare, base, h, lane, sha } = await closedLane({ landGit: flippingGit });
			await mergedNotPushed(h, lane, bare, base);

			git(repo, "pull", "-q", "--rebase", "origin", base);
			git(repo, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
			// The owner reopens the lane while the push check runs: the re-read must see it.
			flip = () => {
				h.store.patchLane(lane.name, undefined, { land: { state: "pending", attempts: 0 } });
			};
			await tick(h);
			const after = requireLane(h, lane.name);
			expect(after.meta.land?.state).toBe("pending");
			expect(after.meta.sha).toBe(sha);
		});

		test("claimDone resolves the claim sha before the verdict: the verdict sees the resolved commit, not HEAD", async () => {
			let seen: string | undefined;
			const { lane, sha } = await closedLane({
				verify: async (evidence, cwd, baseSha, baseBranch) => {
					seen = evidence.commit;
					return verifyClaim(evidence, cwd, baseSha, baseBranch);
				},
			});
			expect(seen).toBe(sha);
			expect(lane.meta.claim?.commit).toBe(sha);
			expect(lane.meta.sha).toBe(sha);
		});

		test("requests for one lane at the same time, and after it landed: landLane runs once", async () => {
			const { repo, counted, h } = countedHarness();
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
		});

		test("a working lane takes neither a merge nor a discard", async () => {
			const { repo, counted, h } = countedHarness();
			const lane = await h.manager.start({ title: "land", cwd: repo, channel: CHANNEL });
			await h.settle();
			expect((await h.manager.requestLand(lane.name, "owner")).handled).toBe(false);
			expect((await h.manager.discard(lane.name)).handled).toBe(false);
			expect(counted.calls).toHaveLength(0);
			expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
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
			async function pendingLane(): Promise<{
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
					config: laneConfig(home),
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
				expect(transport.posts().some((post) => (post.content ?? "").startsWith("⚠️ 머지할 상태가 아닙니다"))).toBe(
					true,
				);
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
});

// A turn starting while a landing/discard is prepared must hold it off: the entry
// `laneBusy` check alone is not enough, because the awaits in between (repo and
// land-mode reads, QA stop) leave time for a turn to start (round-15 F2, F4). Each
// test flips `laneBusy` on the second call — the first call is the entry check, the
// second the late re-check — so the test fails when the re-check is removed: the
// worktree is gone instead of kept.
describe("lane-late-busy", () => {
	const tempDir = useTempDirs();

	const LANE = "late-busy";
	const LANE_ORIGIN = `jabbu/work/${LANE}`;
	const BRANCH = "lane/L-20261128-01";

	/** A snowflake-sized message id from a small number. */
	const sf = (n: number): string => String(700_000_000_000_000_000n + BigInt(n));

	let homeDir: string;
	let repos: string[];
	let h: LaneHarness | undefined;

	beforeEach(() => {
		homeDir = tempDir("jabbu-late-busy-");
		repos = [];
		h = undefined;
	});

	afterEach(() => {
		h?.close();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	/** A harness whose `laneBusy` is false on the first call, true from the second. */
	function harness(): { h: LaneHarness; busy: () => number } {
		let calls = 0;
		const hh = laneHarness(homeDir, {
			laneBusy: () => {
				calls += 1;
				return calls >= 2;
			},
		});
		h = hh;
		return { h: hh, busy: () => calls };
	}

	interface LaneFixture {
		repo: string;
		worktree: string;
		baseSha: string;
		sha: string;
	}

	/** A repo with the lane branch one commit ahead of main; `mergedIntoBase` also fast-forwards main onto it. */
	function makeLaneRepo(mergedIntoBase: boolean): LaneFixture {
		const repo = makeRepo(repos);
		const baseSha = git(repo, "rev-parse", "HEAD");
		git(repo, "checkout", "-q", "-b", BRANCH);
		git(repo, "commit", "-q", "--allow-empty", "-m", "lane work");
		const sha = git(repo, "rev-parse", "HEAD");
		git(repo, "checkout", "-q", "main");
		if (mergedIntoBase) git(repo, "merge", "-q", "--ff-only", BRANCH);
		const worktree = `${repo}-l-20261128-01`;
		git(repo, "worktree", "add", "-q", worktree, BRANCH);
		return { repo, worktree, baseSha, sha };
	}

	function insertClosedLane(hh: LaneHarness, fx: LaneFixture, land: LaneLand): void {
		hh.store.insertLane({
			name: LANE,
			title: "late busy lane",
			threadRef: `${CHANNEL}:${sf(9001)}`,
			originKey: LANE_ORIGIN,
			cwd: fx.worktree,
			sessionDir: join(homeDir, "sessions", LANE),
			meta: {
				startedAt: 0,
				lastProgressAt: 0,
				steerSeq: 0,
				repo: fx.repo,
				worktree: fx.worktree,
				branch: BRANCH,
				baseBranch: "main",
				baseSha: fx.baseSha,
				sha: fx.sha,
				land,
			},
		});
		hh.store.transitionLane(LANE, "done-claimed", { event: "claimed" });
		hh.store.transitionLane(LANE, "closed", { event: "closed" });
	}

	test("a turn starting during requestLand's preparation defers the landing", async () => {
		const fx = makeLaneRepo(false);
		const { h: hh, busy } = harness();
		insertClosedLane(hh, fx, { state: "pending", requestedBy: "owner", attempts: 0 });
		const outcome = await hh.manager.requestLand(LANE, "owner");
		await hh.settle();
		expect(outcome.text).toContain("끝나는 대로 머지합니다");
		expect(hh.store.getLane(LANE)?.meta.land?.state).toBe("pending");
		expect(existsSync(fx.worktree)).toBe(true);
		expect(busy()).toBe(2);
	});

	test("a turn starting during discard preparation keeps the worktree", async () => {
		const fx = makeLaneRepo(false);
		const { h: hh, busy } = harness();
		insertClosedLane(hh, fx, { state: "pending", attempts: 0 });
		const outcome = await hh.manager.discard(LANE);
		await hh.settle();
		expect(outcome.handled).toBe(false);
		expect(outcome.text).toContain("다시 시도해 주세요");
		expect(hh.store.getLane(LANE)?.meta.land?.state).toBe("pending");
		expect(existsSync(fx.worktree)).toBe(true);
		expect(busy()).toBe(2);
	});
});

/** `rev-parse` answers for the refs the probe key reads; anything else is missing (exit 1). */
function tipGit(tips: Record<string, string>): { git: GitRunner; calls: string[][] } {
	const calls: string[][] = [];
	const git: GitRunner = async (args) => {
		calls.push(args);
		const sha = tips[args[args.length - 1] ?? ""];
		return sha === undefined ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: `${sha}\n`, stderr: "" };
	};
	return { git, calls };
}

/** A lane row with only what the probe key reads: the two tips, the claim, and a worktree without a `.git`. */
function probeLane(): LaneRow {
	return {
		status: "not-done",
		meta: {
			repo: "/repo",
			worktree: tmpdir(),
			branch: "lane-x",
			baseBranch: "main",
			baseSha: "base000",
		},
	} as unknown as LaneRow;
}

describe("LandProbeCache (r55 opt F1)", () => {
	test("first probe runs, an unchanged second inside the backstop does not, the backstop and a moved tip do", async () => {
		const cache = new LandProbeCache();
		const lane = probeLane();
		const { git, calls } = tipGit({
			"refs/heads/main^{commit}": "aaa",
			"refs/heads/lane-x^{commit}": "bbb",
		});
		const now = 1_000_000;
		expect(await cache.shouldProbe(git, "L-1", lane, "claim111", now)).toBe(true);
		expect(calls).toHaveLength(2);
		expect(await cache.shouldProbe(git, "L-1", lane, "claim111", now + 1000)).toBe(false);
		expect(await cache.shouldProbe(git, "L-1", lane, "claim111", now + LAND_PROBE_BACKSTOP_MS)).toBe(true);
		const moved = tipGit({
			"refs/heads/main^{commit}": "ccc",
			"refs/heads/lane-x^{commit}": "bbb",
		});
		expect(await cache.shouldProbe(moved.git, "L-1", lane, "claim111", now + LAND_PROBE_BACKSTOP_MS + 1000)).toBe(true);
	});

	test("an unreadable branch tip always probes", async () => {
		const cache = new LandProbeCache();
		const lane = probeLane();
		const { git } = tipGit({ "refs/heads/main^{commit}": "aaa" });
		expect(await cache.shouldProbe(git, "L-1", lane, "claim111", 1_000_000)).toBe(true);
		expect(await cache.shouldProbe(git, "L-1", lane, "claim111", 1_000_100)).toBe(true);
	});
});

describe("LandProbeCache.firstLandBlocked (r59 F6)", () => {
	test("the same sha blocking for the same reason tells once; a changed reason tells again", () => {
		const cache = new LandProbeCache();
		expect(cache.firstLandBlocked("L-1", "sha1", "check failed")).toBe(true);
		expect(cache.firstLandBlocked("L-1", "sha1", "check failed")).toBe(false);
		expect(cache.firstLandBlocked("L-1", "sha1", "merge conflict")).toBe(true);
		expect(cache.firstLandBlocked("L-1", "sha1", "merge conflict")).toBe(false);
		expect(cache.firstLandBlocked("L-1", "sha2", "check failed")).toBe(true);
		expect(cache.firstLandBlocked("L-2", "sha1", "check failed")).toBe(true);
	});

	test("a re-request of the same block is the same block: only the attempt/error count in the reason changed", () => {
		const cache = new LandProbeCache();
		const notFf2 =
			"main(132bd2babe66)가 레인 커밋보다 앞서 있어 ff 불가 — 2번째라 레인에 다시 맡기지 않았습니다. 직접 rebase하거나 `!reopen`·`폐기`로 정해 주세요.";
		const notFf3 = notFf2.replace("2번째", "3번째");
		expect(cache.firstLandBlocked("L-1", "sha1", notFf2)).toBe(true);
		expect(cache.firstLandBlocked("L-1", "sha1", notFf3)).toBe(false);
		expect(cache.firstLandBlocked("L-1", "sha1", "머지를 3번 끝내지 못함: boom")).toBe(true);
		expect(cache.firstLandBlocked("L-1", "sha1", "머지를 4번 끝내지 못함: boom")).toBe(false);
		expect(cache.firstLandBlocked("L-1", "sha1", "머지를 4번 끝내지 못함: other")).toBe(true);
	});

	test("the told set is pruned past 1000 entries, like the probe keys", () => {
		const cache = new LandProbeCache();
		for (let i = 0; i < 1001; i++) expect(cache.firstLandBlocked("L-1", `sha${i}`, "r")).toBe(true);
		// The 1002nd distinct triple clears the set first: the first triple is told again.
		expect(cache.firstLandBlocked("L-1", "sha1001", "r")).toBe(true);
		expect(cache.firstLandBlocked("L-1", "sha0", "r")).toBe(true);
	});
});

describe("claimCoveredByTip (r55 opt F1)", () => {
	/** `git diff --name-only` answers per `to` ref, with every call recorded. */
	function diffGit(byTo: Record<string, string>): {
		git: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
		diffs: string[];
	} {
		const diffs: string[] = [];
		const git = async (args: string[]) => {
			diffs.push(args.join(" "));
			return { code: 0, stdout: byTo[args[args.length - 1] ?? ""] ?? "", stderr: "" };
		};
		return { git, diffs };
	}

	test("the claim is the tip: one diff, covered", async () => {
		const { git, diffs } = diffGit({ sha1: "a.txt\nb.txt\n" });
		expect(await claimCoveredByTip(git, "/repo", "base", "sha1", "sha1")).toBe(true);
		expect(diffs).toHaveLength(1);
	});

	test("a different tip: two diffs, covered only when the tip carries the claim's files", async () => {
		const covered = diffGit({ sha1: "a.txt\n", tip9: "a.txt\nb.txt\n" });
		expect(await claimCoveredByTip(covered.git, "/repo", "base", "sha1", "tip9")).toBe(true);
		expect(covered.diffs).toHaveLength(2);
		const missed = diffGit({ sha1: "a.txt\n", tip9: "b.txt\n" });
		expect(await claimCoveredByTip(missed.git, "/repo", "base", "sha1", "tip9")).toBe(false);
	});

	test("an empty claim covers nothing", async () => {
		const { git, diffs } = diffGit({ sha1: "" });
		expect(await claimCoveredByTip(git, "/repo", "base", "sha1", "tip9")).toBe(false);
		expect(diffs).toHaveLength(1);
	});
});
