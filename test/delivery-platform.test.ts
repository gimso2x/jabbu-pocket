import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";

const DISCORD_CH = "111111111111111111";
const DISCORD_THREAD = "222222222222222222";

let dir: string;
let now: number;
let store: Store;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-delivery-platform-"));
	now = 1_800_000_000_000;
	store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => now }, redact });
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

/** One owner message on `originKey` in `threadRef`, answered with `body` (a pending delivery). */
function answer(originKey: string, threadRef: string, messageId: string, body: string): void {
	store.ensureOrigin(originKey, join(dir, "sessions", messageId));
	store.recordInbound({ originKey, platformMessageId: messageId, textRef: `질문 ${body}`, threadRef });
	store.markDispatched(messageId, { opRef: `op-${messageId}`, entryCursor: null });
	store.recordAnswer({ originKey, opRef: `op-${messageId}`, threadRef, parts: [body] });
}

describe("claimDue by platform", () => {
	beforeEach(() => {
		answer(
			`discord/ch/${DISCORD_CH}/t/${DISCORD_THREAD}`,
			`${DISCORD_CH}:${DISCORD_THREAD}`,
			`${DISCORD_CH}:${DISCORD_THREAD}`,
			"discord thread",
		);
		answer(`discord/dm/${DISCORD_CH}`, `${DISCORD_CH}:-`, `${DISCORD_CH}:999`, "discord top level");
		// A monitor answer: its origin is no chat key, its thread ref is the owner's Discord DM.
		store.recordInterim({
			originKey: "monitor/x",
			opRef: "mon-1",
			threadRef: `${DISCORD_CH}:-`,
			index: 0,
			body: "monitor",
		});
		// A row whose thread ref names no platform stays unclaimed by a platform-scoped claim.
		store.recordInterim({
			originKey: "monitor/y",
			opRef: "mon-2",
			threadRef: "unknown:-",
			index: 0,
			body: "unknown platform",
		});
	});

	const bodies = (rows: Array<{ body: string }>) => rows.map((row) => row.body);
	const states = () => Object.fromEntries(store.listDeliveries().map((row) => [row.body, row.state]));

	test("discord takes the Discord thread refs (the monitor delivery included) and leaves the unknown one pending", () => {
		expect(bodies(store.claimDue(20, "discord"))).toEqual(["discord thread", "discord top level", "monitor"]);
		expect(states()).toEqual({
			"discord thread": "inflight",
			"discord top level": "inflight",
			monitor: "inflight",
			"unknown platform": "pending",
		});
	});

	test("the limit counts only the platform's rows; without a platform every due row is claimed as before", () => {
		expect(bodies(store.claimDue(1, "discord"))).toEqual(["discord thread"]);
		expect(bodies(store.claimDue())).toEqual(["discord top level", "monitor", "unknown platform"]);
	});

	test("without a platform every due row is claimed, in delivery order", () => {
		expect(bodies(store.claimDue())).toEqual(["discord thread", "discord top level", "monitor", "unknown platform"]);
		expect(states()).toEqual({
			"discord thread": "inflight",
			"discord top level": "inflight",
			monitor: "inflight",
			"unknown platform": "inflight",
		});
	});
});

describe("claimDue SQL bound", () => {
	test("the limit is a query bound: a platform's rows past other platforms' rows are still claimed", () => {
		for (let i = 0; i < 25; i++)
			store.recordInterim({
				originKey: "monitor/web",
				opRef: `web-${i}`,
				threadRef: "w_abcdefgh:-",
				index: i,
				body: `web ${i}`,
			});
		for (let i = 0; i < 25; i++)
			store.recordInterim({
				originKey: "monitor/discord",
				opRef: `dc-${i}`,
				threadRef: `${DISCORD_CH}:-`,
				index: i,
				body: `discord ${i}`,
			});
		const claimed = store.claimDue(20, "discord");
		expect(claimed).toHaveLength(20);
		expect(claimed.every((row) => row.body.startsWith("discord "))).toBe(true);
		expect(store.claimDue(20, "discord")).toHaveLength(5);
	});

	test("thread refs no platform's grammar accepts are claimed by no platform", () => {
		store.recordInterim({ originKey: "monitor/u1", opRef: "u1", threadRef: "unknown:-", index: 0, body: "unknown" });
		store.recordInterim({
			originKey: "monitor/u2",
			opRef: "u2",
			threadRef: "123456789012345678901:-",
			index: 0,
			body: "21 digits",
		});
		store.recordInterim({
			originKey: "monitor/u3",
			opRef: "u3",
			threadRef: "W_ABCDEFGH:-",
			index: 0,
			body: "upper web",
		});
		expect(store.claimDue(20, "discord")).toEqual([]);
		expect(store.claimDue(20, "web")).toEqual([]);
		expect(store.claimDue().map((row) => row.body)).toEqual(["unknown", "21 digits", "upper web"]);
	});
});

