// Discord 입력 경로의 회귀 테스트: 명령과 첨부, 본문 답장 채널의 순서, 수정된 명령, 피어 복구 알림, DM 주입.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordCallError } from "../src/channel/discord-errors";
import type { CoreSink, InboundMessage, PeerInboundMessage } from "../src/channel/types";
import { DiscordAdapter, type DiscordAdapterOptions } from "../src/discord/adapter";
import { snowflakeTime } from "../src/discord/backfill";
import { DiscordChannel } from "../src/discord/channel";
import type { DiscordMessageEvent } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

const OWNER = "100000000000000001";
const BOT = "500000000000000000";
const PEER = "400000000000000009";
const GUILD = "300000000000000001";
/** 본문에 답하는 채널 둘과 글마다 스레드를 여는 보통 채널. */
const INLINE = "111111111111111111";
const INLINE_2 = "111111111111111112";
const PLAIN = "111111111111111113";
const THREAD = "722222222222222222";
const DM = "123456789012345678";
const URL_A = "https://cdn.discordapp.com/attachments/1/2/note.txt";
const NOW = 1_800_000_000_000;

let dir: string;
let transport: FakeDiscordTransport;
let channel: DiscordChannel;
let inbound: InboundMessage[];
let peers: PeerInboundMessage[];
let logs: string[];
let failures: number;
let seq: bigint;
let arrived: Array<{ count: number; done: () => void }>;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-discord-io-"));
	transport = new FakeDiscordTransport({ botUserId: BOT });
	for (const id of [INLINE, INLINE_2, PLAIN]) transport.setChannel({ id, type: 0, guildId: GUILD });
	transport.setChannel({ id: THREAD, type: 11, parentId: INLINE, guildId: GUILD });
	transport.setChannel({ id: DM, type: 1 });
	transport.downloads.set(URL_A, new TextEncoder().encode("note"));
	channel = new DiscordChannel(transport, { ownerUserId: OWNER });
	inbound = [];
	peers = [];
	logs = [];
	failures = 0;
	seq = 0n;
	arrived = [];
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const recorded = (id: string) => inbound.find((m) => m.platformMessageId === id);
const texts = () => inbound.map((m) => m.text.split("\n")[0]);

function core(): CoreSink {
	return {
		onInbound: (m) => {
			inbound.push(m);
			for (const waiter of arrived.filter((w) => inbound.length >= w.count)) waiter.done();
			return undefined;
		},
		onPeerInbound: (m) => {
			peers.push(m);
			return {};
		},
		onCommand: () => undefined,
		onAction: () => {},
		hasInbound: (id) => recorded(id) !== undefined,
		inboundText: (id) => recorded(id)?.text,
		inboundOrigin: (id) => recorded(id)?.originKey,
		knowsThread: (ref) => ref === `${INLINE}:${THREAD}` || peers.some((m) => m.threadRef === ref),
	};
}

async function start(options: Partial<DiscordAdapterOptions> = {}): Promise<DiscordAdapter> {
	const adapter = new DiscordAdapter({
		channel,
		core: core(),
		deliveries: { claimDue: () => [], confirm: () => {}, fail: () => {}, defer: () => {} },
		ownerUserId: OWNER,
		clock: { now: () => NOW },
		log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact }),
		inline: { channels: [INLINE, INLINE_2], originOf: (id) => recorded(id)?.originKey },
		mediaRoot: dir,
		onInboundFailure: () => {
			failures += 1;
		},
		...options,
	});
	await adapter.start();
	return adapter;
}

const nextId = () => String(700_000_000_000_000_000n + ++seq);
const message = (channelId: string, text: string, extra: Partial<DiscordMessageEvent> = {}): DiscordMessageEvent => ({
	id: nextId(),
	channel_id: channelId,
	...(channelId === DM ? {} : { guild_id: GUILD }),
	author: { id: OWNER },
	content: channelId === DM ? text : `<@${BOT}> ${text}`,
	type: 0,
	...extra,
});
const file = (name = "note.txt") => ({
	attachments: [{ id: "800000000000000001", filename: name, size: 4, url: URL_A, content_type: "text/plain" }],
});

/** 첨부 받기를 붙잡아 둔다. `asked`는 받기가 시작된 때, `release`는 풀어 줄 때 쓴다. */
function holdDownload() {
	const real = transport.downloadAttachment.bind(transport);
	const asked = Promise.withResolvers<void>();
	const held = Promise.withResolvers<void>();
	transport.downloadAttachment = async (args) => {
		asked.resolve();
		await held.promise;
		return real(args);
	};
	return { asked: asked.promise, release: () => held.resolve(), refuse: (err: Error) => held.reject(err) };
}

