import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "./helpers/git-fixtures";
import type { LaneHarness } from "./helpers/lane-harness";
import { type Closed, type Fixture, usePrLandWorld } from "./helpers/lane-pr-land-world";

// The files a merge changes on the base branch as it is now, judged right before an auto-merge, over real git.

const CI = ".github/workflows/ci.yml";
const PR_YML = "on: [push, pull_request]\njobs:\n  test:\n    runs-on: x\n";

/** `sha`'s required check passed in the `pull_request` run of `ci.yml`. */
function passOnPullRequest(fx: Fixture, sha: string): void {
	fx.fake.ci.set(sha, [{ name: "test", status: "completed", conclusion: "success", suite: 1 }]);
	fx.fake.workflows.set(sha, [
		{ id: 1, suite: 1, path: CI, event: "pull_request", status: "completed", conclusion: "success" },
	]);
}

describe("an auto-merge whose merged result changes a protected file the claim did not name", () => {
	const { fixture, pushMain, prHarness, startLane, land, poll, landOf, reasonOf, requireLane } = usePrLandWorld();
	const NOTES = `${Array.from({ length: 20 }, (_, line) => `line ${line}`).join("\n")}\n`;

	/** The base branch on the remote renames `notes.txt` to `to`. */
	function renameNotes(fx: Fixture, to: string): void {
		git(fx.repo, "mv", "notes.txt", to);
		git(fx.repo, "commit", "-q", "-m", `rename to ${to}`);
		git(fx.repo, "push", "-q", "origin", "main");
	}

	/** Runs a lane that edits `notes.txt` up to its green PR; `onBase` moves the base before the claim or once the PR is open. */
	async function greenPr(when: "before the claim" | "after the PR opened", onBase: (fx: Fixture) => void) {
		const fx = fixture({ requiredChecks: ["test"] });
		pushMain(fx, { [CI]: PR_YML, "notes.txt": NOTES });
		const h = prHarness(fx, { autoLandPolicy: () => ({ repos: [fx.repo], maxRisk: "L2" }) });
		const lane = await startLane(h, fx.repo);
		if (when === "before the claim") onBase(fx);
		writeFileSync(join(lane.cwd, "a.txt"), "a\n");
		const sha = await lane.claim(["notes.txt", "a.txt"], `${NOTES}the lane's line\n`);
		expect(landOf(h, lane.name)).toMatchObject({ state: "pr-open", requestedBy: "auto" });
		if (when === "after the PR opened") onBase(fx);
		passOnPullRequest(fx, sha);
		await poll(h);
		return { fx, h, lane, merges: () => fx.fake.callsOf("gh", "merge").length };
	}

	const landed = (h: LaneHarness, lane: Closed) => landOf(h, lane.name)?.state === "landed";

	for (const when of ["before the claim", "after the PR opened"] as const) {
		test(`the base renamed the lane's file into a protected one ${when}: held with the file named, the owner's 머지 goes on`, async () => {
			const { fx, h, lane, merges } = await greenPr(when, (at) => renameNotes(at, "AGENTS.md"));
			expect(requireLane(h, lane.name).meta.risk).toBe("L2");
			expect(merges()).toBe(0);
			expect(landOf(h, lane.name)?.state).toBe("blocked");
			expect(reasonOf(h, lane.name)).toContain("자동 머지 보류");
			expect(reasonOf(h, lane.name)).toContain("L3");
			expect(reasonOf(h, lane.name)).toContain("AGENTS.md");
			expect(fx.fake.prs[0]?.state).toBe("OPEN");

			await land(h, lane.name);
			await poll(h);
			expect(merges()).toBe(1);
			expect(landed(h, lane)).toBe(true);
			expect(git(fx.bare, "show", "main:AGENTS.md")).toContain("the lane's line");
			h.close();
		});

		test(`the base only changed a protected file itself ${when}: merged as before`, async () => {
			const { h, lane, merges } = await greenPr(when, (at) => pushMain(at, { "AGENTS.md": "someone else's rule\n" }));
			expect(merges()).toBe(1);
			expect(landed(h, lane)).toBe(true);
			h.close();
		});

		test(`the base renamed the lane's file to an ordinary one ${when}: merged as before`, async () => {
			const { fx, h, lane, merges } = await greenPr(when, (at) => renameNotes(at, "journal.txt"));
			expect(merges()).toBe(1);
			expect(landed(h, lane)).toBe(true);
			expect(git(fx.bare, "show", "main:journal.txt")).toContain("the lane's line");
			h.close();
		});
	}

	test("the owner asked for the merge: nothing stops it", async () => {
		const fx = fixture({ requiredChecks: ["test"] });
		pushMain(fx, { [CI]: PR_YML, "notes.txt": NOTES });
		const h = prHarness(fx);
		const lane = await startLane(h, fx.repo);
		writeFileSync(join(lane.cwd, "a.txt"), "a\n");
		const sha = await lane.claim(["notes.txt", "a.txt"], `${NOTES}the lane's line\n`);
		renameNotes(fx, "AGENTS.md");
		await land(h, lane.name);
		passOnPullRequest(fx, sha);
		await poll(h);
		expect(landed(h, lane)).toBe(true);
		h.close();
	});
});