describe("expired handoff trim", () => {
	test("the rows trimmed past 200 are reported to the hook instead of dropped silently", () => {
		const dropped: Array<{ deliveryId: number; body: string }> = [];
		store.close();
		store = openStore({
			timezone: "Asia/Seoul",
			path: join(dir, "jabbu.db"),
			clock: { now: () => now },
			redact,
			hooks: { onExpiredDropped: (rows) => dropped.push(...rows) },
		});
		store.ensureOrigin(`discord/dm/${DISCORD_CH}`, join(dir, "sessions", "flood"));
		const parts = Array.from({ length: 201 }, (_, i) => `part ${i}`);
		const created = store.recordAnswer({
			originKey: `discord/dm/${DISCORD_CH}`,
			opRef: "op-flood",
			threadRef: `${DISCORD_CH}:-`,
			parts,
		});
		now += 25 * 60 * 60_000;
		expect(store.sweepExpired()).toBe(201);
		// The oldest row is the one trimmed; the handoff keeps the newest 200 for the adapter.
		expect(dropped).toHaveLength(1);
		expect(dropped[0]?.deliveryId).toBe(created[0]?.deliveryId);
		const handed = store.takeExpired();
		expect(handed).toHaveLength(200);
		expect(handed.some((row) => row.deliveryId === dropped[0]?.deliveryId)).toBe(false);
	});
});

describe("expired handoff survives a restart", () => {
	test("a row expired but never taken is handed over again after the store reopens, exactly once", () => {
		answer(`discord/dm/${DISCORD_CH}`, `${DISCORD_CH}:-`, `${DISCORD_CH}:777`, "restart answer");
		now += 25 * 60 * 60_000;
		expect(store.sweepExpired()).toBe(1);
		// The daemon restarts before any pump takes the row: the in-memory hand-off is gone with the process.
		store.close();
		store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => now }, redact });
		expect(store.listDeliveries().map((row) => row.state)).toEqual(["expired"]);
		expect(store.takeExpired().map((row) => row.body)).toEqual(["restart answer"]);
		expect(store.takeExpired()).toEqual([]);
	});

	test("a row already taken is not handed over again after the store reopens, while an untaken row is", () => {
		answer(`discord/dm/${DISCORD_CH}`, `${DISCORD_CH}:-`, `${DISCORD_CH}:777`, "taken answer");
		store.recordInterim({
			originKey: "monitor/u3",
			opRef: "u3",
			threadRef: "unknown:-",
			index: 0,
			body: "untaken answer",
		});
		now += 25 * 60 * 60_000;
		expect(store.sweepExpired()).toBe(2);
		// The Discord adapter takes its row; the platform-less row stays for a later take.
		expect(store.takeExpired("discord").map((row) => row.body)).toEqual(["taken answer"]);
		store.close();
		store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => now }, redact });
		expect(store.listDeliveries().map((row) => row.state)).toEqual(["expired", "expired"]);
		expect(store.takeExpired().map((row) => row.body)).toEqual(["untaken answer"]);
		expect(store.takeExpired()).toEqual([]);
	});
});