/** 코어가 글 `count`개를 받을 때까지 기다린다(제한 시간은 시험 자체의 것). */
function received(count: number): Promise<void> {
	if (inbound.length >= count) return Promise.resolve();
	const { promise, resolve } = Promise.withResolvers<void>();
	arrived.push({ count, done: resolve });
	return promise;
}

/** 밀린 마이크로태스크를 모두 흘려보낸다: 기다리지 않는 글이라면 이 안에 코어에 닿는다. */
const settle = async () => {
	for (let i = 0; i < 500; i++) await Promise.resolve();
};

describe("명령과 첨부", () => {
	test("인자를 받는 명령은 첨부가 있어도 명령 줄만 기록하고 파일을 받지 않는다", async () => {
		await start({ mentionFreeChannels: [PLAIN] });
		const commands = [
			"!model",
			"!preset",
			"!queue",
			"!secret",
			"!resume",
			"!compact",
			"!repair",
			"!council",
			"!model opus",
		];
		for (const command of commands) await transport.emitMessage(message(PLAIN, command, file()));
		expect(inbound.map((m) => m.text)).toEqual(commands);
		expect(new Set(inbound.map((m) => m.originKey))).toEqual(new Set([`discord/ch/${PLAIN}`]));
		expect(transport.count("downloadAttachment")).toBe(0);
		expect(transport.count("startThread")).toBe(0);
	});

	test("DM의 !resume도 첨부 줄이 인자로 들어가지 않는다", async () => {
		await start();
		await transport.emitMessage(message(DM, "!resume 2", file()));
		expect(inbound.map((m) => m.text)).toEqual(["!resume 2"]);
	});

	test("전달된 첨부 안내가 붙을 글이어도 인자 없는 명령은 채널에서 명령으로 돈다", async () => {
		await start();
		const forwarded = { message_snapshots: [{ message: { content: "원문", ...file() } }] };
		for (const command of ["!status", "!home", "!stop"])
			await transport.emitMessage(message(PLAIN, command, forwarded));
		expect(inbound.map((m) => [m.text, m.originKey])).toEqual(
			["!status", "!home", "!stop"].map((command) => [command, `discord/ch/${PLAIN}`]),
		);
		expect(transport.count("startThread")).toBe(0);
	});

	test("!followup은 첨부와 전달된 첨부 안내를 그대로 받는다", async () => {
		await start();
		await transport.emitMessage(
			message(PLAIN, "!followup 이 파일 봐줘", {
				...file(),
				message_snapshots: [{ message: { content: "원문", ...file() } }],
			}),
		);
		expect(inbound).toHaveLength(1);
		expect(inbound[0]?.text).toStartWith("!followup 이 파일 봐줘\n[전달된 첨부 1개는 받지 않았습니다]\n[첨부:");
		expect(inbound[0]?.text).toContain("원문");
	});

	test("명령이 아닌 글은 첨부를 그대로 받는다", async () => {
		await start();
		await transport.emitMessage(message(PLAIN, "!status 지금 어때", file()));
		expect(inbound[0]?.text).toStartWith("!status 지금 어때\n[첨부:");
	});
});

