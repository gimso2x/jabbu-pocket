// `followup arm|disarm`, `inject --followup-id` and the TTL sweep against a real daemon on a fake Discord and a fake clock.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Daemon } from "../src/daemon/daemon";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { closeFollowupOnIngest } from "../src/daemon/daemon-followups";
import { callDaemon } from "../src/daemon/ipc";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { GUILD, makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { daemonTestOptions } from "./helpers/disk";

const CHANNEL = "111111111111111111"; // gitleaks:allow (fake snowflake)
const THREAD = "222222222222222222"; // gitleaks:allow (fake snowflake)
const DM = "123456789012345678"; // gitleaks:allow (fake snowflake)
const ORIGIN = `discord/ch/${CHANNEL}`;
const THREAD_REF = `${CHANNEL}:${THREAD}`;
const T0 = 1_800_000_000_000;

let home: TestHome;
let clock: { t: number; now(): number };
let transport: WaitingDiscordTransport;
let daemon: Daemon | undefined;
let logs: string[];

function newTransport(threadName: string): WaitingDiscordTransport {
	const made = new WaitingDiscordTransport();
	made.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
	made.setChannel({ id: DM, type: 1 });
	made.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD, name: threadName });
	return made;
}

async function boot(over: WaitingDiscordTransport): Promise<Daemon> {
	const sessions = new FakeSessionStore();
	const started = new Daemon({
		...daemonTestOptions(),
		config: home.config,
		channels: [new DiscordBinding(new DiscordChannel(over, { ownerUserId: OWNER }))],
		clock,
		log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
		ompVersion: "omp-test 0",
		bootId: "boot",
		sweepMs: 3_600_000,
		driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
	});
	await started.start();
	return started;
}

beforeEach(async () => {
	home = makeHome("jabbu-followup-wait-");
	clock = {
		t: T0,
		now() {
			return this.t;
		},
	};
	logs = [];
	transport = newTransport("[waiting] 로그 회전");
	daemon = await boot(transport);
});

afterEach(async () => {
	await daemon?.stop();
	home.remove();
});

const ipc = (request: Record<string, unknown>): Promise<unknown> =>
	callDaemon((daemon as Daemon).socketPath, request, 10_000);
const arm = (extra: Record<string, unknown> = {}) =>
	ipc({ op: "followup_arm", origin: ORIGIN, thread: THREAD, label: "코드 지도", ...extra });
const inject = (text: string, followupId?: number, thread: string = THREAD) =>
	ipc({ op: "inject", origin: ORIGIN, thread, asOwner: true, text, followupId });
const open = (): number => (daemon as Daemon).store.followups.openCount(THREAD_REF);
const titles = (over = transport): (string | undefined)[] =>
	over.calls.flatMap((call) => (call.method === "patchChannel" && call.channelId === THREAD ? [call.name] : []));
const warnings = (over = transport) => over.posts((text) => text.includes("자동 후속이"));

describe("notify", () => {
	test("posts the line in the thread by code, answers an opRef, and leaves the title as it is", async () => {
		const answer = (await ipc({
			op: "notify",
			origin: ORIGIN,
			thread: THREAD,
			text: "[진행] 2/5 단계",
			stamp: "20261207-120000",
		})) as { ok: boolean; opRef: string };
		expect(answer).toEqual({ ok: true, opRef: "notify:20261207-120000" });
		await transport.waitForPosts((text) => text.includes("[진행] 2/5 단계"));
		expect(titles()).toEqual([]);
		// The same stamp posts nothing more.
		await ipc({ op: "notify", origin: ORIGIN, thread: THREAD, text: "[진행] 2/5 단계", stamp: "20261207-120000" });
		expect(transport.posts((text) => text.includes("[진행] 2/5 단계"))).toHaveLength(1);
	});
});

describe("followup arm / disarm", () => {
	test("arm answers an id and opens a row; two arms in one thread are two rows", async () => {
		const first = (await arm()) as { ok: boolean; id: number };
		const second = (await arm()) as { ok: boolean; id: number };
		expect(first.ok).toBe(true);
		expect(second.id).not.toBe(first.id);
		expect(open()).toBe(2);
	});

	test.each([
		["a DM", { origin: `discord/dm/${DM}` }],
		["a top-level post (no thread)", { thread: undefined }],
		["a thread origin", { origin: `${ORIGIN}/t/${THREAD}` }],
		["a thread that is not a message id", { thread: "abc" }],
		["an empty label", { label: "  " }],
		["a ttl of 0", { ttlMin: 0 }],
	])("arm refuses %s", async (_name, extra) => {
		const answer = (await arm(extra)) as { ok: boolean; error?: string };
		expect(answer.ok).toBe(false);
		expect(open()).toBe(0);
	});

	test("disarm closes the row and a displayed [waiting] ends as [done]; a second disarm is refused", async () => {
		const { id } = (await arm()) as { id: number };
		const answer = await ipc({ op: "followup_disarm", id });
		expect(answer).toEqual({ ok: true });
		expect(open()).toBe(0);
		expect(titles()).toEqual(["[done] 로그 회전"]);
		expect(((await ipc({ op: "followup_disarm", id })) as { ok: boolean }).ok).toBe(false);
	});

	test("disarm of one of two rows keeps [waiting]", async () => {
		const { id } = (await arm()) as { id: number };
		await arm();
		await ipc({ op: "followup_disarm", id });
		expect(open()).toBe(1);
		expect(titles()).toEqual([]);
	});
});

