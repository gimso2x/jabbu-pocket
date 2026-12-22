import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordCallError } from "../src/channel/discord-errors";
import { DiscordChannel } from "../src/discord/channel";
import type { DiscordTransport, EditMessageArgs } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import {
	ApprovalBroker,
	type ApprovalStore,
	type ApprovalTimers,
	approvalActionId,
	CHOICE_ACTION_PREFIX,
	RESTART_CUT_CARD_TEXT,
} from "../src/safety/approval";
import { openStore, type Store } from "../src/store/db";
import { ESC } from "./helpers/approval-retry";
import { CardTransport, ManualTimers } from "./helpers/approval-timers";
import { CHANNEL, GUILD, hasButtons, OWNER, OWNER_DM } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { type FakeDiscordCall, FakeDiscordTransport } from "./helpers/discord-fake-transport";

// R34 F4: `cancelForRestart` must withdraw open choice dialogs like approval cards. Before the fix it
// iterated only `#pending`: a choice card stayed live with its row `pending`, and an answer given in the
// cut window was consumed by a turn about to die.
describe("approval-r34-f4", () => {
	let dir: string;
	let store: Store;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-r34-f4-"));
		store = openStore({ path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const THREAD = "9001";
	const origin = { originKey: `discord/dm/${OWNER_DM}`, channel: OWNER_DM, threadTs: THREAD };

	function makeBroker(transport: DiscordTransport, timers: ApprovalTimers): ApprovalBroker {
		return new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			log: createLogger({ sink: () => undefined, clock: { now: () => 0 }, redact }),
			store: store as unknown as ApprovalStore,
			clock: { now: () => 1_000 },
			timers,
		});
	}

	describe("r34 F4: restart cut withdraws choice dialogs", () => {
		test("an open choice and a pending approval are both expired and rewritten; late answers are not taken", async () => {
			const transport = new CardTransport();
			const timers = new ManualTimers();
			const broker = makeBroker(transport, timers);

			let askFinished = false;
			const askResult = broker.ask(OWNER_DM, "force push main", { origin }).finally(() => {
				askFinished = true;
			});
			const approvalTs = await transport.shown.promise;
			transport.shown = Promise.withResolvers<string>();
			const choice = await broker.choose(origin, {
				text: "❓ 어느 쪽?",
				buttons: ["왼쪽", "오른쪽"],
				fallback: "왼쪽",
			});
			const choiceTs = await transport.shown.promise;
			expect(broker.openDialogs(origin.originKey)).toBe(1);

			expect(await broker.cancelForRestart()).toBe(2);
			expect(store.getApproval(`${OWNER_DM}:${approvalTs}`)?.status).toBe("expired");
			expect(store.getApproval(`${OWNER_DM}:${choiceTs}`)?.status).toBe("expired");
			expect(broker.openDialogs(origin.originKey)).toBe(0);

			for (const ts of [approvalTs, choiceTs]) {
				const edits = transport.calls.filter(
					(call): call is Extract<FakeDiscordCall, { method: "editMessage" }> =>
						call.method === "editMessage" && call.messageId === ts,
				);
				const last = edits.at(-1);
				expect(last).toBeDefined();
				if (last === undefined) throw new Error("no card edit");
				expect(last.content ?? "").toContain(RESTART_CUT_CARD_TEXT);
				expect(hasButtons(last.components)).toBe(false);
			}
			// A late click on the withdrawn choice is ignored, and a late reply is not taken as its answer.
			expect(
				broker.handleAction({ actionId: `${CHOICE_ACTION_PREFIX}:0:${OWNER_DM}:${choiceTs}`, userId: OWNER }),
			).toBe(false);
			expect(broker.handleCardReply({ approvalId: `${OWNER_DM}:${choiceTs}`, ts: "9.9", text: "왼쪽" })).toEqual({
				kind: "route",
				originKey: origin.originKey,
			});
			expect(choice).toBeDefined();

			// The waiting approval still ends with its timer (the restart ends the turn); the choice handle is
			// left to the dying turn and is not closed here, so its card keeps the restart line.
			timers.fireAll();
			expect(await askResult).toBe("timeout");
			expect(askFinished).toBe(true);
		});
	});
});

