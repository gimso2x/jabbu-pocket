// Discord cards: an OutboundMessage card (title/body/fields) and a ```card fence in
// an answer both go out as one embed, within Discord's embed limits; an invalid fence stays a code block.
import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { CoreSink, DeliveryItem, DeliverySource } from "../src/channel/types";
import { DiscordAdapter } from "../src/discord/adapter";
import * as discordCard from "../src/discord/card";
import { DiscordChannel, messageOf } from "../src/discord/channel";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { CARD_SKELETONS } from "../src/safety/floors-text";
import { type FakeDiscordCall, FakeDiscordTransport } from "./helpers/discord-fake-transport";

const OWNER = "100000000000000001";
const BOT = "500000000000000000";
const GUILD = "300000000000000001";
const CH = "111111111111111111";

const el = (type: string, props: Record<string, unknown> = {}, children: string[] = []) => ({ type, props, children });
const spec = (elements: Record<string, unknown>, root = "c"): string => JSON.stringify({ root, elements });
const fence = (json: string): string => `\`\`\`card\n${json}\n\`\`\``;
/** A bar chart card: the Chart renderers are still supported though the prompt no longer offers a skeleton. */
const BAR_CHART = JSON.stringify({
	root: "c",
	elements: {
		c: { type: "Card", props: { title: "일별 턴 수" }, children: ["g"] },
		g: {
			type: "Chart",
			props: {
				title: "일별 턴",
				chart: { type: "bar", categories: ["월", "화", "수"], series: [{ name: "턴", values: [3, 5, 4] }] },
			},
			children: [],
		},
	},
});

interface Embed {
	title?: string;
	description?: string;
	fields?: Array<{ name: string; value: string; inline?: boolean }>;
	image?: { url: string };
	color?: number;
}

type Create = Extract<FakeDiscordCall, { method: "createMessage" }>;

let transport: FakeDiscordTransport;
let channel: DiscordChannel;
let logs: string[];
let queue: DeliveryItem[];
let confirmed: number[];

const embedsOf = (call: { embeds?: readonly unknown[] | undefined } | undefined): Embed[] =>
	(call?.embeds ?? []) as Embed[];
const creates = (): Create[] => transport.calls.filter((c): c is Create => c.method === "createMessage");
const embedLength = (embed: Embed): number =>
	(embed.title ?? "").length +
	(embed.description ?? "").length +
	(embed.fields ?? []).reduce((sum, field) => sum + field.name.length + field.value.length, 0);

const source: DeliverySource = {
	claimDue: () => queue.splice(0),
	confirm: (id) => void confirmed.push(id),
	fail: () => {},
	defer: () => {},
};
const core: CoreSink = { onInbound: () => undefined, onCommand: () => undefined, onAction: () => {} };

async function deliver(body: string, buttons?: DeliveryItem["buttons"]): Promise<Create[]> {
	const adapter = new DiscordAdapter({
		channel,
		core,
		deliveries: source,
		ownerUserId: OWNER,
		clock: { now: () => 1_800_000_000_000 },
		log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact }),
	});
	await adapter.start();
	queue.push({
		deliveryId: 1,
		originKey: "monitor/x",
		threadRef: `${CH}:-`,
		body,
		redelivered: false,
		...(buttons === undefined ? {} : { buttons }),
	});
	expect(await adapter.pumpDeliveries()).toBe(1);
	expect(confirmed).toEqual([1]);
	return creates();
}

beforeEach(() => {
	transport = new FakeDiscordTransport({ botUserId: BOT });
	transport.setChannel({ id: CH, type: 0, guildId: GUILD });
	channel = new DiscordChannel(transport, { ownerUserId: OWNER });
	logs = [];
	queue = [];
	confirmed = [];
});

