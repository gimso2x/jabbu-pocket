import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LaneLandRepoConfig } from "../src/config";
import type { LandResult } from "../src/lanes/land";
import { defaultPrTools, type PrTools } from "../src/lanes/pr";
import { ciNeedsOf } from "../src/lanes/pr-land-steps";
import { OWNER_PAUSE_HELD } from "../src/lanes/status";
import { checkLeaks } from "../src/release/leak-check";
import type { LaneLand } from "../src/store/lane-meta";
import { CHANNEL } from "./helpers/bot-home";
import { git as gitOf } from "./helpers/git-fixtures";
import { CHECK_A, cardPosts, countingLand, realLander } from "./helpers/lane-fixtures-a";
import type { LaneHarness, LaneHarnessExtra } from "./helpers/lane-harness";
import { useLandWorld } from "./helpers/lane-land-world";
import { usePrLandWorld } from "./helpers/lane-pr-land-world";
import { within } from "./helpers/within";

// The owner's `멈춰` and the bot freeze against a landing: before it begins, while it runs, after it ended.

/** Runs `once` before the first call of `gh pr <verb>` and lets it go on after. */
function beforeGh(tools: PrTools, verb: string, once: () => Promise<unknown>): PrTools {
	let done = false;
	return {
		...tools,
		gh: async (argv, options) => {
			if (!done && argv[0] === "pr" && argv[1] === verb) {
				done = true;
				await once();
			}
			return tools.gh(argv, options);
		},
	};
}

const landOfLane = (h: LaneHarness, name: string): LaneLand => {
	const land = h.store.getLane(name)?.meta.land;
	if (land === undefined) throw new Error(`${name} has no landing`);
	return land;
};

