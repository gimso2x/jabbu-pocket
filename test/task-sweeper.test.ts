import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { previewLine } from "../src/core/preview-line";
import type { Daemon } from "../src/daemon/daemon";
import { SWEEP_HERDR_TIMEOUT_MS } from "../src/daemon/daemon-task-resume";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { DiscordChannel } from "../src/discord/channel";
import { setLocalHerdrBin } from "../src/dispatch/omp";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import type { LastAnswer } from "../src/omp/session-tail";
import { redact } from "../src/redact";
import { HERDR_PROMPT_PREVIEW_CHARS } from "../src/store/db";
import { checkTask, type TaskJudgement } from "../src/tasks/checker";
import { resumeTask, type TaskDispatchDeps } from "../src/tasks/dispatch";
import {
	acceptanceItems,
	docsDirOf,
	renderContext,
	renderOutcome,
	renderProgress,
	renderSpec,
} from "../src/tasks/docs";
import type { TaskEvaluation } from "../src/tasks/evaluate";
import { type TaskLedger, type TaskRow, taskPausedAt } from "../src/tasks/ledger";
import {
	BLOCK_RETRY_HEAD,
	BLOCK_RETRY_MAX,
	BLOCK_RETRY_WAIT_MS,
	blockedChecksPassHead,
	STALE_NOTICE_MS,
	STALE_REMIND_MS,
	TASK_SWEEP_MS,
} from "../src/tasks/sweeper";
import { agyLimitHeld, nudgeBase, pruneNotices } from "../src/tasks/sweeper-notices";
import { localIso } from "../src/time";
import { discordBinding, makeHome, OWNER, OWNER_DM, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { killSpawned, runMain } from "./helpers/daemon-process";
import { testDaemon } from "./helpers/disk";
import {
	added,
	blocked,
	CH,
	embedOf,
	FREEZE,
	inThread,
	judgement,
	MIN,
	marks,
	noop,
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
	tempDir,
	textOf,
	texts,
	UNMET,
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

describe("daemon: sweep, IPC and CLI on a real local worktree", () => {
	let home: TestHome;
	let transport: WaitingDiscordTransport;
	let daemon: Daemon;
	let worktreeRoot: string;
	/** Every argv the daemon handed to herdr (and its timeout), and the agents its fake `agent list` reports (idle). */
	let herdrCalls: string[][];
	let herdrTimeouts: Array<number | undefined>;
	let herdrAgents: string[];
	/** Added to the real time the daemon sees: moves a test past the staleness thresholds. */
	let skew = 0;
	const clock = { now: () => Date.now() + skew };

	/** Starts the daemon on the test's transport and clock; it sweeps only when a test asks. */
	async function start(over: Pick<DaemonOptions, "herdrRun" | "config">): Promise<void> {
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			...over,
			channels: [discordBinding(transport)],
			clock,
			log: createLogger({ sink: () => undefined, clock, redact }),
			taskSweepMs: 0,
			gateSweepMs: 0,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
	}

	beforeEach(async () => {
		skew = 0;
		home = makeHome("jabbu-task-daemon-");
		transport = new WaitingDiscordTransport();
		worktreeRoot = tempDir("jabbu-task-wt-");
		herdrCalls = [];
		herdrTimeouts = [];
		herdrAgents = [];
		await start({
			herdrRun: async (cmd, opts) => {
				herdrCalls.push(cmd);
				herdrTimeouts.push(opts.timeoutMs);
				const agents = herdrAgents.map((name) => ({ name, pane_id: `p-${name}`, agent_status: "idle" }));
				return { code: 0, stdout: JSON.stringify({ result: { agents } }), timedOut: false };
			},
			config: { ...home.config, herdr: {} },
		});
	});

	afterEach(async () => {
		await daemon.stop();
		killSpawned();
		home.remove();
	});

	/** A git command that must succeed (the task worktree is a real one: the sweep reads its branch diff). */
	function git(cwd: string, ...args: string[]): void {
		const result = Bun.spawnSync(["git", "-C", cwd, ...args]);
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	}

	/** Registers a task whose worktree is what `startTask` leaves: a branch off main opened by the docs commit. */
	function registerWithDocs(done: boolean): TaskRow {
		const acceptance = acceptanceItems(["회전 테스트가 통과한다"]);
		const row = daemon.store.tasks.register({
			title: "t",
			risk: "L1",
			originKey: `discord/ch/${CH}`,
			threadRef: `${CH}:${T1}`,
			host: null,
			repo: join(worktreeRoot, "repo"),
			acceptance,
		});
		herdrAgents.push(row.agent);
		mkdirSync(row.repo);
		git(row.repo, "init", "-q", "-b", "main");
		git(row.repo, "config", "user.name", "t");
		git(row.repo, "config", "user.email", "t@t");
		git(row.repo, "commit", "-q", "--allow-empty", "-m", "init");
		git(row.repo, "worktree", "add", "-q", "-b", row.branch, row.worktree);
		daemon.store.tasks.setBaseSha(
			row.taskId,
			Bun.spawnSync(["git", "-C", row.worktree, "rev-parse", "HEAD"]).stdout.toString().trim(),
		);
		const dir = docsDirOf(row);
		mkdirSync(dir, { recursive: true });
		const meta = {
			taskId: row.taskId,
			hostLabel: "local",
			repo: row.repo,
			worktree: row.worktree,
			branch: row.branch,
			agent: row.agent,
			threadLink: "x",
			registeredAt: row.createdAt,
			timezone: "Asia/Seoul",
		};
		const spec = {
			title: "t",
			risk: "L1" as const,
			goal: "g",
			scope: [],
			exclusions: [],
			acceptance: [],
			repo: row.repo,
		};
		const specText = renderSpec(meta, spec, acceptance);
		writeFileSync(join(dir, "spec.md"), done ? specText.replace("- [ ]", "- [x]") : specText);
		writeFileSync(join(dir, "PROGRESS.md"), renderProgress(row.taskId, Date.now(), "Asia/Seoul"));
		writeFileSync(
			join(dir, "outcome.md"),
			done ? `${renderOutcome(row.taskId)}## AC-1\n- test: bun test → 5 pass\n` : renderOutcome(row.taskId),
		);
		writeFileSync(join(dir, "context.md"), renderContext(meta, { ...spec, acceptance: ["x"] }, "원문"));
		git(row.worktree, "add", "--", `docs/tasks/${row.taskId}`);
		git(row.worktree, "commit", "-q", "-m", `docs(task): ${row.taskId} 4문서`);
		return row;
	}

	test("sweepTasks: nothing while incomplete; once complete exactly one notice and 🔍, then silence", async () => {
		const row = registerWithDocs(false);
		await daemon.sweepTasks();
		// The only platform call is the thread's state word reading the thread name.
		expect(transport.calls).toEqual([{ method: "getChannel", channelId: T1 }]);
		expect(herdrCalls).toContainEqual(["herdr", "agent", "list"]);
		expect(daemon.store.tasks.require(row.taskId).status).toBe("working");

		const dir = docsDirOf(row);
		const spec = join(dir, "spec.md");
		writeFileSync(spec, (await Bun.file(spec).text()).replace("- [ ]", "- [x]"));
		writeFileSync(join(dir, "outcome.md"), `${renderOutcome(row.taskId)}## AC-1\n- test: bun test → 5 pass\n`);
		await daemon.sweepTasks();
		expect(transport.posts((t) => t.includes("Outcome 도달"))).toHaveLength(1);
		expect(transport.posts()[0]).toMatchObject(inThread(T1));
		expect(transport.calls.filter((c) => c.method === "addReaction")).toMatchObject([
			{ channelId: CH, messageId: T1, emoji: "🔍" },
		]);
		expect(daemon.store.tasks.require(row.taskId).status).toBe("review");
		const count = transport.calls.length;
		await daemon.sweepTasks();
		expect(transport.calls).toHaveLength(count);
	});

	test("the sweep bounds its herdr calls at 20s (a wedged herdr stalls one row, not the sweep)", async () => {
		registerWithDocs(false);
		const before = herdrTimeouts.length;
		await daemon.sweepTasks();
		const during = herdrTimeouts.slice(before);
		expect(during.length).toBeGreaterThan(0);
		expect(during.every((timeoutMs) => timeoutMs === SWEEP_HERDR_TIMEOUT_MS)).toBe(true);
		expect(SWEEP_HERDR_TIMEOUT_MS).toBe(20_000);
	});

	test("with herdrBoard.url the daemon's Outcome card links the dashboard diff view of the task", async () => {
		await daemon.stop();
		await start({
			herdrRun: async () => ({ code: 0, stdout: JSON.stringify({ result: { agents: [] } }), timedOut: false }),
			config: { ...home.config, herdr: {}, herdrBoard: { url: "https://board.test/", api: "http://127.0.0.1:9" } },
		});
		const row = registerWithDocs(true);
		await daemon.sweepTasks();
		const [card] = transport.posts((t) => t.includes("Outcome 도달"));
		expect(textOf(card)).toContain(`변경 보기: https://board.test/?diff=task%3A${row.taskId}`);
	});

	test("AC-5: a stale task's reminder that herdr took is kept as a remind prompt of its agent", async () => {
		const row = registerWithDocs(false);
		skew = STALE_REMIND_MS + 60_000;
		await daemon.sweepTasks();
		const sent = herdrCalls.find((cmd) => cmd[1] === "agent" && cmd[2] === "prompt" && cmd[3] === row.agent)?.[4];
		expect(sent).toBeString();
		const db = new Database(join(home.dir, "jabbu.db"), { readonly: true });
		try {
			const rows = db.query("SELECT host, agent, kind, preview, origin_key AS originKey FROM herdr_prompts").all();
			expect(rows).toEqual([
				{
					host: "",
					agent: row.agent,
					kind: "remind",
					preview: previewLine(sent ?? "", undefined, HERDR_PROMPT_PREVIEW_CHARS),
					originKey: `discord/ch/${CH}`,
				},
			]);
		} finally {
			db.close();
		}
	});

	test("jabbu-pocket tasks check goes through the daemon; close is human-only and flips the reaction to ✅", async () => {
		const row = registerWithDocs(true);
		const checked = await runMain(home.dir, ["tasks", "check", row.taskId]);
		expect(checked.code).toBe(0);
		const body = JSON.parse(checked.stdout) as { ok: boolean; status: string; actions: string[]; summary: string };
		expect(body).toMatchObject({ ok: true, status: "review", summary: expect.stringContaining("AC 1/1") });
		expect(body.actions).toEqual(["working → review, 🔍", "Outcome notice"]);
		expect(transport.posts((t) => t.includes("Outcome 도달"))).toHaveLength(1);

		const closed = await runMain(home.dir, ["tasks", "close", row.taskId, "--as", "done"]);
		expect(closed.code).toBe(0);
		expect(closed.stderr).toBe("");
		expect(daemon.store.tasks.require(row.taskId)).toMatchObject({ status: "done" });
		const last = transport.calls.filter((c) => c.method === "addReaction").at(-1);
		expect(last).toMatchObject({ channelId: CH, messageId: T1, emoji: "✅" });
	});
});

describe("daemon: herdr off (config without herdr)", () => {
	let home: TestHome;
	let daemon: Daemon | undefined;
	const clock = { now: () => Date.now() };

	beforeEach(() => {
		home = makeHome("jabbu-herdr-off-");
		daemon = undefined;
	});
	afterEach(async () => {
		await daemon?.stop();
		setLocalHerdrBin(undefined);
		home.remove();
	});

	async function boot(config: ConstructorParameters<typeof Daemon>[0]["config"]) {
		const lines: string[] = [];
		const herdrCalls: string[][] = [];
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			herdrRun: async (cmd) => {
				herdrCalls.push(cmd);
				return { code: 0, stdout: JSON.stringify({ result: { agents: [] } }), timedOut: false };
			},
			config,
			channels: [discordBinding(new WaitingDiscordTransport())],
			clock,
			log: createLogger({ sink: (line) => void lines.push(line), clock, redact }),
			bootId: "boot-herdr-off",
			taskSweepMs: 0,
			gateSweepMs: 0,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
		return { lines, herdrCalls, daemon };
	}

	/** A working task in the thread `T1` whose repository is not on disk. */
	const registerWorking = (started: Daemon): TaskRow =>
		started.store.tasks.register({
			title: "t",
			risk: "L1",
			originKey: `discord/ch/${CH}`,
			threadRef: `${CH}:${T1}`,
			host: null,
			repo: "/nonexistent/repo",
			acceptance: acceptanceItems(["x"]),
		});

	test("no TaskSweeper: sweeps never run; a working row at boot warns tasks_orphaned exactly once and stays", async () => {
		const first = await boot(home.config);
		expect(first.lines.filter((l) => l.includes("event=tasks_orphaned"))).toEqual([]);
		expect(first.lines.some((l) => l.includes("event=daemon_ready") && l.includes("herdr=off"))).toBe(true);
		const row = registerWorking(first.daemon);
		await first.daemon.stop();

		const second = await boot(home.config);
		await second.daemon.sweepTasks();
		await second.daemon.sweepTasks();
		expect(second.herdrCalls).toEqual([]);
		const orphaned = second.lines.filter((l) => l.includes("event=tasks_orphaned"));
		expect(orphaned).toHaveLength(1);
		expect(orphaned[0]).toContain("count=1");
		expect(second.daemon.store.tasks.require(row.taskId).status).toBe("working");
	});

	test("herdr on: the sweep asks herdr about the working row and daemon_ready says herdr=on", async () => {
		const first = await boot({ ...home.config, herdr: {} });
		expect(first.lines.some((l) => l.includes("event=daemon_ready") && l.includes("herdr=on"))).toBe(true);
		registerWorking(first.daemon);
		await first.daemon.sweepTasks();
		expect(first.herdrCalls.length).toBeGreaterThan(0);
		expect(first.lines.filter((l) => l.includes("event=tasks_orphaned"))).toEqual([]);
	});

	test("herdr health: on, each check asks the local herdr server and writes the stamp; off writes nothing", async () => {
		const off = await boot(home.config);
		await off.daemon.checkHerdrHealth();
		expect(off.herdrCalls).toEqual([]);
		expect(existsSync(join(home.dir, "herdr-health"))).toBe(false);
		await off.daemon.stop();

		const on = await boot({ ...home.config, herdr: {} });
		await on.daemon.checkHerdrHealth(); // the fake herdr prints no `status: running` line
		await on.daemon.checkHerdrHealth();
		expect(on.herdrCalls).toEqual([
			["herdr", "status", "server"],
			["herdr", "status", "server"],
		]);
		expect(readFileSync(join(home.dir, "herdr-health"), "utf8")).toMatch(/^ts=\S+ ok=0 fails=2 since=\S+ error=\S+\n$/);
		expect(on.lines.filter((l) => l.includes("event=herdr_health_failed"))).toHaveLength(2);
	});

	test("chat host tools: without herdr the dispatch tool still has taskSpec (headless workers), the same schema as herdr on", async () => {
		const off = await boot(home.config);
		const offTool = off.daemon.hostToolsFor(`discord/dm/${OWNER_DM}`).find((t) => t.name === "jabbu_dispatch");
		expect(JSON.stringify(offTool?.parameters)).toContain("taskSpec");
		await off.daemon.stop();
		const on = await boot({ ...home.config, herdr: {} });
		const onTool = on.daemon.hostToolsFor(`discord/dm/${OWNER_DM}`).find((t) => t.name === "jabbu_dispatch");
		expect(JSON.stringify(onTool?.parameters)).toBe(JSON.stringify(offTool?.parameters));
	});

	test("herdr.bin: the daemon's local herdr calls run that binary", async () => {
		const argvFile = join(home.dir, "herdr-argv");
		const bin = join(home.dir, "fake-herdr");
		writeFileSync(bin, `#!/bin/sh\necho "$@" >> '${argvFile}'\necho '{"result":{"agents":[]}}'\n`, { mode: 0o755 });
		const { daemon: started } = await boot({ ...home.config, herdr: { bin } });
		const row = registerWorking(started);
		const tool = started.hostToolsFor(`discord/dm/${OWNER_DM}`).find((t) => t.name === "jabbu_dispatch");
		await tool?.execute({ mode: "worker", name: row.agent }, { signal: new AbortController().signal });
		expect(await Bun.file(argvFile).text()).toBe(`agent read ${row.agent}\n`);
	});
});

describe("task-sweeper-notices", () => {
	const DAY = 24 * 60 * 60 * 1000;
	const NOW = Date.parse("2026-12-04T00:00:00Z");
	/** Past the 90-day retention: a mark this old must still survive when it is task state. */
	const OLD = NOW - 100 * DAY;

	/** A row with only the fields the notice readers look at. */
	const row = (notices: Record<string, number>, createdAt = OLD - 30 * DAY): TaskRow =>
		({ createdAt, notices }) as TaskRow;

	describe("pruneNotices state-mark exemption (r49 F2)", () => {
		test("a 100-day-old resume: mark survives pruning and keeps nudgeBase off createdAt", () => {
			const notices = { [`resume:${OLD}`]: OLD };
			expect(pruneNotices(notices, NOW)).toEqual(notices);
			expect(nudgeBase(row(pruneNotices(notices, NOW)))).toBe(OLD);
		});

		test("a 100-day-old pause: mark survives pruning and the task stays paused", () => {
			const notices = { [`pause:${OLD}`]: OLD };
			expect(pruneNotices(notices, NOW)).toEqual(notices);
			expect(taskPausedAt(row(pruneNotices(notices, NOW)))).toBe(OLD);
		});

		test("an old agylimit: key does not hold the gate once a newer resume mark sets the window", () => {
			// The limit was recorded before the latest resume, so it predates the nudge window.
			const notices = { [`resume:${OLD}`]: OLD, [`agylimit:${OLD - 10 * DAY}`]: OLD - 10 * DAY };
			const pruned = pruneNotices(notices, NOW);
			expect(pruned).toEqual(notices);
			expect(agyLimitHeld(row(pruned))).toBe(false);
		});

		test("state marks are still capped at the newest 10", () => {
			const notices: Record<string, number> = {};
			for (let n = 0; n < 12; n += 1) notices[`resume:${OLD - n * DAY}`] = OLD - n * DAY;
			const pruned = pruneNotices(notices, NOW);
			expect(Object.keys(pruned)).toHaveLength(10);
			expect(`resume:${OLD}` in pruned).toBe(true);
			expect(`resume:${OLD - 11 * DAY}` in pruned).toBe(false);
			expect(`resume:${OLD - 10 * DAY}` in pruned).toBe(false);
		});
	});

	describe("pruneNotices dead families (r49 F3)", () => {
		test("old blockcleared: keys are pruned past the cap and the retention; the newest is kept", () => {
			const notices: Record<string, number> = { [`blockcleared:${NOW - DAY}`]: NOW - DAY };
			for (let n = 0; n < 11; n += 1) notices[`blockcleared:${OLD - n * DAY}`] = OLD - n * DAY;
			const pruned = pruneNotices(notices, NOW);
			expect(pruned).toEqual({ [`blockcleared:${NOW - DAY}`]: NOW - DAY });
		});

		test("a blockcleared: family over the cap keeps only its newest 10, even when all are recent", () => {
			const notices: Record<string, number> = {};
			for (let n = 0; n < 12; n += 1) notices[`blockcleared:${NOW - n * DAY}`] = NOW - n * DAY;
			const pruned = pruneNotices(notices, NOW);
			expect(Object.keys(pruned)).toHaveLength(10);
			expect(`blockcleared:${NOW}` in pruned).toBe(true);
			expect(`blockcleared:${NOW - 11 * DAY}` in pruned).toBe(false);
		});

		test("old gate: keys are pruned by retention while a current key is kept", () => {
			const sha = "a".repeat(40);
			const notices = {
				[`gate:${sha}:rt:review:1`]: OLD,
				[`gate:${sha}:rt:exhausted`]: OLD,
				[`gate:${sha}:rt2:review:1`]: NOW - DAY,
			};
			expect(pruneNotices(notices, NOW)).toEqual({ [`gate:${sha}:rt2:review:1`]: NOW - DAY });
		});

		test("old reached:rework:, rework_defer: and stop: keys are pruned by retention", () => {
			const notices = {
				[`reached:rework:${"b".repeat(40)}`]: OLD,
				"rework_defer:stale:c0ffee": OLD,
				"stop:run-old": OLD,
				[`reached:rework:${"c".repeat(40)}`]: NOW - DAY,
				"stop:run-new": NOW - DAY,
			};
			expect(pruneNotices(notices, NOW)).toEqual({
				[`reached:rework:${"c".repeat(40)}`]: NOW - DAY,
				"stop:run-new": NOW - DAY,
			});
		});

		test("retention still applies to the other event families", () => {
			const notices = {
				[`blockretry:${OLD}`]: OLD,
				[`model-change:${OLD}`]: OLD,
				[`restated-before:${OLD}`]: OLD,
				[`blockretry:${NOW - DAY}`]: NOW - DAY,
			};
			expect(pruneNotices(notices, NOW)).toEqual({ [`blockretry:${NOW - DAY}`]: NOW - DAY });
		});

		test("dedup keys stay untouched, however old", () => {
			const notices = {
				"blocked:1:deadbeef": OLD,
				"silence:2:deadbeef": OLD,
				"unmet:stale-check": OLD,
				"reached:some-reach-key": OLD,
			};
			expect(pruneNotices(notices, NOW)).toEqual(notices);
		});
	});
});

describe("TaskSweeper: r45 F1 — a failed one-shot notice is retried on the next sweep", () => {
	test("a failed blocked card records nothing and the next sweep posts it exactly once", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "working" };
		r.clock.ms = T0 + 5 * MIN;
		await r.sweep({ next: blocked() });
		expect(r.reminders).toHaveLength(1); // the retry prompt, not a card
		expect(posts(r)).toEqual([]);
		// The agent is gone: the retry is spent, the card goes up — and the first post fails.
		r.clock.ms += 5 * MIN;
		r.agent.value = { ok: true, status: "gone" };
		r.transport.failNext.createMessage = [new Error("discord down")];
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1); // the fake records the call it then fails
		expect(marks(r, "blocked:")).toEqual([]);
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(2);
		expect(texts(r)[1]?.split("\n")).toContain("**사유**: 토큰 없음");
		expect(marks(r, "blocked:")).toHaveLength(1);
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(2);
	});

	test("a failed LOST card records nothing and the next sweep posts it exactly once", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "gone" };
		r.clock.ms = T0 + STALE_REMIND_MS;
		r.transport.failNext.createMessage = [new Error("discord down")];
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(1); // the fake records the call it then fails
		expect(marks(r, "lost:")).toEqual([]);
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(2);
		expect(textOf(posts(r)[1])).toContain("👻 에이전트 없음");
		expect(marks(r, "lost:")).toHaveLength(1);
		await r.sweeper.sweep();
		expect(posts(r)).toHaveLength(2);
	});
});

