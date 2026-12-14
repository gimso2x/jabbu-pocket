import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DiscordCallError } from "../src/channel/discord-errors";
import type { Daemon } from "../src/daemon/daemon";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import type { TaskJudgement } from "../src/tasks/checker";
import { acceptanceItems } from "../src/tasks/docs";
import { landTask, type TaskLandDeps, type TaskLandResult } from "../src/tasks/land";
import type { TaskRow } from "../src/tasks/ledger";
import {
	buildBlockedCard,
	buildReachedCard,
	buildReviewWaitingCard,
	CANCEL_NOTE,
	cardMessage,
	MERGE_NOTE,
	parseTaskCancelAction,
	parseTaskRecommendActionId,
	RECOMMEND_NOTE,
	taskCancelActionId,
	taskCancelConfirmActionId,
	taskCancelKeepActionId,
	taskLandNote,
	taskMergeActionId,
	taskRecommendActionId,
} from "../src/tasks/notify";
import { GUILD, makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import type { FakeDiscordCall } from "./helpers/discord-fake-transport";
import { testDaemon } from "./helpers/disk";

describe("task-cancel-button", () => {
	const CHANNEL = "111111111111111111";
	const THREAD = "222222222222222222";
	const RECOMMEND = "A안: 캐시를 끄고 다시 측정";
	const clock = { now: () => Date.now() };

	type Update = Extract<FakeDiscordCall, { method: "editMessage" }>;

	let home: TestHome;
	let daemon: Daemon;
	let transport: WaitingDiscordTransport;
	let port: DiscordChannel;
	let logs: string[];
	let customLand: ((row: TaskRow, deps: TaskLandDeps) => Promise<TaskLandResult>) | undefined;
	let landCalls: number;

	beforeEach(async () => {
		home = makeHome("jabbu-cancel-button-");
		logs = [];
		customLand = undefined;
		landCalls = 0;
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		transport.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD });
		port = new DiscordChannel(transport, { ownerUserId: OWNER });
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			config: home.config,
			channels: [new DiscordBinding(port)],
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			taskLand: async (row, deps) => {
				landCalls += 1;
				return customLand !== undefined ? customLand(row, deps) : landTask(row, deps);
			},
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
	});

	afterEach(async () => {
		await daemon.stop();
		home.remove();
	});

	const blockedJudgement = (recommend: string) =>
		({
			blockedReason: "DB 경로를 정해야 함",
			decision: { question: "어느 경로?", recommend, impact: "재시작 필요" },
			current: "S2",
		}) as unknown as TaskJudgement;

	const reachedJudgement = () =>
		({
			acChecked: 2,
			summary: ["변경 완료"],
			problems: [],
			integrityWarnings: [],
			checks: [{ id: "AC-1", ok: true, signal: "bun test", detail: "2 pass" }],
			evidence: {},
		}) as unknown as TaskJudgement;

	function seedTask(status: TaskRow["status"], threadRef = `${CHANNEL}:${THREAD}`): TaskRow {
		const tasks = daemon.store.tasks;
		const row = tasks.register({
			title: "로그 회전",
			risk: "L2",
			originKey: `discord/ch/${CHANNEL}/t/${THREAD}`,
			threadRef,
			host: null,
			repo: "/r/repo",
			acceptance: acceptanceItems(["하나", "둘"]),
		});
		if (status !== "working") tasks.transition(row.taskId, status, "bot");
		return tasks.require(row.taskId);
	}

	async function postTaskCard(card: ReturnType<typeof buildBlockedCard>): Promise<string> {
		const posted = await port.post({ conversationId: CHANNEL, threadId: THREAD }, cardMessage(card, port));
		return posted.messageId;
	}

	let seq = 0n;
	function pressButton(customId: string, cardId: string): Promise<void> {
		seq += 1n;
		return transport.emitInteraction({
			id: String(800_000_000_000_000_000n + seq),
			application_id: "600000000000000000",
			type: 3,
			token: `token-${seq}`,
			channel_id: THREAD,
			guild_id: GUILD,
			member: { user: { id: OWNER } },
			data: { custom_id: customId, component_type: 2 },
			message: { id: cardId, channel_id: THREAD },
		});
	}

	const cardEdits = (ts: string): Update[] =>
		transport.calls.filter((c): c is Update => c.method === "editMessage" && c.messageId === ts);
	const cardText = (edit: Update | undefined): string => JSON.stringify(edit?.embeds ?? edit?.content ?? "");
	const customIdsOf = (edit: Update | undefined): string[] =>
		(edit?.components ?? []).flatMap((row) =>
			((row as { components?: Array<{ custom_id?: string }> }).components ?? []).flatMap((c) =>
				c.custom_id === undefined ? [] : [c.custom_id],
			),
		);
	const buttonStylesOf = (edit: Update | undefined): Array<[string | undefined, number | undefined]> =>
		(edit?.components ?? []).flatMap((row) =>
			((row as { components?: Array<{ label?: string; style?: number }> }).components ?? []).map((c) => [
				c.label,
				c.style,
			]),
		);

	describe("task cancel action parser and card builders", () => {
		test("parseTaskCancelAction distinguishes prompt, confirm, keep, and rejects invalid ids", () => {
			expect(parseTaskCancelAction("jabbu:task:cancel:T-20261109-07")).toEqual({
				kind: "prompt",
				taskId: "T-20261109-07",
			});
			expect(parseTaskCancelAction("jabbu:task:cancel-confirm:T-20261109-07")).toEqual({
				kind: "confirm",
				taskId: "T-20261109-07",
			});
			expect(parseTaskCancelAction("jabbu:task:cancel-keep:T-20261109-07")).toEqual({
				kind: "keep",
				taskId: "T-20261109-07",
			});
			expect(parseTaskCancelAction("jabbu:task:cancel:bad")).toBeUndefined();
			expect(parseTaskCancelAction("jabbu:task:cancel-other:T-20261109-07")).toBeUndefined();
			expect(parseTaskCancelAction("jabbu:task:merge:T-20261109-07")).toBeUndefined();
			expect(parseTaskCancelAction("jabbu:task:recommend:T-20261109-07")).toBeUndefined();
		});

		test("all three task cards include a danger 취소 button, redacted origin value, and CANCEL_NOTE", () => {
			const row = {
				taskId: "T-20261109-07",
				title: "로그 회전",
				agent: "t-20261109-07",
				host: null,
				branch: "task/T-20261109-07",
				worktree: "/tmp/wt",
				tier: null,
				workerModel: null,
				tierReason: null,
				acceptance: acceptanceItems(["하나", "둘"]),
			} as unknown as TaskRow;

			const blockedWithRec = buildBlockedCard(row, blockedJudgement("A안 xoxb-TEST-0"), OWNER);
			expect(blockedWithRec.buttons).toEqual([
				{ actionId: taskRecommendActionId(row.taskId), label: "추천대로", value: "A안 [REDACTED]", style: "primary" },
				{ actionId: taskCancelActionId(row.taskId), label: "취소", value: "blocked:A안 [REDACTED]", style: "danger" },
			]);
			expect(blockedWithRec.note).toBe(`${RECOMMEND_NOTE} · ${CANCEL_NOTE}`);

			const blockedWithoutRec = buildBlockedCard(row, blockedJudgement(""), OWNER);
			expect(blockedWithoutRec.buttons).toEqual([
				{ actionId: taskCancelActionId(row.taskId), label: "취소", value: "blocked:", style: "danger" },
			]);
			expect(blockedWithoutRec.note).toBe(CANCEL_NOTE);

			const reachedFf = buildReachedCard(row, reachedJudgement(), OWNER);
			expect(reachedFf.buttons).toEqual([
				{ actionId: taskMergeActionId(row.taskId), label: "머지", value: row.taskId, style: "primary" },
				{ actionId: taskCancelActionId(row.taskId), label: "취소", value: "merge", style: "danger" },
			]);
			expect(reachedFf.note).toBe(`${MERGE_NOTE} · ${CANCEL_NOTE}`);

			const reachedPr = buildReachedCard(row, reachedJudgement(), OWNER, undefined, undefined, undefined, true);
			expect(reachedPr.buttons).toEqual([
				{ actionId: taskMergeActionId(row.taskId), label: "PR 올리기", value: row.taskId, style: "primary" },
				{ actionId: taskCancelActionId(row.taskId), label: "취소", value: "pr", style: "danger" },
			]);
			expect(reachedPr.note).toContain(CANCEL_NOTE);

			const reviewWait = buildReviewWaitingCard(row, 24, OWNER);
			expect(reviewWait.buttons).toEqual([
				{ actionId: taskMergeActionId(row.taskId), label: "머지", value: row.taskId, style: "primary" },
				{ actionId: taskCancelActionId(row.taskId), label: "취소", value: "merge", style: "danger" },
			]);
			expect(reviewWait.note).toBe(`${MERGE_NOTE} · ${CANCEL_NOTE}`);
		});
	});

	describe("TASK cancel 2-step Discord button flow", () => {
		test("blocked card (with recommendation): 취소 -> 확인 카드 -> 유지 -> 원래 버튼·추천값 복원 -> 추천대로 정상 동작", async () => {
			const row = seedTask("blocked");
			const secretRec = `${RECOMMEND} xoxb-TEST-0`;
			const cardTs = await postTaskCard(buildBlockedCard(row, blockedJudgement(secretRec), OWNER));

			await pressButton(taskCancelActionId(row.taskId), cardTs);
			const confirmEdit = cardEdits(cardTs).at(-1);
			expect(cardText(confirmEdit)).toContain("⚠️ 취소 확인 · 로그 회전");
			expect(buttonStylesOf(confirmEdit)).toEqual([
				["취소 확정", 4],
				["유지", 2],
			]);
			expect(customIdsOf(confirmEdit)).toEqual([
				taskCancelConfirmActionId(row.taskId),
				taskCancelKeepActionId(row.taskId),
			]);
			expect(daemon.store.tasks.require(row.taskId).status).toBe("blocked");

			await pressButton(taskCancelKeepActionId(row.taskId), cardTs);
			const restoredEdit = cardEdits(cardTs).at(-1);
			expect(cardText(restoredEdit)).toContain("🚧 막힘 · 로그 회전");
			expect(customIdsOf(restoredEdit)).toEqual([taskRecommendActionId(row.taskId), taskCancelActionId(row.taskId)]);

			await pressButton(taskRecommendActionId(row.taskId), cardTs);
			const inbound = daemon.store.listInbound().filter((entry) => entry.textRef.trim().startsWith("추천대로"));
			expect(inbound).toHaveLength(1);
			expect(inbound[0]?.textRef.trim()).toBe(`추천대로 (추천: ${RECOMMEND} [REDACTED])`);
			expect(cardEdits(cardTs).at(-1)?.components).toEqual([]);
		});

		test("blocked card (without recommendation): 취소 -> 유지 시 취소 버튼만 복원된다", async () => {
			const row = seedTask("blocked");
			const cardTs = await postTaskCard(buildBlockedCard(row, blockedJudgement(""), OWNER));

			await pressButton(taskCancelActionId(row.taskId), cardTs);
			await pressButton(taskCancelKeepActionId(row.taskId), cardTs);
			const restoredEdit = cardEdits(cardTs).at(-1);
			expect(customIdsOf(restoredEdit)).toEqual([taskCancelActionId(row.taskId)]);
			expect(buttonStylesOf(restoredEdit)).toEqual([["취소", 4]]);
		});

		test("blocked card: 취소 -> 취소 확정 시 human 전이·❌ 리액션·버튼 제거가 일어난다", async () => {
			const row = seedTask("blocked");
			const cardTs = await postTaskCard(buildBlockedCard(row, blockedJudgement(RECOMMEND), OWNER));

			await pressButton(taskCancelActionId(row.taskId), cardTs);
			await pressButton(taskCancelConfirmActionId(row.taskId), cardTs);

			const closed = daemon.store.tasks.require(row.taskId);
			expect(closed.status).toBe("cancelled");
			const history = daemon.store.tasks.history(row.taskId);
			expect(history.at(-1)).toMatchObject({
				fromStatus: "blocked",
				toStatus: "cancelled",
				actor: "human",
				reason: "cancel button",
			});
			const reactions = transport.calls.filter((c) => c.method === "addReaction");
			expect(reactions).toContainEqual({
				method: "addReaction",
				channelId: CHANNEL,
				messageId: THREAD,
				emoji: "❌",
			});
			const settledEdit = cardEdits(cardTs).at(-1);
			expect(cardText(settledEdit)).toContain("❌ 취소 · 로그 회전");
			expect(cardText(settledEdit)).toMatch(/❌ 취소됨 · \d\d:\d\d — 워크트리·브랜치는 그대로 남습니다/);
			expect(settledEdit?.components).toEqual([]);
			expect(logs.some((line) => line.includes("event=task_cancel_done") && line.includes("from=blocked"))).toBe(true);
			expect(logs.some((line) => line.includes("event=action_ignored"))).toBe(false);
		});

		test("review cards (PR reached & review waiting): 유지 시 원래 머지/PR 버튼이 복원되고 취소 확정 시 cancelled로 닫힌다", async () => {
			customLand = async () => ({ state: "pr-open", url: "https://github.com/acme/repo/pull/7" });
			const prRow = seedTask("review");
			const prCardTs = await postTaskCard(
				buildReachedCard(prRow, reachedJudgement(), OWNER, undefined, undefined, undefined, true),
			);
			await pressButton(taskCancelActionId(prRow.taskId), prCardTs);
			await pressButton(taskCancelKeepActionId(prRow.taskId), prCardTs);
			const prRestored = cardEdits(prCardTs).at(-1);
			expect(buttonStylesOf(prRestored)).toEqual([
				["PR 올리기", 1],
				["취소", 4],
			]);
			await pressButton(taskMergeActionId(prRow.taskId), prCardTs);
			expect(landCalls).toBe(1);

			const waitRow = seedTask("review");
			const waitCardTs = await postTaskCard(buildReviewWaitingCard(waitRow, 24, OWNER));
			await pressButton(taskCancelActionId(waitRow.taskId), waitCardTs);
			await pressButton(taskCancelConfirmActionId(waitRow.taskId), waitCardTs);
			expect(daemon.store.tasks.require(waitRow.taskId).status).toBe("cancelled");
			expect(daemon.store.tasks.history(waitRow.taskId).at(-1)).toMatchObject({
				fromStatus: "review",
				toStatus: "cancelled",
				actor: "human",
			});
			expect(logs.some((line) => line.includes("event=task_cancel_done") && line.includes("from=review"))).toBe(true);
		});

		test("edge cases: concurrent confirm duplicate, closed/missing task, in-flight landing, and draining daemon", async () => {
			const row1 = seedTask("blocked");
			const card1 = await postTaskCard(buildBlockedCard(row1, blockedJudgement(RECOMMEND), OWNER));
			await pressButton(taskCancelActionId(row1.taskId), card1);
			await Promise.all([
				pressButton(taskCancelConfirmActionId(row1.taskId), card1),
				pressButton(taskCancelConfirmActionId(row1.taskId), card1),
			]);
			expect(logs.filter((l) => l.includes("event=task_cancel_done") && l.includes(row1.taskId))).toHaveLength(1);
			expect(
				logs.filter((l) => l.includes("event=task_cancel_ignored") && l.includes("reason=duplicate")),
			).toHaveLength(1);

			// Closed (done/cancelled) and missing tasks clear buttons and log ignored.
			const doneRow = seedTask("review");
			const doneCard = await postTaskCard(buildReviewWaitingCard(doneRow, 24, OWNER));
			daemon.store.tasks.transition(doneRow.taskId, "done", "human", "done");
			await pressButton(taskCancelActionId(doneRow.taskId), doneCard);
			expect(cardEdits(doneCard).at(-1)?.components).toEqual([]);
			expect(cardText(cardEdits(doneCard).at(-1))).toContain("이미 닫힌 작업입니다 (done)");

			await pressButton(taskCancelKeepActionId(row1.taskId), card1);
			expect(logs.filter((l) => l.includes("event=task_cancel_keep_ignored"))).toHaveLength(1);

			const missingCard = await postTaskCard(buildReviewWaitingCard(doneRow, 24, OWNER));
			await pressButton(taskCancelConfirmActionId("T-20991231-99"), missingCard);
			expect(cardEdits(missingCard).at(-1)).toMatchObject({
				content: "⚠️ 이 TASK를 찾을 수 없음 (T-20991231-99)",
				components: [],
			});

			// In-flight landing blocks cancel prompt & confirm without disturbing landing.
			let markStarted!: () => void;
			const landStarted = new Promise<void>((resolve) => {
				markStarted = resolve;
			});
			let finishLand!: (result: TaskLandResult) => void;
			const landWait = new Promise<TaskLandResult>((resolve) => {
				finishLand = resolve;
			});
			customLand = async () => {
				markStarted();
				return landWait;
			};
			const flightRow = seedTask("review");
			const mergeCard = await postTaskCard(buildReachedCard(flightRow, reachedJudgement(), OWNER));
			const otherCard = await postTaskCard(buildReviewWaitingCard(flightRow, 24, OWNER));
			const mergePending = pressButton(taskMergeActionId(flightRow.taskId), mergeCard);
			await landStarted;

			await pressButton(taskCancelActionId(flightRow.taskId), otherCard);
			expect(cardText(cardEdits(otherCard).at(-1))).toContain("이미 반영 중이라 취소할 수 없음");
			expect(cardEdits(otherCard).at(-1)?.components).toEqual([]);
			expect(logs.some((l) => l.includes("event=task_cancel_ignored") && l.includes("reason=in_flight"))).toBe(true);

			finishLand({ state: "pr-open", url: "https://github.com/acme/repo/pull/9" });
			await mergePending;
			expect(cardEdits(mergeCard).at(-1)?.components).toEqual([]);

			// Draining refuses confirm without marking card permanently settled.
			const drainRow = seedTask("blocked");
			const drainCard = await postTaskCard(buildBlockedCard(drainRow, blockedJudgement(""), OWNER));
			await pressButton(taskCancelActionId(drainRow.taskId), drainCard);
			daemon.setDraining(true);
			await pressButton(taskCancelConfirmActionId(drainRow.taskId), drainCard);
			daemon.setDraining(false);
			expect(daemon.store.tasks.require(drainRow.taskId).status).toBe("blocked");
			expect(cardText(cardEdits(drainCard).at(-1))).toContain("재시작 준비 중이라 취소를 받지 않음");
			expect(logs.some((l) => l.includes("event=task_cancel_ignored") && l.includes("reason=draining"))).toBe(true);
		});
	});
});

