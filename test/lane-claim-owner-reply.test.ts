import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { VerifyResult } from "../src/lanes/verify";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { commitIn, makeRepo } from "./helpers/git-fixtures";
import { type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { within } from "./helpers/within";

// An owner message in a lane's thread answers a pending claim (and the lane's question) only when it says something to
// the lane session or cuts it off: a command that merely asks or configures leaves both standing.

/** Commands that reach no lane session. */
const NOT_ANSWERS = ["!status", "!model x", "!followup", "!resume", "!home", "!usage"];
/** Messages the session hears, or that cut it off. */
const ANSWERS = ["이것도 고쳐 줘", "!statsu", "!status now", "!followup 더 해 줘", "!stop", "!new", "!resume abc123"];

describe("a lane's claim and question against owner commands", () => {
	let home: TestHome;
	let repos: string[];

	beforeEach(() => {
		home = makeHome("jabbu-claim-reply-home-");
		repos = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	/** A lane that claimed done and asked the owner something, its claim check held until `verdict` resolves. */
	async function claimed(title: string) {
		const verdict = Promise.withResolvers<VerifyResult>();
		const checking = Promise.withResolvers<void>();
		const h = laneHarness(home.dir, {
			verify: () => {
				checking.resolve();
				return verdict.promise;
			},
		});
		const lane = await h.manager.start({ title, cwd: makeRepo(repos), channel: CHANNEL });
		await h.settle();
		const sha = commitIn(lane.cwd, "a.txt");
		const settled = h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: sha, summary: "a.txt" });
		await within(checking.promise, 10_000, "the claim check");
		h.store.patchLane(lane.name, undefined, { ownerQuestion: { recommend: "A", askedAt: 1 } });
		const rowOf = () => h.store.getLane(lane.name);
		const pass = async () => {
			verdict.resolve({ ok: true, sha });
			await settled;
			await h.settle();
		};
		return { h, lane, rowOf, pass };
	}

	const say = (h: LaneHarness, name: string, text: string) => {
		const row = h.store.getLane(name);
		if (row !== undefined) h.manager.onOwnerMessage(row, text);
	};

	test("commands that say nothing to the session keep the claim and the question, and the check closes the lane", async () => {
		const { h, lane, rowOf, pass } = await claimed("asks-only");
		for (const text of NOT_ANSWERS) {
			say(h, lane.name, text);
			expect({ text, status: rowOf()?.status }).toEqual({ text, status: "done-claimed" });
			expect(rowOf()?.meta.claim?.summary).toBe("a.txt");
			expect(rowOf()?.meta.ownerQuestion?.recommend).toBe("A");
		}
		await pass();
		expect(rowOf()?.status).toBe("closed");
		h.close();
	});

	test("words, and commands the session hears or that cut it off, answer: back to working", async () => {
		const { h, lane, rowOf, pass } = await claimed("answers");
		for (const text of ANSWERS) {
			if (rowOf()?.status === "working") h.store.transitionLane(lane.name, "done-claimed", { event: "claimed" }, {});
			h.store.patchLane(lane.name, undefined, { ownerQuestion: { recommend: "A", askedAt: 1 } });
			say(h, lane.name, text);
			expect({ text, status: rowOf()?.status }).toEqual({ text, status: "working" });
			expect(rowOf()?.meta.ownerQuestion).toBeUndefined();
		}
		await pass();
		h.close();
	});

	test("only `!status` held under a pause: `계속` gives the claim back", async () => {
		const { h, lane, rowOf, pass } = await claimed("held-status");
		await h.manager.pause(lane.name, "owner-message");
		await h.settle();
		h.store.recordInbound({
			originKey: lane.originKey,
			platformMessageId: `${CHANNEL}:7100000000000000960`,
			textRef: "!status",
			threadRef: lane.threadRef,
		});
		await h.manager.resume(lane.name, "owner-message");
		expect(rowOf()?.status).toBe("done-claimed");
		expect(rowOf()?.meta.claim?.summary).toBe("a.txt");
		await pass();
		h.close();
	});
});
