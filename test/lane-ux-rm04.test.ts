import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChannelAdapter, ChannelBinding } from "../src/channel/adapter";
import type { ChannelPort } from "../src/channel/port";
import { ChannelRegistry } from "../src/channel/registry";
import type { DiscordChannelConfig } from "../src/config";
import type { TurnSettledInfo } from "../src/core/mailbox";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { isLaneOrigin, taskOriginKey } from "../src/core/origin-prefixes";
import { STALL_NOTIFY_MS } from "../src/core/types";
import { Daemon } from "../src/daemon/daemon";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { escalateTurnFailures, notifyProviderLimit, notifyStall } from "../src/daemon/daemon-owner-post";
import type { DaemonStore } from "../src/daemon/daemon-store";
import { handleTurnSettled } from "../src/daemon/daemon-task-resume";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { routeLaneButtonAction } from "../src/daemon/lane-button-handler";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import { clipOwnerWords, formatLaneOwnerAlert } from "../src/lanes/owner-alerts";
import { laneStopActionId } from "../src/lanes/proof-card-guard";
import { evaluateUnreportedLaneTurn, lastTurnUtterance } from "../src/lanes/turn-utterance";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import type { LaneRow } from "../src/store/lane-rows";
import { TASK_STOP_NOTE, taskStopActionId } from "../src/tasks/card-buttons";
import { acceptanceItems } from "../src/tasks/docs";
import { buildAcceptedCard } from "../src/tasks/notify";
import { CHANNEL, GUILD, makeHome, OWNER, OWNER_DM, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import type { FakeDiscordCall } from "./helpers/discord-fake-transport";
import { testDaemonOptions } from "./helpers/disk";
import { makeRepo } from "./helpers/git-fixtures";
import { laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();

const THREAD_ROOT = "990000000000000001";
const STRANGER = "999999999999999999";

type Create = Extract<FakeDiscordCall, { method: "createMessage" }>;
type Edit = Extract<FakeDiscordCall, { method: "editMessage" }>;

const creates = (discord: WaitingDiscordTransport, match: (c: Create) => boolean) =>
	discord.calls.filter((c): c is Create => c.method === "createMessage" && match(c));

const edits = (discord: WaitingDiscordTransport, match: (e: Edit) => boolean) =>
	discord.calls.filter((c): c is Edit => c.method === "editMessage" && match(c));

const customIds = (components: readonly unknown[] | undefined): string[] =>
	(components ?? []).flatMap((row) =>
		((row as { components?: Array<{ custom_id?: string }> }).components ?? [])
			.map((b) => b.custom_id)
			.filter((id): id is string => id !== undefined),
	);

let home: TestHome;
let repos: string[];
let temps: string[];
let daemons: Daemon[];
let seq = 0n;

beforeEach(() => {
	home = makeHome("jabbu-rm04-ux-");
	repos = [];
	temps = [];
	daemons = [];
	seq = 0n;
});

afterEach(async () => {
	for (const d of daemons) await d.stop();
	home.remove();
	for (const repo of repos) removeRepoAndWorktrees(repo);
	for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

async function bootDaemon(
	discord: WaitingDiscordTransport,
	opts: { holdTurns?: boolean } = {},
): Promise<{
	daemon: Daemon;
	logs: string[];
	port: ChannelPort;
	channels: ChannelRegistry;
	options: DaemonOptions;
}> {
	const logs: string[] = [];
	const clock = { now: () => 1_800_000_000_000 };
	const sessions = new FakeSessionStore();
	const binding = new DiscordBinding(new DiscordChannel(discord, { ownerUserId: OWNER }), { peerPartWaitMs: 0 });
	const channels = new ChannelRegistry();
	channels.register(binding.port);
	const bindings: ChannelBinding[] = [binding];
	const config = {
		...home.config,
		channels: {
			discord: { ...(home.config.channels.discord as DiscordChannelConfig), laneChannelId: CHANNEL },
		},
	};
	const options: DaemonOptions = testDaemonOptions({
		config,
		channels: bindings,
		log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
		clock,
		stopDrainMs: 10,
		driverFactory: (_origin, sessionDir) =>
			new FakeOmpDriver({ sessionDir, store: sessions, ...(opts.holdTurns ? { holdTurns: true } : {}) }),
	});
	const daemon = new Daemon(options);
	daemons.push(daemon);
	await daemon.start();
	return { daemon, logs, port: binding.port, channels, options };
}

function clickInteraction(
	discord: WaitingDiscordTransport,
	customId: string,
	channelId: string,
	messageId: string,
	userId = OWNER,
) {
	seq += 1n;
	return discord.emitInteraction({
		id: String(850_000_000_000_000_000n + seq),
		application_id: "600000000000000000",
		type: 3,
		token: `tok-${seq}`,
		channel_id: channelId,
		guild_id: GUILD,
		member: { user: { id: userId } },
		data: { custom_id: customId, component_type: 2 },
		message: { id: messageId, channel_id: channelId },
	});
}

async function startLaneViaDaemon(
	daemon: Daemon,
	discord: WaitingDiscordTransport,
	title: string,
	repo: string,
): Promise<LaneRow> {
	await daemon.inject({ origin: `discord/dm/${OWNER_DM}`, asOwner: true, text: `작업: ${title} @${repo}` });
	await discord.waitForPosts((t) => t.includes("작업 레인") && t.includes("을 시작했습니다"));
	const lane = daemon.store.listLanes().find((l) => l.title === title);
	if (lane === undefined) throw new Error(`lane ${title} not created`);
	return lane;
}

function makeAlertCtx(
	daemon: Daemon,
	channels: ChannelRegistry,
	options: DaemonOptions,
	dmNotices: string[] = [],
	ctxLogs: string[] = [],
): DaemonContext {
	const clock = { now: () => 1_800_000_000_000 };
	const fakeAdapter: ChannelAdapter = {
		platform: "discord",
		botUserId: "500000000000000000",
		start: async () => {},
		stop: async () => {},
		pumpDeliveries: async () => 0,
		tick: async () => {},
		setStalled: async () => {},
		setProgress: async () => {},
		postNotice: async (_ch, text) => {
			dmNotices.push(text);
			return true;
		},
		ingestOwner: async () => "dropped",
		setChannelPolicy: () => {},
		connectionState: () => ({ state: "up", since: 0 }),
		recover: () => {},
	};
	return {
		options,
		clock,
		clockFormat: new Intl.DateTimeFormat("ko-KR"),
		log: createLogger({ sink: (line) => ctxLogs.push(line), clock, redact }),
		channels,
		adapters: new Map([["discord", fakeAdapter]]),
		frozen: () => undefined,
		store: daemon.store as unknown as DaemonStore,
		router: undefined,
		lanes: undefined,
		lanesAvailable: false,
		broker: undefined,
		wikiNotes: undefined,
		taskGates: undefined,
		lander: undefined,
		checkRunner: undefined,
		remoteCheckRunner: undefined,
		taskSweeper: undefined,
		requestIdleSweep: () => {},
	};
}

describe("RM-04 owner-language alerts (#448)", () => {
	test("clipOwnerWords strips secrets/internal IDs/ISO timestamps and cuts at word boundary", () => {
		const raw =
			"2026-12-03T04:05:06.123Z jabbu/work/alpha opRef=req_77 xoxb-secret-token database connection refused repeatedly across workers without recovery";
		const clipped = clipOwnerWords(raw, 72);
		expect(clipped).not.toContain("2026-12-03T04:05:06");
		expect(clipped).not.toContain("jabbu/work/alpha");
		expect(clipped).not.toContain("req_77");
		expect(clipped).not.toContain("xoxb-");
		expect(clipped).toEndWith("…");
		expect(clipped).not.toContain("worke…");
	});

	test("formatLaneOwnerAlert avoids internal IDs and counters", () => {
		const stall = formatLaneOwnerAlert({ kind: "stall", title: "인증 정리", silentMinutes: 31 });
		expect(stall).toContain("「인증 정리」");
		expect(stall).toContain("31분째");
		expect(stall).not.toMatch(/jabbu\/|opRef=|T\d{2}:/);

		const fail = formatLaneOwnerAlert({
			kind: "turn_failures",
			title: "인증 정리",
			detail: "401 Unauthorized invalid api key",
		});
		expect(fail).toContain("인증 또는 로그인 상태");

		const limit = formatLaneOwnerAlert({
			kind: "provider_limit",
			title: "인증 정리",
			detail: "rate limit reached, retry in 12m",
			model: "anthropic/claude-opus-4-6",
		});
		expect(limit).toContain("12m 뒤");
		expect(limit).toContain("anthropic/claude-opus-4-6");
	});

	test("routes [TASK] stall alert to task thread with Stop button while regular chat alert goes to owner DM", async () => {
		const discord = new WaitingDiscordTransport();
		discord.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		discord.setChannel({ id: THREAD_ROOT, type: 11, parentId: CHANNEL, guildId: GUILD });
		const { daemon, channels, options } = await bootDaemon(discord);
		daemon.store.setOwnerHome({ platform: "discord", conversationId: OWNER_DM });
		const dmNotices: string[] = [];
		const ctx = makeAlertCtx(daemon, channels, options, dmNotices);

		const row = daemon.store.tasks.register({
			title: "결제 모듈",
			risk: "L2",
			originKey: `discord/ch/${CHANNEL}/t/${THREAD_ROOT}`,
			threadRef: `${CHANNEL}:${THREAD_ROOT}`,
			host: null,
			repo: "/r/repo",
			acceptance: acceptanceItems(["테스트 통과"]),
		});
		const taskOrigin = taskOriginKey(row.agent);
		await notifyStall(ctx, {
			originKey: taskOrigin,
			threadRef: `${CHANNEL}:${THREAD_ROOT}`,
			opRef: "op-task-stall",
			kind: "notify",
			phase: "stream",
			count: 1,
			totalSilentMs: STALL_NOTIFY_MS,
		});
		const threadPosts = creates(
			discord,
			(c) => c.channelId === THREAD_ROOT && (c.content ?? "").includes("「결제 모듈」"),
		);
		expect(threadPosts).toHaveLength(1);
		expect(customIds(threadPosts[0]?.components)).toEqual([taskStopActionId(row)]);
		expect(dmNotices).toEqual([]);

		// Regular chat DM alert keeps legacy owner DM wording untouched
		await notifyStall(ctx, {
			originKey: `discord/dm/${OWNER_DM}`,
			threadRef: `${OWNER_DM}:m1`,
			opRef: "op-chat-stall",
			kind: "notify",
			phase: "stream",
			count: 1,
			totalSilentMs: STALL_NOTIFY_MS,
		});
		expect(dmNotices).toHaveLength(1);
		expect(dmNotices[0]).toContain(`[자가보고] discord/dm/${OWNER_DM}`);
	});
});

describe("RM-04 owner-language alert routing & no-report last utterance (#448, #468)", () => {
	test("lastTurnUtterance extracts toolUse assistant text strictly after cursor", () => {
		const sessionDir = tempDir("jabbu-sess-");
		temps.push(sessionDir);
		const jsonl = join(sessionDir, "sess.jsonl");
		writeFileSync(
			jsonl,
			[
				JSON.stringify({
					id: "e0",
					type: "message",
					message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "이전 턴 발화" }] },
				}),
				JSON.stringify({
					id: "e1",
					type: "message",
					message: { role: "user", content: [{ type: "text", text: "새 지시" }] },
				}),
				JSON.stringify({
					id: "e2",
					type: "message",
					message: {
						role: "assistant",
						stopReason: "toolUse",
						content: [
							{ type: "text", text: "먼저 config.ts 라인 수를 확인하겠습니다." },
							{ type: "toolCall", name: "read" },
						],
					},
				}),
			].join("\n"),
		);
		expect(lastTurnUtterance(sessionDir, "e1")).toBe("먼저 config.ts 라인 수를 확인하겠습니다.");
		expect(lastTurnUtterance(sessionDir, "e2")).toBeUndefined();
	});

	test("evaluateUnreportedLaneTurn posts utterance when active work lane ends silently, skips when reported or [TASK]", () => {
		const sessionDir = tempDir("jabbu-turn-");
		temps.push(sessionDir);
		writeFileSync(
			join(sessionDir, "run.jsonl"),
			[
				JSON.stringify({
					id: "u1",
					type: "message",
					message: { role: "user", content: [{ type: "text", text: "시작" }] },
				}),
				JSON.stringify({
					id: "a1",
					type: "message",
					message: {
						role: "assistant",
						stopReason: "toolUse",
						content: [{ type: "text", text: "파일 스캔이 끝나 다음 단계로 갑니다." }],
					},
				}),
			].join("\n"),
		);
		const baseLane = {
			name: "alpha",
			title: "알파 작업",
			threadRef: `${CHANNEL}:${THREAD_ROOT}`,
			originKey: "jabbu/work/alpha",
			cwd: sessionDir,
			sessionDir,
			status: "working" as const,
			history: [{ at: 100, event: "started" }],
			meta: { statusTs: "1", startedAt: 100, lastProgressAt: 100, steerSeq: 0 },
			createdAt: 100,
			updatedAt: 100,
		};
		expect(isLaneOrigin(baseLane.originKey)).toBe(true);

		const hit = evaluateUnreportedLaneTurn(baseLane, {
			originKey: baseLane.originKey,
			answerEmpty: true,
			startedAt: 200,
			entryCursor: "u1",
		});
		expect(hit?.hasUtterance).toBe(true);
		expect(hit?.text).toContain("「알파 작업」 턴이 상태 보고 없이 끝났습니다.");
		expect(hit?.text).toContain("파일 스캔이 끝나 다음 단계로 갑니다.");

		// Skips when lane called jabbu_progress since startedAt
		const reported = { ...baseLane, history: [{ at: 250, event: "progress", detail: "50%" }] };
		expect(
			evaluateUnreportedLaneTurn(reported, {
				originKey: baseLane.originKey,
				answerEmpty: true,
				startedAt: 200,
				entryCursor: "u1",
			}),
		).toBeUndefined();

		// Skips when origin is headless [TASK] (preserves task_turn_output_dropped invariant)
		expect(
			evaluateUnreportedLaneTurn(baseLane, {
				originKey: "jabbu/task/t-20261203-01",
				answerEmpty: true,
				startedAt: 200,
				entryCursor: "u1",
			}),
		).toBeUndefined();
	});

	test("notifyStall, escalateTurnFailures, notifyProviderLimit post to thread with Stop button for work lanes & tasks", async () => {
		const discord = new WaitingDiscordTransport();
		discord.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		discord.setChannel({ id: THREAD_ROOT, type: 11, parentId: CHANNEL, guildId: GUILD });
		const repo = makeRepo(repos, "rm04-alert-repo");
		const { daemon, channels, options } = await bootDaemon(discord, { holdTurns: true });
		const lane = await startLaneViaDaemon(daemon, discord, "경보 테스트", repo);
		const laneThreadId = lane.threadRef.split(":")[1] ?? "";
		discord.setChannel({ id: laneThreadId, type: 11, parentId: CHANNEL, guildId: GUILD });

		// Exercise notify functions & handleTurnSettled with typed DaemonContext
		expect(daemon.store.getLane(lane.name)?.meta.guard?.runSeq).toBe(1);
		const daemonCtx = makeAlertCtx(daemon, channels, options);

		const stallPosted = await notifyStall(daemonCtx, {
			originKey: lane.originKey,
			threadRef: lane.threadRef,
			opRef: "op-stall-1",
			kind: "notify",
			phase: "stream",
			count: 1,
			totalSilentMs: STALL_NOTIFY_MS,
		});
		expect(stallPosted).toBe(true);
		const stallMsgs = creates(
			discord,
			(c) => c.channelId === laneThreadId && (c.content ?? "").includes("응답이 멈춰 있습니다"),
		);
		expect(stallMsgs).toHaveLength(1);
		expect(customIds(stallMsgs[0]?.components)).toEqual([laneStopActionId(lane.name, 1)]);

		escalateTurnFailures(daemonCtx, {
			originKey: lane.originKey,
			threadRef: lane.threadRef,
			failures: 3,
			reason: "connection timed out from api",
			modelHealed: false,
		});
		await discord.waitForPosts((text) => text.includes("반복해서 실패"));
		const failMsgs = creates(
			discord,
			(c) => c.channelId === laneThreadId && (c.content ?? "").includes("반복해서 실패"),
		);
		expect(failMsgs).toHaveLength(1);
		expect(customIds(failMsgs[0]?.components)).toEqual([laneStopActionId(lane.name, 1)]);

		notifyProviderLimit(daemonCtx, {
			originKey: lane.originKey,
			threadRef: lane.threadRef,
			attempt: 1,
			maxAttempts: 3,
			errorMessage: "429 rate limit resets in 5m",
		});
		await discord.waitForPosts((text) => text.includes("사용량 한도"));
		const limitMsgs = creates(discord, (c) => c.channelId === laneThreadId && (c.content ?? "").includes("5m 뒤"));
		expect(limitMsgs).toHaveLength(1);

		// Also exercise handleTurnSettled fallback post when lane session JSONL has a toolUse utterance
		const laneRow = daemon.store.getLane(lane.name);
		if (laneRow === undefined) throw new Error("lane row missing");
		mkdirSync(laneRow.sessionDir, { recursive: true });
		writeFileSync(
			join(laneRow.sessionDir, "turn.jsonl"),
			JSON.stringify({
				id: "msg-1",
				type: "message",
				message: {
					role: "assistant",
					stopReason: "toolUse",
					content: [{ type: "text", text: "수정 전 테스트 구조를 확인하는 중입니다." }],
				},
			}),
		);
		handleTurnSettled(daemonCtx, {
			originKey: lane.originKey,
			text: "",
			openDialogs: 0,
			startedAt: 1_900_000_000_000,
			entryCursor: null,
			answerEmpty: true,
		});
		await discord.waitForPosts((text) => text.includes("상태 보고 없이 끝났습니다"));
		expect(
			creates(discord, (c) => c.channelId === laneThreadId && (c.content ?? "").includes("테스트 구조를 확인")),
		).toHaveLength(1);
	});
	test("OriginMailbox -> onTurnSettled reports answerEmpty even when closingAnswer uses NO_ANSWER", async () => {
		const dir = tempDir("jabbu-empty-settled-");
		temps.push(dir);
		const clock = { now: () => 1_800_000_000_000 };
		const store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		const sessions = new FakeSessionStore();
		const settled: TurnSettledInfo[] = [];
		const settledDone = Promise.withResolvers<TurnSettledInfo>();
		const router = new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: createLogger({ sink: () => undefined, clock, redact }),
			statusProvider: () => "",
			onTurnSettled: (info) => {
				settled.push(info);
				settledDone.resolve(info);
			},
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions, respond: () => "" }),
		});
		const originKey = "jabbu/work/silent-lane";
		try {
			await router.route({
				platformMessageId: "m-empty-1",
				originKey,
				ownerVerified: true,
				text: "무보고 종료 테스트",
				threadRef: `${CHANNEL}:${THREAD_ROOT}`,
			});
			await settledDone.promise;
			expect(settled).toHaveLength(1);
			expect(settled[0]?.answerEmpty).toBe(true);
			expect(settled[0]?.startedAt).toBe(1_800_000_000_000);
			expect(settled[0]?.entryCursor).toBe("e2");
		} finally {
			await router.close();
			store.close();
		}
	});
});