describe("`멈춰` against an owner's direct merge", () => {
	const {
		closedLane,
		harness,
		headOf,
		killedAfter,
		mergeId,
		ownerLand,
		recordingGit,
		repoWithOrigin,
		closeLane,
		shownNow,
		tick,
	} = useLandWorld();

	/** The real landing whose first git call `at` accepts waits for `gate`: `entered` resolves once it got there. */
	function heldAt(at: (args: string[]) => boolean) {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let held = false;
		const rec = recordingGit(async (args, run) => {
			if (!held && at(args)) {
				held = true;
				entered.resolve();
				await gate.promise;
			}
			return run();
		});
		return { ...rec, land: realLander(rec.git), arrived: () => within(entered.promise, 10_000, "the git call"), gate };
	}
	const isMerge = (args: string[]): boolean => args.includes("--ff-only");
	/** The landing reads whether the claim is in the base branch: nothing is moved yet. */
	const isLandedRead = (args: string[]): boolean => args.includes("--is-ancestor");

	const HELD_TEXT = expect.stringContaining("머지 예약을 거뒀습니다");

	/** A closed lane whose turn still writes its closing report, the owner's merge waiting for it. */
	async function reserved(extra: LaneHarnessExtra = {}) {
		let busy = true;
		const counted = countingLand();
		const world = await closedLane({ land: counted.land, laneBusy: () => busy, ...extra });
		expect((await ownerLand(world.h, world.lane.name)).handled).toBe(true);
		expect(world.h.store.getLane(world.lane.name)?.meta.land?.requestedBy).toBe("owner");
		return {
			...world,
			counted,
			idle: () => {
				busy = false;
			},
			landOf: () => world.h.store.getLane(world.lane.name)?.meta.land,
		};
	}

	test("before it begins: the reservation is withdrawn, the card asks again, and `머지해` merges once", async () => {
		const { h, lane, repo, bare, base, sha, counted, idle, landOf } = await reserved();
		const before = headOf(bare, `refs/heads/${base}`);

		const held = await h.manager.pause(lane.name, "owner-message");
		expect(held).toMatchObject({ handled: true, text: expect.stringContaining("머지 예약을 거뒀습니다") });
		expect(landOf()).toMatchObject({ state: "pending", autoLandHeld: OWNER_PAUSE_HELD });
		expect(landOf()?.requestedBy).toBeUndefined();
		expect(shownNow(h.transport, landOf()?.cardTs ?? "").components).toContain(mergeId(lane));

		idle();
		await tick(h);
		await tick(h);
		expect(counted.calls).toHaveLength(0);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(before);
		expect(cardPosts(h.transport, lane)).toHaveLength(1);

		expect((await ownerLand(h, lane.name)).handled).toBe(true);
		expect(counted.calls).toHaveLength(1);
		expect(landOf()?.state).toBe("landed");
		expect(headOf(repo, `refs/heads/${base}`)).toBe(sha);
	});

	test("while it merges: the answer says it is under way, and it ends", async () => {
		const git = heldAt(isMerge);
		const { h, lane, bare, base, sha } = await closedLane({ land: git.land });
		const landing = h.manager.requestLand(lane.name, "owner");
		await git.arrived();
		expect(await h.manager.pause(lane.name, "owner-message")).toEqual({
			handled: false,
			text: "머지가 이미 진행 중이라 보류하지 못했습니다.",
		});
		git.gate.resolve();
		await landing;
		await h.settle();
		expect(h.store.getLane(lane.name)?.meta.land?.state).toBe("landed");
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
	});

	test("while it only prepares: nothing is merged, the card asks again, and `머지해` merges once", async () => {
		const git = heldAt(isLandedRead);
		const { h, lane, repo, bare, base, sha } = await closedLane({ land: git.land });
		const before = headOf(bare, `refs/heads/${base}`);
		const landing = h.manager.requestLand(lane.name, "owner");
		await git.arrived();
		expect(await h.manager.pause(lane.name, "owner-message")).toMatchObject({ handled: true, text: HELD_TEXT });
		git.gate.resolve();
		expect((await landing).text).toContain("보류했습니다");
		await h.settle();
		await tick(h);
		const land = h.store.getLane(lane.name)?.meta.land;
		expect(land).toMatchObject({ state: "pending", autoLandHeld: OWNER_PAUSE_HELD });
		expect(land?.requestedBy).toBeUndefined();
		expect(land?.errors).toBeUndefined();
		expect(shownNow(h.transport, land?.cardTs ?? "").components).toContain(mergeId(lane));
		expect(git.count("--ff-only")).toBe(0);
		expect(headOf(repo, `refs/heads/${base}`)).toBe(before);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(before);

		expect((await ownerLand(h, lane.name)).handled).toBe(true);
		expect(h.store.getLane(lane.name)?.meta.land?.state).toBe("landed");
		expect(git.count("--ff-only")).toBe(1);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
	});

	test("held and asked for again before the run ends: merged once", async () => {
		const git = heldAt(isLandedRead);
		const { h, lane, bare, base, sha } = await closedLane({ land: git.land });
		const landing = h.manager.requestLand(lane.name, "owner");
		await git.arrived();
		expect((await h.manager.pause(lane.name, "owner-message")).handled).toBe(true);
		expect((await h.manager.requestLand(lane.name, "owner")).text).toContain("다시 걸었습니다");
		git.gate.resolve();
		await landing;
		await h.settle();
		await tick(h);
		expect(h.store.getLane(lane.name)?.meta.land?.state).toBe("landed");
		expect(git.count("--ff-only")).toBe(1);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
	});

	test("an auto-merge held, then the owner's `머지해`: the owner's request merges, once and pushed", async () => {
		const git = heldAt(isLandedRead);
		const { repo, bare, base } = repoWithOrigin();
		const h = harness({ land: git.land, autoLandPolicy: () => ({ repos: [repo], maxRisk: "L2" }) });
		const closing = closeLane(h, repo);
		await git.arrived();
		const lane = h.store.listLanes().find((row) => row.meta.land?.requestedBy === "auto");
		if (lane === undefined) throw new Error("no auto-merge is under way");
		expect((await h.manager.pause(lane.name, "owner-message")).handled).toBe(true);
		expect((await h.manager.requestLand(lane.name, "owner")).text).toContain("다시 걸었습니다");
		git.gate.resolve();
		const { sha } = await closing;
		expect(git.count("--ff-only")).toBe(0);
		expect(h.store.getLane(lane.name)?.meta.land).toMatchObject({ state: "pending", requestedBy: "owner" });
		await tick(h);
		expect(h.store.getLane(lane.name)?.meta.land?.state).toBe("landed");
		expect(git.count("--ff-only")).toBe(1);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
	});

	const ENDS: Record<string, () => LandResult> = {
		"not-ff": () => ({ state: "not-ff", reason: "앞서 있음" }),
		blocked: () => ({ state: "blocked", reason: "막힘" }),
		"with an error": () => {
			throw new Error("git is gone");
		},
	};
	for (const [ending, end] of Object.entries(ENDS)) {
		test(`held, then the run ends ${ending}: the lane keeps waiting for the owner`, async () => {
			const entered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const { h, lane } = await closedLane({
				land: async () => {
					entered.resolve();
					await gate.promise;
					return end();
				},
			});
			// The third error in a row is the one that blocks the lane.
			h.store.patchLane(lane.name, undefined, { land: { ...landOfLane(h, lane.name), errors: 2 } });
			const landing = h.manager.requestLand(lane.name, "owner");
			await within(entered.promise, 10_000, "the landing");
			expect((await h.manager.pause(lane.name, "owner-message")).handled).toBe(true);
			gate.resolve();
			await landing;
			await h.settle();
			const row = h.store.getLane(lane.name);
			expect(row?.status).toBe("closed");
			expect(row?.meta.land).toMatchObject({ state: "pending", autoLandHeld: OWNER_PAUSE_HELD });
			expect(row?.meta.land?.requestedBy).toBeUndefined();
			expect(shownNow(h.transport, row?.meta.land?.cardTs ?? "").components).toContain(mergeId(lane));
		});
	}

	test("the claim is in the base already and only push and cleanup are left: they do not run either", async () => {
		const git = heldAt(isLandedRead);
		const { h, lane, repo, bare, base, sha } = await closedLane({ land: git.land });
		const before = headOf(bare, `refs/heads/${base}`);
		gitOf(repo, "merge", "-q", "--ff-only", sha);
		const landing = h.manager.requestLand(lane.name, "owner");
		await git.arrived();
		expect((await h.manager.pause(lane.name, "owner-message")).handled).toBe(true);
		git.gate.resolve();
		await landing;
		await h.settle();
		expect(git.count("push")).toBe(0);
		expect(headOf(bare, `refs/heads/${base}`)).toBe(before);
		expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
		expect(h.store.getLane(lane.name)?.meta.land?.state).toBe("pending");
	});

	test("a landing queued behind another lane's of the same repository is held", async () => {
		const git = heldAt(isMerge);
		const { repo, bare, base } = repoWithOrigin();
		const h = harness({ land: git.land });
		const first = await closeLane(h, repo);
		const second = await closeLane(h, repo, {
			file: "b.txt",
			acceptance: ['b.txt가 있다 [check: command ["test","-f","b.txt"]]'],
		});
		const landing = h.manager.requestLand(first.lane.name, "owner");
		await git.arrived();
		const queued = h.manager.requestLand(second.lane.name, "owner");
		expect((await h.manager.pause(second.lane.name, "owner-message")).handled).toBe(true);
		git.gate.resolve();
		await Promise.all([landing, queued]);
		await h.settle();
		expect(h.store.getLane(first.lane.name)?.meta.land?.state).toBe("landed");
		expect(h.store.getLane(second.lane.name)).toMatchObject({ status: "closed", meta: { land: { state: "pending" } } });
		expect(headOf(bare, `refs/heads/${base}`)).toBe(first.sha);
	});

	for (const busy of [false, true]) {
		test(`held while the card still turns to \`머지 중\` (lane turn running: ${busy}): nothing starts, nor is it called reserved`, async () => {
			const counted = countingLand();
			const { h, lane } = await closedLane({ land: counted.land, laneBusy: () => busy });
			const landing = h.manager.requestLand(lane.name, "owner");
			const paused = await h.manager.pause(lane.name, "owner-message");
			expect(paused).toMatchObject({ handled: true, text: HELD_TEXT });
			expect((await landing).text).toContain("보류했습니다");
			await h.settle();
			expect(counted.calls).toHaveLength(0);
			const land = landOfLane(h, lane.name);
			expect(land.requestedBy).toBeUndefined();
			expect(shownNow(h.transport, land.cardTs ?? "").components).toContain(mergeId(lane));
		});
	}

	test("held before the landing run starts: no start is logged and no wiki note is drafted", async () => {
		const counted = countingLand();
		const drafted: string[] = [];
		const { h, lane } = await closedLane({
			land: counted.land,
			wikiNotes: {
				laneDraft: async (row) => void drafted.push(row.name),
				laneDropDraft: () => undefined,
				laneLanded: async () => undefined,
			},
		});
		// The run begins only after the card turned to `머지 중`: `멈춰` takes the request back before that.
		const landing = h.manager.requestLand(lane.name, "owner");
		expect(await h.manager.pause(lane.name, "owner-message")).toMatchObject({ handled: true, text: HELD_TEXT });
		expect((await landing).text).toContain("보류했습니다");
		await h.settle();
		expect(h.logs.filter((line) => line.includes("lane_land_started"))).toHaveLength(0);
		expect(drafted).toEqual([]);
		expect(counted.calls).toHaveLength(0);
		expect(shownNow(h.transport, landOfLane(h, lane.name).cardTs ?? "").components).toContain(mergeId(lane));
	});

	test("held while a first landing error is on its way: the owner is not told it is tried again", async () => {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let runs = 0;
		const { h, lane } = await closedLane({
			land: async () => {
				runs += 1;
				entered.resolve();
				await gate.promise;
				throw new Error("git is gone");
			},
		});
		const landing = h.manager.requestLand(lane.name, "owner");
		await within(entered.promise, 10_000, "the landing");
		expect((await h.manager.pause(lane.name, "owner-message")).handled).toBe(true);
		gate.resolve();
		const { text } = await landing;
		await h.settle();
		expect(text).toContain("보류했습니다");
		expect(text).not.toContain("다시 시도");
		expect(shownNow(h.transport, landOfLane(h, lane.name).cardTs ?? "").components).toContain(mergeId(lane));
		await tick(h);
		expect(runs).toBe(1);
		expect(landOfLane(h, lane.name).errors).toBeUndefined();
	});

	test("held while the wiki draft is collected: no git runs and the draft is dropped", async () => {
		const counted = countingLand();
		const dropped: string[] = [];
		let pause = async (): Promise<unknown> => undefined;
		const { h, lane } = await closedLane({
			land: counted.land,
			wikiNotes: {
				laneDraft: async () => void (await pause()),
				laneDropDraft: (row) => void dropped.push(row.name),
				laneLanded: async () => undefined,
			},
		});
		pause = () => h.manager.pause(lane.name, "owner-message");
		await ownerLand(h, lane.name);
		expect(counted.calls).toHaveLength(0);
		expect(dropped).toEqual([lane.name]);
		expect(landOfLane(h, lane.name)).toMatchObject({ state: "pending", autoLandHeld: OWNER_PAUSE_HELD });
	});

	test("cut off after the merge, before the landing ended: it is not taken back, and the next tick ends it", async () => {
		const { repo, bare, base } = repoWithOrigin();
		const cut = killedAfter("push", "push");
		const h = harness({ land: realLander(cut.git) });
		const { lane, sha } = await closeLane(h, repo);
		await h.manager.requestLand(lane.name, "owner").catch(() => undefined);
		await h.settle();
		const begun = h.store.getLane(lane.name)?.meta.land;
		expect(begun).toMatchObject({ state: "pending", requestedBy: "owner", preSha: expect.any(String) });

		expect((await h.manager.pause(lane.name, "owner-message")).text).toContain("이미 진행 중");
		expect(h.store.getLane(lane.name)?.meta.land?.requestedBy).toBe("owner");
		await tick(h);
		expect(h.store.getLane(lane.name)?.meta.land?.state).toBe("landed");
		expect(headOf(bare, `refs/heads/${base}`)).toBe(sha);
	});

	test("while an external PR is published: the answer stays that it is under way", async () => {
		const { repo } = repoWithOrigin();
		const answers: unknown[] = [];
		let pause = async (): Promise<unknown> => undefined;
		const h = harness({
			prTools: {
				git: defaultPrTools.git,
				gh: async () => {
					answers.push(await pause());
					return { code: 1, stdout: "", stderr: "gh is down" };
				},
			},
			requestApproval: async () => "approved",
		});
		const lane = await h.manager.start({
			title: "외부 PR",
			cwd: repo,
			channel: CHANNEL,
			acceptance: [CHECK_A],
			risk: "L2",
			externalPr: { repo: "up/proj", pushRemote: "origin" },
		});
		await h.settle();
		writeFileSync(join(lane.cwd, "a.txt"), "a\n");
		writeFileSync(join(lane.cwd, "pr-body.md"), "본문\n");
		gitOf(lane.cwd, "add", "--", "a.txt", "pr-body.md");
		gitOf(lane.cwd, "commit", "-q", "-m", "add a.txt");
		await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "HEAD", summary: "done" });
		await h.settle();
		pause = () => h.manager.pause(lane.name, "owner-message");
		await h.manager.requestPublish(lane.name);
		await h.settle();
		expect(answers[0]).toEqual({ handled: false, text: "머지가 이미 진행 중이라 보류하지 못했습니다." });
	});

	test("a publish whose end fails late leaves the lock of the publish after it alone", async () => {
		const { repo } = repoWithOrigin();
		const gate = Promise.withResolvers<void>();
		const failedTwice = Promise.withResolvers<void>();
		let asked = 0;
		const h = harness({
			prTools: {
				git: defaultPrTools.git,
				gh: async () => {
					asked += 1;
					if (asked > 1) await gate.promise;
					return { code: 1, stdout: "", stderr: "gh is down" };
				},
			},
			requestApproval: async () => "approved",
		});
		const lane = await h.manager.start({
			title: "외부 PR",
			cwd: repo,
			channel: CHANNEL,
			acceptance: [CHECK_A],
			risk: "L2",
			externalPr: { repo: "up/proj", pushRemote: "origin" },
		});
		await h.settle();
		writeFileSync(join(lane.cwd, "a.txt"), "a\n");
		writeFileSync(join(lane.cwd, "pr-body.md"), "본문\n");
		gitOf(lane.cwd, "add", "--", "a.txt", "pr-body.md");
		gitOf(lane.cwd, "commit", "-q", "-m", "add the work and its body");
		await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "HEAD", summary: "done" });
		await h.settle();
		// The first publish failed and let go; the second begins while the first still draws its card, and then the
		// first one's last row write throws: it records its failure again.
		let second: Promise<{ handled: boolean }> | undefined;
		let broken = false;
		let failures = 0;
		const edit = h.transport.editMessage.bind(h.transport);
		h.transport.editMessage = async (args) => {
			if (second === undefined && args.content?.includes("PR 게시 실패")) {
				second = h.manager.requestPublish(lane.name);
				await second;
				broken = true;
			}
			return edit(args);
		};
		const patchLane = h.store.patchLane.bind(h.store);
		h.store.patchLane = (name, entry, patch) => {
			if (broken && entry === undefined) {
				broken = false;
				throw new Error("database is locked");
			}
			const row = patchLane(name, entry, patch);
			if (entry?.event === "pr_failed") failures += 1;
			if (failures === 2) failedTwice.resolve();
			return row;
		};
		expect(await h.manager.requestPublish(lane.name)).toMatchObject({ handled: true });
		await within(failedTwice.promise, 10_000, "the second failure of the first publish");
		expect(await second).toMatchObject({ handled: true });
		expect(await h.manager.requestPublish(lane.name)).toMatchObject({ handled: false });
		expect(asked).toBe(2);
		gate.resolve();
		await h.settle();
	});

	test("after it ended: nothing is held", async () => {
		const { h, lane } = await closedLane();
		await ownerLand(h, lane.name);
		const ended = h.store.getLane(lane.name)?.meta.land;
		expect(ended?.state).toBe("landed");
		expect(await h.manager.pause(lane.name, "owner-message")).toEqual({
			handled: false,
			text: "이 레인은 이미 완료(closed)되어 멈출 턴이 없습니다.",
		});
		expect(h.store.getLane(lane.name)?.meta.land).toEqual(ended);
	});
});

