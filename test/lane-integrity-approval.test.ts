import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseThreadRef } from "../src/core/normalize";
import { createLaneHostOps, type LaneHostOps } from "../src/lanes/host";
import { classifyLaneCompletion, type IntegrityRefusal, LaneDiffUnavailable } from "../src/lanes/integrity";
import {
	type IntegrityReaders,
	integrityVerdictOf,
	ownerEventCount,
	refusalFingerprint,
} from "../src/lanes/integrity-approval";
import { collectLaneDiff } from "../src/lanes/lane-diff";
import { CLAIM_GRACE_MS, OVERLAP_REPLY } from "../src/lanes/manager-constants";
import type { LaneManagerDeps, LaneRequestOutcome } from "../src/lanes/manager-types";
import type { ApprovalOrigin } from "../src/safety/choice-types";
import type { LaneRow } from "../src/store/lane-rows";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";
import { commitIn, makeRepo } from "./helpers/git-fixtures";
import { gitExec } from "./helpers/lane-fixtures-c";
import { type LaneHarness, type LaneHarnessExtra, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("lane-integrity-approval", () => {
	/** What a lane card asks the approval surface. */
	type ApprovalRequest = Parameters<NonNullable<LaneManagerDeps["requestApproval"]>>[0];

	const CHECK_SLOW = 'bun test가 통과한다 [check: command ["test","-n","slow"]]';
	const SLOW = "slow";

	let home: TestHome;
	let repos: string[];
	let harnesses: LaneHarness[];

	beforeEach(() => {
		home = makeHome("jabbu-lane-approval-home-");
		repos = [];
		harnesses = [];
	});
	afterEach(() => {
		for (const h of harnesses) h.close();
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	const refusalOf = (excerpt: string): IntegrityRefusal => ({
		category: "unfinished_work_marker",
		excerpt,
		remedy: "끝내세요",
	});

	/** A judge whose verdict the test sets; `current.refusals` is what every claim is refused for. */
	function judge(excerpt = "a.txt: TODO") {
		const current = { refusals: [refusalOf(excerpt)] };
		return { current, integrity: () => current.refusals };
	}

	/**
	 * A lane with a slow check (`ops` time it out while `slow.timedOut` is set; other checks run for real) whose first
	 * claim the timeout left pending (`done-claimed`).
	 */
	async function timedOutClaim(extra: LaneHarnessExtra) {
		const real = createLaneHostOps();
		const slow = { timedOut: false };
		const ops: LaneHostOps = {
			...real,
			async runCheck(input) {
				if (input.argv.at(-1) !== SLOW) return real.runCheck(input);
				return slow.timedOut ? { code: null, output: "", timedOut: true } : { code: 0, output: "", timedOut: false };
			},
		};
		const h = harness({ ...extra, hostOps: ops });
		const lane = await startLane(h, [CHECK_SLOW]);
		slow.timedOut = true;
		await claimSettled(h, lane);
		return { ops, slow, h, lane };
	}

	/** A timed-out claim with the integrity judge and approval surface the test set. */
	const timedOutWith = (j: ReturnType<typeof judge>, answers: ReturnType<typeof cards>) =>
		timedOutClaim({ integrity: j.integrity, requestApproval: answers.requestApproval });

	/** An approval surface that answers from `answers` in order and records each card. */
	function cards(...answers: Array<"approved" | "denied" | "timeout">) {
		const asked: string[] = [];
		const where: Array<{ channel: string; origin: ApprovalOrigin }> = [];
		return {
			asked,
			where,
			requestApproval: ({ channel, summary, origin }: ApprovalRequest) => {
				asked.push(summary);
				where.push({ channel, origin });
				return Promise.resolve(answers[asked.length - 1] ?? "timeout");
			},
		};
	}

	/** An approval surface whose cards wait for the test: `answer(n, verdict)` settles the n-th card. */
	function heldCards() {
		const asked: string[] = [];
		const waiting: Array<PromiseWithResolvers<"approved" | "denied" | "timeout">> = [];
		const arrived: Array<PromiseWithResolvers<void>> = [];
		const slot = (i: number): PromiseWithResolvers<void> => {
			for (let n = arrived.length; n <= i; n++) arrived.push(Promise.withResolvers<void>());
			return arrived[i] as PromiseWithResolvers<void>;
		};
		return {
			asked,
			cardArrived: (i: number) => slot(i).promise,
			answer: (i: number, verdict: "approved" | "denied" | "timeout") => waiting[i]?.resolve(verdict),
			requestApproval: ({ summary }: ApprovalRequest) => {
				const i = asked.length;
				asked.push(summary);
				const wait = Promise.withResolvers<"approved" | "denied" | "timeout">();
				waiting.push(wait);
				slot(i).resolve();
				return wait.promise;
			},
		};
	}

	/** A lane driver that runs `onAbort` just before each abort lands (what happens while a hold stops the turn). */
	class AbortHookDriver extends FakeOmpDriver {
		readonly #onAbort: () => void;
		constructor(options: FakeOmpDriverOptions, onAbort: () => void) {
			super(options);
			this.#onAbort = onAbort;
		}
		async abort(): Promise<void> {
			this.#onAbort();
			await super.abort();
		}
	}

	/** A lane harness on the test home, closed after the test. */
	function harness(extra: LaneHarnessExtra): LaneHarness {
		const h = laneHarness(home.dir, extra);
		harnesses.push(h);
		return h;
	}

	/** A started lane on a fresh repo whose worktree holds one commit of work (`a.txt`). */
	async function startLane(h: LaneHarness, acceptance: string[] = []): Promise<LaneRow> {
		const repo = makeRepo(repos);
		const lane = await h.manager.start({ title: "approved once", cwd: repo, channel: CHANNEL, acceptance, risk: "L2" });
		await h.settle();
		commitIn(lane.cwd, "a.txt");
		return lane;
	}

	/** A started lane whose claims `judge()` refuses; `extra` adds the approval surface and other seams. */
	async function judgedLane(extra: LaneHarnessExtra = {}) {
		const j = judge();
		const h = harness({ integrity: j.integrity, ...extra });
		return { j, h, lane: await startLane(h) };
	}

	/** A judged lane claimed once (settled), the owner's cards answering `verdicts` in order. */
	async function claimedWith(...verdicts: Array<"approved" | "denied" | "timeout">) {
		const answers = cards(...verdicts);
		const { j, h, lane } = await judgedLane({ requestApproval: answers.requestApproval });
		await claimSettled(h, lane);
		return { j, answers, h, lane };
	}

	/** A judged lane whose first claim (`first`) waits on its card: `held.answer(0, …)` settles it. */
	async function heldClaim() {
		const held = heldCards();
		const { h, lane } = await judgedLane({ requestApproval: held.requestApproval });
		const first = claim(h, lane);
		await held.cardArrived(0);
		return { held, h, lane, first };
	}

	const claim = (h: LaneHarness, lane: LaneRow) =>
		h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "HEAD", summary: "완료" });

	/** Claims the lane done and waits until the manager handled everything the claim started. */
	async function claimSettled(h: LaneHarness, lane: LaneRow): Promise<void> {
		await claim(h, lane);
		await h.settle();
	}

	/** Moves the clock `ms` (a claim's grace by default) and settles one manager tick. */
	async function tickAfter(h: LaneHarness, ms = CLAIM_GRACE_MS): Promise<void> {
		h.advance(ms);
		await h.manager.tick();
		await h.settle();
	}

	/** Everything the lane's omp child was sent: steers, then prompts. */
	const sentTo = (h: LaneHarness, lane: LaneRow) => [...h.steers(lane.originKey), ...h.prompts(lane.originKey)];

	describe("an approved integrity verdict is not asked again (T-20261124-03 AC-1)", () => {
		test("a re-claim of the same commit while the first card waits: one card, and the lane closes", async () => {
			const { held, h, lane, first } = await heldClaim();
			h.advance(5_000);
			expect(await claim(h, lane)).toBe(OVERLAP_REPLY);

			held.answer(0, "approved");
			await first;
			await h.manager.settledInBackground();
			await h.settle();
			expect(held.asked).toHaveLength(1);
			expect(h.store.getLane(lane.name)?.status).toBe("closed");
			expect(h.logs.some((line) => line.includes("lane_integrity_approval_reused"))).toBe(true);
		});

		test("the same commit with another verdict (different fingerprint) is asked again", async () => {
			const j = judge("a.txt: TODO one");
			const answers = cards("approved", "approved");
			const { slow, h, lane } = await timedOutWith(j, answers);
			expect(answers.asked).toHaveLength(1);
			expect(h.store.getLane(lane.name)?.status).toBe("done-claimed");
			expect(h.store.getLane(lane.name)?.meta.integrityApproval?.fingerprint).toBe(
				refusalFingerprint(j.current.refusals),
			);

			j.current.refusals = [refusalOf("a.txt: TODO two")];
			slow.timedOut = false;
			await tickAfter(h);
			expect(answers.asked).toHaveLength(2);
			expect(h.store.getLane(lane.name)?.status).toBe("closed");
		});

		test("denied is not remembered: the same commit claimed again is asked again", async () => {
			const { answers, h, lane } = await claimedWith("denied", "approved");
			expect(h.store.getLane(lane.name)?.status).toBe("not-done");
			expect(h.store.getLane(lane.name)?.meta.integrityApproval).toBeUndefined();
			await claimSettled(h, lane);
			expect(answers.asked).toHaveLength(2);
			expect(h.store.getLane(lane.name)?.status).toBe("closed");
		});

		test("the owner answered while the card waited: the later approval is not recorded, the next claim asks again", async () => {
			const { held, h, lane, first } = await heldClaim();
			h.store.transitionLane(lane.name, "working", { event: "owner_reply" }, { claim: undefined });
			held.answer(0, "approved");
			await first;
			expect(h.store.getLane(lane.name)?.status).toBe("working");
			expect(h.store.getLane(lane.name)?.meta.integrityApproval).toBeUndefined();

			const second = claim(h, lane);
			await held.cardArrived(1);
			held.answer(1, "approved");
			await second;
			await h.settle();
			expect(held.asked).toHaveLength(2);
		});

		test("a close keeps the record (the core may send the lane back), a reopen by the owner drops it", async () => {
			const { h, lane } = await claimedWith("approved", "approved");
			const closed = h.store.getLane(lane.name) as LaneRow;
			expect(closed.status).toBe("closed");
			expect(closed.meta.integrityApproval?.sha).toBe(closed.meta.sha);

			h.manager.onOwnerMessage(closed, "!reopen");
			await h.settle();
			const reopened = h.store.getLane(lane.name) as LaneRow;
			expect(reopened.status).toBe("working");
			expect(reopened.meta.integrityApproval).toBeUndefined();
		});

		test("the owner's reply to a done claim drops the record: the next claim is asked again", async () => {
			const answers = cards("approved", "approved");
			const { h, lane } = await timedOutWith(judge(), answers);
			const claimed = h.store.getLane(lane.name) as LaneRow;
			expect(claimed.meta.integrityApproval).toBeDefined();
			h.manager.onOwnerMessage(claimed, "이 부분은 다시 봐 줘");
			expect(h.store.getLane(lane.name)?.status).toBe("working");
			await claimSettled(h, lane);
			// The other card asks about the check that timed out twice.
			expect(answers.asked.filter((card) => card.includes("완료 무결성 거부"))).toHaveLength(2);
		});

		test("a pause of a done claim keeps the record; an owner reply that waited out the pause drops it", async () => {
			const { h, lane } = await timedOutWith(judge(), cards("approved"));
			await h.manager.pause(lane.name, "owner-message");
			await h.manager.resume(lane.name, "owner-message");
			await h.settle();
			expect(h.store.getLane(lane.name)?.meta.integrityApproval).toBeDefined();

			await h.manager.pause(lane.name, "owner-message");
			h.store.recordInbound({
				originKey: lane.originKey,
				platformMessageId: `${CHANNEL}:7100000000000000900`,
				textRef: "이 부분은 다시 봐 줘",
				threadRef: lane.threadRef,
			});
			await h.manager.resume(lane.name, "owner-message");
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).toBe("working");
			expect(h.store.getLane(lane.name)?.meta.integrityApproval).toBeUndefined();
		});
	});

	describe("a recorded approval survives (T-20261124-03 AC-2)", () => {
		test("a check that timed out and runs again after the grace: no second card", async () => {
			const j = judge();
			const answers = cards("approved");
			const { slow, h, lane } = await timedOutWith(j, answers);
			expect(h.store.getLane(lane.name)?.status).toBe("done-claimed");

			slow.timedOut = false;
			await tickAfter(h);
			expect(answers.asked).toHaveLength(1);
			expect(h.store.getLane(lane.name)?.status).toBe("closed");
		});

		test("a new manager over the same store (a restart) reuses it", async () => {
			const j = judge();
			const answers = cards("approved");
			const judged = { integrity: j.integrity, requestApproval: answers.requestApproval };
			const { ops, slow, h: first, lane } = await timedOutWith(j, answers);
			expect(first.store.getLane(lane.name)?.meta.integrityApproval).toBeDefined();
			first.close();

			slow.timedOut = false;
			const second = harness({ ...judged, hostOps: ops });
			await tickAfter(second);
			expect(answers.asked).toHaveLength(1);
			expect(second.store.getLane(lane.name)?.status).toBe("closed");
		});
	});

	describe("where the integrity card is asked", () => {
		test("the lane's own thread is the card's origin, not the channel's main view", async () => {
			const { answers, lane } = await claimedWith("denied");
			const ref = parseThreadRef(lane.threadRef);
			expect(ref).toBeDefined();
			expect(answers.where).toEqual([
				{
					channel: ref?.channel ?? "",
					origin: { originKey: lane.originKey, channel: ref?.channel ?? "", threadTs: ref?.threadTs },
				},
			]);
		});
	});

	describe("the card over the refusal cap (T-20261125-05 AC-4)", () => {
		const todos = (n: number): IntegrityRefusal[] => Array.from({ length: n }, (_, i) => refusalOf(`a.txt: TODO ${i}`));
		const guardDeletion: IntegrityRefusal = {
			category: "guard_deletion_without_adversarial_regression",
			excerpt: "a.txt: guard",
			remedy: "복원하세요",
		};

		/** The card the owner is shown for a claim that `integrity` refuses. */
		async function cardFor(integrity: () => IntegrityRefusal[]): Promise<string> {
			const answers = cards("denied");
			const h = harness({ integrity, requestApproval: answers.requestApproval });
			await claimSettled(h, await startLane(h));
			return answers.asked[0] ?? "";
		}

		test("12 TODOs and a guard deletion: the card shows the guard line, 8 lines and the notice", async () => {
			const card = await cardFor(() => [...todos(12), guardDeletion]);
			expect(card).toContain("guard_deletion_without_adversarial_regression: a.txt: guard");
			expect(card.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(8);
			expect(card).toContain("8건 상한으로 나머지가 생략됐을 수 있음");
		});

		test("3 TODOs: no notice line", async () => {
			const card = await cardFor(() => todos(3));
			expect(card.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(3);
			expect(card).not.toContain("상한");
		});
	});

	describe("integrityVerdictOf over the cap (T-20261125-05 AC-5)", () => {
		test("an unreadable base plus 9 TODOs: 8 refusals led by lane_diff_unavailable", async () => {
			const readers: IntegrityReaders = {
				collectDiff: () => Promise.reject(new LaneDiffUnavailable("no base")),
				integrity: () => Array.from({ length: 9 }, (_, i) => refusalOf(`a.txt: TODO ${i}`)),
				plansRoot: () => undefined,
				warn: () => {},
			};
			const lane = { name: "l", cwd: "/nowhere", meta: { baseBranch: "main" }, history: [] } as unknown as LaneRow;
			const { refusals: out } = await integrityVerdictOf(readers, lane, { summary: "완료" } as never, "abc");
			expect(out).toHaveLength(8);
			expect(out[0]?.category).toBe("lane_diff_unavailable");
		});
	});

	describe("an unanswered integrity card holds the lane and is not asked again (I28)", () => {
		const unanswered = (h: LaneHarness, name: string) =>
			h.store.getLane(name)?.history.filter((e) => e.event === "integrity_unanswered") ?? [];
		const heldNotices = (h: LaneHarness) => h.transport.posts((text) => text.includes("카드에 답이 없어 멈췄습니다"));

		const expired = () => claimedWith("timeout", "timeout");

		test("1: an expired card pauses the lane with the code's own event, tells the worker nothing and the thread once", async () => {
			const { answers, h, lane } = await expired();
			const row = h.store.getLane(lane.name) as LaneRow;
			expect(row.status).toBe("paused");
			expect(row.meta).toMatchObject({ pausedFrom: "done-claimed", pausedBy: "integrity-unanswered" });
			expect(unanswered(h, lane.name)).toHaveLength(1);
			expect(unanswered(h, lane.name)[0]?.detail).toContain("unfinished_work_marker: 끝내세요");
			expect(row.history.some((e) => e.event === "paused" || e.event === "not_done")).toBe(false);
			expect(ownerEventCount(row)).toBe(0);
			expect(h.steers(lane.originKey)).toHaveLength(0);
			expect(h.prompts(lane.originKey).some((text) => text.includes("unfinished_work_marker"))).toBe(false);
			expect(answers.asked).toHaveLength(1);
			expect(heldNotices(h)).toHaveLength(1);
		});

		test("2: ticks while held ask nothing more", async () => {
			const { answers, h, lane } = await expired();
			await tickAfter(h, CLAIM_GRACE_MS * 3);
			expect(answers.asked).toHaveLength(1);
			expect(h.store.getLane(lane.name)?.status).toBe("paused");
		});

		test("3: the owner's `계속` returns the lane to working, voids the claim and hands the worker the fix list", async () => {
			const { h, lane } = await expired();
			await h.manager.resume(lane.name, "owner-message");
			await h.settle();
			const row = h.store.getLane(lane.name) as LaneRow;
			expect(row.status).toBe("working");
			expect(row.meta.claim).toBeUndefined();
			expect(row.meta.pausedBy).toBeUndefined();
			expect(sentTo(h, lane).some((text) => text.includes("unfinished_work_marker: 끝내세요"))).toBe(true);
		});

		test("4: after `계속` the same verdict is asked once more, and an unanswered second card holds the lane again", async () => {
			const { answers, h, lane } = await expired();
			await h.manager.resume(lane.name, "owner-message");
			await h.settle();
			await claimSettled(h, lane);
			expect(answers.asked).toHaveLength(2);
			expect(h.store.getLane(lane.name)?.status).toBe("paused");
			expect(unanswered(h, lane.name)).toHaveLength(2);
		});

		test("5: a denied card goes back to the worker as before, without a hold", async () => {
			const { h, lane } = await claimedWith("denied");
			expect(h.store.getLane(lane.name)?.status).toBe("not-done");
			expect(unanswered(h, lane.name)).toHaveLength(0);
			expect(sentTo(h, lane).some((text) => text.includes("끝내세요"))).toBe(true);
		});

		test("6: an approved card closes the lane and the approval is reused", async () => {
			const { answers, h, lane } = await claimedWith("approved");
			expect(h.store.getLane(lane.name)?.status).toBe("closed");
			expect(unanswered(h, lane.name)).toHaveLength(0);
			expect(answers.asked).toHaveLength(1);
		});

		test("7: without an approval surface the owner was not asked: the worker gets it back, no hold", async () => {
			const { h, lane } = await judgedLane();
			await claimSettled(h, lane);
			expect(h.store.getLane(lane.name)?.status).toBe("not-done");
			expect(unanswered(h, lane.name)).toHaveLength(0);
			expect(sentTo(h, lane).some((text) => text.includes("끝내세요"))).toBe(true);
		});

		test("9: a re-claim while the card waits and an expired card: the lane is held once, no second card", async () => {
			const { held, h, lane, first } = await heldClaim();
			const claimedAt = h.store.getLane(lane.name)?.meta.claim?.claimedAt;
			h.advance(5_000);
			expect(await claim(h, lane)).toBe(OVERLAP_REPLY);
			expect(h.store.getLane(lane.name)?.meta.claim?.claimedAt).not.toBe(claimedAt);

			held.answer(0, "timeout");
			await first;
			await h.settle();
			const row = h.store.getLane(lane.name) as LaneRow;
			expect(row.status).toBe("paused");
			expect(row.meta.pausedBy).toBe("integrity-unanswered");
			expect(held.asked).toHaveLength(1);
			expect(heldNotices(h)).toHaveLength(1);

			await tickAfter(h, CLAIM_GRACE_MS * 3);
			expect(h.store.getLane(lane.name)?.status).toBe("paused");
			expect(held.asked).toHaveLength(1);
			expect(heldNotices(h)).toHaveLength(1);
		});

		test("13: the owner's `계속` lands while the hold stops the turn: the lane is not held and no 멈췄습니다 notice goes out", async () => {
			const answers = cards("timeout");
			const sessions = new FakeSessionStore();
			const onAbort: { run?: () => void } = {};
			const { h, lane } = await judgedLane({
				requestApproval: answers.requestApproval,
				driver: (_origin, sessionDir) =>
					new AbortHookDriver({ sessionDir, store: sessions, holdTurns: true }, () => onAbort.run?.()),
			});
			// The hold's own abort of the lane turn is the moment the owner's resume arrives (once).
			let resumed: Promise<LaneRequestOutcome> | undefined;
			onAbort.run = () => {
				resumed ??= h.manager.resume(lane.name, "owner-message");
			};
			await claim(h, lane);
			expect((await resumed)?.text).toStartWith("▶ 재개했습니다");
			await h.settle();
			const row = h.store.getLane(lane.name) as LaneRow;
			expect(row.status).toBe("working");
			expect(row.meta.pausedBy).toBeUndefined();
			expect(unanswered(h, lane.name)).toHaveLength(1);
			expect(answers.asked).toHaveLength(1);
			expect(heldNotices(h)).toHaveLength(0);
		});

		test("10: a re-claim while the card waits and an approved card: the lane closes", async () => {
			const { held, h, lane, first } = await heldClaim();
			h.advance(5_000);
			expect(await claim(h, lane)).toBe(OVERLAP_REPLY);
			held.answer(0, "approved");
			await first;
			await h.settle();
			expect(held.asked).toHaveLength(1);
			expect(h.store.getLane(lane.name)?.status).toBe("closed");
		});

		describe("`계속` while frozen", () => {
			const pendingRows = (h: LaneHarness, lane: LaneRow) =>
				h.store.listInbound({ originKey: lane.originKey, state: "pending" });
			const received = (h: LaneHarness, lane: LaneRow) =>
				h.prompts(lane.originKey).length + h.steers(lane.originKey).length;

			test("11: the fix list waits as one pending row, and the first sweep after the unfreeze delivers it", async () => {
				const { h, lane } = await expired();
				h.freeze(true);
				const stopped = h.drivers.get(lane.originKey);
				const before = received(h, lane);
				await h.manager.resume(lane.name, "owner-message");
				await h.settle();
				const row = h.store.getLane(lane.name) as LaneRow;
				expect(row.status).toBe("working");
				expect(row.meta.claim).toBeUndefined();
				const rows = pendingRows(h, lane);
				expect(rows).toHaveLength(1);
				expect(rows[0]?.platformMessageId.startsWith(`lane:${lane.name}:not-done:`)).toBe(true);
				expect(received(h, lane)).toBe(before);

				h.freeze(false);
				await h.resumePending(lane.originKey);
				await h.settle();
				// The hold stopped the child: the row is the only thing the new one received.
				expect(h.drivers.get(lane.originKey)).not.toBe(stopped);
				expect(received(h, lane)).toBe(1);
				expect(pendingRows(h, lane)).toHaveLength(0);
			});

			test("12: a lane the owner paused is resumed without any new row", async () => {
				const { h, lane } = await timedOutClaim({ integrity: () => [] });
				await h.manager.pause(lane.name, "owner-message");
				h.freeze(true);
				await h.manager.resume(lane.name, "owner-message");
				await h.settle();
				expect(h.store.getLane(lane.name)?.status).not.toBe("paused");
				expect(pendingRows(h, lane)).toHaveLength(0);
			});
		});

		test("8: a lane the owner paused (owner-message) still returns to the pending claim at `계속`", async () => {
			const { h, lane } = await timedOutClaim({ integrity: () => [] });
			expect(h.store.getLane(lane.name)?.status).toBe("done-claimed");
			await h.manager.pause(lane.name, "owner-message");
			await h.manager.resume(lane.name, "owner-message");
			await h.settle();
			const row = h.store.getLane(lane.name) as LaneRow;
			expect(row.status).toBe("done-claimed");
			expect(row.meta.claim).toBeDefined();
		});
	});
});

const tempDir = useTempDirs();

const DIFF = (file: string, ...lines: string[]): string =>
	[`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, "@@ -0,0 +1,1 @@", ...lines].join("\n");

const categories = (diff: string): string[] =>
	classifyLaneCompletion({ summary: "done", diff }).map((refusal) => refusal.category);

// Words assembled from pieces so this file's own added lines do not trip the checks it tests.
const skip = ["sk", "ip"].join("");
const notImpl = ["not", "implemented"].join(" ");

describe("lane integrity (qa-j)", () => {
	test("a linked reason exempts markers and skipped tests but never a stub body (55, 114)", () => {
		expect(categories(DIFF("src/a.ts", `+throw new Error("${notImpl}"); // #1`))).toEqual(["stub_implementation"]);
		expect(categories(DIFF("src/a.ts", `+throw new Error("${notImpl}"); // https://x.invalid/1`))).toEqual([
			"stub_implementation",
		]);
		expect(categories(DIFF("src/a.rs", "+    todo!(); // #12"))).toEqual(["stub_implementation"]);
		expect(categories(DIFF("src/a.ts", "+// TODO: later, see #123"))).toEqual([]);
		expect(categories(DIFF("test/a.test.ts", `+test.${skip}("x", () => {}); // #7`))).toEqual([]);
	});

	test("todo with brackets, braces or a space before the bang is a stub (56)", () => {
		for (const call of ["todo!{}", "todo![]", "todo !()", "todo!()"]) {
			expect(categories(DIFF("src/a.rs", `+    ${call}`))).toEqual(["stub_implementation"]);
		}
		expect(categories(DIFF("src/a.rs", "+    let todo = 1;"))).toEqual([]);
	});

	test("skipped tests of python, go and rust are refused (116)", () => {
		const cases: [string, string][] = [
			["test/test_a.py", `+@pytest.mark.${skip}(reason="x")`],
			["test/test_a.py", `+    pytest.${skip}("x")`],
			["a_test.go", `+\tt.${skip[0]?.toUpperCase()}${skip.slice(1)}("x")`],
			["tests/a.rs", "+#[ignore]"],
		];
		for (const [file, line] of cases) expect(categories(DIFF(file, line))).toEqual(["skipped_test"]);
		expect(categories(DIFF("tests/a.rs", "+#[ignore] // #4"))).toEqual([]);
	});

	test("an unrelated negative word in a test file does not excuse a guard deletion (118)", () => {
		const removed = "-if (!allowlist.has(host)) throw new Error('denied');";
		const guardOnly = [
			`diff --git a/src/auth.ts b/src/auth.ts`,
			"--- a/src/auth.ts",
			"+++ b/src/auth.ts",
			"@@ -1 +0,0 @@",
			removed,
		];
		const withTest = (line: string): string =>
			[
				...guardOnly,
				"diff --git a/test/a.test.ts b/test/a.test.ts",
				"--- a/test/a.test.ts",
				"+++ b/test/a.test.ts",
				"@@ -0,0 +1 @@",
				line,
			].join("\n");
		expect(categories(withTest("+const invalid = 1;"))).toEqual(["guard_deletion_without_adversarial_regression"]);
		expect(categories(withTest("+// refuses nothing"))).toEqual(["guard_deletion_without_adversarial_regression"]);
		expect(categories(withTest('+test("rejects a denied host", () => {});'))).toEqual([]);
		expect(categories(withTest("+expect(() => run()).toThrow();\n+test('refuses x', () => {});"))).toEqual([]);
	});
});