describe("OutboundMessage card → one embed", () => {
	test("title, body and fields become the embed; text is the content (the notification line)", async () => {
		await channel.post(
			{ conversationId: CH },
			{
				text: "🔐 승인 요청 알림",
				title: "🔐 승인 요청",
				body: "*force push* main",
				fields: [
					{ label: "작업", value: "git push -f" },
					{ label: "영향", value: "이력 덮어씀" },
				],
			},
		);
		const [post] = creates();
		expect(creates()).toHaveLength(1);
		expect(post?.content).toBe("🔐 승인 요청 알림");
		const embeds = embedsOf(post);
		expect(embeds).toHaveLength(1);
		expect(embeds[0]?.title).toBe("🔐 승인 요청");
		expect(embeds[0]?.description).toBe("**force push** main");
		expect(embeds[0]?.fields?.map((f) => [f.name, f.value])).toEqual([
			["작업", "git push -f"],
			["영향", "이력 덮어씀"],
		]);
	});

	test("buttons go with the embed in the same message", async () => {
		await channel.post(
			{ conversationId: CH },
			{
				text: "승인 요청",
				title: "승인 요청",
				body: "x",
				buttons: [
					{ label: "승인", actionId: "jabbu:approval:approve:C1:1", style: "primary" },
					{ label: "거부", actionId: "jabbu:approval:deny:C1:1", style: "danger" },
				],
			},
		);
		expect(creates()).toHaveLength(1);
		const [post] = creates();
		expect(embedsOf(post)).toHaveLength(1);
		expect(post?.components).toHaveLength(1);
	});

	test("an edit of a card sends the embed too", async () => {
		const ref = await channel.post({ conversationId: CH }, { text: "t", title: "제목", body: "본문", buttons: [] });
		await channel.edit(ref, { text: "t\n✅ 승인됨", title: "제목", body: "본문", buttons: [] });
		const edit = transport.calls.find((c) => c.method === "editMessage") as Extract<
			FakeDiscordCall,
			{ method: "editMessage" }
		>;
		expect(edit.content).toContain("✅ 승인됨");
		expect(embedsOf(edit)[0]?.title).toBe("제목");
		expect(edit.components).toEqual([]);
	});

	test("a card redrawn plain with buttons (an expired approval) drops the old embed", async () => {
		const ref = await channel.post({ conversationId: CH }, { text: "t", title: "제목", body: "본문", buttons: [] });
		await channel.edit(ref, { text: "⌛ 만료됨", buttons: [] });
		const edit = transport.calls.find((c) => c.method === "editMessage") as Extract<
			FakeDiscordCall,
			{ method: "editMessage" }
		>;
		expect(edit.embeds).toEqual([]);
		expect(edit.components).toEqual([]);
	});

	test("over-limit values are cut, never an error: title 256, description 4096, 25 fields of 256/1024", async () => {
		await channel.post(
			{ conversationId: CH },
			{
				text: "알림",
				title: "제".repeat(300),
				body: "본".repeat(5000),
				fields: Array.from({ length: 30 }, (_, i) => ({ label: `${i}${"이".repeat(300)}`, value: "값".repeat(2000) })),
			},
		);
		const embed = embedsOf(creates()[0])[0];
		expect(embed?.title?.length).toBe(256);
		expect(embed?.description?.length).toBe(4096);
		expect(embed?.fields?.length).toBeGreaterThan(0);
		for (const field of embed?.fields ?? []) {
			expect(field.name.length).toBeLessThanOrEqual(256);
			expect(field.value.length).toBeLessThanOrEqual(1024);
		}
		// The 6000-character total: the last fields give way.
		expect(embedLength(embed ?? {})).toBeLessThanOrEqual(6000);
		await channel.post(
			{ conversationId: CH },
			{ text: "알림", title: "t", fields: Array.from({ length: 30 }, (_, i) => ({ label: `${i}`, value: "v" })) },
		);
		expect(embedsOf(creates()[1])[0]?.fields).toHaveLength(25);
	});
});