describe("task-merge-button", () => {
	const CHANNEL = "111111111111111111";
	const THREAD = "222222222222222222";
	const RECOMMEND = "A안: 캐시를 끄고 다시 측정";
	const clock = { now: () => Date.now() };

	type Update = Extract<FakeDiscordCall, { method: "editMessage" }>;

	let home: TestHome;
	let daemon: Daemon;
	let transport: WaitingDiscordTransport;
	let port: DiscordChannel;
	let logs: string[];
	/** What the core landing answers when a test sets it (the real `landTask` otherwise). */
	let landAnswer: TaskLandResult | undefined;
	/** How often the core landing was asked. */
	let landCalls: number;

	beforeEach(async () => {
		home = makeHome("jabbu-merge-button-");
		logs = [];
		landAnswer = undefined;
		landCalls = 0;
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		transport.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD });
		port = new DiscordChannel(transport, { ownerUserId: OWNER });
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			config: home.config,
			channels: [new DiscordBinding(port)],
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			taskLand: async (row, deps) => {
				landCalls += 1;
				return landAnswer ?? landTask(row, deps);
			},
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
	});

	afterEach(async () => {
		await daemon.stop();
		home.remove();
	});

	const judged = (recommend: string) =>
		({
			blockedReason: "DB 경로를 정해야 함",
			decision: { question: "어느 경로?", recommend, impact: "재시작 필요" },
			current: "S2",
		}) as unknown as TaskJudgement;

	/** The ledger row's card as the bot posts it in the task thread: a blocked task's carries 추천대로, any other 머지. */
	async function postCard(row: TaskRow): Promise<string> {
		const card =
			row.status === "blocked"
				? buildBlockedCard(row, judged(RECOMMEND), OWNER)
				: buildReviewWaitingCard(row, 24, OWNER);
		const posted = await port.post({ conversationId: CHANNEL, threadId: THREAD }, cardMessage(card, port));
		return posted.messageId;
	}

	/** A registered [TASK] in `status`, its thread `threadRef`, and the id of its card posted in that thread. */
	async function seedTask(status: TaskRow["status"], threadRef = `${CHANNEL}:${THREAD}`) {
		const tasks = daemon.store.tasks;
		const row = tasks.register({
			title: "로그 회전",
			risk: "L2",
			originKey: `discord/ch/${CHANNEL}/t/${THREAD}`,
			threadRef,
			host: null,
			repo: "/r/repo",
			acceptance: acceptanceItems(["하나", "둘"]),
		});
		if (status !== "working") tasks.transition(row.taskId, status, "bot");
		return { taskId: row.taskId, cardTs: await postCard(tasks.require(row.taskId)) };
	}

	let interactionSeq = 0n;
	function pressButton(customId: string, cardId: string): Promise<void> {
		interactionSeq += 1n;
		return transport.emitInteraction({
			id: String(800_000_000_000_000_000n + interactionSeq),
			application_id: "600000000000000000",
			type: 3,
			token: `token-${interactionSeq}`,
			channel_id: THREAD,
			guild_id: GUILD,
			member: { user: { id: OWNER } },
			data: { custom_id: customId, component_type: 2 },
			message: { id: cardId, channel_id: THREAD },
		});
	}

	const click = (taskId: string, cardTs: string): Promise<void> => pressButton(`jabbu:task:merge:${taskId}`, cardTs);

	const markerFailure = () => new DiscordCallError("definitive", "discord_http_404:10003 Unknown Channel", 404, 10003);

	const markers = () => transport.posts((text: string) => text === "🔘 머지 (버튼)");
	const mergeInbounds = () => daemon.store.listInbound().filter((row) => row.textRef.trim() === "머지해");
	const cardEdits = (ts: string): Update[] =>
		transport.calls.filter((c): c is Update => c.method === "editMessage" && c.messageId === ts);
	/** The card's embed (header, fields, note) or, for a plain redraw, its content, as one string. */
	const cardText = (edit: Update | undefined): string => JSON.stringify(edit?.embeds ?? edit?.content ?? "");

	describe("TASK merge button", () => {
		test("a click on a review task's card: one 🔘 marker and one owner '머지해' in the task thread; the card keeps header and fields, loses the button", async () => {
			const { taskId, cardTs } = await seedTask("review");
			await click(taskId, cardTs);
			expect(markers()).toHaveLength(1);
			expect(markers()[0]).toMatchObject({ channelId: THREAD });
			const inbound = mergeInbounds();
			expect(inbound).toHaveLength(1);
			expect(inbound[0]).toMatchObject({ threadRef: `${CHANNEL}:${THREAD}` });
			const last = cardEdits(cardTs).at(-1);
			const embed = last?.embeds?.[0] as { title?: string; fields?: unknown[] } | undefined;
			expect(embed?.title).toBe("🔍 머지 대기 · 로그 회전");
			expect(embed?.fields?.length).toBeGreaterThan(0);
			expect(last?.components).toEqual([]);
			// The core could not land it (no worktree): the note says so before "머지해" went in.
			expect(cardText(last)).toMatch(/▶ 머지 요청됨 · \d\d:\d\d — 코어가 넘김: worktree 없음: /);
			expect(logs.some((l) => l.includes("event=action_ignored"))).toBe(false);
		});

		test("merge button: two clicks on the same card without awaiting the first: one inbound, the second is a logged duplicate", async () => {
			const { taskId, cardTs } = await seedTask("review");
			await Promise.all([click(taskId, cardTs), click(taskId, cardTs)]);
			expect(markers()).toHaveLength(1);
			expect(mergeInbounds()).toHaveLength(1);
			expect(logs.filter((l) => l.includes("event=task_merge_ignored") && l.includes("reason=duplicate"))).toHaveLength(
				1,
			);
		});

		test("a task not in review and a task that does not exist: no inbound, task_merge_ignored, the card loses its button", async () => {
			const working = await seedTask("working");
			await click(working.taskId, working.cardTs);
			expect(cardText(cardEdits(working.cardTs).at(-1))).toContain("이미 처리됐거나 머지할 상태가 아님 (working)");
			const missingCard = await postCard(daemon.store.tasks.require(working.taskId));
			await click("T-20991231-99", missingCard);
			expect(cardEdits(missingCard).at(-1)).toMatchObject({
				content: "⚠️ 이 TASK를 찾을 수 없음 (T-20991231-99)",
				components: [],
			});
			expect(markers()).toHaveLength(0);
			expect(mergeInbounds()).toHaveLength(0);
			expect(logs.filter((l) => l.includes("event=task_merge_ignored"))).toHaveLength(2);
		});

		test("a thread ref that does not parse: no inbound, task_merge_inject_rejected, the card says the request did not go in", async () => {
			const { taskId, cardTs } = await seedTask("review", "not-a-thread");
			await click(taskId, cardTs);
			expect(markers()).toHaveLength(0);
			expect(mergeInbounds()).toHaveLength(0);
			expect(logs.some((l) => l.includes("event=task_merge_inject_rejected") && l.includes("reason=bad_thread"))).toBe(
				true,
			);
			expect(cardText(cardEdits(cardTs).at(-1))).toContain("⚠️ 머지 요청을 넣지 못함");
		});

		test("the marker post fails: no inbound, task_merge_inject_rejected, the card note turns into the reply hint", async () => {
			const { taskId, cardTs } = await seedTask("review");
			transport.failNext.createMessage = [markerFailure()];
			await click(taskId, cardTs);
			expect(mergeInbounds()).toHaveLength(0);
			const rejected = logs.filter((l) => l.includes("event=task_merge_inject_rejected"));
			expect(rejected).toHaveLength(1);
			expect(rejected[0]).toContain("reason=error");
			expect(rejected[0]).not.toContain("marker=");
			const edits = cardEdits(cardTs);
			expect(cardText(edits[0])).toMatch(/▶ 머지 요청됨/);
			expect(cardText(edits.at(-1))).toContain("⚠️ 머지 요청을 넣지 못함");
		});
	});

	describe("TASK merge button: PR 착지 결과(pr 모드)는 카드 노트만 바꾼다", () => {
		const URL = "https://github.com/acme/widgets/pull/7";
		const answers: Array<[string, TaskLandResult]> = [
			["pr-open", { state: "pr-open", url: URL }],
			["rework", { state: "rework", reason: "CI 실패: test" }],
		];

		test.each(answers)(
			"%s: 스레드에 카드·마커·'머지해'를 더 올리지 않고 카드 노트가 결과 문구로 바뀌며 버튼은 빠진다",
			async (_name, answer) => {
				landAnswer = answer;
				const { taskId, cardTs } = await seedTask("review");
				const postsBefore = transport.calls.filter((c) => c.method === "createMessage").length;
				await click(taskId, cardTs);
				expect(transport.calls.filter((c) => c.method === "createMessage")).toHaveLength(postsBefore);
				expect(markers()).toHaveLength(0);
				expect(mergeInbounds()).toHaveLength(0);
				const last = cardEdits(cardTs).at(-1);
				expect(last?.components).toEqual([]);
				expect(cardText(last)).toContain(taskLandNote(answer));
				expect(cardText(last)).not.toMatch(/ff merge|push origin/);
				expect(cardText(last)).toContain("🔍 머지 대기 · 로그 회전");
			},
		);
	});

	describe("TASK merge button: 막힌 PR 착지는 다시 시도 버튼을 남긴다", () => {
		const stopped = (taskId: string, state: "blocked" | "held" | "active" | "rework") =>
			daemon.store.tasks.setLand(taskId, {
				mode: "pr",
				state,
				requestedBy: "owner",
				sha: "a".repeat(40),
				baseBranch: "main",
				reason: "누출 검사 실패",
				prLand: { branch: "task/x" },
			});
		const buttons = (edit: Update | undefined): string => JSON.stringify(edit?.components ?? []);

		test.each(["blocked", "held"] as const)(
			"PR %s 기록으로 끝난 클릭: 카드에 머지(PR 다시 올리기) 버튼이 남고 두 번째 클릭이 착지를 다시 부른다",
			async (state) => {
				landAnswer = { state: "blocked", reason: "누출 검사 실패" };
				const { taskId, cardTs } = await seedTask("review");
				stopped(taskId, state);
				await click(taskId, cardTs);
				const last = cardEdits(cardTs).at(-1);
				expect(buttons(last)).toContain(`jabbu:task:merge:${taskId}`);
				expect(buttons(last)).toContain("PR 다시 올리기");
				expect(buttons(last)).toContain(`jabbu:task:fix:${taskId}`);
				expect(buttons(last)).toContain(`jabbu:task:cancel:${taskId}`);
				expect(cardText(last)).toContain(taskLandNote(landAnswer));
				expect(landCalls).toBe(1);
				await click(taskId, cardTs);
				expect(landCalls).toBe(2);
				expect(buttons(cardEdits(cardTs).at(-1))).toContain("PR 다시 올리기");
				expect(logs.some((l) => l.includes("event=task_merge_ignored") && l.includes("reason=duplicate"))).toBe(false);
				expect(markers()).toHaveLength(0);
			},
		);

		describe("워커가 고치기", () => {
			const fixClick = (taskId: string, cardTs: string): Promise<void> =>
				pressButton(`jabbu:task:fix:${taskId}`, cardTs);
			const fixMarkers = () => transport.posts((text: string) => text === "🔘 워커가 고치기 (버튼)");
			const fixInbounds = (taskId: string) =>
				daemon.store.listInbound().filter((row) => row.textRef.trim().startsWith(`${taskId} PR 반영이 멈췄어`));

			test("멈춘 PR 착지 카드의 클릭: 스레드에 표지 1개와 멈춘 사유를 담은 오너 답 1개, 카드 버튼은 빠지고 착지는 다시 부르지 않는다", async () => {
				landAnswer = { state: "blocked", reason: "누출 검사 실패 1건: docs/guide.md:344" };
				const { taskId, cardTs } = await seedTask("review");
				stopped(taskId, "blocked");
				await click(taskId, cardTs);
				await fixClick(taskId, cardTs);
				expect(fixMarkers()).toHaveLength(1);
				const inbound = fixInbounds(taskId);
				expect(inbound).toHaveLength(1);
				expect(inbound[0]?.textRef).toContain("누출 검사 실패 1건: docs/guide.md:344");
				expect(inbound[0]).toMatchObject({ threadRef: `${CHANNEL}:${THREAD}` });
				const last = cardEdits(cardTs).at(-1);
				expect(last?.components).toEqual([]);
				expect(cardText(last)).toMatch(/▶ 워커에게 고치기 요청됨 · \d\d:\d\d/);
				expect(landCalls).toBe(1);
			});

			test("PR 착지가 멈추지 않은 TASK: 답을 넣지 않고 이미 처리됐다고 카드에 적는다", async () => {
				const { taskId, cardTs } = await seedTask("review");
				stopped(taskId, "active");
				await fixClick(taskId, cardTs);
				expect(fixMarkers()).toHaveLength(0);
				expect(fixInbounds(taskId)).toHaveLength(0);
				expect(cardText(cardEdits(cardTs).at(-1))).toContain("이미 처리됐거나 PR 반영이 멈춘 상태가 아님 (review)");
				expect(logs.some((l) => l.includes("event=task_fix_ignored"))).toBe(true);
			});
		});

		test("한 번 더 막힌 뒤 landed로 끝나면 버튼이 빠진다", async () => {
			landAnswer = { state: "blocked", reason: "누출 검사 실패" };
			const { taskId, cardTs } = await seedTask("review");
			stopped(taskId, "blocked");
			await click(taskId, cardTs);
			landAnswer = { state: "pr-open", url: "https://github.com/acme/widgets/pull/7" };
			stopped(taskId, "active");
			await click(taskId, cardTs);
			expect(landCalls).toBe(2);
			expect(buttons(cardEdits(cardTs).at(-1))).toBe("[]");
		});

		test.each([
			["ff blocked(PR 기록 없음)", { state: "blocked", reason: "dirty" }, undefined],
			["pr-open", { state: "pr-open", url: "https://github.com/acme/widgets/pull/7" }, "active"],
			["rework", { state: "rework", reason: "CI 실패" }, "rework"],
			["handoff", { state: "handoff", reason: "원격" }, undefined],
			["landed", { state: "landed", baseBranch: "main", sha: "a".repeat(40), notes: [] }, "active"],
		] as const)("%s: 버튼이 없고 같은 카드를 두 번 누르면 두 번째는 무시된다", async (_name, answer, record) => {
			landAnswer = answer as TaskLandResult;
			const { taskId, cardTs } = await seedTask("review");
			if (record !== undefined) stopped(taskId, record);
			await click(taskId, cardTs);
			expect(buttons(cardEdits(cardTs).at(-1))).toBe("[]");
			await click(taskId, cardTs);
			expect(landCalls).toBe(1);
		});

		test("잘못된 상태(working)의 클릭에는 버튼이 없다", async () => {
			const { taskId, cardTs } = await seedTask("working");
			stopped(taskId, "blocked");
			await click(taskId, cardTs);
			expect(buttons(cardEdits(cardTs).at(-1))).toBe("[]");
			expect(landCalls).toBe(0);
		});
	});

	describe("blocked card: 추천대로 button", () => {
		const row = {
			taskId: "T-20261109-07",
			title: "로그 회전",
			agent: "t-20261109-07",
			host: null,
			branch: "task/T-20261109-07",
		} as unknown as TaskRow;
		test("a recommendation gives primary 추천대로 and danger 취소 buttons; without recommendation only 취소 appears", () => {
			const card = buildBlockedCard(row, judged("A안: /var/lib xoxb-TEST-0"), OWNER, "https://board/x");
			expect(card.buttons).toEqual([
				{
					actionId: "jabbu:task:recommend:T-20261109-07",
					label: "추천대로",
					value: "A안: /var/lib [REDACTED]",
					style: "primary",
				},
				{
					actionId: "jabbu:task:cancel:T-20261109-07",
					label: "취소",
					value: "blocked:A안: /var/lib [REDACTED]",
					style: "danger",
				},
			]);
			expect(card.note).toBe(
				"추천대로 = 위 추천 그대로 진행 · 다른 결정은 이 스레드에 답장 · 취소 = 작업 중단(워크트리·브랜치 보존) · 작업 보드: https://board/x",
			);
			expect(parseTaskRecommendActionId("jabbu:task:recommend:T-20261109-07")).toBe("T-20261109-07");
			expect(parseTaskRecommendActionId("jabbu:task:merge:T-20261109-07")).toBeUndefined();
			const without = buildBlockedCard(row, judged(""), OWNER);
			expect(without.buttons).toEqual([
				{
					actionId: "jabbu:task:cancel:T-20261109-07",
					label: "취소",
					value: "blocked:",
					style: "danger",
				},
			]);
			expect(without.note).toBe("취소 = 작업 중단(워크트리·브랜치 보존)");
		});

		test("a block that already had its retry prompt says so at the end of the reason line", () => {
			const card = buildBlockedCard(row, judged(""), OWNER, undefined, true);
			expect(card.text.split("\n")).toContain("*사유*: DB 경로를 정해야 함 (재도전 1회 뒤)");
			expect(card.body?.split("\n")[0]).toBe("*사유*: DB 경로를 정해야 함 (재도전 1회 뒤)");
			expect(buildBlockedCard(row, judged(""), OWNER).text).not.toContain("재도전");
		});

		test("the blocked card text is byte for byte what it was before the button", () => {
			expect(buildBlockedCard(row, judged("A안: /var/lib"), OWNER, "https://board/x").text).toBe(
				`🚧 멈춤 · 로그 회전 — 결정이 필요합니다. (local/t-20261109-07 · T-20261109-07) {{mention:${OWNER}}}\n\n*사유*: DB 경로를 정해야 함\n*질문*: 어느 경로?\n*추천*: A안: /var/lib\n*영향*: 재시작 필요\n*지금 단계*: S2\n*답하는 법*: 이 스레드에 결정을 적어 주시면 그 답을 담당 에이전트에 넘겨 재개합니다.\n\n작업 보드\nhttps://board/x`,
			);
			expect(buildBlockedCard(row, judged(""), OWNER).text).toBe(
				`🚧 멈춤 · 로그 회전 — 결정이 필요합니다. (local/t-20261109-07 · T-20261109-07) {{mention:${OWNER}}}\n\n*사유*: DB 경로를 정해야 함\n*질문*: 어느 경로?\n*영향*: 재시작 필요\n*지금 단계*: S2\n*답하는 법*: 이 스레드에 결정을 적어 주시면 그 답을 담당 에이전트에 넘겨 재개합니다.`,
			);
		});
	});

	describe("TASK recommend button (막힘 카드 추천대로)", () => {
		const recommendClick = (taskId: string, cardTs: string): Promise<void> =>
			pressButton(`jabbu:task:recommend:${taskId}`, cardTs);
		const recommendMarkers = () => transport.posts((text: string) => text === "🔘 추천대로 (버튼)");
		const recommendInbounds = () =>
			daemon.store.listInbound().filter((row) => row.textRef.trim().startsWith("추천대로"));

		test("a click on a blocked task's card: one 🔘 marker and one owner '추천대로 (추천: …)' in the task thread; the card loses its button and keeps the recommendation in its note", async () => {
			const { taskId, cardTs } = await seedTask("blocked");
			await recommendClick(taskId, cardTs);
			expect(recommendMarkers()).toHaveLength(1);
			expect(recommendMarkers()[0]).toMatchObject({ channelId: THREAD });
			const inbound = recommendInbounds();
			expect(inbound).toHaveLength(1);
			expect(inbound[0]?.textRef.trim().startsWith(`추천대로 (추천: ${RECOMMEND})`)).toBe(true);
			expect(inbound[0]).toMatchObject({ threadRef: `${CHANNEL}:${THREAD}` });
			const last = cardEdits(cardTs).at(-1);
			const embed = last?.embeds?.[0] as { title?: string } | undefined;
			expect(embed?.title).toBe("🚧 막힘 · 로그 회전");
			expect(last?.components).toEqual([]);
			expect(cardText(last)).toMatch(/▶ 추천대로 진행 요청됨 · \d\d:\d\d — 추천: A안: 캐시를 끄고 다시 측정/);
			expect(logs.some((l) => l.includes("event=action_ignored"))).toBe(false);
		});

		test("recommend button: two clicks on the same card without awaiting the first: one inbound, the second is a logged duplicate", async () => {
			const { taskId, cardTs } = await seedTask("blocked");
			await Promise.all([recommendClick(taskId, cardTs), recommendClick(taskId, cardTs)]);
			expect(recommendMarkers()).toHaveLength(1);
			expect(recommendInbounds()).toHaveLength(1);
			expect(
				logs.filter((l) => l.includes("event=task_recommend_ignored") && l.includes("reason=duplicate")),
			).toHaveLength(1);
		});

		test("a task that is not blocked and a task that does not exist: no inbound, the card note says it is already handled", async () => {
			const working = await seedTask("working");
			await recommendClick(working.taskId, working.cardTs);
			expect(cardText(cardEdits(working.cardTs).at(-1))).toContain("이미 처리됐거나 막힌 상태가 아님 (working)");
			const missingCard = await postCard(daemon.store.tasks.require(working.taskId));
			await recommendClick("T-20991231-99", missingCard);
			const missingEdit = cardEdits(missingCard).at(-1);
			expect(missingEdit?.content).toStartWith("이미 처리됐거나");
			expect(missingEdit?.components).toEqual([]);
			expect(recommendMarkers()).toHaveLength(0);
			expect(recommendInbounds()).toHaveLength(0);
			expect(logs.filter((l) => l.includes("event=task_recommend_ignored"))).toHaveLength(2);
		});

		test("a thread ref that does not parse: no inbound, task_recommend_inject_rejected, the card says the recommendation did not go in", async () => {
			const { taskId, cardTs } = await seedTask("blocked", "not-a-thread");
			await recommendClick(taskId, cardTs);
			expect(recommendMarkers()).toHaveLength(0);
			expect(recommendInbounds()).toHaveLength(0);
			expect(
				logs.some((l) => l.includes("event=task_recommend_inject_rejected") && l.includes("reason=bad_thread")),
			).toBe(true);
			expect(cardText(cardEdits(cardTs).at(-1))).toContain("⚠️ 추천을 넣지 못함");
		});

		test("the marker post fails: no inbound, task_recommend_inject_rejected, the card note turns into the reply hint", async () => {
			const { taskId, cardTs } = await seedTask("blocked");
			transport.failNext.createMessage = [markerFailure()];
			await recommendClick(taskId, cardTs);
			expect(recommendInbounds()).toHaveLength(0);
			const rejected = logs.filter((l) => l.includes("event=task_recommend_inject_rejected"));
			expect(rejected).toHaveLength(1);
			expect(rejected[0]).toContain("reason=error");
			const edits = cardEdits(cardTs);
			expect(cardText(edits[0])).toMatch(/▶ 추천대로 진행 요청됨/);
			expect(cardText(edits.at(-1))).toContain("⚠️ 추천을 넣지 못함");
		});
	});
});
