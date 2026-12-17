import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DiscordCallError, DiscordRateLimitedError } from "../src/channel/discord-errors";
import type { ChannelRegistry } from "../src/channel/registry";
import { purposeMemo } from "../src/core/mailbox-purpose";
import type { MailboxDeps } from "../src/core/mailbox-types";
import type { Daemon } from "../src/daemon/daemon";
import { taskThreadStatusSync } from "../src/daemon/task-thread-status";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import { threadPlace, workingThreadName } from "../src/discord/thread-status";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { acceptanceItems } from "../src/tasks/docs";
import type { TaskLedger, TaskRow } from "../src/tasks/ledger";
import { GUILD, makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

describe("task-thread-status", () => {
	const CHANNEL = "111111111111111111";
	const THREAD = "222222222222222222";
	const OTHER = "333333333333333333";

	let home: TestHome;
	let daemon: Daemon;
	let transport: WaitingDiscordTransport;
	let logs: string[];

	beforeEach(async () => {
		home = makeHome("jabbu-task-thread-status-");
		logs = [];
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		transport.setChannel({ id: THREAD, type: 11, parentId: CHANNEL, guildId: GUILD, name: "로그 회전" });
		transport.setChannel({ id: OTHER, type: 11, parentId: CHANNEL, guildId: GUILD, name: "다른 일" });
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			config: home.config,
			channels: [new DiscordBinding(new DiscordChannel(transport, { ownerUserId: OWNER }))],
			log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => Date.now() }, redact }),
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
	});

	afterEach(async () => {
		await daemon.stop();
		home.remove();
	});

	/** A registered [TASK] in `thread`, moved to `status`. */
	function seed(status: TaskRow["status"], thread = THREAD): string {
		const tasks = daemon.store.tasks;
		const row = tasks.register({
			title: "로그 회전",
			risk: "L2",
			originKey: `discord/ch/${CHANNEL}/t/${thread}`,
			threadRef: `${CHANNEL}:${thread}`,
			host: null,
			repo: "/r/repo",
			acceptance: acceptanceItems(["하나"]),
			// A legacy row of the removed herdr runtime: the sweep never judges it, so the statuses this test sets stay
			// as set and only the thread word sync acts on them.
			runtime: "herdr",
		});
		if (status !== "working") tasks.transition(row.taskId, status, "bot");
		return row.taskId;
	}

	const renames = (thread = THREAD): (string | undefined)[] =>
		transport.calls.flatMap((call) => (call.method === "patchChannel" && call.channelId === thread ? [call.name] : []));

	describe("[TASK] thread state word", () => {
		test("working → blocked → done renames the thread once per word; an unchanged word is not patched again", async () => {
			const taskId = seed("working");
			await daemon.sweepTasks();
			await daemon.sweepTasks();
			expect(renames()).toEqual(["[working] 로그 회전"]);
			daemon.store.tasks.transition(taskId, "blocked", "bot");
			await daemon.sweepTasks();
			daemon.store.tasks.transition(taskId, "cancelled", "human");
			await daemon.sweepTasks();
			await daemon.sweepTasks();
			expect(renames()).toEqual(["[working] 로그 회전", "[waiting] 로그 회전", "[done] 로그 회전"]);
		});

		test("the last [TASK] closing leaves [waiting] while an armed follow-up of the thread is open, then [done]", async () => {
			const taskId = seed("working");
			await daemon.sweepTasks();
			const followup = daemon.store.followups.arm({
				origin: `discord/ch/${CHANNEL}`,
				threadRef: `${CHANNEL}:${THREAD}`,
				label: "코드 지도",
				now: Date.now(),
				ttlMs: 60_000,
			});
			daemon.store.tasks.transition(taskId, "cancelled", "human");
			await daemon.sweepTasks();
			expect(renames()).toEqual(["[working] 로그 회전", "[waiting] 로그 회전"]);
			daemon.store.followups.close(followup, "disarmed", Date.now());
			await daemon.sweepTasks();
			expect(renames()).toEqual(["[working] 로그 회전", "[waiting] 로그 회전", "[done] 로그 회전"]);
		});

		test("one working task in a thread outweighs its task in review; each thread gets its own word", async () => {
			seed("review");
			seed("working");
			seed("review", OTHER);
			await daemon.sweepTasks();
			expect(renames()).toEqual(["[working] 로그 회전"]);
			expect(renames(OTHER)).toEqual(["[waiting] 다른 일"]);
		});

		test("a refusal with a Discord code (archived) is not asked again; a failure without one is retried on the next sweep", async () => {
			seed("working");
			seed("working", OTHER);
			transport.failNext.patchChannel = [
				new DiscordCallError("definitive", "discord_http_400:50083 Thread is archived", 400, 50083),
				new DiscordCallError("definitive", "discord_http_500", 500),
			];
			await daemon.sweepTasks();
			expect(logs.filter((l) => l.includes("event=task_thread_status_refused"))).toHaveLength(1);
			expect(logs.filter((l) => l.includes("event=task_thread_status_failed"))).toHaveLength(1);
			await daemon.sweepTasks();
			expect(renames().length + renames(OTHER).length).toBe(3);
		});
	});

	describe("thread place across a status change", () => {
		test("the state word never reaches the place, so the purpose memo is not re-sent", () => {
			expect(threadPlace("[working] 자동 제목")).toBe("자동 제목");
			expect(threadPlace("[done] 자동 제목")).toBe("자동 제목");
			let place = "[working] 자동 제목";
			const deps = {
				conversationContext: () => ({ channelName: "배포", threadName: threadPlace(place) }),
			} as unknown as MailboxDeps;
			const memo = purposeMemo();
			expect(memo(deps, true)).not.toBeNull();
			place = "[done] 자동 제목";
			expect(memo(deps, false)).toBeNull();
		});
	});

	describe("workingThreadName against the 100-code-point thread name limit", () => {
		test("a long title is cut safely, never past THREAD_NAME_MAX", () => {
			const name = workingThreadName("가".repeat(200));
			expect(name).toBe(`[working] ${"가".repeat(90)}`);
			expect(name.length).toBeLessThanOrEqual(100);
			const emoji = workingThreadName("😀".repeat(120));
			expect(emoji.length).toBeLessThanOrEqual(100);
			expect(/[\uD800-\uDBFF]$/.test(emoji)).toBe(false);
		});
	});
});