describe("```card fence in an answer → embed", () => {
	test("a valid Fields card goes as its own message with one embed; the text around it stays text", async () => {
		const posts = await deliver(`앞 문장\n${fence(CARD_SKELETONS[0])}\n뒤 문장`);
		expect(posts.map((p) => embedsOf(p).length)).toEqual([0, 1, 0]);
		expect(posts[0]?.content).toBe("앞 문장");
		expect(posts[2]?.content).toBe("뒤 문장");
		const embed = embedsOf(posts[1])[0];
		expect(embed?.title).toBe("요약");
		expect(embed?.fields?.map((f) => [f.name, f.value])).toEqual([["성공", "12"]]);
		expect(posts.every((p) => !(p.content ?? "").includes("```card"))).toBe(true);
		expect(logs.some((line) => line.includes("card_spec_invalid"))).toBe(false);
	});

	test("a delivery's buttons go under its last message only", async () => {
		const posts = await deliver(`앞 문장\n${fence(CARD_SKELETONS[0])}\n${fence(CARD_SKELETONS[1])}`, [
			{ actionId: "monitor-refresh:m0123abcd", label: "🔄 새로고침" },
		]);
		expect(posts.length).toBeGreaterThanOrEqual(3);
		expect(posts.slice(0, -1).every((p) => p.components === undefined)).toBe(true);
		expect(posts.at(-1)?.components).toEqual([
			{ type: 1, components: [{ type: 2, style: 2, label: "🔄 새로고침", custom_id: "monitor-refresh:m0123abcd" }] },
		]);
	});

	test("tone: a card without one is the same embed as before; danger colours it 0xE01E5A; an unknown one is ignored", async () => {
		const decision = (props: Record<string, unknown>) =>
			fence(
				spec({
					c: el("Card", { title: "요약", ...props }, ["f"]),
					f: el("Fields", {}, ["a", "b"]),
					a: el("Field", { label: "성공", value: "12" }),
					b: el("Field", { label: "실패", value: "1" }),
				}),
			);
		const before = {
			title: "요약",
			fields: [
				{ name: "성공", value: "12", inline: true },
				{ name: "실패", value: "1", inline: true },
			],
		};
		const posts = await deliver([decision({}), decision({ tone: "danger" }), decision({ tone: "purple" })].join("\n"));
		expect(posts.map((p) => embedsOf(p))).toEqual([[before], [{ ...before, color: 0xe01e5a }], [before]]);
		expect(logs.some((line) => line.includes("card_spec_invalid"))).toBe(false);
	});

	test("a card with only a tone still has nothing to show and stays a code block", async () => {
		const posts = await deliver(`설명\n${fence(spec({ c: el("Card", { tone: "ok" }, ["d"]), d: el("Divider") }))}`);
		expect(posts.flatMap((p) => embedsOf(p))).toHaveLength(0);
		expect(logs.some((line) => line.includes("card_spec_invalid"))).toBe(true);
	});

	test("Table becomes mobile stacked Markdown and Chart stays an ASCII code block", async () => {
		const wide = spec({
			c: el("Card", { title: "비교" }, ["t"]),
			t: el("Table", {
				headers: ["항목", "잡부포켓", "SA", "카탈리", "가재웨이"],
				rows: [["유휴 RSS", "101~158MB", "미실측", "13~18MiB", "미실측"]],
			}),
		});
		const posts = await deliver(`${fence(CARD_SKELETONS[1])}\n${fence(BAR_CHART)}\n${fence(wide)}`);
		const embeds = posts.flatMap((p) => embedsOf(p));
		expect(embeds).toHaveLength(3);
		const [table, chart, wideEmbed] = embeds;
		expect(table?.title).toBe("도구별 호출");
		expect(table?.description).toBe("**도구**: bash\n- 횟수: 10");
		expect(chart?.description).toContain("```");
		expect(chart?.description).toContain("일별 턴");
		expect(wideEmbed?.description).toBe(
			"**항목**: 유휴 RSS\n- 잡부포켓: 101~158MB\n- SA: 미실측\n- 카탈리: 13~18MiB\n- 가재웨이: 미실측",
		);
		expect(wideEmbed?.description).not.toContain(" | ");
	});

	test("an invalid card stays a code block and logs card_spec_invalid", async () => {
		const posts = await deliver(`설명\n${fence('{"root":"c","elements":{')}`);
		expect(posts.flatMap((p) => embedsOf(p))).toHaveLength(0);
		expect(posts.map((p) => p.content ?? "").join("\n")).toContain("```card");
		expect(logs.some((line) => line.includes("card_spec_invalid"))).toBe(true);
	});

	test("a chart with a repeated category stays a code block instead of an ASCII table with wrong values (#83)", async () => {
		const dup = spec({
			c: el("Card", { title: "추이" }, ["g"]),
			g: el("Chart", {
				title: "일별",
				chart: { type: "line", categories: ["A", "B", "A"], series: [{ name: "턴", values: [1, 2, 3] }] },
			}),
		});
		const posts = await deliver(`설명\n${fence(dup)}`);
		expect(posts.flatMap((p) => embedsOf(p))).toHaveLength(0);
		expect(posts.map((p) => p.content ?? "").join("\n")).toContain("```card");
		expect(logs.some((line) => line.includes("card_spec_invalid"))).toBe(true);
	});

	test("a valid card with nothing to show stays a code block instead of an empty message", async () => {
		const posts = await deliver(`설명\n${fence(spec({ c: el("Card", {}, ["d"]), d: el("Divider") }))}`);
		expect(posts.flatMap((p) => embedsOf(p))).toHaveLength(0);
		expect(posts.map((p) => p.content ?? "").join("\n")).toContain("```card");
		expect(logs.some((line) => line.includes("card_spec_invalid"))).toBe(true);
	});

	test("a __proto__ element id is refused: the card stays a code block and the answer is still posted", async () => {
		const json = `{"root":"c","elements":{"c":{"type":"Card","props":{"title":"오염"},"children":["__proto__"]},"__proto__":{"type":"Table","props":{},"children":[]}}}`;
		const posts = await deliver(`답 시작\n${fence(json)}\n답 끝`);
		expect(posts.length).toBeGreaterThanOrEqual(1);
		expect(posts.flatMap((p) => embedsOf(p))).toHaveLength(0);
		const content = posts.map((p) => p.content ?? "").join("\n");
		expect(content).toContain("답 시작");
		expect(content).toContain("```card");
		expect(content).toContain("답 끝");
		expect(logs.some((line) => line.includes("card_spec_invalid"))).toBe(true);
	});

	test("a card whose embed rendering throws falls back to its code block; the answer is still posted", async () => {
		const spy = spyOn(discordCard, "cardToEmbed").mockImplementation(() => {
			throw new Error("render boom");
		});
		try {
			const posts = await deliver(`앞 문장\n${fence(CARD_SKELETONS[0])}\n뒤 문장`);
			expect(posts.length).toBeGreaterThanOrEqual(1);
			expect(posts.flatMap((p) => embedsOf(p))).toHaveLength(0);
			const content = posts.map((p) => p.content ?? "").join("\n");
			expect(content).toContain("앞 문장");
			expect(content).toContain("```card");
			expect(content).toContain("뒤 문장");
			expect(logs.some((line) => line.includes("card_spec_invalid"))).toBe(true);
		} finally {
			spy.mockRestore();
		}
	});

	test("at most three cards per answer: the fourth stays text", async () => {
		const posts = await deliver([1, 2, 3, 4].map(() => fence(CARD_SKELETONS[0])).join("\n"));
		expect(posts.flatMap((p) => embedsOf(p))).toHaveLength(3);
		expect(posts.map((p) => p.content ?? "").join("\n")).toContain("```card");
	});

	test("over-limit card values are cut and the card still goes as an embed", async () => {
		const fields = Array.from({ length: 30 }, (_, i) => `f${i}`);
		const elements: Record<string, unknown> = {
			c: el("Card", { title: "카".repeat(300) }, ["t", "fs"]),
			t: el("Text", { content: "글".repeat(5000) }),
			fs: el("Fields", {}, fields),
		};
		for (const id of fields)
			elements[id] = el("Field", { label: `${id}${"이".repeat(300)}`, value: "값".repeat(2000) });
		const posts = await deliver(fence(spec(elements)));
		const embeds = posts.flatMap((p) => embedsOf(p));
		expect(embeds).toHaveLength(1);
		const [embed] = embeds;
		expect(embed?.title?.length).toBeLessThanOrEqual(256);
		expect(embed?.description?.length).toBeLessThanOrEqual(4096);
		expect(embed?.fields?.length).toBeLessThanOrEqual(25);
		for (const field of embed?.fields ?? []) {
			expect(field.name.length).toBeLessThanOrEqual(256);
			expect(field.value.length).toBeLessThanOrEqual(1024);
		}
		expect(embedLength(embed ?? {})).toBeLessThanOrEqual(6000);
		expect(logs.some((line) => line.includes("card_spec_invalid"))).toBe(false);
	});
});

