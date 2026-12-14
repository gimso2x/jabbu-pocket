import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { OriginMailbox } from "../src/core/mailbox";
import { platformOfThreadRef } from "../src/core/normalize";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import { originDirName } from "../src/core/origin-dir";
import {
	type ChatOriginRef,
	type ChatPlatform,
	chatOriginKey,
	chatPlatformOf,
	GRAMMAR,
	parseChatOrigin,
	platformOfConversationId,
	REMOVED_PLATFORM_PREFIXES,
} from "../src/core/origin-key";
import { IDLE_STOP_MS, type InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";

describe("platformOfConversationId / platformOfThreadRef", () => {
	test.each([
		["123456789012345678", "discord"],
		["t0123456789abcdef", undefined],
		["C0ESCALATE1", undefined],
		["D1", undefined],
		["", undefined],
		["-1001", undefined],
		["c1", undefined],
		["C-1", undefined],
	])("%p → %p", (id, platform) => {
		expect(platformOfConversationId(id)).toBe(platform as ChatPlatform | undefined);
	});

	test("a thread ref's conversation decides its platform; a ref without a colon has none", () => {
		expect(platformOfThreadRef("C1:1.2")).toBeUndefined();
		expect(platformOfThreadRef("111:222")).toBe("discord");
		expect(platformOfThreadRef("nocolon")).toBeUndefined();
	});

	test("a removed-platform (Slack) origin is no chat origin, whatever its conversation looks like", () => {
		expect(parseChatOrigin("slack/ch/C1")).toBeUndefined();
		expect(parseChatOrigin("slack/ch/123")).toBeUndefined();
		expect(parseChatOrigin("slack/dm/1D")).toBeUndefined();
		expect(REMOVED_PLATFORM_PREFIXES).toEqual(["slack/", "teams/"]);
	});

	test("a removed-platform (Teams) origin is no chat origin and names no platform", () => {
		expect(parseChatOrigin("teams/ch/t0123456789abcdef/t/1793316153495")).toBeUndefined();
		expect(parseChatOrigin("teams/dm/t0123456789abcdef")).toBeUndefined();
		expect(chatPlatformOf("teams/dm/t0123456789abcdef")).toBeUndefined();
	});

	test("the platform answer is GRAMMAR's conversation pattern itself, so parseChatOrigin and it never disagree", () => {
		for (const id of [
			"C0ESCALATE1",
			"D1",
			"U1",
			"123456789012345678",
			"t0123456789abcdef",
			"",
			"-1001",
			"c1",
			"C-1",
			"1D",
		]) {
			const platform = platformOfConversationId(id);
			expect(GRAMMAR.discord.conversation.test(id)).toBe(platform === "discord");
			if (platform !== undefined) expect(parseChatOrigin(`${platform}/dm/${id}`)?.platform).toBe(platform);
		}
	});

	test("no file in src defines its own Discord conversation-id pattern", () => {
		const root = join(import.meta.dir, "..", "src");
		const files = (readdirSync(root, { recursive: true }) as string[]).filter((file) => file.endsWith(".ts"));
		const owners = files.filter((file) => readFileSync(join(root, file), "utf8").includes("/^[0-9]{1,20}$/"));
		expect(owners).toEqual(["core/origin-key.ts"]);
	});
});

describe("parseChatOrigin / chatOriginKey", () => {
	const valid: Array<[string, ChatOriginRef]> = [
		["discord/dm/111", { platform: "discord", kind: "dm", conversationId: "111" }],
		["discord/ch/111", { platform: "discord", kind: "ch", conversationId: "111" }],
		["discord/ch/111/t/222", { platform: "discord", kind: "ch", conversationId: "111", threadId: "222" }],
	];

	test.each(valid)("%s parses and round-trips", (key, ref) => {
		expect(parseChatOrigin(key)).toEqual(ref);
		expect(chatOriginKey(ref)).toBe(key);
		const parsed = parseChatOrigin(key);
		expect(parsed === undefined ? undefined : chatOriginKey(parsed)).toBe(key);
	});

	test.each([
		"monitor/x",
		"jabbu/work/a",
		"discord/ch/",
		"discord/xx/111",
		"discord/ch/111/t/",
		"line/dm/1",
		"telegram/dm/42",
	])("%s is not a chat origin", (key) => {
		expect(parseChatOrigin(key)).toBeUndefined();
	});

	test("conversationId is the channel of DM, channel and thread origins; non-chat origins have none", () => {
		expect(parseChatOrigin("discord/ch/111/t/100")?.conversationId).toBe("111");
		expect(parseChatOrigin("discord/ch/111")?.conversationId).toBe("111");
		expect(parseChatOrigin("discord/dm/222")?.conversationId).toBe("222");
		expect(parseChatOrigin("jabbu/work/lane")?.conversationId).toBeUndefined();
	});

	test("an id with no plausible length (4000 characters) is no conversation of any platform", () => {
		expect(parseChatOrigin(`discord/dm/${"1".repeat(4001)}`)).toBeUndefined();
		expect(parseChatOrigin(`discord/dm/${"1".repeat(21)}`)).toBeUndefined();
		expect(parseChatOrigin("discord/dm/123456789012345678")?.conversationId).toBe("123456789012345678");
	});

	test("chatPlatformOf names the namespace even of keys outside the id grammar", () => {
		expect(chatPlatformOf("discord/channel/111")).toBe("discord");
		expect(chatPlatformOf("slack/ch/C1")).toBeUndefined();
		expect(chatPlatformOf("telegram/dm/42")).toBeUndefined();
		expect(chatPlatformOf("monitor/3")).toBeUndefined();
		expect(chatPlatformOf("slack")).toBeUndefined();
	});
});

describe("chatOriginKey id grammar", () => {
	test("an id outside the platform grammar is refused: its key would never parse back, or read as another origin", () => {
		// `1/t/2` as a conversation id used to build `discord/ch/1/t/2`, the key of channel 1's thread 2.
		expect(() => chatOriginKey({ platform: "discord", kind: "ch", conversationId: "1/t/2" })).toThrow(
			/chat origin id outside the discord grammar/,
		);
		expect(() => chatOriginKey({ platform: "discord", kind: "ch", conversationId: "111", threadId: "t/2" })).toThrow(
			/chat origin id outside the discord grammar/,
		);
		// The web grammar names its ids `w_…`; a bare number is not one.
		expect(() => chatOriginKey({ platform: "web", kind: "dm", conversationId: "123" })).toThrow(
			/chat origin id outside the web grammar/,
		);
	});

	test("an id inside the grammar still builds the key that parses back", () => {
		const ref = { platform: "discord" as const, kind: "ch" as const, conversationId: "111", threadId: "222" };
		expect(chatOriginKey(ref)).toBe("discord/ch/111/t/222");
		expect(parseChatOrigin(chatOriginKey(ref))).toEqual(ref);
	});
});

describe("origin-dir", () => {
	// The 2026-12-09 lane whose session dir failed with ENAMETOOLONG (279 encoded bytes).
	const LONG_LANE = "jabbu/work/다이어트-16-9-현황판-요청-미리보기를-빌드-사이에도-재사용하기-비밀값";

	describe("originDirName", () => {
		test("a key that fits one path component keeps its plain encoded name", () => {
			const key = "jabbu/work/다이어트-16-8-현황판-피어-db-읽기-연결을-빌드-사이에-열어-두기";
			expect(encodeURIComponent(key).length).toBe(238);
			expect(originDirName(key)).toBe(encodeURIComponent(key));
			expect(originDirName("discord/ch/C0123456789")).toBe("discord%2Fch%2FC0123456789");
		});

		test("a longer key is shortened under 255 bytes, decodes to its head, and stays distinct per key", () => {
			const name = originDirName(LONG_LANE);
			expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
			expect(name).toMatch(/~[0-9a-f]{16}$/);
			const head = decodeURIComponent(name.replace(/~[0-9a-f]{16}$/, ""));
			expect(LONG_LANE.startsWith(head)).toBe(true);
			expect(head.startsWith("jabbu/work/다이어트")).toBe(true);
			expect(originDirName(LONG_LANE)).toBe(name);
			expect(originDirName(`${LONG_LANE}-2`)).not.toBe(name);
		});

		test("the session dir of a long lane key can be created", () => {
			const root = mkdtempSync(join(tmpdir(), "origin-dir-"));
			try {
				const dir = sessionDirFor(root, LONG_LANE, 2);
				mkdirSync(dir, { recursive: true });
				expect(basename(dir)).toBe("e2");
				expect(basename(dirname(dir))).toBe(originDirName(LONG_LANE));
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	});
});

describe("origin-eviction", () => {
	class Clock {
		t = Date.now();
		now(): number {
			return this.t;
		}
	}

	const ORIGIN = "discord/ch/300000000000000001";
	const REF = "300000000000000001:400000000000000222";

	function msg(platformMessageId: string, text: string): InboundRecord {
		return { platformMessageId, originKey: ORIGIN, ownerVerified: true, text, threadRef: REF };
	}

	let dir: string;
	let clock: Clock;
	let store: Store;
	let router: OriginRouter;
	let drivers: FakeOmpDriver[];
	const sessionStore = new FakeSessionStore();

	function buildRouter(): OriginRouter {
		return new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: createLogger({ sink: () => undefined, clock, redact }),
			statusProvider: () => "status: ok",
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({
					sessionDir,
					store: sessionStore,
					holdTurns: true,
					pid: 4242,
				});
				drivers.push(driver);
				return driver;
			},
		});
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-origin-eviction-"));
		clock = new Clock();
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		drivers = [];
		router = buildRouter();
	});

	afterEach(async () => {
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	describe("origin mailbox eviction (round-26 perf F1)", () => {
		test("an idle sweep drops a mailbox whose origin row is gone; a later message gets a fresh mailbox", async () => {
			const first = router.mailbox(ORIGIN);
			expect(store.getOrigin(ORIGIN)).toBeUndefined();
			await router.sweepIdle();
			expect(router.mailbox(ORIGIN)).not.toBe(first);
		});

		test("a mailbox with a live origin row survives the sweep", async () => {
			store.ensureOrigin(ORIGIN, sessionDirFor(join(dir, "sessions"), ORIGIN, 1));
			const mailbox = router.mailbox(ORIGIN);
			await router.sweepIdle();
			expect(router.mailbox(ORIGIN)).toBe(mailbox);
		});

		test("a running turn keeps its mailbox even when its origin row is gone", async () => {
			const mailbox = router.mailbox(ORIGIN);
			const routed = router.route(msg("C1:111.222", "첫 질문"));
			// The turn is held by the fake driver; the origin row exists by now.
			await routed;
			expect(drivers[0]).toBeDefined();
			expect(store.getOrigin(ORIGIN)).toBeDefined();
			// The GC deletes the row only when no inbound waits, but a row deleted mid-turn (a late GC race) must
			// not drop the mailbox under the running turn: remove it directly and sweep.
			const raw = new Database(join(dir, "jabbu.db"));
			try {
				raw.query("DELETE FROM origins WHERE origin_key = ?").run(ORIGIN);
			} finally {
				raw.close();
			}
			expect(store.getOrigin(ORIGIN)).toBeUndefined();
			await router.sweepIdle();
			expect(router.mailbox(ORIGIN)).toBe(mailbox);
			// Settle the turn, then the same sweep drops it.
			const driver = drivers[0] as FakeOmpDriver;
			const { promise, resolve } = Promise.withResolvers<void>();
			const off = driver.onFinal(() => {
				off();
				resolve();
			});
			driver.release();
			await promise;
			// The child stays resident after the turn; age it past the idle stop, then one sweep stops it and drops
			// the mailbox (the row is still gone).
			clock.t += IDLE_STOP_MS + 60_000;
			await router.sweepIdle();
			expect(router.mailbox(ORIGIN)).not.toBe(mailbox);
		});
	});

	describe("mailbox state ompPid (round-26 perf F1)", () => {
		test("state.ompPid reports the live child's pid while a turn runs, and none after it settles", async () => {
			const mailbox: OriginMailbox = router.mailbox(ORIGIN);
			expect(mailbox.state.ompPid).toBeUndefined();
			await router.route(msg("C1:111.222", "첫 질문"));
			expect(mailbox.state.driverRunning).toBe(true);
			expect(mailbox.state.ompPid).toBe(4242);
			const driver = drivers[0] as FakeOmpDriver;
			const { promise, resolve } = Promise.withResolvers<void>();
			const off = driver.onFinal(() => {
				off();
				resolve();
			});
			driver.release();
			await promise;
			// The child stays resident after the turn; only the idle stop drops it (and its pid with it).
			clock.t += IDLE_STOP_MS + 60_000;
			await mailbox.sweepIdle();
			expect(mailbox.state.driverRunning).toBe(false);
			expect(mailbox.state.ompPid).toBeUndefined();
		});
	});
});