describe("TaskSweeper: checks pass while blocked, held during a freeze or an owner pause", () => {
	const HEAD = "a".repeat(40);
	const blockedPassing = (): TaskEvaluation => ({
		ok: true,
		judgement: judgement({
			blocked: true,
			status: "blocked",
			blockedReason: "npm 없음",
			current: "S2",
			blockedChecksPassHead: HEAD,
		}),
	});
	const passPrompts = (r: Rig) => r.reminders.filter((text) => text === blockedChecksPassHead(true));
	const passMarks = (r: Rig) =>
		Object.keys(r.ledger.require(r.row.taskId).notices).filter((key) => key.startsWith("blockedcheckspass:"));

	test("E-2: no prompt and no notice while frozen or paused; one prompt on the first sweep after", async () => {
		const state: { value: { since: string; reason: string; by: string } | undefined } = {
			value: { since: "2026-10-30T01:00:00.000Z", reason: "점검", by: "cli" },
		};
		const frozen = rig({ frozen: () => state.value });
		const paused = rig();
		paused.ledger.pauseTask(paused.row.taskId);
		for (const r of [frozen, paused]) {
			r.clock.ms = T0 + 5 * MIN;
			r.next.value = blockedPassing();
			for (let i = 0; i < 3; i += 1) {
				const [result] = await r.sweeper.sweep();
				expect(result?.actions.some((action) => action.startsWith("checks pass while blocked, held"))).toBe(true);
				r.clock.ms += 5 * MIN;
			}
			expect(passPrompts(r)).toEqual([]);
			expect(passMarks(r)).toEqual([]);
			expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		}
		state.value = undefined;
		paused.ledger.unpauseTask(paused.row.taskId);
		for (const r of [frozen, paused]) {
			const [result] = await r.sweeper.sweep();
			expect(result?.actions).toContain("checks pass while blocked, told agent");
			await r.sweep({ after: 5 * MIN });
			expect(passPrompts(r)).toHaveLength(1);
			expect(passMarks(r)).toHaveLength(1);
		}
	});
});

