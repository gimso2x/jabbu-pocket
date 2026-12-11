import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createGateSlot, type GateSlot } from "../src/lanes/qa";
import { remoteIdentityOf } from "../src/lanes/qa-remote";
import { currentRuntime, ompMinor, receiptStale } from "../src/lanes/runtime";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import type { LaneQa, LaneReview } from "../src/store/lane-meta";
import type { LaneRow } from "../src/store/lane-rows";
import type { AutoLandPolicy } from "../src/tasks/auto-land-policy";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { git, makeRepo } from "./helpers/git-fixtures";
import { type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

// The gates before an auto-merge: the review slot (two at once) is separate from the QA slot (one at a time), a
// review whose only fault was a malformed VERDICT line runs once more, and a remote QA receipt records the host it
// ran on so its OS, machine type and omp are not compared with this daemon's.

const REVIEW_MODEL = "test/reviewer";
const QA_MODEL = "zai/test-qa:high";
const CHECK_A = 'a.txt가 있다 [check: command ["sh","-c","test -f a.txt"]]';
const CLEAR = "스펙 충족\nCONFIDENCE: 0.90\nVERDICT: CLEAR";
const NO_VERDICT = "확인함\n문제는 없어 보인다";
const PASS: RunProcessResult = {
	code: 0,
	stdout: `실행함\n${JSON.stringify({ verdict: "PASS", findings: ["bun test 통과"] })}`,
	timedOut: false,
};

let home: TestHome;
let repos: string[];
let harnesses: LaneHarness[];

beforeEach(() => {
	home = makeHome("jabbu-gates-slots-");
	repos = [];
	harnesses = [];
});

afterEach(() => {
	for (const h of harnesses) h.close();
	home.remove();
	for (const repo of repos) removeRepoAndWorktrees(repo);
});

/** One macrotask turn: every microtask queued before it (an `await` continuation) has run. */
async function nextTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	await promise;
}

/** Resolves once `cond` holds, yielding to the event loop under a deadline (never a fixed wait). */
async function until(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
	for (const deadline = Date.now() + timeoutMs; !cond() && Date.now() < deadline; ) await nextTurn();
	expect(cond()).toBeTrue();
}

const modelOf = (cmd: string[]): string | undefined => cmd[cmd.indexOf("--model") + 1];

describe("createGateSlot: a bounded FIFO semaphore (AC-1)", () => {
	test("limit 2 lets two in at once, makes the third wait, and a released ticket frees only itself", async () => {
		const slot = createGateSlot(2);
		const first = await slot();
		const second = await slot();
		let thirdIn = false;
		const third = slot().then((free) => {
			thirdIn = true;
			return free;
		});
		await nextTurn();
		expect(thirdIn).toBe(false);
		// Releasing the same ticket twice gives back one place, not two.
		first();
		first();
		await until(() => thirdIn);
		const thirdFree = await third;
		let fourthIn = false;
		const fourth = slot().then((free) => {
			fourthIn = true;
			return free;
		});
		await nextTurn();
		expect(fourthIn).toBe(false);
		second();
		await until(() => fourthIn);
		(await fourth)();
		thirdFree();
	});

	test("limit 1 (the default) keeps the old one-at-a-time order", async () => {
		const slot = createGateSlot();
		const first = await slot();
		let secondIn = false;
		const second = slot().then((free) => {
			secondIn = true;
			free();
		});
		await nextTurn();
		expect(secondIn).toBe(false);
		first();
		await second;
		expect(secondIn).toBe(true);
	});
});

/** A harness with the gates' fake `omp -p` and the given slot seams (the daemon's own shapes when omitted). */
function harness(
	policy: AutoLandPolicy,
	run: ProcessRunner,
	slots: { gateSlot?: GateSlot; qaSlot?: GateSlot },
): {
	h: LaneHarness;
} {
	const h = laneHarness(home.dir, {
		autoLandPolicy: () => policy,
		reviewer: {
			ompBin: "/bin/omp-fake",
			systemPromptAppendix: "FLOORS",
			reviewsDir: join(home.dir, "reviews"),
			run,
		},
		qaWorktreesDir: join(home.dir, "qa-worktrees"),
		...slots,
	});
	harnesses.push(h);
	return { h };
}