describe("`멈춰` against a pull request landing", () => {
	const { closed, closeLane, commitIn, fixture, headOf, land, landOf, opened, poll, prHarness } = usePrLandWorld();

	test("while it waits for CI: green CI merges nothing, the PR stays open, and `머지해` merges it", async () => {
		const { fx, h, lane } = await opened();
		const base = headOf(fx.bare, "refs/heads/main");
		const held = await h.manager.pause(lane.name, "owner-message");
		expect(held).toMatchObject({ handled: true, text: expect.stringContaining("PR은 닫지 않고") });
		expect(landOf(h, lane.name)).toMatchObject({
			state: "pending",
			autoLandHeld: OWNER_PAUSE_HELD,
			prLand: { number: 1, step: "pr-created" },
		});
		fx.fake.setCi(lane.sha, "success");
		await poll(h);
		await poll(h);
		expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
		expect(fx.fake.prs.map((pr) => pr.state)).toEqual(["OPEN"]);
		expect(headOf(fx.bare, "refs/heads/main")).toBe(base);

		await land(h, lane.name);
		if (landOf(h, lane.name)?.state === "pr-open") await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("landed");
		expect(fx.fake.callsOf("gh", "merge")).toHaveLength(1);
		expect(fx.fake.callsOf("gh", "create")).toHaveLength(1);
		h.close();
	});

	test("a landing the owner took up again can be paused again", async () => {
		const { fx, h, lane } = await opened();
		await h.manager.pause(lane.name, "owner-message");
		await land(h, lane.name);
		expect(landOf(h, lane.name)?.state).toBe("pr-open");
		expect((await h.manager.pause(lane.name, "owner-message")).handled).toBe(true);
		fx.fake.setCi(lane.sha, "success");
		await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("pending");
		expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
		h.close();
	});

	test("before it begins: the reserved landing opens no PR", async () => {
		const fx = fixture();
		let busy = true;
		const h = prHarness(fx, { laneBusy: () => busy });
		const lane = await closeLane(h, fx.repo);
		await land(h, lane.name);
		expect((await h.manager.pause(lane.name, "owner-message")).text).toContain("머지 예약을 거뒀습니다");
		busy = false;
		await poll(h);
		expect(fx.fake.callsOf("gh", "create")).toHaveLength(0);
		expect(landOf(h, lane.name)).toMatchObject({ state: "pending" });
		h.close();
	});

	test("before the first request is recorded as a PR landing: no PR is opened, and none is claimed to be kept", async () => {
		const fx = fixture();
		const dropped: string[] = [];
		let pause = async (): Promise<unknown> => undefined;
		const h = prHarness(fx, {
			wikiNotes: {
				laneDraft: async () => void (await pause()),
				laneDropDraft: (row) => void dropped.push(row.name),
				laneLanded: async () => undefined,
			},
		});
		const lane = await closeLane(h, fx.repo);
		let answer: unknown;
		pause = async () => {
			answer = await h.manager.pause(lane.name, "owner-message");
		};
		const outcome = await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(answer).toMatchObject({ handled: true, text: expect.stringContaining("머지 예약을 거뒀습니다") });
		expect(outcome.text).not.toContain("만든 PR");
		expect(fx.fake.callsOf("gh", "create")).toHaveLength(0);
		expect(landOf(h, lane.name)).toMatchObject({ state: "pending", autoLandHeld: OWNER_PAUSE_HELD });
		h.close();
	});

	test("held before the PR exists, then the base conflict ends the run: no PR is claimed to be kept", async () => {
		const fx = fixture();
		let pause = async (): Promise<unknown> => undefined;
		const git: PrTools["git"] = async (argv, options) => {
			if (argv.includes("fetch")) await pause();
			return fx.fake.tools.git(argv, options);
		};
		const h = prHarness(fx, { prTools: { ...fx.fake.tools, git } });
		const lane = await closeLane(h, fx.repo);
		commitIn(fx.repo, ["elsewhere.txt"]);
		gitOf(fx.repo, "push", "-q", "origin", "main");
		pause = () => h.manager.pause(lane.name, "owner-message");
		const outcome = await h.manager.requestLand(lane.name, "owner");
		await h.settle();
		expect(outcome.text).toContain("보류했습니다");
		expect(outcome.text).not.toContain("만든 PR");
		expect(fx.fake.prs).toHaveLength(0);
		expect(landOf(h, lane.name)).toMatchObject({ state: "pending", autoLandHeld: OWNER_PAUSE_HELD });
		h.close();
	});

	test("while the PR is being opened: the PR is kept, green CI merges nothing", async () => {
		const fx = fixture();
		let pause = async (): Promise<unknown> => undefined;
		const h = prHarness(fx, { prTools: beforeGh(fx.fake.tools, "create", () => pause()) });
		const lane = await closeLane(h, fx.repo);
		pause = () => h.manager.pause(lane.name, "owner-message");
		await land(h, lane.name);
		expect(landOf(h, lane.name)).toMatchObject({ state: "pending", prLand: { number: 1 } });
		fx.fake.setCi(lane.sha, "success");
		await poll(h);
		expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
		expect(fx.fake.prs.map((pr) => pr.state)).toEqual(["OPEN"]);

		await land(h, lane.name);
		if (landOf(h, lane.name)?.state === "pr-open") await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("landed");
		expect(fx.fake.prs).toHaveLength(1);
		h.close();
	});

	test("before the PR exists: the answer says the PR is still opened and only the merge is held", async () => {
		const fx = fixture();
		let answer = "";
		let pause = async (): Promise<unknown> => undefined;
		const h = prHarness(fx, { prTools: beforeGh(fx.fake.tools, "list", () => pause()) });
		const lane = await closeLane(h, fx.repo);
		pause = async () => {
			answer = (await h.manager.pause(lane.name, "owner-message")).text;
		};
		await land(h, lane.name);
		expect(answer).toContain("이미 시작한 PR 올리기는 끝까지");
		expect(answer).not.toContain("거뒀습니다");
		fx.fake.setCi(lane.sha, "success");
		await poll(h);
		expect(fx.fake.prs.map((pr) => pr.state)).toEqual(["OPEN"]);
		h.close();
	});

	test("a held run that fails says it is held, not that it is tried again", async () => {
		const fx = fixture();
		let pause = async (): Promise<unknown> => undefined;
		const failing = beforeGh(fx.fake.tools, "list", async () => {
			await pause();
			throw new Error("gh is gone");
		});
		const h = prHarness(fx, { prTools: failing });
		const lane = await closeLane(h, fx.repo);
		pause = () => h.manager.pause(lane.name, "owner-message");
		const told = await h.manager.requestLand(lane.name, "owner");
		expect(told.text).toContain("머지를 보류했습니다");
		expect(told.text).not.toContain("다시 시도합니다");
		await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("pending");
		expect(fx.fake.prs).toHaveLength(0);
		await land(h, lane.name);
		expect(landOf(h, lane.name)?.state).toBe("pr-open");
		h.close();
	});

	test("`멈춰` then `머지해` while one CI read runs: the request is kept and green CI merges once", async () => {
		const fx = fixture();
		let during: (() => Promise<unknown>) | undefined;
		const answers: { handled: boolean; text: string }[] = [];
		const h = prHarness(fx, {
			prTools: {
				...fx.fake.tools,
				gh: async (argv, options) => {
					const now = argv[0] === "pr" && argv[1] === "view" ? during : undefined;
					if (now !== undefined) {
						during = undefined;
						await now();
					}
					return fx.fake.tools.gh(argv, options);
				},
			},
		});
		const lane = await closeLane(h, fx.repo);
		await land(h, lane.name);
		during = async () => {
			answers.push(await h.manager.pause(lane.name, "owner-message"));
			answers.push(await h.manager.requestLand(lane.name, "owner"));
			answers.push(await h.manager.requestLand(lane.name, "owner"));
		};
		await poll(h);
		expect(answers.map((answer) => answer.handled)).toEqual([true, true, false]);
		expect(answers[1]?.text).toContain("머지를 다시 걸었습니다");
		fx.fake.setCi(lane.sha, "success");
		await poll(h);
		if (landOf(h, lane.name)?.state === "pr-open") await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("landed");
		expect(fx.fake.callsOf("gh", "merge")).toHaveLength(1);
		h.close();
	});

	test("during the last checks before the merge: the hold is read again and nothing is merged", async () => {
		const fx = fixture();
		let pause: (() => Promise<unknown>) | undefined;
		const h = prHarness(fx, {
			prLandSeams: {
				gitleaks: fx.gitleaks,
				checkLeaks: async (input) => {
					const now = pause;
					pause = undefined;
					await now?.();
					return checkLeaks(input);
				},
			},
		});
		const lane = await closeLane(h, fx.repo);
		await land(h, lane.name);
		pause = () => h.manager.pause(lane.name, "owner-message");
		fx.fake.setCi(lane.sha, "success");
		await poll(h);
		expect(pause).toBeUndefined();
		expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
		expect(landOf(h, lane.name)).toMatchObject({ state: "pending", prLand: { step: "ci-green" } });
		await poll(h);
		expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
		h.close();
	});

	test("once the merge call is out: the answer says it is under way, and the landing ends", async () => {
		const fx = fixture();
		let answer: unknown;
		let pause = async (): Promise<unknown> => undefined;
		const h = prHarness(fx, { prTools: beforeGh(fx.fake.tools, "merge", () => pause()) });
		const lane = await closeLane(h, fx.repo);
		await land(h, lane.name);
		pause = async () => {
			answer = await h.manager.pause(lane.name, "owner-message");
		};
		fx.fake.setCi(lane.sha, "success");
		await poll(h);
		expect(answer).toEqual({ handled: false, text: "머지가 이미 진행 중이라 보류하지 못했습니다." });
		expect(landOf(h, lane.name)?.state).toBe("landed");
		expect((await h.manager.pause(lane.name, "owner-message")).handled).toBe(false);
		h.close();
	});

	test("without a pause green CI still merges by itself", async () => {
		const { fx, h, lane } = await closed();
		await land(h, lane.name);
		fx.fake.setCi(lane.sha, "success");
		await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("landed");
		h.close();
	});

	test("the required checks: a commit without ci.yml has none, a commit git cannot read is an error", async () => {
		const { fx, h, lane } = await closed();
		const config: LaneLandRepoConfig = { mode: "pr" };
		const run = {
			input: { config, repo: fx.repo, baseBranch: "main" },
			deps: { git: (args: string[]) => fx.fake.tools.git(args, { cwd: fx.repo, signal: AbortSignal.timeout(10_000) }) },
		};
		expect(await ciNeedsOf(run, lane.sha)).toEqual({ required: [], wholeCi: false });
		await expect(ciNeedsOf(run, "f".repeat(40))).rejects.toThrow("읽지 못했습니다");
		h.close();
	});
});

