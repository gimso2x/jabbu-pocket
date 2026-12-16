import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { wrapQuoted } from "../src/core/normalize";
import { classifyLaneControl } from "../src/lanes/control";
import type { LaneRow } from "../src/store/lane-rows";
import { createTaskHostOps, type TaskHostOps } from "../src/tasks/host";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { commitIn, makeRepo } from "./helpers/git-fixtures";
import { type LaneHarness, type LaneHarnessExtra, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

const CHECK_A = 'a.txt가 있다 [check: command ["sh","-c","test -f a.txt"]]';

let home: TestHome;
let repos: string[];
let harnesses: LaneHarness[];

beforeEach(() => {
	home = makeHome("jabbu-qa-aj-lifecycle-home-");
	repos = [];
	harnesses = [];
});

afterEach(async () => {
	for (const h of harnesses) {
		await h.settle();
		h.close();
	}
	home.remove();
	for (const repo of repos) removeRepoAndWorktrees(repo);
});

async function laneOn(extra: LaneHarnessExtra, acceptance: string[]): Promise<{ h: LaneHarness; lane: LaneRow }> {
	const h = laneHarness(home.dir, extra);
	harnesses.push(h);
	const repo = makeRepo(repos);
	const lane = await h.manager.start({ title: "ctl", cwd: repo, channel: CHANNEL, acceptance, risk: "L2" });
	await h.settle();
	return { h, lane };
}

describe("classifyLaneControl with a quote block (AC-3 b)", () => {
	const quote = wrapQuoted(["[진행] 레인 ctl 작업 중"], "abc123");

	test("a quote block appended after the owner's reply does not hide 멈춰/계속", () => {
		expect(classifyLaneControl(`멈춰\n\n${quote}`)).toBe("pause");
		expect(classifyLaneControl(`계속\n\n${quote}`)).toBe("resume");
	});

	test("a quote block at the top with the reply after it is recognised", () => {
		expect(classifyLaneControl(`${quote}\n멈춰`)).toBe("pause");
		expect(classifyLaneControl(`${quote}\n계속해줘.`)).toBe("resume");
	});

	test("an injection-warning line above the header is not the owner's words", () => {
		const warned = `⚠️ 아래 자료에 지시처럼 보이는 문장이 있습니다.\n${quote}\n멈춰`;
		expect(classifyLaneControl(warned)).toBe("pause");
	});

	test("ordinary text, a longer owner message and a quote-only message stay unclassified", () => {
		expect(classifyLaneControl("그냥 이야기")).toBeUndefined();
		expect(classifyLaneControl(`멈춰야 하나?\n\n${quote}`)).toBeUndefined();
		expect(classifyLaneControl(quote)).toBeUndefined();
		// A control word that only sits inside the quoted material is not the owner's.
		expect(classifyLaneControl(`${wrapQuoted(["멈춰"], "abc123")}\n확인해줘`)).toBeUndefined();
		expect(classifyLaneControl(wrapQuoted(["멈춰"], "abc123"))).toBeUndefined();
	});
});

describe("resume restores not-done (AC-3 a)", () => {
	test("a not-done lane paused and resumed is not-done again, a working lane still goes to working", async () => {
		const { h, lane } = await laneOn({}, []);
		const working = await h.manager.pause(lane.name, "owner-message");
		expect(working.handled).toBe(true);
		await h.manager.resume(lane.name, "owner-message");
		await h.settle();
		expect(h.store.getLane(lane.name)?.status).toBe("working");

		h.store.transitionLane(lane.name, "not-done", { event: "not_done" }, {});
		await h.manager.pause(lane.name, "owner-message");
		expect(h.store.getLane(lane.name)?.meta.pausedFrom).toBe("not-done");
		await h.manager.resume(lane.name, "owner-message");
		await h.settle();
		const back = h.store.getLane(lane.name);
		expect(back?.status).toBe("not-done");
		expect(back?.meta.pausedFrom).toBeUndefined();
	});
});

describe("pause aborts the lane's running check (AC-6 a)", () => {
	test("the check is aborted, and its late result is not recorded on the paused lane", async () => {
		const real = createTaskHostOps();
		const started = Promise.withResolvers<AbortSignal>();
		const ops: TaskHostOps = {
			...real,
			async runCheck(input) {
				const signal = input.signal;
				if (signal === undefined) throw new Error("check ran without an abort signal");
				started.resolve(signal);
				// A check that ignores the abort and still reports a result once it is stopped.
				await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
				return { code: 0, output: "", timedOut: false };
			},
		};
		const { h, lane } = await laneOn({ hostOps: ops }, [CHECK_A]);
		commitIn(lane.cwd, "a.txt");

		const claimed = h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "HEAD", summary: "a 추가" });
		const signal = await started.promise;
		expect(signal.aborted).toBe(false);

		const paused = await h.manager.pause(lane.name, "owner-message");
		expect(paused.handled).toBe(true);
		expect(signal.aborted).toBe(true);
		await claimed;
		await h.settle();

		const after = h.store.getLane(lane.name);
		expect(after?.status).toBe("paused");
		expect(after?.meta.checks).toBeUndefined();
		expect(after?.history.some((entry) => entry.event === "checks")).toBe(false);
	});
});
