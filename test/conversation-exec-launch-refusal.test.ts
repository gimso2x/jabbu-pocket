// A refused lane launch drops the messages that waited behind it: the owner is told, and their ⏳ status and 👀 end as
// cancelled. Driven through the daemon so the delivery pump does the status finish.
import { expect, test } from "bun:test";
import { Daemon } from "../src/daemon/daemon";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { CHANNEL, discordBinding, GUILD, makeHome, OWNER, WaitingDiscordTransport } from "./helpers/bot-home";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { makeRepo } from "./helpers/git-fixtures";
import { removeRepoAndWorktrees } from "./helpers/lane-harness";
import { within } from "./helpers/within";

const snowflake = (n: number) => String(700_000_000_000_000_000n + BigInt(n));
const THREAD = snowflake(9101);
const DROPPED = "기다리던 메시지 1개를 전달하지 않고 취소했습니다";

/** Also announces the removal of the follow-up message's reaction, which the base waiters do not watch. */
class ReactionTransport extends WaitingDiscordTransport {
	readonly unreacted = Promise.withResolvers<void>();
	override async removeReaction(args: Parameters<WaitingDiscordTransport["removeReaction"]>[0]) {
		const limit = await super.removeReaction(args);
		if (args.messageId === snowflake(9102)) this.unreacted.resolve();
		return limit;
	}
}

/** A lane whose `/super-plan` command is missing; `followUp` writes in its thread while the launch is being checked. */
async function refusedLaunch(followUp: boolean) {
	const home = makeHome("jabbu-refused-");
	const repos: string[] = [];
	const entered = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const transport = new ReactionTransport();
	transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
	const sessions = new FakeSessionStore();
	const discord = home.config.channels.discord;
	if (discord === undefined) throw new Error("no discord config");
	const daemon = new Daemon({
		config: {
			...home.config,
			channels: { ...home.config.channels, discord: { ...discord, mentionFreeChannels: [CHANNEL] } },
			hostSessionCeiling: 0,
		},
		channels: [discordBinding(transport, { peerBots: [] })],
		log: createLogger({ sink: () => undefined, clock: { now: Date.now }, redact }),
		ompVersion: "omp-test 0",
		bootId: "boot-refused",
		stopDrainMs: 0,
		sweepMs: 3_600_000,
		gateSweepMs: 0,
		driverFactory: (origin, sessionDir) => {
			const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true, commands: [] });
			if (String(origin).includes("/work/")) {
				const commands = driver.availableCommands.bind(driver);
				driver.availableCommands = async () => {
					entered.resolve();
					await gate.promise;
					return commands();
				};
			}
			return driver;
		},
	});
	const cleanup = async () => {
		await daemon.stop();
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	};
	try {
		await daemon.start();
		const repo = makeRepo(repos);
		const message = (n: number, text: string, channel: string) => ({
			id: snowflake(n),
			channel_id: channel,
			guild_id: GUILD,
			author: { id: OWNER },
			content: text,
			type: 0,
		});
		await transport.emitMessage(message(9101, `작업: 계획 @${repo}\n/super-plan 계획해 줘`, CHANNEL));
		await within(entered.promise, 10_000, "the launch check");
		if (followUp) {
			await transport.emitMessage(message(9102, "추가 지시입니다", THREAD));
			await transport.waitForPosts((text) => text.startsWith("⏳ 작업 중"), 2);
		}
		gate.resolve();
		await transport.waitForPosts((text) => text.includes("레인을 시작하지 못했습니다"));
	} catch (error) {
		await cleanup();
		throw error;
	}
	return { daemon, transport, cleanup };
}

test("a message waiting behind a refused launch is reported once and its status and reaction end as cancelled", async () => {
	const { transport, cleanup } = await refusedLaunch(true);
	try {
		await transport.waitForPosts((text) => text.includes(DROPPED));
		await transport.waitForCall((c) => c.method === "editMessage" && (c.content ?? "").startsWith("🚫 취소됨"));
		await within(transport.unreacted.promise, 10_000, "the 👀 on the dropped message to go");
		expect(transport.posts((text) => text.includes(DROPPED)).map((post) => post.channelId)).toEqual([THREAD]);
	} finally {
		await cleanup();
	}
}, 30_000);

test("a refused launch with nothing waiting adds no notice of its own", async () => {
	const { daemon, transport, cleanup } = await refusedLaunch(false);
	try {
		await daemon.sweep();
		expect(daemon.store.listDeliveries().filter((d) => d.opRef.startsWith("queue:"))).toEqual([]);
		expect(transport.posts((text) => text.includes("취소했습니다"))).toEqual([]);
	} finally {
		await cleanup();
	}
}, 30_000);
