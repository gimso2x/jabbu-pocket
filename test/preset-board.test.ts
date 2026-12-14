// The channel preset card: the text it shows (`presetBoardText`), which channel an origin's card belongs to, and the
// refresh that keeps one message per channel current (edit on change, post when the card is gone). The `!preset` hook
// and `jabbu_set_preset` are pinned here where they reach the refresh.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { DiscordCallError } from "../src/channel/discord-errors";
import type { ChannelRegistry } from "../src/channel/registry";
import type { PresetConfig } from "../src/config-presets";
import type { MailboxHost } from "../src/core/mailbox-types";
import { openBotStore } from "../src/core/origin";
import {
	boardChannelOf,
	PRESET_BOARD_CURSOR_PREFIX,
	PRESET_BOARD_PIN_LINE,
	presetBoardCursorKey,
	presetBoardText,
} from "../src/core/preset-board";
import { presetCommand, presetCursorKey } from "../src/core/presets";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { refreshPresetBoard } from "../src/daemon/daemon-preset-board";
import { buildPresetTool } from "../src/daemon/daemon-preset-tool";
import { DiscordChannel } from "../src/discord/channel";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { OWNER } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();
const clock = { now: () => 1_000_000 };
const CHANNEL = "discord/ch/300000000000000001";
const THREAD = `${CHANNEL}/t/400000000000000001`;

const PRESETS: Record<string, PresetConfig> = {
	claude: { label: "Opus + WSL", model: "anthropic/claude-opus-5-5", thinking: "high" },
	deep: { model: "deepseek/deepseek-v4", thinking: "low" },
};

let dir: string;
let store: Store;
let transport: FakeDiscordTransport;
let channels: ChannelRegistry;
let lines: string[];

const open = (): void => {
	dir = tempDir("jabbu-preset-board-");
	store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
	transport = new FakeDiscordTransport();
	channels = registryOf(new DiscordChannel(transport, { ownerUserId: OWNER }));
	lines = [];
};

beforeEach(() => {
	open();
});

afterEach(() => {
	store.close();
});

const ctxOf = (presets: Record<string, PresetConfig> | undefined): DaemonContext =>
	({
		options: { config: { presets } },
		store,
		channels,
		log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
		router: {
			mailbox: () => ({ stopWhenIdle: async () => {} }),
		},
	}) as unknown as DaemonContext;

const posted = (): string[] =>
	transport.calls.flatMap((call) => (call.method === "createMessage" ? [call.content ?? ""] : []));
const edited = (): string[] =>
	transport.calls.flatMap((call) => (call.method === "editMessage" ? [call.content ?? ""] : []));
const pinned = (): Array<{ channelId: string; messageId: string }> =>
	transport.calls.flatMap((call) =>
		call.method === "pinMessage" ? [{ channelId: call.channelId, messageId: call.messageId }] : [],
	);

describe("boardChannelOf", () => {
	test("a thread's card is its parent channel's; a monitor owns none", () => {
		expect(boardChannelOf(CHANNEL)).toEqual({ conversationId: "300000000000000001", originKey: CHANNEL });
		expect(boardChannelOf(THREAD)).toEqual({ conversationId: "300000000000000001", originKey: CHANNEL });
		expect(boardChannelOf("monitor:morning")).toBeUndefined();
		expect(presetBoardCursorKey("300000000000000001")).toBe(`${PRESET_BOARD_CURSOR_PREFIX}300000000000000001`);
	});
});

