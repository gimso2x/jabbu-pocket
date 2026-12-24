import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SESSION_ROTATE_MAX_BYTES } from "../src/core/mailbox-cold-resume";
import { OmpDriverError, type OmpEvent } from "../src/omp/driver";
import { ColdResumeHarness, MIN, MODEL, msg, ORIGIN, usageEvent } from "./helpers/cold-resume-harness";

const TOKENS = 150_000;
const LARGE = usageEvent(159_000, 1_000);
const COMPACTED: OmpEvent = { type: "auto_compaction_end", aborted: false, result: { tokensBefore: 160_000 } };

describe("cold-resume rotation after a compaction and after !resume", () => {
	let h: ColdResumeHarness;

	beforeEach(() => {
		h = new ColdResumeHarness({ tokens: TOKENS });
	});

	afterEach(async () => {
		await h.close();
	});

	const rotations = (): number => h.rotated.length;
	const epoch = (): number | undefined => h.store.getOrigin(ORIGIN)?.epoch;
	const command = (text: string): Promise<void> => h.router.route(msg(text));

	/** An assistant call that leaves `prefix` tokens cached. */
	const call = (at: number, prefix = 160_000): object => ({
		type: "message",
		timestamp: new Date(at).toISOString(),
		message: {
			role: "assistant",
			content: [],
			provider: "anthropic",
			model: MODEL,
			usage: { input: 3, output: 5, cacheRead: prefix - 1_000, cacheWrite: 1_000, cost: { cacheWrite: 0.006 } },
		},
	});
	const compaction = (at: number): object => ({
		type: "compaction",
		id: "c1",
		parentId: "a1",
		timestamp: new Date(at).toISOString(),
		summary: "요약",
		tokensBefore: 160_000,
	});

	/** The real session file of epoch 1, holding `records` after its header. */
	function writeSession(records: object[]): string {
		const file = join(h.sessionDir(ORIGIN, 1), "2026-11-27T00-00-00-000Z_cafe0001.jsonl");
		mkdirSync(dirname(file), { recursive: true });
		const at = new Date(h.clock.now() - 300 * MIN).toISOString();
		const head = [
			{ type: "session", id: "cafe0001", timestamp: at },
			{ type: "message", timestamp: at, message: { role: "user", content: [{ type: "text", text: "옛 질문" }] } },
		];
		writeFileSync(file, `${[...head, ...records].map((record) => JSON.stringify(record)).join("\n")}\n`);
		return file;
	}

	describe("compaction", () => {
		const ways: Array<[string, () => Promise<void> | void]> = [
			["!compact", () => command("!compact")],
			["omp's auto-compaction", () => h.drivers.at(-1)?.emitTestEvent(COMPACTED)],
		];
		for (const [name, compact] of ways) {
			test(`${name}: the size measured before it does not rotate, the next call's size does`, async () => {
				h.events = [LARGE];
				await h.turn("첫 질문");
				h.clock.advance(61 * MIN);
				await compact();

				await h.turn("이어서");
				expect(rotations()).toBe(0);
				expect(epoch()).toBe(1);

				// That turn's call is again over the threshold: from here the rule is the usual one.
				h.clock.advance(61 * MIN);
				await h.turn("또 이어서");
				expect(rotations()).toBe(1);
				expect(epoch()).toBe(2);
			});
		}

		test("a skipped or aborted auto-compaction changes nothing: the conversation rotates", async () => {
			h.events = [LARGE];
			await h.turn("첫 질문");
			h.drivers.at(-1)?.emitTestEvent({ ...COMPACTED, skipped: true });
			h.drivers.at(-1)?.emitTestEvent({ ...COMPACTED, aborted: true });
			h.clock.advance(61 * MIN);

			await h.turn("이어서");

			expect(rotations()).toBe(1);
		});

		test("an end event that arrives after the next call leaves that call's size to the session file", async () => {
			h.events = [LARGE];
			await h.turn("첫 질문");
			const now = h.clock.now();
			writeSession([call(now - 2 * MIN), compaction(now - MIN), call(now)]);
			h.drivers.at(-1)?.emitTestEvent(COMPACTED);
			h.clock.advance(61 * MIN);

			await h.turn("이어서");

			expect(rotations()).toBe(1);
		});

		test("the cold cache notice does not count the size from before the compaction either", async () => {
			h.rebuild({ tokens: 0 });
			h.events = [usageEvent(249_000, 1_000)];
			await h.turn("첫 질문");
			h.clock.advance(61 * MIN);
			await command("!compact");
			await h.turn("이어서");
			expect(h.coldCaches).toEqual([]);

			h.clock.advance(61 * MIN);
			await h.turn("또 이어서");
			expect(h.coldCaches).toHaveLength(1);
		});

		describe("after a restart, from the session file", () => {
			const cases: Array<[string, (now: number) => object[], number]> = [
				[
					"a compaction after the last call: no rotation",
					(now) => [call(now - 62 * MIN), compaction(now - 61 * MIN)],
					0,
				],
				[
					"a call after the compaction: rotation by that call",
					(now) => [call(now - 70 * MIN), compaction(now - 65 * MIN), call(now - 61 * MIN)],
					1,
				],
				[
					"a small call after the compaction: no rotation",
					(now) => [call(now - 70 * MIN), compaction(now - 65 * MIN), call(now - 61 * MIN, 30_000)],
					0,
				],
				["no compaction: rotation as before", (now) => [call(now - 61 * MIN)], 1],
			];
			for (const [name, records, expected] of cases) {
				for (const childFirst of [false, true]) {
					test(`${name}${childFirst ? " (a command started the child first)" : ""}`, async () => {
						writeSession(records(h.clock.now()));
						// `!model` starts a child without a turn: the baseline is seeded from the file.
						if (childFirst) await command("!model fake/beta");
						expect(h.drivers).toHaveLength(childFirst ? 1 : 0);

						await h.turn("돌아왔어");

						expect(rotations()).toBe(expected);
					});
				}
			}

			test("a child that lists its entries instead of a file is judged the same", async () => {
				h.seedSession(ORIGIN, h.clock.now() - 62 * MIN, { cacheRead: 159_000, cacheWrite: 1_000 });
				const session = h.sessionStore.sessions.get(h.sessionDir(ORIGIN, 1));
				session?.entries.push({ id: "e4", parentId: "e3", type: "compaction" });
				await command("!model fake/beta");

				await h.turn("돌아왔어");

				expect(rotations()).toBe(0);
			});
		});

		test("the size ceiling still rotates a compacted session", async () => {
			const now = h.clock.now();
			truncateSync(writeSession([call(now - 62 * MIN), compaction(now - 61 * MIN)]), SESSION_ROTATE_MAX_BYTES);

			await h.turn("돌아왔어");

			expect(h.logs("epoch_new").filter((line) => line.includes("reason=session_size"))).toHaveLength(1);
		});
	});

	describe("!resume", () => {
		/** `!new`, then `!resume` of the first session, whose last large call is three hours old. */
		async function resumeOld(): Promise<string> {
			h.events = [LARGE];
			await h.turn("첫 질문");
			await command("!new");
			const file = writeSession([call(h.clock.now() - 180 * MIN)]);
			await command("!resume cafe0001");
			expect(h.store.getOrigin(ORIGIN)?.sessionFile).toBe(file);
			return file;
		}

		test("the first turn runs in the picked session; the next one rotates after a quiet hour as before", async () => {
			const file = await resumeOld();
			const picked = epoch();

			await h.turn("이어서");
			expect(rotations()).toBe(0);
			expect(epoch()).toBe(picked);
			expect(h.factoryDirs.at(-1)).toBe(dirname(file));

			h.clock.advance(61 * MIN);
			await h.turn("또 이어서");
			expect(rotations()).toBe(1);
		});

		test("a restart before the first turn keeps the picked session; one after it does not shield the next turn", async () => {
			const file = await resumeOld();
			const picked = epoch();

			h.rebuild({ tokens: TOKENS });
			await h.turn("이어서");
			expect(rotations()).toBe(0);
			expect(epoch()).toBe(picked);

			appendFileSync(file, `${JSON.stringify(call(h.clock.now()))}\n`);
			h.clock.advance(61 * MIN);
			h.rebuild({ tokens: TOKENS });
			await h.turn("또 이어서");
			expect(rotations()).toBe(1);
		});

		test("a prompt the child refused leaves the picked session for the next attempt", async () => {
			await resumeOld();
			h.rebuild({ tokens: TOKENS });
			const picked = epoch();
			h.failNextPrompt = new OmpDriverError("not_started", "driver not started");

			await h.turn("이어서");

			expect(rotations()).toBe(0);
			expect(epoch()).toBe(picked);
		});

		test("!new after !resume starts an ordinary conversation", async () => {
			await resumeOld();
			await command("!new");
			await h.turn("새 질문");
			h.clock.advance(61 * MIN);

			await h.turn("돌아왔어");

			expect(rotations()).toBe(1);
		});

		test("the size ceiling still rotates a picked session", async () => {
			truncateSync(await resumeOld(), SESSION_ROTATE_MAX_BYTES);

			await h.turn("이어서");

			expect(h.logs("epoch_new").filter((line) => line.includes("reason=session_size"))).toHaveLength(1);
		});
	});
});