describe("ledger reads by platform", () => {
	beforeEach(() => {
		answer(`discord/dm/${DISCORD_CH}`, `${DISCORD_CH}:333333333333333333`, `${DISCORD_CH}:333`, "discord dm answer");
		answer(
			`discord/ch/${DISCORD_CH}/t/${DISCORD_THREAD}`,
			`${DISCORD_CH}:${DISCORD_THREAD}`,
			`${DISCORD_CH}:${DISCORD_THREAD}`,
			"discord thread answer",
		);
		for (const row of store.claimDue()) store.confirmDelivery(row.deliveryId);
	});

	test("listOrigins returns the platform's origin keys only", () => {
		expect(store.listOrigins("discord")).toEqual([
			`discord/ch/${DISCORD_CH}/t/${DISCORD_THREAD}`,
			`discord/dm/${DISCORD_CH}`,
		]);
	});

	test("listThreadTargets returns the platform's answered threads only", () => {
		const sorted = (targets: Array<{ channel: string; rootTs: string }>) =>
			targets.map((t) => `${t.channel}:${t.rootTs}`).sort();
		expect(sorted(store.listThreadTargets("discord", 0, 50))).toEqual([
			`${DISCORD_CH}:${DISCORD_THREAD}`,
			`${DISCORD_CH}:333333333333333333`,
		]);
	});

	test("listRecallCandidates of a Discord conversation reads its Discord rows", () => {
		const candidates = store.listRecallCandidates(DISCORD_CH, "none", 50);
		expect(candidates.length).toBeGreaterThan(0);
		for (const candidate of candidates) expect(candidate.originKey.startsWith(`discord/`)).toBe(true);
		expect(new Set(candidates.map((c) => c.originKey))).toEqual(
			new Set([`discord/dm/${DISCORD_CH}`, `discord/ch/${DISCORD_CH}/t/${DISCORD_THREAD}`]),
		);
		expect(candidates.map((c) => c.text)).toContain("discord thread answer");
	});

	test("ownerDmOrigin reads the platform's DM origin", () => {
		expect(store.ownerDmOrigin("discord")).toBe(`discord/dm/${DISCORD_CH}`);
	});
});

describe("expired rows go back to their platform's adapter", () => {
	const DAY = 24 * 60 * 60_000;
	const bodies = (rows: Array<{ body: string }>) => rows.map((row) => row.body);

	test("a row the sweep expired is handed once to the adapter of its platform", () => {
		answer(
			`discord/ch/${DISCORD_CH}/t/${DISCORD_THREAD}`,
			`${DISCORD_CH}:${DISCORD_THREAD}`,
			`${DISCORD_CH}:${DISCORD_THREAD}`,
			"discord answer",
		);
		now += DAY;
		expect(store.claimDue(20, "discord")).toEqual([]);
		expect(store.listDeliveries().map((row) => row.state)).toEqual(["expired"]);
		expect(bodies(store.takeExpired("discord"))).toEqual(["discord answer"]);
		expect(store.takeExpired("discord")).toEqual([]);
	});

	test("a failed send that expires is not handed over again: the pump already finished it", () => {
		answer(`discord/dm/${DISCORD_CH}`, `${DISCORD_CH}:1.1`, `${DISCORD_CH}:1.1`, "discord answer");
		const [claimed] = store.claimDue(20, "discord");
		if (claimed === undefined) throw new Error("nothing claimed");
		now += DAY;
		expect(store.failDelivery(claimed.deliveryId, "channel_not_found").state).toBe("expired");
		expect(store.claimDue(20, "discord")).toEqual([]);
		expect(store.takeExpired("discord")).toEqual([]);
	});

	test("a deferred send that expires keeps its sent parts and is not handed over again (r31 F1)", () => {
		answer(`discord/dm/${DISCORD_CH}`, `${DISCORD_CH}:1.1`, `${DISCORD_CH}:1.1`, "discord answer");
		const [claimed] = store.claimDue(20, "discord");
		if (claimed === undefined) throw new Error("nothing claimed");
		expect(
			store.deferDelivery(claimed.deliveryId, "ratelimited", { at: now + 5_000, sentParts: 2, replyTs: "9.9" }).state,
		).toBe("pending");
		now += 6_000;
		const [reclaimed] = store.claimDue(20, "discord");
		if (reclaimed === undefined) throw new Error("nothing reclaimed");
		now += DAY;
		const expired = store.deferDelivery(reclaimed.deliveryId, "ratelimited", {
			at: now + 5_000,
			sentParts: 2,
			replyTs: "9.9",
		});
		expect(expired.state).toBe("expired");
		expect(expired.sentParts).toBe(2);
		expect(expired.replyTs).toBe("9.9");
		expect(store.claimDue(20, "discord")).toEqual([]);
		expect(store.takeExpired("discord")).toEqual([]);
	});
});
