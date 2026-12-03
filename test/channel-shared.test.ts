// Shared channel pieces the Discord adapter calls (T-20261113-25): addressing, peer records,
// thread-link tokens, card runs, table detection, the dead-letter verdict and the single-flight backfill runner.
import { describe, expect, test } from "bun:test";
import { countsTowardDeadLetter, SingleFlightBackfill } from "../src/channel/backfill";
import { cardRuns } from "../src/channel/card";
import { isChannelMessageAddressed, recordPeerInbound, resolveThreadLinks } from "../src/channel/inbound";
import type { PeerInboundOutcome } from "../src/channel/peer-outcome";
import { tableEndAt } from "../src/channel/text";
import type { CoreSink, IngestOutcome } from "../src/channel/types";
import type { Logger } from "../src/log";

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
		expect(await recordPeerInbound(sink, recordingLog(), inbound, { turns: 3, windowMinutes: 30 }, drop, notice)).toBe(
			"dropped",
		);
		expect(failed).toEqual(["C1:1.0"]);
		posted = true;
		expect(await recordPeerInbound(sink, recordingLog(), inbound, { turns: 3, windowMinutes: 30 }, drop, notice)).toBe(
			"dropped",
		);
		expect(failed).toEqual(["C1:1.0"]); // still one: a posted notice does not re-arm
	});
});

test("resolveThreadLinks swaps each token for a link and drops one whose permalink fails", async () => {
	const log = recordingLog();
	const body = "a{{thread-link:C1:1.5}}b{{thread-link:C2:2.5}}c";
	const out = await resolveThreadLinks(body, /\{\{thread-link:([A-Z0-9]+):([0-9.]+)\}\}/g, log, async (channel, ts) => {
		if (channel === "C2") throw new Error("nope");
		return `https://x/${channel}/${ts}`;
	});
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