describe("cardToEmbed qa-i low", () => {
	test("a table cell holding ``` has its backtick run neutralized in stacked Markdown", () => {
		const card = {
			type: "card",
			children: [{ type: "table", headers: ["a", "b"], rows: [["```", "x"]] }],
		} as unknown as Parameters<typeof discordCard.cardToEmbed>[0];
		const description = discordCard.cardToEmbed(card).description ?? "";
		expect(description).not.toContain("```");
		expect(description).toContain("\u200b");
		expect(description).toContain("- b: x");
	});

	test("a chart holding ``` is wrapped in a longer fence so the code block stays whole", () => {
		const card = {
			type: "card",
			children: [
				{
					type: "chart",
					title: "```",
					chart: { type: "bar", categories: ["a"], series: [{ name: "b", data: [{ label: "a", value: 1 }] }] },
				},
			],
		} as unknown as Parameters<typeof discordCard.cardToEmbed>[0];
		const description = discordCard.cardToEmbed(card).description ?? "";
		expect(description).toMatch(/^````\n```\n[\s\S]*\n````$/);
	});
});

describe("fitEmbed description cut (qa-l #61)", () => {
	test("a backtick run longer than the limit, even indented, is cut plainly within 4096 instead of collapsing", () => {
		for (const description of ["`".repeat(5000), `   ${"`".repeat(4200)}`, `앞\n   ${"`".repeat(4200)}`]) {
			const fitted = discordCard.fitEmbed({ description }).description ?? "";
			expect(fitted.length).toBeLessThanOrEqual(4096);
			expect(fitted.length).toBeGreaterThan(2);
		}
	});
});