describe("presetBoardText", () => {
	test("no configured preset means no card", () => {
		expect(presetBoardText(undefined, store, { conversationId: "1", originKey: CHANNEL })).toBeUndefined();
		expect(presetBoardText({}, store, { conversationId: "1", originKey: CHANNEL })).toBeUndefined();
	});

	test("shows the preset in force with its settings, the list marked, and the thread note", () => {
		store.setCursor(presetCursorKey(CHANNEL), "claude");
		const text = presetBoardText(PRESETS, store, { conversationId: "300000000000000001", originKey: CHANNEL }) ?? "";
		expect(text).toContain("현재 프리셋: claude (Opus + WSL) — anthropic/claude-opus-5-5 · thinking high");
		expect(text).toContain("1. claude (Opus + WSL) — anthropic/claude-opus-5-5 · thinking high ◀");
		expect(text).toContain("2. deep — deepseek/deepseek-v4 · thinking low");
		expect(text).toContain("바꾸기:");
		expect(text).toContain("스레드에서 따로 바꾼 프리셋은 그 스레드에서 `!preset`으로 확인합니다.");
		expect(text).not.toContain("📌");
	});

	test("with no preset selected it says so, and still lists them without a mark", () => {
		const text = presetBoardText(PRESETS, store, { conversationId: "300000000000000001", originKey: CHANNEL }) ?? "";
		expect(text).toContain("현재 프리셋: 없음 (config 기본 설정)");
		expect(text).not.toContain("◀");
	});

	test("a thread's card reads the channel's preset it inherits", () => {
		store.setCursor(presetCursorKey(CHANNEL), "deep");
		store.setCursor(presetCursorKey(THREAD), "claude");
		const channel = boardChannelOf(THREAD);
		if (channel === undefined) throw new Error("no channel for the thread origin");
		const text = presetBoardText(PRESETS, store, channel) ?? "";
		expect(text).toContain("현재 프리셋: deep — deepseek/deepseek-v4 · thinking low");
		expect(text).toContain("deepseek/deepseek-v4 · thinking low ◀");
	});
});

describe("refreshPresetBoard", () => {
	test("posts one card and remembers it, then edits the same message", async () => {
		store.setCursor(presetCursorKey(CHANNEL), "claude");
		await refreshPresetBoard(ctxOf(PRESETS), CHANNEL);
		expect(posted()).toHaveLength(1);
		expect(posted()[0] ?? "").toContain("현재 프리셋: claude (Opus + WSL)");
		expect(posted()[0] ?? "").not.toContain(PRESET_BOARD_PIN_LINE);
		const cursor = store.getCursor(presetBoardCursorKey("300000000000000001"));
		expect(cursor).toBeDefined();
		expect(pinned()).toEqual([{ channelId: "300000000000000001", messageId: cursor ?? "" }]);

		store.setCursor(presetCursorKey(CHANNEL), "deep");
		await refreshPresetBoard(ctxOf(PRESETS), THREAD);
		expect(posted()).toHaveLength(1);
		expect(edited()).toHaveLength(1);
		expect(edited()[0] ?? "").toContain("현재 프리셋: deep — deepseek/deepseek-v4 · thinking low");
		expect(edited()[0] ?? "").not.toContain("📌");
		expect(pinned()).toHaveLength(1); // an edit never pins again
		expect(store.getCursor(presetBoardCursorKey("300000000000000001"))).toBe(cursor);
	});

	test("a card Discord refuses to edit for good is forgotten and posted again", async () => {
		await refreshPresetBoard(ctxOf(PRESETS), CHANNEL);
		const first = store.getCursor(presetBoardCursorKey("300000000000000001")) ?? "";
		transport.failNext.editMessage = [new DiscordCallError("definitive", "unknown message", 404, 10008)];
		await refreshPresetBoard(ctxOf(PRESETS), CHANNEL);
		expect(posted()).toHaveLength(2);
		const second = store.getCursor(presetBoardCursorKey("300000000000000001"));
		expect(second).not.toBe(first);
		expect(posted()[1] ?? "").not.toContain(PRESET_BOARD_PIN_LINE);
		expect(pinned()).toHaveLength(2);
	});

	test("a pin Discord refuses warns and falls back to the manual-pin line", async () => {
		transport.failNext.pinMessage = [new DiscordCallError("definitive", "missing permissions", 403, 50013)];
		await refreshPresetBoard(ctxOf(PRESETS), CHANNEL);
		expect(posted()).toHaveLength(1);
		expect(posted()[0] ?? "").not.toContain(PRESET_BOARD_PIN_LINE);
		expect(pinned()).toHaveLength(1);
		expect(edited()[0] ?? "").toContain(PRESET_BOARD_PIN_LINE);
		expect(lines.some((line) => line.includes("preset_board_pin_failed"))).toBe(true);
		expect(store.getCursor(presetBoardCursorKey("300000000000000001"))).toBeDefined();
	});

	test("a port that cannot pin posts the manual-pin line itself", async () => {
		const inner = new DiscordChannel(transport, { ownerUserId: OWNER });
		// A platform without `pin`: the card has to ask for the manual pin instead.
		channels = registryOf({
			platform: inner.platform,
			post: (target, msg) => inner.post(target, msg),
			edit: (ref, msg) => inner.edit(ref, msg),
			react: (ref, name, on) => inner.react(ref, name, on),
			uploadFile: (target, file) => inner.uploadFile(target, file),
			permalink: (ref) => inner.permalink(ref),
			mentionUser: (userId) => inner.mentionUser(userId),
		});
		await refreshPresetBoard(ctxOf(PRESETS), CHANNEL);
		expect(posted()).toHaveLength(1);
		expect(posted()[0] ?? "").toContain(PRESET_BOARD_PIN_LINE);
		expect(pinned()).toHaveLength(0);
	});

	test("a transient edit failure keeps the card and its id, and only warns", async () => {
		await refreshPresetBoard(ctxOf(PRESETS), CHANNEL);
		const first = store.getCursor(presetBoardCursorKey("300000000000000001")) ?? "";
		transport.failNext.editMessage = [new DiscordCallError("ambiguous", "timeout")];
		await refreshPresetBoard(ctxOf(PRESETS), CHANNEL);
		expect(posted()).toHaveLength(1);
		expect(edited()).toHaveLength(1);
		expect(store.getCursor(presetBoardCursorKey("300000000000000001"))).toBe(first);
		expect(lines.some((line) => line.includes("preset_board_edit_failed"))).toBe(true);
	});

	test("two quick refreshes share the one card instead of posting twice", async () => {
		await Promise.all([refreshPresetBoard(ctxOf(PRESETS), CHANNEL), refreshPresetBoard(ctxOf(PRESETS), CHANNEL)]);
		expect(posted()).toHaveLength(1);
		expect(edited()).toHaveLength(1);
	});

	test("no preset, no chat origin, or no route reaches nothing", async () => {
		await refreshPresetBoard(ctxOf(undefined), CHANNEL);
		await refreshPresetBoard(ctxOf(PRESETS), "monitor:morning");
		await refreshPresetBoard(ctxOf(PRESETS), "web/ch/w_abcdefgh");
		expect(transport.calls.filter((call) => call.method !== "getChannel")).toHaveLength(0);
		expect(lines.some((line) => line.includes("preset_board_unroutable"))).toBe(true);
	});
});