describe("TaskSweeper: a worker that asks in prose and stops (question stop)", () => {
	const SESSION = "/home/u/.omp/agent/sessions/w/2026-11-13.jsonl";
	const asking = (text: string): LastAnswer => ({ text, errored: false, pendingTool: false, userAfter: false });
	const QUESTION = "두 가지 방법이 있습니다.\nA로 할까요, B로 할까요?";
	const questionCards = (r: Rig) => posts(r).filter((post) => textOf(post).startsWith("❓ 워커 질문"));

	test("AC-3: idle + unmet conditions + a question: one card, no prompt, no nudge counted; the same question again posts nothing", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: judgement({ problems: UNMET }) };
		r.agent.value = { ok: true, status: "idle", sessionPath: SESSION };
		r.answer.value = asking(QUESTION);
		await r.sweeper.sweep();
		expect(r.reminders).toEqual([]);
		expect(questionCards(r)).toHaveLength(1);
		expect(Object.keys(r.ledger.require(r.row.taskId).notices).filter((key) => key.startsWith("unmet:"))).toEqual([]);
		r.clock.ms += TASK_SWEEP_MS;
		await r.sweeper.sweep();
		expect(questionCards(r)).toHaveLength(1);
		expect(r.reminders).toEqual([]);
	});

	test("AC-3: the card carries the answer's end, the owner mention and the reply-through-the-bot line", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "idle", sessionPath: SESSION };
		r.answer.value = asking(
			`${Array.from({ length: 14 }, (_, i) => `줄 ${i}`).join("\n")}\n토큰 xoxb-TEST-0 은 어디에 둘까요?`,
		);
		const [result] = await r.sweeper.sweep();
		expect(result?.actions).toContain("question notice");
		const text = textOf(questionCards(r)[0]);
		expect(text.split("\n")[0]).toBe(
			"❓ 워커 질문 · 로그 회전 — herdr 에이전트 `t-20261026-01`가 질문하고 멈췄습니다 (local/t-20261026-01 · T-20261026-01) <@100000000000000001>",
		);
		expect(text).toContain("이 스레드에 답을 적어 주시면 그 답을 담당 에이전트에 넘겨 재개합니다.");
		expect(text).not.toContain("줄 2\n");
		expect(text).toContain("줄 3");
		expect(text).not.toContain("xoxb-TEST-0");
		expect(text).toContain("어디에 둘까요?");
		expect(r.answerCalls).toEqual([SESSION]);
	});

	test("AC-3: done + unmet conditions + a question behaves the same", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: judgement({ problems: UNMET }) };
		r.agent.value = { ok: true, status: "done", sessionPath: SESSION };
		r.answer.value = asking(QUESTION);
		await r.sweeper.sweep();
		r.clock.ms += TASK_SWEEP_MS;
		await r.sweeper.sweep();
		expect(questionCards(r)).toHaveLength(1);
		expect(r.reminders).toEqual([]);
		expect(Object.keys(r.ledger.require(r.row.taskId).notices).filter((key) => key.startsWith("unmet:"))).toEqual([]);
	});

	test("AC-3: the 30-minute reminder is deferred as a question and logged", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "idle", sessionPath: SESSION };
		r.answer.value = asking(QUESTION);
		const [result] = await r.sweep({ at: T0 + STALE_REMIND_MS });
		expect(r.reminders).toEqual([]);
		expect(result?.actions).toContain("reminder deferred (question)");
		expect(r.infos).toContainEqual({
			event: "task_remind_deferred",
			fields: { task: r.row.taskId, agentStatus: "question" },
		});
	});

	test("AC-3: a failed card post records nothing and is posted again on the next sweep", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "idle", sessionPath: SESSION };
		r.answer.value = asking(QUESTION);
		const recorded = () =>
			Object.keys(r.ledger.require(r.row.taskId).notices).filter((key) => key.startsWith("question:"));
		r.transport.failNext.createMessage = [new Error("discord down")];
		await r.sweeper.sweep();
		// The fake records the call before it throws: one attempt, nothing recorded.
		expect(questionCards(r)).toHaveLength(1);
		expect(recorded()).toEqual([]);
		await r.sweeper.sweep();
		expect(questionCards(r)).toHaveLength(2);
		expect(recorded()).toHaveLength(1);
		await r.sweeper.sweep();
		expect(questionCards(r)).toHaveLength(2);
		expect(r.reminders).toEqual([]);
	});

	test("AC-3: a new question (another digest) posts one more card", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "idle", sessionPath: SESSION };
		r.answer.value = asking(QUESTION);
		await r.sweeper.sweep();
		r.answer.value = asking("그럼 C도 넣을까요?");
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(questionCards(r)).toHaveLength(2);
	});

	test("AC-3: two hours on a question: the stale notice mentions the owner", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "idle", sessionPath: SESSION };
		r.answer.value = asking(QUESTION);
		await r.sweep({ at: T0 + STALE_NOTICE_MS });
		const stale = textOf(posts(r).find((post) => textOf(post).startsWith("⏰")));
		expect(stale).toContain("120분 넘게 갱신되지 않았습니다");
		expect(stale).toContain("워커가 질문하고 기다립니다. <@100000000000000001>");
		expect(r.reminders).toEqual([]);
	});

	test("AC-3: no question: the unmet nudge goes out once, as before", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: judgement({ problems: UNMET }) };
		r.agent.value = { ok: true, status: "idle", sessionPath: SESSION };
		r.answer.value = asking("끝났습니다.");
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(1);
		expect(r.reminders[0]).toStartWith("Outcome 판정이 아직 미도달입니다.");
		expect(questionCards(r)).toHaveLength(0);
	});

	test("AC-3: a failed session read: the nudge goes out once, one warning per run of failures", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: judgement({ problems: UNMET }) };
		r.agent.value = { ok: true, status: "idle", sessionPath: SESSION };
		r.answer.value = new Error("ENOENT: no such file");
		await r.sweeper.sweep();
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(1);
		expect(r.answerCalls).toHaveLength(2);
		expect(r.warnings.filter((w) => w.event === "task_question_read_failed")).toEqual([
			{ event: "task_question_read_failed", fields: { task: r.row.taskId, error: "ENOENT: no such file" } },
		]);
		// A read that works again ends the run: the next failure is told once more.
		r.answer.value = asking("끝났습니다.");
		await r.sweeper.sweep();
		r.answer.value = new Error("EACCES");
		await r.sweeper.sweep();
		expect(r.warnings.filter((w) => w.event === "task_question_read_failed")).toHaveLength(2);
	});

	test("a session file omp has not written yet (ENOENT) is no question and no warning", async () => {
		const r = rig();
		r.next.value = { ok: true, judgement: judgement({ problems: UNMET }) };
		r.agent.value = { ok: true, status: "idle", sessionPath: SESSION };
		r.answer.value = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
		await r.sweeper.sweep();
		expect(r.answerCalls).toHaveLength(1);
		expect(r.reminders).toHaveLength(1);
		expect(r.warnings.filter((w) => w.event === "task_question_read_failed")).toEqual([]);
	});

	test("AC-3: working, blocked and gone never ask the session reader", async () => {
		const r = rig();
		r.answer.value = asking(QUESTION);
		for (const status of ["working", "blocked", "gone"] as const) {
			r.agent.value = { ok: true, status, sessionPath: SESSION };
			await r.sweeper.sweep();
		}
		expect(r.answerCalls).toEqual([]);
		expect(questionCards(r)).toHaveLength(0);
	});
});

