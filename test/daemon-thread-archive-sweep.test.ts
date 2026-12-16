import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ConfigError, type JabbuConfig, loadConfig } from "../src/config";
import { openBotStore } from "../src/core/origin";
import type { Daemon } from "../src/daemon/daemon";
import { planReload } from "../src/daemon/reload";
import type { DiscordChannelInfo } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { BOT, CHANNEL, discordBinding, GUILD, makeHome, OWNER, type TestHome } from "./helpers/bot-home";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { testDaemon } from "./helpers/disk";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { within } from "./helpers/within";

const HOUR = 3_600_000;
const MINUTE = 60_000;
const BASE = 1_800_000_000_000;
const DISCORD_EPOCH = 1_420_070_400_000n;
const GUILD2 = "400000000000000002";

/** A snowflake whose time (epoch ms) is `ms`. */
function snowflakeAt(ms: number): string {
	return String((BigInt(ms) - DISCORD_EPOCH) << 22n);
}

/** A distinct numeric thread id (its own creation time is old and irrelevant unless it is the only activity source). */
const THREAD_ID = (n: number): string => `790000000000000${String(n).padStart(3, "0")}`;

class HookedTransport extends FakeDiscordTransport {
	afterList: (() => void) | undefined;
	override async listActiveThreads(guildId: string): Promise<DiscordChannelInfo[]> {
		const threads = await super.listActiveThreads(guildId);
		const hook = this.afterList;
		this.afterList = undefined;
		hook?.();
		return threads;
	}
}

class BlockingTransport extends FakeDiscordTransport {
	readonly entered = Promise.withResolvers<void>();
	readonly release = Promise.withResolvers<void>();
	override async listActiveThreads(guildId: string): Promise<DiscordChannelInfo[]> {
		const threads = await super.listActiveThreads(guildId);
		this.entered.resolve();
		await this.release.promise;
		return threads;
	}
}

