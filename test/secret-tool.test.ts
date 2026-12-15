import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type {
	ChannelPort,
	MessageRef,
	OutboundMessage,
	PostTarget,
	SecretModalHandle,
	SecretModalOptions,
	SecretModalResult,
} from "../src/channel/port";
import type { Daemon } from "../src/daemon/daemon";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { buildSecretTool } from "../src/daemon/daemon-secret-tool";
import { AUTONOMOUS_SECRET_DENIED } from "../src/daemon/host-tool-run";
import { SECRET_MODAL_FIELD_ID } from "../src/discord/secret-modal";
import type { CreateMessageArgs, DiscordInteraction } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { clearSecretIndex, indexSecretValue, REDACTED, redact } from "../src/redact";
import { ApprovalBroker, type ApprovalStore, RESTART_CUT_CARD_TEXT } from "../src/safety/approval";
import { PEER_TOOL_DENIED } from "../src/safety/host-tools";
import { ManualTimers } from "./helpers/approval-timers";
import { discordBinding, makeHome, OWNER, OWNER_DM, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import type { FakeDiscordCall } from "./helpers/discord-fake-transport";
import { testDaemon } from "./helpers/disk";
import { until } from "./helpers/process-wait";
import { within } from "./helpers/within";

const ORIGIN = `discord/dm/${OWNER_DM}`;
const APP = "600000000000000000";
const WAIT_MS = 10_000;
const CHANNEL = "300000000000000001";
const LANE_ROOT = "910000000000000001";
const LANE_ORIGIN = "jabbu/work/secret-lane";
const PEER = "700000000000000001";
// Plain low-entropy fixtures (>=16 chars for indexSecretValue) so gitleaks does not flag generic-api-key.
const CANARY = "dummy-secret-tool-fixture-value-01";
const OTP = "dummy-secret-tool-otp-sample-02";
const OVERWRITE_CANARY = "dummy-secret-tool-older-value-03";

describe("jabbu_request_secret host tool", () => {
	let home: TestHome;
	let transport: WaitingDiscordTransport;
	let daemon: Daemon;
	let logs: string[];
	let seq: number;
	let unhandled: unknown[];
	let drivers: FakeOmpDriver[];
	const onUnhandled = (reason: unknown): void => {
		unhandled.push(reason);
	};
	const signal = new AbortController().signal;

	beforeEach(async () => {
		clearSecretIndex();
		home = makeHome("jabbu-secret-tool-");
		transport = new WaitingDiscordTransport();
		logs = [];
		seq = 0;
		unhandled = [];
		drivers = [];
		process.on("unhandledRejection", onUnhandled);
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			config: home.config,
			channels: [discordBinding(transport)],
			// Identity redaction: a leak must show in the raw log line, not be hidden by the value index.
			log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => Date.now() }, redact: (text) => text }),
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true });
				drivers.push(driver);
				return driver;
			},
		});
		await daemon.start();
	});

	afterEach(async () => {
		for (const driver of drivers) driver.release();
		process.off("unhandledRejection", onUnhandled);
		await daemon.stop();
		home.remove();
		clearSecretIndex();
	});

	const secretTool = (origin = ORIGIN) => {
		const tool = daemon.hostToolsFor(origin).find((candidate) => candidate.name === "jabbu_request_secret");
		if (tool === undefined) throw new Error(`no jabbu_request_secret for ${origin}`);
		return tool;
	};

	const cards = (): Extract<(typeof transport.calls)[number], { method: "createMessage" }>[] =>
		transport.posts().filter((call) => (call.components?.length ?? 0) > 0 && call.content?.startsWith("🔒") === true);

	function customIdOf(call: CreateMessageArgs): string {
		const found = /"custom_id":"([^"]+)"/.exec(JSON.stringify(call.components));
		if (found?.[1] === undefined) throw new Error("card carries no button custom_id");
		return found[1];
	}

	/** Waits for the next secret card (after `known` cards already posted) and returns its ids. */
	async function nextCard(known: number, timeoutMs = WAIT_MS): Promise<{ messageId: string; customId: string }> {
		await within(
			transport.waitForPosts((text) => text.startsWith("🔒"), known + 1, timeoutMs),
			WAIT_MS,
			"secret card",
		);
		const card = cards()[known];
		if (card === undefined) throw new Error("no secret card posted");
		return { messageId: card.id, customId: customIdOf(card) };
	}

	function interaction(type: 3 | 5, data: Record<string, unknown>, messageId?: string): DiscordInteraction {
		seq += 1;
		const id = String(820_000_000_000_000_000n + BigInt(seq));
		return {
			id,
			application_id: APP,
			type,
			token: `tok-${id}`,
			channel_id: OWNER_DM,
			user: { id: OWNER },
			data,
			...(messageId === undefined ? {} : { message: { id: messageId, channel_id: OWNER_DM } }),
		};
	}

	async function pressButton(card: { messageId: string; customId: string }): Promise<void> {
		await transport.emitInteraction(interaction(3, { custom_id: card.customId, component_type: 2 }, card.messageId));
	}

	async function submit(card: { messageId: string; customId: string }, value: string): Promise<void> {
		await pressButton(card);
		await transport.emitInteraction(
			interaction(5, {
				custom_id: card.customId,
				components: [{ type: 1, components: [{ type: 4, custom_id: SECRET_MODAL_FIELD_ID, value }] }],
			}),
		);
	}

	const waitEdit = (messageId: string, needle: string) =>
		within(
			transport.waitForCall(
				(call) =>
					call.method === "editMessage" && call.messageId === messageId && (call.content ?? "").includes(needle),
			),
			WAIT_MS,
			`card edit ${needle}`,
		);

	const cardEdits = (messageId: string): Extract<FakeDiscordCall, { method: "editMessage" }>[] =>
		transport.calls.filter(
			(call): call is Extract<FakeDiscordCall, { method: "editMessage" }> =>
				call.method === "editMessage" && call.messageId === messageId,
		);

	const cardEdit = (messageId: string, needle: string) =>
		cardEdits(messageId).find((call) => (call.content ?? "").includes(needle));

	const secretsDir = (): string => join(home.dir, "secrets");

	/** Everything the daemon persisted or sent: transport calls, log lines and the ledger files (read after stop). */
	async function leakSurfaces(): Promise<string[]> {
		await daemon.stop();
		const db = readdirSync(home.dir)
			.filter((name) => name.startsWith("jabbu.db"))
			.map((name) => readFileSync(join(home.dir, name)).toString("latin1"));
		return [JSON.stringify(transport.calls), logs.join("\n"), ...db];
	}

	test("AC-1(1): save_as writes secrets/<name> atomically (0600), indexes the value and warns before overwriting", async () => {
		expect(redact(`v ${CANARY}`)).toBe(`v ${CANARY}`);
		const tool = secretTool();
		const first = tool.execute({ title: "API 키", prompt: "키가 필요합니다\n둘째 줄", save_as: "api-key" }, { signal });
		const card = await nextCard(0);
		const posted = cards()[0];
		expect(posted?.content).toContain("🔒 API 키");
		expect(posted?.content).toContain("요청: 키가 필요합니다 둘째 줄");
		expect(posted?.content).toContain("출처: Discord 채널");
		expect(posted?.content).toContain("저장 대상: secrets/api-key");
		expect(posted?.content).not.toContain("기존 secrets/api-key");
		expect(posted?.content).not.toContain(CANARY);
		await submit(card, `  ${CANARY}\n`);
		expect(await within(first, WAIT_MS, "first secret result")).toBe(
			`saved: secrets/api-key (${CANARY.length} chars, mode 0600)`,
		);
		await waitEdit(card.messageId, `✅ secrets/api-key 저장 완료 (${CANARY.length}자, 0600)`);
		expect(cardEdits(card.messageId).at(-1)?.components).toEqual([]);
		const file = join(secretsDir(), "api-key");
		expect(readFileSync(file, "utf8")).toBe(CANARY);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(statSync(secretsDir()).mode & 0o777).toBe(0o700);
		expect(redact(`v ${CANARY}`)).toBe(`v ${REDACTED}`);

		const known = cards().length;
		const second = tool.execute({ title: "API 키", prompt: "다시", save_as: "api-key" }, { signal });
		const again = await nextCard(known);
		expect(cards()[known]?.content).toContain("⚠️ 기존 secrets/api-key 파일을 덮어씁니다");
		await submit(again, OVERWRITE_CANARY);
		expect(await within(second, WAIT_MS, "second secret result")).toBe(
			`saved: secrets/api-key (${OVERWRITE_CANARY.length} chars, mode 0600)`,
		);
		expect(readFileSync(file, "utf8")).toBe(OVERWRITE_CANARY);
		expect(statSync(file).mode & 0o777).toBe(0o600);

		const surfaces = await leakSurfaces();
		for (const surface of surfaces) {
			expect(surface).not.toContain(CANARY);
			expect(surface).not.toContain(OVERWRITE_CANARY);
		}
		expect(unhandled).toEqual([]);
	});

	test("AC-1(2): invalid, reserved, bot-token and symlink targets are refused before any card is posted", async () => {
		const tool = secretTool();
		for (const bad of ["../escape", "a/b", "a b", ".hidden", "x".repeat(65), "test"]) {
			const result = await tool.execute({ title: "t", prompt: "p", save_as: bad }, { signal });
			expect(result).toStartWith("invalid:");
		}
		const reserved = await tool.execute({ title: "t", prompt: "p", save_as: "discord-bot-token" }, { signal });
		expect(reserved).toStartWith("invalid:");
		expect(reserved).toContain("봇 토큰");
		symlinkSync(join(home.dir, "workspace"), join(secretsDir(), "linked"));
		const symlink = await tool.execute({ title: "t", prompt: "p", save_as: "linked" }, { signal });
		expect(symlink).toStartWith("invalid:");
		expect(cards()).toHaveLength(0);
	});

	test("AC-1(2): the configured bot token file name is refused as save_as", async () => {
		await daemon.stop();
		const tokenFile = join(home.dir, "secrets", "custom.token");
		renameSync(join(home.dir, "secrets", "discord-bot-token"), tokenFile);
		const discord = home.config.channels.discord;
		if (discord === undefined) throw new Error("no discord config");
		discord.botTokenFile = tokenFile;
		const secondTransport = new WaitingDiscordTransport();
		daemon = testDaemon({
			config: home.config,
			channels: [discordBinding(secondTransport)],
			log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact: (text) => text }),
			driverFactory: (_origin, sessionDir) =>
				new FakeOmpDriver({ sessionDir, store: new FakeSessionStore(), holdTurns: true }),
		});
		await daemon.start();
		const result = await secretTool().execute({ title: "t", prompt: "p", save_as: "custom.token" }, { signal });
		expect(result).toStartWith("invalid:");
		expect(result).toContain("봇 토큰");
		expect(secondTransport.posts()).toHaveLength(0);
	});

	test("AC-1(2): an in-progress save_as blocks a second request and a concurrent !secret", async () => {
		const tool = secretTool();
		const pending = tool.execute({ title: "shared", prompt: "p", save_as: "shared-key" }, { signal });
		const card = await nextCard(0);
		const duplicate = await tool.execute({ title: "dup", prompt: "p", save_as: "shared-key" }, { signal });
		expect(duplicate).toStartWith("busy:");
		await daemon.inject({ origin: ORIGIN, asOwner: true, text: "!secret shared-key" });
		await within(
			transport.waitForPosts((text) => text.includes("이미 진행 중")),
			WAIT_MS,
			"!secret busy reply",
		);
		expect(cards()).toHaveLength(1);
		await submit(card, CANARY);
		expect(await within(pending, WAIT_MS, "pending result")).toStartWith("saved: secrets/shared-key");

		await daemon.inject({ origin: ORIGIN, asOwner: true, text: "!secret other-key" });
		await within(
			transport.waitForPosts((text) => text.startsWith("🔒 secrets/other-key 값 입력")),
			WAIT_MS,
			"!secret card",
		);
		const secretCard = cards().at(-1);
		if (secretCard === undefined) throw new Error("no !secret card");
		const reverse = await tool.execute({ title: "other", prompt: "p", save_as: "other-key" }, { signal });
		expect(reverse).toStartWith("busy:");
		await submit({ messageId: secretCard.id, customId: customIdOf(secretCard) }, OTP);
		await waitEdit(secretCard.id, "저장 완료");
	});

	test("AC-1(3): a write failure returns save_failed without the value and edits the card to the failure line", async () => {
		const tool = secretTool();
		const pending = tool.execute({ title: "실패", prompt: "p", save_as: "fail-key" }, { signal });
		const card = await nextCard(0);
		// Make the secrets dir a symlink after the card is up (writeSecretFile refuses it with ELOOP).
		renameSync(secretsDir(), join(home.dir, "secrets-real"));
		symlinkSync(join(home.dir, "secrets-real"), secretsDir());
		await submit(card, CANARY);
		const result = await within(pending, WAIT_MS, "save failure result");
		expect(result).toBe("save_failed: secrets/fail-key (ELOOP)");
		expect(result).not.toContain(CANARY);
		await waitEdit(card.messageId, "❌ secrets/fail-key 저장 실패 (ELOOP)");
		expect(cardEdit(card.messageId, "저장 실패")?.components).toEqual([]);
		expect(logs.some((line) => line.includes("secret_tool_save_failed"))).toBe(true);
		expect(existsSync(join(home.dir, "secrets-real", "fail-key"))).toBe(false);
		expect(lstatSync(secretsDir()).isSymbolicLink()).toBe(true);
		const surfaces = await leakSurfaces();
		for (const surface of surfaces) expect(surface).not.toContain(CANARY);
		expect(unhandled).toEqual([]);
	});

	test("AC-1(4): one-time mode warns, caps at 256, returns the value and locks the origin", async () => {
		const tool = secretTool();
		const pending = tool.execute({ title: "OTP", prompt: "코드 입력" }, { signal });
		const card = await nextCard(0);
		const cardContent = cards()[0]?.content ?? "";
		expect(cardContent).toContain("⚠️ 일회성 코드 전용");
		expect(cardContent).not.toContain("저장 대상:");
		const busy = await tool.execute({ title: "OTP2", prompt: "또" }, { signal });
		expect(busy).toStartWith("busy:");
		await pressButton(card);
		const modalResponse = transport.calls.find((call) => call.method === "respondInteraction");
		expect(JSON.stringify(modalResponse)).toContain('"max_length":256');
		await transport.emitInteraction(
			interaction(5, {
				custom_id: card.customId,
				components: [{ type: 1, components: [{ type: 4, custom_id: SECRET_MODAL_FIELD_ID, value: OTP }] }],
			}),
		);
		expect(await within(pending, WAIT_MS, "one-time result")).toBe(`submitted: ${OTP}`);
		await waitEdit(card.messageId, `✅ 비밀값 수신 완료 (${OTP.length}자)`);
		expect(cardEdit(card.messageId, "비밀값 수신 완료")?.components).toEqual([]);
		expect(redact(`v ${OTP}`)).toBe(`v ${REDACTED}`);
		expect(existsSync(join(secretsDir(), "OTP"))).toBe(false);
		// The origin lock is released after the request ends.
		const next = tool.execute({ title: "OTP", prompt: "다시" }, { signal });
		const secondCard = await nextCard(cards().length);
		await submit(secondCard, OTP);
		expect(await within(next, WAIT_MS, "second one-time result")).toBe(`submitted: ${OTP}`);
	});

	test("AC-1(4): the one-time lock is per origin, not per channel", async () => {
		const tool = secretTool();
		const otherOrigin = `discord/ch/${OWNER_DM}/t/910000000000000009`;
		const otherTool = secretTool(otherOrigin);
		const first = tool.execute({ title: "A", prompt: "p" }, { signal });
		const cardA = await nextCard(0);
		const second = otherTool.execute({ title: "B", prompt: "p" }, { signal });
		const cardB = await nextCard(1);
		await submit(cardA, OTP);
		await submit(cardB, OTP);
		expect(await within(first, WAIT_MS, "A result")).toBe(`submitted: ${OTP}`);
		expect(await within(second, WAIT_MS, "B result")).toBe(`submitted: ${OTP}`);
	});

	test("AC-2(1): peer-touched conversation drops the tool and a pre-built one throws PEER_TOOL_DENIED", async () => {
		expect(secretTool()).toBeDefined();
		const cleanTool = secretTool();
		daemon.store.ensureOrigin(ORIGIN, join(home.dir, "sessions", "peer"));
		daemon.store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: `${OWNER_DM}:9001`,
			textRef: "peer",
			peerUserId: PEER,
		});
		expect(daemon.hostToolsFor(ORIGIN).some((candidate) => candidate.name === "jabbu_request_secret")).toBe(false);
		await expect(cleanTool.execute({ title: "t", prompt: "p" }, { signal })).rejects.toThrow(PEER_TOOL_DENIED);
		expect(cards()).toHaveLength(0);
	});

	test("AC-2(2): an autonomous (injected) turn is denied with AUTONOMOUS_SECRET_DENIED", async () => {
		const tool = secretTool();
		await daemon.inject({ origin: ORIGIN, asOwner: true, text: "자동으로 실행" });
		await until(
			() => logs.some((line) => line.includes("turn_start") && line.includes(ORIGIN)),
			"injected turn to start",
		);
		await expect(tool.execute({ title: "t", prompt: "p" }, { signal })).rejects.toThrow(AUTONOMOUS_SECRET_DENIED);
		expect(cards()).toHaveLength(0);
		for (const driver of drivers) driver.release();
	});

	test("AC-2(3): a work lane cannot use the one-time mode and saves with save_as in its thread", async () => {
		daemon.store.insertLane({
			name: "secret-lane",
			title: "secret lane",
			threadRef: `${CHANNEL}:${LANE_ROOT}`,
			originKey: LANE_ORIGIN,
			cwd: home.dir,
			sessionDir: join(home.dir, "sessions", "secret-lane"),
			meta: { startedAt: 0, lastProgressAt: 0, steerSeq: 0 },
		});
		const tool = secretTool(LANE_ORIGIN);
		const denied = await tool.execute({ title: "OTP", prompt: "코드" }, { signal });
		expect(denied).toBe("작업 레인에서는 일회성 비밀 모드를 쓸 수 없습니다; save_as를 지정하세요");
		expect(cards()).toHaveLength(0);

		const known = cards().length;
		const pending = tool.execute({ title: "lane key", prompt: "키", save_as: "lane-key" }, { signal });
		const card = await nextCard(known);
		const posted = cards()[known];
		expect(posted?.content).toContain("출처: 작업 레인 secret-lane");
		expect(posted?.content).toContain("저장 대상: secrets/lane-key");
		await submit(card, CANARY);
		expect(await within(pending, WAIT_MS, "lane save result")).toBe(
			`saved: secrets/lane-key (${CANARY.length} chars, mode 0600)`,
		);
		expect(readFileSync(join(secretsDir(), "lane-key"), "utf8")).toBe(CANARY);
	});
});