describe("RM-04 proof card restore, stale card invalidation, & owner-only one-shot Stop (#472, #473)", () => {
	test("restores missing proof cards for BOTH pending and blocked closed lanes on tick after restart", async () => {
		const repo = makeRepo(repos, "rm04-restore-repo");
		const h = laneHarness(home.dir);
		try {
			const pendingLane = await h.manager.start({
				title: "pending 복원",
				cwd: repo,
				brief: "b1",
				acceptance: ["ok"],
				channel: CHANNEL,
			});
			const blockedLane = await h.manager.start({
				title: "blocked 복원",
				cwd: repo,
				brief: "b2",
				acceptance: ["ok"],
				channel: CHANNEL,
			});
			// Seed closed states with missing cardTs as if crash occurred before Outcome card post landed.
			h.store.transitionLane(
				pendingLane.name,
				"done-claimed",
				{ event: "claim", sha: pendingLane.meta.baseSha },
				{
					claim: { repo, commit: pendingLane.meta.baseSha ?? "HEAD", summary: "done", claimedAt: 1_800_000_000_000 },
					sha: pendingLane.meta.baseSha,
				},
			);
			h.store.transitionLane(
				pendingLane.name,
				"closed",
				{ event: "closed", sha: pendingLane.meta.baseSha },
				{ sha: pendingLane.meta.baseSha, land: { state: "pending", attempts: 0 } },
			);
			h.store.transitionLane(
				blockedLane.name,
				"done-claimed",
				{ event: "claim", sha: blockedLane.meta.baseSha },
				{
					claim: { repo, commit: blockedLane.meta.baseSha ?? "HEAD", summary: "done2", claimedAt: 0 },
					sha: blockedLane.meta.baseSha,
				},
			);
			h.store.transitionLane(
				blockedLane.name,
				"closed",
				{ event: "closed", sha: blockedLane.meta.baseSha },
				{ sha: blockedLane.meta.baseSha, land: { state: "blocked", attempts: 1, reason: "수동 충돌 해결 필요" } },
			);

			await h.manager.tick();
			const pAfter = h.store.getLane(pendingLane.name);
			const bAfter = h.store.getLane(blockedLane.name);
			expect(pAfter?.meta.land?.cardTs).toBeDefined();
			expect(bAfter?.meta.land?.cardTs).toBeDefined();
		} finally {
			h.close();
		}
	});

	test("lane one-shot Stop rejects non-owner, consumes persistently across restart, and retires old card buttons after !reopen", async () => {
		const repo = makeRepo(repos, "rm04-lane-stop-");
		const discord = new WaitingDiscordTransport();
		discord.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		const { daemon, logs, port, channels, options } = await bootDaemon(discord, { holdTurns: true });
		const lane = await startLaneViaDaemon(daemon, discord, "단발 중단 레인", repo);
		const threadId = lane.threadRef.split(":")[1] ?? "";
		discord.setChannel({ id: threadId, type: 11, parentId: CHANNEL, guildId: GUILD });

		// Post synthetic alert card holding the runSeq=1 Stop button inside the lane thread
		const alert1 = await port.post(
			{ conversationId: CHANNEL, threadId },
			{
				text: "⏳ 경보 1회",
				buttons: [{ actionId: laneStopActionId(lane.name, 1), label: "⏹ 중단", style: "danger" }],
			},
		);

		// 1) Non-owner click must be rejected by DiscordAdapter AND core defense-in-depth routeLaneButtonAction
		await clickInteraction(discord, laneStopActionId(lane.name, 1), threadId, alert1.messageId, STRANGER);
		expect(daemon.store.getLane(lane.name)?.status).toBe("working");
		expect(logs.some((l) => l.includes("event=action_denied"))).toBe(true);

		const ctxLogs: string[] = [];
		const ephemeralReplies: string[] = [];
		await routeLaneButtonAction(makeAlertCtx(daemon, channels, options, [], ctxLogs), {
			actionId: laneStopActionId(lane.name, 1),
			userId: STRANGER,
			channel: CHANNEL,
			messageTs: alert1.messageId,
			replyEphemeral: (text) => ephemeralReplies.push(text),
		});
		expect(ephemeralReplies).toEqual(["오너만 이 버튼을 누를 수 있습니다."]);
		expect(ctxLogs.some((l) => l.includes("event=lane_button_non_owner_ignored"))).toBe(true);
		expect(daemon.store.getLane(lane.name)?.status).toBe("working");

		// 2) First owner click pauses once and strips buttons
		await clickInteraction(discord, laneStopActionId(lane.name, 1), threadId, alert1.messageId, OWNER);
		await discord.waitForPosts((t) => t.includes("멈췄습니다"));
		expect(daemon.store.getLane(lane.name)?.status).toBe("paused");
		expect(daemon.store.getLane(lane.name)?.meta.guard?.stoppedRunSeq).toBe(1);
		expect(edits(discord, (e) => e.messageId === alert1.messageId).at(-1)?.components).toEqual([]);

		// 3) Restart daemon & click same runSeq=1 stop button again -> still rejected persistently!
		await daemon.stop();
		const { daemon: restarted, logs: logs2 } = await bootDaemon(discord, { holdTurns: true });
		await clickInteraction(discord, laneStopActionId(lane.name, 1), threadId, alert1.messageId, OWNER);
		expect(logs2.some((l) => l.includes("event=lane_stop_ignored") && l.includes("already_stopped"))).toBe(true);

		// 4) Resume lane via owner message (bumps runSeq -> 2); old runSeq=1 button is rejected as stale_run
		await discord.emitMessage({
			id: "720000000000000001",
			channel_id: threadId,
			guild_id: GUILD,
			author: { id: OWNER },
			content: "계속",
			type: 0,
		});
		await discord.waitForPosts((t) => t.includes("재개했습니다"));
		expect(restarted.store.getLane(lane.name)?.meta.guard?.runSeq).toBe(2);
		await clickInteraction(discord, laneStopActionId(lane.name, 1), threadId, alert1.messageId, OWNER);
		expect(logs2.some((l) => l.includes("event=lane_stop_ignored") && l.includes("stale_run"))).toBe(true);
		expect(restarted.store.getLane(lane.name)?.status).toBe("working");

		// 5) Seed a closed cardTs=oldCard1 -> transition to working (reopen style with retiredCardTs), verify stale merge rejection
		const oldCardId = "777000000000000001";
		const newCardId = "777000000000000002";
		restarted.store.transitionLane(
			lane.name,
			"done-claimed",
			{ event: "claim", sha: lane.meta.baseSha },
			{ sha: lane.meta.baseSha },
		);
		restarted.store.transitionLane(
			lane.name,
			"closed",
			{ event: "closed", sha: lane.meta.baseSha },
			{ sha: lane.meta.baseSha, land: { state: "pending", attempts: 0, cardTs: oldCardId } },
		);
		restarted.store.transitionLane(
			lane.name,
			"working",
			{ event: "reopened" },
			{ land: undefined, guard: { runSeq: 3, retiredCardTs: [oldCardId] } },
		);
		await clickInteraction(discord, `jabbu:lane:merge:${lane.name}`, threadId, oldCardId, OWNER);
		expect(logs2.some((l) => l.includes("event=lane_merge_stale_ignored"))).toBe(true);
		expect(edits(discord, (e) => e.messageId === oldCardId).at(-1)?.components).toEqual([]);

		// Re-close with a fresh cardTs; clicking oldCardId must also be rejected as retired/mismatched proof card
		restarted.store.transitionLane(
			lane.name,
			"done-claimed",
			{ event: "claim", sha: lane.meta.baseSha },
			{ sha: lane.meta.baseSha },
		);
		restarted.store.transitionLane(
			lane.name,
			"closed",
			{ event: "closed", sha: lane.meta.baseSha },
			{
				sha: lane.meta.baseSha,
				guard: { runSeq: 3, retiredCardTs: [oldCardId], landRunSeq: 3 },
				land: { state: "pending", attempts: 0, cardTs: newCardId },
			},
		);
		await clickInteraction(discord, `jabbu:lane:merge:${lane.name}`, threadId, oldCardId, OWNER);
		expect(edits(discord, (e) => e.messageId === oldCardId).at(-1)?.content).toContain(
			"이전 실행의 증빙 카드 버튼이라 무효화되었습니다.",
		);
	});

	test("[TASK] accepted card carries one-shot Stop button; rejects non-owner, double click across restart, and old run after resume", async () => {
		const discord = new WaitingDiscordTransport();
		discord.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		discord.setChannel({ id: THREAD_ROOT, type: 11, parentId: CHANNEL, guildId: GUILD });
		const { daemon, logs, port } = await bootDaemon(discord);

		const row = daemon.store.tasks.register({
			title: "단발 태스크 중지",
			risk: "L2",
			originKey: `discord/ch/${CHANNEL}/t/${THREAD_ROOT}`,
			threadRef: `${CHANNEL}:${THREAD_ROOT}`,
			host: null,
			repo: "/r/repo",
			acceptance: acceptanceItems(["ok"]),
		});
		const card = buildAcceptedCard(row, { goal: "목표", assumptions: "없음" }, undefined);
		expect(card.buttons).toEqual([
			{ actionId: taskStopActionId(row), label: "⏹ 중지", value: String(row.createdAt), style: "danger" },
		]);
		expect(card.note).toBe(TASK_STOP_NOTE);

		const posted = await port.post(
			{ conversationId: CHANNEL, threadId: THREAD_ROOT },
			{ text: card.text, buttons: card.buttons },
		);

		// 1) Non-owner click rejected without pausing task
		await clickInteraction(discord, taskStopActionId(row), THREAD_ROOT, posted.messageId, STRANGER);
		expect(daemon.store.tasks.isPaused(daemon.store.tasks.require(row.taskId))).toBe(false);
		expect(logs.some((l) => l.includes("event=action_denied"))).toBe(true);

		// 2) Owner click pauses task once and strips card buttons
		await clickInteraction(discord, taskStopActionId(row), THREAD_ROOT, posted.messageId, OWNER);
		expect(daemon.store.tasks.isPaused(daemon.store.tasks.require(row.taskId))).toBe(true);
		expect(daemon.store.tasks.require(row.taskId).notices[`stop:${row.createdAt}`]).toBeDefined();
		expect(edits(discord, (e) => e.messageId === posted.messageId).at(-1)?.components).toEqual([]);

		// 3) Restart daemon and click the same button again -> ignored (already_stopped)
		await daemon.stop();
		const { daemon: restarted, logs: logs2 } = await bootDaemon(discord);
		await clickInteraction(discord, taskStopActionId(row), THREAD_ROOT, posted.messageId, OWNER);
		expect(logs2.some((l) => l.includes("event=task_stop_ignored") && l.includes("already_stopped"))).toBe(true);

		// 4) Resume task (`unpause:<ms>`) -> old run stop button is stale_run
		await restarted.controlTask(row.taskId, "resume");
		const refreshed = restarted.store.tasks.require(row.taskId);
		expect(restarted.store.tasks.isPaused(refreshed)).toBe(false);
		await clickInteraction(discord, taskStopActionId(row), THREAD_ROOT, posted.messageId, OWNER);
		expect(logs2.some((l) => l.includes("event=task_stop_ignored") && l.includes("stale_run"))).toBe(true);
		expect(restarted.store.tasks.isPaused(restarted.store.tasks.require(row.taskId))).toBe(false);
	});
});
