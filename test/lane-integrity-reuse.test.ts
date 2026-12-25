import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type IntegrityRefusal, LaneDiffUnavailable } from "../src/lanes/integrity";
import { collectLaneDiff } from "../src/lanes/lane-diff";
import type { LaneManagerDeps } from "../src/lanes/manager-types";
import type { LaneRow } from "../src/store/lane-rows";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { git, makeRepo } from "./helpers/git-fixtures";
import { type LaneHarness, type LaneHarnessExtra, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { usePrLandWorld } from "./helpers/lane-pr-land-world";

// An approved integrity verdict covers what the owner saw, not one commit: the same evidence in a later commit is not
// asked about again, new evidence is. The lanes here are judged by the real classifier over real diffs.

type ApprovalRequest = Parameters<NonNullable<LaneManagerDeps["requestApproval"]>>[0];
type Verdict = "approved" | "denied" | "timeout";

describe("an approval covers the evidence it was asked about", () => {
	let home: TestHome;
	let repos: string[];
	let harnesses: LaneHarness[];

	beforeEach(() => {
		home = makeHome("jabbu-lane-reuse-home-");
		repos = [];
		harnesses = [];
	});
	afterEach(() => {
		for (const h of harnesses) h.close();
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	const guard = (name: string): string => `if (!allowlist.has(${name})) throw new Error("no ${name}");`;
	const GUARDS = ["host", "user", "path"].map(guard);
	const READY = 'ready.txt가 있다 [check: command ["test","-f","ready.txt"]]';

	const write = (dir: string, file: string, lines: readonly string[]) =>
		writeFileSync(join(dir, file), `${lines.join("\n")}\n`);

	function commit(dir: string, message = "work"): void {
		git(dir, "add", "-A");
		git(dir, "commit", "-q", "--allow-empty", "-m", message);
	}

	/** An approval surface answering `verdicts` in order; every card's text is kept. */
	function cards(...verdicts: Verdict[]) {
		const asked: string[] = [];
		return {
			asked,
			requestApproval: async ({ summary }: ApprovalRequest) => {
				asked.push(summary);
				return verdicts[asked.length - 1] ?? "timeout";
			},
		};
	}

	/** A lane over a repository holding `base`; its check fails until `ready.txt` is committed. */
	async function started(base: Record<string, readonly string[]>, extra: LaneHarnessExtra) {
		const repo = makeRepo(repos);
		for (const [file, lines] of Object.entries(base)) write(repo, file, lines);
		commit(repo, "base");
		const h = laneHarness(home.dir, extra);
		harnesses.push(h);
		const lane = await h.manager.start({
			title: "reuse",
			cwd: repo,
			channel: CHANNEL,
			acceptance: [READY],
			risk: "L2",
		});
		await h.settle();
		return { h, lane, repo };
	}

	const rowOf = (h: LaneHarness, lane: LaneRow): LaneRow => h.store.getLane(lane.name) as LaneRow;

	async function claim(h: LaneHarness, lane: LaneRow): Promise<LaneRow> {
		await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "HEAD", summary: "완료" });
		await h.settle();
		return rowOf(h, lane);
	}

	/** Commits `work` plus the file the check waits for, and claims again. */
	function finish(h: LaneHarness, lane: LaneRow, work: (dir: string) => void = () => {}): Promise<LaneRow> {
		work(lane.cwd);
		write(lane.cwd, "ready.txt", ["ready"]);
		commit(lane.cwd);
		return claim(h, lane);
	}

	/** A lane whose first `work` the owner approved and its failing check sent back. */
	async function approved(
		base: Record<string, readonly string[]>,
		work: (dir: string) => void,
		later: Verdict[] = ["approved"],
		extra: LaneHarnessExtra = {},
	) {
		const answers = cards("approved", ...later);
		const run = await started(base, { ...extra, requestApproval: answers.requestApproval });
		work(run.lane.cwd);
		commit(run.lane.cwd);
		expect((await claim(run.h, run.lane)).status).toBe("not-done");
		expect(answers.asked).toHaveLength(1);
		return { ...run, answers };
	}

	const dropHost = (dir: string) => write(dir, "auth.ts", GUARDS.slice(1));

	test("AC-1 the same guard deletion with more commits on top: no card, the lane closes", async () => {
		const { h, lane, answers } = await approved({ "auth.ts": GUARDS }, dropHost);
		const first = git(lane.cwd, "rev-parse", "HEAD");
		expect((await finish(h, lane)).status).toBe("closed");
		expect(answers.asked).toHaveLength(1);
		const reused = h.logs.filter((line) => line.includes("lane_integrity_approval_reused"));
		expect(reused).toHaveLength(1);
		expect(reused[0]).toContain(first);
		expect(reused[0]).toContain(git(lane.cwd, "rev-parse", "HEAD"));
	});

	/** The card's list, without its heading and the line about new evidence. */
	const listed = (card: string | undefined) => (card ?? "").split("\n").filter((line) => line.startsWith("- "));
	const LONG = `throw new Error("${"x".repeat(140)}`;
	const TODOS = Array.from({ length: 9 }, (_, i) => `// TODO ${i}`);
	const API = ["export const alpha = 1;", "export const beta = 2;", "const inner = 3;"];

	interface More {
		what: string;
		base: Record<string, readonly string[]>;
		first: (dir: string) => void;
		more: (dir: string) => void;
		/** What the new line of the second card names. */
		names: string;
	}

	test.each<More>([
		{
			what: "another guard deleted",
			base: { "auth.ts": GUARDS },
			first: dropHost,
			more: (dir) => write(dir, "auth.ts", GUARDS.slice(2)),
			names: "allowlist.has(user)",
		},
		{
			what: "another export deleted",
			base: { "api.ts": API },
			first: (dir) => write(dir, "api.ts", API.slice(1)),
			more: (dir) => write(dir, "api.ts", API.slice(2)),
			names: "export const beta",
		},
		{
			what: "a feature switched off behind a deleted export",
			base: { "api.ts": API, "run.ts": ["if (enabled) run();"] },
			first: (dir) => write(dir, "api.ts", API.slice(1)),
			more: (dir) => write(dir, "run.ts", ["if (false) run();"]),
			names: "if (false) run();",
		},
		{
			what: "one more refusal past the cap of 8",
			base: { "a.ts": ["const a = 1;"] },
			first: (dir) => write(dir, "a.ts", ["const a = 1;", ...TODOS]),
			more: (dir) => write(dir, "a.ts", ["const a = 1;", ...TODOS, "// TODO last"]),
			names: "TODO last",
		},
		{
			what: "a line that differs only past 120 characters",
			base: { "auth.ts": [`${LONG}-one");`, `${LONG}-two");`] },
			first: (dir) => write(dir, "auth.ts", [`${LONG}-two");`]),
			more: (dir) => write(dir, "auth.ts", [`${LONG}-one");`]),
			names: "guard_deletion_without_adversarial_regression",
		},
		{
			what: "the same line deleted once more",
			base: { "auth.ts": [guard("host"), "first();", guard("host"), "second();"] },
			first: (dir) => write(dir, "auth.ts", ["first();", guard("host"), "second();"]),
			more: (dir) => write(dir, "auth.ts", ["first();", "second();"]),
			names: "allowlist.has(host)",
		},
	])("AC-2 $what: asked again, and the card says what is new", async ({ base, first, more, names }) => {
		const { h, lane, answers } = await approved(base, first);
		expect((await finish(h, lane, more)).status).toBe("closed");
		expect(answers.asked).toHaveLength(2);
		const [before, after] = answers.asked;
		expect(listed(after)).toEqual(listed(before));
		expect(before).not.toContain("지난 승인 뒤");
		const added = after?.split("\n").find((line) => line.startsWith("지난 승인 뒤"));
		expect(added).toStartWith("지난 승인 뒤 새로 생긴 근거 1건, 첫 건: ");
		expect(added).toContain(names);
		expect(added).not.toContain("x".repeat(121));
	});

	describe("AC-3 a verdict over a change that was not read whole covers no other commit", () => {
		const TODO: IntegrityRefusal = { category: "unfinished_work_marker", excerpt: "a.ts: TODO", remedy: "끝내세요" };
		const integrity = () => [TODO];
		const collect: Record<string, LaneManagerDeps["collectDiff"]> = {
			"diff 수집 실패": () => Promise.reject(new LaneDiffUnavailable("no base")),
			"못 읽은 파일": async (...args) => ({ ...(await collectLaneDiff(...args)), unread: ["big.ts"] }),
		};
		const work = (dir: string) => write(dir, "a.ts", ["const a = 1;"]);

		test.each(Object.entries(collect))("%s: asked again at the next commit", async (_what, collectDiff) => {
			const { h, lane, answers } = await approved({}, work, ["approved"], { integrity, collectDiff });
			await finish(h, lane);
			expect(answers.asked).toHaveLength(2);
			expect(listed(answers.asked[1])).toEqual(listed(answers.asked[0]));
		});

		test("base가 둘 다 없음: asked again at the next commit", async () => {
			const answers = cards("approved", "approved");
			const { h, lane } = await started({}, { integrity, requestApproval: answers.requestApproval });
			h.store.patchLane(lane.name, undefined, { baseSha: undefined, baseBranch: undefined });
			work(lane.cwd);
			commit(lane.cwd);
			expect((await claim(h, lane)).status).toBe("not-done");
			await finish(h, lane);
			expect(answers.asked).toHaveLength(2);
		});

		test.each([
			["the approved one", 0],
			["the new one", 1],
		])("only %s left a file unread: asked again", async (_which, partial) => {
			let judged = 0;
			const collectDiff: LaneManagerDeps["collectDiff"] = async (...args) => {
				const diff = await collectLaneDiff(...args);
				return judged++ === partial ? { ...diff, unread: ["big.ts"] } : diff;
			};
			const { h, lane, answers } = await approved({}, work, ["approved"], { integrity, collectDiff });
			await finish(h, lane);
			expect(answers.asked).toHaveLength(2);
		});
	});

	describe("AC-4 what keeps an approval and what drops it", () => {
		/** A lane approved for one deleted guard and closed. */
		async function closedOnce(...later: Verdict[]) {
			const answers = cards("approved", ...later);
			const run = await started(
				{ "auth.ts": [guard("host"), ...GUARDS] },
				{ requestApproval: answers.requestApproval },
			);
			expect((await finish(run.h, run.lane, (dir) => write(dir, "auth.ts", GUARDS))).status).toBe("closed");
			expect(answers.asked).toHaveLength(1);
			return { ...run, answers };
		}

		/** The base branch moves by one commit that writes `lines` to `file`. */
		function moveBase(repo: string, file: string, lines: readonly string[]): void {
			write(repo, file, lines);
			commit(repo, "main moves");
		}

		const events = (h: LaneHarness, lane: LaneRow) => rowOf(h, lane).history.map((e) => e.event);

		test("land_not_ff, rebased by the core: the verdict runs again without a card", async () => {
			const { h, lane, repo, answers } = await closedOnce();
			moveBase(repo, "other.ts", ["const other = 1;"]);
			await h.manager.requestLand(lane.name, "owner");
			await h.manager.settledInBackground();
			await h.settle();
			expect(events(h, lane)).toContain("land_not_ff");
			expect(rowOf(h, lane).status).toBe("closed");
			expect(answers.asked).toHaveLength(1);
		});

		test("land_not_ff with a conflict: the lane merges the base and claims again without a card", async () => {
			const { h, lane, repo, answers } = await closedOnce();
			moveBase(repo, "ready.txt", ["theirs"]);
			await h.manager.requestLand(lane.name, "owner");
			await h.settle();
			expect(rowOf(h, lane).status).toBe("working");
			git(lane.cwd, "merge", "-q", "-X", "ours", rowOf(h, lane).meta.baseBranch ?? "");
			expect((await claim(h, lane)).status).toBe("closed");
			expect(answers.asked).toHaveLength(1);
		});

		// The diff of a reopened lane starts at the reopened commit, so the line it was approved for is deleted once more.
		test("!reopen: the next claim is asked about, even for the evidence approved before", async () => {
			const { h, lane, answers } = await closedOnce("approved");
			h.manager.onOwnerMessage(rowOf(h, lane), "!reopen");
			await h.settle();
			expect(rowOf(h, lane).status).toBe("working");
			await finish(h, lane, dropHost);
			expect(answers.asked).toHaveLength(2);
		});

		test("a denied card for new evidence keeps the earlier approval: taking that evidence back closes the lane", async () => {
			const { h, lane, answers } = await approved({ "auth.ts": GUARDS }, dropHost, ["denied"]);
			expect((await finish(h, lane, (dir) => write(dir, "auth.ts", GUARDS.slice(2)))).status).toBe("not-done");
			expect(answers.asked).toHaveLength(2);
			dropHost(lane.cwd);
			commit(lane.cwd);
			expect((await claim(h, lane)).status).toBe("closed");
			expect(answers.asked).toHaveLength(2);
		});
	});

	describe("AC-5 a record of an older release (no evidence)", () => {
		/** The approved lane with its record as an older release wrote it. */
		async function older() {
			const run = await approved({ "auth.ts": GUARDS }, dropHost);
			const { sha = "", fingerprint = "", at = 0 } = rowOf(run.h, run.lane).meta.integrityApproval ?? {};
			run.h.store.patchLane(run.lane.name, undefined, { integrityApproval: { sha, fingerprint, at } });
			return run;
		}

		test("another commit is asked about", async () => {
			const { h, lane, answers } = await older();
			await finish(h, lane);
			expect(answers.asked).toHaveLength(2);
		});

		test("the same commit with the same refusals is not", async () => {
			const { h, lane, answers } = await older();
			expect((await claim(h, lane)).status).toBe("not-done");
			expect(answers.asked).toHaveLength(1);
		});
	});
});

describe("AC-4 an approval outlives a PR landing the core sent back (pr_land_rework)", () => {
	const { fixture, prHarness, pushMain, commitIn, land, poll, requireLane, CHECK_A } = usePrLandWorld();

	test("the lane merges main and claims again: no second card", async () => {
		const asked: string[] = [];
		const fx = fixture();
		pushMain(fx, { "auth.ts": 'if (!ok) throw new Error("no");\nrun();\n' });
		const h = prHarness(fx, {
			requestApproval: async ({ summary }) => {
				asked.push(summary);
				return "approved";
			},
		});
		const lane = await h.manager.start({
			title: "land",
			cwd: fx.repo,
			channel: CHANNEL,
			acceptance: [CHECK_A],
			risk: "L2",
		});
		await h.settle();
		const claim = async () => {
			await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "HEAD", summary: "완료" });
			await h.settle();
			return requireLane(h, lane.name);
		};
		commitIn(lane.cwd, ["auth.ts"], "run();\n");
		const sha = commitIn(lane.cwd, ["a.txt"]);
		expect((await claim()).status).toBe("closed");
		expect(asked).toHaveLength(1);

		await land(h, lane.name);
		fx.fake.setCi(sha, "failure", ["test"]);
		await poll(h);
		const back = requireLane(h, lane.name);
		expect(back.status).toBe("working");
		expect(back.history.some((e) => e.event === "pr_land_rework")).toBe(true);

		pushMain(fx, { "other.txt": "other\n" });
		git(lane.cwd, "merge", "-q", "--no-edit", "main");
		expect((await claim()).status).toBe("closed");
		expect(asked).toHaveLength(1);
		h.close();
	});
});