/** Starts a lane, commits `a.txt` and claims it; the review and QA the claim starts keep running in the background. */
async function startAndClaim(h: LaneHarness, repo: string, title: string, risk: "L2" | "L3"): Promise<LaneRow> {
	const started = await h.manager.start({
		title,
		cwd: repo,
		channel: CHANNEL,
		brief: "a.txt를 만든다",
		acceptance: [CHECK_A],
		risk,
	});
	writeFileSync(join(started.cwd, "a.txt"), "a.txt\n");
	git(started.cwd, "add", "--", "a.txt");
	git(started.cwd, "commit", "-q", "-m", "add a.txt");
	expect(
		await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "a.txt 추가" }),
	).toContain("검증 통과");
	const lane = h.store.getLane(started.name);
	if (lane === undefined) throw new Error(`no lane ${started.name}`);
	return lane;
}

/** Parks every review (or QA) run and remembers how to let it go. */
function parking(after: () => RunProcessResult): { run: () => Promise<RunProcessResult>; gates: (() => void)[] } {
	const gates: (() => void)[] = [];
	return {
		gates,
		run: async () => {
			const gate = Promise.withResolvers<void>();
			gates.push(gate.resolve);
			await gate.promise;
			return after();
		},
	};
}

const reviewPolicy = (repo: string): AutoLandPolicy => ({
	repos: [repo],
	maxRisk: "L2",
	review: { model: REVIEW_MODEL, timeoutMs: 60_000 },
});

