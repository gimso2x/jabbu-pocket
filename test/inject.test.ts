import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { DiscordCallError } from "../src/channel/discord-errors";
import { composeTurnPrompt } from "../src/core/types";
import type { Daemon } from "../src/daemon/daemon";
import { callDaemon } from "../src/daemon/ipc";
import type { DiscordInteraction } from "../src/discord/transport";
import { createLogger } from "../src/log";
import type { OmpDialogResponse } from "../src/omp/driver";
import { approvalActionId, choiceActionId } from "../src/safety/approval";
import { INJECT_TARGET_HEAD, injectTargetLine } from "../src/safety/inject-target";
import {
	discordBinding,
	hasButtons,
	makeHome,
	OWNER,
	OWNER_DM,
	ownerMessage,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { until } from "./helpers/process-wait";
import { echoes } from "./helpers/turn-prompt";

// AC-1 of T-20261111-03: `jabbu-pocket inject` must not answer an approval or choice card. An inject into a pending approval card's thread is refused over IPC with
// the card still pending and the waiting request still waiting; the owner's own Discord reply then closes it. The same
// holds for an `ask` choice card, and a settled card is not routed to the asking conversation either.
describe("inject-card-guard", () => {
	const CHANNEL = OWNER_DM;
	const ORIGIN = `discord/dm/${CHANNEL}`;
	const REFUSAL = "approval/choice card";

	let home: TestHome;
	let transport: WaitingDiscordTransport;
	let daemon: Daemon;
	let lines: string[];
	let replySeq: number;
	let clickSeq: number;
	/** Set before the first message of a test: its turn then stays running until the daemon stops. */
	let holdTurns: boolean;
	/** The first log line holding this text throws: an error in the middle of whatever writes it. */
	let failLogOnce: string | undefined;
	let drivers: FakeOmpDriver[];

	beforeEach(async () => {
		home = makeHome("jabbu-inject-card-guard-");
		transport = new WaitingDiscordTransport();
		lines = [];
		replySeq = 0;
		clickSeq = 0;
		holdTurns = false;
		failLogOnce = undefined;
		drivers = [];
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			config: home.config,
			channels: [discordBinding(transport)],
			clock: { now: () => Date.now() },
			log: createLogger({
				sink: (line) => {
					if (failLogOnce !== undefined && line.includes(failLogOnce)) {
						failLogOnce = undefined;
						throw new Error("log write failed");
					}
					lines.push(line);
				},
				clock: { now: () => Date.now() },
				redact: (text) => text,
			}),
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			driverFactory: () => {
				const driver = new FakeOmpDriver({ sessionDir: join(home.dir, "s"), store: sessions, holdTurns });
				drivers.push(driver);
				return driver;
			},
		});
		await daemon.start();
	});

	afterEach(async () => {
		for (const driver of drivers) driver.release();
		await daemon.stop();
		home.remove();
	});

	/** A bounded hop-by-hop wait (one macrotask per hop, no fixed delay) until `ready` holds. */
	/** The id of the first root post whose text starts with `head`. */
	function postTs(head: string): string | undefined {
		return transport.posts((text) => text.startsWith(head))[0]?.id;
	}

	/**
	 * Waits until the card posted under `head` got its buttons: the edit that adds them comes after the ledger row and the
	 * waiting request exist, so from then on a reply in its thread is a card reply.
	 */
	async function cardWithButtons(head: string): Promise<string> {
		await until(() => {
			const ts = postTs(head);
			return (
				ts !== undefined &&
				transport.calls.some(
					(call) => call.method === "editMessage" && call.messageId === ts && hasButtons(call.components),
				)
			);
		}, `buttons on the card "${head}"`);
		return postTs(head) ?? "";
	}

	/** An approval request of the conversation, as the model's `jabbu_request_approval` call makes it. */
	function requestApproval(summary: string): { result: Promise<string>; done: () => boolean } {
		const tool = daemon.hostToolsFor(ORIGIN).find((candidate) => candidate.name === "jabbu_request_approval");
		if (tool === undefined) throw new Error("jabbu_request_approval missing");
		let finished = false;
		const result = tool.execute({ summary }, { signal: new AbortController().signal }).finally(() => {
			finished = true;
		});
		return { result, done: () => finished };
	}

	/** An IPC `inject` into the card's thread, exactly as `jabbu-pocket inject --as-owner --thread <message id>` sends it. */
	function injectInto(thread: string, text: string): Promise<unknown> {
		return callDaemon(daemon.socketPath, { op: "inject", origin: ORIGIN, asOwner: true, thread, text });
	}

	/** The owner's own Discord reply to the card message (a real message event, not an inject). */
	async function ownerReply(card: string, text: string): Promise<void> {
		replySeq += 1;
		await transport.emitMessage(
			ownerMessage(String(1_800_000_000_000_000_000n + BigInt(replySeq)), text, {
				type: 19,
				message_reference: { message_id: card, channel_id: CHANNEL },
			}),
		);
	}

	/** The owner's click on a button of the card message. */
	async function click(customId: string, card: string): Promise<void> {
		clickSeq += 1;
		const interaction: DiscordInteraction = {
			id: String(800_000_000_000_000_000n + BigInt(clickSeq)),
			application_id: "600000000000000000",
			type: 3,
			token: `token-${clickSeq}`,
			channel_id: CHANNEL,
			user: { id: OWNER },
			data: { custom_id: customId, component_type: 2 },
			message: { id: card, channel_id: CHANNEL },
		};
		await transport.emitInteraction(interaction);
	}

	const refusedLogs = () => lines.filter((line) => line.includes("event=inject_card_reply_refused"));

	describe("a turn started by injected text only", () => {
		/** Starts a turn from an IPC inject and waits until it is running. */
		async function injectedTurn(): Promise<void> {
			holdTurns = true;
			expect(
				await callDaemon(daemon.socketPath, { op: "inject", origin: ORIGIN, asOwner: true, text: "[자동 후속] 끝" }),
			).toMatchObject({ ok: true });
			await until(
				() => daemon.store.listInbound({ originKey: ORIGIN, state: "dispatched" }).length === 1,
				"the injected turn",
			);
		}

		function ask(timeout?: number): Promise<OmpDialogResponse | undefined> {
			const answer = daemon.answerDialogsFor(ORIGIN);
			if (answer === undefined) throw new Error("no dialog answerer for the DM");
			return answer(
				{
					method: "ask",
					id: "q1",
					questions: [
						{
							id: "pick",
							question: "어느 쪽으로 갈까요?",
							options: [{ label: "왼쪽" }, { label: "오른쪽" }],
							recommended: 0,
						},
					],
					...(timeout === undefined ? {} : { timeout }),
				},
				new AbortController().signal,
			);
		}

		test("`ask` puts a button card to the owner, and the click answers omp", async () => {
			await injectedTurn();
			const response = ask();
			const card = await cardWithButtons("❓");
			await click(choiceActionId(1, CHANNEL, card), card);
			expect(await response).toEqual({ answers: [{ id: "pick", selectedOptions: ["오른쪽"] }] });
		});

		// omp aborts the turn on `cancelled`, so a card that never went up answers like one nobody answered.
		test("a card that cannot be posted answers with the notice", async () => {
			await injectedTurn();
			transport.failNext.createMessage = [new DiscordCallError("definitive", "discord_http_403:50013", 403, 50013)];
			const response = await ask();
			const answer = response !== undefined && "answers" in response ? response.answers[0] : undefined;
			expect(answer?.selectedOptions).toEqual([]);
			expect(answer?.customInput).toContain("답이 없었습니다");
			expect(lines.some((line) => line.includes("dialog_card_failed"))).toBe(true);
		});

		test("a card that breaks after the owner's click still answers with the click", async () => {
			await injectedTurn();
			const response = ask();
			const card = await cardWithButtons("❓");
			failLogOnce = "event=choice_resolved";
			await click(choiceActionId(1, CHANNEL, card), card);
			expect(await response).toEqual({ answers: [{ id: "pick", selectedOptions: ["오른쪽"] }] });
			expect(failLogOnce).toBeUndefined();
		});

		test("the card's deadline picks no option", async () => {
			await injectedTurn();
			const response = await ask(1_000);
			const answer = response !== undefined && "answers" in response ? response.answers[0] : undefined;
			expect(answer?.selectedOptions).toEqual([]);
			expect(answer?.customInput).toContain("답이 없었습니다");
		});
	});

	describe("AC-1: inject cannot answer a card", () => {
		test("a pending approval card: inject is refused, the card stays pending, the owner's reply closes it", async () => {
			const request = requestApproval("force push main");
			const card = await cardWithButtons("🔐 승인 요청");

			const response = await injectInto(card, "진행");
			expect(response).toMatchObject({ ok: false, error: expect.stringContaining(REFUSAL) });
			expect(daemon.store.getApproval(`${CHANNEL}:${card}`)?.status).toBe("pending");
			expect(request.done()).toBe(false);
			expect(refusedLogs()).toHaveLength(1);
			// The marker stays, so the owner sees what was tried.
			expect(transport.posts((text) => text.startsWith("🧪 inject"))).toHaveLength(1);

			await ownerReply(card, "진행");
			expect(await request.result).toBe("replied: 진행");
			expect(daemon.store.getApproval(`${CHANNEL}:${card}`)?.status).toBe("replied");
		});

		test("an ask choice card: inject is refused and the dialog keeps waiting; the owner's reply answers it", async () => {
			const answer = daemon.answerDialogsFor(ORIGIN);
			if (answer === undefined) throw new Error("no dialog answerer for the DM");
			let finished = false;
			const response: Promise<OmpDialogResponse | undefined> = answer(
				{
					method: "ask",
					id: "q1",
					questions: [
						{ id: "pick", question: "어느 쪽으로 갈까요?", options: [{ label: "왼쪽" }, { label: "오른쪽" }] },
					],
				},
				new AbortController().signal,
			).finally(() => {
				finished = true;
			});
			await until(() => transport.posts((text) => text.includes("어느 쪽으로 갈까요?")).length > 0, "the ask card");
			const card = transport.posts((text) => text.includes("어느 쪽으로 갈까요?"))[0]?.id ?? "";
			await until(
				() => transport.calls.some((call) => call.method === "editMessage" && call.messageId === card),
				"the ask card's buttons",
			);

			expect(await injectInto(card, "왼쪽")).toMatchObject({ ok: false, error: expect.stringContaining(REFUSAL) });
			expect(finished).toBe(false);
			expect(refusedLogs()).toHaveLength(1);

			await ownerReply(card, "왼쪽");
			const answered = await response;
			expect(answered !== undefined && "answers" in answered ? answered.answers[0]?.id : undefined).toBe("pick");
		});

		test("a thread-less inject reaches the ledger as an injected row; the owner's own message does not", async () => {
			expect(
				await callDaemon(daemon.socketPath, { op: "inject", origin: ORIGIN, asOwner: true, text: "카드 밖 지시" }),
			).toMatchObject({ ok: true });
			await transport.emitMessage(ownerMessage("1800000000000000999", "오너 지시"));
			await until(() => daemon.store.listInbound({ originKey: ORIGIN }).length === 2, "both rows");
			expect(daemon.store.listInbound({ originKey: ORIGIN }).map((row) => [row.textRef, row.injected])).toEqual([
				["카드 밖 지시", true],
				["오너 지시", false],
			]);
		});

		test("a settled card: inject is refused and nothing is routed to the asking conversation", async () => {
			const request = requestApproval("drop the cache");
			const card = await cardWithButtons("🔐 승인 요청");
			await click(approvalActionId("deny", CHANNEL, card), card);
			expect(await request.result).toBe("denied");
			expect(daemon.store.getApproval(`${CHANNEL}:${card}`)?.status).toBe("denied");

			expect(await injectInto(card, "그래도 해")).toMatchObject({ ok: false, error: expect.stringContaining(REFUSAL) });
			expect(daemon.store.listInbound({ originKey: ORIGIN })).toEqual([]);
			expect(daemon.store.getApproval(`${CHANNEL}:${card}`)?.status).toBe("denied");
			expect(refusedLogs()).toHaveLength(1);

			// The owner's own late reply still goes to the asking conversation, as before.
			await ownerReply(card, "그래도 해");
			await transport.waitForPosts((text) => echoes("그래도 해")(text));
			expect(daemon.store.listInbound({ originKey: ORIGIN })).toHaveLength(1);
		});
	});
});