describe("approval-r34-f7", () => {
	let dir: string;
	let store: Store;
	let lines: string[];
	let now = 1_000;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-approval-r34-f7-"));
		store = openStore({ path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
		lines = [];
		now = 1_000;
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	function makeBroker(transport: DiscordTransport): ApprovalBroker {
		return new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			log: createLogger({
				sink: (line) => {
					lines.push(line);
				},
				clock: { now: () => 0 },
				redact,
			}),
			store: store as unknown as ApprovalStore,
			clock: { now: () => now },
			timers: new ManualTimers(),
		});
	}

	function seed(ts: string): void {
		store.createApproval({
			approvalId: `${OWNER_DM}:${ts}`,
			channel: OWNER_DM,
			messageTs: ts,
			summary: "force push main",
			createdAt: 1_000,
			expiresAt: 2_000,
		});
	}

	function editsTo(transport: FakeDiscordTransport, ts: string): number {
		return transport.calls.filter((call) => call.method === "editMessage" && call.messageId === ts).length;
	}

	const fail = (): DiscordCallError => new DiscordCallError("definitive", "discord_http_500:500", 500, 0);

	describe("r34 F7: a failed expiry rewrite is retried on later sweeps", () => {
		test("the next sweep rewrites the card once the platform answers", async () => {
			const transport = new FakeDiscordTransport();
			const broker = makeBroker(transport);
			seed("900000000000000001");
			now = 5_000;
			transport.failNext.editMessage = [fail()];
			expect(await broker.expireStale()).toBe(1);
			expect(editsTo(transport, "900000000000000001")).toBe(1);
			expect(await broker.expireStale()).toBe(0);
			const edits = transport.calls.filter(
				(call): call is { method: "editMessage" } & EditMessageArgs =>
					call.method === "editMessage" && call.messageId === "900000000000000001",
			);
			expect(edits).toHaveLength(2);
			expect(edits[1]?.content).toContain("시간 초과: 거절로 처리됨");
			expect(await broker.expireStale()).toBe(0);
			expect(editsTo(transport, "900000000000000001")).toBe(2);
		});

		test("a card that keeps failing is dropped after ten retries", async () => {
			const transport = new FakeDiscordTransport();
			const broker = makeBroker(transport);
			seed("900000000000000002");
			now = 5_000;
			transport.failNext.editMessage = Array.from({ length: 11 }, fail);
			for (let i = 0; i < 13; i++) await broker.expireStale();
			expect(editsTo(transport, "900000000000000002")).toBe(11);
			expect(lines.filter((line) => line.includes("approval_expire_retry_dropped"))).toHaveLength(1);
		});
	});
});

