import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OriginRouter, openBotStore } from "../src/core/origin";
import type { InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import { OmpDriverError } from "../src/omp/driver";
import { redact } from "../src/redact";
import { injectTargetLine } from "../src/safety/inject-target";
import type { InboundState, Store } from "../src/store/db";
import { assertInboundTransition, INBOUND_TRANSITIONS, StoreError } from "../src/store/transitions";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

describe("inbound-sending", () => {
	const STATES: InboundState[] = [
		"pending",
		"sending",
		"dispatched",
		"answered",
		"failed_notified",
		"discarded",
		"uncertain",
	];

	let dir: string;
	let store: Store;
	let counter = 0;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-sending-"));
		store = openBotStore(join(dir, "jabbu.db"), { now: () => 1_000_000 });
		store.ensureOrigin("o1", join(dir, "s1"));
		store.ensureOrigin("o2", join(dir, "s2"));
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function row(originKey = "o1"): string {
		const id = `m${++counter}`;
		store.recordInbound({ originKey, platformMessageId: id, textRef: `text ${id}` });
		return id;
	}

	function sending(originKey = "o1"): string {
		const id = row(originKey);
		store.claimSending(id, `cursor-${id}`);
		return id;
	}

	const invalid = (fn: () => unknown) => expect(fn).toThrow(StoreError);

	describe("inbound transitions with sending", () => {
		test("pending -> sending -> dispatched | uncertain | pending; every other move into or out of sending is refused", () => {
			expect([...INBOUND_TRANSITIONS.sending].sort()).toEqual(["dispatched", "pending", "uncertain"]);
			for (const from of STATES) {
				for (const to of STATES) {
					const allowed = INBOUND_TRANSITIONS[from].includes(to);
					if (from === "sending") expect(allowed).toBe(["dispatched", "uncertain", "pending"].includes(to));
					else if (to === "sending") expect(allowed).toBe(from === "pending");
					if (allowed) assertInboundTransition(from, to);
					else invalid(() => assertInboundTransition(from, to));
				}
			}
		});

		test("a claim takes a row only while it is pending: undefined means another writer went first", () => {
			const steered = row();
			expect(store.claimSending(steered, "leaf-3")).toMatchObject({ state: "sending", entryCursor: "leaf-3" });
			expect(store.claimSending(steered, "leaf-4")).toBeUndefined();
			expect(store.getInbound(steered)).toMatchObject({ state: "sending", entryCursor: "leaf-3" });
			const dispatched = row();
			store.markDispatched(dispatched, { opRef: "op", entryCursor: null });
			expect(store.claimSending(dispatched, "leaf-5")).toBeUndefined();
			const parked = row();
			store.markUncertain(parked, "steer_threw");
			expect(store.claimSending(parked, "leaf-6")).toBeUndefined();
			expect(store.getInbound(parked)).toMatchObject({ state: "uncertain", entryCursor: null });
			const command = row();
			expect(store.claimDispatched(command, { opRef: "status:1", entryCursor: null })).toMatchObject({
				state: "dispatched",
				opRef: "status:1",
			});
			expect(store.claimDispatched(command, { opRef: "status:2", entryCursor: null })).toBeUndefined();
			expect(store.getInbound(command)?.opRef).toBe("status:1");
		});

		test("a sending row ends as dispatched, uncertain or pending", () => {
			const sent = sending();
			expect(store.markDispatched(sent, { opRef: "op-1", entryCursor: "c" })).toMatchObject({ state: "dispatched" });
			const timedOut = sending();
			expect(store.markUncertain(timedOut, "prompt_timeout")).toMatchObject({
				state: "uncertain",
				uncertainReason: "prompt_timeout",
			});
			const unsent = sending();
			expect(store.releaseSending(unsent).state).toBe("pending");
		});

		test("a sending row cannot be discarded or retried as uncertain; release needs sending", () => {
			const id = sending();
			invalid(() => store.discard(id));
			invalid(() => store.retryUncertain(id));
			expect(store.getInbound(id)?.state).toBe("sending");
			invalid(() => store.releaseSending(row()));
			const parked = row();
			store.markUncertain(parked, "steer_threw");
			invalid(() => store.releaseSending(parked));
			expect(store.retryUncertain(parked).state).toBe("pending");
			const confirmed = row();
			store.markUncertain(confirmed, "prompt_timeout");
			expect(INBOUND_TRANSITIONS.uncertain).toContain("dispatched");
			expect(() => assertInboundTransition("uncertain", "dispatched")).not.toThrow();
			expect(store.markDispatched(confirmed, { opRef: `row:${confirmed}`, entryCursor: "c" }).state).toBe("dispatched");
		});

		test("parkSending parks one origin's sending rows (or all) as send_interrupted and leaves the rest", () => {
			const a = sending("o1");
			const b = sending("o2");
			const waiting = row("o1");
			expect(store.parkSending("o1").map((parked) => parked.platformMessageId)).toEqual([a]);
			expect(store.getInbound(a)).toMatchObject({ state: "uncertain", uncertainReason: "send_interrupted" });
			expect(store.getInbound(b)?.state).toBe("sending");
			expect(store.getInbound(waiting)?.state).toBe("pending");
			expect(store.parkSending().map((parked) => parked.platformMessageId)).toEqual([b]);
			expect(store.parkSending()).toEqual([]);
		});

		test("counts: a sending row counts as dispatched (running)", () => {
			sending();
			const dispatched = row();
			store.markDispatched(dispatched, { opRef: "op", entryCursor: null });
			row();
			expect(store.countInboundByState()).toEqual({ dispatched: 2, pending: 1 });
		});
	});
});

describe("inbound-uncertain", () => {
	const ORIGIN = "discord/dm/200000000000000001";

	/** A child whose first steer throws after (maybe) reading it: the mailbox cannot tell, so the row is uncertain. */
	class FlakySteerDriver extends FakeOmpDriver {
		failSteers = 1;
		override async steer(text: string): Promise<void> {
			if (this.failSteers > 0) {
				this.failSteers--;
				throw new OmpDriverError("rpc_error", "connection reset");
			}
			return super.steer(text);
		}
	}

	let dir: string;
	let store: Store;
	let router: OriginRouter;
	let driver: FlakySteerDriver;
	let logs: string[];
	let counter = 0;
	const clock = { now: () => 1_000_000 };

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-uncertain-"));
		store = openBotStore(join(dir, "jabbu.db"), clock);
		const sessionStore = new FakeSessionStore();
		logs = [];
		router = new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			statusProvider: () => "status",
			driverFactory: (_origin, sessionDir) => {
				driver = new FlakySteerDriver({ holdTurns: true, sessionDir, store: sessionStore });
				return driver;
			},
		});
	});

	afterEach(async () => {
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function msg(text: string): InboundRecord {
		const id = `m${++counter}`;
		return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: `t-${id}` };
	}

	async function send(text: string): Promise<string> {
		const record = msg(text);
		await router.route(record);
		return store
			.listDeliveries({ originKey: ORIGIN })
			.filter((d) => d.threadRef === record.threadRef)
			.map((d) => d.body)
			.join("\n");
	}

	/** A running turn plus one steered row that came back uncertain. */
	async function parked(): Promise<InboundRecord> {
		await router.route(msg("긴 작업"));
		const row = msg("이미 읽었을지 모르는 지시");
		await router.route(row);
		expect(store.getInbound(row.platformMessageId)?.state).toBe("uncertain");
		return row;
	}

	describe("/queue with uncertain rows", () => {
		test("lists them in their own section, numbered after the waiting rows, with the reason", async () => {
			await router.route(msg("긴 작업"));
			await router.route(msg("/followup-jabbu 다음 일"));
			await router.route(msg("이미 읽었을지 모르는 지시"));
			const queue = await send("/queue-jabbu");
			expect(queue).toContain("1. [다음 작업] 다음 일");
			expect(queue).toContain("⚠ 전달 불확실");
			expect(queue).toContain("2. [끼워넣기 전송 오류 · 불확실] 이미 읽었을지 모르는 지시");
			expect(queue).toContain("close <번호>");
			expect(queue).toContain("retry <번호>");
		});

		test("an empty queue still shows the uncertain section", async () => {
			await parked();
			const queue = await send("!queue");
			expect(queue).toContain("대기열 비어 있음");
			expect(queue).toContain("1. [끼워넣기 전송 오류 · 불확실] 이미 읽었을지 모르는 지시");
		});

		test("drop refuses an uncertain number and points to close/retry; the row stays", async () => {
			const row = await parked();
			const reply = await send("!queue drop 1");
			expect(reply).toContain("전달 불확실 항목");
			expect(reply).toContain("close 1");
			expect(store.getInbound(row.platformMessageId)?.state).toBe("uncertain");
		});

		test("close discards without replaying and links the row to the command op", async () => {
			const row = await parked();
			const command = msg("!queue close 1");
			await router.route(command);
			const closed = store.getInbound(row.platformMessageId);
			expect(closed?.state).toBe("discarded");
			expect(closed?.opRef).toBe(`queue:${command.platformMessageId}`);
			expect(driver.calls.filter((c) => c.startsWith("steer:") || c.startsWith("prompt:"))).toEqual([
				`prompt:${injectTargetLine(ORIGIN, "긴 작업")}\n\n[현재 요청]\n긴 작업`,
			]);
			expect(await send("!queue")).not.toContain("전달 불확실");
		});

		test("retry makes the row pending and sends it once more, with a double-answer warning", async () => {
			const row = await parked();
			const reply = await send("!queue retry 1");
			expect(reply).toContain("두 번 나올 수 있습니다");
			expect(store.getInbound(row.platformMessageId)?.state).toBe("dispatched");
			expect(driver.calls.filter((c) => c.startsWith("steer:"))).toEqual([
				`steer:${injectTargetLine(ORIGIN, "이미 읽었을지 모르는 지시")}\n\n[현재 요청]\n이미 읽었을지 모르는 지시`,
			]);
		});

		test("parking posts exactly one owner notice in the row's thread, naming it and the retry/close path", async () => {
			const row = await parked();
			const notices = store
				.listDeliveries({ originKey: ORIGIN })
				.filter((d) => d.threadRef === row.threadRef)
				.map((d) => d.body);
			expect(notices).toHaveLength(1);
			expect(notices[0]).toContain("전달 불확실");
			expect(notices[0]).toContain("이미 읽었을지 모르는 지시");
			expect(notices[0]).toContain("!queue");
			expect(notices[0]).toContain("retry");
			expect(notices[0]).toContain("close");
			expect(notices[0]).toContain("두 번 나올 수 있습니다");
			// A retry still works from the notice state, and posts no second notice.
			const reply = await send("!queue retry 1");
			expect(reply).toContain("두 번 나올 수 있습니다");
			expect(store.listDeliveries({ originKey: ORIGIN }).filter((d) => d.threadRef === row.threadRef)).toHaveLength(1);
		});

		test("close and retry with an unknown or waiting-row number change nothing", async () => {
			const row = await parked();
			expect(await send("!queue close 7")).toContain("전달 불확실 7번이 없습니다");
			expect(await send("!queue retry 0")).toContain("전달 불확실 0번이 없습니다");
			expect(store.getInbound(row.platformMessageId)?.state).toBe("uncertain");
		});

		test("a failing notice write is isolated: the row still parks uncertain and logs both warnings", async () => {
			await router.route(msg("긴 작업"));
			const origRecordAnswer = store.recordAnswer.bind(store);
			store.recordAnswer = (input) => {
				if (input.opRef.startsWith("uncertain:")) throw new Error("notice disk full");
				return origRecordAnswer(input);
			};
			const row = msg("알림 쓰기 실패 건");
			await router.route(row);
			expect(store.getInbound(row.platformMessageId)).toMatchObject({
				state: "uncertain",
				uncertainReason: "steer_threw",
			});
			expect(logs.some((line) => line.includes("event=uncertain_notice_failed"))).toBe(true);
			expect(logs.some((line) => line.includes("event=inbound_uncertain"))).toBe(true);
			expect(await send("!queue")).toContain("1. [끼워넣기 전송 오류 · 불확실] 알림 쓰기 실패 건");
		});
	});
});
