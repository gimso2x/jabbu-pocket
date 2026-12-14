import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChannelBinding } from "../src/channel/adapter";
import { DiscordCallError, DiscordRateLimitedError } from "../src/channel/discord-errors";
import { snowflakeAt } from "../src/channel/discord-ids";
import type { ActionButton } from "../src/channel/port";
import { DENIED_TEXT } from "../src/channel/text";
import type { CoreSink, DeliverySource } from "../src/channel/types";
import type { Daemon } from "../src/daemon/daemon";
import { DiscordAdapter } from "../src/discord/adapter";
import { DiscordBinding } from "../src/discord/binding";
import type { ButtonValueLedger } from "../src/discord/button-values";
import { DiscordChannel } from "../src/discord/channel";
import { APPLICATION_COMMAND, ESSENTIAL_SLASH_COMMANDS, syncGuildSlashCommands } from "../src/discord/slash-commands";
import type { DiscordInteraction, EditMessageArgs } from "../src/discord/transport";
import { lanePauseActionId } from "../src/lanes/card";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { approvalActionId, choiceActionId } from "../src/safety/approval";
import { askText } from "../src/safety/choice-ask";
import { openStore, type Store } from "../src/store/db";
import type { TaskJudgement } from "../src/tasks/checker";
import { acceptanceItems } from "../src/tasks/docs";
import type { TaskRow } from "../src/tasks/ledger";
import {
	buildBlockedCard,
	buildReviewWaitingCard,
	cardMessage,
	taskMergeActionId,
	taskRecommendActionId,
} from "../src/tasks/notify";
import { makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { type FakeDiscordCall, FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { testDaemon } from "./helpers/disk";

// Discord button clicks: INTERACTION_CREATE type 3 is acknowledged (type 6) before
// the core's onAction runs, strangers get an ephemeral denial, a replayed interaction counts once, and a button's
// `value` lives in the ledger (survives a restart, goes away with the buttons).
describe("discord-interactions", () => {
	const OWNER = "100000000000000001";
	const STRANGER = "100000000000000002";
	const BOT = "500000000000000000";
	const APP = "600000000000000000";
	const GUILD = "300000000000000001";
	const CH = "111111111111111111";
	const THREAD = "222222222222222222";
	const DM = "123456789012345678";
	const RECOMMEND = "A안: 캐시를 끄고 다시 측정";
	const RECOMMEND_ID = taskRecommendActionId("T-20261110-08");

	const NOW = 1_800_000_000_000;

	type Action = Parameters<CoreSink["onAction"]>[0];

	let dir: string;
	let store: Store;
	let transport: FakeDiscordTransport;
	let actions: Action[];
	let logs: string[];
	let onAction: (action: Action) => Promise<void> | void;
	let seq: bigint;

	const noDeliveries: DeliverySource = { claimDue: () => [], confirm: () => {}, fail: () => {}, defer: () => {} };

	function core(): CoreSink {
		return {
			onInbound: () => undefined,
			onCommand: () => undefined,
			onAction: (action) => {
				actions.push(action);
				return onAction(action);
			},
		};
	}

	/** A port wired to the ledger and an adapter over it, the way the binding builds them. */
	async function boot(): Promise<{ port: DiscordChannel; adapter: DiscordAdapter }> {
		const port = new DiscordChannel(transport, { ownerUserId: OWNER });
		port.useButtonValues(store);
		const adapter = new DiscordAdapter({
			channel: port,
			core: core(),
			deliveries: noDeliveries,
			ownerUserId: OWNER,
			clock: { now: () => NOW },
			log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact }),
		});
		await adapter.start();
		return { port, adapter };
	}

	function click(
		customId: string,
		message: { id: string; channelId: string },
		options: { user?: string; guild?: boolean; id?: string } = {},
	): DiscordInteraction {
		seq += 1n;
		const user = { id: options.user ?? OWNER };
		const guild = options.guild ?? true;
		// Interaction ids are snowflakes minted at the test clock, so the follow-up token reads as fresh; an id minted
		// 15 minutes ago stands in for a click whose action ran past the token's life.
		return {
			id: options.id ?? String(BigInt(snowflakeAt(NOW)) + seq),
			application_id: APP,
			type: 3,
			token: `token-${seq}`,
			channel_id: message.channelId,
			...(guild ? { guild_id: GUILD, member: { user } } : { user }),
			data: { custom_id: customId, component_type: 2 },
			message: { id: message.id, channel_id: message.channelId },
		};
	}

	const responses = () => transport.calls.filter((c) => c.method === "respondInteraction");

	/** Posted replies with this exact content. */
	const replies = (content: string): Array<Extract<FakeDiscordCall, { method: "createMessage" }>> =>
		transport.calls.filter(
			(c): c is Extract<FakeDiscordCall, { method: "createMessage" }> =>
				c.method === "createMessage" && c.content === content,
		);

	/** The card in the server thread with one `추천대로` button carrying the recommendation. */
	async function threadCard(port: DiscordChannel): Promise<string> {
		const ref = await port.post(
			{ conversationId: CH, threadId: THREAD },
			{ text: "🚧 막힘", buttons: [{ actionId: RECOMMEND_ID, label: "추천대로", value: RECOMMEND, style: "primary" }] },
		);
		return ref.messageId;
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-discord-interactions-"));
		store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
		transport = new FakeDiscordTransport({ botUserId: BOT, applicationId: APP });
		transport.setChannel({ id: CH, type: 0, guildId: GUILD });
		transport.setChannel({ id: THREAD, type: 11, parentId: CH, guildId: GUILD });
		actions = [];
		logs = [];
		onAction = () => {};
		seq = 0n;
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	describe("owner clicks", () => {
		test("a click in a server thread: type 6 first, then onAction once with the parent channel, the message id and the stored value", async () => {
			const { port } = await boot();
			const card = await threadCard(port);
			let respondedBeforeAction = -1;
			onAction = () => {
				respondedBeforeAction = responses().length;
			};
			const interaction = click(RECOMMEND_ID, { id: card, channelId: THREAD });
			await transport.emitInteraction(interaction);
			expect(responses()).toEqual([
				{
					method: "respondInteraction",
					interactionId: interaction.id,
					token: interaction.token,
					response: { type: 6 },
				},
			]);
			expect(respondedBeforeAction).toBe(1);
			expect(actions).toEqual([
				{
					actionId: RECOMMEND_ID,
					value: RECOMMEND,
					userId: OWNER,
					channel: CH,
					messageTs: card,
					interactionId: interaction.id,
					replyEphemeral: expect.any(Function),
				},
			]);
		});

		test("a slow onAction: the type 6 response is out before onAction finishes", async () => {
			const { port } = await boot();
			const card = await threadCard(port);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			onAction = () => {
				entered.resolve();
				return release.promise;
			};
			const handled = transport.emitInteraction(click(RECOMMEND_ID, { id: card, channelId: THREAD }));
			await entered.promise;
			expect(responses().map((c) => c.method === "respondInteraction" && c.response)).toEqual([{ type: 6 }]);
			release.resolve();
			await handled;
			expect(actions).toHaveLength(1);
		});

		test("a lane status button inside its thread: onAction gets the parent channel, not the thread id", async () => {
			const { port } = await boot();
			// A lane's status message: posted into the lane thread (thread id = root id) with the ⏸ button.
			const status = await port.post(
				{ conversationId: CH, threadId: THREAD },
				{ text: "⏳ 레인 · 0분", buttons: [{ actionId: lanePauseActionId("lane"), label: "⏸ 멈춤" }] },
			);
			expect(transport.calls.find((c) => c.method === "createMessage")).toMatchObject({ channelId: THREAD });
			await transport.emitInteraction(click(lanePauseActionId("lane"), { id: status.messageId, channelId: THREAD }));
			expect(actions).toEqual([
				{
					actionId: lanePauseActionId("lane"),
					value: undefined,
					userId: OWNER,
					channel: CH,
					messageTs: status.messageId,
					interactionId: expect.any(String),
					replyEphemeral: expect.any(Function),
				},
			]);
		});

		test("a click in a DM: the channel is the DM itself", async () => {
			const { port } = await boot();
			transport.setChannel({ id: DM, type: 1 });
			const ref = await port.post(
				{ conversationId: DM },
				{ text: "카드", buttons: [{ actionId: "jabbu:x:1", label: "예" }] },
			);
			await transport.emitInteraction(click("jabbu:x:1", { id: ref.messageId, channelId: DM }, { guild: false }));
			expect(actions).toEqual([
				{
					actionId: "jabbu:x:1",
					value: undefined,
					userId: OWNER,
					channel: DM,
					messageTs: ref.messageId,
					interactionId: expect.any(String),
					replyEphemeral: expect.any(Function),
				},
			]);
		});

		test("the same interaction id twice: onAction runs once and Discord gets one response", async () => {
			const { port } = await boot();
			const card = await threadCard(port);
			const interaction = click(RECOMMEND_ID, { id: card, channelId: THREAD });
			await transport.emitInteraction(interaction);
			await transport.emitInteraction(interaction);
			expect(actions).toHaveLength(1);
			expect(responses()).toHaveLength(1);
		});

		test("an onAction failure after the ACK: one ephemeral follow-up, the card message untouched", async () => {
			const { port } = await boot();
			const card = await threadCard(port);
			onAction = () => {
				throw new Error("SQLITE_BUSY");
			};
			const interaction = click(RECOMMEND_ID, { id: card, channelId: THREAD });
			const editsBefore = transport.count("editMessage");
			await transport.emitInteraction(interaction);
			expect(responses().map((c) => c.response)).toEqual([{ type: 6 }]);
			expect(transport.calls.filter((c) => c.method === "followupInteraction")).toEqual([
				{
					method: "followupInteraction",
					applicationId: APP,
					token: interaction.token,
					content: "버튼을 처리하지 못했습니다 — 다시 눌러 주세요",
					flags: 64,
				},
			]);
			// The card is not patched: a deferred update's @original is the card itself.
			expect(transport.count("editMessage")).toBe(editsBefore);
			const failed = logs.find((line) => line.includes("event=action_failed"));
			expect(failed).toBeDefined();
			expect(failed).toContain(`customId=${RECOMMEND_ID}`);
			expect(failed).toContain(`user=${OWNER}`);
			expect(failed).toContain(`channel=${THREAD}`);
			expect(failed).toContain(`messageTs=${card}`);
		});

		test("a failed follow-up is one warn line and nothing else", async () => {
			const { port } = await boot();
			const card = await threadCard(port);
			onAction = () => {
				throw new Error("boom");
			};
			transport.failNext.followupInteraction = [new DiscordCallError("definitive", "discord_http_404", 404)];
			await transport.emitInteraction(click(RECOMMEND_ID, { id: card, channelId: THREAD }));
			expect(logs.some((line) => line.includes("event=action_failure_notice_failed"))).toBe(true);
			expect(transport.count("followupInteraction")).toBe(1);
		});
	});

	describe("follow-up token expiry", () => {
		test("a fresh interaction still confirms via the webhook follow-up", async () => {
			const { port } = await boot();
			const card = await threadCard(port);
			onAction = (action) => action.replyEphemeral?.("완료");
			await transport.emitInteraction(click(RECOMMEND_ID, { id: card, channelId: THREAD }));
			expect(transport.calls.filter((c) => c.method === "followupInteraction")).toHaveLength(1);
			expect(transport.calls.filter((c) => c.method === "followupInteraction")).toMatchObject([
				{ applicationId: APP, content: "완료", flags: 64 },
			]);
			expect(replies("완료")).toHaveLength(0);
		});

		test("an interaction past the token's near-expiry: the confirmation goes as a normal reply under the card", async () => {
			const { port } = await boot();
			const card = await threadCard(port);
			onAction = (action) => action.replyEphemeral?.("완료");
			const oldId = snowflakeAt(NOW - 15 * 60_000);
			await transport.emitInteraction(click(RECOMMEND_ID, { id: card, channelId: THREAD }, { id: oldId }));
			expect(transport.calls.filter((c) => c.method === "followupInteraction")).toHaveLength(0);
			expect(replies("완료")).toHaveLength(1);
			expect(replies("완료").map((r) => [r.channelId, r.messageReference])).toEqual([[THREAD, { messageId: card }]]);
		});

		test("an onAction failure past the token's near-expiry: the failure notice goes as a normal reply", async () => {
			const { port } = await boot();
			const card = await threadCard(port);
			onAction = () => {
				throw new Error("boom");
			};
			const oldId = snowflakeAt(NOW - 15 * 60_000);
			await transport.emitInteraction(click(RECOMMEND_ID, { id: card, channelId: THREAD }, { id: oldId }));
			expect(transport.calls.filter((c) => c.method === "followupInteraction")).toHaveLength(0);
			expect(replies("버튼을 처리하지 못했습니다 — 다시 눌러 주세요")).toHaveLength(1);
			expect(
				replies("버튼을 처리하지 못했습니다 — 다시 눌러 주세요").map((r) => [r.channelId, r.messageReference]),
			).toEqual([[THREAD, { messageId: card }]]);
		});
	});

	describe("ACK retries", () => {
		test("a rate-limited ACK retries after retry_after and the action still runs once", async () => {
			const { port } = await boot();
			const card = await threadCard(port);
			transport.failNext.respondInteraction = [new DiscordRateLimitedError(1)];
			await transport.emitInteraction(click(RECOMMEND_ID, { id: card, channelId: THREAD }));
			expect(responses().map((c) => c.response)).toEqual([{ type: 6 }, { type: 6 }]);
			expect(actions).toHaveLength(1);
		});

		test("a rate-limited ACK with retry_after past the window skips the action", async () => {
			const { port } = await boot();
			const card = await threadCard(port);
			transport.failNext.respondInteraction = [new DiscordRateLimitedError(60_000)];
			await transport.emitInteraction(click(RECOMMEND_ID, { id: card, channelId: THREAD }));
			expect(responses()).toHaveLength(1);
			expect(actions).toHaveLength(0);
			expect(logs.some((line) => line.includes("interaction_ack_failed"))).toBe(true);
		});

		test("an ambiguous ACK failure retries once at once and the action runs", async () => {
			const { port } = await boot();
			const card = await threadCard(port);
			transport.failNext.respondInteraction = [new DiscordCallError("ambiguous", "discord_http_500", 500)];
			await transport.emitInteraction(click(RECOMMEND_ID, { id: card, channelId: THREAD }));
			expect(responses()).toHaveLength(2);
			expect(actions).toHaveLength(1);
		});

		test("an ambiguous ACK failure that still fails runs the action (it may have landed)", async () => {
			const { port } = await boot();
			const card = await threadCard(port);
			transport.failNext.respondInteraction = [
				new DiscordCallError("ambiguous", "discord_http_500", 500),
				new DiscordCallError("ambiguous", "discord_http_500", 500),
			];
			await transport.emitInteraction(click(RECOMMEND_ID, { id: card, channelId: THREAD }));
			expect(responses()).toHaveLength(2);
			expect(actions).toHaveLength(1);
		});

		test("a definitive ACK failure skips the action", async () => {
			const { port } = await boot();
			const card = await threadCard(port);
			transport.failNext.respondInteraction = [
				new DiscordCallError("definitive", "discord_http_404:10062", 404, 10062),
			];
			await transport.emitInteraction(click(RECOMMEND_ID, { id: card, channelId: THREAD }));
			expect(responses()).toHaveLength(1);
			expect(actions).toHaveLength(0);
		});

		test("a definitive ACK failure does not poison the id: the gateway replay runs the action (r64 r-lists F5)", async () => {
			const { port } = await boot();
			const card = await threadCard(port);
			const id = String(BigInt(snowflakeAt(NOW)) + 999n);
			transport.failNext.respondInteraction = [
				new DiscordCallError("definitive", "discord_http_404:10062", 404, 10062),
			];
			await transport.emitInteraction(click(RECOMMEND_ID, { id: card, channelId: THREAD }, { id }));
			expect(actions).toHaveLength(0);
			// The gateway replays the same interaction id; the action never ran, so it must not read as a duplicate.
			await transport.emitInteraction(click(RECOMMEND_ID, { id: card, channelId: THREAD }, { id }));
			expect(actions).toHaveLength(1);
		});
	});

	describe("strangers", () => {
		test("a click by someone else: no onAction, an ephemeral DENIED_TEXT response", async () => {
			const { port } = await boot();
			const card = await threadCard(port);
			const interaction = click(RECOMMEND_ID, { id: card, channelId: THREAD }, { user: STRANGER });
			await transport.emitInteraction(interaction);
			expect(actions).toHaveLength(0);
			expect(responses()).toEqual([
				{
					method: "respondInteraction",
					interactionId: interaction.id,
					token: interaction.token,
					response: { type: 4, data: { content: DENIED_TEXT, flags: 64 } },
				},
			]);
			expect(logs.some((line) => line.includes("event=action_denied"))).toBe(true);
		});
	});

	describe("button values in the ledger", () => {
		test("posted with the card, read back on the click after a restart, gone once an edit removes the buttons", async () => {
			const first = await boot();
			const card = await threadCard(first.port);
			expect(store.getCursor(`btn:${card}:${RECOMMEND_ID}`)).toBe(RECOMMEND);
			await first.adapter.stop();

			// A new process: a new port and adapter over the same ledger.
			const second = await boot();
			await transport.emitInteraction(click(RECOMMEND_ID, { id: card, channelId: THREAD }));
			expect(actions.at(-1)).toMatchObject({ actionId: RECOMMEND_ID, value: RECOMMEND, channel: CH, messageTs: card });

			await second.port.edit(
				{ platform: "discord", conversationId: CH, messageId: card },
				{ text: "처리됨", buttons: [] },
			);
			expect(store.getCursor(`btn:${card}:${RECOMMEND_ID}`)).toBeUndefined();
			// The edit went to the thread the card lives in, learnt from the click.
			expect(transport.calls.at(-1)).toMatchObject({
				method: "editMessage",
				channelId: THREAD,
				messageId: card,
				components: [],
			});
		});
	});
});

// Discord buttons: `ActionButton`s go out as Action Rows of button components, with
// Discord's limits (5 per row, 80-char labels, 100-char custom ids), and `buttons: []` clears them.
describe("discord-buttons", () => {
	const OWNER = "100000000000000001";
	const DM = "123456789012345678";

	let transport: FakeDiscordTransport;
	let port: DiscordChannel;

	const calls = <M extends FakeDiscordCall["method"]>(method: M) =>
		transport.calls.filter((c): c is FakeDiscordCall & { method: M } => c.method === method);

	const button = (n: number, style?: ActionButton["style"]): ActionButton => ({
		actionId: `jabbu:test:${n}`,
		label: `버튼 ${n}`,
		...(style === undefined ? {} : { style }),
	});

	/** An in-memory ledger standing in for the store's key-value table. */
	const memoryLedger = (): ButtonValueLedger => {
		const values = new Map<string, string>();
		return {
			getCursor: (key) => values.get(key),
			setCursor: (key, value) => values.set(key, value),
			deleteCursor: (key) => values.delete(key),
			listCursorKeys: (prefix) => [...values.keys()].filter((key) => key.startsWith(prefix)),
		};
	};

	beforeEach(() => {
		transport = new FakeDiscordTransport();
		transport.setChannel({ id: DM, type: 1 });
		port = new DiscordChannel(transport, { ownerUserId: OWNER });
	});

	describe("buttons as components", () => {
		test("three buttons are one Action Row of three buttons: primary→1, danger→4, no style→2", async () => {
			await port.post(
				{ conversationId: DM },
				{ text: "고르세요", buttons: [button(1, "primary"), button(2, "danger"), button(3)] },
			);
			expect(calls("createMessage")[0]?.components).toEqual([
				{
					type: 1,
					components: [
						{ type: 2, style: 1, label: "버튼 1", custom_id: "jabbu:test:1" },
						{ type: 2, style: 4, label: "버튼 2", custom_id: "jabbu:test:2" },
						{ type: 2, style: 2, label: "버튼 3", custom_id: "jabbu:test:3" },
					],
				},
			]);
		});

		test("six buttons are two Action Rows, five and one", async () => {
			await port.post({ conversationId: DM }, { text: "많음", buttons: [1, 2, 3, 4, 5, 6].map((n) => button(n)) });
			const rows = calls("createMessage")[0]?.components as Array<{ type: number; components: unknown[] }>;
			expect(rows.map((row) => [row.type, row.components.length])).toEqual([
				[1, 5],
				[1, 1],
			]);
		});

		test("a label over 80 characters is cut to 80", async () => {
			await port.post(
				{ conversationId: DM },
				{ text: "긴 라벨", buttons: [{ actionId: "jabbu:test:long", label: "가".repeat(90) }] },
			);
			const rows = calls("createMessage")[0]?.components as Array<{ components: Array<{ label: string }> }>;
			expect(rows[0]?.components[0]?.label).toBe("가".repeat(80));
		});

		test("a custom_id over 100 characters fails before anything is posted", async () => {
			const tooLong = { actionId: `jabbu:${"x".repeat(100)}`, label: "넘침" };
			await expect(port.post({ conversationId: DM }, { text: "넘침", buttons: [tooLong] })).rejects.toThrow(
				/custom_id/,
			);
			expect(calls("createMessage")).toHaveLength(0);
		});

		test("an edit with buttons: [] sends components: []; an edit with buttons sends the new rows", async () => {
			const ref = await port.post({ conversationId: DM }, { text: "카드", buttons: [button(1, "primary")] });
			await port.edit(ref, { text: "결정됨", buttons: [] });
			expect(calls("editMessage")[0]).toMatchObject({ channelId: DM, messageId: ref.messageId, components: [] });
			await port.edit(ref, { text: "다시", buttons: [button(2)] });
			expect(calls("editMessage")[1]?.components).toEqual([
				{ type: 1, components: [{ type: 2, style: 2, label: "버튼 2", custom_id: "jabbu:test:2" }] },
			]);
		});

		test("a card redrawn without buttons drops them, a plain text edit leaves components alone", async () => {
			const ref = await port.post({ conversationId: DM }, { text: "카드", title: "제목", buttons: [button(1)] });
			await port.edit(ref, { text: "카드", title: "제목", body: "결정됨" });
			await port.edit(ref, { text: "글만 수정" });
			const [card, plain] = calls("editMessage");
			expect(card?.components).toEqual([]);
			expect(plain !== undefined && "components" in plain).toBe(false);
		});

		test("the real approval, choice and TASK action ids with 19- and 20-digit ids fit in 100 characters", () => {
			for (const id of ["1234567890123456789", "12345678901234567890"]) {
				const ids = [
					approvalActionId("approve", id, id),
					approvalActionId("deny", id, id),
					approvalActionId("retry", id, id),
					choiceActionId(24, id, id),
					taskMergeActionId("T-20261110-08"),
					taskRecommendActionId("T-20261110-08"),
				];
				for (const actionId of ids) expect(actionId.length).toBeLessThanOrEqual(100);
			}
		});
	});

	describe("button values across an edit", () => {
		beforeEach(() => {
			port.useButtonValues(memoryLedger());
		});

		test("an edit stores its new button values before editMessage resolves", async () => {
			let seenWhileEditing: string | undefined;
			class ObservingTransport extends FakeDiscordTransport {
				override async editMessage(args: EditMessageArgs): Promise<void> {
					seenWhileEditing = port.buttonValue(args.messageId, "jabbu:test:2");
					await super.editMessage(args);
				}
			}
			transport = new ObservingTransport();
			transport.setChannel({ id: DM, type: 1 });
			port = new DiscordChannel(transport, { ownerUserId: OWNER });
			port.useButtonValues(memoryLedger());
			const ref = await port.post({ conversationId: DM }, { text: "카드", buttons: [button(1)] });
			const redraw = { text: "결정", buttons: [{ ...button(2), value: "새 값" }] };
			await port.edit(ref, redraw);
			expect(seenWhileEditing).toBe("새 값");
			expect(calls("editMessage")).toHaveLength(1);
		});

		test("a definitive edit failure rejects and restores the previous values", async () => {
			const ref = await port.post(
				{ conversationId: DM },
				{ text: "카드", buttons: [{ actionId: "jabbu:test:1", label: "버튼 1", value: "이전 값" }] },
			);
			const fail = new DiscordCallError("definitive", "discord_http_404:10003", 404);
			transport.failNext.editMessage = [fail];
			const redo = { text: "다시", buttons: [{ ...button(2), value: "새 값" }] };
			await expect(port.edit(ref, redo)).rejects.toThrow("discord_http_404");
			expect(port.buttonValue(ref.messageId, "jabbu:test:1")).toBe("이전 값");
			expect(port.buttonValue(ref.messageId, "jabbu:test:2")).toBeUndefined();
		});

		test("an ambiguous edit failure rejects and keeps the new values", async () => {
			const ref = await port.post(
				{ conversationId: DM },
				{ text: "카드", buttons: [{ actionId: "jabbu:test:1", label: "버튼 1", value: "이전 값" }] },
			);
			const cause = new Error("네트워크");
			const fail = new DiscordCallError("ambiguous", "edit lost", undefined, undefined, cause);
			transport.failNext.editMessage = [fail];
			const redo = { text: "다시", buttons: [{ ...button(2), value: "새 값" }] };
			await expect(port.edit(ref, redo)).rejects.toThrow("edit lost");
			expect(port.buttonValue(ref.messageId, "jabbu:test:2")).toBe("새 값");
			// The retiring value is held, not dropped: the edit may not have landed, so the old button may still be up.
			expect(port.buttonValue(ref.messageId, "jabbu:test:1")).toBe("이전 값");
		});

		test("r62 F7: a retiring button's value stays readable until the edit lands, then drops", async () => {
			let seenWhileEditing: string | undefined;
			class ObservingTransport extends FakeDiscordTransport {
				override async editMessage(args: EditMessageArgs): Promise<void> {
					seenWhileEditing = port.buttonValue(args.messageId, "jabbu:test:1");
					await super.editMessage(args);
				}
			}
			transport = new ObservingTransport();
			transport.setChannel({ id: DM, type: 1 });
			port = new DiscordChannel(transport, { ownerUserId: OWNER });
			port.useButtonValues(memoryLedger());
			const ref = await port.post(
				{ conversationId: DM },
				{ text: "카드", buttons: [{ actionId: "jabbu:test:1", label: "버튼 1", value: "이전 값" }] },
			);
			await port.edit(ref, { text: "다시", buttons: [{ ...button(2), value: "새 값" }] });
			expect(seenWhileEditing).toBe("이전 값");
			expect(port.buttonValue(ref.messageId, "jabbu:test:1")).toBeUndefined();
			expect(port.buttonValue(ref.messageId, "jabbu:test:2")).toBe("새 값");
		});

		test("r62 F5: a stale restore from an overlapped edit cannot clobber a newer edit's values", async () => {
			let releaseA!: () => void;
			const gateA = new Promise<void>((resolve) => {
				releaseA = resolve;
			});
			class GatedTransport extends FakeDiscordTransport {
				#edits = 0;
				override async editMessage(args: EditMessageArgs): Promise<void> {
					this.#edits += 1;
					if (this.#edits === 1) {
						// The first edit waits until the test lets it through, then fails definitively.
						await gateA;
						throw new DiscordCallError("definitive", "discord_http_404:10003", 404);
					}
					await super.editMessage(args);
				}
			}
			transport = new GatedTransport();
			transport.setChannel({ id: DM, type: 1 });
			port = new DiscordChannel(transport, { ownerUserId: OWNER });
			port.useButtonValues(memoryLedger());
			const ref = await port.post(
				{ conversationId: DM },
				{ text: "카드", buttons: [{ actionId: "jabbu:test:1", label: "버튼 1", value: "P0" }] },
			);
			const editA = port.edit(ref, { text: "A", buttons: [{ ...button(2), value: "VA" }] });
			// B stages while A is still in flight, then lands.
			await port.edit(ref, { text: "B", buttons: [{ ...button(3), value: "VB" }] });
			expect(port.buttonValue(ref.messageId, "jabbu:test:3")).toBe("VB");
			// A now fails definitively: its restore must not bring P0 back over VB.
			releaseA();
			await expect(editA).rejects.toThrow("discord_http_404");
			expect(port.buttonValue(ref.messageId, "jabbu:test:3")).toBe("VB");
			expect(port.buttonValue(ref.messageId, "jabbu:test:1")).toBeUndefined();
			expect(port.buttonValue(ref.messageId, "jabbu:test:2")).toBeUndefined();
		});

		test("r62 F8: a 429 edit failure restores the previous values", async () => {
			const ref = await port.post(
				{ conversationId: DM },
				{ text: "카드", buttons: [{ actionId: "jabbu:test:1", label: "버튼 1", value: "이전 값" }] },
			);
			transport.failNext.editMessage = [new DiscordRateLimitedError(1_000)];
			const redo = { text: "다시", buttons: [{ ...button(2), value: "새 값" }] };
			await expect(port.edit(ref, redo)).rejects.toBeInstanceOf(DiscordRateLimitedError);
			expect(port.buttonValue(ref.messageId, "jabbu:test:1")).toBe("이전 값");
			expect(port.buttonValue(ref.messageId, "jabbu:test:2")).toBeUndefined();
		});
	});
});

// Approval and choice cards in a Discord conversation: the card goes up with buttons
// in that conversation, a click settles the waiting tool call through core.onAction, and the card is redrawn without buttons. A reply still settles it.
describe("discord-approval", () => {
	const DM = "123456789012345678";
	const ORIGIN = `discord/dm/${DM}`;
	const clock = { now: () => Date.now() };

	type Edit = Extract<FakeDiscordCall, { method: "editMessage" }>;

	let home: TestHome;
	let daemon: Daemon | undefined;
	let discord: WaitingDiscordTransport;
	let seq: bigint;

	async function boot(
		approvalTimeoutMs?: number,
		escalationChannelId?: string,
		approvalTimeoutMinutes?: number,
	): Promise<void> {
		discord = new WaitingDiscordTransport();
		discord.setChannel({ id: DM, type: 1 });
		const sessions = new FakeSessionStore();
		const channels: ChannelBinding[] = [new DiscordBinding(new DiscordChannel(discord, { ownerUserId: OWNER }))];
		const config = home.config;
		const discordConfig = config.channels.discord;
		if (discordConfig === undefined) throw new Error("no discord config");
		daemon = testDaemon({
			config: {
				...config,
				...(approvalTimeoutMinutes === undefined ? {} : { approvalTimeoutMinutes }),
				channels: {
					...config.channels,
					discord: { ...discordConfig, ...(escalationChannelId === undefined ? {} : { escalationChannelId }) },
				},
			},
			channels,
			log: createLogger({ sink: () => undefined, clock, redact }),
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
			...(approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs }),
		});
		await daemon.start();
	}

	function ask(summary = "force push main"): Promise<string> {
		const tool = daemon?.hostToolsFor(ORIGIN).find((t) => t.name === "jabbu_request_approval");
		if (!tool) throw new Error("tool missing");
		return tool.execute({ summary }, { signal: new AbortController().signal });
	}

	const isEdit = (call: FakeDiscordCall): call is Edit => call.method === "editMessage";
	const buttonCount = (call: Edit): number =>
		(call.components as ReadonlyArray<{ components: unknown[] }> | undefined)?.reduce(
			(sum, row) => sum + row.components.length,
			0,
		) ?? 0;

	/** The message id of the first card that got its buttons. */
	async function shownCard(): Promise<string> {
		const call = await discord.waitForCall((c) => isEdit(c) && buttonCount(c) > 0);
		return (call as Edit).messageId;
	}

	/** The edit that took the card's buttons away. */
	async function settledCard(card: string): Promise<Edit> {
		return (await discord.waitForCall(
			(c) => isEdit(c) && c.messageId === card && Array.isArray(c.components) && c.components.length === 0,
		)) as Edit;
	}

	function click(customId: string, card: string): Promise<void> {
		seq += 1n;
		const interaction: DiscordInteraction = {
			id: String(800_000_000_000_000_000n + seq),
			application_id: "600000000000000000",
			type: 3,
			token: `token-${seq}`,
			channel_id: DM,
			user: { id: OWNER },
			data: { custom_id: customId, component_type: 2 },
			message: { id: card, channel_id: DM },
		};
		return discord.emitInteraction(interaction);
	}

	beforeEach(() => {
		home = makeHome("jabbu-discord-approval-");
		seq = 0n;
	});

	afterEach(async () => {
		await daemon?.stop();
		daemon = undefined;
		home.remove();
	});

	describe("approval card on Discord", () => {
		test("the card goes up in the Discord DM with 승인·거부 buttons; 승인 resolves `approved` and the card loses its buttons", async () => {
			await boot();
			const result = ask();
			const card = await shownCard();
			const post = discord.posts((text) => text.includes("force push main"))[0];
			expect(post?.channelId).toBe(DM);
			const shown = discord.calls.find((c) => isEdit(c) && buttonCount(c) > 0) as Edit;
			expect(JSON.stringify(shown.components)).toContain(approvalActionId("approve", DM, card));
			expect(JSON.stringify(shown.components)).toContain(approvalActionId("deny", DM, card));
			await click(approvalActionId("approve", DM, card), card);
			expect(await result).toBe("approved");
			expect((await settledCard(card)).content).toContain("✅ 승인됨");
		});

		test("거부 resolves `denied`", async () => {
			await boot();
			const result = ask();
			const card = await shownCard();
			await click(approvalActionId("deny", DM, card), card);
			expect(await result).toBe("denied");
			expect((await settledCard(card)).content).toContain("⛔ 거절됨");
		});

		test("a reply to the card settles it (onCardReply) and the card loses its buttons", async () => {
			await boot();
			const result = ask();
			const card = await shownCard();
			await discord.emitMessage({
				id: "700000000000000009",
				channel_id: DM,
				author: { id: OWNER },
				content: "그래 진행해",
				type: 19,
				message_reference: { message_id: card, channel_id: DM },
			});
			expect(await result).toBe("replied: 그래 진행해");
			expect((await settledCard(card)).content).toContain("💬 답장으로 처리됨");
		});

		test.each([
			[undefined, "(30분)"],
			[90, "(90분)"],
		])("the card's wait follows approvalTimeoutMinutes=%p", async (minutes, note) => {
			await boot(undefined, undefined, minutes);
			const result = ask();
			const card = await shownCard();
			const shown = discord.calls.find((c) => isEdit(c) && buttonCount(c) > 0) as Edit;
			expect(JSON.stringify(shown)).toContain(note);
			await click(approvalActionId("deny", DM, card), card);
			expect(await result).toBe("denied");
		});

		test("an unanswered card times out: `denied (timeout)` and the card says so without buttons", async () => {
			await boot(1);
			const result = ask();
			expect(await result).toBe("denied (timeout)");
			const card = await shownCard();
			expect((await settledCard(card)).content).toContain("⌛ 시간 초과: 거절로 처리됨");
		});
	});

	describe("Discord escalation channel (channels.discord.escalationChannelId)", () => {
		const DESC = "789012345678901234";
		const GUILD = "300000000000000001";
		const ASKED = "700000000000000100";

		/** Boots with the Discord escalation channel and an owner message in the DM, so the request has a thread. */
		async function bootEscalated(): Promise<void> {
			await boot(undefined, DESC);
			discord.setChannel({ id: DESC, type: 0, guildId: GUILD });
			const store = daemon?.store;
			if (store === undefined) throw new Error("not started");
			store.ensureOrigin(ORIGIN, "sess/discord-dm");
			store.recordInbound({
				originKey: ORIGIN,
				platformMessageId: `${DM}:${ASKED}`,
				textRef: "푸시해",
				threadRef: `${DM}:${ASKED}`,
			});
		}

		test("a Discord request's card goes to the escalation channel with the Discord owner mention and the asking spot; a mirror lands in the asking thread", async () => {
			await bootEscalated();
			const result = ask();
			const card = await shownCard();
			const post = discord.posts((text) => text.includes("force push main"))[0];
			expect(post?.channelId).toBe(DESC);
			expect(post?.content).toContain(`<@${OWNER}>`);
			expect(post?.content).toContain("요청 위치: DM");
			expect(post?.content).toContain(`${DM}/${ASKED}`);
			const shown = discord.calls.find((c) => isEdit(c) && buttonCount(c) > 0) as Edit;
			expect(shown.channelId).toBe(DESC);
			expect(JSON.stringify(shown.components)).toContain(approvalActionId("approve", DESC, card));
			await discord.waitForPosts((text) => text.includes("force push main"), 2);
			const mirror = discord.posts((text) => text.includes("force push main"))[1];
			expect(mirror?.channelId).toBe(DM);
			expect(mirror?.content).not.toContain(`<@${OWNER}>`);
			await click(approvalActionId("approve", DESC, card), card);
			expect(await result).toBe("approved");
		});

		test("a reply in the escalation card's thread decides the card", async () => {
			await bootEscalated();
			const result = ask();
			const card = await shownCard();
			discord.setChannel({ id: card, type: 11, parentId: DESC, guildId: GUILD });
			await discord.emitMessage({
				id: "700000000000000201",
				channel_id: card,
				guild_id: GUILD,
				author: { id: OWNER },
				content: "그래 진행해",
				type: 0,
			});
			expect(await result).toBe("replied: 그래 진행해");
			expect((await settledCard(card)).content).toContain("💬 답장으로 처리됨");
		});
	});

	describe("choice card on Discord", () => {
		test("button n answers the select dialog with option n", async () => {
			await boot();
			const answerer = daemon?.answerDialogsFor(ORIGIN);
			if (answerer === undefined) throw new Error("no dialog answerer");
			const choice = answerer(
				{ method: "select", id: "dlg-1", title: "배포 대상", options: ["staging", "production"] },
				new AbortController().signal,
			);
			const card = await shownCard();
			await click(choiceActionId(1, DM, card), card);
			expect(await choice).toEqual({ value: "production" });
			expect((await settledCard(card)).content).toContain("production");
		});

		test("the answer text written next to `ask` (an interim delivery) is posted before the ask card, not after it", async () => {
			await boot();
			const answerer = daemon?.answerDialogsFor(ORIGIN);
			if (answerer === undefined || daemon === undefined) throw new Error("no dialog answerer");
			daemon.store.recordInterim({
				originKey: ORIGIN,
				opRef: "op-ask",
				threadRef: `${DM}:-`,
				index: 0,
				body: "본문 분석",
			});
			const answer = answerer(
				{
					method: "ask",
					id: "dlg-order",
					questions: [
						{ id: "q1", question: "어디에 배포할까요?", options: [{ label: "staging" }, { label: "production" }] },
					],
				},
				new AbortController().signal,
			);
			const card = await shownCard();
			const posted = discord.posts().map((p) => p.content ?? "");
			const body = posted.findIndex((text) => text.includes("본문 분석"));
			const question = posted.findIndex((text) => text.includes("어디에 배포할까요?"));
			expect(body).toBeGreaterThanOrEqual(0);
			expect(body).toBeLessThan(question);
			await click(choiceActionId(0, DM, card), card);
			await answer;
		});

		test("an ask dialog goes out with buttons (recommended PRIMARY=1, the rest 2) and a click answers with that option", async () => {
			await boot();
			const answerer = daemon?.answerDialogsFor(ORIGIN);
			if (answerer === undefined) throw new Error("no dialog answerer");
			const answer = answerer(
				{
					method: "ask",
					id: "dlg-2",
					questions: [
						{
							id: "q1",
							question: "어디에 배포할까요?",
							options: [{ label: "staging" }, { label: "production" }],
							recommended: 0,
						},
					],
				},
				new AbortController().signal,
			);
			const card = await shownCard();
			const shown = discord.calls.find((c) => isEdit(c) && buttonCount(c) > 0) as Edit;
			// The wire shape of Discord components: Action Rows of buttons.
			const rows = shown.components as ReadonlyArray<{
				components: ReadonlyArray<{ style: number; label: string; custom_id: string }>;
			}>;
			const buttons = rows.flatMap((row) => row.components);
			expect(buttons.map((b) => [b.label, b.style])).toEqual([
				["staging", 1],
				["production", 2],
			]);
			expect(buttons.map((b) => b.custom_id)).toEqual([0, 1].map((n) => choiceActionId(n, DM, card)));
			await click(choiceActionId(1, DM, card), card);
			expect(await answer).toEqual({ answers: [{ id: "q1", selectedOptions: ["production"] }] });
			expect((await settledCard(card)).content).toContain("✅ 답: 1) production");
		});

		test("an ask card over the plain content limit goes as an embed body, keeping the last question and the deadline note", async () => {
			await boot();
			const answerer = daemon?.answerDialogsFor(ORIGIN);
			if (answerer === undefined) throw new Error("no dialog answerer");
			const questions = ["가", "나", "다"].map((fill, q) => ({
				id: `q${q + 1}`,
				question: fill.repeat(800),
				options: [{ label: "staging" }, { label: "production" }],
			}));
			const answer = answerer({ method: "ask", id: "dlg-long", questions }, new AbortController().signal);
			const card = await shownCard();
			const shown = discord.calls.find((c) => isEdit(c) && buttonCount(c) > 0) as Edit;
			const description = (shown.embeds as ReadonlyArray<{ description?: string }> | undefined)?.[0]?.description ?? "";
			expect(description.length).toBeGreaterThan(2000);
			expect(description).toContain("다".repeat(800));
			expect(description).toContain("까지 답이 없으면");
			// Nothing rides in the plain content: Discord would cut it at 2000 and the tail questions would vanish.
			expect(shown.content ?? "").not.toContain("다".repeat(800));
			await click(choiceActionId(0, DM, card), card);
			await click(choiceActionId(2, DM, card), card);
			await click(choiceActionId(4, DM, card), card);
			expect(await answer).toEqual({
				answers: [
					{ id: "q1", selectedOptions: ["staging"] },
					{ id: "q2", selectedOptions: ["staging"] },
					{ id: "q3", selectedOptions: ["staging"] },
				],
			});
			expect((await settledCard(card)).embeds).toBeDefined();
		});
	});

	describe("askText body", () => {
		test("one question taller than the card limit keeps the options and the reply hint, trimming the prose", () => {
			const out = askText(
				[
					{
						id: "q-long",
						question: "가".repeat(3000),
						options: [{ label: "staging" }, { label: "production" }, { label: "rollback" }],
					},
				],
				[undefined],
				new Set(),
			);
			expect(out.length).toBeLessThanOrEqual(2850);
			expect(out).toContain("1. staging");
			expect(out).toContain("3. rollback");
			expect(out).toContain("번호로 답장해 주세요");
			expect(out).toContain("…");
		});

		test("a window anchored on the first unanswered question keeps whole answered blocks and the next question", () => {
			const out = askText(
				[
					{ id: "q1", question: "가".repeat(1500), options: [{ label: "a" }, { label: "b" }] },
					{ id: "q2", question: "나".repeat(1500), options: [{ label: "c" }, { label: "d" }] },
				],
				[{ selectedOptions: ["a"] }, undefined],
				new Set(),
			);
			expect(out.length).toBeLessThanOrEqual(2850);
			expect(out).toContain("✅ 1~1번 답변 완료");
			expect(out).toContain("나".repeat(1500));
			expect(out).not.toContain("가".repeat(1500));
		});

		test("an answered question keeps its `head → answer` block", () => {
			const out = askText(
				[{ id: "q1", question: "어디에 배포할까요?", options: [{ label: "staging" }] }],
				[{ selectedOptions: ["staging"] }],
				new Set(),
			);
			expect(out).toContain("어디에 배포할까요?");
			expect(out).toContain("→ staging");
		});

		test("a very small limit keeps the body inside it, and the reply hint survives once it fits", () => {
			const long = {
				id: "q-tight",
				question: "가".repeat(3000),
				options: [{ label: "staging" }, { label: "production" }, { label: "rollback" }],
			};
			for (const limit of [61, 62, 90, 200, 400]) {
				const out = askText([long], [undefined], new Set(), limit);
				expect(out.length).toBeLessThanOrEqual(limit);
				if (limit > 120) expect(out).toContain("번호로 답장해 주세요");
			}
		});
	});
});