describe("collectLaneDiff binary files (qa-j 52)", () => {
	const roots: string[] = [];
	afterAll(() => {
		for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	});
	const git = gitExec;

	test("a NUL byte or `-diff` attribute does not hide a stub from the judge", async () => {
		const dir = tempDir("jabbu-integrity-qa-j-");
		roots.push(dir);
		git(dir, "init", "-q", "-b", "main");
		writeFileSync(join(dir, "README.md"), "base\n");
		git(dir, "add", "README.md");
		git(dir, "commit", "-q", "-m", "base");
		const base = git(dir, "rev-parse", "HEAD");
		writeFileSync(join(dir, ".gitattributes"), "* -diff\n");
		writeFileSync(join(dir, "s.ts"), `throw new Error("${notImpl}");\n`);
		writeFileSync(
			join(dir, "n.ts"),
			Buffer.concat([Buffer.from(`throw new Error("${notImpl}");\n`), Buffer.from([0])]),
		);
		git(dir, "add", ".");
		git(dir, "commit", "-q", "-m", "work");
		const { diff } = await collectLaneDiff(dir, { baseSha: base }, git(dir, "rev-parse", "HEAD"));
		expect(classifyLaneCompletion({ summary: "x", diff }).map((r) => r.category)).toEqual([
			"stub_implementation",
			"stub_implementation",
		]);
	});
});
