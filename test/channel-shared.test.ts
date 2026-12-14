import { describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countsTowardDeadLetter, SingleFlightBackfill } from "../src/channel/backfill";
import { cardRuns } from "../src/channel/card";
import { isChannelMessageAddressed, recordPeerInbound, resolveThreadLinks } from "../src/channel/inbound";
import type { PeerInboundOutcome } from "../src/channel/peer-outcome";
import type { ChannelPort, OutboundMessage, PostTarget } from "../src/channel/port";
import { ChannelRegistry } from "../src/channel/registry";
import { RetryAfterGate } from "../src/channel/retry";
import { tableEndAt } from "../src/channel/text";
import type { CoreSink, IngestOutcome } from "../src/channel/types";
import type { ChatPlatform } from "../src/core/origin-key";
import { DiscordChannel } from "../src/discord/channel";
import type { Logger } from "../src/log";
import { REDACTED } from "../src/redact";
import { OWNER, OWNER_DM } from "./helpers/bot-home";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";

// Shared channel pieces the Discord adapter calls (T-20261113-25): addressing, peer records,
// thread-link tokens, card runs, table detection, the dead-letter verdict and the single-flight backfill runner.
describe("channel-shared", () => {
	function recordingLog(): Logger & { lines: Array<[string, Record<string, unknown> | undefined]> } {
		const lines: Array<[string, Record<string, unknown> | undefined]> = [];
		const push = (event: string, fields?: Record<string, unknown>) => {
			lines.push([event, fields]);
		};
		return { lines, debug: push, info: push, warn: push, error: push };
	}

	function core(extra: Partial<CoreSink> = {}): CoreSink {
		return { onInbound: () => undefined, onCommand: () => undefined, onAction: () => undefined, ...extra };
	}

	const channelInput = {
		mentioned: false,
		forPeer: false,
		threadRef: undefined,
		requireMention: false,
		mentionFree: false,
	};

	describe("isChannelMessageAddressed", () => {
		test("a mention-free channel addresses; a mention addresses; neither does nothing", () => {
			expect(isChannelMessageAddressed(core(), { ...channelInput, mentionFree: true })).toBe(true);
			expect(isChannelMessageAddressed(core(), { ...channelInput, mentioned: true })).toBe(true);
			expect(isChannelMessageAddressed(core(), channelInput)).toBe(false);
		});

		test("requireMention ignores known threads; a message for a peer is never addressed", () => {
			const known = core({ knowsThread: () => true });
			expect(isChannelMessageAddressed(known, { ...channelInput, threadRef: "C1:1.0" })).toBe(true);
			expect(isChannelMessageAddressed(known, { ...channelInput, threadRef: "C1:1.0", requireMention: true })).toBe(
				false,
			);
			expect(isChannelMessageAddressed(core(), { ...channelInput, mentionFree: true, forPeer: true })).toBe(false);
		});

		test("a mention-free channel does not reach into a thread the bot never took (a peer bot's conversation)", () => {
			const thread = { ...channelInput, mentionFree: true, threadRef: "C1:1.0" };
			expect(isChannelMessageAddressed(core(), thread)).toBe(false);
			expect(isChannelMessageAddressed(core(), { ...thread, mentioned: true })).toBe(true);
			expect(isChannelMessageAddressed(core({ knowsThread: () => true }), thread)).toBe(true);
		});

		test("a mention-free channel still addresses under requireMention; other channels' known threads do not", () => {
			const strict = { ...channelInput, requireMention: true };
			const known = core({ knowsThread: () => true });
			expect(isChannelMessageAddressed(core(), { ...strict, mentionFree: true })).toBe(true);
			expect(isChannelMessageAddressed(known, { ...strict, mentionFree: true, threadRef: "C1:1.0" })).toBe(true);
			expect(isChannelMessageAddressed(core(), { ...strict, mentionFree: true, threadRef: "C1:1.0" })).toBe(false);
			expect(isChannelMessageAddressed(known, { ...strict, threadRef: "C1:1.0" })).toBe(false);
			expect(isChannelMessageAddressed(core(), strict)).toBe(false);
		});
	});

	describe("recordPeerInbound", () => {
		const inbound = {
			platformMessageId: "C1:1.0",
			originKey: "o",
			text: "t",
			threadRef: "C1:1.0",
			peer: { userId: "U", name: "p" },
		};
		const run = async (outcome: PeerInboundOutcome) => {
			const drops: string[] = [];
			let notices = 0;
			const hops: Array<{ turns: number; windowMs: number }> = [];
			const sink = core({
				onPeerInbound: (_m, hop) => {
					hops.push(hop);
					return outcome;
				},
			});
			const drop = (reason: string): IngestOutcome => {
				drops.push(reason);
				return "dropped";
			};
			const result = await recordPeerInbound(
				sink,
				recordingLog(),
				inbound,
				{ turns: 3, windowMinutes: 30 },
				drop,
				async () => {
					notices += 1;
				},
			);
			return { result, drops, notices, hops };
		};

		test("recorded, duplicate and the cap notice once per episode", async () => {
			expect(await run({})).toEqual({
				result: undefined,
				drops: [],
				notices: 0,
				hops: [{ turns: 3, windowMs: 1_800_000 }],
			});
			expect((await run({ duplicate: true })).result).toBe("duplicate");
			expect(await run({ dropped: "peer_hop_cap", notice: true })).toMatchObject({
				result: "dropped",
				drops: ["peer_hop_cap"],
				notices: 1,
			});
			expect(await run({ dropped: "peer_hop_cap" })).toMatchObject({ notices: 0 });
		});

		test("a failed cap notice re-arms the core, a posted one does not", async () => {
			const failed: string[] = [];
			let posted = false;
			const sink = core({
				onPeerInbound: () => ({ dropped: "peer_hop_cap", notice: true }),
				onPeerNoticeFailed: (threadRef) => failed.push(threadRef),
			});
			const drop = (): IngestOutcome => "dropped";
			const notice = async () => posted;
			expect(
				await recordPeerInbound(sink, recordingLog(), inbound, { turns: 3, windowMinutes: 30 }, drop, notice),
			).toBe("dropped");
			expect(failed).toEqual(["C1:1.0"]);
			posted = true;
			expect(
				await recordPeerInbound(sink, recordingLog(), inbound, { turns: 3, windowMinutes: 30 }, drop, notice),
			).toBe("dropped");
			expect(failed).toEqual(["C1:1.0"]); // still one: a posted notice does not re-arm
		});
	});

	test("resolveThreadLinks swaps each token for a link and drops one whose permalink fails", async () => {
		const log = recordingLog();
		const body = "a{{thread-link:C1:1.5}}b{{thread-link:C2:2.5}}c";
		const out = await resolveThreadLinks(
			body,
			/\{\{thread-link:([A-Z0-9]+):([0-9.]+)\}\}/g,
			log,
			async (channel, ts) => {
				if (channel === "C2") throw new Error("nope");
				return `https://x/${channel}/${ts}`;
			},
		);
		expect(out).toBe("a · [스레드 보기](https://x/C1/1.5)bc");
		expect(log.lines).toEqual([["permalink_failed", { channel: "C2", error: "nope" }]]);
		expect(await resolveThreadLinks("plain", /x/g, log, async () => "u")).toBe("plain");
	});

	test("cardRuns keeps a refused card as text and numbers its issues", () => {
		const issues: string[] = [];
		const body = "intro\n```card\nbad\n```\n```card\ngood\n```\nend";
		const runs = cardRuns<{ ok: true }>(
			body,
			issues,
			(json, first) => (json === "good" && !first ? { ok: true } : ["no"]),
			2000,
		);
		expect(runs).toEqual([
			{ kind: "text", text: "intro\n```card\nbad\n```" },
			{ kind: "card", raw: "```card\ngood\n```", ok: true },
			{ kind: "text", text: "end" },
		]);
		expect(issues).toEqual(["card 1: no"]);
	});

	test("cardRuns: a copy fence is a copy run; a blank or over-limit one stays text", () => {
		const accept = (): readonly string[] => ["no"];
		const body = "a\n```copy\n\n  /x y\n\n```\n```copy\n```\n```copy\n1234567\n```\nb";
		expect(cardRuns<object>(body, [], accept, 6)).toEqual([
			{ kind: "text", text: "a" },
			{ kind: "copy", text: "  /x y" },
			{ kind: "text", text: "```copy\n```\n```copy\n1234567\n```\nb" },
		]);
	});

	test("tableEndAt: the default takes one hyphen per delimiter cell, Discord three", () => {
		const lines = ["| a | b |", "| - | - |", "| 1 | 2 |", "after"];
		expect(tableEndAt(lines, 0)).toBe(3);
		expect(tableEndAt(lines, 0, 3)).toBeUndefined();
		expect(tableEndAt(["a | b", "---|---", "x \\| y"], 0, 3)).toBe(2);
	});

	test("tableEndAt: a quote, heading or list line after the rows ends the table", () => {
		const table = ["| a | b |", "|---|---|", "| 1 | 2 |"];
		for (const next of ["- x | y", "* x | y", "3. x | y", "> x | y", "## x | y"]) {
			expect(tableEndAt([...table, next], 0, 3)).toBe(3);
		}
		expect(tableEndAt([...table, "-x | y"], 0, 3)).toBe(4);
	});

	test("countsTowardDeadLetter: the platform verdict wins, a busy ledger never counts", () => {
		expect(countsTowardDeadLetter(new Error("x"), false)).toBe(false);
		expect(countsTowardDeadLetter(new Error("SQLITE_BUSY: locked"), undefined)).toBe(false);
		expect(countsTowardDeadLetter(Object.assign(new Error("x"), { code: "SQLITE_FULL" }), undefined)).toBe(false);
		expect(countsTowardDeadLetter(new Error("bad row"), undefined)).toBe(true);
	});

	test("SingleFlightBackfill coalesces triggers during a pass into one follow-up and reports a throw", async () => {
		const failures: unknown[] = [];
		class Runner extends SingleFlightBackfill {
			passes = 0;
			readonly gates: Array<PromiseWithResolvers<void>> = [];
			started = Promise.withResolvers<void>();
			protected pass(): Promise<void> {
				this.passes += 1;
				this.started.resolve();
				if (this.passes === 3) return Promise.reject(new Error("boom"));
				const gate = Promise.withResolvers<void>();
				this.gates.push(gate);
				return gate.promise;
			}
			protected failed(err: unknown): void {
				failures.push(err);
			}
		}
		const runner = new Runner();
		runner.trigger();
		runner.trigger();
		runner.trigger();
		expect(runner.passes).toBe(1);
		runner.started = Promise.withResolvers<void>();
		runner.gates[0]?.resolve();
		await runner.started.promise;
		expect(runner.passes).toBe(2);
		runner.gates[1]?.resolve();
		await runner.waitForIdle();
		expect(runner.passes).toBe(2);
		runner.trigger();
		await runner.waitForIdle();
		expect(runner.passes).toBe(3);
		expect(failures).toHaveLength(1);
	});

	test("SingleFlightBackfill runs the follow-up a trigger asked for during a pass that then throws", async () => {
		const failures: unknown[] = [];
		class Runner extends SingleFlightBackfill {
			passes = 0;
			readonly gate = Promise.withResolvers<void>();
			protected pass(): Promise<void> {
				this.passes += 1;
				return this.passes === 1 ? this.gate.promise : Promise.resolve();
			}
			protected failed(err: unknown): void {
				failures.push(err);
			}
		}
		const runner = new Runner();
		runner.trigger(); // pass 1 starts and parks on the gate
		runner.trigger(); // coalesced into one follow-up
		runner.gate.reject(new Error("boom")); // pass 1 throws after the follow-up was asked for
		await runner.waitForIdle();
		// The failed pass is reported, and the requested recovery is not dropped with it.
		expect(failures).toHaveLength(1);
		expect(runner.passes).toBe(2);
	});
});

