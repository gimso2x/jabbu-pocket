import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordChannel } from "../src/discord/channel";
import type { DiscordTransport } from "../src/discord/transport";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import {
	ApprovalBroker,
	type ApprovalStore,
	type ApprovalTimers,
	approvalActionId,
	CHOICE_ACTION_PREFIX,
} from "../src/safety/approval";
import { openStore, type Store } from "../src/store/db";
import { ManualTimers } from "./helpers/approval-timers";
import { CHANNEL, makeHome, OWNER, OWNER_DM, type TestHome } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { FakeDiscordTransport } from "./helpers/discord-fake-transport";
import { makeRepo } from "./helpers/git-fixtures";
import { type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";

// T-20261122-06: an owner answer carries the platform's answer id.
// The same id again changes nothing, another value on a card the owner already settled is an `answer_conflict`, and
// the ledger (not memory) decides, so a restart does not change the verdict.
describe("answer-idempotency", () => {
	let dir: string;
	let store: Store;
	let logs: string[];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-answer-idempotency-"));
		logs = [];
		store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock: { now: () => 1_000 }, redact });
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	/** A fake Discord whose first card's id is known once its buttons are up. */
	class CardTransport extends FakeDiscordTransport {
		readonly shown = Promise.withResolvers<string>();
		override async editMessage(args: Parameters<FakeDiscordTransport["editMessage"]>[0]): Promise<void> {
			await super.editMessage(args);
			if (args.components !== undefined && args.components.length > 0) this.shown.resolve(args.messageId);
		}
		/** Resolves with the text of the conflict notice ("이미 … 처리됨") once it is posted. */
		readonly noticed = Promise.withResolvers<string>();
		override async createMessage(args: Parameters<FakeDiscordTransport["createMessage"]>[0]): Promise<{ id: string }> {
			const posted = await super.createMessage(args);
			if (args.content?.startsWith("이미 ") === true) this.noticed.resolve(args.content);
			return posted;
		}
	}

	function makeBroker(transport: DiscordTransport, timers: ApprovalTimers): ApprovalBroker {
		return new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
			ownerUserId: OWNER,
			log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact }),
			store: store as unknown as ApprovalStore,
			clock: { now: () => 1_000 },
			timers,
		});
	}

	const click = (broker: ApprovalBroker, decision: "approve" | "deny", ts: string, answerId?: string): boolean =>
		broker.handleAction({ actionId: approvalActionId(decision, OWNER_DM, ts), userId: OWNER, answerId });

	type AnswerRow = { answer_id: string; value: string; verdict: string };

	const answerRows = (): AnswerRow[] => {
		const db = new Database(join(dir, "jabbu.db"), { readonly: true });
		try {
			return db
				.query("SELECT answer_id, value, verdict FROM card_answers ORDER BY created_at, rowid")
				.all() as AnswerRow[];
		} finally {
			db.close();
		}
	};

	const conflictsLogged = (): number => logs.filter((line) => line.includes("answer_conflict")).length;

	describe("answer idempotency", () => {
		test("AC-3: the same answer id again changes nothing; the first answer stands", async () => {
			const transport = new CardTransport();
			const broker = makeBroker(transport, new ManualTimers());
			const done = broker.request(OWNER_DM, "git push");
			const ts = await transport.shown.promise;
			expect(click(broker, "approve", ts, "i-1")).toBe(true);
			expect(await done).toBe("approved");
			expect(click(broker, "approve", ts, "i-1")).toBe(true);
			expect(click(broker, "approve", ts, "i-2")).toBe(true);
			expect(store.getApproval(`${OWNER_DM}:${ts}`)?.status).toBe("approved");
			expect(answerRows()).toEqual([{ answer_id: "i-1", value: "approved", verdict: "accepted" }]);
			expect(conflictsLogged()).toBe(0);
		});

		test("AC-3: another value on a settled card is an answer_conflict that changes nothing and says so", async () => {
			const transport = new CardTransport();
			const broker = makeBroker(transport, new ManualTimers());
			const done = broker.request(OWNER_DM, "git push");
			const ts = await transport.shown.promise;
			click(broker, "approve", ts, "i-1");
			expect(await done).toBe("approved");
			expect(click(broker, "deny", ts, "i-3")).toBe(true);
			expect(store.getApproval(`${OWNER_DM}:${ts}`)?.status).toBe("approved");
			expect(answerRows()).toEqual([
				{ answer_id: "i-1", value: "approved", verdict: "accepted" },
				{ answer_id: "i-3", value: "denied", verdict: "conflict" },
			]);
			expect(conflictsLogged()).toBe(1);
			expect(await transport.noticed.promise).toContain("이미 승인으로 처리됨");
			// The same conflicting click redelivered is a duplicate of the refused one: no second event.
			expect(click(broker, "deny", ts, "i-3")).toBe(true);
			expect(conflictsLogged()).toBe(1);
		});

		test("AC-3: after a restart the ledger gives the same verdicts", async () => {
			const transport = new CardTransport();
			const first = makeBroker(transport, new ManualTimers());
			const done = first.request(OWNER_DM, "git push");
			const ts = await transport.shown.promise;
			click(first, "deny", ts, "i-1");
			expect(await done).toBe("denied");
			// New process: a new broker over the same database file has no pending card in memory.
			const reopened = openStore({
				timezone: "Asia/Seoul",
				path: join(dir, "jabbu.db"),
				clock: { now: () => 2_000 },
				redact,
			});
			const second = new ApprovalBroker({
				timezone: "Asia/Seoul",
				channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
				ownerUserId: OWNER,
				log: createLogger({ sink: (line) => logs.push(line), clock: { now: () => 0 }, redact }),
				store: reopened as unknown as ApprovalStore,
				clock: { now: () => 2_000 },
				timers: new ManualTimers(),
			});
			expect(click(second, "deny", ts, "i-1")).toBe(true);
			expect(click(second, "deny", ts, "i-9")).toBe(true);
			expect(conflictsLogged()).toBe(0);
			expect(click(second, "approve", ts, "i-10")).toBe(true);
			expect(conflictsLogged()).toBe(1);
			expect(reopened.getApproval(`${OWNER_DM}:${ts}`)?.status).toBe("denied");
			reopened.close();
		});

		test("AC-3: a card that timed out was not settled by the owner: a late click is no conflict", async () => {
			const transport = new CardTransport();
			const timers = new ManualTimers();
			const broker = makeBroker(transport, timers);
			const done = broker.request(OWNER_DM, "git push");
			const ts = await transport.shown.promise;
			timers.fireAll();
			expect(await done).toBe("timeout");
			expect(click(broker, "approve", ts, "i-late")).toBe(false);
			expect(answerRows()).toEqual([]);
			expect(conflictsLogged()).toBe(0);
		});

		test("AC-3: a click without an answer id is judged by the card alone, as before", async () => {
			const transport = new CardTransport();
			const broker = makeBroker(transport, new ManualTimers());
			const done = broker.request(OWNER_DM, "git push");
			const ts = await transport.shown.promise;
			expect(click(broker, "approve", ts)).toBe(true);
			expect(await done).toBe("approved");
			expect(click(broker, "deny", ts)).toBe(false);
			expect(answerRows()).toEqual([]);
		});

		test("AC-3: a choice card takes a redelivered click once; after the owner's pick another button is a conflict", async () => {
			const transport = new CardTransport();
			const broker = makeBroker(transport, new ManualTimers());
			const origin = { originKey: `discord/dm/${OWNER_DM}`, channel: OWNER_DM };
			const handle = await broker.choose(origin, { text: "❓ 어느 쪽?", buttons: ["A", "B"], fallback: "A" });
			const ts = await transport.shown.promise;
			const choiceClick = (index: number, answerId: string): boolean =>
				broker.handleAction({
					actionId: `${CHOICE_ACTION_PREFIX}:${index}:${OWNER_DM}:${ts}`,
					userId: OWNER,
					answerId,
				});
			expect(choiceClick(0, "c-1")).toBe(true);
			expect(choiceClick(0, "c-1")).toBe(true);
			expect(await handle.next()).toEqual({ kind: "choice", index: 0 });
			await handle.close("A로 처리", "A");
			expect(store.getApproval(`${OWNER_DM}:${ts}`)?.status).toBe("replied");
			expect(choiceClick(1, "c-2")).toBe(true);
			expect(conflictsLogged()).toBe(1);
			expect(answerRows()).toEqual([
				{ answer_id: "c-1", value: "choice:0", verdict: "accepted" },
				{ answer_id: "c-2", value: "choice:1", verdict: "conflict" },
			]);
		});
	});
});

