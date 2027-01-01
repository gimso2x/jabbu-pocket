import { describe, expect, test } from "bun:test";
import { PR_LAND_POLL_MS } from "../src/lanes/pr-land-steps";
import type { LaneHarness } from "./helpers/lane-harness";
import { type Fixture, usePrLandWorld } from "./helpers/lane-pr-land-world";

// GitHub may still show a pull request at its older commit right after the branch was pushed. The landing waits for
// the pushed commit instead of opening a second PR, counting an error or holding the landing.

describe("lane-pr-land: the PR has not shown the pushed commit yet", () => {
	const { closed, fixture, prHarness, startLane, land, poll, landOf, reasonOf, headOf, ghCalls } = usePrLandWorld();

	/** This repository's own open PR of the lane branch, still shown at the commit before the push. */
	function ownPr(fx: Fixture, head: string, over: Partial<Fixture["fake"]["prs"][number]> = {}): string {
		const before = headOf(fx.bare, "refs/heads/main");
		fx.fake.prs.push({
			number: 7,
			url: "https://github.com/acme/widgets/pull/7",
			head,
			base: "main",
			title: "t",
			body: "b",
			state: "OPEN",
			headSha: before,
			...over,
		});
		return before;
	}

	const creates = (fx: Fixture) => fx.fake.callsOf("gh", "pr", "create");
	const noFailure = (h: LaneHarness, name: string) => {
		const at = landOf(h, name);
		expect(at?.errors ?? 0).toBe(0);
		expect(at?.prLand?.readFails ?? 0).toBe(0);
		expect(at?.state).not.toBe("blocked");
	};

	test("AC-6 the open PR still shows the commit before: no new PR and no error, then the landing goes on with that PR", async () => {
		const { fx, h, lane } = await closed();
		fx.fake.shownHead = ownPr(fx, lane.branch);
		await land(h, lane.name);
		expect(creates(fx)).toHaveLength(0);
		noFailure(h, lane.name);
		await poll(h);
		expect(creates(fx)).toHaveLength(0);
		noFailure(h, lane.name);

		fx.fake.shownHead = undefined;
		await poll(h);
		expect(landOf(h, lane.name)).toMatchObject({ state: "pr-open", prLand: { number: 7, pushedSha: lane.sha } });
		expect(creates(fx)).toHaveLength(0);
		expect(reasonOf(h, lane.name)).toBe("");
		h.close();
	});

	const merges = (fx: Fixture) => fx.fake.callsOf("gh", "pr", "merge");

	test("AC-7 the PR appears between the list and the create: `already exists` is a wait, and the next poll goes on with it", async () => {
		const { fx, h, lane } = await closed();
		fx.fake.onCreate = () => {
			fx.fake.onCreate = undefined;
			ownPr(fx, lane.branch);
		};
		await land(h, lane.name);
		expect(creates(fx)).toHaveLength(1);
		noFailure(h, lane.name);

		await poll(h);
		expect(landOf(h, lane.name)).toMatchObject({ state: "pr-open", prLand: { number: 7 } });
		expect(landOf(h, lane.name)?.prLand?.headWaitSince).toBeUndefined();
		expect(creates(fx)).toHaveLength(1);
		noFailure(h, lane.name);
		h.close();
	});

	/** A lane its red CI sent back that pushed a fix to the same PR; the PR still shows `shown` (default: the red commit). */
	async function pushedAgain(shown?: string) {
		const fx = fixture();
		const h = prHarness(fx);
		const lane = await startLane(h, fx.repo);
		const red = await lane.claim(["a.txt"]);
		await land(h, lane.name);
		fx.fake.setCi(red, "failure", ["test"]);
		await poll(h);
		const fixed = await lane.claim(["b.txt"]);
		fx.fake.setCi(fixed, "success", ["test"]);
		fx.fake.shownHead = shown ?? red;
		await land(h, lane.name);
		await poll(h);
		return { fx, h, lane, red, fixed };
	}

	test("AC-7 a kept PR still shows the red commit after the fix was pushed: no hold and no merge until it shows the fix", async () => {
		const { fx, h, lane, fixed } = await pushedAgain();
		expect(landOf(h, lane.name)?.state).toBe("pr-open");
		noFailure(h, lane.name);
		expect(merges(fx)).toHaveLength(0);

		fx.fake.shownHead = undefined;
		await poll(h);
		await poll(h);
		await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("landed");
		expect(merges(fx)).toHaveLength(1);
		expect(merges(fx)[0]?.argv).toContain(fixed);
		expect(creates(fx)).toHaveLength(1);
		h.close();
	});

	test("AC-7 a head this landing never pushed or saw is held at once", async () => {
		const { fx, h, lane } = await pushedAgain("f".repeat(40));
		expect(landOf(h, lane.name)?.state).toBe("blocked");
		expect(reasonOf(h, lane.name)).toContain("PR head가 바뀜(ffffffffffff)");
		expect(merges(fx)).toHaveLength(0);
		h.close();
	});

	/** The landing's hold names the commit it expected and what it saw. */
	function expectHeld(h: LaneHarness, name: string, expected: string, seen: string): void {
		expect(landOf(h, name)?.state).toBe("blocked");
		expect(reasonOf(h, name)).toStartWith("보류: ");
		expect(reasonOf(h, name)).toContain(expected.slice(0, 12));
		expect(reasonOf(h, name)).toContain(seen);
	}

	test("AC-8 the commit never shows: held after 3 minutes counted across a restart, no new PR; the owner's request counts anew", async () => {
		const { fx, h, lane } = await closed();
		const before = ownPr(fx, lane.branch);
		fx.fake.shownHead = before;
		await land(h, lane.name);
		await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("pending");
		h.close();

		// The daemon starts again two polls later: the start of the wait is the saved one.
		const again = prHarness(fx);
		again.advance(PR_LAND_POLL_MS + 1);
		await poll(again);
		expect(landOf(again, lane.name)?.state).toBe("pending");
		await poll(again);
		expectHeld(again, lane.name, lane.sha, before.slice(0, 12));
		const asked = ghCalls(fx).length;
		await poll(again);
		expect(ghCalls(fx)).toHaveLength(asked);

		await land(again, lane.name);
		expect(landOf(again, lane.name)?.state).toBe("pending");
		await poll(again);
		await poll(again);
		expect(landOf(again, lane.name)?.state).toBe("pending");
		await poll(again);
		expectHeld(again, lane.name, lane.sha, before.slice(0, 12));
		expect(creates(fx)).toHaveLength(0);
		expect(fx.fake.prs).toHaveLength(1);
		again.close();
	});

	test("AC-7 a second fix still knows the first red commit: the PR showing it again is a wait, not a hold", async () => {
		const { fx, h, lane, red, fixed } = await pushedAgain();
		fx.fake.shownHead = undefined;
		fx.fake.setCi(fixed, "failure", ["lint", "test"]);
		await poll(h);
		await poll(h);
		const again = await lane.claim(["c.txt"]);
		fx.fake.shownHead = red;
		await land(h, lane.name);
		await poll(h);
		expect(landOf(h, lane.name)).toMatchObject({ state: "pr-open", prLand: { pushedSha: again } });
		noFailure(h, lane.name);
		expect(merges(fx)).toHaveLength(0);
		h.close();
	});

	test("AC-8 the open PR is gone when the wait is over: held, and no new PR is opened", async () => {
		const { fx, h, lane } = await closed();
		fx.fake.shownHead = ownPr(fx, lane.branch);
		await land(h, lane.name);
		await poll(h);
		await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("pending");
		for (const pr of fx.fake.prs) pr.state = "CLOSED";
		await poll(h);
		expectHeld(h, lane.name, lane.sha, "이어 쓸 열린 PR을 보지 못함");
		expect(creates(fx)).toHaveLength(0);
		h.close();
	});

	test("AC-8 a kept PR that never shows the fix is held too, and the owner's request counts anew", async () => {
		const { fx, h, lane, red, fixed } = await pushedAgain();
		await poll(h);
		await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("pr-open");
		await poll(h);
		expectHeld(h, lane.name, fixed, red.slice(0, 12));

		await land(h, lane.name);
		expect(landOf(h, lane.name)?.state).toBe("pr-open");
		await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("pr-open");
		expect(merges(fx)).toHaveLength(0);
		expect(creates(fx)).toHaveLength(1);
		h.close();
	});

	test("AC-8 `already exists` with no PR to go on with: held after 3 minutes, saying no PR was seen", async () => {
		const { fx, h, lane } = await closed();
		// An own draft PR: GitHub refuses a second one, and the landing does not take a draft over.
		ownPr(fx, lane.branch, { draft: true });
		await land(h, lane.name);
		for (let polls = 0; polls < 3; polls++) {
			expect(landOf(h, lane.name)?.state).toBe("pending");
			await poll(h);
		}
		expectHeld(h, lane.name, lane.sha, "이어 쓸 열린 PR을 보지 못함");
		expect(fx.fake.prs).toHaveLength(1);
		h.close();
	});
});