// R43: approval cut/expiry fixes — F1 `settleCutWaits` ends cut choice dialogs, F2 a due-but-unswept reply
// routes, F3 a sweep survives an unresolvable channel, F4 the sweep rewrite keeps the request summary.
describe("approval-r43", () => {
	let dir: string;
	let store: Store;
	let lines: string[];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-r43-"));
		store = openStore({ path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
		lines = [];
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const THREAD = "9001";
	const origin = { originKey: `discord/dm/${OWNER_DM}`, channel: OWNER_DM, threadTs: THREAD };

	function makeBroker(
		transport: DiscordTransport,
		timers: ApprovalTimers,
		now: () => number = () => 1_000,
	): ApprovalBroker {
		return new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			log: createLogger({
				sink: (line: string) => {
					lines.push(line);
				},
				clock: { now: () => 0 },
				redact,
			}),
			store: store as unknown as ApprovalStore,
			clock: { now },
			timers,
		});
	}

	function editsOf(
		transport: FakeDiscordTransport,
		messageId: string,
	): Extract<FakeDiscordCall, { method: "editMessage" }>[] {
		return transport.calls.filter(
			(call): call is Extract<FakeDiscordCall, { method: "editMessage" }> =>
				call.method === "editMessage" && call.messageId === messageId,
		);
	}

	describe("r43 approval: cut choice wake-up, late-reply routing, sweep robustness", () => {
		test("F1: a cut choice dialog ends as timeout when the drain is cancelled, without waiting for its timer", async () => {
			const transport = new CardTransport();
			const timers = new ManualTimers();
			const broker = makeBroker(transport, timers);
			const choice = await broker.choose(origin, {
				text: "❓ 어느 쪽?",
				buttons: ["왼쪽", "오른쪽"],
				fallback: "왼쪽",
			});
			const choiceTs = await transport.shown.promise;
			const next = choice.next();
			// sleep-ok: the wait is still parked before the cut; the race only bounds a failure.
			expect(await Promise.race([next.then(() => "ended"), Bun.sleep(100).then(() => "parked")])).toBe("parked");
			expect(await broker.cancelForRestart()).toBe(1);
			expect(broker.openDialogs(origin.originKey)).toBe(0);
			expect(editsOf(transport, choiceTs).at(-1)?.content ?? "").toContain(RESTART_CUT_CARD_TEXT);
			broker.settleCutWaits();
			// sleep-ok: the wait ends on the queued terminal result; the race only bounds a failure.
			expect(await Promise.race([next.then((result) => result.kind), Bun.sleep(100).then(() => "parked")])).toBe(
				"timeout",
			);
			await choice.close("⌛ 시간 초과: 왼쪽으로 처리됨");
			const last = editsOf(transport, choiceTs).at(-1);
			expect(last).toBeDefined();
			expect(last?.content ?? "").toContain("시간 초과");
			expect(hasButtons(last?.components)).toBe(false);
		});

		test("F2: a reply after the deadline but before the sweep routes to the asking conversation", async () => {
			let now = 1_000;
			const transport = new CardTransport();
			const timers = new ManualTimers();
			const broker = makeBroker(transport, timers, () => now);
			const asked = broker.ask(OWNER_DM, "force push main", { origin });
			const cardTs = await transport.shown.promise;
			const key = `${OWNER_DM}:${cardTs}`;
			expect(store.getApproval(key)?.status).toBe("pending");
			now = 1_802_000; // past expires_at (1_000 + 30 min)
			expect(broker.handleCardReply({ approvalId: key, ts: "9.9", text: "승인해" })).toEqual({
				kind: "route",
				originKey: origin.originKey,
			});
			expect(store.getApproval(key)?.status).toBe("pending");
			expect(store.getApproval(key)?.replyTs).toBeNull();
			// sleep-ok: the late reply settled nothing; the wait only ends on its timer.
			expect(await Promise.race([asked.then(() => "settled"), Bun.sleep(50).then(() => "waiting")])).toBe("waiting");
			timers.fireAll();
			expect(await asked).toBe("timeout");
		});

		test("F3: a sweep with an unresolvable channel still rewrites the other cards and retries the bad ref", async () => {
			const transport = new CardTransport();
			const timers = new ManualTimers();
			const broker = makeBroker(transport, timers);
			const bad = "slack/C1234567:123456789012345678";
			const goodTs = "900000000000000101";
			store.createApproval({
				approvalId: bad,
				channel: "slack/C1234567",
				messageTs: "123456789012345678",
				summary: "legacy approval",
				createdAt: 1_000,
				expiresAt: 999_000,
			});
			store.createApproval({
				approvalId: `${OWNER_DM}:${goodTs}`,
				channel: OWNER_DM,
				messageTs: goodTs,
				summary: "force push main",
				createdAt: 1_000,
				expiresAt: 999_000,
				originKey: origin.originKey,
				originThreadRef: `${OWNER_DM}:${THREAD}`,
			});
			expect(await broker.expireStale(false)).toBe(2);
			expect(store.getApproval(bad)?.status).toBe("expired");
			expect(store.getApproval(`${OWNER_DM}:${goodTs}`)?.status).toBe("expired");
			const goodEdits = editsOf(transport, goodTs);
			expect(goodEdits).toHaveLength(1);
			expect(goodEdits[0]?.content ?? "").toContain("만료됨");
			expect(
				lines.some((line) => line.includes("event=approval_expire_card_failed") && line.includes("slack/C1234567")),
			).toBe(true);
			// The bad ref is queued for retry: a later sweep re-attempts it instead of forgetting it.
			const failedBefore = lines.filter((line) => line.includes("event=approval_expire_card_failed")).length;
			expect(await broker.expireStale(false)).toBe(0);
			expect(lines.filter((line) => line.includes("event=approval_expire_card_failed")).length).toBe(failedBefore + 1);
		});

		test("F4: the sweep rewrite keeps the request summary on the card", async () => {
			const transport = new CardTransport();
			const timers = new ManualTimers();
			const broker = makeBroker(transport, timers);
			const cardTs = "900000000000000102";
			const choiceTs = "900000000000000103";
			store.createApproval({
				approvalId: `${OWNER_DM}:${cardTs}`,
				channel: OWNER_DM,
				messageTs: cardTs,
				summary: "force push main",
				createdAt: 1_000,
				expiresAt: 999_000,
				originKey: origin.originKey,
				originThreadRef: `${OWNER_DM}:${THREAD}`,
			});
			store.createApproval({
				approvalId: `${OWNER_DM}:${choiceTs}`,
				channel: OWNER_DM,
				messageTs: choiceTs,
				summary: "❓ 어느 쪽?",
				createdAt: 1_000,
				expiresAt: 999_000,
			});
			expect(await broker.expireStale(false)).toBe(2);
			const edit = editsOf(transport, cardTs).at(-1);
			expect(edit).toBeDefined();
			expect(edit?.content ?? "").toContain("force push main");
			expect(edit?.content ?? "").toContain("만료됨");
			const embed = (edit?.embeds?.[0] ?? {}) as { title?: string; description?: string };
			expect(embed.title).toBe("🔐 승인 요청");
			expect(embed.description ?? "").toContain("force push main");
			expect(embed.description ?? "").toContain("만료됨");
			const choiceEdit = editsOf(transport, choiceTs).at(-1);
			expect(choiceEdit).toBeDefined();
			const choiceEmbed = (choiceEdit?.embeds?.[0] ?? {}) as { title?: string; description?: string };
			expect(choiceEmbed.title).toBe("❓ 질문");
			expect(choiceEmbed.description ?? "").toContain("❓ 어느 쪽?");
		});
	});
});