// T-20261122-06: a reversible lane question with a recommendation
// goes ahead on it once after `OWNER_SILENCE_MINUTES`; anything else keeps waiting.
describe("owner-silence-fallback", () => {
	const MINUTE = 60_000;
	const SILENCE = "오너 무응답";

	let home: TestHome;
	let repos: string[];

	beforeEach(() => {
		home = makeHome("jabbu-owner-silence-");
		repos = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	/** The silence prompts the lane's omp child received (as a prompt or a steer, whichever the mailbox chose). */
	const silencePrompts = (h: LaneHarness, originKey: string): string[] =>
		(h.drivers.get(originKey)?.calls ?? []).filter((call) => call.includes(SILENCE));

	const silenceEvents = (h: LaneHarness, name: string): number =>
		h.store.getLane(name)?.history.filter((entry) => entry.event === "owner_silence_fallback").length ?? 0;

	async function askedLane(h: LaneHarness, ask: { reversible?: boolean; recommend?: string }) {
		const lane = await h.manager.start({ title: "silence", cwd: makeRepo(repos), channel: CHANNEL });
		await h.settle();
		await h.manager.progress(lane.originKey, "A로 할까요 B로 할까요?", { needsOwner: true, ...ask });
		return lane;
	}

	describe("lane owner silence fallback", () => {
		test("AC-1: a reversible question with a recommendation goes ahead once after the window, never before", async () => {
			const h = laneHarness(home.dir, { ownerSilenceMinutes: () => 30 });
			const lane = await askedLane(h, { reversible: true, recommend: "A로 진행" });
			h.advance(30 * MINUTE - 1);
			await h.manager.tick();
			await h.settle();
			expect(silencePrompts(h, lane.originKey)).toEqual([]);
			h.advance(1);
			await h.manager.tick();
			await h.settle();
			const [sent] = silencePrompts(h, lane.originKey);
			expect(sent).toContain(
				"[오너 무응답 30분] 추천안(A로 진행)으로 범위를 좁혀 진행. 보고에 무응답 진행이라고 적을 것",
			);
			expect(h.transport.posts().some((post) => JSON.stringify(post).includes("추천안(A로 진행)으로 진행합니다"))).toBe(
				true,
			);
			for (let n = 0; n < 3; n += 1) {
				h.advance(60 * MINUTE);
				await h.manager.tick();
				await h.settle();
			}
			expect(silencePrompts(h, lane.originKey)).toHaveLength(1);
			expect(silenceEvents(h, lane.name)).toBe(1);
			h.close();
		});

		test("AC-1: a restart keeps the deadline and the once-only mark", async () => {
			const first = laneHarness(home.dir, { ownerSilenceMinutes: () => 30 });
			const lane = await askedLane(first, { reversible: true, recommend: "A로 진행" });
			first.close();
			// The daemon was down past the deadline: the first tick of the next process meets it.
			const second = laneHarness(home.dir, { ownerSilenceMinutes: () => 30 });
			second.advance(45 * MINUTE);
			await second.manager.tick();
			await second.settle();
			expect(silencePrompts(second, lane.originKey)).toHaveLength(1);
			second.close();
			const third = laneHarness(home.dir, { ownerSilenceMinutes: () => 30 });
			third.advance(120 * MINUTE);
			await third.manager.tick();
			await third.settle();
			expect(silencePrompts(third, lane.originKey)).toEqual([]);
			expect(silenceEvents(third, lane.name)).toBe(1);
			third.close();
		});

		test("AC-1: without reversible or without a recommendation the question keeps waiting", async () => {
			const h = laneHarness(home.dir, { ownerSilenceMinutes: () => 30 });
			const lanes = [
				await askedLane(h, {}),
				await askedLane(h, { recommend: "A로 진행" }),
				await askedLane(h, { reversible: true }),
			];
			for (const lane of lanes) expect(h.store.getLane(lane.name)?.meta.ownerQuestion).toBeUndefined();
			h.advance(600 * MINUTE);
			await h.manager.tick();
			await h.settle();
			for (const lane of lanes) {
				expect(silencePrompts(h, lane.originKey)).toEqual([]);
				expect(silenceEvents(h, lane.name)).toBe(0);
			}
			h.close();
		});

		test("AC-1: 0 minutes turns the fallback off", async () => {
			const h = laneHarness(home.dir, { ownerSilenceMinutes: () => 0 });
			const lane = await askedLane(h, { reversible: true, recommend: "A로 진행" });
			h.advance(600 * MINUTE);
			await h.manager.tick();
			await h.settle();
			expect(silencePrompts(h, lane.originKey)).toEqual([]);
			h.close();
		});

		test("AC-1: the owner's word before the deadline answers the question; after it the word still reaches the lane", async () => {
			const h = laneHarness(home.dir, { ownerSilenceMinutes: () => 30 });
			const answered = await askedLane(h, { reversible: true, recommend: "A로 진행" });
			const late = await askedLane(h, { reversible: true, recommend: "B로 진행" });
			h.advance(10 * MINUTE);
			const answeredRow = h.store.getLane(answered.name);
			if (answeredRow === undefined) throw new Error("lane missing");
			h.manager.onOwnerMessage(answeredRow, "B로 해");
			expect(h.store.getLane(answered.name)?.meta.ownerQuestion).toBeUndefined();
			h.advance(30 * MINUTE);
			await h.manager.tick();
			await h.settle();
			expect(silencePrompts(h, answered.originKey)).toEqual([]);
			expect(silencePrompts(h, late.originKey)).toHaveLength(1);

			// After the fallback the owner's text is delivered to the lane as before.
			await h.route({
				platformMessageId: "owner-after-silence",
				originKey: late.originKey,
				ownerVerified: true,
				text: "역시 C로 해줘",
				threadRef: late.threadRef,
			});
			await h.settle();
			expect((h.drivers.get(late.originKey)?.calls ?? []).some((call) => call.includes("역시 C로 해줘"))).toBe(true);
			h.close();
		});

		test("AC-1: a paused lane waits for the owner's resume instead of taking the recommendation", async () => {
			const h = laneHarness(home.dir, { ownerSilenceMinutes: () => 30 });
			const lane = await askedLane(h, { reversible: true, recommend: "A로 진행" });
			await h.manager.pause(lane.name, "owner-message");
			h.advance(60 * MINUTE);
			await h.manager.tick();
			await h.settle();
			expect(silenceEvents(h, lane.name)).toBe(0);
			h.close();
		});
		test("qa-z #47: the time held by 멈춰 is not silence — the window starts again at 계속", async () => {
			const h = laneHarness(home.dir, { ownerSilenceMinutes: () => 30 });
			const lane = await askedLane(h, { reversible: true, recommend: "A로 진행" });
			await h.manager.pause(lane.name, "owner-message");
			h.advance(60 * MINUTE);
			await h.manager.resume(lane.name, "owner-message");
			await h.manager.tick();
			await h.settle();
			expect(silenceEvents(h, lane.name)).toBe(0);
			h.advance(30 * MINUTE);
			await h.manager.tick();
			await h.settle();
			expect(silenceEvents(h, lane.name)).toBe(1);
			h.close();
		});

		test("qa-z #49: a fallback prompt the lane never received is not announced as going ahead", async () => {
			const h = laneHarness(home.dir, {
				ownerSilenceMinutes: () => 30,
				routeFails: (record) => record.text.includes(SILENCE),
			});
			const lane = await askedLane(h, { reversible: true, recommend: "A로 진행" });
			h.advance(30 * MINUTE);
			await h.manager.tick();
			await h.settle();
			expect(silenceEvents(h, lane.name)).toBe(1);
			expect(h.transport.posts().some((post) => JSON.stringify(post).includes("추천안(A로 진행)으로 진행합니다"))).toBe(
				false,
			);
			expect(h.transport.posts().some((post) => JSON.stringify(post).includes("전달하지 못했습니다"))).toBe(true);
			expect(
				h.transport.posts().some((post) => JSON.stringify(post).includes("이 스레드에 답하면 이어서 진행합니다")),
			).toBe(true);
			h.close();
		});

		test("qa-z #100: an answer that lands while the tick is on an earlier lane stops the fallback of the answered one", async () => {
			let answer: (() => void) | undefined;
			const h = laneHarness(home.dir, {
				ownerSilenceMinutes: () => {
					answer?.();
					answer = undefined;
					return 30;
				},
			});
			const first = await h.manager.start({ title: "first", cwd: makeRepo(repos), channel: CHANNEL });
			await h.settle();
			const asked = await askedLane(h, { reversible: true, recommend: "B로 진행" });
			expect(h.store.listLanes()[0]?.name).toBe(first.name);
			h.advance(30 * MINUTE);
			// The owner answers the second lane after the tick took its snapshot, while it handles the first lane.
			answer = () => {
				const row = h.store.getLane(asked.name);
				if (row === undefined) throw new Error("lane missing");
				h.manager.onOwnerMessage(row, "A로 해");
			};
			await h.manager.tick();
			await h.settle();
			expect(silencePrompts(h, asked.originKey)).toEqual([]);
			expect(silenceEvents(h, asked.name)).toBe(0);
			h.close();
		});
	});
});