describe("r23 F5: fitEmbed and messageOf mark silent truncation with …", () => {
	test("an over-long title, description and field name/value end in … within their limits", () => {
		const fitted = discordCard.fitEmbed({
			title: "t".repeat(300),
			description: "d".repeat(5000),
			fields: [{ name: "n".repeat(300), value: "v".repeat(1500) }],
		});
		expect(fitted.title).toHaveLength(256);
		expect(fitted.title?.endsWith("…")).toBe(true);
		expect(fitted.description).toHaveLength(4096);
		expect(fitted.description?.endsWith("…")).toBe(true);
		expect(fitted.fields?.[0]?.name).toHaveLength(256);
		expect(fitted.fields?.[0]?.name.endsWith("…")).toBe(true);
		expect(fitted.fields?.[0]?.value).toHaveLength(1024);
		expect(fitted.fields?.[0]?.value.endsWith("…")).toBe(true);
	});

	test("exact-limit content is untouched, and messageOf content ends in … at 2000 chars", () => {
		const fitted = discordCard.fitEmbed({ title: "t".repeat(256), description: "d".repeat(4096) });
		expect(fitted.title).toBe("t".repeat(256));
		expect(fitted.description).toBe("d".repeat(4096));
		const card = messageOf({ text: "x".repeat(2500), body: "y".repeat(2500) });
		expect(card.content).toHaveLength(2000);
		expect(card.content.endsWith("…")).toBe(true);
		const plain = messageOf({ text: "p".repeat(2500) });
		expect(plain.content).toHaveLength(2000);
		expect(plain.content.endsWith("…")).toBe(true);
		expect(messageOf({ text: "p".repeat(2000) }).content).toBe("p".repeat(2000));
	});

	test("a fenced description cut at 4096 keeps its closing fence last, with … before it", () => {
		const fitted = discordCard.fitEmbed({ description: `\`\`\`\`\n${"x".repeat(5000)}\n\`\`\`\`` });
		expect(fitted.description?.length).toBeLessThanOrEqual(4096);
		expect(fitted.description?.endsWith("\n````")).toBe(true);
		expect(fitted.description).toContain("…");
	});
});