describe("the review slot and the QA slot are separate (AC-1)", () => {
	test("a review slot of two runs two lanes' reviews at once (the third would wait)", async () => {
		const repoA = makeRepo(repos);
		const repoB = makeRepo(repos);
		const parked = parking(() => ({ code: 0, stdout: CLEAR, timedOut: false }));
		const { h } = harness(
			{ ...reviewPolicy(repoA), repos: [repoA, repoB] },
			async (cmd) => {
				expect(modelOf(cmd)).toBe(REVIEW_MODEL);
				return parked.run();
			},
			{ gateSlot: createGateSlot(2) },
		);
		try {
			const a = await startAndClaim(h, repoA, "gate-a", "L2");
			const b = await startAndClaim(h, repoB, "gate-b", "L2");
			await until(() => parked.gates.length === 2);
			for (const free of parked.gates) free();
			await h.settle();
			expect(h.store.getLane(a.name)?.meta.review?.verdict).toBe("CLEAR");
			expect(h.store.getLane(b.name)?.meta.review?.verdict).toBe("CLEAR");
		} finally {
			for (const free of parked.gates) free();
			await h.settle();
		}
	});

	test("without the daemon's seams one review runs at a time (the default slot)", async () => {
		const repoA = makeRepo(repos);
		const repoB = makeRepo(repos);
		const parked = parking(() => ({ code: 0, stdout: CLEAR, timedOut: false }));
		const { h } = harness({ ...reviewPolicy(repoA), repos: [repoA, repoB] }, () => parked.run(), {});
		try {
			await startAndClaim(h, repoA, "gate-a", "L2");
			await startAndClaim(h, repoB, "gate-b", "L2");
			await until(() => parked.gates.length === 1);
			await nextTurn();
			expect(parked.gates).toHaveLength(1);
			parked.gates[0]?.();
			await until(() => parked.gates.length === 2);
			parked.gates[1]?.();
			await h.settle();
		} finally {
			for (const free of parked.gates) free();
			await h.settle();
		}
	});

	test("a QA holds the QA slot without holding the review slot: another lane's review starts meanwhile", async () => {
		const repoA = makeRepo(repos);
		const repoB = makeRepo(repos);
		const qaParked = parking(() => PASS);
		const reviewParked = parking(() => ({ code: 0, stdout: CLEAR, timedOut: false }));
		const reviews: string[] = [];
		const qas: string[] = [];
		const run: ProcessRunner = async (cmd, opts) => {
			if (modelOf(cmd) === QA_MODEL) {
				qas.push(opts.cwd ?? "");
				return qaParked.run();
			}
			reviews.push(cmd.at(-1) ?? "");
			return reviewParked.run();
		};
		const overlay = join(home.dir, "qa.omp.yml");
		writeFileSync(overlay, "modelRoles:\n  default: zai/test-qa:high\n");
		const policy: AutoLandPolicy = {
			repos: [repoA, repoB],
			maxRisk: "L2",
			review: { model: REVIEW_MODEL, timeoutMs: 60_000, confident: { maxRisk: "L3", minConfidence: 0.8 } },
			qa: { minRisk: "L3", overlay, model: QA_MODEL, timeoutMs: 60_000 },
		};
		const { h } = harness(policy, run, { gateSlot: createGateSlot(), qaSlot: createGateSlot() });
		try {
			const a = await startAndClaim(h, repoA, "gate-a", "L3");
			await until(() => reviewParked.gates.length === 1);
			reviewParked.gates[0]?.();
			await until(() => qaParked.gates.length === 1);
			// A's QA holds the QA slot; B's review must not wait behind it on the review slot.
			const b = await startAndClaim(h, repoB, "gate-b", "L3");
			await until(() => reviewParked.gates.length === 2);
			expect(qaParked.gates).toHaveLength(1);
			reviewParked.gates[1]?.();
			await until(() => h.store.getLane(b.name)?.meta.review?.verdict === "CLEAR");
			// B's QA queues behind A's: the QA slot stays one at a time.
			await nextTurn();
			expect(qaParked.gates).toHaveLength(1);
			qaParked.gates[0]?.();
			await until(() => qaParked.gates.length === 2);
			qaParked.gates[1]?.();
			await h.settle();
			expect(h.store.getLane(a.name)?.meta.qa).toMatchObject({ verdict: "PASS", model: QA_MODEL });
			expect(h.store.getLane(b.name)?.meta.qa).toMatchObject({ verdict: "PASS", model: QA_MODEL });
			expect(qas).toHaveLength(2);
		} finally {
			for (const free of [...reviewParked.gates, ...qaParked.gates]) free();
			await h.settle();
		}
	});
});

describe("a malformed VERDICT line is run once more, then the owner is asked (AC-2)", () => {
	test("two runs on the same sha, the second receipt records attempts 2, and the card asks", async () => {
		const repo = makeRepo(repos);
		const calls: string[] = [];
		const { h } = harness(
			reviewPolicy(repo),
			async (cmd) => {
				calls.push(modelOf(cmd) ?? "");
				return { code: 0, stdout: NO_VERDICT, timedOut: false };
			},
			{},
		);
		try {
			const lane = await startAndClaim(h, repo, "retry", "L2");
			await h.settle();
			expect(calls).toHaveLength(2);
			const review = h.store.getLane(lane.name)?.meta.review;
			expect(review).toMatchObject({ verdict: "inconclusive", reason: "VERDICT 없음", attempts: 2 });
			// The retried failure is the owner's now: no third run, no merge.
			await h.manager.tick();
			await h.settle();
			expect(calls).toHaveLength(2);
			expect(h.store.getLane(lane.name)?.meta.land).toMatchObject({ state: "pending" });
			expect(h.store.getLane(lane.name)?.meta.land?.cardTs).toBeDefined();
		} finally {
			await h.settle();
		}
	});

	test("the retry that comes back CLEAR lets the lane land", async () => {
		const repo = makeRepo(repos);
		const calls: string[] = [];
		const { h } = harness(
			reviewPolicy(repo),
			async () => {
				calls.push("review");
				const stdout = calls.length === 1 ? NO_VERDICT : CLEAR;
				return { code: 0, stdout, timedOut: false };
			},
			{},
		);
		try {
			const lane = await startAndClaim(h, repo, "retry-clear", "L2");
			await h.settle();
			expect(calls).toHaveLength(2);
			expect(h.store.getLane(lane.name)?.meta.review).toMatchObject({ verdict: "CLEAR", attempts: 2 });
			expect(h.store.getLane(lane.name)?.meta.land?.state).toBe("landed");
		} finally {
			await h.settle();
		}
	});

	test("an inconclusive that is not a format violation is not retried", async () => {
		const repo = makeRepo(repos);
		const calls: string[] = [];
		const { h } = harness(
			reviewPolicy(repo),
			async () => {
				calls.push("review");
				return { code: null, stdout: "", timedOut: true };
			},
			{},
		);
		try {
			const lane = await startAndClaim(h, repo, "no-retry", "L2");
			await h.settle();
			expect(calls).toHaveLength(1);
			expect(h.store.getLane(lane.name)?.meta.review).toMatchObject({ verdict: "inconclusive", attempts: 1 });
		} finally {
			await h.settle();
		}
	});
});

