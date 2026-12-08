// r66 F4: a host dropped from `dispatchHosts` is terminal, not a transient outage — the three call sites surface
// it once (a `progress not recorded` reply, a not-done verdict, an inconclusive review receipt) instead of
// retrying forever.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parseThreadRef } from "../src/core/normalize";
import { CLAIM_GRACE_MS } from "../src/lanes/manager-constants";
import { defaultGit } from "../src/lanes/verify";
import type { AutoLandPolicy } from "../src/tasks/auto-land-policy";
import { acceptanceItems } from "../src/tasks/docs";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { commitIn, makeRepo } from "./helpers/git-fixtures";
import { LANE_START, type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

const CHECK_A = 'a.txt가 있다 [check: command ["sh","-c","test -f a.txt"]]';
const REVIEW = { model: "test/reviewer", timeoutMs: 60_000 };
const GONE = "호스트 gone가 dispatchHosts에 없습니다";

let home: TestHome;
let repos: string[];

beforeEach(() => {
	home = makeHome("jabbu-lane-unknown-host-");
	repos = [];
});

afterEach(() => {
	home.remove();
	for (const repo of repos) removeRepoAndWorktrees(repo);
});

async function startLane(h: LaneHarness, repo: string) {
	const lane = await h.manager.start({
		title: "checked",
		cwd: repo,
		channel: CHANNEL,
		acceptance: [CHECK_A],
		risk: "L2",
	});
	await h.settle();
	return lane;
}

describe("a host dropped from dispatchHosts is terminal (r66 F4)", () => {
	test("progress: `progress not recorded` naming the missing host, not a tool error", async () => {
		const h = laneHarness(home.dir);
		const repo = makeRepo(repos);
		const lane = await startLane(h, repo);
		h.store.patchLane(lane.name, undefined, { host: "gone" });
		const text = await h.manager.progress(lane.originKey, "milestone");
		expect(text).toBe(`progress not recorded: ${GONE} — 호스트를 다시 등록하거나 레인을 로컬로 옮겨 주세요`);
		expect(h.store.getLane(lane.name)?.status).not.toBe("closed");
		h.close();
	});

	test("claim checks: not-done with the reason, once — never deferred for a retry", async () => {
		const h = laneHarness(home.dir, {
			remoteLane: { dispatchHosts: () => ({}), git: () => defaultGit },
		});
		const repo = makeRepo(repos);
		const lane = await startLane(h, repo);
		commitIn(lane.cwd, "a.txt");
		h.store.patchLane(lane.name, undefined, { host: "gone" });
		const text = await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "HEAD", summary: "a 추가" });
		await h.settle();
		expect(text).toContain("[not-done]");
		expect(text).toContain(GONE);
		const after = h.store.getLane(lane.name);
		expect(after?.status).toBe("not-done");
		expect(after?.history.some((entry) => entry.event === "host_gone")).toBe(true);
		expect(after?.history.some((entry) => entry.event === "checks_unavailable")).toBe(false);
		h.close();
	});

	test("claim verify: a host gone before the verdict is not-done, not deferred forever", async () => {
		const h = laneHarness(home.dir);
		const laneName = "verify-gone";
		h.store.insertLane({
			name: laneName,
			title: laneName,
			threadRef: `C:${laneName}`,
			originKey: `jabbu/work/${laneName}`,
			cwd: "/tmp/demo",
			sessionDir: join(home.dir, "sessions", `jabbu/work/${laneName}`, "e1"),
			meta: {
				startedAt: LANE_START,
				lastProgressAt: LANE_START,
				steerSeq: 0,
				laneId: "L-20261207-01",
				repo: "/tmp/demo",
				worktree: "/tmp/demo-worktree",
				branch: "lane/L-20261207-01",
				acceptance: acceptanceItems([CHECK_A]),
				host: "gone",
			},
		});
		h.store.transitionLane(
			laneName,
			"done-claimed",
			{ event: "claimed", detail: "done" },
			{
				claim: {
					repo: "/tmp/demo",
					commit: "a".repeat(40),
					summary: "done",
					claimedAt: LANE_START - CLAIM_GRACE_MS - 1000,
				},
			},
		);
		await h.manager.tick();
		await h.settle();
		const after = h.store.getLane(laneName);
		expect(after?.status).toBe("not-done");
		expect(after?.history.some((entry) => entry.event === "host_gone")).toBe(true);
		expect(after?.history.some((entry) => entry.event === "verify_unavailable")).toBe(false);
		h.close();
	});

	test("review: an inconclusive receipt with the reason, and the Outcome card is posted once", async () => {
		const repo = makeRepo(repos);
		let flipped = false;
		const policy: AutoLandPolicy = { repos: [repo], maxRisk: "L2", review: REVIEW };
		const h = laneHarness(home.dir, {
			autoLandPolicy: () => {
				if (!flipped) {
					flipped = true;
					for (const row of h.store.listLanes()) h.store.patchLane(row.name, undefined, { host: "gone" });
				}
				return policy;
			},
			reviewer: {
				ompBin: "/bin/omp-fake",
				systemPromptAppendix: "FLOORS",
				reviewsDir: join(home.dir, "reviews"),
				run: async () => {
					throw new Error("reviewer must not run for a host-gone lane");
				},
			},
		});
		const lane = await startLane(h, repo);
		commitIn(lane.cwd, "a.txt");
		expect(
			await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "HEAD", summary: "a.txt 추가" }),
		).toContain("검증 통과");
		await h.settle();
		const after = h.store.getLane(lane.name);
		expect(after?.meta.review).toMatchObject({ verdict: "inconclusive" });
		expect(after?.meta.review?.reason).toContain(GONE);
		const cards = h.transport
			.posts()
			.filter((post) => post.channelId === (parseThreadRef(lane.threadRef)?.threadTs ?? ""));
		expect(cards.length).toBeGreaterThan(0);
		expect(cards.some((post) => post.content?.includes("확인 불가"))).toBe(true);
		h.close();
	});
});