describe("task-thread-status-restart", () => {
	const THREAD = "111111111111111111:222222222222222222";

	/** A fake ledger + channel port shared by two sync instances: the second instance is a simulated restart. */
	function rig() {
		let now = 1_000_000;
		let status: TaskRow["status"] = "working";
		let closedAt: number | null = null;
		const calls: Array<{ word: string; at: number }> = [];
		const logs: string[] = [];
		let nextError: Error | undefined;
		let followupsOpen = 0;
		const port = {
			platform: "discord",
			setThreadStatus: async (_target: unknown, word: string) => {
				calls.push({ word, at: now });
				if (nextError !== undefined) {
					const error = nextError;
					nextError = undefined;
					throw error;
				}
			},
		};
		const channels = {
			forConversation: () => ({ port, target: { conversationId: "111111111111111111" } }),
		} as unknown as ChannelRegistry;
		const tasks = {
			listActive: () => (status === "working" || status === "blocked" ? [{ threadRef: THREAD, status }] : []),
			listInReview: () => (status === "review" ? [{ threadRef: THREAD, status }] : []),
			listClosedSince: (since: number) =>
				closedAt !== null && closedAt >= since ? [{ threadRef: THREAD, status, closedAt }] : [],
		} as unknown as TaskLedger;
		const makeSync = () =>
			taskThreadStatusSync({
				tasks,
				channels,
				clock: { now: () => now },
				log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => now }, redact }),
				followups: { openCount: () => followupsOpen },
			});
		return {
			calls,
			logs,
			makeSync,
			advance: (ms: number) => {
				now += ms;
			},
			close: (next: "done" | "cancelled") => {
				status = next;
				closedAt = now;
			},
			setFollowupsOpen: (n: number) => {
				followupsOpen = n;
			},
			failNext: (error: Error) => {
				nextError = error;
			},
		};
	}

	describe("[TASK] thread rename across a restart (r70 F6)", () => {
		test("a fresh sync instance after the task closes still renames the thread [done]", async () => {
			const r = rig();
			const before = r.makeSync();
			await before();
			expect(r.calls).toEqual([{ word: "working", at: 1_000_000 }]);
			r.close("done");
			// Simulated restart: a new sync instance, same ledger, empty in-memory words.
			const after = r.makeSync();
			await after();
			expect(r.calls).toEqual([
				{ word: "working", at: 1_000_000 },
				{ word: "done", at: 1_000_000 },
			]);
			// The replay is one-shot: a later sweep asks nothing again.
			await after();
			expect(r.calls).toHaveLength(2);
		});

		test("a cancelled task's thread is replayed the same way", async () => {
			const r = rig();
			const before = r.makeSync();
			await before();
			r.close("cancelled");
			const after = r.makeSync();
			await after();
			expect(r.calls.map((c) => c.word)).toEqual(["working", "done"]);
		});

		test("a closed task with an open follow-up replays [waiting], then [done] once it closes", async () => {
			const r = rig();
			const before = r.makeSync();
			await before();
			r.setFollowupsOpen(1);
			r.close("done");
			const after = r.makeSync();
			await after();
			expect(r.calls.map((c) => c.word)).toEqual(["working", "waiting"]);
			r.setFollowupsOpen(0);
			await after();
			expect(r.calls.map((c) => c.word)).toEqual(["working", "waiting", "done"]);
		});

		test("a 429 on the replayed rename cools down in the new instance and retries after the Retry-After", async () => {
			const r = rig();
			const before = r.makeSync();
			await before();
			r.close("done");
			const after = r.makeSync();
			r.failNext(new DiscordRateLimitedError(60_000));
			await after();
			expect(r.calls.map((c) => c.word)).toEqual(["working", "done"]);
			// Inside the cooldown the replay is not asked again.
			r.advance(30_000);
			await after();
			expect(r.calls).toHaveLength(2);
			// After the cooldown the replay retries once and lands.
			r.advance(45_000);
			await after();
			expect(r.calls.map((c) => c.word)).toEqual(["working", "done", "done"]);
			expect(r.logs.filter((line) => line.includes("task_thread_status_rate_limited"))).toHaveLength(1);
		});

		test("a task closed before the replay window is not replayed", async () => {
			const r = rig();
			const before = r.makeSync();
			await before();
			r.close("done");
			// More than the replay window passes before the restart: the thread stays as it was.
			r.advance(25 * 60 * 60_000);
			const after = r.makeSync();
			await after();
			expect(r.calls.map((c) => c.word)).toEqual(["working"]);
		});
	});
});

