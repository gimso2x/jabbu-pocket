import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DiscordCallError } from "../src/channel/discord-errors";
import { purposeMemo } from "../src/core/mailbox-purpose";
import type { MailboxDeps } from "../src/core/mailbox-types";
import type { Daemon } from "../src/daemon/daemon";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import { threadPlace, workingThreadName } from "../src/discord/thread-status";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { acceptanceItems } from "../src/tasks/docs";
import type { TaskRow } from "../src/tasks/ledger";
import { GUILD, makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";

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