describe("channel-registry", () => {
	const UNKNOWN_CONVERSATION = "t0123456789abcdef";
	const DISCORD_CHANNEL = "111111111111111111";
	const DISCORD_THREAD = "222222222222222222";

	// Assembled at run time so no token-shaped literal sits in the source (gitleaks).
	const token = ["xo", "xb-", "1234567890", "-abcdefghijKLMNOP"].join("");

	function setup() {
		const transport = new FakeDiscordTransport();
		const registry = new ChannelRegistry();
		registry.register(new DiscordChannel(transport, { ownerUserId: OWNER }));
		return { transport, registry, port: registry.get("discord") };
	}

	describe("ChannelRegistry", () => {
		test("post, edit and an upload comment reach the adapter redacted", async () => {
			const { transport, port } = setup();
			const dm = { conversationId: OWNER_DM };
			const ref = await port.post(dm, { text: `토큰 ${token}` });
			await port.edit(ref, { text: `고침 ${token}` });
			const file = join(tmpdir(), `registry-upload-${process.pid}.txt`);
			writeFileSync(file, "x");
			try {
				await port.uploadFile(dm, { path: file, title: `제목 ${token}`, comment: `설명 ${token}` });
			} finally {
				rmSync(file, { force: true });
			}

			const seen = JSON.stringify(transport.calls);
			expect(seen).not.toContain(token);
			expect(transport.calls.map((call) => ("content" in call ? (call.content ?? "") : ""))).toEqual([
				`토큰 ${REDACTED}`,
				`고침 ${REDACTED}`,
				`설명 ${REDACTED}`,
			]);
		});

		test("an upload's title and comment are redacted before the adapter sees them", async () => {
			const uploads: Array<{ title?: string; comment?: string }> = [];
			const registry = new ChannelRegistry();
			registry.register({
				...fakePort("discord"),
				uploadFile: async (_target, file) => {
					uploads.push({ title: file.title, comment: file.comment });
					return { fileId: "F1" };
				},
			});
			await registry
				.get("discord")
				.uploadFile(
					{ conversationId: OWNER_DM },
					{ path: "/tmp/a.txt", title: `제목 ${token}`, comment: `설명 ${token}` },
				);
			expect(uploads).toEqual([{ title: `제목 ${REDACTED}`, comment: `설명 ${REDACTED}` }]);
		});

		test("card title, body and fields are redacted on post and edit, through Discord and a second platform", async () => {
			const card = (tag: string) => ({
				text: `${tag} ${token}`,
				title: `제목 ${token}`,
				body: `본문 ${token}`,
				fields: [{ label: `라벨 ${token}`, value: `값 ${token}` }],
			});
			const { transport, port } = setup();
			const ref = await port.post({ conversationId: OWNER_DM }, card("게시"));
			await port.edit(ref, card("수정"));
			const seen = JSON.stringify(transport.calls);
			expect(seen).not.toContain(token);
			expect(seen).toContain(`제목 ${REDACTED}`);
			expect(seen).toContain(`본문 ${REDACTED}`);
			expect(seen).toContain(`라벨 ${REDACTED}`);
			expect(seen).toContain(`값 ${REDACTED}`);

			const received: OutboundMessage[] = [];
			const fake: ChannelPort = {
				...fakePort("discord"),
				post: async (target, msg) => {
					received.push(msg);
					return { platform: "discord", conversationId: target.conversationId, messageId: "1" };
				},
				edit: async (_ref, msg) => {
					received.push(msg);
				},
			};
			const registry = new ChannelRegistry();
			registry.register(fake);
			const routed = registry.get("discord");
			const posted = await routed.post({ conversationId: DISCORD_CHANNEL }, card("게시"));
			await routed.edit(posted, card("수정"));
			const expected = {
				title: `제목 ${REDACTED}`,
				body: `본문 ${REDACTED}`,
				fields: [{ label: `라벨 ${REDACTED}`, value: `값 ${REDACTED}` }],
			};
			expect(received).toEqual([
				{ text: `게시 ${REDACTED}`, ...expected },
				{ text: `수정 ${REDACTED}`, ...expected },
			]);
		});
	});

	/** A port that records what reached it. */
	function fakePort(platform: ChatPlatform): ChannelPort & { posts: Array<{ target: PostTarget; text: string }> } {
		const posts: Array<{ target: PostTarget; text: string }> = [];
		return {
			platform,
			posts,
			post: async (target, msg) => {
				posts.push({ target, text: msg.text });
				return { platform, conversationId: target.conversationId, messageId: String(posts.length) };
			},
			edit: async () => undefined,
			react: async () => undefined,
			uploadFile: async () => ({ fileId: "F1" }),
			permalink: async () => undefined,
			mentionUser: (userId) => `<@${userId}>`,
		};
	}

	describe("ChannelRegistry routing by thread ref and conversation id", () => {
		function onePlatform() {
			const discord = fakePort("discord");
			const registry = new ChannelRegistry();
			registry.register(discord);
			return { registry, discord };
		}

		test("forThreadRef picks the platform's port and splits the target", () => {
			const { registry } = onePlatform();
			const discord = registry.forThreadRef(`${DISCORD_CHANNEL}:${DISCORD_THREAD}`);
			expect(discord?.port.platform).toBe("discord");
			expect(discord?.target).toEqual({ conversationId: DISCORD_CHANNEL, threadId: DISCORD_THREAD });
			const top = registry.forThreadRef(`${DISCORD_CHANNEL}:-`);
			expect(top?.port.platform).toBe("discord");
			expect(top?.target).toEqual({ conversationId: DISCORD_CHANNEL });
			expect(top !== undefined && "threadId" in top.target).toBe(false);
		});

		test("an unregistered platform, an id of no platform and a malformed ref resolve to nothing", () => {
			const empty = new ChannelRegistry();
			expect(empty.forThreadRef(`${DISCORD_CHANNEL}:${DISCORD_THREAD}`)).toBeUndefined();
			expect(empty.forConversation(DISCORD_CHANNEL)).toBeUndefined();
			const { registry } = onePlatform();
			expect(registry.forThreadRef(`${UNKNOWN_CONVERSATION}:ACT.1`)).toBeUndefined();
			expect(registry.forThreadRef("nocolon")).toBeUndefined();
			expect(registry.forConversation(UNKNOWN_CONVERSATION)).toBeUndefined();
			expect(registry.forConversation("c-1")).toBeUndefined();
		});

		test("forConversation picks the port by the id's grammar", () => {
			const { registry } = onePlatform();
			expect(registry.forConversation("123456789012345678")).toMatchObject({
				port: { platform: "discord" },
				target: { conversationId: "123456789012345678" },
			});
		});

		test("the port gets a token-shaped string redacted", async () => {
			const { registry, discord } = onePlatform();
			const toDiscord = registry.forThreadRef(`${DISCORD_CHANNEL}:${DISCORD_THREAD}`);
			await toDiscord?.port.post(toDiscord.target, { text: `토큰 ${token}` });
			expect(discord.posts.map((p) => p.text)).toEqual([`토큰 ${REDACTED}`]);
		});
	});

	describe("qa50b K-14: button labels and values", () => {
		test("buttons' label and value are redacted on post and edit; actionId and style pass through", async () => {
			const received: OutboundMessage[] = [];
			const port: ChannelPort = {
				...fakePort("discord"),
				post: async (target, msg) => {
					received.push(msg);
					return { platform: "discord", conversationId: target.conversationId, messageId: "1" };
				},
				edit: async (_ref, msg) => {
					received.push(msg);
				},
			};
			const registry = new ChannelRegistry();
			registry.register(port);
			const routed = registry.get("discord");
			const msg = {
				text: "승인",
				buttons: [{ actionId: "approve", label: `라벨 ${token}`, value: `값 ${token}`, style: "primary" as const }],
			};
			const ref = await routed.post({ conversationId: OWNER_DM }, msg);
			await routed.edit(ref, msg);
			const button = {
				actionId: "approve",
				label: `라벨 ${REDACTED}`,
				value: `값 ${REDACTED}`,
				style: "primary" as const,
			};
			expect(received.map((m) => m.buttons)).toEqual([[button], [button]]);
		});
	});

	describe("DiscordChannel message routing memory", () => {
		test("bounded at 1000: the oldest remembered post is forgotten and its edit re-resolves the destination", async () => {
			const transport = new FakeDiscordTransport();
			const channel = new DiscordChannel(transport, { ownerUserId: OWNER });
			for (let i = 0; i <= 1000; i++) channel.rememberMessage(`m${i}`, DISCORD_THREAD);
			const editChannel = async (messageId: string): Promise<string> => {
				await channel.edit(
					{ platform: "discord", conversationId: DISCORD_CHANNEL, messageId, threadId: "999999999999999999" },
					{ text: "x" },
				);
				const call = transport.calls.filter((c) => c.method === "editMessage").at(-1);
				return (call as { channelId: string }).channelId;
			};
			expect(await editChannel("m1000")).toBe(DISCORD_THREAD);
			expect(await editChannel("m0")).toBe(DISCORD_CHANNEL);
		});
	});
});