describe("agy worker limit", () => {
	const LIMIT_SCREEN = "● Ran (bun test) ok\n  Error: RESOURCE_EXHAUSTED: You have exhausted your capacity\n>";
	const agyRig = () => {
		const r = rig({}, { risk: "L1", workerModel: "agy:gemini-4-hydrogen-high" });
		// Unmet conditions with the agent idle and PROGRESS stale: both the nudge and the reminder would go out.
		r.next.value = { ok: true, judgement: judgement({ problems: ["AC-1 증거 없음"] }) };
		r.clock.ms = T0 + 40 * MIN;
		return r;
	};

	test("AC-6: RESOURCE_EXHAUSTED on the screen blocks the task, posts one agy 한도 card and sends no nudge", async () => {
		const r = agyRig();
		r.screen.value = { ok: true, output: LIMIT_SCREEN };
		await r.sweeper.sweep();
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		expect(r.ledger.history(r.row.taskId).at(-1)).toMatchObject({ toStatus: "blocked", reason: "agy 한도" });
		expect(texts(r)).toHaveLength(1);
		expect(texts(r)[0]?.split("\n")[0]).toStartWith("⛔ agy 한도 · 로그 회전");
		expect(texts(r)[0]).toContain("<@100000000000000001>");
		expect(texts(r)[0]).toContain("RESOURCE_EXHAUSTED");
		expect(r.reminders).toEqual([]);
		for (let i = 0; i < 3; i++) {
			r.clock.ms += 40 * MIN;
			await r.sweeper.sweep();
		}
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		expect(texts(r).filter((text) => text.includes("agy 한도"))).toHaveLength(1);
		expect(r.reminders).toEqual([]);
	});

	test("AC-6: a resume lifts the hold; the same limit then blocks again with a new card", async () => {
		const r = agyRig();
		r.screen.value = { ok: true, output: LIMIT_SCREEN };
		await r.sweeper.sweep();
		r.clock.ms += 60 * MIN;
		r.ledger.transition(r.row.taskId, "working", "bot", "resume dispatch");
		r.ledger.recordNotice(r.row.taskId, `resume:${r.clock.ms}`);
		await r.sweep({ after: 5 * MIN });
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		expect(texts(r).filter((text) => text.includes("agy 한도"))).toHaveLength(2);
		expect(r.reminders).toEqual([]);
	});

	test("no limit line, an unreadable screen, or an omp worker: the nudge goes out as before", async () => {
		const clean = agyRig();
		clean.screen.value = { ok: true, output: "● Ran (bun test) ok\n>" };
		await clean.sweeper.sweep();
		const unread = agyRig();
		unread.screen.value = { ok: false, error: "agent read failed" };
		await unread.sweeper.sweep();
		const omp = rig({}, { risk: "L1" });
		omp.next.value = { ok: true, judgement: judgement({ problems: ["AC-1 증거 없음"] }) };
		omp.screen.value = { ok: true, output: LIMIT_SCREEN };
		await omp.sweeper.sweep();
		for (const r of [clean, unread, omp]) {
			expect(r.ledger.require(r.row.taskId).status).toBe("working");
			expect(r.reminders).toHaveLength(1);
			expect(texts(r).some((text) => text.includes("agy 한도"))).toBe(false);
		}
		expect(unread.infos.some((entry) => entry.event === "task_agy_screen_read_failed")).toBe(true);
		expect(omp.readCalls.count).toBe(0);
	});

	test("AC-5: a headless agy row's screen is never read; its 429 turn end blocks it with one card and no herdr word", async () => {
		const r = rig({}, { risk: "L0", runtime: "headless", workerModel: "agy:gemini-4-hydrogen-high" });
		r.screen.value = { ok: true, output: LIMIT_SCREEN };
		await r.sweeper.sweep();
		expect(r.readCalls.count).toBe(0);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		const error = "agy rate limited (429): RESOURCE_EXHAUSTED (code 429): Individual quota reached.";
		await r.sweeper.blockOnAgyLimit(r.row, error);
		await r.sweeper.blockOnAgyLimit(r.row, error);
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		const cards = texts(r).filter((text) => text.includes("agy 한도"));
		expect(cards).toHaveLength(1);
		expect(cards[0]).toContain("헤드리스 agy 워커");
		expect(cards[0]).not.toContain("herdr");
		expect(cards[0]).toContain("RESOURCE_EXHAUSTED");
		const reminded = r.reminders.length;
		r.clock.ms += 120 * MIN;
		await r.sweeper.sweep();
		expect(r.reminders).toHaveLength(reminded);
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
	});

	test("blockOnAgyLimit ignores done, cancelled and review tasks without posting an agy 한도 card", async () => {
		const error = "agy rate limited (429): RESOURCE_EXHAUSTED (code 429): Individual quota reached.";
		const inReview = rig({}, { risk: "L0", runtime: "headless", workerModel: "agy:gemini-4-hydrogen-high" });
		inReview.ledger.transition(inReview.row.taskId, "review", "bot", "outcome");
		await inReview.sweeper.blockOnAgyLimit(inReview.row, error);
		expect(inReview.ledger.require(inReview.row.taskId).status).toBe("review");
		expect(texts(inReview).filter((text) => text.includes("agy 한도"))).toHaveLength(0);

		const done = rig({}, { risk: "L0", runtime: "headless", workerModel: "agy:gemini-4-hydrogen-high" });
		done.ledger.transition(done.row.taskId, "review", "bot", "outcome");
		done.ledger.transition(done.row.taskId, "done", "human", "merged");
		await done.sweeper.blockOnAgyLimit(done.row, error);
		expect(done.ledger.require(done.row.taskId).status).toBe("done");
		expect(texts(done).filter((text) => text.includes("agy 한도"))).toHaveLength(0);

		const cancelled = rig({}, { risk: "L0", runtime: "headless", workerModel: "agy:gemini-4-hydrogen-high" });
		cancelled.ledger.transition(cancelled.row.taskId, "cancelled", "human", "stopped");
		await cancelled.sweeper.blockOnAgyLimit(cancelled.row, error);
		expect(cancelled.ledger.require(cancelled.row.taskId).status).toBe("cancelled");
		expect(texts(cancelled).filter((text) => text.includes("agy 한도"))).toHaveLength(0);
	});
});