describe("inject-target", () => {
	const CHANNEL = "discord/ch/300000000000000001";
	const THREAD = "400000000000000001";

	describe("injectTargetLine", () => {
		test("a Discord thread origin names the channel and the thread", () => {
			expect(injectTargetLine(`${CHANNEL}/t/${THREAD}`, "안녕")).toBe(
				`${INJECT_TARGET_HEAD} --origin discord/ch/300000000000000001 --thread ${THREAD}`,
			);
		});

		test("a channel origin without a thread has no --thread", () => {
			expect(injectTargetLine(CHANNEL, "안녕")).toBe(`${INJECT_TARGET_HEAD} --origin discord/ch/300000000000000001`);
		});

		test("an origin that is not Discord gets no line", () => {
			expect(injectTargetLine("web/ch/w_abcdefgh1", "안녕")).toBeUndefined();
			expect(injectTargetLine("monitor/x", "안녕")).toBeUndefined();
		});

		test("a text that starts with a slash gets no line", () => {
			expect(injectTargetLine(CHANNEL, "/super-plan 해 줘")).toBeUndefined();
		});
	});

	describe("the line leads a turn and a steer", () => {
		const line = injectTargetLine(`${CHANNEL}/t/${THREAD}`, "질문") as string;

		test("a new turn's prompt starts with it and still ends with the request", () => {
			const prompt = composeTurnPrompt([line], "질문");
			expect(prompt.startsWith(`${line}\n\n`)).toBe(true);
			expect(prompt.endsWith("\n\n[현재 요청]\n질문")).toBe(true);
		});

		test("a steer's prompt starts with it", () => {
			expect(composeTurnPrompt([line], "질문", false).startsWith(`${line}\n\n`)).toBe(true);
		});
	});
});
