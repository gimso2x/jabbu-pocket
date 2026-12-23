// What the owner writes on a card, through the real daemon: which words answer it, in which way they were sent, and what
// becomes of a command that comes that way.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Daemon } from "../src/daemon/daemon";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import type { DiscordMessageEvent } from "../src/discord/transport";
import { createLogger } from "../src/log";
import type { OmpDialogRequest } from "../src/omp/driver";
import { redact } from "../src/redact";
import {
	BOT,
	CHANNEL,
	GUILD,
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

const DM_ORIGIN = `discord/dm/${OWNER_DM}`;
const ESCALATION = "789012345678901234";
const FILE_URL = "https://cdn.discordapp.com/attachments/1/2/a.txt";

/** How the owner answers: a reply to the card, a post in the card's own thread, a reply to another post of the bot. */
type Way = "card" | "thread" | "other";
/** One waiting card: its message, where its thread hangs, and what the asking turn gets. */
interface Card {
	id: string;
	parent: string;
	result: Promise<unknown>;
	done: () => boolean;
}

let home: TestHome;
let transport: WaitingDiscordTransport;
let daemon: Daemon;
let drivers: FakeOmpDriver[];
let seq: bigint;

const nextId = () => String(1_800_000_000_000_000_000n + ++seq);
const driverCalls = () => drivers.flatMap((driver) => driver.calls);
const stopped = () => driverCalls().some((call) => call.startsWith("abort"));
const rows = (origin = DM_ORIGIN) => daemon.store.listInbound({ originKey: origin });

async function boot(escalationChannelId?: string): Promise<void> {
	home = makeHome("jabbu-card-answers-");
	transport = new WaitingDiscordTransport();
	transport.setChannel({ id: OWNER_DM, type: 1 });
	transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
	transport.setChannel({ id: ESCALATION, type: 0, guildId: GUILD });
	transport.downloads.set(FILE_URL, new TextEncoder().encode("x"));
	drivers = [];
	seq = 0n;
	const discord = home.config.channels.discord;
	if (discord === undefined) throw new Error("no discord config");
	const sessions = new FakeSessionStore();
	const clock = { now: () => Date.now() };
	daemon = testDaemon({
		config: {
			...home.config,
			channels: { discord: { ...discord, ...(escalationChannelId === undefined ? {} : { escalationChannelId }) } },
		},
		channels: [new DiscordBinding(new DiscordChannel(transport, { ownerUserId: OWNER }))],
		clock,
		log: createLogger({ sink: () => {}, clock, redact }),
		sweepMs: 3_600_000,
		gateSweepMs: 0,
		driverFactory: (_origin, sessionDir) => {
			const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true });
			drivers.push(driver);
			return driver;
		},
	});
	await daemon.start();
}

beforeEach(() => boot());
afterEach(async () => {
	for (const driver of drivers) driver.release();
	await daemon.stop();
	home.remove();
});

const say = (content: string, over: Partial<DiscordMessageEvent> = {}) =>
	transport.emitMessage(ownerMessage(nextId(), content, over));

/** Starts the DM turn that later asks, and waits until it runs. */
async function runningTurn(): Promise<void> {
	await say("배포 준비해");
	await until(
		() => daemon.store.listInbound({ originKey: DM_ORIGIN, state: "dispatched" }).length === 1,
		"the asking turn",
	);
}

/** The card posted with `head`, once it takes answers. */
async function shown(head: string, buttons: boolean, result: Promise<unknown>, parent: string): Promise<Card> {
	const posted = () => transport.posts((text) => text.includes(head)).find((post) => post.channelId === parent)?.id;
	let finished = false;
	void result.finally(() => {
		finished = true;
	});
	await until(() => {
		const id = posted();
		if (id === undefined || daemon.store.getApproval(`${parent}:${id}`) === undefined) return false;
		return (
			!buttons ||
			transport.calls.some((c) => c.method === "editMessage" && c.messageId === id && hasButtons(c.components))
		);
	}, `the card "${head}"`);
	return { id: posted() ?? "", parent, result, done: () => finished };
}

function approval(origin = DM_ORIGIN, parent = OWNER_DM): Promise<Card> {
	const tool = daemon.hostToolsFor(origin).find((candidate) => candidate.name === "jabbu_request_approval");
	if (tool === undefined) throw new Error("jabbu_request_approval missing");
	const result = tool.execute({ summary: "운영 DB 정리" }, { signal: new AbortController().signal });
	return shown("운영 DB 정리", true, result, parent);
}

