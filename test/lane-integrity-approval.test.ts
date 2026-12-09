import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type IntegrityRefusal, LaneDiffUnavailable } from "../src/lanes/integrity";
import {
	type IntegrityReaders,
	integrityRefusalsOf,
	ownerEventCount,
	refusalFingerprint,
} from "../src/lanes/integrity-approval";
import { CLAIM_GRACE_MS, OVERLAP_REPLY } from "../src/lanes/manager-constants";
import type { LaneRequestOutcome } from "../src/lanes/manager-types";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "../src/omp/fake-driver";
import type { LaneRow } from "../src/store/lane-rows";
import { createTaskHostOps, type TaskHostOps } from "../src/tasks/host";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { git, makeRepo } from "./helpers/git-fixtures";
import { type LaneHarness, type LaneHarnessExtra, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

const CHECK_SLOW = 'bun test가 통과한다 [check: command ["sh","-c","exit 0 # slow"]]';
const SLOW = "exit 0 # slow";

let home: TestHome;
let repos: string[];

beforeEach(() => {
	home = makeHome("jabbu-lane-approval-home-");
	repos = [];
});
afterEach(() => {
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

/** Host ops whose slow check times out while `slow.timedOut` is set; others run for real. */
function slowOps() {
	const real = createTaskHostOps();
	const slow = { timedOut: false };
	const ops: TaskHostOps = {
		...real,
		async runCheck(input) {
			if (input.argv.at(-1) !== SLOW) return real.runCheck(input);
			return slow.timedOut ? { code: null, output: "", timedOut: true } : { code: 0, output: "", timedOut: false };
		},
	};
	return { ops, slow };
}

/** An approval surface that answers from `answers` in order and records each card. */
function cards(...answers: Array<"approved" | "denied" | "timeout">) {
	const asked: string[] = [];
	return {
		asked,
		approvals: {
			request: (_channel: string, summary: string) => {
				asked.push(summary);
				return Promise.resolve(answers[asked.length - 1] ?? "timeout");
			},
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
		approvals: {
			request: (_channel: string, summary: string) => {
				const i = asked.length;
				asked.push(summary);
				const wait = Promise.withResolvers<"approved" | "denied" | "timeout">();
				waiting.push(wait);
				slot(i).resolve();
				return wait.promise;
			},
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

function commitIn(worktree: string, ...files: string[]): string {
	for (const file of files) writeFileSync(join(worktree, file), `${file} ${Math.random()}\n`);
	git(worktree, "add", "--", ...files);
	git(worktree, "commit", "-q", "-m", `add ${files.join(" ")}`);
	return git(worktree, "rev-parse", "HEAD");
}

async function startLane(h: LaneHarness, acceptance: string[] = []): Promise<LaneRow> {
	const repo = makeRepo(repos);
	const lane = await h.manager.start({ title: "approved once", cwd: repo, channel: CHANNEL, acceptance, risk: "L2" });
	await h.settle();
	return lane;
}

const claim = (h: LaneHarness, lane: LaneRow) =>
	h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "HEAD", summary: "완료" });
const harness = (extra: LaneHarnessExtra) => laneHarness(home.dir, extra);

describe("an approved integrity verdict is not asked again (T-20261124-03 AC-1)", () => {
	test("a re-claim of the same commit while the first card waits: one card, and the lane closes", async () => {
		const j = judge();
		const held = heldCards();
		const h = harness({ integrity: j.integrity, approvals: held.approvals });
		const lane = await startLane(h);
		commitIn(lane.cwd, "a.txt");
		const first = claim(h, lane);
		await held.cardArrived(0);
		h.advance(5_000);
		expect(await claim(h, lane)).toBe(OVERLAP_REPLY);

		held.answer(0, "approved");
		await first;
		await h.manager.settledInBackground();
		await h.settle();
		expect(held.asked).toHaveLength(1);
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
		expect(h.logs.some((line) => line.includes("lane_integrity_approval_reused"))).toBe(true);
		h.close();
	});

	test("the same commit with another verdict (different fingerprint) is asked again", async () => {
		const j = judge("a.txt: TODO one");
		const slow = slowOps();
		const answers = cards("approved", "approved");
		const h = harness({ integrity: j.integrity, approvals: answers.approvals, hostOps: slow.ops });
		const lane = await startLane(h, [CHECK_SLOW]);
		commitIn(lane.cwd, "a.txt");
		slow.slow.timedOut = true;
		await claim(h, lane);
		await h.settle();
		expect(answers.asked).toHaveLength(1);
		expect(h.store.getLane(lane.name)?.status).toBe("done-claimed");
		expect(h.store.getLane(lane.name)?.meta.integrityApproval?.fingerprint).toBe(
			refusalFingerprint(j.current.refusals),
		);

		j.current.refusals = [refusalOf("a.txt: TODO two")];
		slow.slow.timedOut = false;
		h.advance(CLAIM_GRACE_MS);
		await h.manager.tick();
		await h.settle();
		expect(answers.asked).toHaveLength(2);
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
		h.close();
	});

	test("denied is not remembered: the same commit claimed again is asked again", async () => {
		const j = judge();
		const answers = cards("denied", "approved");
		const h = harness({ integrity: j.integrity, approvals: answers.approvals });
		const lane = await startLane(h);
		commitIn(lane.cwd, "a.txt");
		await claim(h, lane);
		await h.settle();
		expect(h.store.getLane(lane.name)?.status).toBe("not-done");
		expect(h.store.getLane(lane.name)?.meta.integrityApproval).toBeUndefined();
		await claim(h, lane);
		await h.settle();
		expect(answers.asked).toHaveLength(2);
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
		h.close();
	});

	test("the owner answered while the card waited: the later approval is not recorded, the next claim asks again", async () => {
		const j = judge();
		const held = heldCards();
		const h = harness({ integrity: j.integrity, approvals: held.approvals });
		const lane = await startLane(h);
		commitIn(lane.cwd, "a.txt");
		const first = claim(h, lane);
		await held.cardArrived(0);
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
		h.close();
	});

	test("a close and a reopen both drop the record: the next close of the lane asks again", async () => {
		const j = judge();
		const answers = cards("approved", "approved");
		const h = harness({ integrity: j.integrity, approvals: answers.approvals });
		const lane = await startLane(h);
		commitIn(lane.cwd, "a.txt");
		await claim(h, lane);
		await h.settle();
		const closed = h.store.getLane(lane.name) as LaneRow;
		expect(closed.status).toBe("closed");
		expect(closed.meta.integrityApproval).toBeUndefined();

		h.store.patchLane(lane.name, undefined, {
			integrityApproval: { sha: closed.meta.sha ?? "", fingerprint: refusalFingerprint(j.current.refusals), at: 1 },
		});
		h.manager.onOwnerMessage(closed, "!reopen");
		await h.settle();
		const reopened = h.store.getLane(lane.name) as LaneRow;
		expect(reopened.status).toBe("working");
		expect(reopened.meta.integrityApproval).toBeUndefined();
		h.close();
	});
});

describe("a recorded approval survives (T-20261124-03 AC-2)", () => {
	test("a check that timed out and runs again after the grace: no second card", async () => {
		const j = judge();
		const slow = slowOps();
		const answers = cards("approved");
		const h = harness({ integrity: j.integrity, approvals: answers.approvals, hostOps: slow.ops });
		const lane = await startLane(h, [CHECK_SLOW]);
		commitIn(lane.cwd, "a.txt");
		slow.slow.timedOut = true;
		await claim(h, lane);
		await h.settle();
		expect(h.store.getLane(lane.name)?.status).toBe("done-claimed");

		slow.slow.timedOut = false;
		h.advance(CLAIM_GRACE_MS);
		await h.manager.tick();
		await h.settle();
		expect(answers.asked).toHaveLength(1);
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
		h.close();
	});

	test("a new manager over the same store (a restart) reuses it", async () => {
		const j = judge();
		const slow = slowOps();
		const answers = cards("approved");
		const first = harness({ integrity: j.integrity, approvals: answers.approvals, hostOps: slow.ops });
		const lane = await startLane(first, [CHECK_SLOW]);
		commitIn(lane.cwd, "a.txt");
		slow.slow.timedOut = true;
		await claim(first, lane);
		await first.settle();
		expect(first.store.getLane(lane.name)?.meta.integrityApproval).toBeDefined();
		first.close();

		slow.slow.timedOut = false;
		const second = harness({ integrity: j.integrity, approvals: answers.approvals, hostOps: slow.ops });
		second.advance(CLAIM_GRACE_MS);
		await second.manager.tick();
		await second.settle();
		expect(answers.asked).toHaveLength(1);
		expect(second.store.getLane(lane.name)?.status).toBe("closed");
		second.close();
	});
});

describe("the card over the refusal cap (T-20261125-05 AC-4)", () => {
	const todos = (n: number): IntegrityRefusal[] => Array.from({ length: n }, (_, i) => refusalOf(`a.txt: TODO ${i}`));
	const guardDeletion: IntegrityRefusal = {
		category: "guard_deletion_without_adversarial_regression",
		excerpt: "a.txt: guard",
		remedy: "복원하세요",
	};

	test("12 TODOs and a guard deletion: the card shows the guard line, 8 lines and the notice", async () => {
		const answers = cards("denied");
		const h = harness({ integrity: () => [...todos(12), guardDeletion], approvals: answers.approvals });
		const lane = await startLane(h);
		commitIn(lane.cwd, "a.txt");
		await claim(h, lane);
		await h.settle();
		const card = answers.asked[0] ?? "";
		expect(card).toContain("guard_deletion_without_adversarial_regression: a.txt: guard");
		expect(card.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(8);
		expect(card).toContain("8건 상한으로 나머지가 생략됐을 수 있음");
		h.close();
	});

	test("3 TODOs: no notice line", async () => {
		const answers = cards("denied");
		const h = harness({ integrity: () => todos(3), approvals: answers.approvals });
		const lane = await startLane(h);
		commitIn(lane.cwd, "a.txt");
		await claim(h, lane);
		await h.settle();
		const card = answers.asked[0] ?? "";
		expect(card.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(3);
		expect(card).not.toContain("상한");
		h.close();
	});
});

describe("integrityRefusalsOf over the cap (T-20261125-05 AC-5)", () => {
	test("an unreadable base plus 9 TODOs: 8 refusals led by lane_diff_unavailable", async () => {
		const readers: IntegrityReaders = {
			collectDiff: () => Promise.reject(new LaneDiffUnavailable("no base")),
			integrity: () => Array.from({ length: 9 }, (_, i) => refusalOf(`a.txt: TODO ${i}`)),
			plansRoot: () => undefined,
			warn: () => {},
		};
		const lane = { name: "l", cwd: "/nowhere", meta: { baseBranch: "main" }, history: [] } as unknown as LaneRow;
		const out = await integrityRefusalsOf(readers, lane, { summary: "완료" } as never, "abc");
		expect(out).toHaveLength(8);
		expect(out[0]?.category).toBe("lane_diff_unavailable");
	});
});

describe("an unanswered integrity card holds the lane and is not asked again (I28)", () => {
	const unanswered = (h: LaneHarness, name: string) =>
		h.store.getLane(name)?.history.filter((e) => e.event === "integrity_unanswered") ?? [];
	const heldNotices = (h: LaneHarness) => h.transport.posts((text) => text.includes("카드에 답이 없어 멈췄습니다"));

	async function expired() {
		const j = judge();
		const answers = cards("timeout", "timeout");
		const h = harness({ integrity: j.integrity, approvals: answers.approvals });
		const lane = await startLane(h);
		commitIn(lane.cwd, "a.txt");
		await claim(h, lane);
		await h.settle();
		return { j, answers, h, lane };
	}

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
		h.close();
	});

	test("2: ticks while held ask nothing more", async () => {
		const { answers, h, lane } = await expired();
		h.advance(CLAIM_GRACE_MS * 3);
		await h.manager.tick();
		await h.settle();
		expect(answers.asked).toHaveLength(1);
		expect(h.store.getLane(lane.name)?.status).toBe("paused");
		h.close();
	});

	test("3: the owner's `계속` returns the lane to working, voids the claim and hands the worker the fix list", async () => {
		const { h, lane } = await expired();
		await h.manager.resume(lane.name, "owner-message");
		await h.settle();
		const row = h.store.getLane(lane.name) as LaneRow;
		expect(row.status).toBe("working");
		expect(row.meta.claim).toBeUndefined();
		expect(row.meta.pausedBy).toBeUndefined();
		const sent = [...h.steers(lane.originKey), ...h.prompts(lane.originKey)];
		expect(sent.some((text) => text.includes("unfinished_work_marker: 끝내세요"))).toBe(true);
		h.close();
	});

	test("4: after `계속` the same verdict is asked once more, and an unanswered second card holds the lane again", async () => {
		const { answers, h, lane } = await expired();
		await h.manager.resume(lane.name, "owner-message");
		await h.settle();
		await claim(h, lane);
		await h.settle();
		expect(answers.asked).toHaveLength(2);
		expect(h.store.getLane(lane.name)?.status).toBe("paused");
		expect(unanswered(h, lane.name)).toHaveLength(2);
		h.close();
	});

	test("5: a denied card goes back to the worker as before, without a hold", async () => {
		const j = judge();
		const answers = cards("denied");
		const h = harness({ integrity: j.integrity, approvals: answers.approvals });
		const lane = await startLane(h);
		commitIn(lane.cwd, "a.txt");
		await claim(h, lane);
		await h.settle();
		expect(h.store.getLane(lane.name)?.status).toBe("not-done");
		expect(unanswered(h, lane.name)).toHaveLength(0);
		expect([...h.steers(lane.originKey), ...h.prompts(lane.originKey)].some((text) => text.includes("끝내세요"))).toBe(
			true,
		);
		h.close();
	});

	test("6: an approved card closes the lane and the approval is reused", async () => {
		const j = judge();
		const answers = cards("approved");
		const h = harness({ integrity: j.integrity, approvals: answers.approvals });
		const lane = await startLane(h);
		commitIn(lane.cwd, "a.txt");
		await claim(h, lane);
		await h.settle();
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
		expect(unanswered(h, lane.name)).toHaveLength(0);
		expect(answers.asked).toHaveLength(1);
		h.close();
	});

	test("7: without an approval surface the owner was not asked: the worker gets it back, no hold", async () => {
		const j = judge();
		const h = harness({ integrity: j.integrity });
		const lane = await startLane(h);
		commitIn(lane.cwd, "a.txt");
		await claim(h, lane);
		await h.settle();
		expect(h.store.getLane(lane.name)?.status).toBe("not-done");
		expect(unanswered(h, lane.name)).toHaveLength(0);
		expect([...h.steers(lane.originKey), ...h.prompts(lane.originKey)].some((text) => text.includes("끝내세요"))).toBe(
			true,
		);
		h.close();
	});

	test("9: a re-claim while the card waits and an expired card: the lane is held once, no second card", async () => {
		const j = judge();
		const held = heldCards();
		const h = harness({ integrity: j.integrity, approvals: held.approvals });
		const lane = await startLane(h);
		commitIn(lane.cwd, "a.txt");
		const first = claim(h, lane);
		await held.cardArrived(0);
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

		h.advance(CLAIM_GRACE_MS * 3);
		await h.manager.tick();
		await h.settle();
		expect(h.store.getLane(lane.name)?.status).toBe("paused");
		expect(held.asked).toHaveLength(1);
		expect(heldNotices(h)).toHaveLength(1);
		h.close();
	});

	test("13: the owner's `계속` lands while the hold stops the turn: the lane is not held and no 멈췄습니다 notice goes out", async () => {
		const j = judge();
		const answers = cards("timeout");
		const sessions = new FakeSessionStore();
		const onAbort: { run?: () => void } = {};
		const h = harness({
			integrity: j.integrity,
			approvals: answers.approvals,
			driver: (_origin, sessionDir) =>
				new AbortHookDriver({ sessionDir, store: sessions, holdTurns: true }, () => onAbort.run?.()),
		});
		const lane = await startLane(h);
		commitIn(lane.cwd, "a.txt");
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
		h.close();
	});

	test("10: a re-claim while the card waits and an approved card: the lane closes", async () => {
		const j = judge();
		const held = heldCards();
		const h = harness({ integrity: j.integrity, approvals: held.approvals });
		const lane = await startLane(h);
		commitIn(lane.cwd, "a.txt");
		const first = claim(h, lane);
		await held.cardArrived(0);
		h.advance(5_000);
		expect(await claim(h, lane)).toBe(OVERLAP_REPLY);
		held.answer(0, "approved");
		await first;
		await h.settle();
		expect(held.asked).toHaveLength(1);
		expect(h.store.getLane(lane.name)?.status).toBe("closed");
		h.close();
	});

	describe("`계속` while frozen", () => {
		const pendingRows = (h: LaneHarness, lane: LaneRow) =>
			h.store.listInbound({ originKey: lane.originKey, state: "pending" });
		const received = (h: LaneHarness, lane: LaneRow) =>
			h.prompts(lane.originKey).length + h.steers(lane.originKey).length;

		test("11: the fix list waits as one pending row, and the first sweep after the unfreeze delivers it", async () => {
			const { h, lane } = await expired();
			h.freeze(true);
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
			expect(received(h, lane)).toBe(before + 1);
			expect(pendingRows(h, lane)).toHaveLength(0);
			h.close();
		});

		test("12: a lane the owner paused is resumed without any new row", async () => {
			const slow = slowOps();
			const h = harness({ integrity: () => [], hostOps: slow.ops });
			const lane = await startLane(h, [CHECK_SLOW]);
			commitIn(lane.cwd, "a.txt");
			slow.slow.timedOut = true;
			await claim(h, lane);
			await h.settle();
			await h.manager.pause(lane.name, "owner-message");
			h.freeze(true);
			await h.manager.resume(lane.name, "owner-message");
			await h.settle();
			expect(h.store.getLane(lane.name)?.status).not.toBe("paused");
			expect(pendingRows(h, lane)).toHaveLength(0);
			h.close();
		});
	});

	test("8: a lane the owner paused (owner-message) still returns to the pending claim at `계속`", async () => {
		const slow = slowOps();
		const h = harness({ integrity: () => [], hostOps: slow.ops });
		const lane = await startLane(h, [CHECK_SLOW]);
		commitIn(lane.cwd, "a.txt");
		slow.slow.timedOut = true;
		await claim(h, lane);
		await h.settle();
		expect(h.store.getLane(lane.name)?.status).toBe("done-claimed");
		await h.manager.pause(lane.name, "owner-message");
		await h.manager.resume(lane.name, "owner-message");
		await h.settle();
		const row = h.store.getLane(lane.name) as LaneRow;
		expect(row.status).toBe("done-claimed");
		expect(row.meta.claim).toBeDefined();
		h.close();
	});
});
