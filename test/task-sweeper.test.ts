import { describe, expect, test } from "bun:test";
import { checkTask, type TaskJudgement } from "../src/tasks/checker";
import type { TaskLedger } from "../src/tasks/ledger";
import { localIso } from "../src/time";
import {
	added,
	blocked,
	embedOf,
	inThread,
	judgement,
	posts,
	type Rig,
	reachedCard,
	reachedJudgement,
	reactions,
	registerTask,
	rig,
	SUMMARY,
	T0,
	T1,
	T2,
	T3,
	textOf,
} from "./helpers/task-sweeper-harness";

describe("TaskSweeper: Outcome and blocked cards", () => {
	test("a review task's PR is polled before the active tasks are judged", async () => {
		const order: string[] = [];
		const r = rig({
			evaluate: async (row) => {
				order.push(`eval:${row.taskId}`);
				return { ok: true, judgement: judgement() };
			},
			pollTaskPrLand: async (row) => {
				order.push(`poll:${row.taskId}`);
			},
		});
		const second = registerTask(r.ledger, T2, { title: "둘" });
		r.ledger.setLand(r.row.taskId, {
			mode: "pr",
			state: "active",
			requestedBy: "owner",
			prLand: { branch: r.row.branch },
		});
		r.ledger.transition(r.row.taskId, "review", "bot");
		await r.sweeper.sweep();
		expect(order).toEqual([`poll:${r.row.taskId}`, `eval:${second.taskId}`]);
	});

	test("a due task is judged before tasks with nothing new, in creation order otherwise", async () => {
		const order: string[] = [];
		const r = rig({
			evaluate: async (row) => {
				order.push(row.taskId);
				return { ok: true, judgement: judgement() };
			},
		});
		const second = registerTask(r.ledger, T2, { title: "둘" });
		const third = registerTask(r.ledger, T3, { title: "셋" });
		const results = await r.sweeper.sweep(new Set([third.taskId]));
		expect(order).toEqual([third.taskId, r.row.taskId, second.taskId]);
		expect(results.map((result) => result.taskId)).toEqual([third.taskId, r.row.taskId, second.taskId]);
	});

	test("Outcome reached: review, 🔍, one notice with owner mention and evidence; the next sweep does nothing", async () => {
		const r = rig();
		await r.sweep({ judgement: reachedJudgement() });
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(r.ledger.history(r.row.taskId).at(-1)).toMatchObject({
			fromStatus: "working",
			toStatus: "review",
			actor: "bot",
			reason: "outcome reached AC 2/2",
		});
		expect(added(r)).toEqual(["🔍"]);
		expect(reactions(r).some((c) => c.method === "removeReaction" && c.emoji === "⏳")).toBe(true);
		expect(posts(r)).toHaveLength(1);
		const post = posts(r)[0];
		expect(post).toMatchObject(inThread(T1));
		const text = textOf(post);
		expect(text.split("\n")[0]).toStartWith("🔍 Outcome 도달 · 로그 회전");
		expect(text.split("\n")[0]).toContain("2/2");
		expect(text.split("\n")[0]).toEndWith("(local/t-20261026-01 · T-20261026-01) <@100000000000000001>");
		expect(text).not.toContain("증거 약함");
		expect(text).toContain("git -C /r/repo-t-20261026-01 log --oneline main..task/T-20261026-01");
		expect(text).toContain('"머지해"라고 답하면 봇이 close→merge→push');
		expect(text).not.toContain("작업 보드"); // no board configured → no footer

		const callsBefore = r.transport.calls.length;
		await r.sweeper.sweep(); // review tasks are not swept
		expect(r.transport.calls).toHaveLength(callsBefore);
		// r53 F1: the same judgement key re-checked directly after a resume reposts — the resume re-arms the
		// announcement, so the re-reach tells the owner again instead of slipping into review silently.
		r.ledger.transition(r.row.taskId, "working", "bot");
		await r.sweeper.check(r.ledger.require(r.row.taskId));
		expect(posts(r)).toHaveLength(2);
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		// New evidence is a new key and reports again.
		r.ledger.transition(r.row.taskId, "working", "bot");
		r.next.value = { ok: true, judgement: { ...reachedJudgement(), reachKey: "k2" } };
		await r.sweeper.check(r.ledger.require(r.row.taskId));
		expect(posts(r)).toHaveLength(3);
	});

	test("Outcome reached with the notice already recorded but no review transition (an earlier attempt died between the two writes): the flow still runs", async () => {
		const r = rig();
		// The crashed attempt recorded the notice and died before the transition: no history entry, still working.
		r.ledger.recordNotice(r.row.taskId, "reached:k1");
		await r.sweep({ judgement: reachedJudgement() });
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(posts(r)).toHaveLength(1);
		expect(textOf(posts(r)[0]).split("\n")[0]).toStartWith("🔍 Outcome 도달");
	});

	test("a human close during evaluation returns '이미 전환됨' instead of throwing (TOCTOU)", async () => {
		// The close lands while evaluate() runs, so each post-evaluation transition throws TaskTransitionError.
		const closing = (judgementValue: TaskJudgement) => {
			let ledger!: TaskLedger;
			const r = rig({
				evaluate: async (row) => {
					ledger.transition(row.taskId, "done", "human", "owner closed");
					return { ok: true, judgement: judgementValue };
				},
			});
			ledger = r.ledger;
			return r;
		};
		const reached = closing(reachedJudgement());
		const review = await reached.sweeper.check(reached.ledger.require(reached.row.taskId));
		expect(review).toMatchObject({ summary: "이미 전환됨", status: "done", read: true });
		expect(reached.ledger.require(reached.row.taskId).status).toBe("done");

		const blocked = closing(judgement({ blocked: true, blockedReason: "막힘", needsOwner: true }));
		const toBlocked = await blocked.sweeper.check(blocked.ledger.require(blocked.row.taskId));
		expect(toBlocked).toMatchObject({ summary: "이미 전환됨", status: "done", read: true });

		const unblocked = closing(judgement());
		unblocked.ledger.transition(unblocked.row.taskId, "blocked", "bot", "막힘");
		const toWorking = await unblocked.sweeper.check(unblocked.ledger.require(unblocked.row.taskId));
		expect(toWorking).toMatchObject({ summary: "이미 전환됨", status: "done", read: true });
	});

	test("sweep runs the closed-tasks records retry on every pass (round 21 F1)", async () => {
		const calls = { count: 0 };
		const r = rig({
			recordClosed: async () => {
				calls.count += 1;
			},
		});
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(calls.count).toBe(2);
	});

	test("Outcome card post: header 🔍 머지 대기 · <title>, criteria and branch fields, primary 머지 and danger 취소 buttons with the task id", async () => {
		const r = rig({ boardLink: async () => "https://board.test/c/1" });
		await r.sweep({ judgement: reachedJudgement() });
		const post = posts(r)[0];
		const embed = embedOf(post);
		expect(embed?.title).toBe("🔍 머지 대기 · 로그 회전");
		expect(embed?.fields).toEqual([
			{ name: "수락기준", value: "2/2" },
			{ name: "브랜치", value: "`task/T-20261026-01`" },
			{ name: "워커", value: "local/t-20261026-01 · T-20261026-01" },
		]);
		expect(post?.components).toEqual([
			{
				type: 1,
				components: [
					{ type: 2, style: 1, label: "머지", custom_id: "jabbu:task:merge:T-20261026-01" },
					{ type: 2, style: 4, label: "취소", custom_id: "jabbu:task:cancel:T-20261026-01" },
				],
			},
		]);
		// The button's note is the card's last line, as a Discord subtext.
		expect(embed?.description?.split("\n").at(-1)).toBe(
			"-# 머지 = close → ff merge → push → 정리 · 재시작은 포함 안 됨 · 취소 = 작업 중단(워크트리·브랜치 보존) · 작업 보드: https://board.test/c/1",
		);
		expect(embed?.description).toContain("로그 파일이 10MB를 넘으면 회전합니다.");
		expect(embed?.description).toContain("<@100000000000000001>");
	});

	test("Outcome card shows the worker's summary lines, not the criteria or the evidence list", async () => {
		const text = await reachedCard();
		const lines = text.split("\n");
		expect(lines.slice(1, 5)).toEqual(["", `• ${SUMMARY[0]}`, `• ${SUMMARY[1]}`, ""]);
		expect(text).not.toContain("*수락기준*");
		expect(text).not.toContain("*증거*");
		expect(text).not.toContain("[1] commit");
		expect(text).not.toContain("abc1234");
		expect(text).not.toContain("• AC-1");
		expect(text).not.toContain("요약 없음");
	});

	test("no summary: one warning line in its place", async () => {
		const text = await reachedCard({ summary: [] });
		expect(text.split("\n").slice(1, 4)).toEqual([
			"",
			"⚠️ 요약 없음 — /r/repo-t-20261026-01/docs/tasks/T-20261026-01/outcome.md를 직접 봐 주세요.",
			"",
		]);
		expect(text).not.toContain("• ");
	});

	test("a long summary: the first three lines, each clipped to 200 characters", async () => {
		const long = "가".repeat(250);
		const text = await reachedCard({ summary: ["하나", long, "셋", "넷", "다섯"] });
		const bullets = text.split("\n").filter((line) => line.startsWith("• "));
		expect(bullets).toEqual(["• 하나", `• ${"가".repeat(199)}…`, "• 셋"]);
		for (const line of bullets) expect(line.slice(2).length).toBeLessThanOrEqual(200);
		expect(text).not.toContain("넷");
	});

	test("criteria citing the same commit-only evidence still raise the weak-evidence warning", async () => {
		const shared = { "AC-1": ["commit abc1234 feat"], "AC-2": ["commit abc1234 feat"] };
		const flagged = await reachedCard({ evidence: shared });
		expect(flagged).toContain(
			`• ${SUMMARY[1]}\n\n⚠️ 증거 약함: AC-1·AC-2가 같은 커밋 증거만 댔습니다. 커밋이 각 기준을 채우는지는 봇이 판정하지 않습니다.\n\n**질문**`,
		);
		// A criterion with its own test line is not commit-only.
		const own = await reachedCard({
			evidence: { "AC-1": ["commit abc1234 feat"], "AC-2": ["commit abc1234 feat", "test bun test → 5 pass"] },
		});
		expect(own).not.toContain("증거 약함");
	});

	test("the card closes with the question, how to answer and where the evidence lives", async () => {
		const lines = (await reachedCard()).split("\n");
		expect(lines.slice(-3)).toEqual([
			"**질문**: 브랜치 `task/T-20261026-01`를 main에 머지할까요?",
			'**답하는 법**: 이 스레드에 "머지해"라고 답하면 봇이 close→merge→push·워크트리 정리까지 하고, 서비스 반영(재시작)은 머지에 포함되지 않습니다. 고칠 점이 있으면 그 내용을 적어 주세요.',
			"**근거**: `/r/repo-t-20261026-01/docs/tasks/T-20261026-01/outcome.md` · `git -C /r/repo-t-20261026-01 log --oneline main..task/T-20261026-01` (local)",
		]);
		expect(lines.join("\n")).not.toContain("*변경 보기*");
	});

	test("blocked: 🚧 and one owner-mention report per reason; unblocking returns to ⏳", async () => {
		const r = rig();
		await r.sweep({ next: blocked({ needsOwner: true }) });
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		expect(added(r)).toEqual(["🚧"]);
		expect(posts(r)).toHaveLength(1);
		const text = textOf(posts(r)[0]);
		expect(text.split("\n")[0]).toBe(
			"🚧 멈춤 · 로그 회전 — 결정이 필요합니다. (local/t-20261026-01 · T-20261026-01) <@100000000000000001>",
		);
		expect(text).toContain("**사유**: 토큰 없음");
		expect(text).toContain("**지금 단계**: S2");
		// Decision parts the agent did not write are left out, not printed empty.
		expect(text).not.toContain("*질문*");
		expect(text).not.toContain("*추천*");

		await r.sweep({ judgement: judgement() });
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		expect(added(r)).toEqual(["🚧", "⏳"]);
		// A different reason reports again.
		await r.sweep({ judgement: judgement({ blocked: true, needsOwner: true, blockedReason: "다른 사유" }) });
		expect(posts(r)).toHaveLength(2);
		// Each sweep move is one history line carrying the PROGRESS reason.
		expect(r.ledger.history(r.row.taskId).map((h) => [h.fromStatus, h.toStatus, h.actor, h.reason])).toEqual([
			[null, "working", "bot", "registered"],
			["working", "blocked", "bot", "토큰 없음"],
			["blocked", "working", "bot", "PROGRESS status: working"],
			["working", "blocked", "bot", "다른 사유"],
		]);
	});

	test("blocked again after a resume reports again, even with the same (or no) reason; one block reports once", async () => {
		const r = rig();
		for (const blockedReason of ["토큰 없음", ""]) {
			const before = posts(r).length;
			const wall = () => judgement({ blocked: true, needsOwner: true, status: "blocked", blockedReason });
			await r.sweep({ judgement: wall() });
			await r.sweeper.sweep();
			expect(posts(r)).toHaveLength(before + 1);
			// The owner answered, the agent resumed, then it hit the same wall again.
			await r.sweep({ judgement: judgement() });
			expect(r.ledger.require(r.row.taskId).status).toBe("working");
			await r.sweep({ judgement: wall() });
			await r.sweeper.sweep();
			expect(posts(r)).toHaveLength(before + 2);
			await r.sweep({ judgement: judgement() });
		}
	});

	test("blocked without a written reason is recorded as the PROGRESS status", async () => {
		const r = rig();
		await r.sweep({ judgement: judgement({ blocked: true, needsOwner: true, status: "blocked" }) });
		expect(r.ledger.history(r.row.taskId).at(-1)).toMatchObject({
			toStatus: "blocked",
			reason: "PROGRESS status: blocked",
		});
	});

	test("the reached card links the diff view only when the board address is configured", async () => {
		const r = rig({ diffLink: (row) => `https://board.test/?diff=task%3A${row.taskId}` });
		await r.sweep({ judgement: reachedJudgement() });
		expect(textOf(posts(r)[0]).split("\n")).toContain(`변경 보기: https://board.test/?diff=task%3A${r.row.taskId}`);
		const bare = rig();
		await bare.sweep({ judgement: reachedJudgement() });
		expect(textOf(posts(bare)[0])).not.toContain("변경 보기");
	});

	test("blocked with a decision request: question, recommendation and impact, then the board card", async () => {
		const r = rig({ boardLink: async () => "https://board.test/task/?card=w1:p2" });
		await r.sweep({
			next: blocked({
				needsOwner: true,
				blockedReason: "push 승인 필요",
				decision: {
					question: "origin에 push할까요?",
					recommend: "push 후 CI 확인",
					impact: "CI가 처음 돈다",
					fallbackOk: false,
				},
				current: "S3",
			}),
		});
		const lines = textOf(posts(r)[0]).split("\n");
		expect(lines).toContain("**질문**: origin에 push할까요?");
		expect(lines).toContain("**추천**: push 후 CI 확인");
		expect(lines).toContain("**영향**: CI가 처음 돈다");
		expect(lines.slice(-3)).toEqual(["", "작업 보드", "https://board.test/task/?card=w1:p2"]);
	});

	test("a failing board lookup still posts the notice, without the footer", async () => {
		const r = rig({
			boardLink: async () => {
				throw new Error("herdr down");
			},
		});
		await r.sweep({ judgement: reachedJudgement() });
		expect(posts(r)).toHaveLength(1);
		expect(textOf(posts(r)[0])).not.toContain("작업 보드");
		expect(r.warnings.map((w) => w.event)).toContain("task_board_link_failed");
	});

	test("a changed spec warns once without an owner mention and never reaches", async () => {
		const r = rig();
		await r.sweep({ judgement: judgement({ specChanged: true, specKey: "changed" }) });
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1);
		const text = textOf(posts(r)[0]);
		expect(text).toContain("수락기준이 등록 스냅샷과 다릅니다");
		expect(text).not.toContain("<@");
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
	});
});