describe("Discord idle thread archive sweep", () => {
	let home: TestHome;
	let clock: FakeClock;
	let sessions: FakeSessionStore;
	let daemons: Daemon[];
	let logs: string[];

	beforeEach(() => {
		home = makeHome("jabbu-thread-archive-");
		clock = new FakeClock(BASE);
		sessions = new FakeSessionStore();
		daemons = [];
		logs = [];
	});

	afterEach(async () => {
		for (const daemon of daemons) await daemon.stop();
		daemons = [];
		home.remove();
	});

	function withStore<T>(fn: (store: Store) => T): T {
		const store = openBotStore(join(home.dir, "jabbu.db"), { now: clock.now }, "Asia/Seoul");
		try {
			return fn(store);
		} finally {
			store.close();
		}
	}

	/** Runs `fn` with the test clock read as `at` (so created_at rows get that time), then restores it. */
	function atTime<T>(at: number, fn: () => T): T {
		const prevT = clock.t;
		const prevM = clock.m;
		clock.t = at;
		clock.m = at;
		try {
			return fn();
		} finally {
			clock.t = prevT;
			clock.m = prevM;
		}
	}

	function baseConfig(
		options: { archive?: { hours: number; dryRun?: boolean }; guildIds?: string[] } = {},
	): JabbuConfig {
		const discord = home.config.channels.discord;
		if (discord === undefined) throw new Error("test home has no discord config");
		return {
			...home.config,
			channels: {
				...home.config.channels,
				discord: {
					...discord,
					...(options.guildIds === undefined ? {} : { guildIds: options.guildIds }),
					...(options.archive === undefined ? {} : { idleThreadArchive: options.archive }),
				},
			},
		};
	}

	function buildDaemon<T extends FakeDiscordTransport>(
		transport: T,
		cfg: JabbuConfig = baseConfig({ archive: { hours: 12 }, guildIds: [GUILD] }),
	): Daemon {
		const daemon = testDaemon({
			config: cfg,
			channels: [discordBinding(transport)],
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			clock,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			taskSweepMs: 0,
		});
		daemons.push(daemon);
		return daemon;
	}

	/** A thread object as `GET /guilds/{id}/threads/active` and `GET /channels/{id}` return it. */
	function threadInfo(
		id: string,
		options: {
			activityAt?: number;
			over?: Partial<DiscordChannelInfo>;
		} = {},
	): DiscordChannelInfo {
		const over = options.over ?? {};
		return {
			id,
			type: 11,
			parentId: CHANNEL,
			guildId: GUILD,
			ownerId: BOT,
			...(options.activityAt === undefined ? {} : { lastMessageId: snowflakeAt(options.activityAt) }),
			threadMetadata: { archived: false, locked: false },
			...over,
		};
	}

	function publish(
		transport: FakeDiscordTransport,
		info: DiscordChannelInfo,
		guildId: string = info.guildId ?? GUILD,
	): void {
		const threads = transport.activeThreads.get(guildId) ?? [];
		threads.push(info);
		transport.activeThreads.set(guildId, threads);
		transport.setChannel(info);
	}

	function archivedPatchIds(transport: FakeDiscordTransport): string[] {
		return transport.calls.flatMap((call) =>
			call.method === "patchChannel" && call.archived === true ? [call.channelId] : [],
		);
	}

	function threadRefOf(id: string): string {
		return `${CHANNEL}:${id}`;
	}

	function originOf(id: string): string {
		return `discord/ch/${CHANNEL}/t/${id}`;
	}

	test("AC-1: archives a 13h old bot thread at the 12h boundary and not 11h59m", async () => {
		const transport = new FakeDiscordTransport();
		const old13 = THREAD_ID(1);
		const exact12 = THREAD_ID(2);
		const almost12 = THREAD_ID(3);
		publish(transport, threadInfo(old13, { activityAt: BASE - 13 * HOUR }));
		publish(transport, threadInfo(exact12, { activityAt: BASE - 12 * HOUR }));
		publish(transport, threadInfo(almost12, { activityAt: BASE - (12 * HOUR - MINUTE) }));
		const daemon = buildDaemon(transport);
		await daemon.start();
		await daemon.sweep();
		expect(archivedPatchIds(transport).sort()).toEqual([exact12, old13].sort());
		expect(transport.count("listActiveThreads")).toBe(1);
	});

	test("AC-2: recent deliveries or inbound in jabbu.db keep a 13h Discord-idle thread", async () => {
		const transport = new FakeDiscordTransport();
		const withDelivery = THREAD_ID(11);
		const withInbound = THREAD_ID(12);
		const control = THREAD_ID(13);
		for (const id of [withDelivery, withInbound, control])
			publish(transport, threadInfo(id, { activityAt: BASE - 13 * HOUR }));
		const daemon = buildDaemon(transport);
		await daemon.start();
		atTime(BASE - HOUR, () =>
			withStore((store) => {
				const deliveryRef = threadRefOf(withDelivery);
				const origin = originOf(withDelivery);
				store.ensureOrigin(origin, "sess/t");
				const rows = store.recordAnswer({
					originKey: origin,
					opRef: "op-delivery",
					threadRef: deliveryRef,
					parts: ["old answer"],
				});
				store.claimDue(10, "discord");
				store.confirmDelivery(rows[0]?.deliveryId ?? -1);

				const inboundRef = threadRefOf(withInbound);
				const inboundOrigin = originOf(withInbound);
				store.ensureOrigin(inboundOrigin, "sess/t");
				const messageId = `${inboundRef}:m`;
				store.recordInbound({
					originKey: inboundOrigin,
					platformMessageId: messageId,
					textRef: "old question",
					threadRef: inboundRef,
				});
				store.discard(messageId);
			}),
		);
		await daemon.sweep();
		expect(archivedPatchIds(transport)).toEqual([control]);
	});

	test("AC-3: a recent archive_timestamp (manual unarchive) keeps the thread", async () => {
		const transport = new FakeDiscordTransport();
		const unarchived = THREAD_ID(21);
		const control = THREAD_ID(22);
		publish(
			transport,
			threadInfo(unarchived, {
				activityAt: BASE - 13 * HOUR,
				over: {
					threadMetadata: {
						archived: false,
						locked: false,
						archiveTimestamp: new Date(BASE - HOUR).toISOString(),
					},
				},
			}),
		);
		publish(transport, threadInfo(control, { activityAt: BASE - 13 * HOUR }));
		const daemon = buildDaemon(transport);
		await daemon.start();
		await daemon.sweep();
		expect(archivedPatchIds(transport)).toEqual([control]);
	});

	test("AC-4: non-bot, archived or locked threads are never archived", async () => {
		const transport = new FakeDiscordTransport();
		const otherOwner = THREAD_ID(31);
		const archived = THREAD_ID(32);
		const locked = THREAD_ID(33);
		const control = THREAD_ID(34);
		publish(transport, threadInfo(otherOwner, { activityAt: BASE - 13 * HOUR, over: { ownerId: OWNER } }));
		publish(
			transport,
			threadInfo(archived, {
				activityAt: BASE - 13 * HOUR,
				over: { threadMetadata: { archived: true, locked: false } },
			}),
		);
		publish(
			transport,
			threadInfo(locked, {
				activityAt: BASE - 13 * HOUR,
				over: { threadMetadata: { archived: false, locked: true } },
			}),
		);
		publish(transport, threadInfo(control, { activityAt: BASE - 13 * HOUR }));
		const daemon = buildDaemon(transport);
		await daemon.start();
		await daemon.sweep();
		expect(archivedPatchIds(transport)).toEqual([control]);
	});

	test("AC-5a: an open inbound row protects its thread", async () => {
		const transport = new FakeDiscordTransport();
		const protectedId = THREAD_ID(41);
		const control = THREAD_ID(42);
		for (const id of [protectedId, control]) publish(transport, threadInfo(id, { activityAt: BASE - 13 * HOUR }));
		const daemon = buildDaemon(transport);
		await daemon.start();
		atTime(BASE - 13 * HOUR, () =>
			withStore((store) => {
				const ref = threadRefOf(protectedId);
				const origin = originOf(protectedId);
				store.ensureOrigin(origin, "sess/t");
				const messageId = `${ref}:m`;
				store.recordInbound({ originKey: origin, platformMessageId: messageId, textRef: "q", threadRef: ref });
				store.markDispatched(messageId, { opRef: "op-open", entryCursor: null });
			}),
		);
		await daemon.sweep();
		expect(archivedPatchIds(transport)).toEqual([control]);
	});

	test("AC-5b: a pending delivery protects its thread", async () => {
		const transport = new FakeDiscordTransport();
		const protectedId = THREAD_ID(43);
		const control = THREAD_ID(44);
		for (const id of [protectedId, control]) publish(transport, threadInfo(id, { activityAt: BASE - 13 * HOUR }));
		const daemon = buildDaemon(transport);
		await daemon.start();
		atTime(BASE - 13 * HOUR, () =>
			withStore((store) => {
				const ref = threadRefOf(protectedId);
				const origin = originOf(protectedId);
				store.ensureOrigin(origin, "sess/t");
				const rows = store.recordAnswer({
					originKey: origin,
					opRef: "op-pending",
					threadRef: ref,
					parts: ["pending answer"],
				});
				store.claimDue(10, "discord");
				store.deferDelivery(rows[0]?.deliveryId ?? -1, "429", {
					at: BASE + 10 * MINUTE,
					sentParts: 0,
				});
			}),
		);
		await daemon.sweep();
		expect(archivedPatchIds(transport)).toEqual([control]);
	});

	test("AC-5c: a non-closed lane protects its thread", async () => {
		const transport = new FakeDiscordTransport();
		const protectedId = THREAD_ID(45);
		const control = THREAD_ID(46);
		for (const id of [protectedId, control]) publish(transport, threadInfo(id, { activityAt: BASE - 13 * HOUR }));
		const daemon = buildDaemon(transport);
		await daemon.start();
		withStore((store) => {
			store.insertLane({
				name: "lane-working",
				title: "working lane",
				threadRef: threadRefOf(protectedId),
				originKey: originOf(protectedId),
				cwd: home.dir,
				sessionDir: "sess/lane",
				meta: { startedAt: BASE, lastProgressAt: BASE, steerSeq: 0 },
			});
		});
		await daemon.sweep();
		expect(archivedPatchIds(transport)).toEqual([control]);
	});

	test("AC-5c': a task not done protects its thread", async () => {
		const transport = new FakeDiscordTransport();
		const protectedId = THREAD_ID(47);
		const control = THREAD_ID(48);
		for (const id of [protectedId, control]) publish(transport, threadInfo(id, { activityAt: BASE - 13 * HOUR }));
		const daemon = buildDaemon(transport);
		await daemon.start();
		withStore((store) => {
			store.tasks.register({
				title: "open task",
				risk: "L0",
				originKey: originOf(protectedId),
				threadRef: threadRefOf(protectedId),
				host: null,
				repo: home.dir,
				acceptance: [],
			});
		});
		await daemon.sweep();
		expect(archivedPatchIds(transport)).toEqual([control]);
	});

	test("AC-5d: a closed lane with a live landing (or no land cardTs) protects its thread", async () => {
		const transport = new FakeDiscordTransport();
		const prOpen = THREAD_ID(49);
		const noCard = THREAD_ID(50);
		const landed = THREAD_ID(51);
		for (const id of [prOpen, noCard, landed]) publish(transport, threadInfo(id, { activityAt: BASE - 13 * HOUR }));
		const daemon = buildDaemon(transport);
		await daemon.start();
		withStore((store) => {
			const closeLane = (name: string, id: string, metaPatch: Parameters<Store["transitionLane"]>[3]) => {
				store.insertLane({
					name,
					title: name,
					threadRef: threadRefOf(id),
					originKey: originOf(id),
					cwd: home.dir,
					sessionDir: `sess/${name}`,
					meta: { startedAt: BASE, lastProgressAt: BASE, steerSeq: 0 },
				});
				store.transitionLane(name, "done-claimed", { event: "claimed" });
				store.transitionLane(name, "closed", { event: "closed" }, metaPatch);
			};
			closeLane("lane-pr-open", prOpen, { land: { state: "pr-open", attempts: 0, cardTs: "card-1" } });
			closeLane("lane-no-card", noCard, { land: { state: "landed", attempts: 1 } });
			closeLane("lane-landed", landed, { land: { state: "landed", attempts: 1, cardTs: "card-2" } });
		});
		await daemon.sweep();
		expect(archivedPatchIds(transport)).toEqual([landed]);
	});

	test("AC-5e: an open followup protects its thread", async () => {
		const transport = new FakeDiscordTransport();
		const protectedId = THREAD_ID(52);
		const control = THREAD_ID(53);
		for (const id of [protectedId, control]) publish(transport, threadInfo(id, { activityAt: BASE - 13 * HOUR }));
		const daemon = buildDaemon(transport);
		await daemon.start();
		withStore((store) => {
			store.followups.arm({
				origin: originOf(protectedId),
				threadRef: threadRefOf(protectedId),
				label: "wait",
				now: BASE,
				ttlMs: 24 * HOUR,
			});
		});
		await daemon.sweep();
		expect(archivedPatchIds(transport)).toEqual([control]);
	});

	test("AC-5f: a pending approval pointing at the thread channel protects it", async () => {
		const transport = new FakeDiscordTransport();
		const protectedId = THREAD_ID(54);
		const control = THREAD_ID(55);
		for (const id of [protectedId, control]) publish(transport, threadInfo(id, { activityAt: BASE - 13 * HOUR }));
		const daemon = buildDaemon(transport);
		await daemon.start();
		withStore((store) => {
			store.createApproval({
				approvalId: "ap-channel",
				channel: protectedId,
				messageTs: "1",
				summary: "approve?",
				createdAt: BASE - HOUR,
				expiresAt: BASE + 24 * HOUR,
			});
		});
		await daemon.sweep();
		expect(archivedPatchIds(transport)).toEqual([control]);
	});

	test("AC-5f: a pending approval pointing at the origin thread ref protects it", async () => {
		const transport = new FakeDiscordTransport();
		const protectedId = THREAD_ID(56);
		const control = THREAD_ID(57);
		for (const id of [protectedId, control]) publish(transport, threadInfo(id, { activityAt: BASE - 13 * HOUR }));
		const daemon = buildDaemon(transport);
		await daemon.start();
		withStore((store) => {
			store.createApproval({
				approvalId: "ap-origin",
				channel: GUILD,
				messageTs: "1",
				summary: "approve?",
				createdAt: BASE - HOUR,
				expiresAt: BASE + 24 * HOUR,
				originThreadRef: threadRefOf(protectedId),
			});
		});
		await daemon.sweep();
		expect(archivedPatchIds(transport)).toEqual([control]);
	});

	test("AC-6: a protection that appears after the list stops the PATCH", async () => {
		const transport = new HookedTransport();
		const target = THREAD_ID(61);
		const control = THREAD_ID(62);
		for (const id of [target, control]) publish(transport, threadInfo(id, { activityAt: BASE - 13 * HOUR }));
		transport.afterList = () => {
			withStore((store) => {
				store.followups.arm({
					origin: originOf(target),
					threadRef: threadRefOf(target),
					label: "late",
					now: BASE,
					ttlMs: 24 * HOUR,
				});
			});
		};
		const daemon = buildDaemon(transport);
		await daemon.start();
		await daemon.sweep();
		expect(archivedPatchIds(transport)).toEqual([control]);
	});

	test("AC-6: a changed last_message_id from GET /channels/{id} stops the PATCH", async () => {
		const transport = new HookedTransport();
		const target = THREAD_ID(63);
		const control = THREAD_ID(64);
		const targetInfo = threadInfo(target, { activityAt: BASE - 13 * HOUR });
		for (const info of [targetInfo, threadInfo(control, { activityAt: BASE - 13 * HOUR })]) publish(transport, info);
		transport.afterList = () => {
			transport.setChannel({ ...targetInfo, lastMessageId: snowflakeAt(BASE - 5 * MINUTE) });
		};
		const daemon = buildDaemon(transport);
		await daemon.start();
		await daemon.sweep();
		expect(archivedPatchIds(transport)).toEqual([control]);
		expect(transport.calls.some((call) => call.method === "getChannel" && call.channelId === target)).toBe(true);
	});

	test("AC-7: with no last_message_id the thread id time is used, matching the BigInt snowflake formula", async () => {
		const id = "1582664616067080223";
		const expected = Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
		clock.t = expected + 12 * HOUR;
		clock.m = clock.t;
		const transport = new FakeDiscordTransport();
		const newerId = String(BigInt(id) + (BigInt(MINUTE) << 22n));
		publish(transport, threadInfo(id));
		publish(transport, threadInfo(newerId));
		const daemon = buildDaemon(transport);
		await daemon.start();
		await daemon.sweep();
		expect(archivedPatchIds(transport)).toEqual([id]);
	});

	test("AC-8: without idleThreadArchive a daemon tick lists and patches nothing", async () => {
		const transport = new FakeDiscordTransport();
		const old = THREAD_ID(71);
		publish(transport, threadInfo(old, { activityAt: BASE - 13 * HOUR }));
		const daemon = buildDaemon(transport, baseConfig({ guildIds: [GUILD] }));
		await daemon.start();
		await daemon.sweep();
		expect(transport.count("listActiveThreads")).toBe(0);
		expect(archivedPatchIds(transport)).toEqual([]);
	});

	test("scans guilds seen from gateway snapshots when guildIds is not configured", async () => {
		const transport = new FakeDiscordTransport();
		const old = THREAD_ID(72);
		publish(transport, threadInfo(old, { activityAt: BASE - 13 * HOUR }));
		const daemon = buildDaemon(transport, baseConfig({ archive: { hours: 12 } }));
		await daemon.start();
		transport.emitGuildSnapshot(GUILD, [], []);
		await daemon.sweep();
		expect(archivedPatchIds(transport)).toEqual([old]);
	});

	test("AC-9: idleThreadArchive rejects bad hours, unknown keys and non-boolean dryRun; 1 and 23 pass", () => {
		const token = "secrets/discord-bot-token";
		const writeConfig = (archive: unknown): void => {
			writeFileSync(
				join(home.dir, "config.json"),
				JSON.stringify({
					schemaVersion: 1,
					channels: {
						discord: {
							ownerUserId: OWNER,
							applicationId: "600000000000000000",
							botTokenFile: token,
							...(archive === undefined ? {} : { idleThreadArchive: archive }),
						},
					},
					ompExecutable: join(home.dir, "fake-omp"),
					workspaceDir: "workspace",
				}),
			);
		};
		const errorOf = (archive: unknown): ConfigError => {
			writeConfig(archive);
			try {
				loadConfig(home.dir);
			} catch (error) {
				if (error instanceof Error && "code" in error) return error as ConfigError;
				throw error;
			}
			throw new Error("expected ConfigError");
		};
		for (const hours of [0, 24, 1.5, "12"])
			expect(errorOf({ hours }).message).toContain("channels.discord.idleThreadArchive.hours");
		expect(errorOf({ hours: 12, unknownKey: true }).message).toContain("channels.discord.idleThreadArchive.unknownKey");
		expect(errorOf({ hours: 12, dryRun: "true" }).message).toContain("channels.discord.idleThreadArchive.dryRun");
		writeConfig({ hours: 1 });
		expect(loadConfig(home.dir).channels.discord?.idleThreadArchive).toEqual({ hours: 1 });
		writeConfig({ hours: 23, dryRun: true });
		expect(loadConfig(home.dir).channels.discord?.idleThreadArchive).toEqual({ hours: 23, dryRun: true });
		writeConfig(undefined);
		expect(loadConfig(home.dir).channels.discord?.idleThreadArchive).toBeUndefined();
	});

	test("AC-9: a reload applies idleThreadArchive live without a restart", () => {
		const current = baseConfig({ archive: { hours: 12 }, guildIds: [GUILD] });
		const fresh = baseConfig({ archive: { hours: 6, dryRun: true }, guildIds: [GUILD] });
		const plan = planReload(current, fresh);
		expect(plan.changed).toContain("channels.discord.idleThreadArchive");
		expect(plan.restartRequired).not.toContain("channels");
		expect(plan.next.channels.discord?.idleThreadArchive).toEqual({ hours: 6, dryRun: true });
	});

	test("AC-10: dryRun logs idle_thread_archive_candidate with the idle minutes and PATCHes nothing", async () => {
		const transport = new FakeDiscordTransport();
		const old = THREAD_ID(81);
		publish(transport, threadInfo(old, { activityAt: BASE - 13 * HOUR }));
		const daemon = buildDaemon(transport, baseConfig({ archive: { hours: 12, dryRun: true }, guildIds: [GUILD] }));
		await daemon.start();
		await daemon.sweep();
		expect(archivedPatchIds(transport)).toEqual([]);
		const candidate = logs.find((line) => line.includes("idle_thread_archive_candidate"));
		expect(candidate).toBeDefined();
		expect(candidate).toContain(`thread_id=${old}`);
		expect(candidate).toContain("idle_minutes=780");
	});

	test("AC-11: ticks before 15 minutes, or while a sweep is in flight, do not list threads again", async () => {
		const transport = new FakeDiscordTransport();
		const daemon = buildDaemon(transport);
		await daemon.start();
		await daemon.sweep();
		expect(transport.count("listActiveThreads")).toBe(1);
		clock.advance(14 * MINUTE);
		await daemon.sweep();
		expect(transport.count("listActiveThreads")).toBe(1);
		clock.advance(MINUTE);
		await daemon.sweep();
		expect(transport.count("listActiveThreads")).toBe(2);
	});

	test("AC-11: an in-flight sweep skips a tick even after 15 minutes", async () => {
		const transport = new BlockingTransport();
		const daemon = buildDaemon(transport);
		await daemon.start();
		const first = daemon.sweep();
		await within(transport.entered.promise, 2_000, "listActiveThreads to start");
		expect(transport.count("listActiveThreads")).toBe(1);
		clock.advance(15 * MINUTE);
		await daemon.sweep();
		expect(transport.count("listActiveThreads")).toBe(1);
		transport.release.resolve();
		await within(first, 2_000, "the in-flight sweep to finish");
	});

	test("AC-12: one failing guild list warns and the other guild is still processed", async () => {
		const transport = new FakeDiscordTransport();
		const old = THREAD_ID(91);
		publish(transport, threadInfo(old, { activityAt: BASE - 13 * HOUR, over: { guildId: GUILD2 } }), GUILD2);
		transport.failNext.listActiveThreads = [new Error("guild unavailable")];
		const daemon = buildDaemon(transport, baseConfig({ archive: { hours: 12 }, guildIds: [GUILD, GUILD2] }));
		await daemon.start();
		await expect(daemon.sweep()).resolves.toBeUndefined();
		expect(archivedPatchIds(transport)).toEqual([old]);
		expect(logs.some((line) => line.includes("idle_thread_archive_guild_failed"))).toBe(true);
	});

	test("AC-12: one failing PATCH warns and the next candidate is still archived", async () => {
		const transport = new FakeDiscordTransport();
		const failing = THREAD_ID(92);
		const ok = THREAD_ID(93);
		for (const id of [failing, ok]) publish(transport, threadInfo(id, { activityAt: BASE - 13 * HOUR }));
		transport.failNext.patchChannel = [new Error("patch failed")];
		const daemon = buildDaemon(transport);
		await daemon.start();
		await expect(daemon.sweep()).resolves.toBeUndefined();
		const patched = archivedPatchIds(transport);
		expect(patched).toEqual([failing, ok]);
		expect(logs.some((line) => line.includes("idle_thread_archive_failed"))).toBe(true);
		expect(logs.some((line) => line.includes("idle_threads_archived") && line.includes("count=1"))).toBe(true);
	});
});
