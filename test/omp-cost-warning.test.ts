// AC-1 of the lane `omp-작업-세션-신호-중계`: omp's own spend warning (its cost gate's `notice`) reaches the owner
// through the turn-warning path, once per turn, and only that notice.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OriginRouter } from "../src/core/origin";
import type { InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import { costWarningText } from "../src/omp/cost-warning";
import type { OmpEvent } from "../src/omp/driver";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";

const ORIGIN = "discord/dm/200000000000000011";
/** 2026-12-13T12:00:00Z (21:00 KST). */
const T0 = Date.UTC(2026, 11, 13, 12, 0, 0);

/** What omp 19.4.11's cost gate sends (`emitNotice("warning", …, "cost-gate")`). */
const OMP_COST_MESSAGE =
	"Cost warning: this session has spent $3.10, past its $2.00 warning threshold (--warn-cost / session.warnCost).";
const costNotice = (message = OMP_COST_MESSAGE): OmpEvent => ({
	type: "notice",
	level: "warning",
	message,
	source: "cost-gate",
});

describe("costWarningText", () => {
	test("AC-1: reads omp's cost-gate notice into the owner-facing line, without its own prefix", () => {
		expect(costWarningText(costNotice())).toBe(
			"⚠️ omp 비용 경고 — this session has spent $3.10, past its $2.00 warning threshold (--warn-cost / session.warnCost).",
		);
	});

	test("AC-1: masks a secret the notice carries and keeps a message without omp's prefix whole", () => {
		expect(costWarningText(costNotice("past the threshold, token xoxb-TEST-0"))).toBe(
			"⚠️ omp 비용 경고 — past the threshold, token [REDACTED]",
		);
	});

	test("AC-1: every other notice and event is not a cost warning", () => {
		expect(costWarningText({ type: "notice", level: "warning", message: "hello", source: "mnemopi" })).toBeUndefined();
		expect(costWarningText({ type: "notice", message: "Cost warning: no source" })).toBeUndefined();
		expect(costWarningText(costNotice("   "))).toBeUndefined();
		expect(costWarningText({ type: "notice", message: 42, source: "cost-gate" })).toBeUndefined();
		expect(costWarningText({ type: "message_end", message: { role: "assistant" } })).toBeUndefined();
	});
});

describe("omp cost warning through the mailbox", () => {
	let dir: string;
	let clock: FakeClock;
	let store: Store;
	let router: OriginRouter;
	let drivers: FakeOmpDriver[];
	let warnings: Array<{ originKey: string; threadRef: string; text: string; kind: "cost" | "model" }>;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-cost-warning-"));
		clock = new FakeClock(T0);
		store = openStore({ timezone: "Asia/Seoul", path: join(dir, "jabbu.db"), clock, redact });
		drivers = [];
		warnings = [];
		router = buildRouter();
	});

	afterEach(async () => {
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function buildRouter(events: readonly OmpEvent[] = []): OriginRouter {
		const sessionStore = new FakeSessionStore();
		return new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			log: createLogger({ sink: () => {}, clock, redact }),
			sessionsRoot: join(dir, "sessions"),
			statusProvider: () => "status: ok",
			onTurnWarning: (info) => warnings.push(info),
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessionStore, events });
				drivers.push(driver);
				return driver;
			},
		});
	}

	let counter = 0;
	function msg(text: string): InboundRecord {
		const id = `m${++counter}`;
		return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: id };
	}

	/** Runs one turn to its final (the fake emits its `events` inside it) and settles the mailbox after it. */
	async function runTurn(text: string): Promise<string> {
		const row = msg(text);
		await router.route(row);
		const driver = drivers.at(-1);
		if (driver === undefined) throw new Error("the mailbox started no driver");
		const settled = Promise.withResolvers<void>();
		const off = driver.onFinal(() => {
			off();
			settled.resolve();
		});
		await settled.promise;
		await router.mailbox(ORIGIN).sweepIdle();
		return row.threadRef;
	}

	test("AC-1: a cost-gate notice is relayed to the turn's thread as a cost warning", async () => {
		router = buildRouter([costNotice()]);
		const threadRef = await runTurn("한 턴");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.kind).toBe("cost");
		expect(warnings[0]?.originKey).toBe(ORIGIN);
		expect(warnings[0]?.threadRef).toBe(threadRef);
		expect(warnings[0]?.text).toBe(`⚠️ omp 비용 경고 — ${OMP_COST_MESSAGE.replace("Cost warning: ", "")}`);
	});

	test("AC-1: the same warning twice in one turn is relayed once; a new turn may warn again", async () => {
		router = buildRouter([costNotice(), costNotice()]);
		await runTurn("첫 턴");
		expect(warnings).toHaveLength(1);
		const second = await runTurn("둘째 턴");
		expect(warnings).toHaveLength(2);
		expect(warnings[1]?.threadRef).toBe(second);
	});

	test("AC-1: another notice (a memory recall skip) is not relayed as a cost warning", async () => {
		router = buildRouter([
			{ type: "notice", level: "warning", message: "Automatic memory recall skipped", source: "mnemopi" },
		]);
		await runTurn("다른 알림");
		expect(warnings).toHaveLength(0);
	});
});
