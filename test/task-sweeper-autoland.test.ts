import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import type { AutoLandPolicy } from "../src/tasks/auto-land-policy";
import type { TaskJudgement } from "../src/tasks/checker";
import type { TaskGateHooks } from "../src/tasks/gate";
import type { TaskLandOutcome } from "../src/tasks/land";
import type { TaskRow } from "../src/tasks/ledger";
import type { TaskSweepDeps } from "../src/tasks/sweeper";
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
	PASSED,
	POLICY,
	type Post,
	posts,
	type Rig,
	reachedJudgement,
	reactions,
	rig,
	SUMMARY,
	T1,
	T2,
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
