import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordCallError, DiscordRateLimitedError } from "../src/channel/discord-errors";
import { type ThreadWord, withThreadWord } from "../src/channel/thread-word";
import { followupCommand, notifyCommand } from "../src/cli/notify";
import type { Daemon } from "../src/daemon/daemon";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { closeFollowupOnIngest } from "../src/daemon/daemon-followups";
import { callDaemon, IpcNotListening, type IpcServer, startIpcServer } from "../src/daemon/ipc";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import type { CreateMessageArgs, DiscordChannelInfo } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import {
	BOT,
	discordBinding,
	GUILD,
	makeHome,
	OWNER,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { runCliCapture } from "./helpers/daemon-process";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

function testClock(t = 1_800_000_000_000): { t: number; now(): number } {
	return {
		t,
		now() {
			return this.t;
		},
	};
}

function startAnswerIpc(
	home: TestHome,
	getAnswer: () => unknown,
): { requests: Record<string, unknown>[]; server: IpcServer } {
	const requests: Record<string, unknown>[] = [];
	const server = startIpcServer(join(home.dir, "jabbu.sock"), async (request) => {
		requests.push(request as Record<string, unknown>);
		return getAnswer();
	});
	return { requests, server };
}

// Owner-thread follow-up timers: the `followup arm --in/--at/--cron` input checks, the ledger's claim, the sweep's
// fire / expiry / restart / drain / failure paths against a real daemon on a fake Discord and a fake clock, the
// peer-reply close, `followup list`, the schema-17 migration and the CLI's argument forwarding.
describe("followup-timer", () => {
	const CHANNEL = "111111111111111111"; // gitleaks:allow (fake snowflake)
	const THREAD = "222222222222222222"; // gitleaks:allow (fake snowflake)
	const NEVER_THREAD = "333333333333333333"; // gitleaks:allow (fake snowflake)
	const PEER = "800000000000000001"; // gitleaks:allow (fake snowflake)
	const PEER_BOTS = [{ userId: PEER, name: "떡" }];
	const ORIGIN = `discord/ch/${CHANNEL}`;
	const THREAD_REF = `${CHANNEL}:${THREAD}`;
	const TITLE = "⏳ 로그 회전";
	const T0 = 1_800_000_000_000;
	const MIN = 60_000;
	const HOUR = 60 * MIN;
	const DAY = 24 * HOUR;
	const LABEL = "코드 지도";
	const NOTE = "점검해";
	/** The missed-occurrence notice text. */
	const MISSED = "발사가 끝까지 가지 못했습니다";
	const OTHER = "444444444444444444"; // gitleaks:allow (fake snowflake)
	const FOREIGN_THREAD = "555555555555555555"; // gitleaks:allow (fake snowflake)
	const TIMER_COLUMNS = [
		"due_at",
		"note",
		"cron",
		"zone",
		"set_at",
		"fired",
		"injected",
		"close_on_peer",
		"fired_marker_ts",
	];

	interface ArmAnswer {
		ok: boolean;
		id: number;
		error?: string;
		next?: string;
	}

	interface RawTimerRow {
		fired: number;
		injected: number;
		close_reason: string | null;
		closed_at: number | null;
	}

	/** A Discord fake a test can hook: a callback per post, channels whose lookups answer 404, and posts that throw. */
	class HookTransport extends WaitingDiscordTransport {
		onPost: ((text: string) => void) | undefined;
		readonly unreachable = new Set<string>();
		postError: Error | undefined;
		/** Throw `postError` only for posts whose text starts with this prefix; the rest post normally. */
		postErrorPrefix: string | undefined;
		/** Throw `postError` only for posts to this channel or thread id; the rest post normally. */
		postErrorChannel: string | undefined;

		override async createMessage(args: CreateMessageArgs): Promise<{ id: string }> {
			if (
				this.postError !== undefined &&
				(this.postErrorPrefix === undefined || (args.content ?? "").startsWith(this.postErrorPrefix)) &&
				(this.postErrorChannel === undefined || args.channelId === this.postErrorChannel)
			)
				throw this.postError;
			this.onPost?.(args.content ?? "");
			return super.createMessage(args);
		}

		override async getChannel(channelId: string): Promise<DiscordChannelInfo> {
			if (this.unreachable.has(channelId))
				throw new DiscordCallError("definitive", "discord_http_404:10003 Unknown Channel", 404, 10003);
			return super.getChannel(channelId);
		}
	}

	describe("timers on a daemon", () => {
		let home: TestHome;
		let clock: { t: number; now(): number };
		let transport: HookTransport;
		let daemon: Daemon;
		let logs: string[];

		function newTransport(): HookTransport {
			const made = new HookTransport();
			made.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
			made.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD, name: TITLE });
			made.setChannel({ id: OTHER, type: 0, guildId: GUILD });
			made.setChannel({ id: FOREIGN_THREAD, type: 11, parentId: OTHER, guildId: GUILD, name: TITLE });
			return made;
		}

		/**
		 * A daemon on `home` with the peer bot `PEER` configured. With no transport no channel is bound, so
		 * `recordReportNotice` fails with `{ok:false}` (`discord is not configured`).
		 */
		async function boot(over?: HookTransport): Promise<Daemon> {
			const discord = home.config.channels.discord;
			if (discord === undefined) throw new Error("home without channels.discord");
			const sessions = new FakeSessionStore();
			const started = testDaemon({
				config: { ...home.config, channels: { ...home.config.channels, discord: { ...discord, peerBots: PEER_BOTS } } },
				channels: over === undefined ? [] : [discordBinding(over, { peerBots: PEER_BOTS })],
				clock,
				log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
				sweepMs: 3_600_000,
				driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
			});
			await started.start();
			return started;
		}

		/** Stops the daemon and starts a new one on the same home with a fresh adapter (an empty channel cache). */
		async function restart(prepare?: (next: HookTransport) => void): Promise<void> {
			await daemon.stop();
			transport = newTransport();
			prepare?.(transport);
			daemon = await boot(transport);
		}

		beforeEach(async () => {
			home = makeHome("jabbu-followup-timer-");
			clock = testClock(T0);
			logs = [];
			transport = newTransport();
			daemon = await boot(transport);
		});

		afterEach(async () => {
			await daemon.stop();
			home.remove();
		});

		const ipc = (request: Record<string, unknown>): Promise<unknown> => callDaemon(daemon.socketPath, request, 10_000);
		const arm = (extra: Record<string, unknown> = {}) =>
			ipc({ op: "followup_arm", origin: ORIGIN, thread: THREAD, label: LABEL, ...extra }) as Promise<ArmAnswer>;
		const armIn = (inText: string, extra: Record<string, unknown> = {}) => arm({ in: inText, text: NOTE, ...extra });
		/** A cron timer every ten minutes, labelled 반복 unless `extra` says otherwise. */
		const armCron = (extra: Record<string, unknown> = {}) =>
			arm({ label: "반복", cron: "*/10 * * * *", text: NOTE, ...extra });
		const inject = (text: string, followupId?: number) =>
			ipc({ op: "inject", origin: ORIGIN, thread: THREAD, asOwner: true, text, followupId });
		const timers = () => daemon.store.followups.timers;
		const openTimers = () => timers().open();
		const openAll = () => daemon.store.followups.openCount(THREAD_REF);
		/** A closed row, read from the ledger file (the store keeps no getter for closed rows). */
		function rawRow(id: number): RawTimerRow {
			const db = new Database(join(home.dir, "jabbu.db"), { readonly: true });
			try {
				return db
					.query("SELECT fired, injected, close_reason, closed_at FROM followups WHERE id = ?")
					.get(id) as RawTimerRow;
			} finally {
				db.close();
			}
		}
		/** The wake texts the sweep put into the thread as owner messages, oldest first. */
		const wakes = (): string[] =>
			daemon.store
				.listInbound({ limit: 1000 })
				.map((row) => row.textRef)
				.filter((text) => text.startsWith("[자동 후속] 타이머"));
		const warnings = (needle: string) => transport.posts((text) => text.includes(needle));
		const titles = (): (string | undefined)[] =>
			transport.calls.flatMap((call) =>
				call.method === "patchChannel" && call.channelId === THREAD ? [call.name] : [],
			);
		const named = (word: ThreadWord) => (call: { method: string; name?: string }) =>
			call.method === "patchChannel" && call.name === withThreadWord(word, "로그 회전");
		/** Posts into the parent channel: nothing meant for a deleted thread may land there. */
		const parentPosts = () =>
			transport.calls.filter((call) => call.method === "createMessage" && call.channelId === CHANNEL);
		/** Moves the clock to the open cron row's next slot and checks that the sweep fires occurrence `n` of 반복. */
		async function fireNextSlot(n: number): Promise<void> {
			clock.t = openTimers()[0]?.dueAt ?? clock.t;
			await daemon.sweep();
			expect(wakes()).toHaveLength(n);
			expect(wakes()[n - 1]).toStartWith(`[자동 후속] 타이머 반복 #${n}`);
		}
		/** Sweeps with `during` run inside the first inject marker post, and checks that it ran. */
		async function sweepTrippingFirstPost(during: () => void): Promise<void> {
			let tripped = false;
			transport.onPost = (text) => {
				if (tripped || !text.startsWith("🧪 inject")) return;
				tripped = true;
				during();
			};
			await daemon.sweep();
			transport.onPost = undefined;
			expect(tripped).toBe(true);
		}

		describe("case 1: arm input checks", () => {
			test.each([
				["--in 30s (under a minute)", { in: "30s", text: NOTE }],
				["--in 8d (over a week)", { in: "8d", text: NOTE }],
				["--in and --at together", { in: "10m", at: "2099-01-01T00:00:00+09:00", text: NOTE }],
				["--in and --cron together", { in: "10m", cron: "0 9 * * *", text: NOTE }],
				["a --zone that is no IANA zone", { cron: "0 9 * * *", zone: "Nowhere/Land", text: NOTE }],
				["an empty --text", { in: "10m", text: "   " }],
				["a --text of 801 chars", { in: "10m", text: "가".repeat(801) }],
				["a malformed --in", { in: "soon", text: NOTE }],
				["a timer without --text", { in: "10m" }],
			])("refuses %s and opens no row", async (_name, extra) => {
				const answer = await arm(extra);
				expect(answer.ok).toBe(false);
				expect(typeof answer.error).toBe("string");
				expect(openAll()).toBe(0);
			});

			test.each([
				["a thread Discord never had is refused at arm time (r73 F3)", NEVER_THREAD, "not a thread"],
				["a thread of another channel is refused at arm time (r74 F1)", FOREIGN_THREAD, "not a thread of"],
			])("%s", async (_name, thread, error) => {
				const answer = await arm({ thread, in: "10m", text: NOTE });
				expect(answer.ok).toBe(false);
				expect(answer.error).toContain(error);
				expect(openAll()).toBe(0);
			});

			test("a duplicate label in the thread is refused (an 800-char text is not); another label is fine", async () => {
				expect((await armIn("10m", { text: "가".repeat(800) })).ok).toBe(true);
				const again = await armIn("20m");
				expect(again.ok).toBe(false);
				expect(again.error).toContain("already armed");
				expect(openTimers()).toHaveLength(1);
				expect((await armIn("20m", { label: "다른 일" })).ok).toBe(true);
			});

			test("the 17th open timer of an origin is refused, the first 16 are not", async () => {
				for (let i = 1; i <= 16; i += 1) expect((await armIn("10m", { label: `일 ${i}` })).ok).toBe(true);
				const seventeenth = await armIn("10m", { label: "일 17" });
				expect(seventeenth.ok).toBe(false);
				expect(seventeenth.error).toContain("16");
				expect(openTimers()).toHaveLength(16);
			});

			test("a thread of its own channel still arms (r74 F1)", async () => {
				const answer = await arm({ origin: `discord/ch/${OTHER}`, thread: FOREIGN_THREAD, in: "10m", text: NOTE });
				expect(answer.ok).toBe(true);
				expect(openTimers()).toHaveLength(1);
				expect(daemon.store.followups.openCount(`${OTHER}:${FOREIGN_THREAD}`)).toBe(1);
			});

			test("no --in/--at/--cron is the old wait branch: a wait row, no timer", async () => {
				const answer = await arm({ ttlMin: 30 });
				expect(answer.ok).toBe(true);
				expect(answer.next).toBeUndefined();
				expect(openAll()).toBe(1);
				expect(openTimers()).toEqual([]);
			});

			test("--in, --at and --cron arm; --in answers a local next time", async () => {
				const byIn = await armIn("1h30m");
				expect(byIn.ok).toBe(true);
				expect(typeof byIn.next).toBe("string");
				const row = openTimers()[0];
				expect(row?.dueAt).toBe(T0 + 90 * MIN);
				expect(row?.expiresAt).toBe(T0 + 90 * MIN + DAY);
				const at = new Date(T0 + 2 * HOUR).toISOString();
				expect(await arm({ label: "정시", at, text: NOTE })).toMatchObject({ ok: true });
				expect(await armCron({ cron: "0 9 * * *", zone: "Asia/Tokyo" })).toMatchObject({ ok: true });
				expect(openTimers().map((r) => r.zone)).toContain("Asia/Tokyo");
			});
		});

		describe("case 3: one-shot and cron fire", () => {
			test("a one-shot fires once, is fired=1 injected=1 and closes as fired", async () => {
				const { id } = await armIn("2m");
				clock.t += 2 * MIN;
				await daemon.sweep();
				expect(wakes()).toHaveLength(1);
				const row = rawRow(id);
				expect(row).toMatchObject({ fired: 1, injected: 1, close_reason: "fired" });
				expect(row.closed_at).not.toBeNull();
				expect(openTimers()).toEqual([]);
			});

			test("a cron timer behind by 3+ slots fires once without replay, moves due_at past now and stays open", async () => {
				const { id } = await armCron();
				expect(openTimers()[0]?.dueAt).toBeGreaterThan(T0);
				clock.t += 35 * MIN; // at least three slots passed
				await daemon.sweep();
				expect(wakes()).toHaveLength(1);
				expect(wakes()[0]).toContain("늦음");
				const row = openTimers()[0];
				expect(row).toMatchObject({ id, fired: 1, injected: 1 });
				expect(row?.dueAt).toBeGreaterThan(clock.t);
				expect((row?.dueAt ?? 0) - clock.t).toBeLessThanOrEqual(10 * MIN);
				await daemon.sweep();
				expect(wakes()).toHaveLength(1);
				await fireNextSlot(2);
			});
		});

		describe("case 3b: a slow fire does not stale the next row", () => {
			test("the second timer's next occurrence is computed from after the first post", async () => {
				await armCron({ label: "첫째" });
				await armCron({ label: "둘째" });
				clock.t += 12 * MIN; // both due at T0 + 10m; now is 2 min past
				await sweepTrippingFirstPost(() => {
					clock.t += 11 * MIN; // the first post stalls past the next slot
				});
				expect(wakes()).toHaveLength(2);
				const second = openTimers().find((row) => row.label === "둘째");
				expect(second?.dueAt).toBe(T0 + 30 * MIN);
				expect(second?.dueAt).toBeGreaterThan(clock.t);
				// The next slot fires occurrence #2 for the second timer.
				clock.t = second?.dueAt ?? clock.t;
				await daemon.sweep();
				expect(wakes().filter((text) => text.includes("둘째"))).toHaveLength(2);
			});
		});

		describe("case 4: expiry", () => {
			test("a timer 24h past its time is closed with the timer-only warning, not fired", async () => {
				const { id } = await armIn("2m");
				clock.t += 2 * MIN + DAY + 1000;
				expect(timers().due(clock.t)).toEqual([]);
				expect(openTimers()).toHaveLength(1);
				await daemon.sweep();
				await transport.waitForPosts((text) => text.includes("24시간 넘게 늦어 발사하지 않고 닫았습니다"));
				const [post] = warnings("24시간 넘게 늦어");
				expect(post?.content).toContain(`타이머 ${LABEL}이 예정 시각(`);
				expect(post?.content).not.toContain("분 안에");
				expect(wakes()).toEqual([]);
				expect(rawRow(id)).toMatchObject({ fired: 0, close_reason: "expired" });
				await daemon.sweep();
				expect(warnings("24시간 넘게 늦어")).toHaveLength(1);
			});

			test("a wait row keeps its own expiry text", async () => {
				await arm({ ttlMin: 1 });
				clock.t += 61 * MIN;
				await daemon.sweep();
				await transport.waitForPosts((text) => text.includes(`${LABEL} 자동 후속이 1분 안에 안 왔습니다`));
				expect(warnings("24시간 넘게")).toHaveLength(0);
			});

			test("a cron timer 24h past its time skips one occurrence with a notice and stays open", async () => {
				const { id } = await armCron();
				clock.t += 25 * HOUR; // past the 24 h window of the first slot
				expect(timers().due(clock.t)).toEqual([]);
				await daemon.sweep();
				await transport.waitForPosts((text) => text.includes("한 회차를 건너뛰었습니다"));
				const row = openTimers()[0];
				expect(row).toMatchObject({ id, fired: 0, injected: 0 });
				expect(row?.dueAt).toBeGreaterThan(clock.t);
				expect((row?.dueAt ?? 0) - clock.t).toBeLessThanOrEqual(10 * MIN);
				expect(wakes()).toEqual([]);
				await fireNextSlot(1);
			});
		});

		describe("case 4b: a failed skip/expiry notice leaves the row open", () => {
			/** Reboots with no channel bound, so the notice fails with `{ok:false}`; `restart()` brings the channel back. */
			async function bootFaulty(): Promise<void> {
				await daemon.stop();
				daemon = await boot();
			}

			test("a failed skip notice leaves the cron row unmoved; the next sweep warns once and skips", async () => {
				const { id } = await armCron();
				clock.t += 25 * HOUR; // past the 24 h window of the first slot
				const before = openTimers()[0];
				await bootFaulty();
				await daemon.sweep();
				expect(warnings("한 회차를 건너뛰었습니다")).toHaveLength(0);
				expect(logs.some((line) => line.includes("followup_skip_notice_failed"))).toBe(true);
				// The skip rolled back: the row is still past its window, unmoved, for the next sweep.
				expect(openTimers()[0]).toMatchObject({
					id,
					fired: 0,
					injected: 0,
					dueAt: before?.dueAt,
					expiresAt: before?.expiresAt,
				});
				// The retry sweep (channel back) records the warning and skips once; no second warning follows.
				await restart();
				await daemon.sweep();
				await transport.waitForPosts((text) => text.includes("한 회차를 건너뛰었습니다"));
				expect(warnings("한 회차를 건너뛰었습니다")).toHaveLength(1);
				const row = openTimers()[0];
				expect(row).toMatchObject({ id, fired: 0, injected: 0 });
				expect(row?.dueAt).toBeGreaterThan(clock.t);
				await daemon.sweep();
				expect(warnings("한 회차를 건너뛰었습니다")).toHaveLength(1);
			}, 15_000);

			test("a failed expiry notice leaves the row open; the next sweep warns once and closes it", async () => {
				const { id } = await armIn("2m");
				clock.t += 2 * MIN + DAY + 1000;
				await bootFaulty();
				await daemon.sweep();
				expect(warnings("24시간 넘게 늦어")).toHaveLength(0);
				expect(logs.some((line) => line.includes("followup_expiry_notice_failed"))).toBe(false);
				expect(logs.some((line) => line.includes("sweep_failed"))).toBe(true);
				expect(openTimers()).toHaveLength(1);
				expect(rawRow(id)).toMatchObject({ fired: 0, close_reason: null });
				// The retry sweep (channel back) records the warning and closes the row; no second warning follows.
				await restart();
				await daemon.sweep();
				await transport.waitForPosts((text) => text.includes("24시간 넘게 늦어 발사하지 않고 닫았습니다"));
				expect(warnings("24시간 넘게 늦어")).toHaveLength(1);
				expect(rawRow(id)).toMatchObject({ fired: 0, close_reason: "expired" });
				await daemon.sweep();
				expect(warnings("24시간 넘게 늦어")).toHaveLength(1);
			}, 15_000);
		});

		describe("case 5: arm --in 30m", () => {
			test("nothing at +29m, exactly one wake at +30m, none on the next sweep", async () => {
				await armIn("30m");
				clock.t += 29 * MIN;
				await daemon.sweep();
				expect(wakes()).toEqual([]);
				clock.t += MIN;
				await daemon.sweep();
				expect(wakes()).toEqual([`[자동 후속] 타이머 ${LABEL} #1: ${NOTE}`]);
				const markers = () =>
					transport.posts((text) => text.startsWith("🧪 inject") && text.includes(`타이머 ${LABEL} #1`));
				expect(markers()).toHaveLength(1);
				await daemon.sweep();
				expect(wakes()).toHaveLength(1);
				expect(markers()).toHaveLength(1);
			});
		});

		describe("case 6: restart", () => {
			test("an overdue row fires once on the new daemon with 늦음; a third boot fires nothing", async () => {
				await armIn("2m");
				await daemon.stop();
				clock.t += 12 * MIN;
				transport = newTransport();
				daemon = await boot(transport);
				await daemon.sweep();
				expect(wakes()).toHaveLength(1);
				expect(wakes()[0]).toContain("10분 늦음");
				await daemon.sweep();
				expect(wakes()).toHaveLength(1);
				await restart();
				await daemon.sweep();
				await daemon.sweep();
				expect(wakes()).toHaveLength(1);
				expect(warnings("타이머")).toEqual([]);
			});
		});

		describe("case 7: claimed, then the daemon died", () => {
			test("no wake, exactly one missed notice, not repeated", async () => {
				const { id } = await armIn("2m");
				clock.t += 3 * MIN;
				expect(timers().claimOccurrence(id, 0, null)).toBe(true);
				await restart();
				await daemon.sweep();
				await transport.waitForPosts((text) => text.includes(MISSED));
				expect(wakes()).toEqual([]);
				expect(warnings(`타이머 ${LABEL} #1 ${MISSED}`)).toHaveLength(1);
				expect(rawRow(id)).toMatchObject({ fired: 1, injected: 1, close_reason: "missed" });
				await daemon.sweep();
				expect(warnings(MISSED)).toHaveLength(1);
				expect(wakes()).toEqual([]);
			});
		});

		describe("case 7b: a missed notice that fails to record leaves the row open", () => {
			test("recordAnswer throwing keeps the row open; the next sweep warns once and closes it", async () => {
				const { id } = await armIn("2m");
				clock.t += 3 * MIN;
				// The claimed row is the post-crash state case 7 pins; no restart is needed to reach it.
				expect(timers().claimOccurrence(id, 0, null)).toBe(true);
				// Fault the notice write the way a full disk would: recordAnswer throws, so the settle's transaction
				// must roll back and the row stays open for the next sweep.
				const store = daemon.store;
				const recordAnswer = store.recordAnswer.bind(store);
				store.recordAnswer = () => {
					throw new Error("SQLITE_FULL: database or disk is full (test fault)");
				};
				try {
					await daemon.sweep();
				} finally {
					store.recordAnswer = recordAnswer;
				}
				expect(warnings(MISSED)).toHaveLength(0);
				expect(logs.some((line) => line.includes("timer_missed_notice_failed"))).toBe(true);
				expect(timers().open()[0]).toMatchObject({ id, fired: 1, injected: 0 });
				// The next sweep records the warning and closes the row; no second warning follows.
				await daemon.sweep();
				await transport.waitForPosts((text) => text.includes(MISSED));
				expect(warnings(`타이머 ${LABEL} #1 ${MISSED}`)).toHaveLength(1);
				expect(rawRow(id)).toMatchObject({ fired: 1, injected: 1, close_reason: "missed" });
				await daemon.sweep();
				expect(warnings(MISSED)).toHaveLength(1);
			}, 15_000);
		});

		describe("case 7c: ingest returned, markInjected never ran", () => {
			/**
			 * A crash between `ingestOwnerText` returning and `markInjected`: the turn is recorded (the wake is in
			 * the ledger) but `injected` never catches up. Stubbing `markInjected` to a no-op for the fire leaves
			 * exactly that durable state; the restart then runs the settler on it, and no missed warning follows.
			 */
			async function crashBeforeMarkInjected(id: number): Promise<void> {
				const ledger = daemon.store.followups.timers;
				const markInjected = ledger.markInjected.bind(ledger);
				ledger.markInjected = () => false;
				await daemon.sweep();
				ledger.markInjected = markInjected;
				expect(wakes()).toHaveLength(1);
				expect(openTimers()[0]).toMatchObject({ id, fired: 1, injected: 0 });
				await restart();
				await daemon.sweep();
				expect(warnings(MISSED)).toEqual([]);
				// The notice is recorded synchronously and delivered by the pump afterwards, so the recorded
				// deliveries — not the posts so far — are what prove no warning was raised.
				expect(daemon.store.listDeliveries().filter((d) => d.body.includes(MISSED))).toEqual([]);
			}

			test("a one-shot whose turn was recorded closes as fired, with no missed warning", async () => {
				const { id } = await armIn("2m");
				clock.t += 3 * MIN;
				await crashBeforeMarkInjected(id);
				expect(rawRow(id)).toMatchObject({ fired: 1, injected: 1, close_reason: "fired" });
				expect(openTimers()).toEqual([]);
				await daemon.sweep();
				expect(warnings(MISSED)).toEqual([]);
			});

			test("a cron occurrence whose turn was recorded stays open with injected caught up, silently", async () => {
				const { id } = await armCron();
				clock.t += 12 * MIN;
				await crashBeforeMarkInjected(id);
				expect(openTimers()[0]).toMatchObject({ id, fired: 1, injected: 1 });
				// The next slot still fires occurrence #2.
				await fireNextSlot(2);
			});
		});

		describe("case 7d: the marker links before the status post (r73 F1)", () => {
			test("the fired marker is already recorded when the ⏳ status post runs", async () => {
				const { id } = await armIn("2m");
				clock.t += 3 * MIN;
				// The ⏳ post runs inside `recordInbound`, after the inbound row is committed and before
				// `ingestOwnerText` returns: on the old code the marker is recorded only after that return,
				// so a crash in between leaves a delivered occurrence unlinked — a false "missed" next sweep.
				let markerAtStatusPost: string | null | undefined;
				transport.onPost = (text) => {
					if (markerAtStatusPost === undefined && text.startsWith("⏳"))
						markerAtStatusPost = timers().get(id)?.firedMarkerTs ?? null;
				};
				await daemon.sweep();
				transport.onPost = undefined;
				expect(typeof markerAtStatusPost).toBe("string");
				expect(markerAtStatusPost?.startsWith(`${CHANNEL}:`)).toBe(true);
				expect(wakes()).toHaveLength(1);
				expect(rawRow(id)).toMatchObject({ fired: 1, injected: 1, close_reason: "fired" });
			});
		});

		describe("case 8: drain", () => {
			test("draining holds the fire, undrained fires it once", async () => {
				await armIn("2m");
				clock.t += 3 * MIN;
				daemon.setDraining(true);
				await daemon.sweep();
				expect(wakes()).toEqual([]);
				expect(openTimers()[0]?.fired).toBe(0);
				daemon.setDraining(false);
				await daemon.sweep();
				expect(wakes()).toHaveLength(1);
				await daemon.sweep();
				expect(wakes()).toHaveLength(1);
			});

			test("a drain that begins during the first post leaves the second due timer unclaimed; it fires later, once", async () => {
				const first = await armIn("2m", { label: "첫째" });
				const second = await armIn("2m", { label: "둘째" });
				clock.t += 3 * MIN;
				await sweepTrippingFirstPost(() => daemon.setDraining(true));
				expect(rawRow(first.id)).toMatchObject({ fired: 1, injected: 1, close_reason: "fired" });
				expect(openTimers().map((row) => [row.id, row.fired])).toEqual([[second.id, 0]]);
				expect(wakes()).toHaveLength(1);
				daemon.setDraining(false);
				await daemon.sweep();
				expect(wakes()).toHaveLength(2);
				expect(wakes()[1]).toContain("둘째");
				await daemon.sweep();
				expect(wakes()).toHaveLength(2);
			});
		});

		describe("case 8a: a post the adapter drops (no throw)", () => {
			/** The parent channel answers 404 and its cache entry is gone, so the owner ingest is dropped, not thrown. */
			function breakIngest(): void {
				transport.unreachable.add(CHANNEL);
				transport.emitChannelGone(CHANNEL);
			}
			function fixIngest(): void {
				transport.unreachable.delete(CHANNEL);
				transport.emitChannel({ id: CHANNEL, type: 0, guildId: GUILD });
			}

			test("a one-shot stays unfinished (injected=0, not fired), then one missed notice closes it as missed", async () => {
				const { id } = await armIn("2m");
				clock.t += 3 * MIN;
				breakIngest();
				await daemon.sweep();
				expect(wakes()).toEqual([]);
				expect(logs.some((line) => line.includes("timer_fire_rejected"))).toBe(true);
				expect(openTimers()[0]).toMatchObject({ id, fired: 1, injected: 0 });
				fixIngest();
				await daemon.sweep();
				await transport.waitForPosts((text) => text.includes(MISSED));
				expect(rawRow(id)).toMatchObject({ fired: 1, injected: 1, close_reason: "missed" });
				await daemon.sweep();
				await daemon.sweep();
				expect(warnings(`타이머 ${LABEL} #1 ${MISSED}`)).toHaveLength(1);
				expect(wakes()).toEqual([]);
			});

			test("a cron timer ends injected=fired with one notice and stays open", async () => {
				const { id } = await armCron({ label: LABEL });
				clock.t += 12 * MIN;
				breakIngest();
				await daemon.sweep();
				expect(openTimers()[0]).toMatchObject({ id, fired: 1, injected: 0 });
				fixIngest();
				await daemon.sweep();
				await transport.waitForPosts((text) => text.includes(MISSED));
				expect(openTimers()[0]).toMatchObject({ id, fired: 1, injected: 1 });
				await daemon.sweep();
				expect(warnings(MISSED)).toHaveLength(1);
				expect(openTimers()).toHaveLength(1);
			});
		});

		describe("case 8b: the status post fails after the turn was recorded", () => {
			test("a refused ⏳ post is contained: the occurrence is still marked injected, with no missed warning", async () => {
				const { id } = await armIn("2m");
				clock.t += 3 * MIN;
				// The ⏳ status post is the `begin` step of `recordInbound`, after the inbound row is recorded and
				// the turn dispatched. A refused post is contained by the status machinery (`status_create_failed`,
				// `status-message.ts`) and never throws out of `ingestOwnerText`, so the fire completes normally;
				// the `fireOne` catch guard covers any other post-record throw instead.
				transport.postError = new DiscordCallError("ambiguous", "discord_http_500:500 Internal Server Error", 500);
				transport.postErrorPrefix = "⏳";
				await daemon.sweep();
				transport.postError = undefined;
				transport.postErrorPrefix = undefined;
				expect(logs.some((line) => line.includes("status_create_failed"))).toBe(true);
				expect(wakes()).toHaveLength(1);
				expect(logs.some((line) => line.includes("timer_fire_failed"))).toBe(false);
				expect(rawRow(id)).toMatchObject({ fired: 1, injected: 1, close_reason: "fired" });
				expect(openTimers()).toEqual([]);
				await daemon.sweep();
				expect(warnings(MISSED)).toEqual([]);
				expect(wakes()).toHaveLength(1);
			});
		});

		describe("case 9: --close-on-peer-reply", () => {
			const peerPost = (id: string) =>
				transport.emitMessage({
					id,
					channel_id: THREAD,
					guild_id: GUILD,
					author: { id: PEER, bot: true },
					content: `<@${BOT}> 확인 끝났습니다`,
					type: 0,
				});

			test("a peer bot's post in the thread closes the timer and the thread ends ✅", async () => {
				const { id } = await armIn("30m", { closeOnPeer: true });
				expect(openTimers()[0]?.closeOnPeer).toBe(true);
				await peerPost("900000000000000001"); // gitleaks:allow (fake snowflake)
				expect(openTimers()).toEqual([]);
				expect(openAll()).toBe(0);
				expect(rawRow(id).close_reason).toBe("peer_reply");
				await transport.waitForCall(named("done"));
				// The peer's own post opens a turn afterwards, so only the first title change is the settle.
				expect(titles()[0]).toBe("✅ 로그 회전");
			});

			test("the same timer without the flag stays open after an owner post", async () => {
				await armIn("30m");
				expect(openTimers()[0]?.closeOnPeer).toBe(false);
				await inject("그동안 하나 더");
				await transport.waitForCall(named("waiting"));
				expect(openTimers()).toHaveLength(1);
				expect(titles()).not.toContain("✅ 로그 회전");
			});

			test("a peer post leaves a timer without the flag open", async () => {
				await armIn("30m");
				await peerPost("900000000000000002"); // gitleaks:allow (fake snowflake)
				expect(openTimers()).toHaveLength(1);
			});

			test("a hop-capped peer reply still closes a close-on-peer timer", async () => {
				// Drive the hop cap to its limit (3 turns / 30 min) before arming the timer.
				await peerPost("900000000000000011"); // gitleaks:allow (fake snowflake)
				await peerPost("900000000000000012"); // gitleaks:allow (fake snowflake)
				await peerPost("900000000000000013"); // gitleaks:allow (fake snowflake)
				const { id } = await armIn("30m", { closeOnPeer: true });
				const inboundBefore = daemon.store.listInbound({ limit: 1000 }).length;
				await peerPost("900000000000000014"); // gitleaks:allow (fake snowflake)
				expect(openTimers()).toEqual([]);
				expect(rawRow(id).close_reason).toBe("peer_reply");
				// The 4th post was dropped by the cap: no inbound row for it.
				expect(daemon.store.listInbound({ limit: 1000 })).toHaveLength(inboundBefore);
			});
		});

		describe("case 10: followup list", () => {
			const list = async (extra: Record<string, unknown> = {}) =>
				((await ipc({ op: "followup_list", ...extra })) as { ok: boolean; text: string }).text;
			const labelsOf = (text: string) => text.split("\n").map((line) => line.split(" | ")[1]);

			test("a label cut at the 80-char cap drops the whole emoji (no lone surrogate)", async () => {
				const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
				await armIn("10m", { label: `${"가".repeat(79)}😀 끝`, text: NOTE });
				const text = await list();
				expect(labelsOf(text)).toEqual(["가".repeat(79)]);
				expect(LONE.test(text)).toBe(false);
			});

			test("a note of astral characters is cut on a code-point boundary with a code-point count", async () => {
				await armIn("10m", { label: "이모지", text: "🎉".repeat(150) });
				const text = await list();
				const line = text.split("\n").find((l) => l.includes(" | 이모지 | ")) ?? "";
				expect(line).toContain(`${"🎉".repeat(60)}(150자)`);
			});

			test("lines come in due order, a long note is cut with its total, disarm removes, empty says 타이머 없음", async () => {
				expect(await list()).toBe("타이머 없음");
				const late = await armIn("90m", { label: "늦은", text: "x".repeat(300) });
				await armIn("5m", { label: "이른" });
				await armCron({ cron: "0 9 * * *", closeOnPeer: true });
				const mid = await armIn("30m", { label: "중간" });
				const text = await list();
				const lines = text.split("\n");
				expect(lines).toHaveLength(4);
				expect(labelsOf(text).slice(0, 3)).toEqual(["이른", "중간", "늦은"]);
				const lateLine = lines[2] ?? "";
				expect(lateLine).toContain(`${"x".repeat(120)}(300자)`);
				expect(lateLine).not.toContain("x".repeat(121));
				expect(lateLine).toContain("once");
				expect(lateLine).toContain("fired=0");
				const cronLine = lines.find((line) => line.includes(" | 반복 | ")) ?? "";
				expect(cronLine).toContain("cron 0 9 * * * Asia/Seoul");
				expect(cronLine).toContain("peer-close");
				expect(lines[0]).toContain(NOTE);
				expect(await list({ origin: ORIGIN })).toBe(text);
				expect(await list({ origin: "discord/ch/999999999999999999" })).toBe("타이머 없음"); // gitleaks:allow (fake snowflake)
				expect(await ipc({ op: "followup_disarm", id: late.id })).toEqual({ ok: true });
				expect(await ipc({ op: "followup_disarm", id: mid.id })).toEqual({ ok: true });
				expect(labelsOf(await list())).toEqual(["이른", "반복"]);
			});
		});

		describe("case 13: /new and !stop leave timers armed", () => {
			/** Arms a wait row and a cron timer, sends `command`, and checks that only the wait row closed. */
			const resetLeavesTimer = async (command: string) => {
				const wait = await arm({ label: "대기", ttlMin: 30 });
				const timer = await armCron();
				expect(openAll()).toBe(2);
				await inject(command);
				expect(openTimers()).toHaveLength(1);
				expect(openAll()).toBe(1);
				expect(rawRow(wait.id)).toMatchObject({ close_reason: "reset" });
				expect(rawRow(timer.id).closed_at).toBeNull();
				return timer;
			};

			test("/new closes the wait row and leaves the cron timer open", async () => {
				const timer = await resetLeavesTimer("/new-jabbu");
				expect(openTimers()[0]).toMatchObject({ id: timer.id });
				// The settle the close fired runs by the time the sweep returns: a closed timer would have
				// moved the thread on to ✅.
				await daemon.sweep();
				expect(titles()).not.toContain("✅ 로그 회전");
			});

			test("!stop closes the wait row and leaves the cron timer open", async () => {
				await resetLeavesTimer("!stop");
				await daemon.sweep();
				expect(titles()).not.toContain("✅ 로그 회전");
			});
		});

		describe("case 12: a cron timer keeps the thread ⏳", () => {
			test("after a cron fire the title is still ⏳; after disarm it ends ✅", async () => {
				const { id } = await armCron({ label: LABEL });
				clock.t += 12 * MIN;
				await daemon.sweep();
				expect(wakes()).toHaveLength(1);
				await transport.waitForCall(named("working"));
				await transport.waitForCall(named("waiting"));
				expect(titles()).not.toContain("✅ 로그 회전");
				expect(titles().at(-1)).toBe("⏳ 로그 회전");
				expect(openTimers()).toHaveLength(1);
				expect(await ipc({ op: "followup_disarm", id })).toEqual({ ok: true });
				await transport.waitForCall(named("done"));
				expect(titles().at(-1)).toBe("✅ 로그 회전");
			});
		});

		describe("case 14: a cron timer in a gone thread closes", () => {
			const events = (event: string) => logs.filter((line) => line.includes(`event=${event}`));
			/** The fire sweep closes the timer as thread_gone, logged once, with no wake. */
			async function sweepClosesThreadGone(id: number): Promise<void> {
				await daemon.sweep();
				expect(openTimers()).toEqual([]);
				expect(rawRow(id)).toMatchObject({ fired: 1, injected: 0, close_reason: "thread_gone" });
				expect(events("timer_thread_gone")).toHaveLength(1);
				expect(events("timer_fire_failed")).toHaveLength(0);
				expect(wakes()).toEqual([]);
			}
			/** Two more sweeps log no further failure and raise no missed warning. */
			async function expectNoFurtherFailures(): Promise<void> {
				await daemon.sweep();
				await daemon.sweep();
				expect(events("timer_thread_gone")).toHaveLength(1);
				expect(events("timer_fire_failed")).toHaveLength(0);
				expect(warnings(MISSED)).toHaveLength(0);
			}

			test("a 10003 post failure closes the timer as thread_gone; no further failures follow", async () => {
				const { id } = await armCron();
				clock.t += 12 * MIN;
				transport.postError = new DiscordCallError("definitive", "discord_http_404:10003 Unknown Channel", 404, 10003);
				await sweepClosesThreadGone(id);
				transport.postError = undefined;
				await expectNoFurtherFailures();
			});

			test("a gateway-reported deleted thread closes the timer as thread_gone on the first fire", async () => {
				const { id } = await armCron();
				clock.t += 12 * MIN;
				// Discord no longer has the thread (lookups 404) and the gateway reported THREAD_DELETE while running:
				// the port's own `destination()` throws the codeless definitive 404, not a 10003 post failure.
				transport.unreachable.add(THREAD);
				transport.emitChannelGone(THREAD);
				await sweepClosesThreadGone(id);
				await expectNoFurtherFailures();
			});

			test("a ledger-known thread that 404s after a restart closes the timer as thread_gone", async () => {
				const { id } = await armCron();
				// An owner message in the thread first: the ledger knows the thread, so after a restart — when the
				// gateway tombstones are gone — its 404 is still a deleted thread, not a not-yet-created one.
				await inject("알림 전에 온 글");
				await transport.waitForCall((call) => call.method === "createMessage" && call.channelId === THREAD);
				expect(daemon.store.hasInboundThread(THREAD_REF)).toBe(true);
				await restart((next) => next.unreachable.add(THREAD));
				clock.t += 12 * MIN;
				await sweepClosesThreadGone(id);
				await expectNoFurtherFailures();
			});

			test("r70 F2: a timer in a thread the ledger never recorded closes as thread_gone after a restart", async () => {
				const { id } = await armCron();
				// No owner message in the thread first: the timer's own row is the only record the thread ever
				// existed. After a restart — when the gateway tombstones are gone — its 404 is still a deleted
				// thread, not a not-yet-created one, so the marker must not leak into the parent channel.
				// The deletion predates the restart: the restart's recovery pass reads open follow-up threads
				// (r74 F2), so a thread deleted only after it would be cached and the sweep would see no 404.
				await restart((next) => next.unreachable.add(THREAD));
				clock.t += 12 * MIN;
				await sweepClosesThreadGone(id);
				expect(parentPosts()).toEqual([]);
				await expectNoFurtherFailures();
			});
		});

		describe("case 15: an expiry warning for a deleted thread never leaks into the parent", () => {
			/**
			 * The notice is recorded by the first sweep and pumped by this second one: it must fail definitively
			 * instead of replying in the parent channel to the dead thread root.
			 */
			async function expectNoticeFailsDefinitively(warning: string): Promise<void> {
				await daemon.sweep();
				expect(warnings(warning)).toHaveLength(0);
				expect(parentPosts()).toEqual([]);
				const [notice] = daemon.store.listDeliveries({ originKey: ORIGIN });
				expect(notice).toMatchObject({ state: "pending", attempts: 1, threadRef: THREAD_REF });
				expect(notice?.opRef.startsWith("notify:")).toBe(true);
				expect(notice?.lastError).toContain("discord thread deleted");
			}

			test("r72 F1: a one-shot expiry notice for a thread deleted after a restart fails definitively, not in the parent", async () => {
				const { id } = await armIn("2m");
				// No owner message in the thread first: the timer's own row is the only record the thread ever
				// existed — and the expiry closes it in the same transaction that records the warning, so by
				// delivery time no open follow-up is left to prove the thread existed.
				await restart((next) => next.unreachable.add(THREAD));
				clock.t += 2 * MIN + DAY + 1000;
				await daemon.sweep();
				expect(rawRow(id)).toMatchObject({ fired: 0, close_reason: "expired" });
				await expectNoticeFailsDefinitively("24시간 넘게 늦어");
			});

			test("r72 F1: a wait row's expiry notice for a thread deleted after a restart fails the same way", async () => {
				await arm({ ttlMin: 1 });
				await restart((next) => next.unreachable.add(THREAD));
				clock.t += 61 * MIN;
				await daemon.sweep();
				expect(openAll()).toBe(0);
				await expectNoticeFailsDefinitively("자동 후속이 1분 안에 안 왔습니다");
			});
		});

		describe("case 16: rate-limited timer fire retries after retryAfterMs", () => {
			const events = (event: string) => logs.filter((line) => line.includes(`event=${event}`));

			test("a one-shot hitting 429 releases its claim, does not block another timer, and fires once after retryAfterMs", async () => {
				const first = await armIn("2m", { label: "제한" });
				const second = (await ipc({
					op: "followup_arm",
					origin: `discord/ch/${OTHER}`,
					thread: FOREIGN_THREAD,
					label: "정상",
					in: "2m",
					text: NOTE,
				})) as ArmAnswer;
				clock.t += 2 * MIN;
				transport.postError = new DiscordRateLimitedError(10_000);
				transport.postErrorChannel = THREAD;
				await daemon.sweep();
				expect(rawRow(first.id)).toMatchObject({ fired: 0, injected: 0, close_reason: null });
				expect(rawRow(second.id)).toMatchObject({ fired: 1, injected: 1, close_reason: "fired" });
				expect(events("timer_fire_rate_limited")).toHaveLength(1);
				expect(events("timer_fire_failed")).toHaveLength(0);
				expect(wakes()).toHaveLength(1);
				expect(wakes()[0]).toContain("정상");

				clock.t += 9_999;
				await daemon.sweep();
				expect(rawRow(first.id)).toMatchObject({ fired: 0, injected: 0, close_reason: null });
				expect(events("timer_fire_rate_limited")).toHaveLength(1);
				expect(warnings(MISSED)).toEqual([]);

				transport.postError = undefined;
				transport.postErrorChannel = undefined;
				clock.t += 1;
				await daemon.sweep();
				expect(rawRow(first.id)).toMatchObject({ fired: 1, injected: 1, close_reason: "fired" });
				expect(wakes()).toHaveLength(2);
				expect(wakes()[1]).toContain("제한");
				expect(warnings(MISSED)).toEqual([]);
			});

			test("a cron timer hitting 429 restores its due window, fires #1 after retryAfterMs, and still fires #2", async () => {
				const { id } = await armCron();
				const slot1 = openTimers()[0]?.dueAt ?? 0;
				const slot1Expires = openTimers()[0]?.expiresAt ?? 0;
				clock.t = slot1;
				transport.postError = new DiscordRateLimitedError(10_000);
				await daemon.sweep();
				expect(openTimers()[0]).toMatchObject({
					id,
					fired: 0,
					injected: 0,
					dueAt: slot1,
					expiresAt: slot1Expires,
				});
				expect(events("timer_fire_rate_limited")).toHaveLength(1);
				expect(wakes()).toEqual([]);

				transport.postError = undefined;
				clock.t += 10_000;
				await daemon.sweep();
				expect(openTimers()[0]).toMatchObject({ id, fired: 1, injected: 1 });
				expect(wakes()).toHaveLength(1);
				expect(wakes()[0]).toStartWith("[자동 후속] 타이머 반복 #1");
				expect(warnings(MISSED)).toEqual([]);

				await fireNextSlot(2);
			});

			test("a restart while waiting out retryAfterMs fires once with no missed warning", async () => {
				const { id } = await armIn("2m");
				clock.t += 2 * MIN;
				transport.postError = new DiscordRateLimitedError(60_000);
				await daemon.sweep();
				expect(rawRow(id)).toMatchObject({ fired: 0, injected: 0, close_reason: null });

				await restart();
				await daemon.sweep();
				expect(rawRow(id)).toMatchObject({ fired: 1, injected: 1, close_reason: "fired" });
				expect(wakes()).toHaveLength(1);
				expect(warnings(MISSED)).toEqual([]);
			});

			test("a persistent 429 past the 24h expiry window expires cleanly instead of looping forever", async () => {
				const { id } = await armIn("2m");
				clock.t += 2 * MIN;
				transport.postError = new DiscordRateLimitedError(10_000);
				await daemon.sweep();
				expect(rawRow(id)).toMatchObject({ fired: 0, injected: 0, close_reason: null });

				clock.t += DAY + 1000;
				transport.postError = undefined;
				await daemon.sweep();
				await transport.waitForPosts((text) => text.includes("24시간 넘게 늦어 발사하지 않고 닫았습니다"));
				expect(rawRow(id)).toMatchObject({ fired: 0, injected: 0, close_reason: "expired" });
				expect(warnings("24시간 넘게 늦어")).toHaveLength(1);
				expect(wakes()).toEqual([]);
			});
		});
	});

	describe("ledger", () => {
		let dir: string;
		let store: Store | undefined;
		const clock = { now: () => T0 };
		const open = (): Store => {
			store = openStore({ path: join(dir, "jabbu.db"), clock, redact: (text: string) => text });
			return store;
		};
		const input = (label: string) => ({
			origin: ORIGIN,
			threadRef: THREAD_REF,
			label,
			note: NOTE,
			cron: null,
			zone: null,
			dueAt: T0 + 10 * MIN,
			expiresAt: T0 + 10 * MIN + DAY,
			closeOnPeer: false,
			now: T0,
		});

		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "jabbu-followup-ledger-"));
			chmodSync(dir, 0o700);
		});

		afterEach(() => {
			store?.close();
			store = undefined;
			rmSync(dir, { recursive: true, force: true });
		});

		test("case 2: claimOccurrence is a CAS on fired and refuses a closed row", () => {
			const { timers } = open().followups;
			const id = timers.arm(input("하나"));
			const next = { dueAt: T0 + 20 * MIN, expiresAt: T0 + 20 * MIN + DAY };
			expect(timers.claimOccurrence(id, 0, next)).toBe(true);
			expect(timers.claimOccurrence(id, 0, next)).toBe(false);
			expect(timers.open()[0]).toMatchObject({ fired: 1, dueAt: next.dueAt, expiresAt: next.expiresAt });
			expect(timers.claimOccurrence(id, 1, null)).toBe(true);
			expect(timers.open()[0]).toMatchObject({ fired: 2, dueAt: null });
			const closed = timers.arm(input("둘"));
			expect(store?.followups.close(closed, "disarmed", T0)).toBeDefined();
			expect(timers.claimOccurrence(closed, 0, null)).toBe(false);
		});

		test("case 16: releaseOccurrence is a CAS that refuses marked or closed rows", () => {
			const { timers } = open().followups;
			const id = timers.arm(input("하나"));
			const origDue = T0 + 10 * MIN;
			const origExpires = origDue + DAY;
			const next = { dueAt: T0 + 20 * MIN, expiresAt: T0 + 20 * MIN + DAY };
			expect(timers.claimOccurrence(id, 0, next)).toBe(true);
			expect(timers.releaseOccurrence(id, 2, { dueAt: origDue, expiresAt: origExpires })).toBe(false);
			expect(timers.releaseOccurrence(id, 0, { dueAt: origDue, expiresAt: origExpires })).toBe(false);
			expect(timers.releaseOccurrence(id, 1, { dueAt: origDue, expiresAt: origExpires })).toBe(true);
			expect(timers.open()[0]).toMatchObject({
				id,
				fired: 0,
				injected: 0,
				dueAt: origDue,
				expiresAt: origExpires,
			});

			// A row whose marker was already recorded may have posted and must never be released.
			expect(timers.claimOccurrence(id, 0, next)).toBe(true);
			expect(timers.recordFiredMarker(id, 1, `${CHANNEL}:${THREAD}`)).toBe(true);
			expect(timers.releaseOccurrence(id, 1, { dueAt: origDue, expiresAt: origExpires })).toBe(false);
			expect(timers.open()[0]).toMatchObject({ id, fired: 1, injected: 0 });

			// A closed row cannot be released.
			const closed = timers.arm(input("둘"));
			expect(timers.claimOccurrence(closed, 0, null)).toBe(true);
			expect(store?.followups.close(closed, "disarmed", T0)).toBeDefined();
			expect(timers.releaseOccurrence(closed, 1, { dueAt: origDue, expiresAt: origExpires })).toBe(false);
		});

		test("case 2b: recordFiredMarker links an occurrence to its marker; markInjected clears it", () => {
			const { timers } = open().followups;
			const id = timers.arm(input("하나"));
			expect(timers.claimOccurrence(id, 0, null)).toBe(true);
			expect(timers.unsettledMarked()).toEqual([]);
			const marker = `${CHANNEL}:${THREAD}`;
			expect(timers.recordFiredMarker(id, 2, marker)).toBe(false);
			expect(timers.recordFiredMarker(id, 1, marker)).toBe(true);
			const marked = timers.unsettledMarked();
			expect(marked).toHaveLength(1);
			expect(marked[0]).toMatchObject({ id, fired: 1, injected: 0, firedMarkerTs: marker });
			expect(timers.recordFiredMarker(id, 1, marker)).toBe(true);
			expect(timers.markInjected(id, 1)).toBe(true);
			expect(timers.unsettledMarked()).toEqual([]);
			expect(timers.recordFiredMarker(id, 1, marker)).toBe(false);
		});

		test("case 7b: settleMissed warns inside the settle transaction — a failed warning leaves the row open", () => {
			const { timers } = open().followups;
			const id = timers.arm(input("하나"));
			expect(timers.claimOccurrence(id, 0, null)).toBe(true);
			const failed = timers.settleMissed(T0, () => {
				throw new Error("SQLITE_FULL (test fault)");
			});
			// A failed warning rolls the settle back: the row stays open for the next sweep.
			expect(timers.open()[0]).toMatchObject({ id, fired: 1, injected: 0 });
			expect(failed.settled).toEqual([]);
			expect(failed.failed).toHaveLength(1);
			expect(failed.failed[0]?.row.id).toBe(id);
			// A succeeding warning settles it: closed as missed, warned once.
			const warned: number[] = [];
			const done = timers.settleMissed(T0, ({ row }) => {
				warned.push(row.id);
			});
			expect(done.failed).toEqual([]);
			expect(done.settled).toHaveLength(1);
			expect(done.settled[0]).toMatchObject({ n: 1, closed: true });
			expect(warned).toEqual([id]);
			expect(timers.open()).toEqual([]);
			expect(store?.followups.close(id, "disarmed", T0)).toBeUndefined();
		});

		test("case 4b: advancePastExpiry runs its callback inside the move — a failed warning leaves the row unmoved", () => {
			const { timers } = open().followups;
			const id = timers.arm({ ...input("반복"), cron: "*/10 * * * *", zone: "Asia/Seoul" });
			const before = timers.open()[0];
			const slot = T0 + 20 * MIN;
			expect(() =>
				timers.advancePastExpiry(id, slot, slot + DAY, T0 + DAY + 11 * MIN, () => {
					throw new Error("SQLITE_FULL (test fault)");
				}),
			).toThrow("SQLITE_FULL");
			// A failed warning rolls the move back: the row stays unmoved for the next sweep.
			expect(timers.open()[0]).toMatchObject({ id, dueAt: before?.dueAt, expiresAt: before?.expiresAt });
			// A succeeding callback moves it: the warning ran once, with the pre-move row.
			const warned: Array<{ id: number; nextAt: number }> = [];
			const moved = timers.advancePastExpiry(id, slot, slot + DAY, T0 + DAY + 11 * MIN, (row, nextAt) => {
				warned.push({ id: row.id, nextAt });
			});
			expect(moved).toMatchObject({ id, dueAt: slot, expiresAt: slot + DAY });
			expect(warned).toEqual([{ id, nextAt: slot }]);
		});

		test("case 11: a schema-17 ledger opens, gains the timer columns and the due index, and its old row reads dueAt null", () => {
			open().close();
			store = undefined;
			const file = join(dir, "jabbu.db");
			const old = new Database(file);
			old.run("DROP INDEX followups_open_due");
			for (const column of TIMER_COLUMNS) old.run(`ALTER TABLE followups DROP COLUMN ${column}`);
			old.run("INSERT INTO followups (origin, thread_ref, label, armed_at, expires_at) VALUES (?, ?, ?, ?, ?)", [
				ORIGIN,
				THREAD_REF,
				"옛 대기",
				T0,
				T0 + HOUR,
			]);
			old.run("PRAGMA user_version = 17");
			const before = (old.query("PRAGMA table_info(followups)").all() as unknown[]).length;
			old.close();
			expect(before).toBe(8);
			open().close();
			store = undefined;
			const db = new Database(file, { readonly: true });
			const columns = (db.query("PRAGMA table_info(followups)").all() as Array<{ name: string }>).map((c) => c.name);
			const indexes = (db.query("PRAGMA index_list(followups)").all() as Array<{ name: string }>).map((i) => i.name);
			db.close();
			for (const column of TIMER_COLUMNS) expect(columns).toContain(column);
			expect(indexes).toContain("followups_open_due");
			const again = open();
			expect(again.followups.openCount(THREAD_REF)).toBe(1);
			expect(again.followups.timers.open()).toEqual([]);
			expect(again.followups.close(1, "disarmed", T0)).toMatchObject({ label: "옛 대기", dueAt: null, setAt: null });
		});
	});

	describe("followup CLI", () => {
		let home: TestHome;
		let requests: Record<string, unknown>[];
		let answer: unknown;
		let server: IpcServer;
		const originThread = ["--origin", ORIGIN, "--thread", THREAD];

		beforeEach(() => {
			home = makeHome("jabbu-followup-timer-cli-");
			answer = { ok: true, id: 7, next: "2027-01-15 09:00" };
			({ requests, server } = startAnswerIpc(home, () => answer));
		});

		afterEach(async () => {
			await server.stop();
			home.remove();
		});

		test("arm forwards in/at/cron/zone/text/closeOnPeer, prints the id and the next time on stderr", async () => {
			const run = await runCliCapture(home.dir, [
				"followup",
				"arm",
				...originThread,
				"--label",
				LABEL,
				"--cron",
				"0 9 * * *",
				"--zone",
				"Asia/Tokyo",
				"--text",
				NOTE,
				"--close-on-peer-reply",
			]);
			expect(run).toEqual({ code: 0, stdout: "7\n", stderr: "next: 2027-01-15 09:00\n" });
			expect(requests).toEqual([
				{
					op: "followup_arm",
					origin: ORIGIN,
					thread: THREAD,
					label: LABEL,
					cron: "0 9 * * *",
					zone: "Asia/Tokyo",
					text: NOTE,
					closeOnPeer: true,
				},
			]);
		});

		test("list sends followup_list with the origin and prints the daemon's text", async () => {
			answer = { ok: true, text: "#3 | 코드 지도 | once" };
			const run = await runCliCapture(home.dir, ["followup", "list", "--origin", ORIGIN]);
			expect(run).toEqual({ code: 0, stdout: "#3 | 코드 지도 | once\n", stderr: "" });
			expect(requests).toEqual([{ op: "followup_list", origin: ORIGIN }]);
		});
	});
});

