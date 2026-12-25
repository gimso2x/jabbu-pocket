import { describe, expect, test } from "bun:test";
import { git } from "./helpers/git-fixtures";
import { usePrLandWorld } from "./helpers/lane-pr-land-world";

describe("a remote lane branch that is ahead of the claim", () => {
	const { opened, land, poll, landOf, reasonOf, requireLane, commitIn, tempDir } = usePrLandWorld();

	test("the instruction in the reason gets the lane out: fetch, merge, claim again", async () => {
		const { fx, h, lane } = await opened({ requiredChecks: ["test"] });
		const other = tempDir("jabbu-judge-clone-");
		git(other, "clone", "-q", "-b", lane.branch, fx.bare, ".");
		commitIn(other, ["updated.txt"]);
		git(other, "push", "-q", "origin", `HEAD:refs/heads/${lane.branch}`);
		await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("blocked");

		h.manager.onOwnerMessage(requireLane(h, lane.name), "!reopen");
		await h.settle();
		const claimAgain = async () => {
			await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "HEAD", summary: "다시 완료" });
			await h.settle();
			await land(h, lane.name);
		};
		commitIn(lane.cwd, ["more.txt"]);
		await claimAgain();
		expect(landOf(h, lane.name)?.state).toBe("blocked");
		const reason = reasonOf(h, lane.name);
		expect(reason).toContain("비-ff");

		h.manager.onOwnerMessage(requireLane(h, lane.name), "!reopen");
		await h.settle();
		const commands = [...reason.matchAll(/`git ([^`]+)`/g)].map((match) => String(match[1]).split(" "));
		expect(commands).toEqual([
			["fetch", "origin", lane.branch],
			["merge", "FETCH_HEAD"],
		]);
		// The fixture's `origin` is a GitHub address: its local copy stands in for it.
		for (const [verb = "", ...rest] of commands)
			git(lane.cwd, verb, "-q", ...rest.map((word) => (word === "origin" ? fx.bare : word)));
		await claimAgain();
		expect(landOf(h, lane.name)?.state).toBe("pr-open");
		expect(git(fx.bare, "rev-parse", `refs/heads/${lane.branch}`)).toBe(git(lane.cwd, "rev-parse", "HEAD"));
		h.close();
	});
});
