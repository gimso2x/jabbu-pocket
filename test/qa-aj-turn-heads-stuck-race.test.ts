import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OriginMailbox, type StuckLoopInfo } from "../src/core/mailbox";
import type { MailboxDeps } from "../src/core/mailbox-types";
import { openBotStore, sessionDirFor } from "../src/core/origin";
import type { InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import type { OmpEvent, OmpFinal } from "../src/omp/driver";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { type CommittedTurn, flushDeadTurnHeads, type GitOutcome, type GitRunner } from "../src/turn/turn-heads";
import { FakeClock } from "./helpers/fake-clock";
import { type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";
import { ListeningDriver } from "./helpers/listening-driver";
import { within } from "./helpers/within";

const ORIGIN = "discord/dm/200000000000000031";
const REPO_A = "/r/a";
const REPO_B = "/r/b";

/** A listening child whose final the test can send and whose `abort()` waits until the test lets it return. */
class RaceDriver extends ListeningDriver {
	readonly #finals = new Set<(final: OmpFinal) => void>();
	readonly abortEntered = Promise.withResolvers<void>();
	abortGate: PromiseWithResolvers<void> | undefined;

	override onFinal(listener: (final: OmpFinal) => void): () => void {
		this.#finals.add(listener);
		const off = super.onFinal(listener);
		return () => {
			this.#finals.delete(listener);
			off();
		};
	}

	/** Test control: the child reports `final` now, through every subscriber. */
	emitFinal(final: OmpFinal): void {
		for (const listener of this.#finals) listener(final);
	}

	override async abort(): Promise<void> {
		if (this.abortGate === undefined) return super.abort();
		this.calls.push("abort");
		this.abortEntered.resolve();
		await this.abortGate.promise;
	}
}

let dir: string;
let clock: FakeClock;
let store: Store;
let lines: string[];
let sessionStore: FakeSessionStore;
let mailboxes: OriginMailbox[];
let counter = 0;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-turn-heads-race-"));
	clock = new FakeClock();
	store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
	lines = [];
	sessionStore = new FakeSessionStore();
	mailboxes = [];
});

afterEach(async () => {
	for (const mailbox of mailboxes) await mailbox.close();
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

const logger = () => createLogger({ sink: (line) => lines.push(line), clock, redact });

function openMailbox(deps: Pick<MailboxDeps, "driverFactory"> & Partial<MailboxDeps>): OriginMailbox {
	const mailbox = new OriginMailbox({
		timezone: "Asia/Seoul",
		originKey: ORIGIN,
		store,
		clock,
		log: logger(),
		statusProvider: () => "status: ok",
		sessionDirFor: (key, epoch) => sessionDirFor(join(dir, "sessions"), key, epoch),
		...deps,
	});
	mailboxes.push(mailbox);
	return mailbox;
}

function row(text: string): InboundRecord {
	const id = `qa-aj-${++counter}`;
	return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: id };
}

/** `rev-parse HEAD` answers `heads[repo]`; a repo in `failing` exits non-zero. */
function scriptedGit(heads: Record<string, string>, failing: Set<string>): GitRunner {
	return async (repo): Promise<GitOutcome> =>
		failing.has(repo)
			? { code: 128, stdout: "", stderr: "fatal: not a git repository" }
			: { code: 0, stdout: `${heads[repo] ?? ""}\n`, stderr: "" };
}

describe("qa-aj #284: a partly failed HEAD re-capture keeps the failed repository's cursor", () => {
	const cursorKey = (opRef: string) => `wiki-turn-heads:${opRef}`;

	test("flushDeadTurnHeads records the readable repo, keeps only the failed one, and the retry records just that one", async () => {
		const opRef = "op-partial";
		store.setCursor(
			cursorKey(opRef),
			JSON.stringify([
				[REPO_A, "a1"],
				[REPO_B, "b1"],
			]),
		);
		const heads = { [REPO_A]: "a2", [REPO_B]: "b2" };
		const failing = new Set([REPO_B]);
		const recorded: CommittedTurn[] = [];
		const deps = {
			store,
			headRunner: scriptedGit(heads, failing),
			log: logger(),
			now: clock.now,
			recordDeadTurnHeads: async (turn: CommittedTurn) => {
				recorded.push(turn);
			},
		};
		await flushDeadTurnHeads(deps, ORIGIN, opRef, "t1", { endedAt: 5 });
		expect(recorded).toHaveLength(1);
		expect(recorded[0]?.rows).toEqual([{ repo: REPO_A, headBefore: "a1", headAfter: "a2", endedAt: 5 }]);
		expect(JSON.parse(store.getCursor(cursorKey(opRef)) ?? "null")).toEqual([[REPO_B, "b1"]]);
		expect(lines.some((line) => line.includes("turn_head_capture_partial"))).toBe(true);

		failing.clear();
		await flushDeadTurnHeads(deps, ORIGIN, opRef, "t1", { endedAt: 6 });
		expect(recorded).toHaveLength(2);
		expect(recorded[1]?.rows).toEqual([{ repo: REPO_B, headBefore: "b1", headAfter: "b2", endedAt: 6 }]);
		expect(store.getCursor(cursorKey(opRef))).toBeUndefined();
	});

	test("a live turn whose re-capture lost one repo records the other and leaves only the lost before-HEAD in the cursor", async () => {
		const heads: Record<string, string> = { [REPO_A]: "a1", [REPO_B]: "b1" };
		const failing = new Set<string>();
		const committed: Array<{ opRef: string; rows: readonly unknown[] }> = [];
		const mailbox = openMailbox({
			driverFactory: (_origin, sessionDir) =>
				new RaceDriver({
					sessionDir,
					store: sessionStore,
					respond: () => {
						heads[REPO_A] = "a2";
						heads[REPO_B] = "b2";
						failing.add(REPO_B); // the turn's final re-capture cannot read B
						return "커밋했습니다";
					},
				} satisfies FakeOmpDriverOptions),
			turnHeads: {
				headRepos: () => [REPO_A, REPO_B],
				run: scriptedGit(heads, failing),
				onTurnEnded: async (turn) => {
					committed.push({ opRef: turn.opRef, rows: turn.rows });
				},
			},
		});
		const inbound = row("커밋해줘");
		await mailbox.enqueue(inbound);
		await mailbox.sweepIdle();
		const opRef = store.getInbound(inbound.platformMessageId)?.opRef ?? "missing";
		expect(committed).toHaveLength(1);
		expect(committed[0]?.rows).toEqual([{ repo: REPO_A, headBefore: "a1", headAfter: "a2", endedAt: clock.now() }]);
		expect(JSON.parse(store.getCursor(cursorKey(opRef)) ?? "null")).toEqual([[REPO_B, "b1"]]);
		expect(lines.some((line) => line.includes("turn_head_capture_partial"))).toBe(true);

		failing.clear();
		const recorded: CommittedTurn[] = [];
		await flushDeadTurnHeads(
			{
				store,
				headRunner: scriptedGit(heads, failing),
				log: logger(),
				now: clock.now,
				recordDeadTurnHeads: async (turn) => {
					recorded.push(turn);
				},
			},
			ORIGIN,
			opRef,
			inbound.threadRef,
			{ endedAt: 7 },
		);
		expect(recorded).toHaveLength(1);
		expect(recorded[0]?.rows).toEqual([{ repo: REPO_B, headBefore: "b1", headAfter: "b2", endedAt: 7 }]);
		expect(store.getCursor(cursorKey(opRef))).toBeUndefined();
	});
});

describe("qa-aj #310: a final that arrived while a stuck-loop abort ran is not overwritten", () => {
	const start = (i: number): OmpEvent => ({
		type: "tool_execution_start",
		toolCallId: `loop-${i}`,
		toolName: "bash",
		args: { command: "bun test" },
	});
	const end = (i: number): OmpEvent => ({
		type: "tool_execution_end",
		toolCallId: `loop-${i}`,
		toolName: "bash",
		result: { content: [{ type: "text", text: "1 fail" }], details: { durationMs: i } },
		isError: true,
	});
	const pairs = (n: number): OmpEvent[] => Array.from({ length: n }, (_, k) => [start(k + 1), end(k + 1)]).flat();

	async function stuckTurn(events: readonly OmpEvent[]) {
		const loops: StuckLoopInfo[] = [];
		const opened: RaceDriver[] = [];
		const mailbox = openMailbox({
			driverFactory: (_origin, sessionDir) => {
				const driver = new RaceDriver({ holdTurns: true, events, sessionDir, store: sessionStore });
				opened.push(driver);
				return driver;
			},
			onStuckLoop: (info) => loops.push(info),
		});
		const inbound = row("테스트 고쳐");
		await mailbox.enqueue(inbound);
		const driver = opened[0] as RaceDriver;
		const opRef = store.getInbound(inbound.platformMessageId)?.opRef ?? "missing";
		return { mailbox, inbound, driver, opRef, loops };
	}

	test("a completed final that lands while the abort is awaited settles the turn as answered, not as stuck-loop", async () => {
		const { mailbox, inbound, driver, opRef } = await stuckTurn(pairs(6));
		driver.abortGate = Promise.withResolvers<void>();
		await within(driver.abortEntered.promise, 2000, "the stuck-loop abort to start");
		driver.emitFinal({ opRef, status: "completed", text: "정상 완료 답" });
		driver.abortGate.resolve();
		await mailbox.sweepIdle();
		expect(store.getInbound(inbound.platformMessageId)?.state).toBe("answered");
		const bodies = store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body);
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).toContain("정상 완료 답");
		expect(bodies.some((body) => body.includes("stuck-loop"))).toBe(false);
	});

	test("a final that already arrived before the queued stuck abort runs skips stuck_loop_cancel, onStuckLoop and abort", async () => {
		const { mailbox, inbound, driver, opRef, loops } = await stuckTurn([...pairs(5), start(6)]);
		const sixth = Promise.withResolvers<void>();
		driver.onEvent((event) => {
			if (event.type === "tool_execution_start" && event.toolCallId === "loop-6") sixth.resolve();
		});
		await within(sixth.promise, 2000, "the 6th repeated call to start");
		// The 6th end queues the stuck abort; the final then lands synchronously, before that queued abort runs.
		driver.emitEvent(end(6));
		driver.emitFinal({ opRef, status: "completed", text: "정상 완료 답" });
		await mailbox.sweepIdle();
		expect(loops).toEqual([]);
		expect(driver.calls).not.toContain("abort");
		expect(lines.some((line) => line.includes("stuck_loop_cancel"))).toBe(false);
		expect(store.getInbound(inbound.platformMessageId)?.state).toBe("answered");
	});
});