describe("TaskSweeper: worker prose with a secret never reaches the ledger or the cards", () => {
	// Fake token shapes only, built at run time.
	const XOXB = ["xoxb", "TEST", "0", "sweep"].join("-");
	const GH = `ghp_${"T".repeat(36)}`;
	const progress = (status: string) =>
		[
			"---",
			"task: T-20261026-01",
			`status: ${status}`,
			`updated: ${localIso(T0, "Asia/Seoul")}`,
			`current: S2 ${XOXB}`,
			"next: 기다린다",
			"needs_owner: yes",
			`blocked_reason: 토큰 ${GH} 만료`,
			`question: ${XOXB}를 바꿀까요?`,
			`recommend: ${GH} 회전`,
			`impact: ${XOXB} 무효`,
			"---",
			"# 단계",
			"- [x] S1: 구현 | 완료 조건: 테스트 | 증거: commit abc1234",
		].join("\n");
	const spec = "---\ntask: T-20261026-01\n---\n# 수락기준\n- [x] AC-1: 하나\n- [x] AC-2: 둘\n";
	const outcome = `## 요약\n- 토큰 ${GH} 회전을 마쳤습니다.\n- ${XOXB} 없이 5 pass.\n## AC-1\n- commit: abc1234 feat\n## AC-2\n- test: bun test → 5 pass\n`;
	/** The judgement the evaluator builds from these documents (the real parsers, no fake judgement). */
	const judged = (r: Rig, status: string) =>
		checkTask({
			snapshot: r.row.acceptance,
			spec,
			progress: progress(status),
			outcome,
			commitCheck: async () => "ok",
		});
	const leaked = (r: Rig): string[] => {
		const { notices_json } = r.db.query("SELECT notices_json FROM tasks").get() as { notices_json: string };
		const surfaces = [notices_json, JSON.stringify(r.ledger.history(r.row.taskId)), JSON.stringify(posts(r))];
		return surfaces.filter((text) => text.includes(XOXB) || text.includes(GH));
	};

	test("AC-2b: a blocked reason and decision request with a token: notices_json, history and the blocked card are masked", async () => {
		const r = rig();
		await r.sweep({ judgement: await judged(r, "blocked") });
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		expect(posts(r)).toHaveLength(1);
		expect(leaked(r)).toEqual([]);
		const lines = textOf(posts(r)[0]).split("\n");
		expect(lines).toContain("**사유**: 토큰 [REDACTED] 만료");
		expect(lines).toContain("**질문**: [REDACTED]를 바꿀까요?");
		expect(lines).toContain("**추천**: [REDACTED] 회전");
		expect(lines).toContain("**영향**: [REDACTED] 무효");
		// The key carries the reason's digest, not the text: it can never leak the token even if redaction
		// missed a pattern, and the masked reason itself is nowhere in the key.
		expect(
			Object.keys(r.ledger.require(r.row.taskId).notices).some((key) => /^blocked:\d+:[0-9a-f]{12}$/.test(key)),
		).toBe(true);
		expect(Object.keys(r.ledger.require(r.row.taskId).notices).join()).not.toContain("토큰");
	});

	test("AC-2b: an outcome summary with a token: the reached card and notices_json are masked", async () => {
		const r = rig();
		const judgement = await judged(r, "working");
		expect(judgement.reached).toBe(true);
		await r.sweep({ judgement });
		expect(r.ledger.require(r.row.taskId).status).toBe("review");
		expect(posts(r)).toHaveLength(1);
		expect(leaked(r)).toEqual([]);
		const text = textOf(posts(r)[0]);
		expect(text).toContain("• 토큰 [REDACTED] 회전을 마쳤습니다.");
		expect(text).toContain("• [REDACTED] 없이 5 pass.");
	});
});
