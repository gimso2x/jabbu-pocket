// Regressions of the QA sweep over the Discord path: Slack link tokens on their way to Discord, an owner edit that
// arrived during a downtime, attachment paths and redirect hops, a split peer answer cut by a backfill page, and the
// gateway's heartbeat interval.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectInboundNotes, downloadFile } from "../src/channel/attachments";
import { snowflakeAt } from "../src/channel/discord-ids";
import type { CoreSink, DeliverySource, InboundMessage, PeerInboundMessage } from "../src/channel/types";
import { DiscordAdapter } from "../src/discord/adapter";
import type { DiscordAdapterOptions } from "../src/discord/adapter-options";
import { snowflakeTime } from "../src/discord/backfill";
import { DiscordChannel } from "../src/discord/channel";
import { mrkdwnToDiscord } from "../src/discord/format";
import type { DiscordMessageEvent } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

describe("Slack link tokens to Discord", () => {
	test("a label with brackets or parentheses becomes the link text", () => {
		expect(mrkdwnToDiscord("see <https://x.test|a [b] c>")).toBe("see [a [b] c](https://x.test)");
		expect(mrkdwnToDiscord("<https://x.test|f(x) [note]>")).toBe("[f(x) [note]](https://x.test)");
	});

	test("a label carrying `](` stays a raw token: the link target could move into the label", () => {
		const raw = "<https://good.example|click](https://evil.example) [x]>";
		expect(mrkdwnToDiscord(raw)).toBe(raw);
	});

	test("a bare link whose URL holds a raw `>` is left as written: no URL is synthesized across the cut", () => {
		expect(mrkdwnToDiscord("<https://e.com/a>b>")).toBe("<https://e.com/a>b>");
		expect(mrkdwnToDiscord("<https://e.com/a>b|label>")).toBe("<https://e.com/a>b|label>");
	});

	test("a bare link followed by a space, punctuation or another token converts as before", () => {
		expect(mrkdwnToDiscord("<https://e.com/a> b>")).toBe("https://e.com/a b>");
		expect(mrkdwnToDiscord("<https://e.com/a>,<https://b.com/>")).toBe("https://e.com/a,https://b.com/");
	});
});

const OWNER = "100000000000000001";
const BOT = "500000000000000000";
const DM = "123456789012345678";
const noDeliveries: DeliverySource = { claimDue: () => [], confirm: () => {}, fail: () => {}, defer: () => {} };

/** A store-like core: the duplicate check, and an edit finding its original's text. */
function core(inbound: InboundMessage[]): CoreSink {
	const seen = new Set<string>();
	return {
		onInbound: (message) => {
			if (seen.has(message.platformMessageId)) return { duplicate: true };
			seen.add(message.platformMessageId);
			inbound.push(message);
			return undefined;
		},
		onCommand: () => undefined,
		onAction: () => {},
		hasInbound: (id) => inbound.some((m) => m.platformMessageId === id),
		inboundText: (id) => inbound.find((m) => m.platformMessageId === id)?.text,
	};
}

/** The adapter over one channel (a DM by default), its backfill reading `transport.history` after the cursor. */
async function boot(
	transport: FakeDiscordTransport,
	inbound: InboundMessage[],
	cursors: Map<string, string>,
	mediaRoot?: string,
	extra: {
		adapter?: Partial<DiscordAdapterOptions>;
		target?: { channelId: string; dm?: boolean };
		logs?: string[];
	} = {},
) {
	const made = new DiscordAdapter({
		channel: new DiscordChannel(transport, { ownerUserId: OWNER }),
		core: core(inbound),
		deliveries: noDeliveries,
		ownerUserId: OWNER,
		clock: { now: () => 1_800_000_000_000 },
		log: createLogger({ sink: (line) => extra.logs?.push(line), clock: { now: () => 0 }, redact }),
		mediaRoot,
		recovery: {
			cursors: {
				getCursor: (key) => cursors.get(key),
				setCursor: (key, value) => void cursors.set(key, value),
				deleteCursor: (key) => void cursors.delete(key),
			},
			targets: () => [extra.target ?? { channelId: DM, dm: true }],
		},
		...extra.adapter,
	});
	await made.start();
	return made;
}

