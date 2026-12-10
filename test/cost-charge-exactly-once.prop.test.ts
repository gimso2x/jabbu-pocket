// Property gate for the charged cursor (`chargeSessionWindow`, `sessionWindowCost`): over any sequence of turns
// that append to the session file and its sub-agent transcripts, with any of the charges failing its first ledger
// write, `usage_daily` never holds more than was written, and once a charge lands after the last record it holds
// exactly what was written. The cases the r71–r74 fixes each pinned by hand (trailing id-less usage, the
// `endOffset` cursor, timestamp-less sub-agent records, a failed charge retried by the next turn, a window
// straddling midnight) are all inside the generated space.
//
// Not modelled: a session whose first turn starts with no id-bearing entry (its window is timestamp-bound and a
// failed charge has no entry to park the cursor at), a ledger that fails every write of a charge, and a charge
// whose `driver.state()` or file read fails (the fallback charges the live total, which this model has none of).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import * as fc from "fast-check";
import { chargeSessionWindow } from "../src/core/mailbox-ledger";
import type { MailboxDeps } from "../src/core/mailbox-types";
import { createLogger } from "../src/log";
import type { OmpSessionDriver, OmpState } from "../src/omp/driver";
import { redact } from "../src/redact";
import { openStore, type Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { assertAsyncProp } from "./helpers/prop";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();

/** One record a turn writes; `night` writes nothing and moves the clock six hours, so some windows straddle midnight. */
type Item =
	| { k: "call"; cost: number }
	| { k: "usage"; cost: number }
	| { k: "note" }
	| { k: "sub"; file: "a" | "b"; stamped: boolean; cost: number }
	| { k: "night" };

/** One turn: `idle` usage records land before it starts (idle compaction), `fail` makes its charge's first ledger write throw. */
interface Turn {
	idle: number[];
	items: Item[];
	fail: boolean;
}

// Binary-exact costs: every sum below is exact, so the ledger is compared with `toBe`, not a tolerance.
const cost = fc.constantFrom(0.25, 0.5, 1, 2);
const item: fc.Arbitrary<Item> = fc.oneof(
	{ weight: 3, arbitrary: fc.record({ k: fc.constant("call" as const), cost }) },
	{ weight: 2, arbitrary: fc.record({ k: fc.constant("usage" as const), cost }) },
	{ weight: 1, arbitrary: fc.constant<Item>({ k: "note" }) },
	{
		weight: 3,
		arbitrary: fc.record({
			k: fc.constant("sub" as const),
			file: fc.constantFrom("a" as const, "b" as const),
			stamped: fc.boolean(),
			cost,
		}),
	},
	{ weight: 1, arbitrary: fc.constant<Item>({ k: "night" }) },
);
const turns: fc.Arbitrary<Turn[]> = fc.array(
	fc.record({ idle: fc.array(cost, { maxLength: 2 }), items: fc.array(item, { maxLength: 6 }), fail: fc.boolean() }),
	{ minLength: 1, maxLength: 6 },
);

function append(file: string, record: unknown): void {
	mkdirSync(dirname(file), { recursive: true });
	appendFileSync(file, `${JSON.stringify(record)}\n`);
}

describe("chargeSessionWindow charges every written cost exactly once", () => {
	let root: string;
	let clock: FakeClock;
	let store: Store;
	let charged = 0;
	let failNext = false;
	let runs = 0;

	beforeAll(() => {
		root = tempDir("jabbu-charge-prop-");
		clock = new FakeClock(Date.UTC(2026, 10, 10, 12, 0, 0));
		store = openStore({ timezone: "Asia/Seoul", path: join(root, "jabbu.db"), clock, redact });
		// Every ledger write goes through here (`chargeDailyUsage` calls it inside its transaction): a throw
		// rolls the increment and the cursor move back together, like a busy database.
		const realAdd = store.addDailyUsage.bind(store);
		store.addDailyUsage = (input) => {
			if (failNext) {
				failNext = false;
				throw new Error("SQLITE_BUSY: database is locked");
			}
			realAdd(input);
			charged += input.cost;
		};
	});

	afterAll(() => {
		store.close();
	});

	test("under any turn sequence and any failed charges, the ledger never exceeds and finally equals what was written", async () => {
		await assertAsyncProp(
			fc.asyncProperty(turns, async (generated) => {
				runs += 1;
				charged = 0;
				const dir = join(root, String(runs));
				const file = join(dir, "session.jsonl");
				const deps = {
					originKey: `discord/dm/${runs}`,
					store,
					clock,
					timezone: "Asia/Seoul",
					log: createLogger({ sink: () => {}, clock, redact }),
				} as unknown as MailboxDeps;
				const state: OmpState = {
					sessionId: "s1",
					sessionFile: file,
					idle: true,
					settled: true,
					queuedMessageCount: 0,
					messageCount: 0,
				};
				const driver = { state: () => Promise.resolve(state) } as unknown as OmpSessionDriver;
				let written = 0;
				let ids = 0;
				let lastId = "e0";
				/** Appends one record a millisecond after the previous one; `id` makes it an id-bearing entry. */
				const write = (target: string, body: Record<string, unknown>, id = false, stamped = true): void => {
					clock.advance(1);
					if (id) lastId = `e${++ids}`;
					append(target, {
						...(id ? { id: lastId } : {}),
						...(stamped ? { timestamp: new Date(clock.now()).toISOString() } : {}),
						...body,
					});
				};
				const priced = (total: number) => {
					written += total;
					return { cost: { total } };
				};
				const seededAt = new Date(clock.now()).toISOString();
				append(file, { type: "session", version: 3, id: "s1", timestamp: seededAt });
				append(file, { id: "e0", type: "message", timestamp: seededAt, message: { role: "user" } });
				// The closing turn writes only its user entry and never fails: its charge sees every earlier record.
				for (const [index, turn] of [...generated, { idle: [], items: [], fail: false }].entries()) {
					for (const total of turn.idle) write(file, { type: "model_usage", usage: priced(total) });
					const entryCursor = lastId;
					const from = clock.now();
					write(file, { type: "message", message: { role: "user" } }, true);
					for (const it of turn.items) {
						if (it.k === "night") clock.advance(6 * 3_600_000);
						else if (it.k === "call")
							write(file, { type: "message", message: { role: "assistant", usage: priced(it.cost) } }, true);
						else if (it.k === "usage") write(file, { type: "model_usage", usage: priced(it.cost) });
						else if (it.k === "note") write(file, { type: "model_change" }, true);
						else
							write(
								join(dir, "session", `sub-${it.file}.jsonl`),
								{ type: "model_usage", usage: priced(it.cost) },
								false,
								it.stamped,
							);
					}
					clock.advance(1);
					failNext = turn.fail;
					await chargeSessionWindow(deps, { driver, opRef: `op-${index}`, fallbackAfterEntryId: entryCursor, from });
					failNext = false;
					expect(charged).toBeLessThanOrEqual(written);
				}
				expect(charged).toBe(written);
			}),
			150,
		);
	});
});