describe("inject --followup-id and /new, !stop", () => {
	test("the id closes only its row, at ingest; a row armed afterwards stays open", async () => {
		const first = (await arm()) as { id: number };
		await arm();
		expect(((await inject("[자동 후속] 코드 지도 끝남", first.id)) as { ok: boolean }).ok).toBe(true);
		expect(open()).toBe(1);
		await arm({ label: "연쇄" });
		expect(open()).toBe(2);
	});

	test("the close settles the thread, so a turn that ended before it does not leave [waiting]", async () => {
		const settled: string[] = [];
		const row = { threadRef: THREAD_REF };
		const ctx = {
			store: { followups: { close: (id: number) => (id === 7 ? row : undefined) } },
			clock,
			adapters: new Map([["discord", { settleThread: async (ref: string) => void settled.push(ref) }]]),
			log: createLogger({ sink: () => {}, clock, redact }),
		} as unknown as DaemonContext;
		await closeFollowupOnIngest(ctx, 7);
		expect(settled).toEqual([THREAD_REF]);
		// A row already closed (or no id) settles nothing.
		await closeFollowupOnIngest(ctx, 8);
		await closeFollowupOnIngest(ctx, undefined);
		expect(settled).toEqual([THREAD_REF]);
	});

	test("a refused inject leaves the row open", async () => {
		const { id } = (await arm()) as { id: number };
		expect(((await inject("x", id, "not-an-id")) as { ok: boolean }).ok).toBe(false);
		expect(open()).toBe(1);
	});

	test.each(["!stop", "!new"])("%s in the thread closes every open row and the title ends [done]", async (command) => {
		await arm();
		await arm();
		await inject(command);
		expect(open()).toBe(0);
		await transport.waitForCall((call) => call.method === "patchChannel" && call.name === "[done] 로그 회전");
	});
});

describe("the turn cycle of an armed thread", () => {
	const named = (word: string) => (call: { method: string; name?: string }) =>
		call.method === "patchChannel" && call.name === `[${word}] 로그 회전`;

	test("turn end → [waiting]; the owner's message → [working] → [waiting]; inject --followup-id → [working] → [done]", async () => {
		const { id } = (await arm()) as { id: number };
		const send = (text: string, followupId?: number) => inject(text, followupId);
		await send("백그라운드 걸어 둘게");
		await transport.waitForCall(named("working"));
		await transport.waitForCall(named("waiting"));
		await send("그동안 하나 더");
		await transport.waitForCall(
			(call) =>
				titles().filter((name) => name === "[waiting] 로그 회전").length === 2 && call.method === "patchChannel",
		);
		expect(titles()).toEqual([
			"[working] 로그 회전",
			"[waiting] 로그 회전",
			"[working] 로그 회전",
			"[waiting] 로그 회전",
		]);
		await send("[자동 후속] 코드 지도 끝남", id);
		await transport.waitForCall(named("done"));
		expect(open()).toBe(0);
		expect(titles().at(-1)).toBe("[done] 로그 회전");
	});

	test("two rows in the thread: the follow-up closing one leaves the thread [waiting] after its turn", async () => {
		const { id } = (await arm()) as { id: number };
		await arm({ label: "연쇄" });
		await inject("후속", id);
		await transport.waitForCall(named("working"));
		await transport.waitForCall(named("waiting"));
		expect(open()).toBe(1);
		expect(titles()).toEqual(["[working] 로그 회전", "[waiting] 로그 회전"]);
	});
});

describe("TTL expiry", () => {
	test("a due row closes with one warning line and the thread ends [done]; a rescan and a restart warn no more", async () => {
		await arm({ ttlMin: 1 });
		await (daemon as Daemon).sweep();
		expect(open()).toBe(1);
		expect(warnings()).toHaveLength(0);
		clock.t += 61 * 60_000;
		await (daemon as Daemon).sweep();
		await transport.waitForPosts((text) => text.includes("코드 지도 자동 후속이 1분 안에 안 왔습니다"));
		expect(open()).toBe(0);
		expect(titles()).toEqual(["[done] 로그 회전"]);
		await (daemon as Daemon).sweep();
		expect(warnings()).toHaveLength(1);
		// A restart: a fresh adapter with an empty channel cache finds the row closed and posts nothing.
		await (daemon as Daemon).stop();
		const restarted = newTransport("[waiting] 로그 회전");
		daemon = await boot(restarted);
		await daemon.sweep();
		await daemon.sweep();
		expect(warnings(restarted)).toHaveLength(0);
		expect(titles(restarted)).toEqual([]);
	});

	test("after a restart with an empty channel cache a due row still ends [done] and warns once", async () => {
		await arm({ ttlMin: 1 });
		await (daemon as Daemon).stop();
		clock.t += 2 * 60_000;
		const restarted = newTransport("[waiting] 로그 회전");
		daemon = await boot(restarted);
		await daemon.sweep();
		await restarted.waitForPosts((text) => text.includes("자동 후속이"));
		expect(titles(restarted)).toEqual(["[done] 로그 회전"]);
		await daemon.sweep();
		expect(warnings(restarted)).toHaveLength(1);
	});

	test("an unexpired row keeps the thread [waiting] after a sibling expired", async () => {
		await arm({ ttlMin: 1 });
		await arm({ ttlMin: 600 });
		clock.t += 61 * 60_000;
		await (daemon as Daemon).sweep();
		expect(open()).toBe(1);
		expect(titles()).toEqual([]);
	});
});