describe("an owner edit that arrived during a downtime", () => {
	const ORIGINAL = "100000000000000001";
	const MARKER = "[오너가 앞 글을 고쳤다 — 이미 답했다면 바뀐 부분만 반영한다]";

	const row = (content: string, editedAt?: string): DiscordMessageEvent => ({
		id: ORIGINAL,
		channel_id: DM,
		author: { id: OWNER },
		content,
		type: 0,
		...(editedAt === undefined ? {} : { edited_timestamp: editedAt }),
	});
	const editedAt = (afterMs: number) => new Date(snowflakeTime(ORIGINAL) + afterMs).toISOString();

	/** Records `history` as the channel's rows behind the watermark and runs one recovery pass. */
	async function recover(transport: FakeDiscordTransport, inbound: InboundMessage[], history: DiscordMessageEvent[]) {
		const cursors = new Map<string, string>([[`dc:${DM}`, snowflakeAt(snowflakeTime(ORIGINAL) - 1000)]]);
		const adapter = await boot(transport, inbound, cursors);
		transport.history.set(DM, history);
		adapter.recover();
		await adapter.recoveryIdle();
		expect(cursors.get(`dc:${DM}`)).toBe(ORIGINAL);
	}

	test("the backfill takes it as an edit of the recorded original, under the original's keys", async () => {
		const inbound: InboundMessage[] = [];
		const transport = new FakeDiscordTransport({ botUserId: BOT });
		const cursors = new Map<string, string>();
		const adapter = await boot(transport, inbound, cursors);
		await transport.emitMessage(row("old text"));
		expect(inbound.map((m) => m.text)).toEqual(["old text"]);
		// The cursor stayed behind the live message; the history row carries the edit made while the bot was down.
		cursors.set(`dc:${DM}`, snowflakeAt(snowflakeTime(ORIGINAL) - 1000));
		transport.history.set(DM, [row("new text", editedAt(60_000))]);
		adapter.recover();
		await adapter.recoveryIdle();
		const edit = `${DM}:${ORIGINAL}#edit:${editedAt(60_000)}`;
		expect(inbound.map((m) => [m.platformMessageId, m.text])).toEqual([
			[`${DM}:${ORIGINAL}`, "old text"],
			[edit, `${MARKER}\nnew text`],
		]);
		expect(inbound[1]?.threadRef).toBe(inbound[0]?.threadRef);
		expect(inbound[1]?.originKey).toBe(inbound[0]?.originKey);
	});

	test("an edit later than the window is not taken: the row is the recorded original once more", async () => {
		const inbound: InboundMessage[] = [];
		const transport = new FakeDiscordTransport({ botUserId: BOT });
		const cursors = new Map<string, string>();
		const adapter = await boot(transport, inbound, cursors);
		await transport.emitMessage(row("old text"));
		cursors.set(`dc:${DM}`, snowflakeAt(snowflakeTime(ORIGINAL) - 1000));
		transport.history.set(DM, [row("too late", editedAt(30 * 60_000 + 1))]);
		adapter.recover();
		await adapter.recoveryIdle();
		expect(inbound.map((m) => m.text)).toEqual(["old text"]);
	});

	test("an edit into a command is not taken, as on the live path", async () => {
		const inbound: InboundMessage[] = [];
		const transport = new FakeDiscordTransport({ botUserId: BOT });
		const cursors = new Map<string, string>();
		const adapter = await boot(transport, inbound, cursors);
		await transport.emitMessage(row("old text"));
		cursors.set(`dc:${DM}`, snowflakeAt(snowflakeTime(ORIGINAL) - 1000));
		transport.history.set(DM, [row("!model", editedAt(60_000))]);
		adapter.recover();
		await adapter.recoveryIdle();
		expect(inbound.map((m) => m.text)).toEqual(["old text"]);
	});

	test("a row the bot never recorded is taken once as the message itself, edited text included", async () => {
		const inbound: InboundMessage[] = [];
		const transport = new FakeDiscordTransport({ botUserId: BOT });
		await recover(transport, inbound, [row("edited while down", editedAt(60_000))]);
		expect(inbound.map((m) => [m.platformMessageId, m.text])).toEqual([[`${DM}:${ORIGINAL}`, "edited while down"]]);
	});
});

