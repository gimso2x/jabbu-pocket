import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { saveInboundAttachment } from "../src/channel/attachments";
import { cardRuns, splitCards, tableToAscii, validateCard } from "../src/channel/card";
import { graphIssues } from "../src/channel/card-graph";
import { DiscordCallError } from "../src/channel/discord-errors";
import { fenceCloses, fenceOpen, findLinkSpans } from "../src/channel/fence";
import { type StatusEntry, type StatusPlatform, StatusTracker } from "../src/channel/status";
import { chunkText, inlineSpans, tableEndAt } from "../src/channel/text";
import type { CoreSink, DeliverySource, InboundMessage } from "../src/channel/types";
import type { TurnProgress } from "../src/core/mailbox";
import { originKeyForMessage } from "../src/core/normalize";
import { DiscordAdapter } from "../src/discord/adapter";
import { downloadDiscordAttachment } from "../src/discord/attachments";
import { DiscordBackfill, QUARANTINE_RETRY_MS } from "../src/discord/backfill";
import { DiscordChannel } from "../src/discord/channel";
import { escapeDiscordMarkdown, mrkdwnToDiscord, outsideCode, renderDiscordParts } from "../src/discord/format";
import { DiscordGateway, type GatewayTimers } from "../src/discord/gateway";
import { PeerParts } from "../src/discord/peer-posts";
import { DiscordSocketTransport } from "../src/discord/socket-transport";
import { renderStackedTables, stripTableHeaderMarkdown } from "../src/discord/table";
import type { DiscordAttachment, DiscordHandlers, DiscordMessageEvent } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { OWNER } from "./helpers/bot-home";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import {
	createDiscordRecoveryAdapter,
	openRecoveryStore,
	RECOVERY_BOT,
	RECOVERY_CH,
	RECOVERY_GUILD,
	RECOVERY_PEER,
} from "./helpers/discord-recovery";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

