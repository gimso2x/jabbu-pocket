import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChannelAdapter, ChannelBinding } from "../src/channel/adapter";
import type { ChannelPort } from "../src/channel/port";
import { ChannelRegistry } from "../src/channel/registry";
import type { DiscordChannelConfig } from "../src/config";
import type { TurnSettledInfo } from "../src/core/mailbox";
import type { StallEscalation } from "../src/core/mailbox-types";
import { OriginRouter, openBotStore } from "../src/core/origin";
import { isLaneOrigin } from "../src/core/origin-prefixes";
import { STALL_NOTIFY_MS } from "../src/core/types";
import { Daemon } from "../src/daemon/daemon";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { escalateTurnFailures, notifyProviderLimit, notifyStall } from "../src/daemon/daemon-owner-post";
import type { DaemonStore } from "../src/daemon/daemon-store";
import { handleTurnSettled } from "../src/daemon/daemon-turn-settled";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { routeLaneButtonAction } from "../src/daemon/lane-button-handler";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import { clipOwnerWords, formatLaneOwnerAlert } from "../src/lanes/owner-alerts";
import { laneStopActionId } from "../src/lanes/proof-card-guard";
import { evaluateUnreportedLaneTurn, lastTurnUtterance } from "../src/lanes/turn-utterance";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { LaneClaim } from "../src/store/lane-meta";
import type { LaneRow } from "../src/store/lane-rows";
import { CHANNEL, GUILD, makeHome, OWNER, OWNER_DM, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import type { FakeDiscordCall } from "./helpers/discord-fake-transport";
import { testDaemonOptions } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { makeRepo } from "./helpers/git-fixtures";
import { type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();

const THREAD_ROOT = "990000000000000001";
const STRANGER = "999999999999999999";

type Create = Extract<FakeDiscordCall, { method: "createMessage" }>;
type Edit = Extract<FakeDiscordCall, { method: "editMessage" }>;

const stallNotice = (originKey: string, threadRef: string, opRef: string): StallEscalation => ({
	originKey,
	threadRef,
	opRef,
	kind: "notify",
	phase: "stream",
	count: 1,
	totalSilentMs: STALL_NOTIFY_MS,
});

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

const freshDiscord = (): WaitingDiscordTransport => {
	const discord = new WaitingDiscordTransport();
	discord.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
	return discord;
};

const withThread = (discord: WaitingDiscordTransport, id: string): WaitingDiscordTransport => {
	discord.setChannel({ id, type: 11, parentId: CHANNEL, guildId: GUILD });
	return discord;
};

/** Moves a lane through done-claimed and closed, as a claim and landing leave it in the store. */
type LaneStore = { transitionLane: LaneHarness["store"]["transitionLane"] };
const claimAndClose = (
	store: LaneStore,
	name: string,
	baseSha: string | undefined,
	closedExtra: Record<string, unknown> = {},
	claimExtra?: LaneClaim,
): void => {
	const sha = baseSha;
	store.transitionLane(
		name,
		"done-claimed",
		{ event: "claim", sha },
		claimExtra === undefined ? { sha } : { claim: claimExtra, sha },
	);
	store.transitionLane(name, "closed", { event: "closed", sha }, { sha, ...closedExtra });
};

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
		const discord = withThread(freshDiscord(), THREAD_ROOT);
		const repo = makeRepo(repos, "rm04-alert-repo");
		const { daemon, channels, options } = await bootDaemon(discord, { holdTurns: true });
		const lane = await startLaneViaDaemon(daemon, discord, "경보 테스트", repo);
		const laneThreadId = lane.threadRef.split(":")[1] ?? "";
		discord.setChannel({ id: laneThreadId, type: 11, parentId: CHANNEL, guildId: GUILD });

		// Exercise notify functions & handleTurnSettled with typed DaemonContext
		expect(daemon.store.getLane(lane.name)?.meta.guard?.runSeq).toBe(1);
		const daemonCtx = makeAlertCtx(daemon, channels, options);

		const stallPosted = await notifyStall(daemonCtx, stallNotice(lane.originKey, lane.threadRef, "op-stall-1"));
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
			opRef: "op-rm04-1",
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
		const store = openBotStore(join(dir, "jabbu.db"), clock);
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
			claimAndClose(
				h.store,
				pendingLane.name,
				pendingLane.meta.baseSha,
				{ land: { state: "pending", attempts: 0 } },
				{ repo, commit: pendingLane.meta.baseSha ?? "HEAD", summary: "done", claimedAt: 1_800_000_000_000 },
			);
			claimAndClose(
				h.store,
				blockedLane.name,
				blockedLane.meta.baseSha,
				{ land: { state: "blocked", attempts: 1, reason: "수동 충돌 해결 필요" } },
				{ repo, commit: blockedLane.meta.baseSha ?? "HEAD", summary: "done2", claimedAt: 0 },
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
		const discord = freshDiscord();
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
		claimAndClose(restarted.store, lane.name, lane.meta.baseSha, {
			land: { state: "pending", attempts: 0, cardTs: oldCardId },
		});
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
		claimAndClose(restarted.store, lane.name, lane.meta.baseSha, {
			guard: { runSeq: 3, retiredCardTs: [oldCardId], landRunSeq: 3 },
			land: { state: "pending", attempts: 0, cardTs: newCardId },
		});
		await clickInteraction(discord, `jabbu:lane:merge:${lane.name}`, threadId, oldCardId, OWNER);
		expect(edits(discord, (e) => e.messageId === oldCardId).at(-1)?.content).toContain(
			"이전 실행의 증빙 카드 버튼이라 무효화되었습니다.",
		);
	});
});