describe("task-thread-status-retry", () => {
	const THREAD = "111111111111111111:222222222222222222";

	function rig() {
		let now = 1_000_000;
		let status: TaskRow["status"] = "working";
		const calls: Array<{ word: string; at: number }> = [];
		const logs: string[] = [];
		let nextError: Error | undefined;
		const port = {
			platform: "discord",
			setThreadStatus: async (_target: unknown, word: string) => {
				calls.push({ word, at: now });
				if (nextError !== undefined) {
					const error = nextError;
					nextError = undefined;
					throw error;
				}
			},
		};
		const channels = {
			forConversation: () => ({ port, target: { conversationId: "111111111111111111" } }),
		} as unknown as ChannelRegistry;
		const row = () => ({ threadRef: THREAD, status }) as unknown as TaskRow;
		const sync = taskThreadStatusSync({
			tasks: { listActive: () => [row()], listInReview: () => [], listClosedSince: () => [] } as unknown as TaskLedger,
			channels,
			clock: { now: () => now },
			log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => now }, redact }),
			followups: { openCount: () => 0 },
		});
		return {
			sync,
			calls,
			logs,
			advance: (ms: number) => {
				now += ms;
			},
			setStatus: (next: TaskRow["status"]) => {
				status = next;
			},
			failNext: (error: Error) => {
				nextError = error;
			},
		};
	}

	describe("[TASK] thread rename 429 cooldown (r59 F3)", () => {
		test("a 429 queues the word with retryAt: no warn, no retry inside the cooldown, one retry after it", async () => {
			const r = rig();
			await r.sync();
			expect(r.calls).toEqual([{ word: "working", at: 1_000_000 }]);
			r.setStatus("blocked");
			r.failNext(new DiscordRateLimitedError(60_000));
			await r.sync();
			expect(r.calls).toEqual([
				{ word: "working", at: 1_000_000 },
				{ word: "waiting", at: 1_000_000 },
			]);
			expect(r.logs.filter((line) => line.includes("task_thread_status_rate_limited"))).toHaveLength(1);
			expect(r.logs.filter((line) => line.includes("task_thread_status_failed"))).toEqual([]);
			// Inside the Retry-After the rename is not asked again.
			r.advance(30_000);
			await r.sync();
			expect(r.calls).toHaveLength(2);
			expect(r.logs.filter((line) => line.includes("task_thread_status_rate_limited"))).toHaveLength(1);
			// After the cooldown the tick asks once and the word lands.
			r.advance(45_000);
			await r.sync();
			expect(r.calls).toEqual([
				{ word: "working", at: 1_000_000 },
				{ word: "waiting", at: 1_000_000 },
				{ word: "waiting", at: 1_075_000 },
			]);
		});

		test("while cooling, the pending word follows the newest desired word", async () => {
			const r = rig();
			await r.sync();
			expect(r.calls).toEqual([{ word: "working", at: 1_000_000 }]);
			r.setStatus("blocked");
			r.failNext(new DiscordRateLimitedError(60_000));
			await r.sync();
			expect(r.calls).toHaveLength(2);
			// The word flips back to what is shown, then to the refused word again, all inside the cooldown.
			r.setStatus("working");
			r.advance(30_000);
			await r.sync();
			r.setStatus("blocked");
			await r.sync();
			expect(r.calls).toHaveLength(2);
			// The retry asks for the newest word (waiting), not the word the flips left behind.
			r.advance(45_000);
			await r.sync();
			expect(r.calls).toEqual([
				{ word: "working", at: 1_000_000 },
				{ word: "waiting", at: 1_000_000 },
				{ word: "waiting", at: 1_075_000 },
			]);
		});

		test("a desired word that already matches the set word is not renamed early: the thread stays skipped until the Retry-After ends", async () => {
			const r = rig();
			await r.sync();
			r.setStatus("blocked");
			r.failNext(new DiscordRateLimitedError(60_000));
			await r.sync();
			expect(r.calls).toHaveLength(2);
			// The word flips back to what is already shown: nothing is asked, and the thread stays skipped.
			r.setStatus("working");
			r.advance(30_000);
			await r.sync();
			expect(r.calls).toHaveLength(2);
			// Past the Retry-After there is still nothing to ask: the refused word is no longer wanted.
			r.advance(90_000);
			await r.sync();
			expect(r.calls).toHaveLength(2);
		});
	});
});