describe("qa-ab-discord-card", () => {
	const tempDirs: string[] = [];
	afterEach(() => {
		for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	describe("qa-ab Discord·백필·카드·서식·선택지 수정", () => {
		test("#9: renderStackedTables neutralizes ``` runs inside cells so Discord does not open a fence", () => {
			const body = "| col | code |\n|---|---|\n| a | ``` |";
			const [part] = renderDiscordParts(body, false);
			expect(part).toBe("**col**: a\n- code: ``\u200B`");
			expect(part).not.toContain("```");
		});

		test("#27: outsideCode preserves 3-backtick lines inside a 4-backtick fence and keeps inline spans untouched", () => {
			const input = "````\n```\n*bold* &lt;@U1&gt;\n```\n````\noutside *bold* and ``*kept*``";
			expect(mrkdwnToDiscord(input)).toBe("````\n```\n*bold* &lt;@U1&gt;\n```\n````\noutside **bold** and ``*kept*``");
			const bigUnclosed = "`x ".repeat(22_000);
			const t0 = performance.now();
			outsideCode(bigUnclosed, (s) => s);
			expect(performance.now() - t0).toBeLessThan(200);
		});

		test("#26: originKeyForMessage keeps channel root !home on the channel origin", () => {
			expect(originKeyForMessage("111", "channel", "900", undefined, "!home", "discord")).toBe("discord/ch/111");
			expect(originKeyForMessage("111", "channel", "900", undefined, "hello", "discord")).toBe("discord/ch/111/t/900");
		});

		test("#28: second mentioned peer post closes the earlier wait so unmentioned follow-up attaches to the latest mention", async () => {
			const log = createLogger({ sink: () => {}, clock: { now: () => 0 }, redact });
			const peerParts = new PeerParts(150);
			const first = peerParts.gather("ch:peer", "msg1");
			const second = peerParts.gather("ch:peer", "msg2");
			expect(
				peerParts.join(
					"ch:peer",
					{ id: "700000000000000003", channel_id: "ch", author: { id: "peer" }, content: "part2", type: 0 },
					log,
				),
			).toBe(true);
			expect(await first).toBe("msg1");
			expect(await second).toBe("msg2\npart2");
		});

		test("#29: backfill skips the 8s peer split-answer wait", async () => {
			const { dir, store } = openRecoveryStore(tempDirs, "jabbu-qa-ab-bf-peer-");
			const [BOT, PEER, CH, GUILD] = [RECOVERY_BOT, RECOVERY_PEER, RECOVERY_CH, RECOVERY_GUILD];
			const transport = new FakeDiscordTransport({ botUserId: BOT });
			transport.setChannel({ id: CH, type: 0, guildId: GUILD });
			store.ensureOrigin(`discord/ch/${CH}`, join(dir, "s1"));
			store.setCursor(`dc:${CH}`, "699999999999999999");
			transport.history.set(CH, [
				{
					id: "700000000000000010",
					channel_id: CH,
					guild_id: GUILD,
					author: { id: PEER, bot: true },
					content: `<@${BOT}> p1`,
					type: 0,
				},
				{
					id: "700000000000000011",
					channel_id: CH,
					guild_id: GUILD,
					author: { id: PEER, bot: true },
					content: `<@${BOT}> p2`,
					type: 0,
				},
			]);
			const recorded: string[] = [];
			const adapter = createDiscordRecoveryAdapter({
				dir,
				store,
				channel: new DiscordChannel(transport, { ownerUserId: OWNER, peerBots: [{ userId: PEER }] }),
				peerPartWaitMs: 8_000,
				discordConfig: { peerBots: [{ userId: PEER, name: "peer" }] },
				onPeerInbound: (m) => {
					recorded.push(m.platformMessageId);
					return {};
				},
			});
			await adapter.start();
			const t0 = performance.now();
			adapter.recover?.();
			await adapter.recoveryIdle?.();
			expect(performance.now() - t0).toBeLessThan(1_000);
			expect(recorded).toEqual([`${CH}:700000000000000010`, `${CH}:700000000000000011`]);
			await adapter.stop();
			store.close();
		});

		test("#11: backfill attempt count persists across restarts so definitive failures still dead-letter on pass 3", async () => {
			const { store } = openRecoveryStore(tempDirs, "jabbu-qa-ab-bf-dl-");
			const CH = "111111111111111111";
			store.setCursor(`dc:${CH}`, "99999999999999999");
			const log = createLogger({ sink: () => {}, clock: { now: () => 0 }, redact });
			const make = () =>
				new DiscordBackfill({
					transport: {
						listMessages: async () => [
							{ id: "100000000000000001", channel_id: CH, author: { id: OWNER }, content: "bad", type: 0 },
						],
					},
					cursors: store,
					log,
					now: () => Date.now(),
					targets: () => [{ channelId: CH, dm: true }],
					ready: async () => true,
					locate: async () => ({ dm: true }),
					ingest: async () => {
						throw new DiscordCallError("definitive", "bad_message");
					},
				});
			const bf1 = make();
			bf1.trigger();
			await bf1.waitForIdle();
			expect(store.getCursor(`bfa:dc:${CH}:100000000000000001`)).toBe("1");

			const bf2 = make();
			bf2.trigger();
			await bf2.waitForIdle();
			expect(store.getCursor(`bfa:dc:${CH}:100000000000000001`)).toBe("2");

			const bf3 = make();
			bf3.trigger();
			await bf3.waitForIdle();
			expect(store.getCursor(`bfa:dc:${CH}:100000000000000001`)).toBeUndefined();
			expect(store.getCursor(`dc:${CH}`)).toBe("100000000000000001");
			store.close();
		});

		test("#30: card graph rejects a shared child under a repeat via a nested plain parent", () => {
			const spec = {
				root: "c",
				elements: {
					c: { type: "Card", props: { title: "T" }, children: ["a", "b"] },
					a: { type: "Section", props: {}, children: ["x"], repeat: { statePath: "/items", key: "id" } },
					b: { type: "Section", props: {}, children: ["p"], repeat: { statePath: "/items", key: "id" } },
					p: { type: "Section", props: {}, children: ["x"] },
					x: { type: "Text", props: { content: "X" } },
				},
				state: { items: [{ id: "1" }] },
			};
			const res = validateCard(JSON.stringify(spec));
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.issues.some((i) => i.includes('"x"'))).toBe(true);
		});
	});
});

describe("qa-ac-channel-discord", () => {
	const tempDirs: string[] = [];
	afterEach(() => {
		for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	describe("qa-ac channel·discord 수정", () => {
		test("#11: 표 바로 뒤 탭·4칸 들여쓴 코드 줄은 표 행으로 흡수되지 않는다", () => {
			const md = ["| a | b |", "| --- | --- |", "| 1 | 2 |", "\t| tab | row |", "    | space | row |"].join("\n");
			const [part] = renderDiscordParts(md, false);
			expect(part).toContain("**a**: 1\n- b: 2");
			expect(part).toContain("\t| tab | row |");
			expect(part).toContain("    | space | row |");
		});

		test("#12: 표 셀에 500개 이상 백틱이 있어도 분할된 모든 파트의 코드 펜스가 정상으로 닫힌다", () => {
			const bigBackticks = "`".repeat(520);
			const rows = Array.from({ length: 45 }, (_, i) => `| ${i === 0 ? bigBackticks : `item-${i}`} | v-${i} |`);
			const md = ["| col1 | col2 |", "| --- | --- |", ...rows].join("\n");
			const parts = renderDiscordParts(md, false);
			expect(parts.length).toBeGreaterThan(1);
			for (const part of parts) {
				const fenceLines = part.split("\n").filter((line) => /^`{3,}$/.test(line));
				expect(fenceLines.length % 2).toBe(0);
			}
		});

		test("#13: splitCards가 닫힌·미닫힌 ```copy 펜스 수천 개를 선형 시간에 처리한다", () => {
			const closed = Array.from({ length: 5000 }, () => "```copy\nhello\n```").join("\n");
			const unclosed = Array.from({ length: 5000 }, () => "```copy\nhello").join("\n");
			const t0 = performance.now();
			expect(splitCards(closed)).toHaveLength(5000);
			expect(splitCards(unclosed)).toHaveLength(1);
			expect(performance.now() - t0).toBeLessThan(150);
		});

		test("#14: cardRuns가 수십만 개 카드 이슈에서도 RangeError 없이 상한(50)만 수집한다", () => {
			const issues: string[] = [];
			const bigIssues = Array.from({ length: 1_000_000 }, (_, i) => `issue-${i}`);
			const runs = cardRuns('```card\n{"root":"c"}\n```', issues, () => bigIssues, 4000);
			expect(runs).toHaveLength(1);
			expect(issues).toHaveLength(50);
		});

		test("#31/#33: escapeDiscordMarkdown은 []()# 를 이스케이프하고 mrkdwnToDiscord는 멘션 엔티티를 풀지 않는다", () => {
			expect(escapeDiscordMarkdown("[클릭](https://x.test)\n# 제목\n  ## 부제")).toBe(
				"\\[클릭\\]\\(https://x.test\\)\n\\# 제목\n  \\## 부제",
			);
			const converted = mrkdwnToDiscord("&lt;@U123&gt; &lt;!here&gt; &lt;#9&gt;");
			expect(converted).toBe("\\<@U123> \\<!here> \\<#9>");
			expect(converted).not.toMatch(/(?<!\\)<[@!#]/);
		});

		test("#35: 채널 404 음수 캐시가 있더라도 24시간 격리 만료 뒤 백필은 remember404=false로 재조회해 복구한다", async () => {
			const { dir, store } = openRecoveryStore(tempDirs, "jabbu-qa-ac-404-");
			const [BOT, CH, GUILD] = [RECOVERY_BOT, RECOVERY_CH, RECOVERY_GUILD];
			let now = 1_000_000_000;
			const transport = new FakeDiscordTransport({ botUserId: BOT });
			const channel = new DiscordChannel(transport, { ownerUserId: OWNER });
			// Populate negative 404 cache in channelInfo(CH) before recovery runs.
			expect(await channel.channelInfo(CH)).toBeUndefined();
			expect(await channel.channelInfo(CH)).toBeUndefined();
			expect(transport.count("getChannel")).toBe(1);

			const recorded: string[] = [];
			const adapter = createDiscordRecoveryAdapter({
				dir,
				store,
				channel,
				clock: { now: () => now },
				discordConfig: { mentionFreeChannels: [CH], requireMention: false },
				onInbound: (m) => {
					recorded.push(m.text);
					return {};
				},
			});
			await adapter.start();
			store.ensureOrigin(`discord/ch/${CH}`, join(dir, "s1"));
			store.setCursor(`dc:${CH}`, "699999999999999999");
			transport.history.set(CH, [
				{ id: "700000000000000010", channel_id: CH, guild_id: GUILD, author: { id: OWNER }, content: "hi", type: 0 },
			]);

			// Pass 1: still 404 -> quarantined.
			adapter.recover?.();
			await adapter.recoveryIdle?.();
			expect(recorded).toEqual([]);

			// Channel recovers after quarantine expiry; pass 2 must bypass negative cache.
			transport.setChannel({ id: CH, type: 0, guildId: GUILD });
			now += QUARANTINE_RETRY_MS + 1;
			adapter.recover?.();
			await adapter.recoveryIdle?.();
			expect(transport.count("getChannel")).toBe(3);
			expect(recorded).toEqual(["hi"]);
			await adapter.stop();
			store.close();
		});

		test("#37: 첨부 mimetype이 constructor여도 프로토타입 값을 확장자로 쓰지 않고 bin으로 저장한다", async () => {
			const dir = trackedTempDir(tempDirs, "jabbu-qa-ac-mime-");
			const log = createLogger({ sink: () => {}, clock: { now: () => 0 }, redact });
			let savedDest = "";
			const note = await saveInboundAttachment({
				file: { id: "f1", name: "doc", mimetype: "constructor", url: "https://cdn.example/f1" },
				dir,
				where: { origin: "test" },
				log,
				download: async ({ destPath }) => {
					savedDest = destPath;
				},
			});
			expect(savedDest).toEndWith(".bin");
			expect(savedDest).not.toContain("function");
			expect(note).toContain(".bin (constructor)");
		});

		test("#38: 백필 중 분할된 피어 답장의 무멘션 후속 조각들을 첫 멘션 메시지와 함께 합친다", async () => {
			const { dir, store } = openRecoveryStore(tempDirs, "jabbu-qa-ac-bf-split-");
			const [BOT, PEER, CH, GUILD] = [RECOVERY_BOT, RECOVERY_PEER, RECOVERY_CH, RECOVERY_GUILD];
			const transport = new FakeDiscordTransport({ botUserId: BOT });
			transport.setChannel({ id: CH, type: 0, guildId: GUILD });
			store.ensureOrigin(`discord/ch/${CH}`, join(dir, "s1"));
			store.setCursor(`dc:${CH}`, "699999999999999999");
			transport.history.set(CH, [
				{
					id: "700000000000000010",
					channel_id: CH,
					guild_id: GUILD,
					author: { id: PEER, bot: true },
					content: `<@${BOT}> part-one`,
					type: 0,
				},
				{
					id: "700000000000000011",
					channel_id: CH,
					guild_id: GUILD,
					author: { id: PEER, bot: true },
					content: "part-two",
					type: 0,
				},
				{
					id: "700000000000000012",
					channel_id: CH,
					guild_id: GUILD,
					author: { id: PEER, bot: true },
					content: "part-three",
					type: 0,
				},
			]);

			const texts: string[] = [];
			const adapter = createDiscordRecoveryAdapter({
				dir,
				store,
				channel: new DiscordChannel(transport, { ownerUserId: OWNER, peerBots: [{ userId: PEER }] }),
				discordConfig: { peerBots: [{ userId: PEER, name: "peer" }] },
				onPeerInbound: (m) => {
					texts.push(m.text);
					return {};
				},
			});
			await adapter.start();
			adapter.recover?.();
			await adapter.recoveryIdle?.();
			expect(texts).toHaveLength(1);
			expect(texts[0]).toContain("part-one\npart-two\npart-three");
			expect(store.getCursor(`dc:${CH}`)).toBe("700000000000000012");
			await adapter.stop();
			store.close();
		});

		test("#39: graphIssues는 plain 1회 + repeat 2회 이상 공유 자식을 거부하고 plain 1회 + repeat 1회는 허용한다", () => {
			const specBad = {
				root: "root",
				elements: {
					root: { type: "Card", props: {}, children: ["a", "r1", "r2"] },
					a: { type: "Section", props: {}, children: ["leaf"] },
					r1: { type: "Section", props: {}, repeat: { statePath: "/a" }, children: ["leaf"] },
					r2: { type: "Section", props: {}, repeat: { statePath: "/b" }, children: ["leaf"] },
					leaf: { type: "Text", props: { text: "hi" }, children: [] },
				},
			};
			expect(graphIssues(specBad)).toEqual(['element "leaf" is referenced more than once (cycle or shared child)']);

			const specOk = {
				root: "root",
				elements: {
					root: { type: "Card", props: {}, children: ["a", "r1"] },
					a: { type: "Section", props: {}, children: ["leaf"] },
					r1: { type: "Section", props: {}, repeat: { statePath: "/a" }, children: ["leaf"] },
					leaf: { type: "Text", props: { text: "hi" }, children: [] },
				},
			};
			expect(graphIssues(specOk)).toEqual([]);
		});
	});
});

describe("qa-ad-channel-discord", () => {
	const tempDirs: string[] = [];
	const cleanups: Array<() => void> = [];

	afterEach(() => {
		for (const stop of cleanups.splice(0)) stop();
		for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	const makeTempDir = (prefix: string): string => trackedTempDir(tempDirs, prefix);

	describe("qa-ad channel·discord 회귀", () => {
		test("#16: DM·스레드·채널 루트 무인자 명령(!stop·!new·!status·!home)은 첨부 다운로드·노트 없이 실행되고 인자 명령은 첨부를 받는다", async () => {
			const dir = makeTempDir("jabbu-qa-ad-16-");
			const mediaRoot = join(dir, "media");
			mkdirSync(mediaRoot, { recursive: true });
			const BOT = "500000000000000000";
			const GUILD = "300000000000000001";
			const CH = "111111111111111111";
			const THREAD = "222222222222222222";
			const DM = "123456789012345678";
			const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
			const transport = new FakeDiscordTransport({ botUserId: BOT });
			transport.setChannel({ id: CH, type: 0, guildId: GUILD });
			transport.setChannel({ id: THREAD, type: 11, parentId: CH, guildId: GUILD });
			transport.setChannel({ id: DM, type: 1 });
			const fileUrl = "https://cdn.discordapp.com/attachments/1/2/shot.png";
			transport.downloads.set(fileUrl, PNG);
			const file: DiscordAttachment = {
				id: "400000000000000001",
				filename: "shot.png",
				size: PNG.byteLength,
				url: fileUrl,
				content_type: "image/png",
			};
			const inbound: InboundMessage[] = [];
			const core: CoreSink = {
				onInbound: (m) => {
					inbound.push(m);
					return undefined;
				},
				onCommand: () => undefined,
				onAction: () => {},
				knowsThread: () => true,
			};
			const deliveries: DeliverySource = { claimDue: () => [], confirm: () => {}, fail: () => {}, defer: () => {} };
			const adapter = new DiscordAdapter({
				channel: new DiscordChannel(transport, { ownerUserId: OWNER }),
				core,
				deliveries,
				ownerUserId: OWNER,
				clock: { now: () => 1_800_000_000_000 },
				log: createLogger({ sink: () => {}, clock: { now: () => 0 }, redact }),
				mediaRoot,
			});
			await adapter.start();
			cleanups.push(() => void adapter.stop());

			const send = (overrides: Partial<DiscordMessageEvent>) =>
				transport.emitMessage({
					id: "700000000000000001",
					channel_id: DM,
					author: { id: OWNER },
					content: "!stop",
					type: 0,
					attachments: [file],
					...overrides,
				});

			await send({ id: "700000000000000001", channel_id: DM, content: "!stop" });
			await send({ id: "700000000000000002", channel_id: DM, content: "!home" });
			await send({ id: "700000000000000003", channel_id: THREAD, guild_id: GUILD, content: "!new" });
			await send({ id: "700000000000000004", channel_id: THREAD, guild_id: GUILD, content: "!status" });
			await send({ id: "700000000000000005", channel_id: THREAD, guild_id: GUILD, content: "!home" });
			await send({ id: "700000000000000006", channel_id: CH, guild_id: GUILD, content: `<@${BOT}> !home` });

			expect(inbound.map((m) => m.text)).toEqual(["!stop", "!home", "!new", "!status", "!home", "!home"]);
			expect(transport.calls.filter((c) => c.method === "downloadAttachment")).toHaveLength(0);
			expect(transport.calls.filter((c) => c.method === "startThread")).toHaveLength(0);

			await send({ id: "700000000000000007", channel_id: DM, content: "!followup 확인해줘" });
			expect(transport.calls.filter((c) => c.method === "downloadAttachment")).toHaveLength(1);
			expect(inbound.at(-1)?.text).toMatch(/^!followup 확인해줘\n\[첨부: .+\.png \(image\/png\)\]$/);
		});

		test("#17: 잘못된 redirect Location 헤더는 재시도 없이 1회 요청 후 invalid_redirect_url로 끝난다", async () => {
			const dir = makeTempDir("jabbu-qa-ad-17-");
			let fetches = 0;
			const badRedirect = (async (_input: string | URL | Request, _init?: RequestInit) => {
				fetches += 1;
				return new Response(null, { status: 302, headers: { location: "http://[invalid" } });
			}) as typeof fetch;

			const res = await downloadDiscordAttachment({
				url: "https://cdn.discordapp.com/attachments/1/2/x.png",
				destPath: join(dir, "x.png"),
				maxBytes: 1024,
				retries: 2,
				fetchImpl: badRedirect,
			});
			expect(res).toEqual({ ok: false, error: "invalid_redirect_url" });
			expect(fetches).toBe(1);
			expect(readdirSync(dir)).toEqual([]);

			let badInitFetches = 0;
			const badInit = await downloadDiscordAttachment({
				url: "not a url",
				destPath: join(dir, "y.png"),
				maxBytes: 1024,
				fetchImpl: (async (_input: string | URL | Request, _init?: RequestInit) => {
					badInitFetches += 1;
					return new Response("ok");
				}) as typeof fetch,
			});
			expect(badInit).toEqual({ ok: false, error: "invalid_url" });
			expect(badInitFetches).toBe(0);
		});

		test("#19: 표 헤더 칸의 3개 이상 백틱이 무력화되어 긴 답 분할 시 가짜 코드펜스가 생기지 않는다", () => {
			expect(stripTableHeaderMarkdown("```")).toBe("``\u200B`");
			expect(stripTableHeaderMarkdown("````")).toBe("``\u200B``");
			expect(stripTableHeaderMarkdown("**```**")).toBe("``\u200B`");
			expect(stripTableHeaderMarkdown("` ``` `")).toBe("``\u200B`");

			const rows = Array.from({ length: 40 }, (_, i) => `| v${i} | ${"내용".repeat(15)} |`);
			const parts = renderDiscordParts(["| ``` | 설명 |", "| --- | --- |", ...rows].join("\n"), false);
			expect(parts.length).toBeGreaterThan(1);
			for (const part of parts) {
				expect(part).not.toContain("```");
			}
			expect(parts[0]).toContain("**``\u200B`**: v0");
		});

		test("#20: 링크 URL 안의 *a*·~a~는 굵게/취소선으로 훼손되지 않고 라벨 서식과 &amp; 복원은 유지된다", () => {
			expect(mrkdwnToDiscord("<https://example.com/~a~/b|docs>")).toBe("[docs](https://example.com/~a~/b)");
			expect(mrkdwnToDiscord("<https://example.com/~a~/b|*bold* ~strike~>")).toBe(
				"[**bold** ~~strike~~](https://example.com/~a~/b)",
			);
			expect(mrkdwnToDiscord("<https://example.com/*a*/b?x=1&amp;y=2>")).toBe("https://example.com/*a*/b?x=1&y=2");
			expect(mrkdwnToDiscord("https://example.com/*a*/b 과 mailto:a*b*~c~@x.test *강조* ~취소~")).toBe(
				"https://example.com/*a*/b 과 mailto:a*b*~c~@x.test **강조** ~~취소~~",
			);
			expect(mrkdwnToDiscord("[wiki](https://en.wikipedia.org/wiki/Foo_(bar)/*a*~b~)")).toBe(
				"[wiki](https://en.wikipedia.org/wiki/Foo_(bar)/*a*~b~)",
			);
			expect(mrkdwnToDiscord("*https://example.com/~a~*")).toBe("**https://example.com/~a~**");
			expect(mrkdwnToDiscord("https://example.com/$1/$$?k=1")).toBe("https://example.com/$1/$$?k=1");
			expect(mrkdwnToDiscord("\uE0000\uE001 https://example.com/*a*")).toBe("\uE0000\uE001 https://example.com/*a*");
		});

		test("#46: <!subteam^...|@team>·<!date^...|label> 라벨을 유지하고 @here/@channel/@everyone 핑은 막는다", () => {
			expect(mrkdwnToDiscord("<!subteam^S123|@team>")).toBe("@team");
			expect(mrkdwnToDiscord("<!date^1392734382^{date_short}|Feb 18, 2014>")).toBe("Feb 18, 2014");
			expect(mrkdwnToDiscord("<!subteam^S123|  @ops  >")).toBe("@ops");
			expect(mrkdwnToDiscord("<!subteam^S123> <!subteam^S123|> <!subteam^S123|   >")).toBe("subteam subteam subteam");
			expect(mrkdwnToDiscord("<!here|@here> <!channel|@channel> <!everyone|@everyone>")).toBe("here channel everyone");
			expect(mrkdwnToDiscord("<!subteam^S123|@here> <!subteam^S123|@everyone> <!date^1| @here >")).toBe(
				"subteam subteam date",
			);
		});

		test("#47: Gateway close 4006 이후 RESUME(op 6) 대신 새 세션 IDENTIFY(op 2)로 연결한다", async () => {
			class FakeTimers implements GatewayTimers {
				now = 0;
				#seq = 0;
				readonly pending = new Map<number, { fn: () => void; due: number }>();
				set(fn: () => void, ms: number): unknown {
					this.#seq += 1;
					this.pending.set(this.#seq, { fn, due: this.now + ms });
					return this.#seq;
				}
				clear(handle: unknown): void {
					this.pending.delete(handle as number);
				}
				advance(ms: number): void {
					const target = this.now + ms;
					for (;;) {
						let next: [number, { fn: () => void; due: number }] | undefined;
						for (const entry of this.pending)
							if (entry[1].due <= target && (!next || entry[1].due < next[1].due)) next = entry;
						if (next === undefined) break;
						this.pending.delete(next[0]);
						this.now = next[1].due;
						next[1].fn();
					}
					this.now = target;
				}
			}

			const waiters: Array<() => void> = [];
			const notify = () => {
				for (const w of waiters.splice(0)) w();
			};
			const until = async (cond: () => boolean): Promise<void> => {
				const deadline = Date.now() + 5_000;
				while (!cond()) {
					const left = deadline - Date.now();
					if (left <= 0) throw new Error("timed out waiting for gateway condition");
					const { promise, resolve } = Promise.withResolvers<void>();
					const t = setTimeout(resolve, left); // sleep-ok: remaining time to the 5 s deadline; the waiter event wakes it first
					waiters.push(() => {
						clearTimeout(t);
						resolve();
					});
					await promise;
				}
			};

			const conns: Array<{ ws: ServerWebSocket<{ path: string }>; path: string; ops: number[] }> = [];
			let sessions = 0;
			const server = Bun.serve<{ path: string }>({
				port: 0,
				fetch(req, s) {
					const url = new URL(req.url);
					return s.upgrade(req, { data: { path: url.pathname } })
						? undefined
						: new Response("upgrade required", { status: 426 });
				},
				websocket: {
					open(ws) {
						conns.push({ ws, path: ws.data.path, ops: [] });
						ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 1_000 } }));
						notify();
					},
					message(ws, raw) {
						const frame = JSON.parse(String(raw)) as { op: number };
						const conn = conns.find((c) => c.ws === ws);
						conn?.ops.push(frame.op);
						if (frame.op === 1) ws.send(JSON.stringify({ op: 11 }));
						if (frame.op === 2) {
							sessions += 1;
							ws.send(
								JSON.stringify({
									op: 0,
									t: "READY",
									s: 1,
									d: {
										v: 10,
										session_id: `sess-${sessions}`,
										resume_gateway_url: `ws://localhost:${server.port}/resume`,
										user: { id: "500000000000000001", bot: true },
										application: { id: "600000000000000001" },
									},
								}),
							);
						}
						notify();
					},
				},
			});
			cleanups.push(() => void server.stop(true));

			const timers = new FakeTimers();
			const readyEvents: Array<{ resumed: boolean }> = [];
			const reconnects: string[] = [];
			const handlers: DiscordHandlers = {
				message: async () => {},
				messageUpdate: async () => {},
				interaction: async () => {},
				roles: () => {},
				channel: () => {},
				channelGone: () => {},
			};
			const gw = new DiscordGateway({
				token: ["TEST", "gateway", "token"].join("."),
				url: `ws://localhost:${server.port}/gateway`,
				handlers,
				timers,
				now: () => timers.now,
				random: () => 0.25,
				backoffBaseMs: 100,
				backoffMaxMs: 1_000,
				identifyGapMs: 0,
				onReady: (info) => {
					readyEvents.push(info);
					notify();
				},
				onReconnect: (reason) => {
					reconnects.push(reason);
					notify();
				},
			});
			cleanups.push(() => gw.stop());

			await gw.start();
			expect(readyEvents).toEqual([{ resumed: false }]);

			conns[0]?.ws.close(4006, "Invalid session");
			await until(() => reconnects.length === 1);
			expect(reconnects[0]).toBe("closed 4006");
			timers.advance(100);
			await until(() => conns.length === 2 && readyEvents.length === 2);
			expect(conns[1]?.path).toBe("/gateway");
			expect(conns[1]?.ops).toContain(2);
			expect(conns[1]?.ops).not.toContain(6);
			expect(readyEvents).toEqual([{ resumed: false }, { resumed: false }]);
		});

		test("#48: ~~~ 틸드 코드펜스 안의 card·표·링크는 건드리지 않고 chunkText는 ~~~로 닫고 다시 연다", () => {
			expect(fenceOpen("~~~markdown")).toEqual({ char: "~", len: 3 });
			expect(fenceOpen("```bash cmd```")).toBeUndefined();
			expect(fenceCloses("```", { char: "~", len: 3 })).toBe(false);
			expect(fenceCloses("~~~", { char: "~", len: 3 })).toBe(true);
			expect(fenceCloses("~~~~", { char: "~", len: 3 })).toBe(true);

			const cardInTilde =
				'~~~markdown\n```card\n{"root":"c","elements":{"c":{"type":"Card","props":{"title":"T"},"children":[]}}}\n```\n~~~';
			expect(splitCards(cardInTilde)).toEqual([{ kind: "text", text: cardInTilde }]);
			const nestedTilde = '~~~~\n~~~\n```card\n{"root":"c"}\n```\n~~~~';
			expect(splitCards(nestedTilde)).toEqual([{ kind: "text", text: nestedTilde }]);
			const closedThenCard = '~~~\nhi\n~~~\n```card\n{"root":"c"}\n```';
			expect(splitCards(closedThenCard).map((s) => s.kind)).toEqual(["text", "card"]);

			const tableInTilde = "~~~\n| a | b |\n| --- | --- |\n| 1 | 2 |\n~~~";
			expect(renderStackedTables(tableInTilde).text).toBe(tableInTilde);

			const afterTilde = `${tableInTilde}\n\n| c | d |\n| --- | --- |\n| 3 | 4 |`;
			expect(renderStackedTables(afterTilde).text).toBe(`${tableInTilde}\n\n**c**: 3\n- d: 4`);

			const linksInTilde = "~~~\n[ignored](https://a.test) ||secret|| <t:1764057600:R>\n~~~\n[kept](https://b.test)";
			expect(inlineSpans(linksInTilde).map(([s, e]) => linksInTilde.slice(s, e))).toEqual(["[kept](https://b.test)"]);

			const tildeCode = [
				"~~~ts",
				...Array.from({ length: 20 }, (_, i) => `const x${i} = "${"a".repeat(20)}";`),
				"~~~",
				`산문 끝 ${"설명 ".repeat(80)}`,
			].join("\n");
			const chunks = chunkText(tildeCode, 200);
			expect(chunks.length).toBeGreaterThan(2);
			const proseIdx = chunks.findIndex((c) => c.includes("산문 끝"));
			expect(proseIdx).toBeGreaterThan(1);
			for (const chunk of chunks.slice(0, proseIdx)) {
				expect(chunk.startsWith("~~~")).toBe(true);
				expect(chunk.endsWith("~~~")).toBe(true);
			}
			expect(chunks[proseIdx]?.startsWith("~~~")).toBe(false);
			expect(chunks.at(-1)?.startsWith("~~~")).toBe(false);
		});

		test("r66 fresh-owner-code F4: a stacked cell starting with ~~~ cannot open a phantom fence", () => {
			const table = [
				"| | b |",
				"|---|---|",
				"| ~~~python | code |",
				"| https://example.com/very/long/url/that/keeps/going/on/and/on | x |",
				"| prose *bold* and [link](https://example.com) here | y |",
			].join("\n");
			const stacked = renderStackedTables(table).text;
			expect(stacked.split("\n")[0]).not.toMatch(/^ {0,3}~{3,}/);
			expect(inlineSpans(stacked).map(([s, e]) => stacked.slice(s, e))).toContain("[link](https://example.com)");
			expect(chunkText(stacked, 150).every((chunk) => !chunk.startsWith("~~~"))).toBe(true);
		});

		test("#44: 500개 초과(600개) 백틱·틸드 펜스도 lineHead 펜스로 추적되어 청크 경계마다 닫고 열리고 실제 닫기 줄에서만 닫힌다", () => {
			const f600 = "`".repeat(600);
			const codeLines = Array.from({ length: 240 }, (_, i) => `let v${i} = ${i};`);
			const body = `${f600}ts\n${codeLines.join("\n")}\n\`\`\`\nstill_inside_600\n${f600}\n\n${"뒤 산문 ".repeat(450)}`;
			const parts = chunkText(body, 2000);
			expect(parts.length).toBeGreaterThan(2);
			for (const part of parts) expect(part.length).toBeLessThanOrEqual(2000);
			expect(parts[0]?.startsWith(`${f600}ts`)).toBe(true);
			expect(parts[0]?.endsWith("\n```")).toBe(true);
			expect(parts[1]?.startsWith("```\n")).toBe(true);
			expect(parts[1]?.endsWith("\n```")).toBe(true);
			const tail = parts.at(-1) ?? "";
			expect(tail).toContain("뒤 산문");
			expect(tail.startsWith("```")).toBe(false);
			expect(tail.endsWith("```")).toBe(false);
			expect(parts.some((p) => p.includes("still_inside_600"))).toBe(true);

			const t600 = "~".repeat(600);
			const tBody = `${t600}\n${codeLines.join("\n")}\n~~~\nstill_inside_tilde\n${t600}\n\n${"틸드 뒤 산문 ".repeat(400)}`;
			const tParts = chunkText(tBody, 2000);
			expect(tParts.length).toBeGreaterThan(2);
			for (const part of tParts) expect(part.length).toBeLessThanOrEqual(2000);
			expect(tParts[0]?.startsWith(t600)).toBe(true);
			expect(tParts[0]?.endsWith("\n~~~")).toBe(true);
			expect(tParts[1]?.startsWith("~~~\n")).toBe(true);
			const tTail = tParts.at(-1) ?? "";
			expect(tTail).toContain("틸드 뒤 산문");
			expect(tTail.startsWith("~~~")).toBe(false);
			expect(tTail.endsWith("~~~")).toBe(false);
		});

		test("qa50c: alt 텍스트에 링크가 있는 이미지도 통째로 유지되는 span이다", () => {
			const s = "![a [b](c)](d)";
			expect(inlineSpans(s).map(([a, b]) => s.slice(a, b))).toEqual([s]);
			const nested = "![a [ignored [b](c)] tail](d)";
			expect(inlineSpans(nested).map(([a, b]) => nested.slice(a, b))).toEqual([nested]);
			const links = "[a [b](c)](d) [e](f)";
			expect(inlineSpans(links).map(([a, b]) => links.slice(a, b))).toEqual(["[b](c)", "[e](f)"]);
		});

		test("#43: 중첩 대괄호 라벨 링크가 inlineSpans에 포함되어 2000자 청크 경계에서 쪼개지지 않고 O(n) 시간에 처리된다", () => {
			const nested = "[a [b] c](https://e.test/nested/path)";
			const body = `${"가".repeat(1980)} ${nested} ${"나".repeat(200)}`;
			expect(inlineSpans(body).map(([s, e]) => body.slice(s, e))).toEqual([nested]);
			const parts = renderDiscordParts(body, false);
			expect(parts).toHaveLength(2);
			expect(parts[0]?.length).toBeLessThanOrEqual(2000);
			expect(parts[1]?.length).toBeLessThanOrEqual(2000);
			expect(parts.some((p) => p.includes(nested))).toBe(true);

			const multi = "![alt [1]](https://e.test/a_(b).png) [[x]](https://e.test/ok) \\[esc\\](https://e.test/no)";
			expect(inlineSpans(multi).map(([s, e]) => multi.slice(s, e))).toEqual([
				"![alt [1]](https://e.test/a_(b).png)",
				"[[x]](https://e.test/ok)",
				// The escaped brackets form no markdown link, but the URL is bare text Discord linkifies, so it is a span.
				"https://e.test/no",
			]);

			expect(findLinkSpans(`[${"a".repeat(4097)}](https://x.test)`, 0)).toEqual([]);
			expect(findLinkSpans(`[ok](https://x.test/${"a".repeat(4090)})`, 0)).toEqual([]);

			for (const unit of ["[a](", "[a [b ", "[[[["]) {
				const hostile = unit.repeat(Math.ceil(65_536 / unit.length));
				const t0 = performance.now();
				findLinkSpans(hostile, 0);
				expect(performance.now() - t0).toBeLessThan(100);
			}
		});

		test("r23 F4: an over-512/1024 link that fits in one part is a keep-whole span; a longer one still splits", () => {
			const link = `[${"L".repeat(600)}](https://x.test/${"u".repeat(1000)})`;
			const body = `${"a".repeat(1800)}${link} tail ${"b".repeat(800)}`;
			expect(inlineSpans(body).map(([s, e]) => body.slice(s, e))).toEqual([link]);
			const parts = renderDiscordParts(body, false);
			expect(parts.some((p) => p.includes(link))).toBe(true);
			for (const part of parts) expect(part.length).toBeLessThanOrEqual(2000);
			// Longer than one part: still a span, but the chunker must split it (unavoidable).
			const long = `[${"L".repeat(1200)}](https://x.test/${"u".repeat(1200)})`;
			expect(inlineSpans(long).map(([s, e]) => long.slice(s, e))).toEqual([long]);
			const longParts = renderDiscordParts(`${"a".repeat(1800)}${long}`, false);
			expect(longParts.some((p) => p.includes(long))).toBe(false);
		});

		test("#49: 탭·4칸 들여쓰기 2열·3열 표는 부분 변환되지 않고 원문 그대로 남는다", () => {
			const tab2 = "\t| a | b |\n\t| --- | --- |\n\t| 1 | 2 |";
			const sp4_2 = "    | a | b |\n    | --- | --- |\n    | 1 | 2 |";
			const mixedDelim = "| a | b |\n\t| --- | --- |\n| 1 | 2 |";
			for (const md of [tab2, sp4_2, mixedDelim]) {
				expect(tableEndAt(md.split("\n"), 0)).toBeUndefined();
				expect(renderStackedTables(md).text).toBe(md);
				expect(renderDiscordParts(md, false)).toEqual([md]);
			}

			const sp3 = "   | a | b |\n   | --- | --- |\n   | 1 | 2 |";
			expect(renderDiscordParts(sp3, false)).toEqual(["**a**: 1\n- b: 2"]);
		});
	});
});

// qa-x channel defects: one reproduction per defect, written before the fix.
describe("qa-x-channel", () => {
	const OWNER = "100000000000000001";
	const BOT = "500000000000000000";
	const GUILD = "300000000000000001";
	const CH = "111111111111111111";
	const WAIT_MS = 5_000;
	// Not a real token: assembled at runtime so no token-shaped literal sits in the repo.
	const TOKEN = ["TEST", "qa-x", "token"].join(".");

	describe("1. a quarantined channel is read again after a day without a restart", () => {
		test("the in-memory mark expires with the ledger row", async () => {
			const ledger = new Map<string, string>();
			let now = 1_800_000_000_000;
			let reads = 0;
			const backfill = new DiscordBackfill({
				transport: {
					listMessages: async () => {
						reads += 1;
						throw new DiscordCallError("definitive", "discord_http_403:50001 Missing Access", 403, 50001);
					},
				},
				cursors: {
					getCursor: (key) => ledger.get(key),
					setCursor: (key, value) => void ledger.set(key, value),
					deleteCursor: (key) => void ledger.delete(key),
				},
				log: createLogger({ sink: () => {}, clock: { now: () => 0 }, redact }),
				now: () => now,
				targets: () => [{ channelId: CH, dm: true }],
				ready: async () => true,
				locate: async () => ({ dm: true }),
				ingest: async () => "recorded",
			});
			const pass = async (): Promise<void> => {
				backfill.trigger();
				await backfill.waitForIdle();
			};
			await pass();
			expect(reads).toBe(1);
			await pass();
			expect(reads).toBe(1);
			now += QUARANTINE_RETRY_MS + 1;
			await pass();
			expect(reads).toBe(2);
		});
	});

	describe("2. an edit of a recorded channel-root command is dropped", () => {
		test("a root command fixed into plain text is not recorded as a new thread origin", async () => {
			const transport = new FakeDiscordTransport({ botUserId: BOT });
			transport.setChannel({ id: CH, type: 0, guildId: GUILD });
			const inbound: InboundMessage[] = [];
			const logs: string[] = [];
			const core: CoreSink = {
				onInbound: (message) => {
					inbound.push(message);
					return undefined;
				},
				onCommand: () => undefined,
				onAction: () => {},
				knowsThread: (threadRef) => inbound.some((m) => m.threadRef === threadRef),
				hasInbound: (id) => inbound.some((m) => m.platformMessageId === id),
				inboundText: (id) => inbound.find((m) => m.platformMessageId === id)?.text,
			};
			const noDeliveries: DeliverySource = { claimDue: () => [], confirm: () => {}, fail: () => {}, defer: () => {} };
			const adapter = new DiscordAdapter({
				channel: new DiscordChannel(transport, { ownerUserId: OWNER }),
				core,
				deliveries: noDeliveries,
				ownerUserId: OWNER,
				clock: { now: () => 1_800_000_000_000 },
				log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact }),
				onInboundFailure: () => {},
			});
			await adapter.start();
			const root: DiscordMessageEvent = {
				id: "700000000000000001",
				channel_id: CH,
				guild_id: GUILD,
				author: { id: OWNER },
				content: `<@${BOT}> !model`,
				type: 0,
			};
			await transport.emitMessage(root);
			expect(inbound).toHaveLength(1);
			const editedAt = new Date(Number((BigInt(root.id) >> 22n) + 1_420_070_400_000n) + 60_000).toISOString();
			await transport.emitMessageUpdate({ ...root, content: `<@${BOT}> 그냥 문장`, edited_timestamp: editedAt });
			expect(inbound).toHaveLength(1);
			expect(logs.some((line) => line.includes("reason=edit_command"))).toBe(true);
		});
	});

	describe("4. a 404 on a message id is not remembered as a missing channel", () => {
		test("a thread opened later from that message is found", async () => {
			const transport = new FakeDiscordTransport({ botUserId: BOT });
			transport.setChannel({ id: CH, type: 0, guildId: GUILD });
			const channel = new DiscordChannel(transport, { ownerUserId: OWNER });
			const messageId = "700000000000000009";
			expect(await channel.destination(CH, messageId)).toEqual({
				channelId: CH,
				messageReference: { messageId },
			});
			transport.setChannel({ id: messageId, type: 11, parentId: CH, guildId: GUILD });
			expect(await channel.destination(CH, messageId)).toEqual({ channelId: messageId });
			expect(await channel.channelInfo(messageId)).toMatchObject({ id: messageId, type: 11 });
		});
	});

	describe("r69 F5. forgetMarks() drops plain-message marks after a reconnect that did not resume", () => {
		test("a guildId-less server entry is dropped; DMs, server channels and threads are kept", async () => {
			const transport = new FakeDiscordTransport({ botUserId: BOT });
			transport.setChannel({ id: CH, type: 0, guildId: GUILD });
			const channel = new DiscordChannel(transport, { ownerUserId: OWNER });
			const threadId = "700000000000000009";
			const dmId = "800000000000000009";
			// The inline body root, cached as a server channel with no server.
			channel.remember({ id: threadId, type: 0 });
			channel.remember({ id: dmId, type: 1 });
			channel.forgetMarks();
			// The mark is gone, so the next read asks Discord again.
			transport.setChannel({ id: threadId, type: 11, parentId: CH, guildId: GUILD });
			expect(await channel.channelInfo(threadId)).toMatchObject({ id: threadId, type: 11 });
			// A DM and a server channel survive the sweep.
			expect(await channel.channelInfo(dmId)).toMatchObject({ id: dmId, type: 1 });
			expect(await channel.channelInfo(CH)).toMatchObject({ id: CH, type: 0, guildId: GUILD });
		});
	});

	describe("5. the channel cache forgets the oldest entry past its cap", () => {
		test("remembering past 1000 channels re-reads the evicted one", async () => {
			const transport = new FakeDiscordTransport({ botUserId: BOT });
			const channel = new DiscordChannel(transport, { ownerUserId: OWNER });
			const first = "100000000000000001";
			transport.setChannel({ id: first, type: 0, guildId: GUILD });
			channel.remember({ id: first, type: 0, guildId: GUILD });
			for (let i = 0; i < 1000; i++)
				channel.remember({ id: `200000000000000${String(i).padStart(3, "0")}`, type: 0, guildId: GUILD });
			// The oldest entry was forgotten: the lookup goes to the transport again.
			expect(await channel.channelInfo(first)).toMatchObject({ id: first, type: 0 });
			expect(transport.calls.filter((c) => c.method === "getChannel")).toHaveLength(1);
			// The newest entry is still cached: no transport call for it.
			expect(await channel.channelInfo("200000000000000999")).toMatchObject({ type: 0 });
			expect(transport.calls.filter((c) => c.method === "getChannel")).toHaveLength(1);
		});
	});

	describe("11. a deleted thread fails instead of replying in the parent channel", () => {
		test("a tombstoned thread id throws a definitive 404", async () => {
			const transport = new FakeDiscordTransport({ botUserId: BOT });
			transport.setChannel({ id: CH, type: 0, guildId: GUILD });
			const channel = new DiscordChannel(transport, { ownerUserId: OWNER });
			const threadId = "700000000000000009";
			// Known only from the cache (the bot started it): Discord no longer has it.
			channel.remember({ id: threadId, type: 11, parentId: CH, guildId: GUILD });
			expect(await channel.destination(CH, threadId)).toEqual({ channelId: threadId });
			channel.noteDeleted(threadId);
			expect(await channel.channelInfo(threadId, false)).toBeUndefined();
			let error: unknown;
			try {
				await channel.destination(CH, threadId);
			} catch (err) {
				error = err;
			}
			expect(error).toBeInstanceOf(DiscordCallError);
			expect((error as DiscordCallError).kind).toBe("definitive");
			expect((error as DiscordCallError).status).toBe(404);
		});

		test("a thread recreated from the same message clears the tombstone", async () => {
			const transport = new FakeDiscordTransport({ botUserId: BOT });
			transport.setChannel({ id: CH, type: 0, guildId: GUILD });
			const channel = new DiscordChannel(transport, { ownerUserId: OWNER });
			const threadId = "700000000000000009";
			channel.remember({ id: threadId, type: 11, parentId: CH, guildId: GUILD });
			channel.noteDeleted(threadId);
			// The owner opens the thread again from the same message: a fresh lookup finds it.
			transport.setChannel({ id: threadId, type: 11, parentId: CH, guildId: GUILD });
			expect(await channel.destination(CH, threadId)).toEqual({ channelId: threadId });
			// And so does a remembered entry (a THREAD_CREATE the gateway reported).
			channel.noteDeleted(threadId);
			channel.remember({ id: threadId, type: 11, parentId: CH, guildId: GUILD });
			expect(await channel.destination(CH, threadId)).toEqual({ channelId: threadId });
		});
	});

	interface Frame {
		op: number;
		d: unknown;
	}

	interface Server {
		port: number;
		conns: Array<{ ws: ServerWebSocket<unknown>; received: Frame[]; closed: boolean; path: string }>;
		/** What to send after a connection takes its IDENTIFY/RESUME; called with the connection index. */
		onSession: (index: number) => void;
		notify(): void;
		until(cond: () => boolean): Promise<void>;
		stop(): void;
	}

	function startServer(): Server {
		const waiters: Array<() => void> = [];
		const s: Server = {
			port: 0,
			conns: [],
			onSession: () => {},
			notify: () => {
				for (const w of waiters.splice(0)) w();
			},
			until: async (cond) => {
				const deadline = Date.now() + WAIT_MS;
				while (!cond()) {
					const left = deadline - Date.now();
					if (left <= 0) throw new Error("timed out waiting for condition");
					const { promise, resolve } = Promise.withResolvers<void>();
					const t = setTimeout(resolve, left);
					waiters.push(() => {
						clearTimeout(t);
						resolve();
					});
					await promise;
				}
			},
			stop: () => {},
		};
		const server = Bun.serve<{ path: string }>({
			port: 0,
			fetch(req, srv) {
				return srv.upgrade(req, { data: { path: new URL(req.url).pathname } })
					? undefined
					: new Response("upgrade required", { status: 426 });
			},
			websocket: {
				open(ws) {
					s.conns.push({ ws, received: [], closed: false, path: ws.data.path });
					ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 1_000 } }));
					s.notify();
				},
				message(ws, raw) {
					const index = s.conns.findIndex((c) => c.ws === ws);
					const frame = JSON.parse(String(raw)) as Frame;
					s.conns[index]?.received.push(frame);
					if (frame.op === 2 || frame.op === 6) s.onSession(index);
					s.notify();
				},
				close(ws) {
					const conn = s.conns.find((c) => c.ws === ws);
					if (conn) conn.closed = true;
					s.notify();
				},
			},
		});
		s.port = server.port ?? 0;
		s.stop = () => void server.stop(true);
		return s;
	}

	const ready = (port: number) => ({
		op: 0,
		t: "READY",
		s: 1,
		d: {
			v: 10,
			session_id: "sess-1",
			resume_gateway_url: `ws://localhost:${port}/resume`,
			user: { id: BOT, bot: true },
			application: { id: "600000000000000001" },
		},
	});

	class ManualTimers implements GatewayTimers {
		#seq = 0;
		readonly pending = new Map<number, number>();
		set(_fn: () => void, ms: number): unknown {
			this.#seq += 1;
			this.pending.set(this.#seq, ms);
			return this.#seq;
		}
		clear(handle: unknown): void {
			this.pending.delete(handle as number);
		}
	}

	let server: Server | undefined;
	let gateway: DiscordGateway | undefined;
	let transport: DiscordSocketTransport | undefined;

	afterEach(async () => {
		gateway?.stop();
		await transport?.stop();
		server?.stop();
		gateway = undefined;
		transport = undefined;
		server = undefined;
	});

	const noHandlers: DiscordHandlers = { message: async () => {}, interaction: async () => {} };

	describe("5. a stopped gateway or transport cannot be revived on a stale session", () => {
		test("start() after stop() identifies anew and resolves", async () => {
			const srv = startServer();
			server = srv;
			srv.onSession = (index) => {
				const resume = srv.conns[index]?.received.some((f) => f.op === 6) === true;
				srv.conns[index]?.ws.send(JSON.stringify(resume ? { op: 0, t: "RESUMED", s: 2, d: {} } : ready(srv.port)));
			};
			const gw = new DiscordGateway({
				token: TOKEN,
				url: `ws://localhost:${srv.port}/gateway`,
				handlers: noHandlers,
				timers: new ManualTimers(),
				backoffBaseMs: 100,
				backoffMaxMs: 1_000,
			});
			gateway = gw;
			await gw.start();
			gw.stop();
			expect(gw.session().sessionId).toBeUndefined();
			await gw.start();
			expect(srv.conns).toHaveLength(2);
			expect(srv.conns[1]?.received.map((f) => f.op)).toContain(2);
			expect(srv.conns[1]?.received.map((f) => f.op)).not.toContain(6);
		});

		test("a second start() on a running transport is refused and opens no second socket", async () => {
			const srv = startServer();
			server = srv;
			srv.onSession = (index) => srv.conns[index]?.ws.send(JSON.stringify(ready(srv.port)));
			const fetchImpl = (async () =>
				new Response(JSON.stringify({ url: `ws://localhost:${srv.port}/gateway` }), {
					headers: { "content-type": "application/json" },
				})) as unknown as typeof fetch;
			transport = new DiscordSocketTransport({ botToken: TOKEN }, { baseUrl: "http://localhost/api/v10", fetchImpl });
			await transport.start(noHandlers);
			await expect(transport.start(noHandlers)).rejects.toThrow();
			await srv.until(() => srv.conns.length >= 1);
			expect(srv.conns).toHaveLength(1);
			expect(srv.conns[0]?.closed).toBe(false);
		});
	});

	describe("6. an inject preview's code span shows no entity", () => {
		test("`a<b` stays a<b", () => {
			const shown = mrkdwnToDiscord(`> ${escapeDiscordMarkdown("`a<b`")}`);
			expect(shown).not.toContain("&lt;");
			expect(shown).toContain("a<b");
		});
	});

	describe("8. splitCards follows the shared fence rule", () => {
		test("a fence closed on its own line opens nothing: the card after it is a card", () => {
			const body = ["앞", "```js let a = 1;```", "```card", '{"title":"t"}', "```"].join("\n");
			expect(splitCards(body).map((s) => s.kind)).toEqual(["text", "card"]);
		});
		test("a card line indented inside nothing and a longer fence quoting a card stay as before", () => {
			const body = ["````", "```card", "{}", "```", "````"].join("\n");
			expect(splitCards(body).map((s) => s.kind)).toEqual(["text"]);
		});
	});

	describe("9. repeated Reconnect / Invalid Session does not storm", () => {
		for (const [name, frame] of [
			["op 7", { op: 7, d: null }],
			["op 9 d:true", { op: 9, d: true }],
		] as const) {
			test(`${name} frames after every session are throttled`, async () => {
				const srv = startServer();
				server = srv;
				srv.onSession = (index) => {
					const conn = srv.conns[index];
					if (conn === undefined) return;
					const resume = conn.received.some((f) => f.op === 6);
					if (!resume) conn.ws.send(JSON.stringify(ready(srv.port)));
					// A replaying proxy: every session is answered with the frame again, up to a cap that ends a storm.
					if (srv.conns.length < 20) conn.ws.send(JSON.stringify(frame));
				};
				const timers = new ManualTimers();
				const gw = new DiscordGateway({
					token: TOKEN,
					url: `ws://localhost:${srv.port}/gateway`,
					handlers: noHandlers,
					timers,
					random: () => 0.25,
					backoffBaseMs: 100,
					backoffMaxMs: 1_000,
				});
				gateway = gw;
				void gw.start().catch(() => {});
				await srv.until(() => srv.conns[1]?.closed === true);
				// The throttled reconnect wait: the backoff base (100) or the 1-5 s invalid-session wait (random 0.25 -> 2000).
				await srv.until(
					() => [...timers.pending.values()].some((ms) => ms === 100 || ms === 2_000) || srv.conns.length >= 20,
				);
				expect(srv.conns.length).toBeLessThan(20);
				expect(srv.conns).toHaveLength(2);
				if (name === "op 9 d:true") {
					const [wait] = [...timers.pending.values()];
					expect(wait).toBeGreaterThanOrEqual(1_000);
					expect(wait).toBeLessThanOrEqual(5_000);
				}
			});
		}
	});

	describe("10. a million-row table renders", () => {
		test("tableToAscii does not overflow the argument stack", () => {
			const rows = Array.from({ length: 1_000_000 }, () => ["x"]);
			expect(() => tableToAscii({ headers: ["h"], rows })).not.toThrow();
		});
	});
});

describe("qa-residue-status", () => {
	const INTERVAL_MS = 15_000;
	const THREAD = "C1/P1";
	const ORIGIN = "discord/dm/u1";
	const progress = (tools: number): TurnProgress => ({ tools, recentTools: [], steers: 0, retries: 0 });

	/** A platform whose running edits stay in flight until the test settles them (`true` = rate limited). */
	function harness(): {
		tracker: StatusTracker;
		clock: { at: number };
		edits: Array<(limited: boolean) => void>;
	} {
		const clock = { at: 0 };
		const edits: Array<(limited: boolean) => void> = [];
		const platform: StatusPlatform = {
			create: async (entry: StatusEntry) => {
				entry.statusChannel = "c1";
				entry.statusId = "s1";
			},
			edit: () => {
				const { promise, resolve } = Promise.withResolvers<boolean>();
				edits.push(resolve);
				return promise;
			},
			remove: async () => false,
			removeEyes: async () => false,
			addMark: async () => false,
		};
		const tracker = new StatusTracker({ platform, clock: { now: () => clock.at }, intervalMs: INTERVAL_MS });
		return { tracker, clock, edits };
	}

	async function begin(tracker: StatusTracker): Promise<void> {
		await tracker.begin(THREAD, ORIGIN, {
			channel: "c1",
			root: "r1",
			reaction: { channelId: "c1", messageId: "m1" },
			showStatus: true,
			setup: Promise.resolve(),
		});
	}

	/** The edit promises stay pending until the test settles them, so draining the queue cannot change the count. */
	async function drain(): Promise<void> {
		for (let hop = 0; hop < 32; hop++) await Promise.resolve();
	}

	describe("status (qa residue: a burst of progress events)", () => {
		test("a burst of progress events sends one status edit, not one per event", async () => {
			const { tracker, clock, edits } = harness();
			await begin(tracker);
			clock.at = INTERVAL_MS + 1;
			const burst = Array.from({ length: 16 }, (_, index) => tracker.setProgress(THREAD, ORIGIN, progress(index + 1)));
			await drain();
			expect(edits.length).toBe(1);
			for (const settle of edits) settle(false);
			await Promise.all(burst);
			expect(edits.length).toBe(1);
		});

		test("a rate-limited status edit is retried by the next tick", async () => {
			const { tracker, clock, edits } = harness();
			await begin(tracker);
			clock.at = INTERVAL_MS + 1;
			const first = tracker.setProgress(THREAD, ORIGIN, progress(1));
			await drain();
			expect(edits.length).toBe(1);
			edits[0]?.(true);
			await first;
			const tick = tracker.tick();
			await drain();
			expect(edits.length).toBe(2);
			edits[1]?.(false);
			await tick;
			// The edit went out: the cadence starts over and the next tick inside the interval sends nothing.
			await tracker.tick();
			expect(edits.length).toBe(2);
		});
	});
});
