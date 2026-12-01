import { describe, expect, test } from "bun:test";
import {
	normalizeInbound,
	originKeyForMessage,
	parseThreadRef,
	TOP_LEVEL_TS,
	threadRefOf,
} from "../src/core/normalize";
import { chatOriginKey, parseChatOrigin } from "../src/core/origin-key";
import { BOT, OWNER } from "./helpers/bot-home";

const CH = "300000000000000001";
const TS = "1800000000000100";
const inbound = {
	userId: OWNER,
	botUserId: BOT,
	ownerUserId: OWNER,
	text: "요약해 줘",
	quoted: [] as string[],
	channel: CH,
	ts: TS,
	platform: "discord" as const,
};

describe("chat origin keys", () => {
	test("an id outside the platform grammar is refused: its key would never parse back, or read as another origin", () => {
		// `1/t/2` as a conversation id used to build `discord/ch/1/t/2`, the key of channel 1's thread 2.
		expect(() => chatOriginKey({ platform: "discord", kind: "ch", conversationId: "1/t/2" })).toThrow();
		expect(() => chatOriginKey({ platform: "discord", kind: "ch", conversationId: CH, threadId: "t/2" })).toThrow();
		expect(() => chatOriginKey({ platform: "web", kind: "dm", conversationId: "123" })).toThrow();
		expect(() => originKeyForMessage(CH, "channel", "1/t/2", undefined, "질문", "discord")).toThrow();
		expect(() => normalizeInbound({ ...inbound, channel: "1/t/2", channelType: "channel" })).toThrow();
	});

	test("an id inside the grammar still builds the key that parses back", () => {
		const ref = { platform: "discord" as const, kind: "ch" as const, conversationId: CH, threadId: "1001" };
		const key = chatOriginKey(ref);
		expect(key).toBe(`discord/ch/${CH}/t/1001`);
		expect(parseChatOrigin(key)).toEqual(ref);
	});
});

describe("thread refs", () => {
	test("a channel holding ':' is refused: the ref would read back as another channel and thread ts", () => {
		// `C:1` with `123` used to build `C:1:123`, which reads back as channel `C` with thread ts `1:123`.
		expect(() => threadRefOf("C:1", "123")).toThrow();
		expect(() => threadRefOf("", "123")).toThrow();
		expect(() => threadRefOf(CH, "")).toThrow();
	});

	test("a thread ts holding ':' and the top-level marker read back unchanged", () => {
		expect(parseThreadRef(threadRefOf(CH, "2:3"))).toEqual({ channel: CH, threadTs: "2:3" });
		const top = threadRefOf(CH, TOP_LEVEL_TS);
		expect(top).toBe(`${CH}:-`);
		expect(parseThreadRef(top)).toEqual({ channel: CH, threadTs: TOP_LEVEL_TS });
	});

	test("an empty threadTs is a root for the thread ref too, as it already is for the origin key", () => {
		const r = normalizeInbound({ ...inbound, channelType: "channel", threadTs: "" });
		expect(r.accept && r.inbound).toMatchObject({
			originKey: `discord/ch/${CH}/t/${TS}`,
			threadRef: `${CH}:${TS}`,
		});
	});
});