describe("TaskSweeper: one retry prompt before a blocked card", () => {
	const RETRIED = "**사유**: 토큰 없음 (재도전 1회 뒤)";
	const retries = (r: Rig) => r.reminders.filter((text) => text.startsWith(BLOCK_RETRY_HEAD));
	/** A block seen at T0 + 5 min gets its retry prompt; herdr then says the agent is working on it. */
	const retriedRig = async (): Promise<Rig> => {
		const r = rig();
		r.clock.ms = T0 + 5 * MIN;
		await r.sweep({ next: blocked() });
		expect(retries(r)).toHaveLength(1);
		r.agent.value = { ok: true, status: "working" };
		return r;
	};
	/** The block went to the owner in this sweep: blocked, 🚧, one card saying the retry came first. */
	const expectRetriedCard = async (r: Rig) => {
		const [result] = await r.sweeper.sweep();
		expect(result?.actions).toContain("working → blocked, 🚧");
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		expect(added(r)).toEqual(["🚧"]);
		expect(texts(r)).toHaveLength(1);
		expect(texts(r)[0]?.split("\n")).toContain(RETRIED);
		await r.sweeper.sweep();
		expect(texts(r)).toHaveLength(1);
		expect(added(r)).toEqual(["🚧"]);
		expect(retries(r)).toHaveLength(1);
	};

	test("AC-1: a first block sends exactly one retry prompt and nothing else; the same state again sends nothing", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "working" };
		r.clock.ms = T0 + 5 * MIN;
		r.next.value = blocked();
		const [first] = await r.sweeper.sweep();
		expect(first?.actions).toEqual(["block retry to agent"]);
		expect(r.reminders).toEqual([`${BLOCK_RETRY_HEAD}\n- blocked_reason: 토큰 없음`]);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		expect(reactions(r)).toEqual([]);
		expect(posts(r)).toEqual([]);
		expect(marks(r, "blockretry:")).toEqual([`blockretry:${T0 + 5 * MIN}`]);
		r.clock.ms += 5 * MIN;
		const [second] = await r.sweeper.sweep();
		expect(second?.actions).toEqual(["block retry pending"]);
		expect(r.reminders).toHaveLength(1);
		expect(posts(r)).toEqual([]);
		expect(reactions(r)).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
	});

	test("AC-2 (a): PROGRESS written after the retry with herdr idle → blocked, 🚧 and one card marked as retried", async () => {
		const r = await retriedRig();
		r.clock.ms += 5 * MIN;
		r.next.value = blocked({ updatedAtMs: T0 + 8 * MIN });
		r.agent.value = { ok: true, status: "idle" };
		await expectRetriedCard(r);
		// Written after the retry with herdr neither working nor stopped (unknown) is enough on its own; unwritten is not.
		for (const [updatedAtMs, carded] of [
			[T0, false],
			[T0 + 8 * MIN, true],
		] as const) {
			const other = await retriedRig();
			other.clock.ms += 5 * MIN;
			other.next.value = blocked({ updatedAtMs });
			other.agent.value = { ok: true, status: "unknown" };
			await other.sweeper.sweep();
			expect(posts(other)).toHaveLength(carded ? 1 : 0);
		}
	});

	test("AC-2 (b): herdr gone or blocked → blocked, 🚧 and one card marked as retried", async () => {
		for (const status of ["gone", "blocked"] as const) {
			const r = await retriedRig();
			r.clock.ms += 5 * MIN;
			r.agent.value = { ok: true, status };
			const [result] = await r.sweeper.sweep();
			expect(result?.actions).toContain("working → blocked, 🚧");
			expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
			expect(added(r)).toEqual(["🚧"]);
			expect(texts(r)).toHaveLength(1);
			expect(texts(r)[0]?.split("\n")).toContain(RETRIED);
			await r.sweeper.sweep();
			expect(texts(r)).toHaveLength(1);
		}
	});

	test("AC-2 (c): 30 minutes after the retry the card goes up whatever herdr says, even when herdr cannot be asked", async () => {
		const r = await retriedRig();
		r.next.value = blocked({ updatedAtMs: T0 + 8 * MIN });
		r.clock.ms = T0 + 5 * MIN + BLOCK_RETRY_WAIT_MS - 1;
		await r.sweeper.sweep();
		expect(posts(r)).toEqual([]);
		r.clock.ms = T0 + 5 * MIN + BLOCK_RETRY_WAIT_MS;
		await expectRetriedCard(r);

		// A failed lookup: only the 30 minutes count, a PROGRESS write does not.
		const lost = await retriedRig();
		lost.agent.value = { ok: false, error: "herdr down" };
		lost.next.value = blocked({ updatedAtMs: T0 + 8 * MIN });
		lost.clock.ms = T0 + 10 * MIN;
		await lost.sweeper.sweep();
		expect(posts(lost)).toEqual([]);
		lost.clock.ms = T0 + 5 * MIN + BLOCK_RETRY_WAIT_MS;
		await lost.sweeper.sweep();
		expect(texts(lost)).toHaveLength(1);
		expect(texts(lost)[0]?.split("\n")).toContain(RETRIED);
	});

	test("AC-3: PROGRESS written after the retry while herdr is working, before 30 minutes → no card", async () => {
		const r = await retriedRig();
		const calls = r.statusCalls.count;
		for (const minutes of [10, 20, 34]) {
			r.clock.ms = T0 + minutes * MIN;
			r.next.value = blocked({ updatedAtMs: T0 + (minutes - 1) * MIN, blockedReason: `시도 ${minutes}` });
			await r.sweeper.sweep();
		}
		expect(posts(r)).toEqual([]);
		expect(reactions(r)).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		expect(retries(r)).toHaveLength(1);
		// One herdr question per sweep.
		expect(r.statusCalls.count).toBe(calls + 3);
	});

	test("AC-4: needs_owner from the start goes to the card at once, without a retry", async () => {
		const r = rig();
		r.clock.ms = T0 + 5 * MIN;
		r.next.value = blocked({ needsOwner: true });
		await r.sweeper.sweep();
		expect(r.reminders).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		expect(added(r)).toEqual(["🚧"]);
		expect(texts(r)).toHaveLength(1);
		expect(texts(r)[0]?.split("\n")).toContain("**사유**: 토큰 없음");
		expect(marks(r, "blockretry:")).toEqual([]);
	});

	test("AC-4: needs_owner written after the retry goes to the card in that sweep, herdr working or not", async () => {
		const r = await retriedRig();
		r.clock.ms += 5 * MIN;
		r.next.value = blocked({ needsOwner: true, updatedAtMs: T0 + 9 * MIN });
		await expectRetriedCard(r);
		expect(r.reminders).toHaveLength(1);
	});

	test("AC-5: back to working after the retry → no card, a blockcleared mark; a new block is retried once more", async () => {
		const r = await retriedRig();
		r.clock.ms += 5 * MIN;
		r.next.value = { ok: true, judgement: judgement({ updatedAtMs: T0 + 9 * MIN }) };
		const [cleared] = await r.sweeper.sweep();
		expect(cleared?.actions).toContain("block cleared after retry");
		expect(marks(r, "blockcleared:")).toEqual([`blockcleared:${T0 + 5 * MIN}`]);
		expect(posts(r)).toEqual([]);
		expect(reactions(r)).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");

		r.clock.ms += 5 * MIN;
		r.next.value = blocked({ updatedAtMs: T0 + 14 * MIN, blockedReason: "다른 벽" });
		await r.sweeper.sweep();
		expect(retries(r)).toHaveLength(2);
		expect(retries(r)[1]).toBe(`${BLOCK_RETRY_HEAD}\n- blocked_reason: 다른 벽`);
		expect(posts(r)).toEqual([]);
		expect(marks(r, "blockretry:")).toHaveLength(2);
	});

	test("AC-6: the fourth block of one resume window goes to the card at once; after resumeTask it is retried again", async () => {
		const r = rig();
		r.agent.value = { ok: true, status: "working" };
		for (let n = 1; n <= BLOCK_RETRY_MAX; n++) {
			r.clock.ms += 5 * MIN;
			r.next.value = blocked();
			await r.sweeper.sweep();
			expect(retries(r)).toHaveLength(n);
			r.clock.ms += 5 * MIN;
			r.next.value = { ok: true, judgement: judgement() };
			await r.sweeper.sweep();
		}
		expect(marks(r, "blockcleared:")).toHaveLength(BLOCK_RETRY_MAX);
		r.clock.ms += 5 * MIN;
		r.next.value = blocked();
		const [capped] = await r.sweeper.sweep();
		expect(capped?.actions).toEqual(["working → blocked, 🚧", "blocked notice"]);
		expect(retries(r)).toHaveLength(BLOCK_RETRY_MAX);
		expect(texts(r)).toHaveLength(1);
		expect(texts(r)[0]?.split("\n")).toContain("**사유**: 토큰 없음");

		const dispatch: TaskDispatchDeps = {
			ledger: r.ledger,
			secretsDir: "/home/secrets",
			timezone: "Asia/Seoul",
			originKey: `discord/ch/${CH}/t/${T1}`,
			threadRef: () => `${CH}:${T1}`,
			rootText: () => undefined,
			channels: registryOf(new DiscordChannel(r.transport, { ownerUserId: OWNER })),
			now: () => r.clock.ms,
			workspaceDir: "/ws",
			run: async (cmd) => ({
				code: 0,
				stdout: cmd.includes("list")
					? JSON.stringify({ result: { agents: [{ name: r.row.agent, agent_status: "idle" }] } })
					: "{}",
				timedOut: false,
			}),
			log: noop,
		};
		r.clock.ms += 5 * MIN;
		await resumeTask(dispatch, { id: r.row.taskId, task: "다시 해", host: undefined });
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		const before = texts(r).length;
		r.clock.ms += 5 * MIN;
		await r.sweep({ next: blocked() });
		expect(retries(r)).toHaveLength(BLOCK_RETRY_MAX + 1);
		expect(
			texts(r)
				.slice(before)
				.filter((text) => text.startsWith("🚧")),
		).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
	});

	test("AC-7: a failed retry send goes to the card in that sweep, unmarked, and is not sent again next sweep", async () => {
		const sent: string[] = [];
		const r = rig({
			remind: async (_row, text) => {
				sent.push(text);
				return { ok: false, error: "agent_gone" };
			},
		});
		r.clock.ms = T0 + 5 * MIN;
		r.next.value = blocked();
		const [result] = await r.sweeper.sweep();
		expect(result?.actions).toEqual(["block retry failed", "working → blocked, 🚧", "blocked notice"]);
		expect(sent.filter((text) => text.startsWith(BLOCK_RETRY_HEAD))).toHaveLength(1);
		expect(marks(r, "blockretry:")).toEqual([]);
		expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
		expect(added(r)).toEqual(["🚧"]);
		expect(texts(r)).toHaveLength(1);
		expect(texts(r)[0]?.split("\n")).toContain("**사유**: 토큰 없음");
		await r.sweep({ after: 5 * MIN });
		expect(sent.filter((text) => text.startsWith(BLOCK_RETRY_HEAD))).toHaveLength(1);
		expect(texts(r)).toHaveLength(1);
	});

	// r67 F2: a failed send must not consume one of the 3 retry windows. Three failed sends in one resume
	// window leave the budget untouched, so the fourth block still gets its retry prompt (the old code recorded
	// the mark before the send, so the fourth block went straight to the card with no prompt attempted).
	test("r67 F2: three failed retry sends leave the budget untouched — the fourth block still gets a retry prompt", async () => {
		const sent: string[] = [];
		let failuresLeft = 3;
		const r = rig({
			remind: async (_row, text) => {
				sent.push(text);
				if (failuresLeft > 0) {
					failuresLeft -= 1;
					return { ok: false, error: "agent_gone" };
				}
				return { ok: true };
			},
		});
		const block = async (): Promise<readonly string[] | undefined> => {
			r.next.value = blocked();
			const [result] = await r.sweeper.sweep();
			return result?.actions;
		};
		const unblock = async (): Promise<void> => {
			r.next.value = { ok: true, judgement: judgement({ updatedAtMs: r.clock.ms }) };
			await r.sweeper.sweep();
			expect(r.ledger.require(r.row.taskId).status).toBe("working");
		};
		for (let i = 0; i < 3; i += 1) {
			r.clock.ms = T0 + (5 + i * 10) * MIN;
			expect(await block()).toEqual(["block retry failed", "working → blocked, 🚧", "blocked notice"]);
			expect(marks(r, "blockretry:")).toEqual([]);
			r.clock.ms += 5 * MIN;
			await unblock();
		}
		r.clock.ms = T0 + 40 * MIN;
		expect(await block()).toEqual(["block retry to agent"]);
		expect(sent.filter((text) => text.startsWith(BLOCK_RETRY_HEAD))).toHaveLength(4);
		expect(marks(r, "blockretry:")).toEqual([`blockretry:${T0 + 40 * MIN}`]);
		expect(r.ledger.require(r.row.taskId).status).toBe("working");
		expect(texts(r)).toHaveLength(3);
	});

	test("AC-7: a frozen or owner-paused task goes to the card at once, without a retry", async () => {
		const frozen = rig({ frozen: () => FREEZE });
		const paused = rig();
		paused.ledger.pauseTask(paused.row.taskId);
		for (const r of [frozen, paused]) {
			r.clock.ms = T0 + 5 * MIN;
			r.next.value = blocked();
			await r.sweeper.sweep();
			expect(r.reminders).toEqual([]);
			expect(marks(r, "blockretry:")).toEqual([]);
			expect(r.ledger.require(r.row.taskId).status).toBe("blocked");
			expect(added(r)).toEqual(["🚧"]);
			expect(texts(r)).toHaveLength(1);
			expect(texts(r)[0]?.split("\n")).toContain("**사유**: 토큰 없음");
		}
	});
});
