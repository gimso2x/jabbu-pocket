import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordChannel } from "../src/discord/channel";
import type { CreateMessageArgs } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { ApprovalBroker, type ApprovalStore, approvalActionId } from "../src/safety/approval";
import { openStore, type Store } from "../src/store/db";
import { CardTransport, ManualTimers } from "./helpers/approval-timers";
import { CHANNEL, GUILD, OWNER } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";

const ESC = "700000000000000055";
const THREAD = "700000000000000077";
const MINUTE = 60_000;
/** The reminder of a default 30-minute card: 10 minutes before the deadline. */
const DEFAULT_REMINDER_MS = 20 * MINUTE;
const origin = { originKey: `discord/ch/${CHANNEL}/t/${THREAD}`, channel: CHANNEL, threadTs: THREAD };

/** `reminded` resolves with the first message that carries the reminder mark. */
class ReminderTransport extends CardTransport {
	readonly reminded = Promise.withResolvers<CreateMessageArgs>();

	override async createMessage(args: CreateMessageArgs): Promise<{ id: string }> {
		const posted = await super.createMessage(args);
		if (args.content?.includes("⏰")) this.reminded.resolve(args);
		return posted;
	}

	reminders(): CreateMessageArgs[] {
		return this.calls.flatMap((call) =>
			call.method === "createMessage" && call.content?.includes("⏰") ? [call] : [],
		);
	}
}

/** A platform that has no permalink for the card. */
class NoLinkChannel extends DiscordChannel {
	override async permalink(): Promise<string | undefined> {
		return undefined;
	}
}