describe("the !preset hook", () => {
	const hostOf = (applied: string[]): MailboxHost =>
		({
			deps: {
				originKey: CHANNEL,
				store,
				presets: () => PRESETS,
				log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
				onPresetApplied: (originKey: string) => {
					applied.push(originKey);
				},
			},
			stopDriver: async () => {},
		}) as unknown as MailboxHost;

	test("fires on a listing and on a switch, not on an unknown name", async () => {
		const applied: string[] = [];
		const host = hostOf(applied);
		await presetCommand(host, "");
		expect(applied).toEqual([CHANNEL]);
		await presetCommand(host, "claude");
		expect(applied).toEqual([CHANNEL, CHANNEL]);
		await presetCommand(host, "없는이름");
		expect(applied).toEqual([CHANNEL, CHANNEL]);
	});
});

describe("jabbu_set_preset keeps the card current", () => {
	test("a switch posts the card once and edits it on the next switch", async () => {
		const [tool] = buildPresetTool(ctxOf(PRESETS), CHANNEL);
		if (tool === undefined) throw new Error("no preset tool");
		const context = { signal: new AbortController().signal };
		await tool.execute({ preset: "claude" }, context);
		expect(posted()).toHaveLength(1);
		expect(posted()[0] ?? "").toContain("현재 프리셋: claude (Opus + WSL)");
		await tool.execute({ preset: "deep" }, context);
		expect(posted()).toHaveLength(1);
		expect(edited()).toHaveLength(1);
		expect(edited()[0] ?? "").toContain("현재 프리셋: deep");
	});
});
