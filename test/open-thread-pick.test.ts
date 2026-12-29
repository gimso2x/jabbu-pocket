import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { ChannelPort } from "../src/channel/port";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { buildOpenThreadTool } from "../src/daemon/daemon-thread-handoff";
import { openStore, type Store } from "../src/store/db";
import { CHANNEL as CH, makeHome, type TestHome } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";

const ORIGIN = `discord/ch/${CH}`;
const ref = (n: number): string => `${CH}:${800_000_000_000_000_000n + BigInt(n)}`;

// `jabbu_open_thread` run for real over a ledger whose rows are the running turn's.
describe("jabbu_open_thread with several messages in one turn", () => {
	let home: TestHome;
	let store: Store;
	let opened: string[];
	/** Thread of the message that started the running turn. */
	let starter: string;

	beforeEach(() => {
		home = makeHome("jabbu-open-thread-");
		store = openStore({ path: join(home.dir, "jabbu.db"), clock: { now: () => 1_000 }, redact: (text) => text });
		store.ensureOrigin(ORIGIN, join(home.dir, "sessions", "ch"));
		opened = [];
		starter = ref(1);
	});
	afterEach(() => {
		store.close();
		home.remove();
	});

	/** A row of the running turn. */
	function row(
		n: number,
		textRef: string,
		over: { id?: string; turn?: string; injected?: boolean; peerUserId?: string } = {},
	): void {
		const { id = ref(n), turn = `row:${ref(1)}`, ...rest } = over;
		store.recordInbound({ originKey: ORIGIN, platformMessageId: id, textRef, threadRef: ref(n), ...rest });
		store.claimDispatched(id, { opRef: turn, entryCursor: null });
	}

	function open(params: Record<string, unknown> = {}): Promise<string> {
		const unused = async () => {
			throw new Error("unused");
		};
		const port: ChannelPort = {
			platform: "discord",
			post: unused,
			edit: async () => undefined,
			react: async () => undefined,
			uploadFile: unused,
			permalink: async () => undefined,
			mentionUser: (userId) => `<@${userId}>`,
			openThread: async (message) => void opened.push(`${message.conversationId}:${message.messageId}`),
		};
		const ctx = {
			options: { config: { homeDir: home.dir, channels: { discord: { inlineReplyChannels: [CH] } } } },
			channels: registryOf(port),
			log: { info() {}, warn() {}, error() {} },
			store,
			router: { mailbox: () => ({ state: { threadRef: starter }, resumePending: async () => {} }) },
		} as unknown as DaemonContext;
		const [tool] = buildOpenThreadTool(ctx, ORIGIN);
		if (tool === undefined) throw new Error("jabbu_open_thread missing");
		return tool.execute({ title: "분석", ...params }, { signal: new AbortController().signal });
	}
	const refusal = async (params?: Record<string, unknown>): Promise<string> => {
		try {
			return `not refused: ${await open(params)}`;
		} catch (error) {
			return (error as Error).message;
		}
	};
	const handed = (n: number): string | undefined => store.getInbound(`${ref(n)}#handoff`)?.textRef;

	test("AC-1 no number: nothing opens and the messages are listed; a number opens that one with its own text", async () => {
		row(1, "글 A");
		row(2, "글 B");
		row(3, "글 C");
		const listed = await refusal();
		expect(listed).toContain("1. 글 A\n2. 글 B\n3. 글 C");
		expect(opened).toEqual([]);

		expect(await open({ message: 2 })).toContain("not handed off yet: message 1, 3");
		expect(opened).toEqual([ref(2)]);
		expect(handed(2)).toBe("글 B");
		// The numbers stay, so the next one is still 3.
		expect(await refusal()).toContain("2. 글 B (이미 넘김)\n3. 글 C");
		expect(await open({ message: 3 })).toContain("not handed off yet: message 1 ");
		expect(opened).toEqual([ref(2), ref(3)]);
		expect(handed(3)).toBe("글 C");
		expect(await open({ message: 1 })).toContain("stop work in this channel turn");
	});

	test("AC-1 a number outside the list is the same refusal", async () => {
		row(1, "글 A");
		row(2, "글 B");
		for (const message of [0, 3, 1.5, "둘"]) expect(await refusal({ message })).toContain("1. 글 A\n2. 글 B");
		expect(opened).toEqual([]);
	});

	test("AC-1 peer, injected and command rows are not messages to pick: the one owner message needs no number", async () => {
		row(1, "글 A");
		row(2, "피어 글", { peerUserId: "900000000000000001" });
		row(3, "주입 글", { injected: true });
		row(4, "!queue");
		row(5, "글자 명령", { id: `slash:${CH}:abc` });
		expect(await open()).toContain("stop work in this channel turn");
		expect(opened).toEqual([ref(1)]);
		expect(handed(1)).toBe("글 A");
	});

	test("AC-1 the corrected text goes, in the place of the original, without the marker of the channel session", async () => {
		row(1, "글 A");
		row(2, "글 B");
		row(1, "[오너가 앞 글을 고쳤다]\n고친 A\n둘째 줄", { id: `${ref(1)}#edit:2026-12-29T00:00:00Z` });
		expect(await refusal()).toContain("1. 고친 A 둘째 줄\n2. 글 B");
		await open({ message: 1 });
		expect(handed(1)).toBe("고친 A\n둘째 줄");
	});

	test("AC-1 `!followup` hands off its content and a file-only message is told by its file name", async () => {
		row(1, "!followup 이것도 봐줘");
		row(2, `[file]\n[첨부: ${home.dir}/media/shot.png (image/png)]`);
		const listed = await refusal();
		expect(listed).toContain("1. 이것도 봐줘\n2. [첨부 shot.png]");
		await open({ message: 1 });
		expect(handed(1)).toBe("이것도 봐줘");
		await open({ message: 2 });
		expect(handed(2)).toContain("media/shot.png (image/png)]");
	});

	test("AC-1 a turn the bot started keeps its message in the list, marked", async () => {
		row(1, "[자동 후속] 레인이 끝났다", { id: "lane:x:parent:done:1", injected: true });
		row(2, "글 B");
		expect(await refusal()).toContain("1. [자동 후속] 레인이 끝났다 (오너가 쓴 글 아님)\n2. 글 B");
		await open({ message: 2 });
		expect(opened).toEqual([ref(2)]);
	});

	test("AC-1 a turn resumed after a restart lists the messages of the cut turn, not the core's resume text", async () => {
		row(1, "글 A");
		row(2, "글 B");
		for (const n of [1, 2]) store.discard(ref(n));
		row(1, "[자동 이어가기] 이어서 끝내세요", { id: `cut-${ref(1)}`, turn: `row:cut-${ref(1)}` });
		expect(await refusal()).toContain("1. 글 A\n2. 글 B");
	});
});