describe("approval reminder before the deadline", () => {
	let dir: string;
	let store: Store;
	let transport: ReminderTransport;
	let timers: ManualTimers;
	let lines: string[];
	let onLine: (() => void) | undefined;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-approval-reminder-"));
		store = openStore({ path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
		transport = new ReminderTransport();
		transport.setChannel({ id: ESC, type: 0, guildId: GUILD });
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		timers = new ManualTimers();
		lines = [];
		onLine = undefined;
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function broker(options: { timeoutMs?: number; escalation?: boolean; link?: boolean } = {}): ApprovalBroker {
		const Channel = options.link === false ? NoLinkChannel : DiscordChannel;
		return new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(new Channel(transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			...(options.escalation ? { escalationChannel: { discord: ESC } } : {}),
			...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
			log: createLogger({
				sink: (line) => {
					lines.push(line);
					onLine?.();
				},
				clock: { now: () => 0 },
				redact,
			}),
			store: store as unknown as ApprovalStore,
			clock: { now: () => 2_000 },
			timers,
		});
	}

	/** Resolves once the log carries `event` (the test timeout bounds it). */
	function logged(event: string): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		onLine = () => {
			if (lines.some((line) => line.includes(`event=${event} `))) resolve();
		};
		onLine();
		return promise;
	}

	/** Asks and waits until the buttons are up and the broker reported the request. */
	async function ask(b: ApprovalBroker, summary = "rm -rf build", options: Parameters<ApprovalBroker["ask"]>[2] = {}) {
		const result = b.ask(CHANNEL, summary, options);
		const ts = await transport.shown.promise;
		await logged("approval_requested");
		return { result, ts };
	}

	const click = (b: ApprovalBroker, ts: string, decision: "approve" | "deny" = "approve", channel = CHANNEL) =>
		b.handleAction({ actionId: approvalActionId(decision, channel, ts), userId: OWNER });

	test("calls the owner once where the card is, with one short summary line, the deadline and the card link", async () => {
		const b = broker({ escalation: true });
		const long = `force push main\n${"가".repeat(600)}\n끝`;
		const result = b.ask(CHANNEL, long, { origin });
		const ts = await transport.shown.promise;
		await logged("approval_mirrored");
		expect(timers.delays).toContain(DEFAULT_REMINDER_MS);
		timers.fire(await timers.armed(DEFAULT_REMINDER_MS));
		const reminder = await transport.reminded.promise;
		expect(reminder.channelId).toBe(ESC);
		expect(reminder.messageReference).toBeUndefined();
		expect(reminder.allowedMentions).toEqual({ parse: [], users: [OWNER] });
		const [head, summary, ...rest] = (reminder.content ?? "").split("\n");
		expect(rest).toEqual([]);
		expect(head).toStartWith(`<@${OWNER}> ⏰ `);
		// The deadline is 30 minutes after the clock's 2 s, in the bot's zone.
		expect(head).toContain("09:30");
		expect(summary).toStartWith("force push main 가가");
		expect(summary).not.toContain("끝");
		expect((summary ?? "").length).toBeLessThan(400);
		expect(summary).toContain(`https://discord.com/channels/${GUILD}/${ESC}/`);
		expect(summary).toContain(ts);
		expect(click(b, ts, "approve", ESC)).toBe(true);
		expect(await result).toBe("approved");
		expect(transport.reminders()).toHaveLength(1);
		expect(timers.callbacks.size).toBe(0);
	});

	test("a card without a link still reads whole", async () => {
		const b = broker({ link: false });
		const { result, ts } = await ask(b);
		expect(timers.delays).toContain(DEFAULT_REMINDER_MS);
		timers.fire(await timers.armed(DEFAULT_REMINDER_MS));
		const reminder = await transport.reminded.promise;
		expect(reminder.channelId).toBe(CHANNEL);
		const [, summary] = (reminder.content ?? "").split("\n");
		expect(summary).toBe("rm -rf build");
		click(b, ts);
		await result;
	});

	test("a card closed by a button, a reply or an abort says nothing and leaves no timer", async () => {
		for (const close of ["button", "reply", "abort"] as const) {
			transport.shown = Promise.withResolvers<string>();
			lines = [];
			const b = broker();
			const abort = new AbortController();
			const { result, ts } = await ask(b, "rm -rf build", { origin, signal: abort.signal });
			const reminder = [...timers.callbacks.values()].at(-1);
			if (close === "button") click(b, ts);
			else if (close === "reply") b.handleCardReply({ approvalId: `${CHANNEL}:${ts}`, ts: "1.1", text: "잠깐" });
			else abort.abort();
			// The timer fires in the same tick the card closed, before the wait cleared it.
			reminder?.();
			await result;
			expect(timers.callbacks.size).toBe(0);
		}
		expect(transport.reminders()).toEqual([]);
	});

	test("a card that timed out or was cut for a restart says nothing", async () => {
		const timedOut = broker();
		const first = await ask(timedOut);
		// The expiry fires first, then whatever else is armed.
		timers.fireAll();
		expect(await first.result).toBe("timeout");
		expect(timers.callbacks.size).toBe(0);

		transport.shown = Promise.withResolvers<string>();
		lines = [];
		const b = broker();
		const { result } = await ask(b);
		expect(await b.cancelForRestart()).toBe(1);
		// The card is cut but still waiting: the last timer armed is its reminder.
		[...timers.callbacks.values()].at(-1)?.();
		b.settleCutWaits();
		expect(await result).toBe("timeout");
		expect(timers.callbacks.size).toBe(0);
		expect(transport.reminders()).toEqual([]);
	});

	test("no reminder when the whole limit is 20 minutes or less", async () => {
		for (const timeoutMs of [20 * MINUTE, 5 * MINUTE]) {
			transport.shown = Promise.withResolvers<string>();
			lines = [];
			timers = new ManualTimers();
			const b = broker({ timeoutMs });
			const { result } = await ask(b);
			expect(timers.delays).toEqual([timeoutMs]);
			timers.fireAll();
			expect(await result).toBe("timeout");
		}
		expect(transport.reminders()).toEqual([]);
	});

	test("a failed reminder post is logged and the card is still approved", async () => {
		const b = broker();
		const { result, ts } = await ask(b);
		expect(timers.delays).toContain(DEFAULT_REMINDER_MS);
		transport.failNext.createMessage = [new Error("discord_http_500")];
		timers.fire(await timers.armed(DEFAULT_REMINDER_MS));
		await logged("approval_reminder_failed");
		expect(click(b, ts)).toBe(true);
		expect(await result).toBe("approved");
		// The one attempt that failed; nothing posts it again.
		expect(transport.reminders()).toHaveLength(1);
	});
});