function dialog(request: OmpDialogRequest, origin = DM_ORIGIN, parent = OWNER_DM): Promise<Card> {
	const answer = daemon.answerDialogsFor(origin);
	if (answer === undefined) throw new Error("no dialog answerer");
	const result = answer(request, new AbortController().signal);
	const free = request.method === "input" || request.method === "editor";
	return shown("고를 것", !free, result, parent);
}

const REQUESTS = {
	confirm: { method: "confirm", id: "d", title: "고를 것", message: "진행할까요?" },
	select: { method: "select", id: "d", title: "고를 것", options: ["staging", "prod"] },
	ask: {
		method: "ask",
		id: "d",
		questions: [{ id: "q", question: "고를 것", options: [{ label: "staging" }, { label: "prod" }] }],
	},
	input: { method: "input", id: "d", title: "고를 것" },
} satisfies Record<string, OmpDialogRequest>;

type Kind = "approval" | keyof typeof REQUESTS;
const open = (kind: Kind, origin?: string, parent?: string): Promise<Card> =>
	kind === "approval" ? approval(origin, parent) : dialog(REQUESTS[kind], origin, parent);

/** The owner's `content` sent in `way`, with one text file attached when `file` is set. */
async function answerCard(card: Card, way: Way, content: string, file = false): Promise<void> {
	const attachments = file
		? { attachments: [{ id: nextId(), filename: "a.txt", size: 1, content_type: "text/plain", url: FILE_URL }] }
		: {};
	if (way === "thread") {
		transport.setChannel({ id: card.id, type: 11, parentId: card.parent, guildId: GUILD });
		return say(content, { channel_id: card.id, guild_id: GUILD, ...attachments });
	}
	const guild = card.parent === OWNER_DM ? {} : { guild_id: GUILD };
	const target = way === "card" ? card.id : "700000000000000009";
	return say(content, {
		channel_id: card.parent,
		...guild,
		type: 19,
		message_reference: { message_id: target, channel_id: card.parent },
		...(way === "card"
			? {}
			: {
					referenced_message: { id: target, content: "1. 앞서 올린 글", author: { id: BOT } },
				}),
		...attachments,
	});
}

describe("a command written on a card", () => {
	for (const kind of ["approval", "confirm", "select", "ask", "input"] as const) {
		for (const way of ["card", "other"] as const) {
			test(`${kind} 카드에 !status를 ${way === "card" ? "카드에 답장" : "다른 글에 답장"}하면 명령으로 돌고 카드는 그대로 열려 있다`, async () => {
				await runningTurn();
				const card = await open(kind);
				await answerCard(card, way, "!status");
				await until(() => rows().some((row) => row.textRef === "!status" && row.state !== "pending"), "the command");
				expect(card.done()).toBe(false);
				expect(daemon.store.getApproval(`${card.parent}:${card.id}`)?.status).toBe("pending");
				expect(driverCalls().filter((call) => call.includes("!status"))).toEqual([]);
			});
		}
	}

	for (const kind of ["approval", "ask"] as const)
		test(`${kind} 카드에 답장한 !stop은 턴을 멈추고, 카드는 그 멈춤이 닫는다`, async () => {
			await runningTurn();
			const card = await open(kind);
			await answerCard(card, "card", "!stop");
			await until(() => stopped(), "the stop");
			expect(rows().some((row) => row.textRef === "!stop")).toBe(true);
			const result = await card.result;
			expect(JSON.stringify(result)).not.toContain("!stop");
			expect(daemon.store.getApproval(`${card.parent}:${card.id}`)?.status).toBe("expired");
		});

	test("에스컬레이션 채널 카드의 스레드에서 친 !stop은 승인을 물은 대화에서 돈다", async () => {
		await daemon.stop();
		home.remove();
		await boot(ESCALATION);
		await runningTurn();
		const card = await approval(DM_ORIGIN, ESCALATION);
		await answerCard(card, "thread", "!stop");
		await until(() => stopped(), "the stop");
		expect(rows().some((row) => row.textRef === "!stop")).toBe(true);
	});

	test("명령이 아닌 답장은 전처럼 카드의 답이다", async () => {
		await runningTurn();
		const card = await approval();
		await answerCard(card, "card", "그래 진행해");
		expect(await card.result).toBe("replied: 그래 진행해");
		expect(rows()).toHaveLength(1);
	});
});
