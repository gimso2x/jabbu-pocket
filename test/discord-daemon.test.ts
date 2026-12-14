import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ChannelBinding } from "../src/channel/adapter";
import type { JabbuConfig } from "../src/config";
import { AUTO_FOLLOWUP_MAX_CHARS } from "../src/core/mailbox-types";
import type { Daemon } from "../src/daemon/daemon";
import { renderStatusText } from "../src/daemon/status-render";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import { DiscordGatewayFatalError, type DiscordHandlers } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import type { ApplyReceipt } from "../src/ops/apply";
import { sendApplyReport } from "../src/ops/apply-report";
import { readSweepHeartbeat } from "../src/ops/heartbeat";
import { redact } from "../src/redact";
import { makeHome, OWNER, PendingDiscordTransport, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { echoes } from "./helpers/turn-prompt";

// One daemon on Discord: a question is answered on Discord, the ledger keeps its
// thread_ref, and a fatal or late Discord gateway never takes the daemon down.
describe("discord-daemon", () => {
	const DISCORD_DM = "123456789012345678"; // gitleaks:allow (fake snowflake)
	const QUESTION = "700000000000000001";
	const clock = { now: () => Date.now() };

	/** A Discord transport whose gateway closes with 4014 (Message Content Intent off) before Ready. */
	class FatalDiscordTransport extends WaitingDiscordTransport {
		override async start(_handlers: DiscordHandlers): Promise<{ botUserId: string; applicationId: string }> {
			throw new DiscordGatewayFatalError(4014, "Disallowed intent(s)");
		}
	}

	let home: TestHome;
	let daemon: Daemon | undefined;
	let logs: string[];

	const logWaiters = new Set<() => void>();

	/** Resolves once a log line holds `needle` (bounded, no polling). */
	function waitForLog(needle: string, timeoutMs = 10_000): Promise<void> {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const check = (): void => {
			if (!logs.some((line) => line.includes(needle))) return;
			clearTimeout(timer);
			logWaiters.delete(check);
			resolve();
		};
		const timer = setTimeout(() => {
			logWaiters.delete(check);
			reject(new Error(`timed out waiting for log ${needle}`));
		}, timeoutMs);
		logWaiters.add(check);
		check();
		return promise;
	}

	const logged = (needle: string): boolean => logs.some((line) => line.includes(needle));

	async function boot(
		config: JabbuConfig,
		discord: WaitingDiscordTransport | undefined,
		discordOptions: { startWaitMs?: number } = {},
	): Promise<void> {
		const sessions = new FakeSessionStore();
		const channels: ChannelBinding[] = [];
		if (discord !== undefined) {
			channels.push(new DiscordBinding(new DiscordChannel(discord, { ownerUserId: OWNER }), discordOptions));
		}
		daemon = testDaemon({
			config,
			channels,
			log: createLogger({
				sink: (line) => {
					logs.push(line);
					for (const waiter of [...logWaiters]) waiter();
				},
				clock,
				redact,
			}),
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
	}

	beforeEach(() => {
		home = makeHome("jabbu-discord-daemon-");
		logs = [];
	});

	afterEach(async () => {
		await daemon?.stop();
		daemon = undefined;
		home.remove();
	});

	describe("Discord in one daemon", () => {
		test("a Discord DM is answered on Discord; the ledger row keeps its thread_ref", async () => {
			const discord = new WaitingDiscordTransport();
			await boot(home.config, discord);
			expect(logs.some((line) => line.includes("event=daemon_ready") && line.includes("discord=on"))).toBe(true);

			await discord.emitMessage({
				id: QUESTION,
				channel_id: DISCORD_DM,
				author: { id: OWNER },
				content: "디스코드 질문",
				type: 0,
			});
			await discord.waitForPosts((text) => echoes("디스코드 질문")(text));
			// The pump in flight also finishes the Discord status (delete ⏳, 👀 → ✅) before the next snapshot.
			await daemon?.pump();
			const answer = discord.posts((text) => echoes("디스코드 질문")(text))[0];
			expect(answer?.channelId).toBe(DISCORD_DM);
			expect(answer?.messageReference).toEqual({ messageId: QUESTION });
			expect(discord.calls.map((call) => call.method)).toContain("addReaction");

			const rows = daemon?.store.listDeliveries().map((row) => [row.originKey, row.threadRef, row.state]);
			expect(rows).toContainEqual([`discord/dm/${DISCORD_DM}`, `${DISCORD_DM}:${QUESTION}`, "confirmed"]);
		});

		test("a fatal gateway close (4014) is logged and, with no other adapter, refuses the start", async () => {
			await expect(boot(home.config, new FatalDiscordTransport())).rejects.toThrow(
				"every chat adapter failed to start: discord",
			);
			expect(logs.some((line) => line.includes("event=discord_start_failed") && line.includes("4014"))).toBe(true);
			expect(logged("event=daemon_ready")).toBe(false);
		});

		test("a failed adapter start names the fatal cause in the aggregate error (r28 F4)", async () => {
			let caught: unknown;
			try {
				await boot(home.config, new FatalDiscordTransport());
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(Error);
			const error = caught as Error;
			expect(error.message).toContain("4014");
			expect(error.message).toContain("discord: discord gateway did not come up");
			const cause = (error as { cause?: unknown }).cause;
			expect(cause).toBeInstanceOf(Error);
			expect((cause as Error).message).toContain("discord gateway did not come up");
			const inner = (cause as { cause?: unknown }).cause;
			expect(inner).toBeInstanceOf(DiscordGatewayFatalError);
			expect((inner as DiscordGatewayFatalError).code).toBe(4014);
		});

		test("a gateway that never reaches Ready does not hold the daemon: pending, silence armed after the late Ready (qa-q #19)", async () => {
			const discord = new PendingDiscordTransport();
			await boot(home.config, discord, { startWaitMs: 10 });
			expect(logged("event=discord_start_pending")).toBe(true);
			expect(logged("event=daemon_ready")).toBe(true);
			expect(logged("event=peer_silence_armed")).toBe(false);

			discord.release();
			await waitForLog("event=peer_silence_armed");
			const ready = logs.findIndex((line) => line.includes("event=discord_ready"));
			expect(ready).toBeGreaterThanOrEqual(0);
			expect(logs.findIndex((line) => line.includes("event=peer_silence_armed"))).toBeGreaterThan(ready);
			expect(logs[ready]).toContain("500000000000000000");
		});

		test("a fatal close (4004) after Ready drops Discord: the pump claims no more Discord rows and none turns undelivered (qa-q #20)", async () => {
			const discord = new WaitingDiscordTransport();
			await boot(home.config, discord);
			discord.emitFatal(new DiscordGatewayFatalError(4004, "Authentication failed"));
			await waitForLog("event=adapter_detached");

			const row = daemon?.store.recordAnswer({
				originKey: `discord/dm/${DISCORD_DM}`,
				opRef: "op-after-fatal",
				threadRef: `${DISCORD_DM}:${QUESTION}`,
				parts: ["늦은 답"],
			});
			expect(row).toHaveLength(1);
			const before = discord.calls.length;
			await daemon?.pump();
			expect(discord.calls.slice(before)).toHaveLength(0);
			const state = daemon?.store.listDeliveries().find((r) => r.opRef === "op-after-fatal")?.state;
			expect(state).toBe("pending");
		});

		test("a fatal close (4004) after Ready leaves a tombstone: status reports discord detached with the code and the heartbeat keeps a discord= field (r28 F1)", async () => {
			const discord = new WaitingDiscordTransport();
			await boot(home.config, discord);
			discord.emitFatal(new DiscordGatewayFatalError(4004, "Authentication failed"));
			await waitForLog("event=adapter_detached");

			const report = daemon?.status();
			expect(report?.detachedAdapters).toEqual([
				{
					platform: "discord",
					at: expect.any(String),
					code: 4004,
					reason: "discord gateway closed 4004: Authentication failed",
				},
			]);
			expect(report === undefined ? "" : renderStatusText(report)).toContain("채널 끊김: discord");

			// The next sweep beats from the tombstone, so the stamp still names Discord — `down`, not silent like unconfigured.
			await daemon?.sweep();
			const beat = readSweepHeartbeat(home.dir);
			expect(beat?.discord?.state).toBe("down");
			expect(beat?.discord?.since.getTime()).toBeLessThanOrEqual(Date.now());
		});

		test("a fatal close (4004) on the first connection is a failed adapter start, not a detach", async () => {
			class AuthFailedTransport extends WaitingDiscordTransport {
				override async start(_handlers: DiscordHandlers): Promise<{ botUserId: string; applicationId: string }> {
					throw new DiscordGatewayFatalError(4004, "Authentication failed");
				}
			}
			await expect(boot(home.config, new AuthFailedTransport())).rejects.toThrow(
				"every chat adapter failed to start: discord",
			);
			expect(logged("event=adapter_start_failed")).toBe(true);
			expect(logged("event=adapter_detached")).toBe(false);
		});

		test("without channels.discord the daemon logs discord=off", async () => {
			await boot(home.config, undefined);
			expect(logs.some((line) => line.includes("event=daemon_ready") && line.includes("discord=off"))).toBe(true);
		});
	});
});

// `jabbu-pocket inject` into a Discord conversation: the marker goes up on the
// Discord port and the owner message is taken through the Discord adapter's own message path.
describe("discord-inject", () => {
	const DISCORD_DM = "123456789012345678"; // gitleaks:allow (fake snowflake)
	const DISCORD_CH = "111111111111111111"; // gitleaks:allow (fake snowflake)
	const GUILD = "900000000000000000"; // gitleaks:allow (fake snowflake)
	const DM_ORIGIN = `discord/dm/${DISCORD_DM}`;

	let home: TestHome;
	let daemon: Daemon;
	let discord: WaitingDiscordTransport;

	beforeEach(async () => {
		home = makeHome("jabbu-discord-inject-");
		discord = new WaitingDiscordTransport();
		discord.setChannel({ id: DISCORD_CH, type: 0, guildId: GUILD });
		const sessions = new FakeSessionStore();
		daemon = testDaemon({
			config: home.config,
			channels: [new DiscordBinding(new DiscordChannel(discord, { ownerUserId: OWNER }))],
			log: createLogger({ sink: () => undefined, clock: { now: () => Date.now() }, redact }),
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		await daemon.start();
	});

	afterEach(async () => {
		await daemon.stop();
		home.remove();
	});

	describe("inject into Discord", () => {
		test("--origin discord/dm/<id> posts the marker on Discord and records the message on the DM origin", async () => {
			const { nonce, threadRef } = await daemon.inject({
				origin: DM_ORIGIN,
				asOwner: true,
				text: "*굵게* 이어서 해줘",
			});
			const marker = discord.posts((text) => text.startsWith(`🧪 inject ${nonce}`))[0];
			expect(marker?.channelId).toBe(DISCORD_DM);
			expect(marker?.messageReference).toBeUndefined();
			// The preview is escaped for Discord markdown: the owner's asterisks stay literal.
			expect(marker?.content).toBe(`🧪 inject ${nonce}\n> \\*굵게\\* 이어서 해줘`);
			expect(threadRef).toBe(`${DISCORD_DM}:${marker?.id}`);
			const row = daemon.store.getInbound(`${DISCORD_DM}:${marker?.id}`);
			expect(row?.originKey).toBe(DM_ORIGIN);
			expect(row?.textRef).toBe("*굵게* 이어서 해줘");
			await discord.waitForPosts((text) => echoes("*굵게* 이어서 해줘")(text));
		});

		test("--thread <message id> in a DM makes the marker a reply to it; the message stays on the DM origin", async () => {
			const earlier = "700000000000000001"; // gitleaks:allow (fake snowflake)
			const { nonce, threadRef } = await daemon.inject({
				origin: DM_ORIGIN,
				asOwner: true,
				text: "후속",
				thread: earlier,
			});
			const marker = discord.posts((text) => text.startsWith(`🧪 inject ${nonce}`))[0];
			expect(marker?.channelId).toBe(DISCORD_DM);
			expect(marker?.messageReference).toEqual({ messageId: earlier });
			expect(threadRef).toBe(`${DISCORD_DM}:${earlier}`);
			const rows = daemon.store.listInbound().filter((row) => row.textRef === "후속");
			expect(rows.map((row) => row.originKey)).toEqual([DM_ORIGIN]);
			await discord.waitForPosts((text) => echoes("후속")(text));
		});

		test("--origin discord/ch/<id> posts the marker in the channel and takes the message there", async () => {
			const { nonce } = await daemon.inject({ origin: `discord/ch/${DISCORD_CH}`, asOwner: true, text: "채널 후속" });
			const marker = discord.posts((text) => text.startsWith(`🧪 inject ${nonce}`))[0];
			expect(marker?.channelId).toBe(DISCORD_CH);
			const rows = daemon.store.listInbound().filter((row) => row.textRef === "채널 후속");
			expect(rows).toHaveLength(1);
			expect(rows[0]?.originKey.startsWith(`discord/ch/${DISCORD_CH}`)).toBe(true);
		});

		test("thread origins and platforms other than Discord (the removed slack/ included) are refused before anything is posted", async () => {
			for (const origin of [
				`discord/ch/${DISCORD_CH}/t/222222222222222222`,
				"slack/ch/C1/t/100.1",
				"slack/dm/D1",
				"telegram/dm/1",
				"jabbu/work/a",
			]) {
				await expect(daemon.inject({ origin, asOwner: true, text: "x" })).rejects.toThrow(
					"inject origin must be discord/dm/<id> or discord/ch/<id>",
				);
			}
			expect(discord.posts()).toHaveLength(0);
		});

		// AC-2 of T-20261111-03: an inject replying to a pending approval card is refused; the owner's own
		// Discord reply still settles the card.
		test("an inject replying to a pending approval card is refused; the card stays pending until the owner replies", async () => {
			const tool = daemon.hostToolsFor(DM_ORIGIN).find((candidate) => candidate.name === "jabbu_request_approval");
			if (tool === undefined) throw new Error("jabbu_request_approval missing");
			let finished = false;
			const result = tool
				.execute({ summary: "force push main" }, { signal: new AbortController().signal })
				.finally(() => {
					finished = true;
				});
			// The buttons go up after the ledger row and the waiting request exist.
			const shown = await discord.waitForCall(
				(call) => call.method === "editMessage" && Array.isArray(call.components) && call.components.length > 0,
			);
			const card = shown.method === "editMessage" ? shown.messageId : "";

			await expect(daemon.inject({ origin: DM_ORIGIN, asOwner: true, thread: card, text: "진행" })).rejects.toThrow(
				"approval/choice card",
			);
			expect(daemon.store.getApproval(`${DISCORD_DM}:${card}`)?.status).toBe("pending");
			expect(finished).toBe(false);

			await discord.emitMessage({
				id: "700000000000000009", // gitleaks:allow (fake snowflake)
				channel_id: DISCORD_DM,
				author: { id: OWNER },
				content: "진행",
				type: 19,
				message_reference: { message_id: card, channel_id: DISCORD_DM },
			});
			expect(await result).toBe("replied: 진행");
		});
	});

	describe("the [자동 후속] length cap", () => {
		const prefix = "[자동 후속] ";
		const withLength = (lead: string, length: number): string =>
			`${lead}${prefix}${"가".repeat(length - prefix.length)}`;

		test("an over-long [자동 후속] text is refused: no marker, no inbound row, one warning line from code", async () => {
			const text = withLength("", AUTO_FOLLOWUP_MAX_CHARS + 1);
			expect(text.length).toBe(AUTO_FOLLOWUP_MAX_CHARS + 1);
			await expect(daemon.inject({ origin: DM_ORIGIN, asOwner: true, text })).rejects.toThrow(
				`[자동 후속] 글은 ${AUTO_FOLLOWUP_MAX_CHARS}자까지입니다(받은 글 ${text.length}자)`,
			);
			await discord.waitForPosts((post) => post.includes("받지 않았습니다"));
			const warnings = discord.posts((post) => post.includes("받지 않았습니다"));
			expect(warnings).toHaveLength(1);
			expect(warnings[0]?.content).toContain(`(${text.length}자)`);
			expect(discord.posts((post) => post.startsWith("🧪 inject"))).toHaveLength(0);
			expect(daemon.store.listInbound().filter((row) => row.textRef.startsWith("[자동 후속"))).toHaveLength(0);
		});

		test("leading whitespace does not hide the prefix", async () => {
			const text = withLength("  \n", AUTO_FOLLOWUP_MAX_CHARS + 1);
			await expect(daemon.inject({ origin: DM_ORIGIN, asOwner: true, text })).rejects.toThrow("글은");
			expect(discord.posts((post) => post.startsWith("🧪 inject"))).toHaveLength(0);
		});

		test("a text of the same length without the prefix goes in", async () => {
			const text = "가".repeat(AUTO_FOLLOWUP_MAX_CHARS + 1);
			const { nonce } = await daemon.inject({ origin: DM_ORIGIN, asOwner: true, text });
			expect(discord.posts((post) => post.startsWith(`🧪 inject ${nonce}`))).toHaveLength(1);
		});

		test("a [자동 후속] text of exactly the cap goes in", async () => {
			const text = withLength("", AUTO_FOLLOWUP_MAX_CHARS);
			const { nonce } = await daemon.inject({ origin: DM_ORIGIN, asOwner: true, text });
			expect(discord.posts((post) => post.startsWith(`🧪 inject ${nonce}`))).toHaveLength(1);
		});

		test("the [자동 후속] text apply writes for a failed step stays within the cap and keeps the receipt path and the instruction", async () => {
			const receiptPath = "/tmp/apply-receipt-20261207-000000.json";
			const requests: Record<string, unknown>[] = [];
			const receipt = {
				status: "failed",
				head: "abcdef1234567",
				steps: [{ name: "drain", ok: false, detail: "E".repeat(5000) }],
				gates: undefined,
				receiptPath,
			} as unknown as ApplyReceipt;
			await sendApplyReport(
				{
					callDaemon: async (request) => {
						requests.push(request as Record<string, unknown>);
						return { ok: true };
					},
					sleep: async () => undefined,
				},
				{ origin: DM_ORIGIN, thread: undefined, plain: false, stamp: "20261207-000000", reverted: "", receipt },
			);
			const text = String(requests.find((request) => request.op === "inject")?.text);
			expect(text.length).toBeLessThanOrEqual(AUTO_FOLLOWUP_MAX_CHARS);
			expect(text.startsWith("[자동 후속] apply 결과 failed")).toBe(true);
			expect(text).toContain("…");
			expect(text).toContain(`영수증 ${receiptPath}`);
			expect(text).toContain("새 수정·재시작 금지");
		});
	});
});
