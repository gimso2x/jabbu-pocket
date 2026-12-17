import type { ChannelBinding } from "../../src/channel/adapter";
import type { Daemon } from "../../src/daemon/daemon";
import type { DaemonOptions } from "../../src/daemon/daemon-types";
import { createLogger } from "../../src/log";
import { redact } from "../../src/redact";
import { acceptanceItems } from "../../src/tasks/docs";
import type { NewTask, TaskRow } from "../../src/tasks/ledger";
import { GUILD, OWNER, type TestHome, WaitingDiscordTransport } from "./bot-home";
import type { FakeDiscordCall } from "./discord-fake-transport";
import { testDaemon } from "./disk";
import { FakeOmpDriver, FakeSessionStore } from "./fake-driver";

export const TASK_CHANNEL = "111111111111111111";
export const TASK_THREAD = "222222222222222222";
export type CardEdit = Extract<FakeDiscordCall, { method: "editMessage" }>;

/** A Discord transport that knows the task's server channel and its thread. */
export function threadTransport(): WaitingDiscordTransport {
	const discord = new WaitingDiscordTransport();
	discord.setChannel({ id: TASK_CHANNEL, type: 0, guildId: GUILD });
	discord.setChannel({ id: TASK_THREAD, type: 11, parentId: TASK_CHANNEL, guildId: GUILD });
	return discord;
}

let interactionSeq = 0n;
/** The owner presses the button `customId` of the card `cardId` in the task thread. */
export function pressButton(discord: WaitingDiscordTransport, customId: string, cardId: string): Promise<void> {
	interactionSeq += 1n;
	return discord.emitInteraction({
		id: String(800_000_000_000_000_000n + interactionSeq),
		application_id: "600000000000000000",
		type: 3,
		token: `token-${interactionSeq}`,
		channel_id: TASK_THREAD,
		guild_id: GUILD,
		member: { user: { id: OWNER } },
		data: { custom_id: customId, component_type: 2 },
		message: { id: cardId, channel_id: TASK_THREAD },
	});
}

/** A daemon over `binding` with fake omp children; its log lines go to `lines`, `over` replaces any option. */
export function taskDaemon(
	home: TestHome,
	binding: ChannelBinding,
	over: Partial<DaemonOptions> = {},
	lines: string[] = [],
): Daemon {
	const sessions = new FakeSessionStore();
	return testDaemon({
		config: home.config,
		channels: [binding],
		log: createLogger({ sink: (line) => lines.push(line), clock: { now: () => Date.now() }, redact }),
		driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		...over,
	});
}

/** A [TASK] in the task thread on the daemon's ledger; `over` changes any field. */
export const registerIn = (d: Daemon, over: Partial<NewTask> = {}): TaskRow =>
	d.store.tasks.register({
		title: "로그 회전",
		risk: "L2",
		originKey: `discord/ch/${TASK_CHANNEL}/t/${TASK_THREAD}`,
		threadRef: `${TASK_CHANNEL}:${TASK_THREAD}`,
		host: null,
		repo: "/r/repo",
		acceptance: acceptanceItems(["하나", "둘"]),
		...over,
	});

/** `registerIn`, then moved to `status` (a new task is `working`). */
export function seedStatus(d: Daemon, status: TaskRow["status"], over: Partial<NewTask> = {}): TaskRow {
	const row = registerIn(d, over);
	if (status !== "working") d.store.tasks.transition(row.taskId, status, "bot");
	return d.store.tasks.require(row.taskId);
}

/** The edits the bot made to the card message `ts`. */
export const cardEdits = (discord: WaitingDiscordTransport, ts: string): CardEdit[] =>
	discord.calls.filter((c): c is CardEdit => c.method === "editMessage" && c.messageId === ts);

/** The card's embed (header, fields, note) or, for a plain redraw, its content, as one string. */
export const cardText = (edit: CardEdit | undefined): string => JSON.stringify(edit?.embeds ?? edit?.content ?? "");
