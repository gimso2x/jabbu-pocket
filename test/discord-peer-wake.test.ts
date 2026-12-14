import { beforeEach, describe, expect, test } from "bun:test";
import type { CoreSink, DeliverySource, InboundMessage } from "../src/channel/types";
import { DiscordAdapter, type DiscordAdapterOptions } from "../src/discord/adapter";
import type { BackfillCursors, BackfillTarget } from "../src/discord/backfill";
import { DiscordChannel } from "../src/discord/channel";
import type { PeerWakeChild, PeerWakeSpawn } from "../src/discord/peer-wake";
import type { DiscordMessageEvent } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

// Peer wake hook (`peerBots[].wakeCommand`): a live server message that mentions a sleeping peer runs its wake command,
// while the message's own handling stays exactly as it was. Judgment, the 120 s debounce, the in-flight skip, the
// timeout kill and `stop()` ride an injected spawn, clock and timers.
describe("discord peer wake", () => {
	const OWNER = "100000000000000001";
	const STRANGER = "100000000000000002";
	const BOT = "500000000000000000";
	const PEER = "200000000000000001";
	const PEER2 = "200000000000000002";
	const QUIET = "200000000000000003"; // a registered peer with no wake command
	const ROLE = "900000000000000001"; // PEER's managed role
	const GUILD = "300000000000000001";
	const OTHER_GUILD = "300000000000000002";
	const CH = "111111111111111111";
	const LOG = "111111111111111119";
	const DM = "123456789012345678";
	const WAKE = ["/usr/local/bin/wake-peer"];
	const WAKE2 = ["/usr/local/bin/wake-peer", "--second"];
	const PEERS = [
		{ userId: PEER, name: "peer", wakeCommand: WAKE },
		{ userId: PEER2, name: "peer2", wakeCommand: WAKE2 },
		{ userId: QUIET, name: "quiet" },
	];
	const DEBOUNCE_MS = 120_000;
	const TIMEOUT_MS = 180_000;
	const KILL_GRACE_MS = 5_000;
	const STDIO = { stdin: "ignore", stdout: "ignore", stderr: "ignore" };

	/** A fake wake command: the test settles it by hand, and sees every signal it was sent. */
	interface Run {
		argv: readonly string[];
		options: unknown;
		child: FakeChild;
	}
	interface FakeChild extends PeerWakeChild {
		kills: string[];
		finish(code: number): void;
		fail(error: Error): void;
	}
	interface FakeTimers {
		setTimer: (fn: () => void, ms: number) => unknown;
		clearTimer: (handle: unknown) => void;
		/** Runs every pending timer of exactly this delay once; the number it ran. */
		fire(ms: number): number;
		delays(): number[];
	}

	let transport: FakeDiscordTransport;
	let inbound: InboundMessage[];
	let logs: string[];
	let failures: number;
	let seq: bigint;
	let runs: Run[];
	let clockMs: number;
	let timers: FakeTimers;
	let spawnError: Error | undefined;

	const noDeliveries: DeliverySource = {
		claimDue: () => [],
		confirm: () => {},
		fail: () => {},
		defer: () => {},
	};

	function fakeTimers(): FakeTimers {
		let next = 0;
		const pending = new Map<number, { fn: () => void; ms: number }>();
		return {
			setTimer: (fn, ms) => {
				next += 1;
				pending.set(next, { fn, ms });
				return next;
			},
			clearTimer: (handle) => void pending.delete(handle as number),
			fire: (ms) => {
				const hits = [...pending].filter(([, timer]) => timer.ms === ms);
				for (const [id, timer] of hits) {
					pending.delete(id);
					timer.fn();
				}
				return hits.length;
			},
			delays: () => [...pending.values()].map((timer) => timer.ms),
		};
	}

	function fakeChild(): FakeChild {
		const settled = Promise.withResolvers<number>();
		const kills: string[] = [];
		return {
			exited: settled.promise,
			kills,
			kill: (signal) => void kills.push(signal),
			finish: (code) => settled.resolve(code),
			fail: (error) => settled.reject(error),
		};
	}

	const spawn: PeerWakeSpawn = (argv, options) => {
		if (spawnError !== undefined) throw spawnError;
		const child = fakeChild();
		runs.push({ argv: [...argv], options, child });
		return child;
	};

	function core(): CoreSink {
		const seen = new Set<string>();
		return {
			onInbound: (message) => {
				if (seen.has(message.platformMessageId)) return { duplicate: true };
				seen.add(message.platformMessageId);
				inbound.push(message);
				return undefined;
			},
			onCommand: () => undefined,
			onAction: () => {},
			knowsThread: (threadRef) => inbound.some((m) => m.threadRef === threadRef),
			hasInbound: (platformMessageId) => inbound.some((m) => m.platformMessageId === platformMessageId),
			inboundOrigin: (id) => inbound.find((m) => m.platformMessageId === id)?.originKey,
		};
	}

	async function make(options: Partial<DiscordAdapterOptions> = {}): Promise<DiscordAdapter> {
		transport = new FakeDiscordTransport({ botUserId: BOT });
		transport.setChannel({ id: CH, type: 0, guildId: GUILD });
		transport.setChannel({ id: LOG, type: 0, guildId: GUILD });
		const made = new DiscordAdapter({
			channel: new DiscordChannel(transport, { ownerUserId: OWNER }),
			core: core(),
			deliveries: noDeliveries,
			ownerUserId: OWNER,
			clock: { now: () => 1_800_000_000_000 },
			log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact }),
			onInboundFailure: () => {
				failures += 1;
			},
			inline: { originOf: (id) => inbound.find((m) => m.platformMessageId === id)?.originKey },
			peerBots: PEERS,
			peerWake: {
				spawn,
				now: () => clockMs,
				setTimer: (fn, ms) => timers.setTimer(fn, ms),
				clearTimer: (handle) => timers.clearTimer(handle),
				timeoutMs: TIMEOUT_MS,
				debounceMs: DEBOUNCE_MS,
				killGraceMs: KILL_GRACE_MS,
			},
			...options,
		});
		await made.start();
		return made;
	}

	function nextId(): string {
		seq += 1n;
		return String(700_000_000_000_000_000n + seq);
	}

	function message(content: string, overrides: Partial<DiscordMessageEvent> = {}): DiscordMessageEvent {
		return { id: nextId(), channel_id: CH, guild_id: GUILD, author: { id: OWNER }, content, type: 0, ...overrides };
	}

	const logged = (needle: string) => logs.some((line) => line.includes(needle));
	const occurrences = (needle: string) => logs.filter((line) => line.includes(needle)).length;
	const droppedAs = (reason: string) =>
		logs.some((line) => line.includes("event=inbound_dropped") && line.includes(`reason=${reason}`));
	/** Lets the wake's `exited` callbacks (and the logs they write) run: no timers, no sleeps. */
	const flush = async (): Promise<void> => {
		for (let i = 0; i < 5; i += 1) await Promise.resolve();
	};

	/** Backfill recovery over one channel, its watermark older than every test id so each message is in range. */
	function recoveryOf(channelId: string): { cursors: BackfillCursors; targets: () => BackfillTarget[] } {
		const keys = new Map<string, string>([[`dc:${channelId}`, "1"]]);
		return {
			cursors: {
				getCursor: (key) => keys.get(key),
				setCursor: (key, value) => void keys.set(key, value),
				deleteCursor: (key) => void keys.delete(key),
			},
			targets: () => [{ channelId, dm: false }],
		};
	}

	beforeEach(() => {
		inbound = [];
		logs = [];
		failures = 0;
		seq = 0n;
		runs = [];
		clockMs = 1_800_000_000_000;
		timers = fakeTimers();
		spawnError = undefined;
	});

	describe("AC-2 one mention runs the configured command once", () => {
		test("an owner post that mentions the peer spawns the configured argv with every stdio ignored, and is dropped as before", async () => {
			const made = await make();
			await made.handleMessage(message(`<@${PEER}> 스펙 검토 부탁`));
			expect(runs).toHaveLength(1);
			expect(runs[0]?.argv).toEqual(WAKE);
			expect(runs[0]?.options).toEqual(STDIO);
			expect(inbound).toHaveLength(0);
			expect(droppedAs("not_addressed")).toBe(true);
			expect(failures).toBe(0);
		});
	});

	describe("AC-3 the debounce and the in-flight skip", () => {
		test("a second mention 60 s later is skipped as debounce; 121 s after the start one runs again", async () => {
			const made = await make();
			await made.handleMessage(message(`<@${PEER}> 깨워`));
			expect(runs).toHaveLength(1);
			runs[0]?.child.finish(0);
			await flush();
			expect(logged("event=peer_wake_done")).toBe(true);

			clockMs += 60_000;
			await made.handleMessage(message(`<@${PEER}> 깨워`));
			expect(runs).toHaveLength(1);
			expect(occurrences("event=peer_wake_skipped")).toBe(1);
			expect(logged("reason=debounce")).toBe(true);

			clockMs += 61_000;
			await made.handleMessage(message(`<@${PEER}> 깨워`));
			expect(runs).toHaveLength(2);
		});

		test("a mention 121 s later while the first command still runs is skipped as running, without restarting the window", async () => {
			const made = await make();
			await made.handleMessage(message(`<@${PEER}> 깨워`));
			clockMs += 121_000;
			await made.handleMessage(message(`<@${PEER}> 깨워`));
			expect(runs).toHaveLength(1);
			expect(logged("reason=running")).toBe(true);
			// The skipped mention did not move the start: at 181 s from the first start it is past the window already.
			runs[0]?.child.finish(0);
			await flush();
			clockMs += 60_000;
			await made.handleMessage(message(`<@${PEER}> 깨워`));
			expect(runs).toHaveLength(2);
		});

		test("a command that ended with exit code 1 still consumes the window", async () => {
			const made = await make();
			await made.handleMessage(message(`<@${PEER}> 깨워`));
			runs[0]?.child.finish(1);
			await flush();
			expect(occurrences("event=peer_wake_failed")).toBe(1);
			clockMs += 60_000;
			await made.handleMessage(message(`<@${PEER}> 깨워`));
			expect(runs).toHaveLength(1);
			expect(logged("reason=debounce")).toBe(true);
		});

		test("each peer keeps its own window: waking one does not silence the other", async () => {
			const made = await make();
			await made.handleMessage(message(`<@${PEER}> 깨워`));
			await made.handleMessage(message(`<@${PEER2}> 깨워`));
			expect(runs.map((run) => run.argv)).toEqual([WAKE, WAKE2]);
		});
	});

	describe("AC-4 what never wakes a peer", () => {
		test("backfill (ingest), injected owner text, an edit, a DM, another guild, the log channel", async () => {
			const made = await make({ guildIds: [GUILD], logChannel: LOG });
			const backfill = recoveryOf(CH);
			transport.history.set(CH, [message(`<@${PEER}> 지난 글`)]);
			await made.stop();
			const made2 = await make({ guildIds: [GUILD], logChannel: LOG, recovery: backfill });
			made2.recover();
			await made2.recoveryIdle();
			expect(runs).toHaveLength(0);

			await made2.ingestOwner({ conversationId: CH, kind: "ch", messageId: nextId(), text: `<@${PEER}> 주입` });
			expect(runs).toHaveLength(0);

			await made2.handleMessageUpdate({
				id: nextId(),
				channel_id: CH,
				guild_id: GUILD,
				author: { id: OWNER },
				content: `<@${PEER}> 고침`,
				type: 0,
				edited_timestamp: new Date(clockMs).toISOString(),
			});
			expect(runs).toHaveLength(0);

			await made2.handleMessage(message(`<@${PEER}> 디엠`, { channel_id: DM, guild_id: undefined }));
			await made2.handleMessage(message(`<@${PEER}> 남의 길드`, { guild_id: OTHER_GUILD }));
			await made2.handleMessage(message(`<@${PEER}> 로그 채널`, { channel_id: LOG }));
			expect(runs).toHaveLength(0);
		});

		test("a stranger, the peer itself, a peer with no wake command, and a post that mentions nobody", async () => {
			const made = await make();
			await made.handleMessage(message(`<@${PEER}> 안녕`, { author: { id: STRANGER } }));
			await made.handleMessage(message(`<@${PEER}> 나`, { author: { id: PEER } }));
			await made.handleMessage(message(`<@${QUIET}> 아무도 없음`));
			await made.handleMessage(message("멘션 없이"));
			expect(runs).toHaveLength(0);
		});

		test("a reload changes the guilds the judgment reads", async () => {
			const made = await make({ guildIds: [OTHER_GUILD] });
			await made.handleMessage(message(`<@${PEER}> 깨워`));
			expect(runs).toHaveLength(0);
			made.setChannelPolicy({ guildIds: [GUILD] });
			await made.handleMessage(message(`<@${PEER}> 깨워`));
			expect(runs).toHaveLength(1);
		});
	});

	describe("AC-5 who may wake a peer, and how the mention is spelled", () => {
		test("this bot's own post counts when the mention is only in `mentions`", async () => {
			const made = await make();
			await made.handleMessage(message("확인 부탁", { author: { id: BOT }, mentions: [{ id: PEER }] }));
			expect(runs).toHaveLength(1);
			expect(runs[0]?.argv).toEqual(WAKE);
		});

		test("another registered peer's post wakes the peer it mentions in its body", async () => {
			const made = await make();
			await made.handleMessage(message(`<@${PEER}> 검토 부탁`, { author: { id: QUIET, bot: true } }));
			expect(runs).toHaveLength(1);
		});

		test("the owner's role mention (`<@&role>`) wakes the peer that role belongs to", async () => {
			const made = await make();
			transport.emitRoles([{ id: ROLE, tags: { bot_id: PEER } }]);
			await made.handleMessage(message(`<@&${ROLE}> 역할로 부름`));
			expect(runs).toHaveLength(1);
			expect(runs[0]?.argv).toEqual(WAKE);
		});

		test("one post that mentions two woken peers runs each argv once", async () => {
			const made = await make();
			await made.handleMessage(message(`<@${PEER}> <@${PEER2}> 둘 다`));
			expect(runs.map((run) => run.argv)).toEqual([WAKE, WAKE2]);
		});
	});

	describe("AC-6 a failing wake command never disturbs the message path", () => {
		test("a spawn that throws is logged once and the message is handled as usual", async () => {
			const made = await make();
			spawnError = new Error("spawn failed");
			await made.handleMessage(message(`<@${PEER}> 깨워`));
			expect(runs).toHaveLength(0);
			expect(occurrences("event=peer_wake_failed")).toBe(1);
			expect(failures).toBe(0);
			expect(droppedAs("not_addressed")).toBe(true);
		});

		test("an `exited` that rejects and a non-zero exit are each logged once", async () => {
			const made = await make();
			await made.handleMessage(message(`<@${PEER}> 깨워`));
			runs[0]?.child.fail(new Error("exited rejected"));
			await flush();
			expect(occurrences("event=peer_wake_failed")).toBe(1);
			expect(failures).toBe(0);

			clockMs += DEBOUNCE_MS + 1_000;
			await made.handleMessage(message(`<@${PEER}> 깨워`));
			runs[1]?.child.finish(1);
			await flush();
			expect(logged("code=1")).toBe(true);
			expect(occurrences("event=peer_wake_failed")).toBe(2);
			expect(failures).toBe(0);
		});

		test("a command that outlives the timeout gets SIGTERM, then SIGKILL past the grace, and one failed log", async () => {
			const made = await make();
			await made.handleMessage(message(`<@${PEER}> 깨워`));
			expect(timers.fire(TIMEOUT_MS)).toBe(1);
			expect(runs[0]?.child.kills).toEqual(["SIGTERM"]);
			expect(occurrences("event=peer_wake_failed")).toBe(1);
			expect(logged("reason=timeout")).toBe(true);
			expect(timers.fire(KILL_GRACE_MS)).toBe(1);
			expect(runs[0]?.child.kills).toEqual(["SIGTERM", "SIGKILL"]);
			// A child that ends after the timeout adds no second log.
			runs[0]?.child.finish(0);
			await flush();
			expect(occurrences("event=peer_wake_failed")).toBe(1);
			expect(logged("event=peer_wake_done")).toBe(false);
			expect(failures).toBe(0);
		});

		test("a child that exits inside the timeout leaves no grace kill and no timer behind", async () => {
			const made = await make();
			await made.handleMessage(message(`<@${PEER}> 깨워`));
			runs[0]?.child.finish(0);
			await flush();
			expect(logged("event=peer_wake_done")).toBe(true);
			expect(timers.delays()).toEqual([]);
			expect(runs[0]?.child.kills).toEqual([]);
		});
	});

	describe("AC-7 stop() ends a running wake command", () => {
		test("stop kills the child with SIGTERM, keeps only the grace timer, and further mentions spawn nothing", async () => {
			const made = await make();
			await made.handleMessage(message(`<@${PEER}> 깨워`));
			expect(runs).toHaveLength(1);
			await made.stop();
			expect(runs[0]?.child.kills).toEqual(["SIGTERM"]);
			expect(timers.delays()).not.toContain(TIMEOUT_MS);
			expect(timers.fire(KILL_GRACE_MS)).toBe(1);
			expect(runs[0]?.child.kills).toEqual(["SIGTERM", "SIGKILL"]);
			clockMs += DEBOUNCE_MS * 10;
			await made.handleMessage(message(`<@${PEER}> 다시`));
			expect(runs).toHaveLength(1);
		});
	});
});