describe("본문 답장 채널의 순서", () => {
	test("느린 첨부가 있는 글 뒤의 글과 명령은 앞 글이 기록된 뒤에 온 순서대로 들어간다", async () => {
		await start();
		const download = holdDownload();
		const first = transport.emitMessage(message(INLINE, "첫째", file()));
		await download.asked;
		const rest = ["둘째", "!stop", "!status"].map((text) => transport.emitMessage(message(INLINE, text)));
		await settle();
		expect(inbound).toEqual([]);
		download.release();
		await Promise.all([first, ...rest]);
		expect(texts()).toEqual(["첫째", "둘째", "!stop", "!status"]);
		expect(inbound[0]?.text).toContain("[첨부:");
		expect(new Set(inbound.map((m) => m.originKey))).toEqual(new Set([`discord/ch/${INLINE}`]));
	});

	test("새 스레드라는 말이 든 명령과 옛 슬래시 꼴 명령도 앞 글을 기다린다", async () => {
		await start();
		const download = holdDownload();
		const first = transport.emitMessage(message(INLINE, "첫째", file()));
		await download.asked;
		const commands = ["!followup 로그 정리를 새 스레드에서 해줘", "/stop-jabbu"];
		const rest = commands.map((text) => transport.emitMessage(message(INLINE, text)));
		await settle();
		expect(inbound).toEqual([]);
		download.release();
		await Promise.all([first, ...rest]);
		expect(texts()).toEqual(["첫째", ...commands]);
	});

	test("다른 채널·다른 스레드·따로 뺀 글은 기다리지 않는다", async () => {
		await start();
		const download = holdDownload();
		const first = transport.emitMessage(message(INLINE, "첫째", file()));
		await download.asked;
		await Promise.all([
			transport.emitMessage(message(INLINE_2, "다른 본문 채널")),
			transport.emitMessage(message(PLAIN, "보통 채널")),
			transport.emitMessage(message(THREAD, "그 채널의 스레드")),
			transport.emitMessage(message(INLINE, "이건 따로 빼줘: 새 작업")),
		]);
		expect(texts().sort()).toEqual(["그 채널의 스레드", "다른 본문 채널", "보통 채널", "이건 따로 빼줘: 새 작업"]);
		download.release();
		await first;
		expect(texts().at(-1)).toBe("첫째");
	});

	test("글마다 스레드가 열리는 보통 채널의 글은 서로 기다리지 않는다", async () => {
		await start();
		const download = holdDownload();
		const first = transport.emitMessage(message(PLAIN, "첫째", file()));
		await download.asked;
		await transport.emitMessage(message(PLAIN, "둘째"));
		await transport.emitMessage(message(PLAIN, "!stop"));
		expect(texts()).toEqual(["둘째", "!stop"]);
		download.release();
		await first;
		expect(texts()).toEqual(["둘째", "!stop", "첫째"]);
	});

	test("피어 봇 글은 본문 답장 채널에서도 앞 글의 첨부를 기다리지 않는다", async () => {
		await start({ peerBots: [{ userId: PEER, name: "동료" }], peerPartWaitMs: 0 });
		const download = holdDownload();
		const first = transport.emitMessage(message(INLINE, "첫째", file()));
		await download.asked;
		await transport.emitMessage(message(INLINE, "검토 부탁", { author: { id: PEER, bot: true } }));
		expect(peers).toHaveLength(1);
		expect(inbound).toEqual([]);
		download.release();
		await first;
	});

	test("첨부를 끝내 못 받아도 앞 글은 사유와 함께 들어가고 뒤 글이 처리된다", async () => {
		await start();
		transport.downloads.delete(URL_A);
		await Promise.all([
			transport.emitMessage(message(INLINE, "첫째", file())),
			transport.emitMessage(message(INLINE, "둘째")),
		]);
		expect(texts()).toEqual(["첫째", "둘째"]);
		expect(failures).toBe(0);
	});

	test("앞 글의 처리가 통째로 실패해도 뒤 글은 막히지 않는다", async () => {
		const sink = core();
		const record = sink.onInbound;
		await start({
			core: {
				...sink,
				onInbound: (m) => {
					if (m.text.startsWith("첫째")) throw new Error("기록 실패");
					return record(m);
				},
			},
		});
		const download = holdDownload();
		const first = transport.emitMessage(message(INLINE, "첫째", file()));
		await download.asked;
		const second = transport.emitMessage(message(INLINE, "둘째"));
		download.refuse(new Error("끊김"));
		await Promise.all([first, second, received(1)]);
		expect(texts()).toEqual(["둘째"]);
		expect(failures).toBe(1);
	});

	test("첨부를 받는 중에 온 그 글의 수정은 원래 글 다음에 들어간다", async () => {
		await start();
		const download = holdDownload();
		const original = message(INLINE, "첫째", file());
		const first = transport.emitMessage(original);
		await download.asked;
		const edit = transport.emitMessageUpdate({
			...original,
			attachments: [],
			content: `<@${BOT}> 이건 따로 빼줘`,
			edited_timestamp: new Date(snowflakeTime(original.id) + 60_000).toISOString(),
		});
		download.release();
		await Promise.all([first, edit]);
		expect(inbound.map((m) => m.platformMessageId.split("#")[0])).toEqual([
			`${INLINE}:${original.id}`,
			`${INLINE}:${original.id}`,
		]);
		expect(inbound[1]?.text).toContain("이건 따로 빼줘");
		expect(inbound[1]?.originKey).toBe(`discord/ch/${INLINE}`);
	});
});

const cursors = () => {
	const rows = new Map([[`dc:${PLAIN}`, "699999999999999999"]]);
	return {
		getCursor: (key: string) => rows.get(key),
		setCursor: (key: string, value: string) => void rows.set(key, value),
		deleteCursor: (key: string) => void rows.delete(key),
	};
};
const recovery = () => ({ cursors: cursors(), targets: () => [{ channelId: PLAIN, dm: false }] });
const editedAt = (id: string) => new Date(snowflakeTime(id) + 60_000).toISOString();