// `followup arm|disarm`, `inject --followup-id` and the TTL sweep against a real daemon on a fake Discord and a fake clock.
describe("followup-wait", () => {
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
		const started = testDaemon({
			config: home.config,
			channels: [new DiscordBinding(new DiscordChannel(over, { ownerUserId: OWNER }))],
			clock,
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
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
		transport = newTransport("⏳ 로그 회전");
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

		test("disarm closes the row and a displayed ⏳ ends as ✅; a second disarm is refused", async () => {
			const { id } = (await arm()) as { id: number };
			const answer = await ipc({ op: "followup_disarm", id });
			expect(answer).toEqual({ ok: true });
			expect(open()).toBe(0);
			expect(titles()).toEqual(["✅ 로그 회전"]);
			expect(((await ipc({ op: "followup_disarm", id })) as { ok: boolean }).ok).toBe(false);
		});

		test("disarm of one of two rows keeps ⏳", async () => {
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

		test("the close settles the thread, so a turn that ended before it does not leave ⏳", async () => {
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

		test.each(["!stop", "!new"])("%s in the thread closes every open row and the title ends ✅", async (command) => {
			await arm();
			await arm();
			await inject(command);
			expect(open()).toBe(0);
			await transport.waitForCall((call) => call.method === "patchChannel" && call.name === "✅ 로그 회전");
		});
	});

	describe("the turn cycle of an armed thread", () => {
		const named = (word: ThreadWord) => (call: { method: string; name?: string }) =>
			call.method === "patchChannel" && call.name === withThreadWord(word, "로그 회전");

		test("turn end → ⏳; the owner's message → 🔄 → ⏳; inject --followup-id → 🔄 → ✅", async () => {
			const { id } = (await arm()) as { id: number };
			const send = (text: string, followupId?: number) => inject(text, followupId);
			await send("백그라운드 걸어 둘게");
			await transport.waitForCall(named("working"));
			await transport.waitForCall(named("waiting"));
			await send("그동안 하나 더");
			await transport.waitForCall(
				(call) => titles().filter((name) => name === "⏳ 로그 회전").length === 2 && call.method === "patchChannel",
			);
			expect(titles()).toEqual(["🔄 로그 회전", "⏳ 로그 회전", "🔄 로그 회전", "⏳ 로그 회전"]);
			await send("[자동 후속] 코드 지도 끝남", id);
			await transport.waitForCall(named("done"));
			expect(open()).toBe(0);
			expect(titles().at(-1)).toBe("✅ 로그 회전");
		});

		test("two rows in the thread: the follow-up closing one leaves the thread ⏳ after its turn", async () => {
			const { id } = (await arm()) as { id: number };
			await arm({ label: "연쇄" });
			await inject("후속", id);
			await transport.waitForCall(named("working"));
			await transport.waitForCall(named("waiting"));
			expect(open()).toBe(1);
			expect(titles()).toEqual(["🔄 로그 회전", "⏳ 로그 회전"]);
		});
	});

	describe("TTL expiry", () => {
		test("a due row closes with one warning line and the thread ends ✅; a rescan and a restart warn no more", async () => {
			await arm({ ttlMin: 1 });
			await (daemon as Daemon).sweep();
			expect(open()).toBe(1);
			expect(warnings()).toHaveLength(0);
			clock.t += 61 * 60_000;
			await (daemon as Daemon).sweep();
			await transport.waitForPosts((text) => text.includes("코드 지도 자동 후속이 1분 안에 안 왔습니다"));
			expect(open()).toBe(0);
			expect(titles()).toEqual(["✅ 로그 회전"]);
			await (daemon as Daemon).sweep();
			expect(warnings()).toHaveLength(1);
			// A restart: a fresh adapter with an empty channel cache finds the row closed and posts nothing.
			await (daemon as Daemon).stop();
			const restarted = newTransport("⏳ 로그 회전");
			daemon = await boot(restarted);
			await daemon.sweep();
			await daemon.sweep();
			expect(warnings(restarted)).toHaveLength(0);
			expect(titles(restarted)).toEqual([]);
		});

		test("after a restart with an empty channel cache a due row still ends ✅ and warns once", async () => {
			await arm({ ttlMin: 1 });
			await (daemon as Daemon).stop();
			clock.t += 2 * 60_000;
			const restarted = newTransport("⏳ 로그 회전");
			daemon = await boot(restarted);
			await daemon.sweep();
			await restarted.waitForPosts((text) => text.includes("자동 후속이"));
			expect(titles(restarted)).toEqual(["✅ 로그 회전"]);
			await daemon.sweep();
			expect(warnings(restarted)).toHaveLength(1);
		});

		test("an unexpired row keeps the thread ⏳ after a sibling expired", async () => {
			await arm({ ttlMin: 1 });
			await arm({ ttlMin: 600 });
			clock.t += 61 * 60_000;
			await (daemon as Daemon).sweep();
			expect(open()).toBe(1);
			expect(titles()).toEqual([]);
		});
	});
});

describe("notify-cli", () => {
	const ORIGIN = "discord/ch/111111111111111111"; // gitleaks:allow (fake snowflake)
	const THREAD = "222222222222222222"; // gitleaks:allow (fake snowflake)

	let home: TestHome;
	let requests: Record<string, unknown>[];
	let answer: unknown;
	let server: ReturnType<typeof startIpcServer>;

	beforeEach(() => {
		home = makeHome("jabbu-notify-cli-");
		answer = { ok: true, opRef: "notify:abc123", id: 7, nonce: "n", threadRef: "t" };
		({ requests, server } = startAnswerIpc(home, () => answer));
	});

	afterEach(async () => {
		await server.stop();
		home.remove();
	});

	const originThread = ["--origin", ORIGIN, "--thread", THREAD];

	describe("notify", () => {
		test("sends the IPC notify op and prints the opRef", async () => {
			const run = await runCliCapture(home.dir, [
				"notify",
				...originThread,
				"--text",
				"[진행] 2/5 테스트 통과",
				"--stamp",
				"20261207-120000",
			]);
			expect(run).toEqual({ code: 0, stdout: "notify:abc123\n", stderr: "" });
			expect(requests).toEqual([
				{ op: "notify", origin: ORIGIN, thread: THREAD, text: "[진행] 2/5 테스트 통과", stamp: "20261207-120000" },
			]);
		});

		test.each(["2026-12-07", "20261207120000", "abc", ""])(
			"a --stamp of %p is refused before anything is sent",
			async (stamp) => {
				const run = await runCliCapture(home.dir, ["notify", "--origin", ORIGIN, "--text", "x", "--stamp", stamp]);
				expect(run.code).toBe(2);
				expect(requests).toEqual([]);
			},
		);

		test("a missing or blank --text is a usage error", async () => {
			expect((await runCliCapture(home.dir, ["notify", "--origin", ORIGIN])).code).toBe(2);
			expect((await runCliCapture(home.dir, ["notify", "--origin", ORIGIN, "--text", "  "])).code).toBe(2);
			expect(requests).toEqual([]);
		});

		test("a daemon refusal is exit 1 with its reason on stderr", async () => {
			answer = { ok: false, error: "notify thread is not a message id: x" };
			const run = await runCliCapture(home.dir, ["notify", "--origin", ORIGIN, "--thread", "x", "--text", "t"]);
			expect(run.code).toBe(1);
			expect(run.stdout).toBe("");
			expect(run.stderr).toContain("notify thread is not a message id");
		});

		test("with no daemon it tries every 2 seconds for at most 3 minutes, then fails", async () => {
			let now = 1_000_000;
			const sleeps: number[] = [];
			let calls = 0;
			const code = await notifyCommand(["--origin", ORIGIN, "--text", "t"], home.dir, {
				call: async () => {
					calls += 1;
					throw new IpcNotListening("nothing listens");
				},
				sleep: async (ms) => {
					sleeps.push(ms);
					now += ms;
				},
				now: () => now,
			});
			expect(code).toBe(1);
			expect(new Set(sleeps)).toEqual(new Set([2_000]));
			expect(calls).toBe(sleeps.length + 1);
			expect(sleeps.length * 2_000).toBeLessThanOrEqual(180_000);
			expect(sleeps.length * 2_000).toBeGreaterThan(170_000);
		});
	});

	describe("followup", () => {
		test("arm sends the op with the ttl and prints the id", async () => {
			const run = await runCliCapture(home.dir, [
				"followup",
				"arm",
				...originThread,
				"--label",
				"코드 지도",
				"--ttl-min",
				"90",
			]);
			expect(run).toEqual({ code: 0, stdout: "7\n", stderr: "" });
			expect(requests).toEqual([
				{ op: "followup_arm", origin: ORIGIN, thread: THREAD, label: "코드 지도", ttlMin: 90 },
			]);
		});

		test("arm refused by the daemon (a DM, no thread) exits 1", async () => {
			answer = { ok: false, error: "followup arm needs a server thread: a DM has none" };
			const run = await runCliCapture(home.dir, [
				"followup",
				"arm",
				"--origin",
				"discord/dm/123456789012345678",
				"--label",
				"x",
			]);
			expect(run.code).toBe(1);
			expect(run.stderr).toContain("a DM has none");
		});

		test("disarm sends the numeric id; arm and disarm reject malformed arguments", async () => {
			expect(await followupCommand(["disarm", "7"], home.dir)).toBe(0);
			expect(requests).toEqual([{ op: "followup_disarm", id: 7 }]);
			expect(await followupCommand(["disarm", "abc"], home.dir)).toBe(2);
			expect(await followupCommand(["disarm"], home.dir)).toBe(2);
			expect(await followupCommand(["arm", "--origin", ORIGIN, "--label", "x", "--ttl-min", "1.5"], home.dir)).toBe(2);
			expect(await followupCommand(["bogus"], home.dir)).toBe(2);
			expect(requests).toHaveLength(1);
		});
	});

	describe("inject --followup-id", () => {
		test("is sent as a number; a non-numeric id is a usage error", async () => {
			const run = await runCliCapture(home.dir, [
				"inject",
				...originThread,
				"--as-owner",
				"--text",
				"[자동 후속] 끝",
				"--followup-id",
				"7",
			]);
			expect(run.code).toBe(0);
			expect(requests[0]).toMatchObject({ op: "inject", followupId: 7, thread: THREAD });
			const bad = await runCliCapture(home.dir, [
				"inject",
				"--origin",
				ORIGIN,
				"--as-owner",
				"--text",
				"x",
				"--followup-id",
				"x",
			]);
			expect(bad.code).toBe(2);
			expect(requests).toHaveLength(1);
		});
	});
});