describe("jabbu_request_secret broker lifecycle (fake timers/port)", () => {
	let logs: string[];
	let transport: { posts: OutboundMessage[]; edits: OutboundMessage[]; modalOptions: SecretModalOptions[] };
	let port: ChannelPort;
	let broker: ApprovalBroker;
	let timers: ManualTimers;
	let ctx: DaemonContext;
	let resolveModal: (result: SecretModalResult) => void;
	let home: TestHome;
	const ORIGIN_KEY = `discord/dm/${"200000000000000001"}`;
	const CHANNEL_ID = "200000000000000001";
	const signal = new AbortController().signal;

	beforeEach(() => {
		home = makeHome("jabbu-secret-tool-broker-");
		logs = [];
		timers = new ManualTimers();
		transport = { posts: [], edits: [], modalOptions: [] };
		const deferred = Promise.withResolvers<SecretModalResult>();
		resolveModal = (result) => deferred.resolve(result);
		port = {
			platform: "discord",
			post: async (target: PostTarget, msg: OutboundMessage): Promise<MessageRef> => {
				transport.posts.push(msg);
				return { platform: "discord", conversationId: target.conversationId, messageId: "m-1" };
			},
			edit: async (_ref: MessageRef, msg: OutboundMessage): Promise<void> => {
				transport.edits.push(msg);
			},
			react: async () => {},
			uploadFile: async () => ({ fileId: "f-1" }),
			permalink: async () => undefined,
			mentionUser: (userId: string) => `<@${userId}>`,
			requestSecretModal: (options: SecretModalOptions): SecretModalHandle => {
				transport.modalOptions.push(options);
				return {
					customId: "secret-modal-1",
					promise: deferred.promise,
					cancel: () => deferred.resolve({ ok: false, reason: "cancelled" }),
				};
			},
		};
		const log = createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact: (text) => text });
		const channels = registryOf(port);
		broker = new ApprovalBroker({
			channels,
			ownerUserId: OWNER,
			log,
			store: {} as ApprovalStore,
			clock: { now: () => 1_000 },
			timezone: "Asia/Seoul",
			timers,
		});
		ctx = {
			options: { config: home.config },
			log,
			channels,
			broker,
			clock: { now: () => 1_000 },
		} as unknown as DaemonContext;
		clearSecretIndex();
	});

	afterEach(() => {
		home.remove();
		clearSecretIndex();
	});

	const tool = () => buildSecretTool(ctx, ORIGIN_KEY, CHANNEL_ID, () => undefined);

	test("AC-1(5): expiry returns expired, removes buttons and records the 30-900s clamp", async () => {
		const pending = tool().execute({ title: "t", prompt: "p", ttl_seconds: 5 }, { signal });
		await until(() => transport.posts.length === 1, "card post");
		expect(transport.modalOptions[0]?.ttlMs).toBe(30_000);
		timers.fireAll();
		expect(await within(pending, WAIT_MS, "expired result")).toBe("expired");
		expect(transport.edits[0]?.text).toBe("⏱️ 시간 초과");
		expect(transport.edits[0]?.buttons).toEqual([]);
	});

	test("AC-1(5): AbortSignal returns cancelled and removes buttons", async () => {
		const controller = new AbortController();
		const pending = tool().execute({ title: "t", prompt: "p" }, { signal: controller.signal });
		await until(() => transport.posts.length === 1, "card post");
		controller.abort();
		expect(await within(pending, WAIT_MS, "cancelled result")).toBe("cancelled");
		expect(transport.edits[0]?.text).toBe("🚫 취소됨");
		expect(transport.edits[0]?.buttons).toEqual([]);
	});

	test("AC-1(5): a disposed modal returns cancelled (disposed) and removes buttons", async () => {
		const pending = tool().execute({ title: "t", prompt: "p" }, { signal });
		await until(() => transport.posts.length === 1, "card post");
		resolveModal({ ok: false, reason: "disposed" });
		expect(await within(pending, WAIT_MS, "disposed result")).toBe("cancelled (disposed)");
		expect(transport.edits[0]?.text).toBe("🚫 취소됨");
		expect(transport.edits[0]?.buttons).toEqual([]);
	});

	test("AC-1(5): cancelForRestart returns cancelled with the restart-cut card and no buttons", async () => {
		const pending = tool().execute({ title: "t", prompt: "p" }, { signal });
		await until(() => transport.posts.length === 1, "card post");
		expect(await broker.cancelForRestart()).toBe(1);
		expect(await within(pending, WAIT_MS, "cut result")).toBe("cancelled");
		expect(transport.edits.some((edit) => edit.text === RESTART_CUT_CARD_TEXT && edit.buttons?.length === 0)).toBe(
			true,
		);
	});

	test("AC-1(5): an unsupported port fails closed with unsupported and posts nothing", async () => {
		const ctxFor = (candidate: ChannelPort): DaemonContext => {
			const channels = registryOf(candidate);
			const brokerFor = new ApprovalBroker({
				channels,
				ownerUserId: OWNER,
				log: ctx.log,
				store: {} as ApprovalStore,
				clock: { now: () => 1_000 },
				timezone: "Asia/Seoul",
				timers,
			});
			return { ...ctx, channels, broker: brokerFor } as unknown as DaemonContext;
		};
		const bare = { ...port, requestSecretModal: undefined } as unknown as ChannelPort;
		const result = await buildSecretTool(ctxFor(bare), ORIGIN_KEY, CHANNEL_ID, () => undefined).execute(
			{ title: "t", prompt: "p" },
			{ signal },
		);
		expect(result).toStartWith("unsupported:");
		expect(transport.posts).toHaveLength(0);

		const noModal = { ...port, requestSecretModal: () => undefined } as unknown as ChannelPort;
		const undefinedResult = await buildSecretTool(ctxFor(noModal), ORIGIN_KEY, CHANNEL_ID, () => undefined).execute(
			{ title: "t", prompt: "p" },
			{ signal },
		);
		expect(undefinedResult).toStartWith("unsupported:");
		expect(transport.posts).toHaveLength(0);
	});

	test("AC-1(5): an empty submission returns empty and keeps the value out of the ledger", async () => {
		const pending = tool().execute({ title: "t", prompt: "p" }, { signal });
		await until(() => transport.posts.length === 1, "card post");
		resolveModal({ ok: true, value: "   " });
		expect(await within(pending, WAIT_MS, "empty result")).toBe("empty");
		expect(transport.edits[0]?.text).toBe("✅ 비밀값 수신 완료 (3자)");
		expect(logs.some((line) => line.includes("secret_tool_submitted"))).toBe(false);
	});

	test("AC-1(5): the title and label are cut and redacted, and a missing prompt is refused", async () => {
		const long = "가".repeat(80);
		const empty = await tool().execute({ title: "t", prompt: "   " }, { signal });
		expect(empty).toBe("invalid: prompt가 필요합니다.");
		indexSecretValue(CANARY);
		const pending = tool().execute({ title: long, prompt: `p ${CANARY}`, label: long }, { signal });
		await until(() => transport.posts.length === 1, "card post");
		const options = transport.modalOptions[0];
		expect(options?.title.length).toBe(45);
		expect(options?.label.length).toBe(45);
		expect(transport.posts[0]?.text).not.toContain(CANARY);
		expect(transport.posts[0]?.text).toContain(`p ${REDACTED}`);
		resolveModal({ ok: true, value: "" });
		await within(pending, WAIT_MS, "result");
	});

	test("AC-1(5): a missing ttl_seconds defaults to 300s and >900 clamps to 900s", async () => {
		const first = tool().execute({ title: "t", prompt: "p" }, { signal });
		await until(() => transport.posts.length === 1, "card post");
		expect(transport.modalOptions[0]?.ttlMs).toBe(300_000);
		resolveModal({ ok: true, value: "" });
		await within(first, WAIT_MS, "first result");

		// A fresh broker/port is needed because the modal promise settled above.
		timers = new ManualTimers();
		const deferred = Promise.withResolvers<SecretModalResult>();
		const secondPort: ChannelPort = {
			...port,
			requestSecretModal: (options: SecretModalOptions): SecretModalHandle => {
				transport.modalOptions.push(options);
				return {
					customId: "secret-modal-2",
					promise: deferred.promise,
					cancel: () => deferred.resolve({ ok: false, reason: "cancelled" }),
				};
			},
		};
		const secondChannels = registryOf(secondPort);
		const secondBroker = new ApprovalBroker({
			channels: secondChannels,
			ownerUserId: OWNER,
			log: ctx.log,
			store: {} as ApprovalStore,
			clock: { now: () => 1_000 },
			timezone: "Asia/Seoul",
			timers,
		});
		const secondCtx = { ...ctx, channels: secondChannels, broker: secondBroker } as unknown as DaemonContext;
		const second = buildSecretTool(secondCtx, ORIGIN_KEY, CHANNEL_ID, () => undefined).execute(
			{ title: "t", prompt: "p", ttl_seconds: 5000 },
			{ signal },
		);
		await until(() => transport.posts.length === 2, "second card post");
		expect(transport.modalOptions[1]?.ttlMs).toBe(900_000);
		timers.fireAll();
		expect(await within(second, WAIT_MS, "second result")).toBe("expired");
	});
});