describe("!home과 글 수정", () => {
	test("기록된 !home을 고친 글은 새 요청이 되지 않는다", async () => {
		await start();
		const original = message(PLAIN, "!home");
		await transport.emitMessage(original);
		await transport.emitMessageUpdate({
			...original,
			content: `<@${BOT}> 홈 말고 다른 일`,
			edited_timestamp: editedAt(original.id),
		});
		expect(inbound.map((m) => m.text)).toEqual(["!home"]);
		expect(logs.some((line) => line.includes("reason=edit_command"))).toBe(true);
	});

	test("글을 명령으로 고치면 멘션이 붙어 있어도 버린다", async () => {
		await start();
		for (const [where, content] of [
			[DM, "!home"],
			[PLAIN, `<@${BOT}> !home`],
			[PLAIN, `<@${BOT}> !stop`],
		] as const) {
			const original = message(where, "안녕");
			await transport.emitMessage(original);
			await transport.emitMessageUpdate({ ...original, content, edited_timestamp: editedAt(original.id) });
		}
		expect(texts()).toEqual(["안녕", "안녕", "안녕"]);
		expect(logs.filter((line) => line.includes("reason=edit_command"))).toHaveLength(3);
	});

	test("놓친 글이 !home으로 고쳐져 있으면 백필이 실행하지 않는다", async () => {
		const adapter = await start({ recovery: recovery() });
		const edited = message(PLAIN, "!home");
		transport.history.set(PLAIN, [{ ...edited, edited_timestamp: editedAt(edited.id) }]);
		adapter.recover();
		await adapter.recoveryIdle();
		expect(inbound).toEqual([]);
		expect(logs.some((line) => line.includes("reason=edit_command"))).toBe(true);
	});

	test("고치지 않은 놓친 !home은 백필이 그대로 넣는다", async () => {
		const adapter = await start({ recovery: recovery() });
		transport.history.set(PLAIN, [message(PLAIN, "!home")]);
		adapter.recover();
		await adapter.recoveryIdle();
		expect(inbound.map((m) => m.text)).toEqual(["!home"]);
	});
});

describe("피어 글 복구 알림", () => {
	const notices = () =>
		transport.calls.flatMap((c) => (c.method === "createMessage" && c.content?.includes("처리합니다") ? [c] : []));

	test("놓친 피어 글이 스레드를 열면 그 스레드에 복구 알림을 올린다", async () => {
		const adapter = await start({ peerBots: [{ userId: PEER, name: "동료" }], recovery: recovery() });
		const post = message(PLAIN, "놓친 요청", { author: { id: PEER, bot: true } });
		transport.history.set(PLAIN, [post]);
		adapter.recover();
		await adapter.recoveryIdle();
		expect(peers).toHaveLength(1);
		expect(notices()).toHaveLength(1);
		expect(notices()[0]?.channelId).toBe(post.id);
	});

	test("상한에 걸려 버린 피어 글에는 복구 알림이 없다", async () => {
		const adapter = await start({
			core: { ...core(), onPeerInbound: () => ({ dropped: "peer_hop_cap" }) },
			peerBots: [{ userId: PEER, name: "동료" }],
			recovery: recovery(),
		});
		transport.history.set(PLAIN, [message(PLAIN, "놓친 요청", { author: { id: PEER, bot: true } })]);
		adapter.recover();
		await adapter.recoveryIdle();
		expect(notices()).toEqual([]);
	});
});

describe("DM으로 지정한 주입", () => {
	test("실제로는 서버 채널이면 거절하고 DM으로 기억하지 않는다", async () => {
		const adapter = await start();
		const input = { conversationId: PLAIN, kind: "dm", messageId: nextId(), text: "안녕" } as const;
		expect(await adapter.ingestOwner(input)).toBe("dropped");
		expect(inbound).toEqual([]);
		expect(logs.some((line) => line.includes("reason=not_a_dm"))).toBe(true);
		expect(channel.isDirect(PLAIN)).toBe(false);
		transport.setChannel({ id: "722222222222222223", type: 11, parentId: PLAIN, guildId: GUILD });
		expect(await channel.destination(PLAIN, "722222222222222223")).toEqual({ channelId: "722222222222222223" });
	});

	test("진짜 DM은 전처럼 DM 대화로 들어간다", async () => {
		const adapter = await start();
		const input = { conversationId: DM, kind: "dm", messageId: nextId(), text: "안녕" } as const;
		expect(await adapter.ingestOwner(input)).toBe("recorded");
		expect(inbound.map((m) => m.originKey)).toEqual([`discord/dm/${DM}`]);
		expect(channel.isDirect(DM)).toBe(true);
	});

	test("채널 조회가 잠깐 실패해도 전처럼 DM 대화로 들어간다", async () => {
		const adapter = await start();
		transport.failNext.getChannel = Array.from(
			{ length: 4 },
			() => new DiscordCallError("ambiguous", "discord_http_500", 500),
		);
		const input = { conversationId: DM, kind: "dm", messageId: nextId(), text: "안녕" } as const;
		expect(await adapter.ingestOwner(input)).toBe("recorded");
		expect(inbound.map((m) => m.originKey)).toEqual([`discord/dm/${DM}`]);
	});
});
