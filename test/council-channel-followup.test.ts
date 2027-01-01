import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DiscordChannelConfig } from "../src/config";
import type { Daemon } from "../src/daemon/daemon";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import {
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	OWNER,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

// `!council` keeps its thread waiting with a follow-up row. A channel-body command has no thread: a row there would
// make the ledger call the command's message a thread, and the answers to it would be dropped as a deleted thread's.
describe("daemon: !council follow-up row", () => {
	const ROOT = "720000000000000001";
	let home: TestHome;
	let daemon: Daemon;
	let transport: WaitingDiscordTransport;

	beforeEach(async () => {
		home = makeHome("jabbu-council-row-");
		writeFileSync(
			home.config.ompExecutable,
			`#!/bin/sh
case "$*" in
  *"session lease"*) echo '{"held":[],"unknown":[]}' ;;
  *"--mode json"*) echo '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"COUNCIL-ANSWER"}]}}' ;;
  *) echo "omp/0.0.0-stub" ;;
esac
`,
		);
		transport = new WaitingDiscordTransport();
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		const discord = home.config.channels.discord as DiscordChannelConfig;
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			config: {
				...home.config,
				council: { models: ["a/one", "b/two"] },
				channels: { ...home.config.channels, discord: { ...discord, mentionFreeChannels: [CHANNEL] } },
			},
			channels: [discordBinding(transport)],
			log: createLogger({ sink: () => {}, clock: { now: () => Date.now() }, redact }),
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
	});

	afterEach(async () => {
		await daemon.stop();
		home.remove();
	});

	const owner = (id: string, channelId: string, content: string) =>
		transport.emitMessage({ id, channel_id: channelId, guild_id: GUILD, author: { id: OWNER }, content, type: 0 });
	const result = (text: string) => text.includes("COUNCIL-ANSWER");

	test("AC-7: a channel-body !council answers its message with the start notice and the result, without a row", async () => {
		await owner(ROOT, CHANNEL, "!council 질문");
		await transport.waitForPosts(result);

		const replies = transport.posts((text) => text.includes("협의") || result(text));
		expect(replies.length).toBeGreaterThanOrEqual(2);
		for (const post of replies) {
			expect([post.channelId, post.messageReference?.messageId]).toEqual([CHANNEL, ROOT]);
		}
		expect(daemon.store.followups.hasRow(`${CHANNEL}:${ROOT}`)).toBe(false);
	});

	test("AC-7: a !council in a thread opens a row and closes it when the council ends", async () => {
		await owner(ROOT, CHANNEL, "작업");
		await transport.waitForPosts((text) => text.includes("ECHO"));
		const threadRef = `${CHANNEL}:${ROOT}`;
		const followups = daemon.store.followups;
		const closed = Promise.withResolvers<void>();
		const close = followups.close.bind(followups);
		followups.close = (...args) => {
			const row = close(...args);
			closed.resolve();
			return row;
		};

		await owner("720000000000000002", ROOT, "!council 질문");
		await transport.waitForPosts(result);
		await closed.promise;

		expect(followups.hasRow(threadRef)).toBe(true);
		expect(followups.openCount(threadRef)).toBe(0);
	});

	test("AC-7: a !council in a lane's thread still opens and closes a row", async () => {
		const thread = "720000000000000009";
		const threadRef = `${CHANNEL}:${thread}`;
		transport.setChannel({ id: thread, type: 11, parentId: CHANNEL, guildId: GUILD });
		daemon.store.insertLane({
			name: "council-lane",
			title: "council lane",
			threadRef,
			originKey: "jabbu/work/council-lane",
			cwd: home.dir,
			sessionDir: join(home.dir, "sessions", "council-lane"),
			meta: { startedAt: 0, lastProgressAt: 0, steerSeq: 0 },
		});
		const followups = daemon.store.followups;
		const closed = Promise.withResolvers<void>();
		const close = followups.close.bind(followups);
		followups.close = (...args) => {
			const row = close(...args);
			closed.resolve();
			return row;
		};

		await owner("720000000000000010", thread, "!council 질문");
		await transport.waitForPosts(result);
		await closed.promise;

		expect(followups.hasRow(threadRef)).toBe(true);
		expect(followups.openCount(threadRef)).toBe(0);
	});
});
