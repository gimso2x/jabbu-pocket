import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { CLAIM_GRACE_MS } from "../src/lanes/manager-constants";
import type { LaneRow } from "../src/store/lane-rows";
import { CHANNEL } from "./helpers/bot-home";
import { commitIn, git } from "./helpers/git-fixtures";
import { CHECK_A, requireLane } from "./helpers/lane-fixtures-a";
import type { LaneHarness, LaneHarnessExtra } from "./helpers/lane-harness";
import { useLandWorld } from "./helpers/lane-land-world";

// A database written by a release that still judged a finished lane's diff (and could hold the lane on an unanswered
// card, or record the owner's approval) opens as it is, and its lanes go on by the claim's own verdict.
describe("lanes stored by a release with the completion integrity check", () => {
	const world = useLandWorld();
	const APPROVAL = { sha: "a".repeat(40), fingerprint: "f", at: 1, evidence: { e: 2 } };

	/** Rewrites the stored row as the older release left it, in raw JSON, and opens the database again. */
	async function storedLane(
		status: LaneRow["status"],
		meta: Record<string, unknown>,
		extra: (repo: string) => LaneHarnessExtra = () => ({}),
	) {
		const { repo, bare } = world.repoWithOrigin();
		const before = world.harness();
		const lane = await world.startLandLane(before, repo);
		const base = git(repo, "rev-parse", "HEAD");
		// Work nobody reads as unfinished any more: it only has to be committed and pass its check.
		const sha = commitIn(lane.cwd, "a.txt");
		const claim = { repo: lane.cwd, commit: sha, summary: "a.txt 추가", claimedAt: 1 };
		const row = requireLane(before, lane.name);
		const history = [
			...row.history,
			{ at: 1, event: "claim", detail: claim.summary },
			{ at: 2, event: "integrity_unanswered", detail: "unfinished_work_marker: 끝내세요" },
		];
		before.store.close();
		const db = new Database(join(world.home.dir, "jabbu.db"));
		db.run("UPDATE lanes SET status = ?, meta = ?, history = ? WHERE name = ?", [
			status,
			JSON.stringify({ ...row.meta, claim, lastClaimedAt: 1, ...meta }),
			JSON.stringify(history),
			lane.name,
		]);
		db.close();
		return { h: world.harness(extra(repo)), lane, sha, base, bare };
	}

	async function tickAfterGrace(h: LaneHarness): Promise<void> {
		h.advance(CLAIM_GRACE_MS);
		await h.manager.tick();
		await h.manager.settledInBackground();
		await h.settle();
	}

	const HELD = { pausedFrom: "done-claimed", pausedAt: 2, pausedBy: "integrity-unanswered" };

	test("held on an unanswered card: it stays paused until `계속`, then the claim is verified, closed and landed", async () => {
		const { h, lane, sha, bare } = await storedLane("paused", { ...HELD, integrityApproval: APPROVAL });
		await tickAfterGrace(h);
		expect(requireLane(h, lane.name).status).toBe("paused");

		expect((await h.manager.resume(lane.name, "owner-message")).text).toContain("재개했습니다");
		await h.settle();
		const resumed = requireLane(h, lane.name);
		expect(resumed.status).toBe("done-claimed");
		expect(resumed.meta.claim?.commit).toBe(sha);
		expect(resumed.meta.pausedBy).toBeUndefined();

		await tickAfterGrace(h);
		const closed = requireLane(h, lane.name);
		expect(closed).toMatchObject({ status: "closed", meta: { sha, land: { state: "pending" } } });
		expect(closed.meta.checks?.results.map((check) => check.ok)).toEqual([true]);
		expect(closed.meta.land?.autoLandHeld).toBeUndefined();

		await world.ownerLand(h, lane.name);
		expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
		expect(git(bare, "rev-parse", "main")).toBe(sha);
	});

	test("held on an unanswered card: an owner message that waited answers the claim, so `계속` returns it to work", async () => {
		const { h, lane } = await storedLane("paused", HELD);
		h.store.recordInbound({
			originKey: lane.originKey,
			platformMessageId: `${CHANNEL}:7100000000000000901`,
			textRef: "하나 더 고쳐 주세요",
			threadRef: lane.threadRef,
		});
		await h.manager.resume(lane.name, "owner-message");
		await h.settle();
		const row = requireLane(h, lane.name);
		expect(row.status).toBe("working");
		expect(row.meta.claim).toBeUndefined();
		expect(h.prompts(lane.originKey).some((text) => text.includes("하나 더 고쳐 주세요"))).toBe(true);
	});

	test("waiting on a card the restart cut off: the tick closes it without asking anything", async () => {
		const asked: string[] = [];
		const requestApproval = async ({ summary }: { summary: string }) => {
			asked.push(summary);
			return "timeout" as const;
		};
		const { h, lane, sha } = await storedLane("done-claimed", { integrityApproval: APPROVAL }, () => ({
			requestApproval,
		}));
		await tickAfterGrace(h);
		expect(requireLane(h, lane.name)).toMatchObject({ status: "closed", meta: { sha } });
		expect(asked).toEqual([]);
	});

	test("waiting with a check that fails: back to the worker, as for any claim", async () => {
		const { h, lane } = await storedLane("done-claimed", {
			acceptance: [{ id: "AC-1", text: CHECK_A.replaceAll("a.txt", "missing.txt") }],
		});
		await tickAfterGrace(h);
		const row = requireLane(h, lane.name);
		expect(row.status).toBe("not-done");
		expect(row.history.at(-1)?.detail).toContain("check AC-1 실패");
	});

	test("closed by the owner's approval and not merged yet: never merged unasked, `머지` lands it", async () => {
		const { h, lane, sha, base, bare } = await storedLane(
			"closed",
			{ land: { state: "pending", attempts: 0, autoLandHeld: "무결성 승인" }, integrityApproval: APPROVAL },
			(repo) => ({ autoLandPolicy: () => ({ repos: [repo], maxRisk: "L2" }) }),
		);
		const passed = { id: "AC-1", signal: "t", ok: true, detail: "exit 0" };
		h.store.patchLane(lane.name, undefined, { sha, checks: { head: sha, results: [passed] } });
		await tickAfterGrace(h);
		expect(git(bare, "rev-parse", "main")).toBe(base);
		expect(JSON.stringify(h.transport.posts())).toContain("자동 머지 안 함: 무결성 승인으로 통과");
		expect(requireLane(h, lane.name).meta.land?.autoLandHeld).toBe("무결성 승인");

		await world.ownerLand(h, lane.name);
		expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
		expect(git(bare, "rev-parse", "main")).toBe(sha);
	});
});