describe("r66 fresh-owner-code F1: fitEmbed closes a tilde fence a cut leaves open", () => {
	test("a description cut inside a ~~~ block ends with a closing ~~~ after …", () => {
		const fitted = discordCard.fitEmbed({ description: `~~~\n${"x".repeat(5000)}\n~~~\nafter` });
		expect(fitted.description?.length).toBeLessThanOrEqual(4096);
		expect(fitted.description?.endsWith("\n~~~")).toBe(true);
		expect(fitted.description).toContain("…");
		expect(fitted.description?.match(/~~~/g)).toHaveLength(2);
	});

	test("a ``` line inside the tilde fence is not mistaken for a fence of its own", () => {
		const fitted = discordCard.fitEmbed({ description: `~~~\ncode\n\`\`\`\n${"y".repeat(5000)}\n\`\`\`\n~~~\ntail` });
		expect(fitted.description?.length).toBeLessThanOrEqual(4096);
		expect(fitted.description?.match(/~~~/g)).toHaveLength(2);
		expect(fitted.description).not.toMatch(/\n```$/);
	});
});

describe("r26 F2: messageOf never cuts inside a markdown link or code span", () => {
	test("a link straddling the 2000 boundary is dropped whole, with … marking the cut", () => {
		const text = `${"x".repeat(1985)} [label here](https://example.com/some/path) tail`;
		const plain = messageOf({ text });
		expect(plain.content.length).toBeLessThanOrEqual(2000);
		expect(plain.content.endsWith("…")).toBe(true);
		expect(plain.content).not.toContain("https://example.com");
		expect(plain.content).toBe(`${"x".repeat(1985)} …`);
		// The card path cuts its plain-text content the same way.
		expect(messageOf({ text, body: "b" }).content).toBe(plain.content);
	});

	test("a code span straddling the boundary is dropped whole", () => {
		const plain = messageOf({ text: `${"x".repeat(1990)} \`code here\` tail` });
		expect(plain.content.endsWith("…")).toBe(true);
		expect(plain.content).not.toContain("`");
		expect(plain.content).toBe(`${"x".repeat(1990)} …`);
	});

	test("a link that ends before the boundary survives the cut", () => {
		const text = `${"x".repeat(1900)} [label](https://example.com) ${"y".repeat(100)}`;
		const plain = messageOf({ text });
		expect(plain.content).toHaveLength(2000);
		expect(plain.content.endsWith("…")).toBe(true);
		expect(plain.content).toContain("[label](https://example.com)");
	});
});

describe("second Image label (qa-q #22)", () => {
	test("an alt with brackets and a mention never becomes a link or a ping", () => {
		const card = {
			type: "card",
			children: [
				{ type: "image", url: "https://a.example/1.png", alt: "first" },
				{ type: "image", url: "https://a.example/2.png", alt: "x](https://evil) @everyone <@123>" },
				{ type: "image", url: "https://a.example/3.png", alt: "" },
			],
		} as unknown as Parameters<typeof discordCard.cardToEmbed>[0];
		const lines = (discordCard.cardToEmbed(card).description ?? "").split("\n");
		expect(lines[0]).toBe("[x\\](https://evil) @\u200beveryone <\u200b@123>](https://a.example/2.png)");
		expect(lines[1]).toBe("[image](https://a.example/3.png)");
	});
});

describe("Link element (qa-r #21)", () => {
	test("a label with brackets and mentions and a url with parentheses never break the link or ping", () => {
		const card = {
			type: "card",
			children: [{ type: "link", label: "a|b> <!here> @everyone x](https://evil)", url: "https://x.test/a)b c" }],
		} as unknown as Parameters<typeof discordCard.cardToEmbed>[0];
		const description = discordCard.cardToEmbed(card).description ?? "";
		expect(description).toBe("[a|b> <!here> @\u200beveryone x\\](https://evil)](https://x.test/a%29b%20c)");
	});
});