describe("a remote QA receipt records the host it ran on (AC-3)", () => {
	const stdout = "JABBU_QA_HEAD=abc\nJABBU_QA_OS=Linux\nJABBU_QA_ARCH=x86_64\nJABBU_QA_OMP=omp 19.4.1\n";

	test("the setup script's lines become the host's own runtime", () => {
		expect(remoteIdentityOf(stdout)).toEqual({
			omp: "omp 19.4.1",
			source: currentRuntime().source,
			os: "linux",
			arch: "x64",
		});
		expect(remoteIdentityOf("JABBU_QA_ARCH=aarch64\n")).toMatchObject({ omp: "unknown", os: "unknown", arch: "arm64" });
	});

	const sha = "a".repeat(40);
	const local = { omp: "omp 19.4.1", source: "s", os: "linux", arch: "x64" };
	const review: LaneReview = { sha, verdict: "CLEAR", model: "m", at: 1, notes: "" };
	const remoteQa: LaneQa = {
		sha,
		verdict: "PASS",
		findings: [],
		model: "m",
		at: 1,
		runtime: { head: sha, host: "node3", omp: "omp 17.0.0", source: "s", os: "darwin", arch: "arm64" },
	};

	test("another host's omp, OS and arch are not stale against this daemon; model and overlay still are", () => {
		expect(receiptStale("qa", remoteQa, local, { model: "m", overlay: "o", gateSourceChanged: false })).toBeUndefined();
		expect(
			receiptStale("qa", remoteQa, local, { model: "m2", overlay: undefined, gateSourceChanged: false }),
		).toContain("모델");
		const oldOverlay: LaneQa = {
			...remoteQa,
			runtime: { head: sha, host: "node3", omp: "omp 19.4.1", source: "s", os: "linux", arch: "x64", overlay: "old" },
		};
		expect(receiptStale("qa", oldOverlay, local, { model: "m", overlay: "new", gateSourceChanged: false })).toBe(
			"오버레이 내용이 바뀜",
		);
	});

	test("a local receipt with another OS or arch is still stale (the local path is unchanged)", () => {
		const localQa: LaneQa = {
			sha,
			verdict: "PASS",
			findings: [],
			model: "m",
			at: 1,
			runtime: { head: sha, omp: "omp 19.4.1", source: "s", os: "darwin", arch: "arm64" },
		};
		expect(receiptStale("qa", localQa, local, { model: "m", overlay: undefined, gateSourceChanged: false })).toBe(
			`OS/arch darwin/arm64 → linux/x64`,
		);
		const olderOmp: LaneReview = {
			...review,
			runtime: { head: sha, omp: "omp 18.1.0", source: "s", os: "linux", arch: "x64" },
		};
		expect(receiptStale("review", olderOmp, local, { model: "m", overlay: undefined, gateSourceChanged: false })).toBe(
			`omp 18.1 → 19.4`,
		);
		expect(ompMinor("omp 19.4.1")).toBe("19.4");
	});
});
