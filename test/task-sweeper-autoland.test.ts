import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import type { Daemon } from "../src/daemon/daemon";
import { PR_LAND_POLL_MS, type PrLandCrashPoint } from "../src/lanes/pr-land-steps";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { checkLeaks } from "../src/release/leak-check";
import type { AutoLandPolicy } from "../src/tasks/auto-land-policy";
import type { TaskJudgement } from "../src/tasks/checker";
import { acceptanceItems } from "../src/tasks/docs";
import { GATE_STALE_REASON, type TaskGateHooks } from "../src/tasks/gate";
import { landTask, type TaskLandOutcome } from "../src/tasks/land";
import { landKindOf, repoMatchesTask } from "../src/tasks/land-remote";
import type { TaskRow } from "../src/tasks/ledger";
import type { TaskLandRecord } from "../src/tasks/ledger-schema";
import { GATE_RUNNING_LINE, taskLandNote } from "../src/tasks/notify";
import { REVIEW_REALERT_MS, type TaskSweepDeps } from "../src/tasks/sweeper";
import { discordBinding, GUILD, makeHome, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import type { FakeDiscordCall } from "./helpers/discord-fake-transport";
import { testDaemon } from "./helpers/disk";
import { FakeGh } from "./helpers/fake-gh";
import { git, git as gitFixture, makeRepo } from "./helpers/git-fixtures";
import { assertAsyncProp } from "./helpers/prop";
import {
	added,
	BAND_POLICY,
	CH,
	embedOf,
	FREEZE,
	failedCheck,
	HANDOFF,
	header,
	inThread,
	MIN,
	PASSED,
	POLICY,
	type Post,
	posts,
	type Rig,
	reachedJudgement,
	reactions,
	rig,
	SUMMARY,
	T0,
	T1,
	T2,
	tempDir,
	textOf,
} from "./helpers/task-sweeper-harness";

describe("TaskSweeper: auto-land (taskAutoLand)", () => {
	const hasMergeButton = (post: Post | undefined): boolean =>
		JSON.stringify(post?.components ?? []).includes('"custom_id":"jabbu:task:merge:');

	/** A rig with the policy on, `repoMatches` answering `matched`, and `autoLand` answering `landed`. */
	function autoRig(
		opts: { matched?: boolean; landed?: (row: TaskRow) => Promise<TaskLandOutcome>; frozen?: boolean } = {},
		task: Partial<Pick<TaskRow, "host" | "risk">> = {},
	) {
		const calls = { autoLand: 0, repoMatches: 0, postsAtAutoLand: [] as number[], repos: [] as string[][] };
		const r: Rig = rig(
			{
				frozen: opts.frozen === true ? () => FREEZE : undefined,
				autoLandPolicy: () => POLICY,
				repoMatches: async (_row, repos) => {
					calls.repoMatches += 1;
					calls.repos.push([...repos]);
					return opts.matched ?? true;
				},
				autoLand: async (row) => {
					calls.autoLand += 1;
					calls.postsAtAutoLand.push(posts(r).length);
					return opts.landed === undefined ? HANDOFF : opts.landed(row);
				},
			},
			task,
		);
		return { r, calls };
	}

	test("AC-1: without taskAutoLand a task meeting every condition gets today's card and side effects, autoLand never called", async () => {
		const reached = reachedJudgement({ checks: PASSED });
		let autoLands = 0;
		let matches = 0;
		const off = rig({
			autoLandPolicy: () => undefined,
			repoMatches: async () => {
				matches += 1;
				return true;
			},
			autoLand: async () => {
				autoLands += 1;
				return HANDOFF;
			},
		});
		await off.sweep({ judgement: reached });
		// Today's sweeper: no auto-land dependencies at all.
		const today = rig();
		await today.sweep({ judgement: reached });

		expect(off.ledger.require(off.row.taskId).status).toBe("review");
		expect(added(off)).toEqual(["🔍"]);
		expect(reactions(off)).toEqual(reactions(today));
		expect(posts(off)).toHaveLength(1);
		expect(posts(off)).toEqual(posts(today));
		expect(hasMergeButton(posts(off)[0])).toBe(true);
		expect(textOf(posts(off)[0])).not.toContain("자동 머지");
		expect(autoLands).toBe(0);
		expect(matches).toBe(0);
		await off.sweeper.sweep();
		expect(posts(off)).toHaveLength(1);
		expect(autoLands).toBe(0);
	});

	test("AC-2: a local task meeting every condition: autoLand once, then one buttonless 🚚 card; the same reachKey again adds nothing", async () => {
		const { r, calls } = autoRig();
		await r.sweep({ judgement: reachedJudgement({ checks: PASSED }) });
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(added(r)).toEqual(["🔍"]);
		expect(calls.autoLand).toBe(1);
		expect(calls.postsAtAutoLand).toEqual([0]); // autoLand goes first, the card after it
		expect(calls.repos).toEqual([POLICY.repos]);
		expect(posts(r)).toHaveLength(1);
		const card = posts(r)[0];
		expect(card).toMatchObject(inThread(T1));
		expect(header(card)).toContain("🚚 자동 머지 · 모델 턴 · 로그 회전");
		expect(card?.components).toBeUndefined();
		expect(textOf(card)).not.toContain("<@100000000000000001>");
		expect(textOf(card)).not.toContain("*질문*");
		expect(textOf(card)).toContain("재실행 검사 1/1 통과");
		expect(textOf(card)).toContain(`• ${SUMMARY[0]}`);
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(calls.autoLand).toBe(1);
		expect(posts(r)).toHaveLength(1);
	});

	test("a reach while the daemon cannot land waits for the next sweep: no card, no transition, then lands once", async () => {
		let ready = false;
		let autoLands = 0;
		const r = rig({
			autoLandPolicy: () => POLICY,
			repoMatches: async () => true,
			autoLandReady: () => ready,
			autoLand: async () => {
				autoLands += 1;
				return HANDOFF;
			},
		});
		await r.sweep({ judgement: reachedJudgement({ checks: PASSED }) });
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		expect(posts(r)).toHaveLength(0);
		expect(autoLands).toBe(0);
		ready = true;
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(autoLands).toBe(1);
		expect(posts(r)).toHaveLength(1);
	});

	test("autoLand gets the task as it is after the reach: status review, not the swept working row", async () => {
		const seen: string[] = [];
		const { r } = autoRig({
			landed: async (row) => {
				seen.push(row.status);
				return HANDOFF;
			},
		});
		await r.sweep({ judgement: reachedJudgement({ checks: PASSED }) });
		expect(seen).toEqual(["review"]);
	});

	test("a reach autoLand lands all the way: check() reports done, not the stale review", async () => {
		const { r } = autoRig({
			landed: async (row) => {
				// The core landing behind `autoLand`: review → done, then the landed outcome.
				r.ledger.transition(row.taskId, "done", "core-land", "코어 착지 main abc1234");
				return { state: "landed", baseBranch: "main", sha: "a".repeat(40), notes: [] };
			},
		});
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		const result = await r.sweeper.check(r.ledger.require(r.row.taskId));
		expect(result.status).toBe("done");
		expect(r.ledger.require(r.row.taskId).status).toBe("done");
	});

	test.each<
		[
			string,
			{ matched?: boolean; frozen?: boolean },
			Partial<Pick<TaskRow, "host" | "risk">>,
			Partial<TaskJudgement>,
			string,
		]
	>([
		["① a remote host key", {}, { host: "wsl" }, { checks: PASSED }, "원격"],
		["② repoMatches false", { matched: false }, {}, { checks: PASSED }, "taskAutoLand.repos"],
		["③ risk above maxRisk", {}, { risk: "L3" }, { checks: PASSED }, "L3"],
		["④ no re-run check", {}, {}, { checks: [] }, "재실행 검사 없음"],
		["⑤ one re-run check failed", {}, {}, { checks: [...PASSED, failedCheck] }, "재실행 검사 실패"],
		["⑥ an integrity warning", {}, {}, { checks: PASSED, integrityWarnings: ["무결성 guard: x"] }, "무결성"],
		[
			"⑦ a shared commit evidence warning",
			{},
			{},
			{ checks: PASSED, evidence: { "AC-1": ["commit abc1234 feat"], "AC-2": ["commit abc1234 feat"] } },
			"공유 커밋",
		],
		[
			"⑧ an unfinished PROGRESS step",
			{},
			{},
			{
				checks: PASSED,
				steps: [
					{ id: "S1", text: "step 1", done: true },
					{ id: "S9", text: "review-work", done: false },
				],
			},
			"PROGRESS 미완료 단계",
		],
		["(freeze) the bot is frozen", { frozen: true }, {}, { checks: PASSED }, "동결 중"],
	])("AC-3 %s: no autoLand, one 머지 card with the '자동 머지 안 함' line", async (_name, opts, task, over, reason) => {
		const { r, calls } = autoRig(opts, task);
		await r.sweep({ judgement: reachedJudgement(over) });
		expect(calls.autoLand).toBe(0);
		expect(posts(r)).toHaveLength(1);
		const card = posts(r)[0];
		expect(header(card)).toContain("🔍 머지 대기 · 로그 회전");
		expect(hasMergeButton(card)).toBe(true);
		const skip = textOf(card)
			.split("\n")
			.find((line) => line.startsWith("자동 머지 안 함: "));
		expect(skip).toContain(reason);
		expect(embedOf(card)?.description).toContain("자동 머지 안 함: ");
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
		expect(calls.autoLand).toBe(0);
	});

	test.each<[TaskLandOutcome, string, boolean]>([
		[{ state: "landed", baseBranch: "main", sha: "a".repeat(40), notes: [] }, "✅ 자동 머지 완료", false],
		[
			{ state: "merged-not-pushed", baseBranch: "main", sha: "a".repeat(40), reason: "rejected", notes: [] },
			"⚠️ 자동 머지 · push 거부",
			false,
		],
		[{ state: "handoff", reason: "rebase 실패(충돌)" }, "🚚 자동 머지 · 모델 턴", false],
		[{ state: "in_flight" }, "🚚 자동 머지 · 이미 반영 중", false],
		[{ state: "blocked", reason: "동결 중" }, "🔍 머지 대기", true],
	])("task-core-land AC-6: autoLand %o posts exactly one card (%s)", async (outcome, title, button) => {
		const { r, calls } = autoRig({ landed: async () => outcome });
		await r.sweep({ judgement: reachedJudgement({ checks: PASSED }) });
		await r.sweeper.sweep();
		expect(calls.autoLand).toBe(1);
		expect(posts(r)).toHaveLength(1);
		expect(header(posts(r)[0])).toContain(title);
		expect(hasMergeButton(posts(r)[0])).toBe(button);
		if (outcome.state === "merged-not-pushed")
			expect(textOf(posts(r)[0])).toContain("push 거부: rejected — 손으로 push 필요");
		if (outcome.state === "blocked") expect(textOf(posts(r)[0])).toContain("자동 머지 안 함: ⛔ 반영 멈춤: 동결 중");
	});

	test("AC-7: a remote task (host set) never reaches repoMatches", async () => {
		const { r, calls } = autoRig({}, { host: "wsl" });
		await r.sweep({ judgement: reachedJudgement({ checks: PASSED }) });
		expect(calls.repoMatches).toBe(0);
		expect(calls.autoLand).toBe(0);
		expect(posts(r)).toHaveLength(1);
	});

	test.each<[string, () => Promise<TaskLandOutcome>]>([
		["returns not_accepted", async () => ({ state: "not_accepted" })],
		[
			"throws",
			async () => {
				throw new Error("marker post failed");
			},
		],
	])(
		"AC-4: autoLand %s: one 머지 card with the ⚠️ line, no 🚚 card; the other task goes on; a repeat sweep adds nothing",
		async (_name, failure) => {
			const { r, calls } = autoRig({
				landed: async (row) => (row.taskId === r.row.taskId ? failure() : HANDOFF),
			});
			const other = r.ledger.register({ ...r.row, host: null, acceptance: r.row.acceptance, threadRef: `${CH}:${T2}` });
			await r.sweep({ judgement: reachedJudgement({ checks: PASSED }) });
			expect(calls.autoLand).toBe(2);
			const first = posts(r).filter((p) => p.messageReference?.messageId === T1);
			expect(first).toHaveLength(1);
			expect(header(first[0])).toContain("🔍 머지 대기");
			expect(hasMergeButton(first[0])).toBe(true);
			expect(textOf(first[0]).split("\n")[0]).toStartWith("⚠️ 자동 머지를 시작하지 못해");
			expect(embedOf(first[0])?.description).toContain("⚠️ 자동 머지를 시작하지 못해");
			expect(posts(r).filter((p) => header(p).includes("🚚"))).toHaveLength(1); // the other task's
			const second = posts(r).filter((p) => p.messageReference?.messageId === T2);
			expect(second).toHaveLength(1);
			expect(header(second[0])).toContain("🚚 자동 머지");
			expect(r.ledger.require(r.row.taskId).status).toBe("review");
			expect(r.ledger.require(other.taskId).status).toBe("review");
			expect(r.warnings.map((w) => w.event)).toContain("task_autoland_failed");
			await r.sweeper.sweep();
			expect(calls.autoLand).toBe(2);
			expect(posts(r)).toHaveLength(2);
		},
	);

	// T-20261113-08 AC-5: after an apply code rollback `<home>/autoland.hold` stops auto-merge until the next good apply.
	test("autoland.hold: no autoLand, task_autoland_held logged, the 머지 card names the hold", async () => {
		let hold: string | undefined = "코드 롤백(apply 20261113-070000): revert 1234567";
		let autoLands = 0;
		const r: Rig = rig({
			autoLandPolicy: () => POLICY,
			repoMatches: async () => true,
			autoLandHold: () => hold,
			autoLand: async () => {
				autoLands += 1;
				return HANDOFF;
			},
		});
		await r.sweep({ judgement: reachedJudgement({ checks: PASSED }) });
		expect(autoLands).toBe(0);
		expect(r.infos.find((info) => info.event === "task_autoland_held")?.fields).toMatchObject({
			task: r.row.taskId,
			reason: hold,
		});
		expect(posts(r)).toHaveLength(1);
		expect(hasMergeButton(posts(r)[0])).toBe(true);
		expect(textOf(posts(r)[0])).toContain(`자동 머지 안 함: autoland.hold: ${hold}`);
		hold = undefined;
		await r.sweeper.sweep();
		expect(autoLands).toBe(0); // the reach was already reported; the owner's 머지 is not blocked by the hold
	});
});

describe("TaskSweeper: the confident band's ungated reach and the resumed gate (#reachedNotice · #resumeGate)", () => {
	const skipLine = (r: Rig): string | undefined =>
		posts(r)
			.flatMap((post) => textOf(post).split("\n"))
			.find((line) => line.startsWith("자동 머지 안 함: "));

	interface BandOpts {
		policy?: AutoLandPolicy;
		risk?: TaskRow["risk"];
		host?: TaskRow["host"];
		gatePending?: TaskSweepDeps["gatePending"];
		hold?: string;
		frozen?: boolean;
	}

	/** A rig with the band policy on, `repoMatches` answering matched, and `autoLand` recording the gate it was given. */
	function bandRig(opts: BandOpts = {}, outcome: TaskLandOutcome = HANDOFF) {
		const gates: Array<TaskGateHooks | undefined> = [];
		const r: Rig = rig(
			{
				autoLandPolicy: () => opts.policy ?? BAND_POLICY,
				repoMatches: async () => true,
				gatePending: opts.gatePending,
				autoLandHold: opts.hold === undefined ? undefined : () => opts.hold,
				frozen: opts.frozen === true ? () => FREEZE : undefined,
				autoLand: async (_row, gate) => {
					gates.push(gate);
					return outcome;
				},
			},
			{ risk: opts.risk, host: opts.host },
		);
		return { r, gates };
	}

	/** Puts the rig's fresh task straight into review, as a reach whose gate a restart cut off leaves it. */
	const inReview = (r: Rig): void => {
		r.ledger.transition(r.row.taskId, "review", "bot", "outcome reached AC 2/2");
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
	};

	test("#reachedNotice ①: in the band a task the plain policy holds for its missing review receipt lands ungated, with the gate hooks", async () => {
		// risk L3 is above the policy's maxRisk L2 and inside the confident band (L3): judged with `ungated`, not `policy`.
		const { r, gates } = bandRig({ risk: "L3" });
		await r.sweep({ judgement: reachedJudgement({ checks: PASSED }) });
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(gates).toHaveLength(1);
		const gate = gates[0];
		expect(gate?.judgement.reached).toBe(true);
		expect(typeof gate?.gating).toBe("function");
		expect(typeof gate?.ended).toBe("function");
		expect(posts(r)).toHaveLength(1);
		expect(header(posts(r)[0])).toContain("🚚 자동 머지 · 모델 턴");
		expect(textOf(posts(r)[0])).not.toContain("자동 머지 안 함");
		await r.sweeper.sweep();
		expect(gates).toHaveLength(1);
	});

	test("#reachedNotice ②: out of the band autoLand gets no gate; held anyway, the skipped card names the plain-policy reason", async () => {
		// No confident band at all: the gate hooks never exist.
		const plain = bandRig({ policy: POLICY });
		await plain.r.sweep({ judgement: reachedJudgement({ checks: PASSED }) });
		expect(plain.r.ledger.require(plain.r.row.taskId).status).toBe("review");
		expect(plain.gates).toHaveLength(1);
		expect(plain.gates[0]).toBeUndefined();
		expect(posts(plain.r)).toHaveLength(1);
		expect(header(posts(plain.r)[0])).toContain("🚚 자동 머지 · 모델 턴");

		// risk L4 is outside the band (L4 > confident L3) and above maxRisk: skipped, with the ungated (== plain) reason.
		const above = bandRig({ risk: "L4" });
		await above.r.sweep({ judgement: reachedJudgement({ checks: PASSED }) });
		expect(above.gates).toEqual([]);
		expect(posts(above.r)).toHaveLength(1);
		expect(skipLine(above.r)).toContain("위험 L4 > L2");
	});

	test("#reachedNotice ③: in the band but held by the ungated policy too (a failed re-run check): no autoLand, one skipped card", async () => {
		const { r, gates } = bandRig({ risk: "L3" });
		await r.sweep({ judgement: reachedJudgement({ checks: [...PASSED, failedCheck] }) });
		expect(gates).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(posts(r)).toHaveLength(1);
		expect(skipLine(r)).toContain("재실행 검사 실패 1/2");
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
	});

	test("#reachedNotice ③a: the skipped card names only the ungated reason — no receipt absences before the gate ran", async () => {
		const { r, gates } = bandRig({ risk: "L3" });
		await r.sweep({ judgement: reachedJudgement({ checks: [...PASSED, failedCheck] }) });
		expect(gates).toEqual([]);
		expect(skipLine(r)).toContain("재실행 검사 실패 1/2");
		expect(skipLine(r)).not.toContain("독립 리뷰 없음");
		expect(skipLine(r)).not.toContain("실행 QA 없음");
	});

	test("#resumeGate ④: a review task with a cut-off gate is judged again and its gate restarted; held, one skipped card", async () => {
		const { r, gates } = bandRig(
			{ risk: "L3", gatePending: async () => true },
			{ state: "held", reasons: ["QA 영수증 없음"] },
		);
		inReview(r);
		await r.sweeper.sweep();
		expect(r.evaluations.count).toBe(1); // the checks ran again for the subject
		expect(gates).toHaveLength(1);
		expect(gates[0]?.judgement.reached).toBe(true);
		expect(r.infos).toContainEqual({ event: "task_gate_resumed", fields: { task: r.row.taskId, state: "held" } });
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(posts(r)).toHaveLength(1);
		expect(skipLine(r)).toContain("QA 영수증 없음");
	});

	test.each<[string, BandOpts]>([
		["gatePending false", { gatePending: async () => false }],
		["autoland.hold 있음", { hold: "코드 롤백(apply 20261119-010000)" }],
		["동결 중", { frozen: true }],
		["원격 host TASK", { host: "wsl" }],
		["밴드 밖(정책에 confident 없음)", { policy: POLICY }],
	])("#resumeGate ⑤: %s → autoLand 0회, 카드 없음", async (_name, opts) => {
		const { r, gates } = bandRig({ ...opts, risk: "L3", gatePending: opts.gatePending ?? (async () => true) });
		inReview(r);
		await r.sweeper.sweep();
		expect(gates).toEqual([]);
		expect(posts(r)).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
	});
	test("#resumeGate ⑥: a review task whose judgement no longer reaches does not restart the gate", async () => {
		const { r, gates } = bandRig({ risk: "L3", gatePending: async () => true });
		inReview(r);
		await r.sweep({ judgement: reachedJudgement({ reached: false, problems: ["AC-1: 조건"] }) });
		expect(r.evaluations.count).toBe(1); // the checks ran again for the subject
		expect(gates).toEqual([]);
		expect(posts(r)).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
	});

	test("property (r61 F1): #resumeGate restarts the gate exactly when the re-judgement reaches", async () => {
		await assertAsyncProp(
			fc.asyncProperty(fc.boolean(), async (reached) => {
				const { r, gates } = bandRig({ risk: "L3", gatePending: async () => true });
				inReview(r);
				await r.sweep({
					judgement: reachedJudgement({ reached, problems: reached ? [] : ["AC-1: 조건"], checks: PASSED }),
				});
				expect(gates).toHaveLength(reached ? 1 : 0);
			}),
		);
	});
});

describe("TaskSweeper: r53 F1 — a manually resumed task announces its re-reach", () => {
	function resumedRig() {
		let autoLands = 0;
		const r = rig({
			autoLandPolicy: () => POLICY,
			repoMatches: async () => true,
			autoLand: async () => {
				autoLands += 1;
				return { state: "handoff", reason: "첫 도달" };
			},
		});
		const resume = () => {
			// What resumeTask does on a manual resume: review → working, plus a `resume:` mark.
			r.ledger.transition(r.row.taskId, "working", "bot", "resume dispatch");
			r.ledger.recordNotice(r.row.taskId, `resume:${r.clock.ms}`);
		};
		return { r, resume, autoLands: () => autoLands };
	}

	test("수동 재개(review → working) 뒤 같은 reachKey로 다시 도달하면 reached 카드가 다시 나가고 autoLand가 다시 불린다", async () => {
		// The auto-land gate refuses a check-less judgement ("재실행 검사 없음"), so the autoLand call is observed
		// with one passing check; the resume escape itself is key-agnostic — the same key re-reaches either way.
		const { r, resume, autoLands } = resumedRig();
		await r.sweep({ judgement: reachedJudgement({ checks: PASSED }) });
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(autoLands()).toBe(1);
		const cards = posts(r).length;
		resume();
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(autoLands()).toBe(2);
		expect(posts(r)).toHaveLength(cards + 1);
		// A further sweep over the reviewed task announces nothing more.
		await r.sweeper.sweep();
		expect(autoLands()).toBe(2);
		expect(posts(r)).toHaveLength(cards + 1);
	});

	test("검사 없는 TASK도 같다: 재개 뒤 같은 키 재도달에 reached 카드가 다시 나간다(autoLand는 설계상 0회)", async () => {
		const { r, resume, autoLands } = resumedRig();
		await r.sweep({ judgement: reachedJudgement() });
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(posts(r)).toHaveLength(1);
		expect(autoLands()).toBe(0);
		resume();
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(posts(r)).toHaveLength(2);
		expect(autoLands()).toBe(0);
	});
});

describe("TaskSweeper: [TASK] PR 착지의 카드(AC-18)와 레코드 상태(AC-20)", () => {
	const URL = "https://github.com/acme/widgets/pull/7";
	const PR_OPEN: TaskLandOutcome = { state: "pr-open", url: URL };
	const REWORK: TaskLandOutcome = { state: "rework", reason: "CI 실패: test" };
	const hasButton = (post: Post | undefined): boolean => JSON.stringify(post?.components ?? []).includes("custom_id");
	const everyText = (post: Post | undefined): string => `${textOf(post)}\n${JSON.stringify(post?.embeds ?? [])}`;

	function autoRig(landed: TaskLandOutcome) {
		const calls = { autoLand: 0 };
		const r = rig({
			autoLandPolicy: () => POLICY,
			repoMatches: async () => true,
			autoLand: async () => {
				calls.autoLand += 1;
				return landed;
			},
		});
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		return { r, calls };
	}

	test("AC-18 taskLandNote는 pr-open·rework를 포함한 모든 결과 상태에 문구를 돌려주고, pr 상태 문구는 ff 머지·push origin을 말하지 않는다", () => {
		const outcomes: TaskLandOutcome[] = [
			{ state: "landed", baseBranch: "main", sha: "a".repeat(40), pushed: "origin/main", notes: [] },
			{ state: "merged-not-pushed", baseBranch: "main", sha: "a".repeat(40), reason: "거부", notes: [] },
			{ state: "handoff", reason: "worktree 없음" },
			{ state: "blocked", reason: "누출 검사 실패" },
			{ state: "in_flight" },
			{ state: "not_accepted" },
			{ state: "gating" },
			{ state: "held", reasons: ["동결 중"] },
			PR_OPEN,
			REWORK,
		];
		for (const outcome of outcomes) {
			expect(taskLandNote(outcome).trim().length).toBeGreaterThan(0);
		}
		expect(taskLandNote(PR_OPEN)).toContain(URL);
		expect(taskLandNote(REWORK)).toContain("CI 실패: test");
		for (const outcome of [PR_OPEN, REWORK]) {
			expect(taskLandNote(outcome)).not.toMatch(/ff merge|ff 머지|push origin/);
		}
	});

	test("AC-18 pr 모드 도달 카드는 ff 머지·push 문구 없이 PR 문구를 쓰고, ff 모드 카드는 그대로다", async () => {
		const pr = rig({ landKind: async () => "pr" });
		pr.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		await pr.sweeper.sweep();
		const ff = rig({ landKind: async () => "ff" });
		ff.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		await ff.sweeper.sweep();
		expect(posts(pr)).toHaveLength(1);
		expect(everyText(posts(pr)[0])).not.toMatch(/ff merge|ff 머지|push|close→merge/);
		expect(everyText(posts(pr)[0])).toContain("PR");
		expect(hasButton(posts(pr)[0])).toBe(true);
		expect(everyText(posts(ff)[0])).toContain("ff merge");
		expect(everyText(posts(ff)[0])).toContain("push");
	});

	test("AC-18 pr-open: 자동 머지 카드(🔄 자동 머지 · PR 열림) 한 번, 버튼·질문 없음, 다음 틱은 카드를 더 올리지 않는다", async () => {
		const { r, calls } = autoRig(PR_OPEN);
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(posts(r)).toHaveLength(1);
		const card = posts(r)[0];
		expect(header(card)).toBe("🔄 자동 머지 · PR 열림 · 로그 회전");
		expect(hasButton(card)).toBe(false);
		expect(everyText(card)).toContain(URL);
		expect(everyText(card)).not.toContain("*질문*");
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(calls.autoLand).toBe(1);
		expect(posts(r)).toHaveLength(1);
	});

	test("AC-18 rework: 스위퍼 #reachedNotice는 스레드에 카드를 올리지 않는다(워커 반송은 코어가 알린다)", async () => {
		const { r, calls } = autoRig(REWORK);
		const [result] = await r.sweeper.sweep();
		expect(result?.actions).toContain("auto-merge rework");
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(posts(r)).toHaveLength(0);
		await r.sweeper.sweep();
		expect(calls.autoLand).toBe(1);
		expect(posts(r)).toHaveLength(0);
	});

	test("AC-18 게이트 ended rework: 새 카드 없이 gating 카드의 버튼만 빠지고 줄이 반송 문구로 바뀐다", async () => {
		const r = rig(
			{
				autoLandPolicy: () => BAND_POLICY,
				repoMatches: async () => true,
				autoLand: async (_row, gate) => {
					const card = await gate?.gating();
					await gate?.ended({ gate: null, blockers: [], landed: REWORK }, card);
					return { state: "gating" };
				},
			},
			{ risk: "L3" },
		);
		await r.sweep({ judgement: reachedJudgement({ checks: PASSED }) });
		// The running card is the only post; its button is gone and the running line is the rework line.
		expect(posts(r)).toHaveLength(1);
		expect(hasButton(posts(r)[0])).toBe(true);
		const edits = r.transport.calls.filter((c) => c.method === "editMessage");
		expect(edits).toHaveLength(1);
		const edit = edits[0] as Extract<FakeDiscordCall, { method: "editMessage" }>;
		expect(edit.components).toEqual([]);
		expect(JSON.stringify(edit.embeds)).toContain(taskLandNote(REWORK));
		expect(JSON.stringify(edit.embeds)).not.toContain("자동 머지 완료");
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
	});

	test("AC-18 게이트 ended stopped: 새 카드 없이 gating 카드의 버튼만 빠지고 줄이 중단 문구로 바뀐다", async () => {
		const r = rig(
			{
				autoLandPolicy: () => BAND_POLICY,
				repoMatches: async () => true,
				autoLand: async (_row, gate) => {
					const card = await gate?.gating();
					await gate?.ended({ gate: null, blockers: [GATE_STALE_REASON] }, card);
					return { state: "gating" };
				},
			},
			{ risk: "L3" },
		);
		await r.sweep({ judgement: reachedJudgement({ checks: PASSED }) });
		// The running card is the only post; its button is gone and the running line is the stop reason.
		expect(posts(r)).toHaveLength(1);
		expect(hasButton(posts(r)[0])).toBe(true);
		const edits = r.transport.calls.filter((c) => c.method === "editMessage");
		expect(edits).toHaveLength(1);
		const edit = edits[0] as Extract<FakeDiscordCall, { method: "editMessage" }>;
		expect(edit.components).toEqual([]);
		expect(JSON.stringify(edit.embeds)).toContain(GATE_STALE_REASON);
		expect(JSON.stringify(edit.embeds)).not.toContain(GATE_RUNNING_LINE);
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
	});

	const OTHER_STATES = ["blocked", "held", "rework"] as const;
	const SHA = "a".repeat(40);

	/** A review task of `rig` whose `land_json` is `state`; returns the sweep's PR poll calls. */
	function landed(
		state: "active" | "blocked" | "held" | "rework",
		over: Parameters<typeof rig>[1] = {},
		deps: Parameters<typeof rig>[0] = {},
	) {
		const polls: string[] = [];
		const gates = { pending: 0, autoLand: 0 };
		const r = rig(
			{
				pollTaskPrLand: async (row) => {
					polls.push(row.taskId);
				},
				gatePending: async () => {
					gates.pending += 1;
					return true;
				},
				autoLand: async () => {
					gates.autoLand += 1;
					return { state: "handoff", reason: "x" };
				},
				...deps,
			},
			over,
		);
		r.ledger.transition(r.row.taskId, "review", "bot", "outcome reached AC 2/2");
		r.ledger.setLand(r.row.taskId, {
			mode: "pr",
			state,
			requestedBy: "auto",
			sha: SHA,
			baseBranch: "main",
			prLand: { branch: r.row.branch, step: "pr-created", number: 7, url: URL, slug: "acme/widgets", pushedSha: SHA },
		});
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		return { r, polls, gates };
	}

	const reAlerts = (r: Rig) => posts(r).filter((post) => textOf(post).includes("리뷰 대기"));

	test.each(OTHER_STATES)(
		"AC-20 레코드 상태 %s: 스위퍼는 폴링하지 않고 24시간 재알림은 평소대로 나간다",
		async (state) => {
			const { r, polls } = landed(state);
			await r.sweeper.sweep();
			expect(polls).toEqual([]);
			expect(reAlerts(r)).toHaveLength(0);
			r.clock.ms = T0 + REVIEW_REALERT_MS + 3 * MIN;
			const [result] = await r.sweeper.sweep();
			expect(result?.actions).toEqual(["review re-alert"]);
			expect(reAlerts(r)).toHaveLength(1);
			r.clock.ms = T0 + REVIEW_REALERT_MS + 6 * MIN;
			await r.sweeper.sweep();
			expect(polls).toEqual([]);
			expect(reAlerts(r)).toHaveLength(1);
			expect(r.ledger.require(r.row.taskId).land?.state).toBe(state);
		},
	);

	test("AC-20 레코드 상태 active: 재알림 없이 틱마다 poll만 부른다", async () => {
		const { r, polls } = landed("active");
		await r.sweeper.sweep();
		const [result] = await r.sweep({ at: T0 + REVIEW_REALERT_MS + 3 * MIN });
		expect(result).toMatchObject({ actions: ["pr land poll"], summary: "PR 반영 진행 중" });
		r.clock.ms = T0 + 3 * REVIEW_REALERT_MS;
		await r.sweeper.sweep();
		expect(polls).toEqual([r.row.taskId, r.row.taskId, r.row.taskId]);
		expect(posts(r)).toHaveLength(0);
	});

	test.each(["active", ...OTHER_STATES] as const)(
		"AC-20 레코드 상태 %s: land가 있는 로컬 L3(확신도 밴드) TASK는 gatePending이 참이어도 게이트를 다시 띄우지 않는다",
		async (state) => {
			const { r, gates, polls } = landed(
				state,
				{ risk: "L3" },
				{ autoLandPolicy: () => BAND_POLICY, repoMatches: async () => true },
			);
			await r.sweeper.sweep();
			r.clock.ms = T0 + REVIEW_REALERT_MS + 3 * MIN;
			await r.sweeper.sweep();
			expect(gates).toEqual({ pending: 0, autoLand: 0 });
			// `active` only has the PR read (once per tick); the other states are left alone.
			expect(polls).toHaveLength(state === "active" ? 2 : 0);
			expect(r.evaluations.count).toBe(0);
		},
	);

	test("AC-20 레코드 상태 없음(land null): 같은 L3 TASK는 게이트 재개를 평소대로 묻는다(위 시험의 대조)", async () => {
		const { r, gates } = landed(
			"active",
			{ risk: "L3" },
			{ autoLandPolicy: () => BAND_POLICY, repoMatches: async () => true },
		);
		r.ledger.setLand(r.row.taskId, null);
		await r.sweeper.sweep();
		expect(gates.pending).toBe(1);
		expect(gates.autoLand).toBe(1);
	});
});

describe("TaskSweeper: 원격 pr TASK의 repoMatched(AC-11f)", () => {
	const roots: string[] = [];
	afterEach(() => {
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	function repoDir(): string {
		const repo = tempDir("jabbu-remote-pr-");
		roots.push(repo);
		gitFixture(repo, "init", "-q", "-b", "main");
		writeFileSync(join(repo, "README.md"), "hello\n");
		gitFixture(repo, "add", "README.md");
		gitFixture(repo, "commit", "-q", "-m", "init");
		return repo;
	}

	/** The sweeper's own `landKind`/`repoMatches` (the daemon's functions) over a config naming the task's repository `/r/repo` on `wsl` (`remotes`, or `dispatchHosts.repos` alone). */
	function remoteRig(
		mode: "pr" | "ff",
		localRepo: string,
		repos: string[],
		task: Parameters<typeof rig>[1] = {},
		band = false,
		mapping: "remotes" | "repos" | "reposOnly" | "none" = "remotes",
	) {
		const useRepos = mapping === "repos" || mapping === "reposOnly";
		const landEntry = mapping === "remotes" ? { mode, remotes: { wsl: "/r/repo" } } : { mode };
		const config = {
			dispatchHosts: {
				wsl: { ssh: "wsl-ssh", workDir: "/w", ...(useRepos ? { repos: { [localRepo]: "/r/repo" } } : {}) },
			},
			...(mapping === "reposOnly" ? {} : { lanes: { land: { [localRepo]: landEntry } } }),
		};
		const landed = { autoLand: 0 };
		const r = rig(
			{
				autoLandPolicy: (): AutoLandPolicy => ({
					repos,
					maxRisk: "L2",
					...(band
						? { review: { model: "review-model", timeoutMs: 60_000, confident: { maxRisk: "L3", minConfidence: 0.8 } } }
						: {}),
				}),
				landKind: (row) => landKindOf(config, row),
				repoMatches: (row, list) => repoMatchesTask(config, row, list),
				autoLand: async () => {
					landed.autoLand += 1;
					return { state: "handoff", reason: "x" };
				},
			},
			{ host: "wsl", ...task },
		);
		r.next.value = { ok: true, judgement: reachedJudgement({ checks: PASSED }) };
		return { r, landed };
	}

	const everything = (r: Rig): string => JSON.stringify(posts(r));

	test("원격 pr: repos 안의 localRepo면 스위퍼 카드에 '저장소가 taskAutoLand.repos 밖'도 '원격 호스트'도 없고 autoLand가 불린다", async () => {
		const local = repoDir();
		const { r, landed } = remoteRig("pr", local, [local]);
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(1);
		expect(everything(r)).not.toContain("저장소가 taskAutoLand.repos 밖");
		expect(everything(r)).not.toContain("원격 호스트");
	});

	test("원격 pr: repos 밖의 localRepo면 스위퍼 카드가 '저장소가 taskAutoLand.repos 밖'으로 막고 autoLand는 0회", async () => {
		const local = repoDir();
		const other = repoDir();
		const { r, landed } = remoteRig("pr", local, [other]);
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(0);
		expect(everything(r)).toContain("저장소가 taskAutoLand.repos 밖");
		expect(everything(r)).not.toContain("원격 호스트");
	});

	test("원격 pr: 비교 대상은 원격 경로(/r/repo)가 아니라 localRepo다 — 원격 경로가 repos에 있어도 localRepo가 밖이면 막힌다", async () => {
		const local = repoDir();
		const { r, landed } = remoteRig("pr", local, ["/r/repo"]);
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(0);
		expect(everything(r)).toContain("저장소가 taskAutoLand.repos 밖");
	});

	test("원격 ff: repos 안의 localRepo면 '원격 호스트' 사유 없이 autoLand가 불린다(AC-2)", async () => {
		const local = repoDir();
		const { r, landed } = remoteRig("ff", local, [local]);
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(1);
		expect(everything(r)).not.toContain("원격 호스트");
		expect(everything(r)).not.toContain("저장소가 taskAutoLand.repos 밖");
	});

	test("원격 ff: dispatchHosts.repos만 있는 매핑(remotes 없음)도 '원격 호스트' 없이 autoLand가 불린다(AC-1)", async () => {
		const local = repoDir();
		const { r, landed } = remoteRig("ff", local, [local], {}, false, "repos");
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(1);
		expect(everything(r)).not.toContain("원격 호스트");
	});

	test("원격 ff: localRepo가 repos 밖이면 '저장소가 taskAutoLand.repos 밖'으로 막고 autoLand는 0회", async () => {
		const local = repoDir();
		const other = repoDir();
		const { r, landed } = remoteRig("ff", local, [other]);
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(0);
		expect(everything(r)).toContain("저장소가 taskAutoLand.repos 밖");
		expect(everything(r)).not.toContain("원격 호스트");
	});

	test("원격 pr 밴드(L3): 확신도 밴드 위험이면 repos 안·pr 모드여도 스위퍼 카드는 '원격 호스트' 사유로 막고 autoLand는 0회", async () => {
		const local = repoDir();
		const { r, landed } = remoteRig("pr", local, [local], { risk: "L3" }, true);
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(0);
		expect(everything(r)).toContain("원격 호스트(wsl) TASK");
		expect(everything(r)).not.toContain("저장소가 taskAutoLand.repos 밖");
		expect(posts(r)).toHaveLength(1);
	});

	test("원격 ff: lanes.land 없이 dispatchHosts.repos만 매핑돼도 autoLand가 불린다(AC-2)", async () => {
		const local = repoDir();
		const { r, landed } = remoteRig("ff", local, [local], {}, false, "reposOnly");
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(1);
		expect(everything(r)).not.toContain("원격 호스트");
	});

	test("원격 미매핑 거부: remotes·repos 모두 없는 원격 TASK는 '원격 호스트' 사유로 거부하고 autoLand는 0회", async () => {
		const local = repoDir();
		const { r, landed } = remoteRig("pr", local, [local], {}, false, "none");
		await r.sweeper.sweep();
		expect(landed.autoLand).toBe(0);
		expect(everything(r)).toContain("원격 호스트(wsl) TASK");
	});
});

describe("task-pr-land-recovery", () => {
	// AC-10: a [TASK] PR landing whose process dies at any point finishes on the next daemon from its saved `land_json`,
	// through the sweep's tick alone (no owner button, no new reach), with no second PR, no second merge and no judgement
	// again (the death is `prLand.seams.crash` throwing, as in
	// test/lane-pr-land-recovery.test.ts). The fake `gh`, the bare repository (the remote) and the daemon's home live on.

	const SLUG = "acme/widgets";
	const GITHUB_URL = `https://github.com/${SLUG}.git`;
	const CHANNEL = "111111111111111111";
	const THREAD = "222222222222222222";

	/** The process death: a distinct error so a test can tell it from a real failure. */
	class Died extends Error {
		constructor(readonly point: PrLandCrashPoint) {
			super(`process died at ${point}`);
		}
	}

	let scratch: string[];
	let repos: string[];
	let homes: TestHome[];
	let daemons: Daemon[];

	beforeEach(() => {
		scratch = [];
		repos = [];
		homes = [];
		daemons = [];
	});

	afterEach(async () => {
		for (const daemon of daemons) await daemon.stop();
		for (const home of homes) home.remove();
		for (const dir of [...scratch, ...repos]) rmSync(dir, { recursive: true, force: true });
	});

	function tempDir(prefix: string): string {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
		scratch.push(dir);
		return dir;
	}

	/** What a daemon of this test needs from its world. */
	interface World {
		home: TestHome;
		repo: string;
		bare: string;
		recordsRepo: string;
		gitleaks: string;
		fake: FakeGh;
		taskId: string;
		worktree: string;
		branch: string;
		sha: string;
	}

	const clockState = { skew: 0 };
	const clock = { now: () => Date.now() + clockState.skew };
	const judged = { calls: 0 };
	/** The crash points that fired (each run dies at most once). */
	const deaths: PrLandCrashPoint[] = [];

	/** A repository on `main` whose `origin` is a GitHub address backed by a bare repository, with one [TASK] reached in review. */
	async function boot(): Promise<{ world: World; start: (crashAt: PrLandCrashPoint | undefined) => Promise<Daemon> }> {
		clockState.skew = 0;
		judged.calls = 0;
		deaths.length = 0;
		const home = makeHome("jabbu-task-pr-recovery-");
		homes.push(home);
		const repo = makeRepo(repos);
		// A `.git` suffix: the task landing refuses a `origin` that may be a live checkout.
		const bare = join(tempDir("jabbu-task-pr-bare-"), "origin.git");
		mkdirSync(bare);
		git(bare, "init", "-q", "--bare");
		git(repo, "remote", "add", "origin", GITHUB_URL);
		git(repo, "config", `url.${bare}.insteadOf`, GITHUB_URL);
		git(repo, "push", "-q", "origin", "main");
		const recordsRepo = makeRepo(repos, "jabbu-task-pr-records-");
		mkdirSync(join(recordsRepo, "release"));
		writeFileSync(join(recordsRepo, "release", "denylist.txt"), "# none\nplanted-owner-marker-7310\n");
		const gitleaks = join(tempDir("jabbu-task-pr-gitleaks-"), "gitleaks");
		writeFileSync(gitleaks, "#!/bin/sh\nexit 0\n");
		chmodSync(gitleaks, 0o755);
		const fake = new FakeGh({ slug: SLUG, bare });
		const sessions = new FakeSessionStore();
		const config = {
			...home.config,
			herdr: {},
			recordsRepo,
			lanes: { land: { [repo]: { mode: "pr" as const } } },
		};
		const transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		transport.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD });
		const start = async (crashAt: PrLandCrashPoint | undefined): Promise<Daemon> => {
			const daemon = testDaemon({
				config,
				channels: [discordBinding(transport)],
				clock,
				log: createLogger({ sink: () => undefined, clock, redact }),
				taskSweepMs: 0,
				gateSweepMs: 0,
				herdrRun: async () => ({ code: 0, stdout: JSON.stringify({ result: { agents: [] } }), timedOut: false }),
				driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
				// The re-judgement is counted: a recovery must never run it.
				taskLand: (row, deps) =>
					landTask(row, {
						...deps,
						judge: async () => {
							judged.calls += 1;
							return {
								ok: true,
								judgement: { problems: [], integrityWarnings: [] } as Partial<TaskJudgement> as TaskJudgement,
							};
						},
					}),
				prLand: {
					tools: fake.tools,
					seams: {
						git: (args) => fake.tools.git(args, { cwd: repo, signal: AbortSignal.timeout(60_000) }),
						checkLeaks,
						gitleaks,
						crash: (point) => {
							if (point === crashAt && deaths.length === 0) {
								deaths.push(point);
								throw new Died(point);
							}
						},
					},
				},
			});
			daemons.push(daemon);
			await daemon.start();
			return daemon;
		};
		const first = await start(undefined);
		const row = first.store.tasks.register({
			title: "로그 회전",
			risk: "L2",
			originKey: `discord/ch/${CHANNEL}/t/${THREAD}`,
			threadRef: `${CHANNEL}:${THREAD}`,
			host: null,
			repo,
			acceptance: acceptanceItems(["하나", "둘"]),
		});
		git(repo, "worktree", "add", "-q", "-b", row.branch, row.worktree, "main");
		writeFileSync(join(row.worktree, "a.txt"), "a\n");
		git(row.worktree, "add", "--", "a.txt");
		git(row.worktree, "commit", "-q", "-m", "add a.txt");
		const sha = git(row.worktree, "rev-parse", "HEAD");
		first.store.tasks.setBaseSha(row.taskId, git(repo, "rev-parse", "main"));
		first.store.tasks.transition(row.taskId, "review", "bot");
		fake.setCi(sha, "success");
		scratch.push(row.worktree);
		await first.stop();
		daemons.splice(daemons.indexOf(first), 1);
		return {
			world: {
				home,
				repo,
				bare,
				recordsRepo,
				gitleaks,
				fake,
				taskId: row.taskId,
				worktree: row.worktree,
				branch: row.branch,
				sha,
			},
			start,
		};
	}

	/** Ticks the sweep with the clock moved past the poll interval each time, until `done` or the bound. */
	async function sweepUntil(daemon: Daemon, done: () => boolean, max = 8): Promise<number> {
		for (let ticks = 1; ticks <= max; ticks++) {
			clockState.skew += PR_LAND_POLL_MS * 2;
			await daemon.sweepTasks();
			if (done()) return ticks;
		}
		return max;
	}

	// What the saved record has when the process dies at the point, and whether it carries `pushedSha`.
	const POINTS: ReadonlyArray<{
		point: PrLandCrashPoint;
		step: NonNullable<TaskLandRecord["prLand"]["step"]>;
		pushedSha: boolean;
		moment: string;
	}> = [
		{ point: "leak-checked", step: "leak-checked", pushedSha: false, moment: "누출 검사 기록 직후, push 전" },
		{ point: "push-done", step: "leak-checked", pushedSha: false, moment: "push 직후, 기록 전" },
		{ point: "pushed", step: "pushed", pushedSha: true, moment: "pushed 기록 직후, PR 만들기 전" },
		{ point: "create-done", step: "pushed", pushedSha: true, moment: "pr create 직후, 번호 기록 전" },
		{ point: "pr-created", step: "pr-created", pushedSha: true, moment: "PR 번호 기록 직후" },
		{ point: "ci-green", step: "ci-green", pushedSha: true, moment: "CI 초록 기록 직후" },
		{ point: "merging", step: "merging", pushedSha: true, moment: "머지 기록 직후, gh pr merge 전" },
		{ point: "merge-done", step: "merging", pushedSha: true, moment: "머지 직후, merged 기록 전" },
		{ point: "merged", step: "merged", pushedSha: true, moment: "merged 기록 직후, 로컬 ff 전" },
		{ point: "ff-done", step: "merged", pushedSha: true, moment: "로컬 ff 직후, synced 기록 전" },
		{ point: "synced", step: "synced", pushedSha: true, moment: "synced 기록 직후, 정리 전" },
	];

	describe("AC-10 복구: 죽었다 살아난 데몬이 스위퍼 틱만으로 한 번만 착지한다", () => {
		for (const { point, step, pushedSha, moment } of POINTS) {
			test(`AC-10 ${moment} (${point}, step ${step})`, async () => {
				const { world: w, start } = await boot();
				const baseBefore = git(w.bare, "rev-parse", "main");

				// The first process: the landing call, then sweep ticks until it dies at `point`.
				const doomed = await start(point);
				const row = doomed.store.tasks.require(w.taskId);
				await doomed.autoLand(row);
				for (let ticks = 0; ticks < 8 && deaths.length === 0; ticks++) {
					clockState.skew += PR_LAND_POLL_MS * 2;
					await doomed.sweepTasks();
				}
				expect(deaths).toEqual([point]);
				const record = doomed.store.tasks.require(w.taskId).land;
				expect(record).not.toBeNull();
				expect(record).toMatchObject({ mode: "pr", state: "active", sha: w.sha, baseBranch: "main" });
				expect(record?.prLand.step).toBe(step);
				expect(record?.prLand.pushedSha !== undefined).toBe(pushedSha);
				expect(doomed.store.tasks.require(w.taskId).status).toBe("review");
				await doomed.stop();
				daemons.splice(daemons.indexOf(doomed), 1);

				// The next process: nothing but the sweep tick (no button, no new reach).
				const judgedBefore = judged.calls;
				const revived = await start(undefined);
				const ticks = await sweepUntil(revived, () => revived.store.tasks.require(w.taskId).status === "done");
				expect(ticks).toBeLessThan(8);
				const finished = revived.store.tasks.require(w.taskId);
				expect(finished.status).toBe("done");
				expect(revived.store.tasks.history(w.taskId).at(-1)).toMatchObject({ toStatus: "done", actor: "core-land" });
				// No re-judgement, and nothing went in as an owner turn ("머지해" or a button).
				expect(judged.calls).toBe(judgedBefore);
				expect(revived.store.listInbound()).toHaveLength(0);
				// One PR, created once; one successful merge, so one squash commit on the remote base.
				expect(w.fake.callsOf("gh", "pr", "create")).toHaveLength(1);
				expect(w.fake.prs).toHaveLength(1);
				const merged = w.fake.prs.filter((pr) => pr.state === "MERGED");
				expect(merged).toHaveLength(1);
				expect(w.fake.callsOf("gh", "pr", "merge")).toHaveLength(1);
				expect(git(w.bare, "rev-list", "--count", `${baseBefore}..main`)).toBe("1");
				expect(git(w.bare, "rev-parse", "main")).toBe(merged[0]?.mergeCommit as string);
				// The branch was pushed without force; local base == remote base; worktree and branch are gone.
				expect(w.fake.callsOf("git", "push").every((call) => !call.argv.includes("--force"))).toBe(true);
				expect(git(w.repo, "rev-parse", "main")).toBe(git(w.bare, "rev-parse", "main"));
				expect(existsSync(w.worktree)).toBe(false);
				expect(git(w.repo, "branch", "--list", w.branch)).toBe("");
			});
		}
	});
});