// [TASK] card buttons on Discord: 머지 and 추천대로 clicks go through the same
// core.onAction → #handleTaskCardButton path as on every channel and become an owner message in the task's Discord thread.
// 추천대로 has its recommendation back from the ledger: Discord buttons carry no value.
describe("discord-task-card", () => {
	const GUILD = "300000000000000001";
	const CH = "111111111111111111";
	const THREAD = "222222222222222222";
	const RECOMMEND = "A안: 캐시를 끄고 다시 측정";
	const clock = { now: () => Date.now() };

	let home: TestHome;
	let daemon: Daemon;
	let discord: WaitingDiscordTransport;
	let port: DiscordChannel;
	let logs: string[];

	beforeEach(async () => {
		home = makeHome("jabbu-discord-task-card-");
		logs = [];
		discord = new WaitingDiscordTransport();
		discord.setChannel({ id: CH, type: 0, guildId: GUILD });
		discord.setChannel({ id: THREAD, type: 11, parentId: CH, guildId: GUILD });
		port = new DiscordChannel(discord, { ownerUserId: OWNER });
		const sessions = new FakeSessionStore();
		const channels: ChannelBinding[] = [new DiscordBinding(port)];
		daemon = testDaemon({
			config: home.config,
			channels,
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
	});

	afterEach(async () => {
		await daemon.stop();
		home.remove();
	});

	/** A [TASK] registered from the Discord server thread, moved to `status`. */
	function seedTask(status: TaskRow["status"]): TaskRow {
		const tasks = daemon.store.tasks;
		const row = tasks.register({
			title: "로그 회전",
			risk: "L2",
			originKey: `discord/ch/${CH}/t/${THREAD}`,
			threadRef: `${CH}:${THREAD}`,
			host: null,
			repo: "/r/repo",
			acceptance: acceptanceItems(["하나", "둘"]),
		});
		tasks.transition(row.taskId, status, "bot");
		const updated = tasks.get(row.taskId);
		if (updated === undefined) throw new Error("task missing");
		return updated;
	}

	let seq = 0n;
	function click(customId: string, card: string): Promise<void> {
		seq += 1n;
		return discord.emitInteraction({
			id: String(800_000_000_000_000_000n + seq),
			application_id: "600000000000000000",
			type: 3,
			token: `token-${seq}`,
			channel_id: THREAD,
			guild_id: GUILD,
			member: { user: { id: OWNER } },
			data: { custom_id: customId, component_type: 2 },
			message: { id: card, channel_id: THREAD },
		});
	}

	const inboundTexts = () => daemon.store.listInbound().map((row) => [row.threadRef, row.textRef.trim()]);
	const cardCleared = (card: string) =>
		discord.waitForCall(
			(c: FakeDiscordCall) =>
				c.method === "editMessage" &&
				c.messageId === card &&
				c.channelId === THREAD &&
				Array.isArray(c.components) &&
				c.components.length === 0,
		);

	describe("Discord [TASK] card buttons", () => {
		test("머지 on a review card: the 🔘 marker and an owner '머지해' in the task thread, the card loses its button", async () => {
			const row = seedTask("review");
			const card = await port.post(
				{ conversationId: CH, threadId: THREAD },
				cardMessage(buildReviewWaitingCard(row, 24, OWNER), port),
			);
			const posted = discord.calls.find((c) => c.method === "createMessage" && c.id === card.messageId);
			expect(JSON.stringify(posted)).toContain(taskMergeActionId(row.taskId));
			await click(taskMergeActionId(row.taskId), card.messageId);
			expect(discord.posts((text) => text === "🔘 머지 (버튼)").map((p) => p.channelId)).toEqual([THREAD]);
			expect(inboundTexts()).toContainEqual([`${CH}:${THREAD}`, "머지해"]);
			expect(logs.some((line) => line.includes("event=task_merge_requested"))).toBe(true);
			await cardCleared(card.messageId);
			expect(logs.some((line) => line.includes("event=action_ignored"))).toBe(false);
		});

		test("추천대로 on a blocked card: the owner text carries the recommendation the ledger kept for the button", async () => {
			const row = seedTask("blocked");
			const judgement = {
				blockedReason: "DB 경로를 정해야 함",
				decision: { question: "어느 경로?", recommend: RECOMMEND, impact: "재시작 필요" },
				current: "S2",
			} as unknown as TaskJudgement;
			const card = await port.post(
				{ conversationId: CH, threadId: THREAD },
				cardMessage(buildBlockedCard(row, judgement, OWNER), port),
			);
			await click(taskRecommendActionId(row.taskId), card.messageId);
			expect(discord.posts((text) => text === "🔘 추천대로 (버튼)").map((p) => p.channelId)).toEqual([THREAD]);
			expect(inboundTexts()).toContainEqual([`${CH}:${THREAD}`, `추천대로 (추천: ${RECOMMEND})`]);
			expect(logs.some((line) => line.includes("event=task_recommend_requested"))).toBe(true);
			await cardCleared(card.messageId);
		});
	});
});

// Discord's eight guild slash commands: registered on Ready (a failure only warns), then handled through the same
// owner/server gates and the typed `!name` pipeline a message takes — an empty ephemeral ACK, the thread's origin
// when the command was run in a thread, and never a blind run after a refused ACK.
describe("discord-slash", () => {
	const OWNER = "100000000000000001";
	const STRANGER = "100000000000000002";
	const BOT = "500000000000000000";
	const APP = "600000000000000000";
	const GUILD = "300000000000000001";
	const OTHER_GUILD = "300000000000000002";
	const CH = "111111111111111111";
	const THREAD = "222222222222222222";
	const NOW = 1_800_000_000_000;
	const NAMES = ["help", "preset", "council", "repair", "model", "queue", "status", "stop", "new", "restart"];

	type Inbound = Parameters<CoreSink["onInbound"]>[0];

	let transport: FakeDiscordTransport;
	let port: DiscordChannel;
	let inbounds: Inbound[];
	let logs: string[];
	let seq: bigint;

	const noDeliveries: DeliverySource = { claimDue: () => [], confirm: () => {}, fail: () => {}, defer: () => {} };

	function core(): CoreSink {
		return {
			onInbound: (message) => {
				inbounds.push(message);
				return undefined;
			},
			onCommand: () => undefined,
			onAction: () => undefined,
		};
	}

	function logger() {
		return createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact });
	}

	/** A slash interaction; `guild: null` makes it a DM (the user sits under `user`, not `member`). */
	function slash(
		name: string,
		options: { arg?: string; user?: string; guild?: string | null; channel?: string; id?: string } = {},
	): DiscordInteraction {
		seq += 1n;
		const user = { id: options.user ?? OWNER };
		const guildId = options.guild === null ? undefined : (options.guild ?? GUILD);
		return {
			id: options.id ?? String(BigInt(snowflakeAt(NOW)) + seq),
			application_id: APP,
			type: APPLICATION_COMMAND,
			token: `token-${seq}`,
			channel_id: options.channel ?? CH,
			...(guildId === undefined ? { user } : { guild_id: guildId, member: { user } }),
			data: {
				name,
				...(options.arg === undefined ? {} : { options: [{ name: "arg", value: options.arg }] }),
			},
		};
	}

	/** An adapter over the fake transport; `guildIds` restricts which servers its commands are taken from. */
	async function boot(guildIds?: string[], presets?: Record<string, { label?: string }>): Promise<DiscordAdapter> {
		port = new DiscordChannel(transport, { ownerUserId: OWNER });
		const adapter = new DiscordAdapter({
			channel: port,
			core: core(),
			deliveries: noDeliveries,
			ownerUserId: OWNER,
			clock: { now: () => NOW },
			log: logger(),
			...(guildIds === undefined ? {} : { guildIds }),
			...(presets === undefined ? {} : { presets }),
		});
		await adapter.start();
		return adapter;
	}

	type AckCall = Extract<FakeDiscordCall, { method: "respondInteraction" }>;
	type RegistrationCall = Extract<FakeDiscordCall, { method: "putGuildCommands" }>;
	/** The transport types the PUT body as `readonly object[]`; these are the fields the registration sends. */
	type CommandEntry = {
		name: string;
		description: string;
		options?: Array<{ name: string; choices?: Array<{ name: string; value: string }> }>;
	};

	const acks = (): AckCall[] => transport.calls.filter((call): call is AckCall => call.method === "respondInteraction");
	const registrations = (): RegistrationCall[] =>
		transport.calls.filter((call): call is RegistrationCall => call.method === "putGuildCommands");

	beforeEach(() => {
		transport = new FakeDiscordTransport({ botUserId: BOT, applicationId: APP });
		transport.setChannel({ id: CH, type: 0, guildId: GUILD });
		transport.setChannel({ id: THREAD, type: 11, parentId: CH, guildId: GUILD });
		inbounds = [];
		logs = [];
		seq = 0n;
	});

	describe("guild slash command registration", () => {
		test("Ready puts the ten commands on every configured server", async () => {
			await boot([GUILD, OTHER_GUILD]);
			const calls = registrations();
			expect(calls.map((call) => call.guildId)).toEqual([GUILD, OTHER_GUILD]);
			expect(calls[0]?.applicationId).toBe(APP);
			const commands = (calls[0]?.commands ?? []) as CommandEntry[];
			expect(commands).toHaveLength(10);
			expect(commands.map((command) => command.name)).toEqual(NAMES);
			// Only the five argument-taking commands carry the optional `arg` option.
			const withArg = commands.filter((command) => command.options !== undefined);
			expect(withArg.map((command) => command.name)).toEqual(["preset", "council", "repair", "model", "queue"]);
			expect(commands.find((c) => c.name === "preset")?.options?.[0]?.choices).toBeUndefined();
			expect(ESSENTIAL_SLASH_COMMANDS.map((command) => command.name)).toEqual(NAMES);
			expect(ESSENTIAL_SLASH_COMMANDS[5]?.arg).toBe("drop|close|retry <번호> (생략하면 목록)");
			expect(ESSENTIAL_SLASH_COMMANDS[3]?.description).toBe("현재 상태를 격리 세션에서 읽기 전용으로 진단합니다");
			expect(ESSENTIAL_SLASH_COMMANDS[3]?.arg).toBe("진단 초점 (생략하면 전체 점검)");
		});

		test("configured presets register as /preset choices with a reset option", async () => {
			await boot([GUILD], { neon: { label: "네온 기본" }, claude: {} });
			const commands = (registrations()[0]?.commands ?? []) as CommandEntry[];
			expect(commands.find((c) => c.name === "preset")?.options?.[0]?.choices).toEqual([
				{ name: "neon (네온 기본)", value: "neon" },
				{ name: "claude", value: "claude" },
				{ name: "기본 (프리셋 해제)", value: "기본" },
			]);
			expect(commands.find((c) => c.name === "model")?.options?.[0]?.choices).toBeUndefined();
		});

		test("a failed registration only warns; startup goes on", async () => {
			transport.failNext.putGuildCommands = [new DiscordCallError("definitive", "discord_http_403", 403)];
			await boot([GUILD]);
			expect(logs.some((line) => line.includes("discord_slash_commands_failed"))).toBe(true);
			// A transport that refuses the call is a warning, not a failed start: the daemon keeps its bot.
			transport.failNext.putGuildCommands = [new DiscordCallError("definitive", "discord_http_403", 403)];
			await syncGuildSlashCommands(transport, APP, [GUILD], logger());
			expect(logs.filter((line) => line.includes("discord_slash_commands_failed"))).toHaveLength(2);
		});
	});

	describe("slash command handling", () => {
		test("the owner's /preset claude in a channel is ACKed and taken as !preset claude", async () => {
			await boot([GUILD]);
			const interaction = slash("preset", { arg: "claude" });
			await transport.emitInteraction(interaction);
			expect(acks().map((call) => call.response)).toEqual([
				{ type: 4, data: { content: "✓ !preset claude", flags: 64 } },
			]);
			expect(inbounds).toEqual([
				{
					platformMessageId: `slash:${interaction.id}`,
					originKey: `discord/ch/${CH}`,
					text: "!preset claude",
					threadRef: `${CH}:-`,
					ownerVerified: true,
				},
			]);
		});

		test("a command in a thread stays in the thread's origin", async () => {
			await boot([GUILD]);
			await transport.emitInteraction(slash("status", { channel: THREAD }));
			expect(inbounds[0]?.text).toBe("!status");
			expect(inbounds[0]?.originKey).toBe(`discord/ch/${CH}/t/${THREAD}`);
			expect(inbounds[0]?.threadRef).toBe(`${CH}:${THREAD}`);
		});

		test("argless /repair, /status, /council and /help arrive as their typed forms", async () => {
			await boot([GUILD]);
			await transport.emitInteraction(slash("repair"));
			await transport.emitInteraction(slash("status"));
			await transport.emitInteraction(slash("council"));
			await transport.emitInteraction(slash("council", { arg: "질문" }));
			await transport.emitInteraction(slash("help", { arg: "무시" }));
			expect(inbounds.map((i) => i.text)).toEqual(["!repair", "!status", "!council", "!council 질문", "!help"]);
			expect(acks()).toHaveLength(5);
		});

		test("a stranger gets an ephemeral denial and no command runs", async () => {
			await boot([GUILD]);
			await transport.emitInteraction(slash("status", { user: STRANGER }));
			expect(inbounds).toHaveLength(0);
			expect(acks().map((call) => call.response)).toEqual([{ type: 4, data: { content: DENIED_TEXT, flags: 64 } }]);
		});

		test("a server outside guildIds is refused", async () => {
			await boot([GUILD]);
			await transport.emitInteraction(slash("status", { guild: OTHER_GUILD }));
			expect(inbounds).toHaveLength(0);
			expect(acks()[0]?.response.type).toBe(4);
			expect(acks()[0]?.response.data?.flags).toBe(64);
		});

		test("a failed channel lookup drops the command rather than misplacing it", async () => {
			await boot([GUILD]);
			transport.failNext.getChannel = [new DiscordCallError("ambiguous", "discord_http_500", 500)];
			await transport.emitInteraction(slash("status"));
			// Without the parent a thread's command would open a channel session: dropped, after the ACK that was already sent.
			expect(acks()).toHaveLength(1);
			expect(inbounds).toHaveLength(0);
			expect(logs.some((line) => line.includes("slash_failed"))).toBe(true);
			// A 404 (the port cannot read the channel at all) is dropped the same way.
			transport.deleteChannel(CH);
			await transport.emitInteraction(slash("new"));
			expect(inbounds).toHaveLength(0);
		});

		test("a replayed interaction id runs once", async () => {
			await boot([GUILD]);
			const interaction = slash("new");
			await transport.emitInteraction(interaction);
			await transport.emitInteraction(interaction);
			expect(inbounds.map((inbound) => inbound.text)).toEqual(["!new"]);
			expect(acks()).toHaveLength(1);
		});

		test("a refused ACK never runs the command, and a retry of that id still can", async () => {
			await boot([GUILD]);
			const interaction = slash("stop");
			transport.failNext.respondInteraction = [
				new DiscordCallError("definitive", "discord_http_404:10062", 404, 10062),
			];
			await transport.emitInteraction(interaction);
			expect(inbounds).toHaveLength(0);
			// The id was released when the ACK was refused, so the user's retry is not swallowed as a duplicate.
			await transport.emitInteraction(interaction);
			expect(inbounds.map((inbound) => inbound.text)).toEqual(["!stop"]);
		});

		test("a long slash argument truncates the ephemeral ACK while keeping full inbound text", async () => {
			await boot([GUILD]);
			const longArg = "a".repeat(150);
			await transport.emitInteraction(slash("model", { arg: longArg }));
			const ackContent = String(acks()[0]?.response.data?.content ?? "");
			expect(ackContent.startsWith("✓ !model ")).toBe(true);
			expect(ackContent.endsWith("…")).toBe(true);
			expect(ackContent.length).toBeLessThanOrEqual(105);
			expect(inbounds[0]?.text).toBe(`!model ${longArg}`);
		});
	});
});
