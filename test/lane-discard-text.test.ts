import { describe, expect, test } from "bun:test";
import { git } from "./helpers/git-fixtures";
import { requireLane } from "./helpers/lane-fixtures-a";
import { useLandWorld } from "./helpers/lane-land-world";

describe("discard wording", () => {
	const { closedLane, shownNow } = useLandWorld();

	test("the reply and the card say the commit stays as an object until git gc, which is what git does", async () => {
		const { repo, h, lane, sha } = await closedLane();
		const outcome = await h.manager.discard(lane.name);
		await h.settle();
		const card = shownNow(h.transport, requireLane(h, lane.name).meta.land?.cardTs ?? "").text;
		for (const text of [outcome.text, card]) {
			expect(text).not.toContain("reflog");
			expect(text).toContain("git gc가 정리하기 전까지 객체로 남");
		}
		expect(git(repo, "log", "-g", "--all", "--format=%H")).not.toContain(sha);
		expect(git(repo, "cat-file", "-t", sha)).toBe("commit");
		git(repo, "gc", "-q", "--prune=now");
		expect(() => git(repo, "cat-file", "-e", sha)).toThrow();
	});
});
