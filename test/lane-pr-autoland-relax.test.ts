import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { laneLandBlockers } from "../src/lanes/land";
import { INCONCLUSIVE_APPROVED, INTEGRITY_APPROVED, OWNER_ACCEPTED, OWNER_PAUSE_HELD } from "../src/lanes/status";
import type { LaneMeta } from "../src/store/lane-meta";
import type { LaneRow } from "../src/store/lane-rows";
import type { AutoLandPolicy } from "../src/tasks/auto-land-policy";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { commitIn, makeRepo } from "./helpers/git-fixtures";
import { laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

const SHA = "a".repeat(40);
const BASE_POLICY: AutoLandPolicy = { repos: ["/tmp/repo"], maxRisk: "L3" };

function makeLane(meta: Partial<LaneMeta> = {}): LaneRow {
	return {
		name: "demo",
		title: "demo",
		threadRef: "ch:1",
		originKey: "jabbu/work/demo",
		cwd: "/tmp/repo",
		sessionDir: "/tmp/s",
		status: "closed",
		history: [],
		createdAt: 1,
		updatedAt: 1,
		meta: {
			startedAt: 1,
			lastProgressAt: 1,
			steerSeq: 0,
			sha: SHA,
			risk: "L2",
			checks: { head: SHA, results: [{ id: "AC-1", signal: "c", ok: true, detail: "ok" }] },
			...meta,
		},
	};
}

describe("laneLandBlockers prMode relaxation", () => {
	test("prMode relaxes INTEGRITY_APPROVED, INCONCLUSIVE_APPROVED, OWNER_ACCEPTED, and scope checks", () => {
		const integrity = makeLane({ land: { state: "pending", attempts: 0, autoLandHeld: INTEGRITY_APPROVED } });
		expect(laneLandBlockers(integrity, BASE_POLICY, true, false, undefined, true)).toEqual([]);
		expect(laneLandBlockers(integrity, BASE_POLICY, true, false, undefined, false)).toContain(
			`${INTEGRITY_APPROVED}으로 통과`,
		);

		const inconclusive = makeLane({
			checks: { head: SHA, results: [{ id: "AC-1", signal: "c", ok: false, inconclusive: true, detail: "inc" }] },
			land: { state: "pending", attempts: 0, autoLandHeld: INCONCLUSIVE_APPROVED },
		});
		expect(laneLandBlockers(inconclusive, BASE_POLICY, true, false, undefined, true)).toEqual([]);
		expect(laneLandBlockers(inconclusive, BASE_POLICY, true, false, undefined, false).length).toBeGreaterThan(0);

		const incWithFail = makeLane({
			checks: {
				head: SHA,
				results: [
					{ id: "AC-1", signal: "a", ok: false, detail: "fail" },
					{ id: "AC-2", signal: "b", ok: false, inconclusive: true, detail: "inc" },
				],
			},
			land: { state: "pending", attempts: 0, autoLandHeld: INCONCLUSIVE_APPROVED },
		});
		expect(laneLandBlockers(incWithFail, BASE_POLICY, true, false, undefined, true)).toEqual(["재실행 검사 실패 1/2"]);

		const ownerAccepted = makeLane({
			checks: { head: SHA, results: [{ id: "AC-1", signal: "c", ok: false, detail: "fail" }] },
			land: { state: "pending", attempts: 0, autoLandHeld: OWNER_ACCEPTED },
		});
		expect(laneLandBlockers(ownerAccepted, BASE_POLICY, true, false, undefined, true)).toEqual([]);
		expect(laneLandBlockers(ownerAccepted, BASE_POLICY, true, false, undefined, false).length).toBeGreaterThan(0);

		const noChecksAccepted = makeLane({
			checks: { head: SHA, results: [] },
			land: { state: "pending", attempts: 0, autoLandHeld: OWNER_ACCEPTED },
		});
		expect(laneLandBlockers(noChecksAccepted, BASE_POLICY, true, false, undefined, true)).toContain("재실행 검사 없음");

		const scopeViol = makeLane({ scopeViolations: ["extra.ts"] });
		expect(laneLandBlockers(scopeViol, BASE_POLICY, true, false, undefined, true)).toEqual([]);
		expect(laneLandBlockers(scopeViol, BASE_POLICY, true, false, undefined, false)).toContain("범위 밖 파일 1개");

		const scopeErr = makeLane({ scopeError: "git diff failed" });
		expect(laneLandBlockers(scopeErr, BASE_POLICY, true, false, undefined, true)).toEqual([]);
		expect(laneLandBlockers(scopeErr, BASE_POLICY, true, false, undefined, false)).toContain(
			"범위 검사 실패(git diff failed)",
		);
	});

	test("prMode keeps safety guards (OWNER_PAUSE_HELD, failed check, L4, review BLOCK, frozen, blocking leftovers)", () => {
		const paused = makeLane({ land: { state: "pending", attempts: 0, autoLandHeld: OWNER_PAUSE_HELD } });
		expect(laneLandBlockers(paused, BASE_POLICY, true, false, undefined, true)).toContain(OWNER_PAUSE_HELD);

		const failed = makeLane({ checks: { head: SHA, results: [{ id: "AC-1", signal: "c", ok: false, detail: "x" }] } });
		expect(laneLandBlockers(failed, BASE_POLICY, true, false, undefined, true)).toContain("재실행 검사 실패 1/1");

		const highRisk = makeLane({ risk: "L4" });
		expect(laneLandBlockers(highRisk, BASE_POLICY, true, false, undefined, true)).toContain("위험 L4 > L3");

		const reviewBlock = makeLane({
			review: { sha: SHA, verdict: "BLOCK", model: "m", at: 1, notes: "bad" },
		});
		const withReview: AutoLandPolicy = { ...BASE_POLICY, review: { model: "m", timeoutMs: 1000 } };
		expect(
			laneLandBlockers(reviewBlock, withReview, true, false, undefined, true).some((b) => b.startsWith("독립 리뷰")),
		).toBe(true);

		const leftover = makeLane({ leftovers: [{ text: "todo", blocking: true }] });
		expect(laneLandBlockers(leftover, BASE_POLICY, true, false, undefined, true)).toContain("막는 남은 일 1개");

		expect(laneLandBlockers(makeLane(), BASE_POLICY, true, true, undefined, true)).toContain("동결 중");
		expect(laneLandBlockers(makeLane(), BASE_POLICY, false, false, undefined, true)).toContain(
			"저장소가 taskAutoLand.repos 밖",
		);
	});
});

describe("LaneManager prMode autoland flow", () => {
	let home: TestHome;
	let repos: string[];

	beforeEach(() => {
		home = makeHome("jabbu-pr-relax-");
		repos = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	test("pr mode runs review and auto-lands despite scopeViolations; ff mode stops at ask card", async () => {
		const repo = makeRepo(repos, "jabbu-pr-relax-repo-");
		const sha = commitIn(repo, "a.txt", "hi", "work");

		for (const mode of ["pr", "ff"] as const) {
			let reviewCalls = 0;
			const h = laneHarness(home.dir, {
				autoLandPolicy: () => ({ repos: [repo], maxRisk: "L3", review: { model: "m", timeoutMs: 5000 } }),
				landMode: mode === "pr" ? async () => ({ config: { mode: "pr" as const } }) : undefined,
				reviewer: {
					ompBin: "omp",
					systemPromptAppendix: "",
					reviewsDir: join(home.dir, "reviews"),
					run: async () => {
						reviewCalls += 1;
						return {
							code: 0,
							stdout: ["ok", "CONFIDENCE: 0.95", "VERDICT: CLEAR"].join("\n"),
							stderr: "",
							timedOut: false,
						};
					},
				},
			});
			const laneName = `lane-${mode}`;
			h.store.insertLane({
				name: laneName,
				title: laneName,
				threadRef: `${CHANNEL}:${mode}`,
				originKey: `jabbu/work/${laneName}`,
				cwd: repo,
				sessionDir: `/tmp/s-${mode}`,
				meta: {
					startedAt: 1,
					lastProgressAt: 1,
					steerSeq: 0,
					repo,
					worktree: repo,
					branch: "main",
					baseBranch: "main",
					sha,
					risk: "L2",
					scopeViolations: ["outside.ts"],
					checks: { head: sha, results: [{ id: "AC-1", signal: "c", ok: true, detail: "ok" }] },
					land: { state: "pending", attempts: 0 },
				},
			});
			h.store.transitionLane(laneName, "done-claimed", { event: "done_claimed" });
			h.store.transitionLane(laneName, "closed", { event: "closed" });
			await h.manager.tick();
			await h.settle();
			if (mode === "pr") {
				expect(reviewCalls).toBe(1);
				expect(h.logs.some((l) => l.includes("lane_land_started"))).toBe(true);
			} else {
				expect(reviewCalls).toBe(0);
				expect(h.logs.some((l) => l.includes("lane_autoland_skipped"))).toBe(true);
			}
			h.close();
		}
	});
});