describe("a landing that has to go back to work while frozen", () => {
	const { closed, landOf, land, opened, poll, commitIn } = usePrLandWorld();
	const direct = useLandWorld();

	test("red CI: the lane stays closed with one notice, and the first check after the unfreeze steers it once", async () => {
		const { fx, h, lane } = await opened();
		// Not a bare "CI": the lane's first prompt carries random temp folder names, which can spell it.
		const prompts = () =>
			[...h.prompts(lane.originKey), ...h.steers(lane.originKey)].filter((p) => p.includes("CI 실패"));
		h.freeze(true);
		fx.fake.setCi(lane.sha, "failure");
		await poll(h);
		await poll(h);
		await poll(h);
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
		expect(landOf(h, lane.name)?.state).toBe("pr-open");
		expect(prompts()).toHaveLength(0);
		expect(h.transport.posts((text) => text.includes("🧊") && text.includes("동결"))).toHaveLength(1);

		h.freeze(false);
		await poll(h);
		expect(h.store.getLane(lane.name)?.status).toBe("working");
		await h.resumePending(lane.originKey);
		await h.settle();
		await poll(h);
		expect(prompts()).toHaveLength(1);
		expect(h.store.getLane(lane.name)?.history.filter((entry) => entry.event === "pr_land_rework")).toHaveLength(1);
		h.close();
	});

	test("the base moved ahead of the PR lane: held, then sent back once", async () => {
		const { fx, h, lane } = await closed();
		commitIn(fx.repo, ["elsewhere.txt"]);
		gitOf(fx.repo, "push", "-q", "origin", "main");
		h.freeze(true);
		await land(h, lane.name);
		await poll(h);
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
		const told = () =>
			[...h.prompts(lane.originKey), ...h.steers(lane.originKey)].filter((p) => p.includes("git merge origin/main"));
		expect(told()).toHaveLength(0);
		h.freeze(false);
		await poll(h);
		await poll(h);
		expect(h.store.getLane(lane.name)?.status).toBe("working");
		expect(told()).toHaveLength(1);
		expect(h.logs.filter((line) => line.includes("lane_land_held"))).toHaveLength(0);
		h.close();
	});

	test("not frozen: red CI sends the lane back at the first check, as before", async () => {
		const { fx, h, lane } = await opened();
		fx.fake.setCi(lane.sha, "failure");
		await poll(h);
		expect(h.store.getLane(lane.name)?.status).toBe("working");
		expect(h.transport.posts((text) => text.includes("🧊"))).toHaveLength(0);
		h.close();
	});

	test("a direct merge onto a moved base: held while frozen, one rebase steer after", async () => {
		const { h, lane, repo, sha, base } = await direct.closedLane();
		direct.conflictIn(repo);
		h.freeze(true);
		expect((await direct.ownerLand(h, lane.name)).text).toContain("동결");
		await direct.tick(h);
		await direct.tick(h);
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
		expect(direct.headOf(lane.cwd)).toBe(sha);
		expect(h.steers(lane.originKey)).toHaveLength(0);
		expect(h.transport.posts((text) => text.includes("🧊"))).toHaveLength(1);
		h.freeze(false);
		await direct.tick(h);
		await direct.tick(h);
		direct.expectSteered(h, lane, base);
	});
});