// R48 F2: `settleCutWaits` landing while `cancelForRestart` is still cutting must not leave later approvals
// cut-but-never-settled: the cut stops at the generation change and the uncut card keeps its buttons.
describe("approval-r48", () => {
	let dir: string;
	let store: Store;
	let lines: string[];
	const logWaiters = new Set<() => void>();
	const WAIT_MS = 4_000;

	/** Resolves once a log line matches (bounded): the broker logs `approval_mirrored` after recording the mirror. */
	function untilLog(match: RegExp): Promise<void> {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const check = () => {
			if (!lines.some((line) => match.test(line))) return;
			clearTimeout(timer);
			logWaiters.delete(check);
			resolve();
		};
		const timer = setTimeout(() => {
			logWaiters.delete(check);
			reject(new Error(`timed out waiting for ${match}`));
		}, WAIT_MS);
		logWaiters.add(check);
		check();
		return promise;
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-r48-"));
		store = openStore({ path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
		lines = [];
		logWaiters.clear();
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	/** Records every card shown; gates the first cut edit until the test releases it. */
	class GatedCutTransport extends FakeDiscordTransport {
		shown: string[] = [];
		#waiters: Array<{ count: number; resolve: () => void }> = [];
		cutEntered = Promise.withResolvers<void>();
		cutRelease = Promise.withResolvers<void>();
		#cutGated = false;

		override async editMessage(args: EditMessageArgs): Promise<void> {
			if ((args.content ?? "").includes(RESTART_CUT_CARD_TEXT) && !this.#cutGated) {
				this.#cutGated = true;
				this.cutEntered.resolve();
				await this.cutRelease.promise;
			}
			await super.editMessage(args);
			if (args.components !== undefined && hasButtons(args.components)) {
				this.shown.push(args.messageId);
				for (const waiter of [...this.#waiters]) {
					if (this.shown.length >= waiter.count) {
						this.#waiters = this.#waiters.filter((w) => w !== waiter);
						waiter.resolve();
					}
				}
			}
		}

		waitShown(count: number): Promise<void> {
			if (this.shown.length >= count) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#waiters.push({ count, resolve });
			return promise;
		}
	}

	class ManualTimers implements ApprovalTimers {
		readonly callbacks = new Map<number, () => void>();
		#next = 1;
		set(fn: () => void): unknown {
			const id = this.#next++;
			this.callbacks.set(id, fn);
			return id;
		}
		clear(handle: unknown): void {
			this.callbacks.delete(handle as number);
		}
		fireAll(): void {
			for (const fn of [...this.callbacks.values()]) fn();
		}
	}

	const THREAD = "9001";
	const GUILD_THREAD = "700000000000000077";
	const origin = { originKey: `discord/dm/${OWNER_DM}`, channel: OWNER_DM, threadTs: THREAD };

	function makeBroker(
		transport: DiscordTransport,
		timers: ApprovalTimers,
		now: () => number = () => 1_000,
		escalationChannel?: string,
		ledger: Store = store,
	): ApprovalBroker {
		return new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			escalationChannel: escalationChannel === undefined ? undefined : { discord: escalationChannel },
			log: createLogger({
				sink: (line: string) => {
					lines.push(line);
					for (const waiter of [...logWaiters]) waiter();
				},
				clock: { now: () => 0 },
				redact,
			}),
			store: ledger as unknown as ApprovalStore,
			clock: { now },
			timers,
		});
	}

	function editsOf(
		transport: FakeDiscordTransport,
		messageId: string,
	): Extract<FakeDiscordCall, { method: "editMessage" }>[] {
		return transport.calls.filter(
			(call): call is Extract<FakeDiscordCall, { method: "editMessage" }> =>
				call.method === "editMessage" && call.messageId === messageId,
		);
	}

	describe("r48 approval: drain_cancel landing mid-cut", () => {
		test("F2: a cancel landing mid-cut settles the cut wait and stops cutting the rest", async () => {
			const transport = new GatedCutTransport();
			const timers = new ManualTimers();
			const broker = makeBroker(transport, timers);
			const asked1 = broker.ask(OWNER_DM, "force push main", { origin });
			await transport.waitShown(1);
			const asked2 = broker.ask(OWNER_DM, "delete branch x", { origin });
			await transport.waitShown(2);
			const [card1, card2] = transport.shown;
			if (card1 === undefined || card2 === undefined) throw new Error("cards not shown");
			const key1 = `${OWNER_DM}:${card1}`;
			const key2 = `${OWNER_DM}:${card2}`;
			expect(store.getApproval(key1)?.status).toBe("pending");
			expect(store.getApproval(key2)?.status).toBe("pending");

			// The cut starts and blocks on the first card edit; the cancel lands while it is in flight.
			const cutting = broker.cancelForRestart();
			await transport.cutEntered.promise;
			broker.settleCutWaits();
			transport.cutRelease.resolve();
			await cutting;

			// The first approval was cut, then settled as a timeout by the cancel: its wait ends at once, its row is
			// expired, and its card ends on the timeout line, not the restart-cancelled text.
			expect(await asked1).toBe("timeout");
			expect(store.getApproval(key1)?.status).toBe("expired");
			expect(editsOf(transport, card1).some((c) => (c.content ?? "").includes(RESTART_CUT_CARD_TEXT))).toBe(true);
			expect(editsOf(transport, card1).at(-1)?.content ?? "").toContain("시간 초과");

			// The second approval was never cut: its card keeps its buttons, its row stays pending, and its wait stays
			// open instead of parking 30 minutes on a buttonless restart card.
			expect(editsOf(transport, card2).filter((c) => (c.content ?? "").includes(RESTART_CUT_CARD_TEXT))).toEqual([]);
			expect(store.getApproval(key2)?.status).toBe("pending");
			// sleep-ok: the wait is still parked; the race only bounds a failure.
			expect(await Promise.race([asked2.then(() => "settled"), Bun.sleep(100).then(() => "parked")])).toBe("parked");
			// It can still settle normally afterwards (its timer, or an owner answer).
			timers.fireAll();
			expect(await asked2).toBe("timeout");
		});

		test("F1 (r56): a cut interrupted mid-approval stops before the mirror and counts only the cut approval", async () => {
			const transport = new GatedCutTransport();
			transport.setChannel({ id: ESC, type: 0, guildId: GUILD });
			transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
			const timers = new ManualTimers();
			const broker = makeBroker(transport, timers, () => 1_000, ESC);
			// The first ask is mirrored: its canonical card is in the escalation channel, its mirror in the thread.
			const threadOrigin = {
				originKey: `discord/ch/${CHANNEL}/t/${GUILD_THREAD}`,
				channel: CHANNEL,
				threadTs: GUILD_THREAD,
			};
			const asked1 = broker.ask(CHANNEL, "force push main", { origin: threadOrigin });
			await untilLog(/event=approval_mirrored /);
			const asked2 = broker.ask(OWNER_DM, "delete branch x");
			await transport.waitShown(2);
			const [card1, card2] = transport.shown;
			if (card1 === undefined || card2 === undefined) throw new Error("cards not shown");
			const mirrorPost = transport.calls.find(
				(call): call is Extract<FakeDiscordCall, { method: "createMessage" }> =>
					call.method === "createMessage" && call.messageReference?.messageId === GUILD_THREAD,
			);
			if (mirrorPost === undefined) throw new Error("mirror not posted");
			const mirrorId = mirrorPost.id;
			const key1 = `${ESC}:${card1}`;
			expect(store.getApproval(key1)?.status).toBe("pending");
			expect(store.getApproval(key1)?.mirrorRef).toBe(`${CHANNEL}:${mirrorId}`);

			// The cut starts and blocks on the first card edit; the cancel lands while it is in flight.
			const cutting = broker.cancelForRestart();
			await transport.cutEntered.promise;
			broker.settleCutWaits();
			transport.cutRelease.resolve();
			// Only the first approval was cut (its canonical card; the mirror was never reached) and the second
			// was never started, so the cut reports 1, not the snapshot size 2.
			expect(await cutting).toBe(1);

			// The first approval was cut, then settled as a timeout by the cancel: its wait ends at once, its row is
			// expired, and its card ends on the timeout line, not the restart-cancelled text.
			expect(await asked1).toBe("timeout");
			expect(store.getApproval(key1)?.status).toBe("expired");
			expect(editsOf(transport, card1).some((c) => (c.content ?? "").includes(RESTART_CUT_CARD_TEXT))).toBe(true);
			expect(editsOf(transport, card1).at(-1)?.content ?? "").toContain("시간 초과");
			// The mirror was never cut: no restart-text edit on it, so it ends on the timeout line from the ask tail.
			expect(editsOf(transport, mirrorId).filter((c) => (c.content ?? "").includes(RESTART_CUT_CARD_TEXT))).toEqual([]);
			expect(editsOf(transport, mirrorId).at(-1)?.content ?? "").toContain("시간 초과");

			// The second approval was never cut: its card keeps its buttons, its row stays pending, and its wait stays
			// open instead of parking 30 minutes on a buttonless restart card.
			const key2 = `${OWNER_DM}:${card2}`;
			expect(editsOf(transport, card2).filter((c) => (c.content ?? "").includes(RESTART_CUT_CARD_TEXT))).toEqual([]);
			expect(store.getApproval(key2)?.status).toBe("pending");
			// sleep-ok: the wait is still parked; the race only bounds a failure.
			expect(await Promise.race([asked2.then(() => "settled"), Bun.sleep(100).then(() => "parked")])).toBe("parked");
			// It can still settle normally afterwards (its timer, or an owner answer).
			timers.fireAll();
			expect(await asked2).toBe("timeout");
		});
	});

	describe("a withdrawn card takes no answer, whatever the ledger says", () => {
		/** The ledger with one write that fails: the card's record, or its expiry at the cut (first try only). */
		function ledgerFailing(write: "record" | "expiry"): Store {
			let failed = false;
			return new Proxy(store, {
				get(target, property) {
					if (write === "record" && property === "createApproval")
						return () => {
							throw new Error("db down");
						};
					if (write === "expiry" && property === "decideApproval" && !failed)
						return () => {
							failed = true;
							throw new Error("db down");
						};
					const value = Reflect.get(target, property);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		}

		const click = (broker: ApprovalBroker, decision: "approve" | "deny", ts: string): boolean =>
			broker.handleAction({ actionId: approvalActionId(decision, OWNER_DM, ts), userId: OWNER });
		const pick = (broker: ApprovalBroker, ts: string): boolean =>
			broker.handleAction({ actionId: `${CHOICE_ACTION_PREFIX}:0:${OWNER_DM}:${ts}`, userId: OWNER });
		const reply = (broker: ApprovalBroker, ts: string) =>
			broker.handleCardReply({ approvalId: `${OWNER_DM}:${ts}`, ts: "9.9", text: "승인해" });
		const cutClicks = () =>
			lines.filter((line) => line.includes("event=approval_click_ignored") && line.includes("reason=restart_cut"));
		const routed = { kind: "route", originKey: origin.originKey } as const;

		for (const write of ["record", "expiry"] as const) {
			for (const input of ["approve", "deny", "reply"] as const) {
				for (const end of ["timer", "cancelled restart"] as const) {
					test(`failed ${write} write: ${input} after the cut is not taken; the wait ends by ${end}`, async () => {
						const transport = new CardTransport();
						const timers = new ManualTimers();
						const broker = makeBroker(transport, timers, undefined, undefined, ledgerFailing(write));
						const asked = broker.ask(OWNER_DM, "force push main", { origin });
						const ts = await transport.shown.promise;
						expect(await broker.cancelForRestart()).toBe(1);

						const answer = () => (input === "reply" ? reply(broker, ts) : click(broker, input, ts));
						const refused = input !== "reply" ? false : write === "record" ? undefined : routed;
						expect(answer()).toEqual(refused);
						expect(cutClicks()).toHaveLength(input === "reply" ? 0 : 1);

						if (end === "timer") timers.fireAll();
						else broker.settleCutWaits();
						expect(answer()).toEqual(refused);
						expect(await asked).toBe("timeout");
						expect(answer()).toEqual(refused);
						expect(store.getApproval(`${OWNER_DM}:${ts}`)?.status).toBe(write === "record" ? undefined : "expired");
					});
				}
			}
		}

		test("an approval refuses answers while its card is still being withdrawn, then ends as timeout on a cancel", async () => {
			const transport = new GatedCutTransport();
			const broker = makeBroker(transport, new ManualTimers(), undefined, undefined, ledgerFailing("record"));
			const asked = broker.ask(OWNER_DM, "force push main", { origin });
			await transport.waitShown(1);
			const ts = transport.shown[0] as string;
			const cutting = broker.cancelForRestart();
			await transport.cutEntered.promise;
			expect(click(broker, "approve", ts)).toBe(false);
			expect(cutClicks()).toHaveLength(1);
			broker.settleCutWaits();
			expect(click(broker, "approve", ts)).toBe(false);
			transport.cutRelease.resolve();
			await cutting;
			expect(await asked).toBe("timeout");
		});

		test("a card the cut has not reached yet still takes its answer, and so does one answered before the cut", async () => {
			const transport = new GatedCutTransport();
			const broker = makeBroker(transport, new ManualTimers(), undefined, undefined, ledgerFailing("record"));
			const answeredFirst = broker.ask(OWNER_DM, "delete branch x", { origin });
			await transport.waitShown(1);
			expect(click(broker, "approve", transport.shown[0] as string)).toBe(true);
			expect(await answeredFirst).toBe("approved");

			const first = broker.ask(OWNER_DM, "force push main", { origin });
			await transport.waitShown(2);
			const second = broker.ask(OWNER_DM, "delete branch y", { origin });
			await transport.waitShown(3);
			const cutting = broker.cancelForRestart();
			await transport.cutEntered.promise;
			expect(click(broker, "approve", transport.shown[2] as string)).toBe(true);
			expect(await second).toBe("approved");
			broker.settleCutWaits();
			transport.cutRelease.resolve();
			await cutting;
			expect(await first).toBe("timeout");
		});

		for (const cancelled of ["during", "after"] as const) {
			test(`a choice card refuses answers from the start of its withdrawal; a cancel ${cancelled} it ends the wait`, async () => {
				const transport = new GatedCutTransport();
				const broker = makeBroker(transport, new ManualTimers(), undefined, undefined, ledgerFailing("expiry"));
				const choice = await broker.choose(origin, {
					text: "❓ 어느 쪽?",
					buttons: ["왼쪽", "오른쪽"],
					fallback: "왼쪽",
				});
				await transport.waitShown(1);
				const ts = transport.shown[0] as string;
				const refusesAnswers = async (): Promise<void> => {
					expect(pick(broker, ts)).toBe(false);
					expect(reply(broker, ts)).toEqual(routed);
					expect(await broker.answerDialog(origin.originKey, "왼쪽")).toBe(false);
				};

				const cutting = broker.cancelForRestart();
				await transport.cutEntered.promise;
				await refusesAnswers();
				if (cancelled === "during") broker.settleCutWaits();
				await refusesAnswers();
				transport.cutRelease.resolve();
				expect(await cutting).toBe(1);
				if (cancelled === "after") broker.settleCutWaits();
				await refusesAnswers();
				expect(await choice.next()).toEqual({ kind: "timeout" });
			});
		}
	});
});