describe("channel-retry", () => {
	const START = 1_800_000_000_000;

	/** A clock the test moves by hand, so a block's end is a number the test set, never wall time. */
	function clockAt(start = START) {
		let now = start;
		return {
			now: () => now,
			advance(ms: number) {
				now += ms;
			},
		};
	}

	/** A gate whose parking log goes to `parks`, so the adapter-facing half of `park` is covered too. */
	function gateWith(clock: { now: () => number }) {
		const parks: Array<[string, number]> = [];
		const gate = new RetryAfterGate({ clock, park: (key, ms) => parks.push([key, ms]) });
		return { gate, parks };
	}

	describe("RetryAfterGate", () => {
		test("a 429 parks its own key only, and the block ends when Retry-After passes", () => {
			const clock = clockAt();
			const { gate, parks } = gateWith(clock);
			gate.park("chat.postMessage", 2_000);
			expect(gate.isBlocked("chat.postMessage")).toBe(true);
			expect(gate.isBlocked("chat.update")).toBe(false);
			expect(gate.untilOf("chat.postMessage")).toBe(START + 2_000);
			expect(parks).toEqual([["chat.postMessage", 2_000]]);
			clock.advance(2_000);
			expect(gate.isBlocked("chat.postMessage")).toBe(false);
			// The expired entry is pruned on read, so it no longer reports an end time.
			expect(gate.untilOf("chat.postMessage")).toBeUndefined();
		});

		test("a later park never shortens a block still running, and replaces one that ended", () => {
			const clock = clockAt();
			const { gate } = gateWith(clock);
			gate.park("post", 60_000);
			gate.park("post", 1_000);
			expect(gate.untilOf("post")).toBe(START + 60_000);
			gate.park("post", 90_000);
			expect(gate.untilOf("post")).toBe(START + 90_000);
			clock.advance(90_000);
			gate.park("post", 1_000);
			expect(gate.untilOf("post")).toBe(START + 91_000);
		});

		test("two calls in flight on one key keep the longer window whichever 429 comes back last", async () => {
			const clock = clockAt();
			const { gate } = gateWith(clock);
			const settle: Array<(err: Error) => void> = [];
			const run = () =>
				gate
					.call(
						"post",
						() => new Promise<string>((_, reject) => settle.push(reject)),
						(ms) => new Error(`blocked ${ms}`),
						(err) => (err instanceof Error ? Number(err.message) : undefined),
					)
					.catch(() => undefined);
			const first = run();
			const second = run();
			settle[0]?.(new Error("60000"));
			await first;
			settle[1]?.(new Error("1000"));
			await second;
			expect(gate.untilOf("post")).toBe(START + 60_000);
			clock.advance(30_000);
			expect(gate.isBlocked("post")).toBe(true);
		});

		test("a longer block on one key leaves another key on its own deadline", () => {
			const { gate } = gateWith(clockAt());
			gate.park("post:A", 60_000);
			gate.park("post:B", 2_000);
			gate.park("post:A", 1_000);
			expect(gate.untilOf("post:A")).toBe(START + 60_000);
			expect(gate.untilOf("post:B")).toBe(START + 2_000);
		});

		test("an unblocked key has no end time (a sender falls back to its own now)", () => {
			const { gate } = gateWith(clockAt());
			expect(gate.untilOf("post")).toBeUndefined();
		});

		test("call rejects a parked key without running the request, passing the remaining time to the platform's error", async () => {
			const clock = clockAt();
			const { gate } = gateWith(clock);
			gate.park("post", 5_000);
			clock.advance(2_000);
			let ran = false;
			const remaining = await gate
				.call(
					"post",
					async () => {
						ran = true;
						return "sent";
					},
					(ms) => new Error(`blocked ${ms}`),
					() => undefined,
				)
				.catch((err: Error) => err.message);
			expect(remaining).toBe("blocked 3000");
			expect(ran).toBe(false);
		});

		test("call runs the request and leaves the key alone without a rate-limit error", async () => {
			const clock = clockAt();
			const { gate, parks } = gateWith(clock);
			expect(
				await gate.call(
					"post",
					async () => "sent",
					() => new Error("blocked"),
					() => undefined,
				),
			).toBe("sent");
			expect(gate.isBlocked("post")).toBe(false);
			expect(parks).toEqual([]);
		});

		test("call parks the key when the request answers a rate limit, then rethrows the platform error", async () => {
			const clock = clockAt();
			const { gate, parks } = gateWith(clock);
			const failure = new Error("429");
			const thrown = await gate
				.call(
					"post",
					async () => {
						throw failure;
					},
					() => new Error("blocked"),
					() => 1_500,
				)
				.catch((err: Error) => err);
			expect(thrown).toBe(failure);
			expect(gate.isBlocked("post")).toBe(true);
			expect(gate.untilOf("post")).toBe(START + 1_500);
			expect(parks).toEqual([["post", 1_500]]);
		});

		test("call rejects an error that is no rate limit, parking nothing", async () => {
			const clock = clockAt();
			const { gate, parks } = gateWith(clock);
			const failure = new Error("500 internal");
			const thrown = await gate
				.call(
					"typing",
					async () => {
						throw failure;
					},
					() => new Error("blocked"),
					() => undefined,
				)
				.catch((err: Error) => err);
			expect(thrown).toBe(failure);
			expect(gate.isBlocked("typing")).toBe(false);
			expect(parks).toEqual([]);
		});

		test("a new park sweeps expired entries of other keys and keeps live ones", () => {
			const clock = clockAt();
			const { gate } = gateWith(clock);
			gate.park("post:111", 1_000);
			gate.park("post:222", 100_000);
			clock.advance(2_000);
			gate.park("post:333", 1_000);
			expect(gate.untilOf("post:111")).toBeUndefined();
			expect(gate.untilOf("post:222")).toBe(START + 100_000);
			expect(gate.untilOf("post:333")).toBe(START + 3_000);
		});

		test("call prunes an expired entry and runs the request", async () => {
			const clock = clockAt();
			const { gate } = gateWith(clock);
			gate.park("post", 1_000);
			clock.advance(2_000);
			expect(
				await gate.call(
					"post",
					async () => "sent",
					() => new Error("blocked"),
					() => undefined,
				),
			).toBe("sent");
			expect(gate.untilOf("post")).toBeUndefined();
		});
	});
});