describe("inbound attachment paths", () => {
	const FILE = "https://cdn.discordapp.com/attachments/1/2/note.txt";
	const withFile = (id: string): DiscordMessageEvent => ({
		id,
		channel_id: DM,
		author: { id: OWNER },
		content: "look",
		type: 0,
		attachments: [{ id: "a1", filename: "note.txt", size: 4, url: FILE, content_type: "text/plain" }],
	});

	/** The adapter over the DM channel, saving attachments under `mediaRoot`; its one inbound's text. */
	async function takenAs(mediaRoot: string, event: DiscordMessageEvent): Promise<string> {
		const inbound: InboundMessage[] = [];
		const transport = new FakeDiscordTransport({ botUserId: BOT });
		transport.setChannel({ id: DM, type: 1 });
		transport.downloads.set(FILE, new TextEncoder().encode("note"));
		await boot(transport, inbound, new Map(), mediaRoot);
		await transport.emitMessage(event);
		return inbound[0]?.text ?? "";
	}

	test("a message id Discord never mints names a hashed directory under the media root, never a path out of it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-qaaf-attach-"));
		try {
			const mediaRoot = join(dir, "media");
			const text = await takenAs(mediaRoot, withFile("../.."));
			const path = /\[첨부: (.*?) \(/.exec(text)?.[1];
			expect(path).toMatch(/^\/.*\/media\/inbound\/[0-9a-f]{16}\/doc_[0-9a-f]{12}\.txt$/);
			expect(existsSync(path ?? "")).toBe(true);
			expect(readdirSync(dir)).toEqual(["media"]);
			expect(readdirSync(join(mediaRoot, "inbound"))).toHaveLength(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a snowflake id names its own directory, as before", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-qaaf-attach-"));
		try {
			const mediaRoot = join(dir, "media");
			const text = await takenAs(mediaRoot, withFile("100000000000000001"));
			expect(text).toMatch(/\[첨부: \/.*\/media\/inbound\/100000000000000001\/doc_[0-9a-f]{12}\.txt \(text\/plain\)\]/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a message directory that leaves the media root is refused before any file is saved", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-qaaf-attach-"));
		try {
			const mediaRoot = join(dir, "media");
			const saved: number[] = [];
			const notes = await collectInboundNotes({
				mediaRoot,
				dir: (root) => join(root, "inbound", "..", "..", ".."),
				files: [1, 2],
				saveOne: (file) => {
					saved.push(file);
					return "saved";
				},
			});
			expect(notes).toEqual(["[첨부 실패: 2개 — 메시지 디렉터리가 미디어 루트 밖입니다]"]);
			expect(saved).toEqual([]);
			expect(readdirSync(dir)).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("downloadFile redirect hops", () => {
	// An allowlist that judges the host only: the download itself must hold every hop to https.
	const hostOnly = (url: URL) => url.hostname === "cdn.example.com";

	for (const [scheme, location] of [
		["http", "http://cdn.example.com/f"],
		["file", "file:///etc/passwd"],
		["data", "data:text/plain,hi"],
	]) {
		test(`a redirect to ${scheme}: is refused before the second request`, async () => {
			const dir = mkdtempSync(join(tmpdir(), "jabbu-qaaf-hop-"));
			try {
				const seen: string[] = [];
				const fetchImpl = (async (input: string | URL | Request) => {
					const url = String(input);
					seen.push(url);
					return new Response(null, { status: 302, headers: { location } });
				}) as typeof fetch;
				const result = await downloadFile({
					url: "https://cdn.example.com/f",
					destPath: join(dir, "x"),
					maxBytes: 1024,
					hostAllowed: hostOnly,
					fetchImpl,
				});
				expect(result).toEqual({ ok: false, error: "redirect_not_https" });
				expect(seen).toEqual(["https://cdn.example.com/f"]);
				expect(readdirSync(dir)).toEqual([]);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}
});

describe("a split peer answer cut by a full backfill page", () => {
	const GUILD = "900000000000000000";
	const CH = "111111111111111111";
	const PEER = "600000000000000000";
	let seq = 0n;
	const peerPost = (content: string): DiscordMessageEvent => {
		seq += 1n;
		return {
			id: String(700_000_000_000_000_000n + seq),
			channel_id: CH,
			guild_id: GUILD,
			author: { id: PEER, bot: true },
			content,
			type: 0,
		};
	};

	/** One recovery pass over `history` on a server channel, the cursor sitting before it; what the peers received. */
	async function recover(history: DiscordMessageEvent[]) {
		const transport = new FakeDiscordTransport({ botUserId: BOT });
		transport.setChannel({ id: CH, type: 0, guildId: GUILD });
		transport.history.set(CH, history);
		const peers: PeerInboundMessage[] = [];
		const logs: string[] = [];
		const cursors = new Map<string, string>([[`dc:${CH}`, "1"]]);
		const made = await boot(transport, [], cursors, undefined, {
			target: { channelId: CH, dm: false },
			logs,
			adapter: {
				peerBots: [{ userId: PEER, name: "떡" }],
				core: {
					...core([]),
					onPeerInbound: (message) => {
						peers.push(message);
						return {};
					},
					onPeerSeen: () => {},
				},
			},
		});
		made.recover();
		await made.recoveryIdle();
		return { peers, logs, cursors };
	}

	test("the parts that open the next page join the one peer answer; none is dropped as unmentioned", async () => {
		const head = peerPost(`<@${BOT}> 긴 답`);
		const parts = Array.from({ length: 101 }, (_, i) => peerPost(`조각 ${i}`));
		const { peers, logs, cursors } = await recover([head, ...parts]);
		expect(peers.map((p) => p.platformMessageId)).toEqual([`${CH}:${head.id}`]);
		const text = peers[0]?.text ?? "";
		expect(text).toContain("조각 98");
		expect(text).toContain("조각 100");
		expect(logs.some((line) => line.includes("reason=peer_not_mentioned"))).toBe(false);
		expect(cursors.get(`dc:${CH}`)).toBe(parts[100]?.id);
	});

	test("a full page that is one peer answer and nothing after it is taken once, as before", async () => {
		const head = peerPost(`<@${BOT}> 긴 답`);
		const parts = Array.from({ length: 99 }, (_, i) => peerPost(`조각 ${i}`));
		const { peers, logs, cursors } = await recover([head, ...parts]);
		expect(peers.map((p) => p.platformMessageId)).toEqual([`${CH}:${head.id}`]);
		expect(peers[0]?.text ?? "").toContain("조각 98");
		expect(logs.some((line) => line.includes("reason=peer_not_mentioned"))).toBe(false);
		expect(cursors.get(`dc:${CH}`)).toBe(parts[98]?.id);
	});
});
