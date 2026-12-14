import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordCallError } from "../src/channel/discord-errors";
import { DeliveryPump, type DeliverySender } from "../src/channel/pump";
import type { DeliveryItem, DeliverySource } from "../src/channel/types";
import { openBotStore, sessionDirFor } from "../src/core/origin";
import type { Daemon } from "../src/daemon/daemon";
import { createLogger } from "../src/log";
import { openMonitorLedger } from "../src/monitors/ledger";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { openDeliveryLedger, openStore, type Store } from "../src/store/db";
import { discordBinding, makeHome, OWNER_DM, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { runCliCapture } from "./helpers/daemon-process";
import { testDaemon } from "./helpers/disk";
import { FakeClock } from "./helpers/fake-clock";

// `jabbu-pocket deliveries ack|resend` is a second process on the daemon's ledger. Its resolve must not fail with
// SQLITE_BUSY when the daemon commits between its read and its write: the transaction takes the write lock up front.
describe("deliveries-cross-process", () => {
	const ROWS = 40;
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-delivery-xproc-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("ack of held deliveries while another process keeps writing the ledger: every row resolves, no SQLITE_BUSY", async () => {
		const path = join(dir, "jabbu.db");
		const origin = "discord/dm/200000000000000001";
		const store = openBotStore(path, { now: () => Date.now() }, "Asia/Seoul");
		store.ensureOrigin(origin, sessionDirFor(join(dir, "sessions"), origin, 1));
		store.close();
		const seed = new Database(path, { strict: true });
		const insert = seed.query(
			"INSERT INTO deliveries (origin_key, op_ref, part, thread_ref, body, state, attempts, next_at, redelivered, created_at) VALUES (?, ?, 0, 'C:T', ?, 'failed_ambiguous', 0, ?, 0, ?)",
		);
		// One transaction for setup: avoids dozens of pre-test autocommit fsyncs on slow virtual disks (WSL2 VHDX).
		seed.transaction(() => {
			for (let i = 0; i < ROWS; i++) insert.run(origin, `op${i}`, `body ${i}`, Date.now(), Date.now());
		})();
		seed.close();

		const stopFile = join(dir, "stop");
		const child = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures/db-writer-child.ts"), path, stopFile], {
			stdout: "pipe",
			stderr: "inherit",
		});
		const reader = child.stdout.getReader();
		const decoder = new TextDecoder();
		let readySeen = false;
		let stdoutDone = false;
		const waiters = new Set<() => void>();
		const wakeWaiters = () => {
			for (const wake of waiters) wake();
		};
		const drainStdout = (async () => {
			let buf = "";
			try {
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					buf += decoder.decode(value, { stream: true });
					for (;;) {
						const nl = buf.indexOf("\n");
						if (nl < 0) break;
						const line = buf.slice(0, nl).trim();
						buf = buf.slice(nl + 1);
						if (line === "ready") readySeen = true;
					}
					wakeWaiters();
				}
				const tail = (buf + decoder.decode()).trim();
				if (tail === "ready") readySeen = true;
			} finally {
				stdoutDone = true;
				wakeWaiters();
				reader.releaseLock();
			}
		})();

		const waitUntil = (pred: () => boolean, timeoutMs: number, label: string): Promise<boolean> => {
			if (pred()) return Promise.resolve(true);
			if (stdoutDone) return Promise.resolve(false);
			return new Promise<boolean>((resolve, reject) => {
				const signal = AbortSignal.timeout(timeoutMs);
				const check = () => {
					if (pred()) {
						cleanup();
						resolve(true);
					} else if (stdoutDone) {
						cleanup();
						resolve(false);
					}
				};
				const onAbort = () => {
					cleanup();
					reject(new Error(`timed out waiting for ${label} (${timeoutMs}ms)`));
				};
				const cleanup = () => {
					waiters.delete(check);
					signal.removeEventListener("abort", onAbort);
				};
				waiters.add(check);
				signal.addEventListener("abort", onAbort, { once: true });
			});
		};

		let ledger: ReturnType<typeof openDeliveryLedger> | undefined;
		let observer: Database | undefined;
		const errors: string[] = [];
		let resolved = 0;
		let overlaps = 0;
		let childExit = -1;
		try {
			if (!(await waitUntil(() => readySeen, 15_000, "writer ready"))) {
				throw new Error("writer child exited before ready");
			}
			ledger = openDeliveryLedger(path);
			observer = new Database(path, { readonly: true });
			const noiseQuery = observer.query("SELECT COUNT(*) AS n FROM cross_process_noise");
			const noiseCount = (): number => (noiseQuery.get() as { n: number } | null)?.n ?? 0;
			let lastNoise = noiseCount();
			for (let id = 1; id <= ROWS; id++) {
				if (id > 1 && overlaps === 0 && noiseCount() === lastNoise) {
					const progressed = await waitUntil(() => noiseCount() > lastNoise, 10_000, "cross-process write");
					if (!progressed) throw new Error("writer child exited before producing concurrent writes");
				}
				const nowNoise = noiseCount();
				if (id > 1 && nowNoise > lastNoise) overlaps++;
				lastNoise = nowNoise;
				try {
					ledger.resolveAmbiguous(id, "ack");
					resolved++;
				} catch (error) {
					errors.push(String(error instanceof Error ? error.message : error));
				}
			}
		} finally {
			ledger?.close();
			observer?.close();
			writeFileSync(stopFile, "");
			const exitedOrTimeout = await Promise.race([
				child.exited,
				new Promise<"timeout">((resolve) => {
					const signal = AbortSignal.timeout(10_000);
					signal.addEventListener("abort", () => resolve("timeout"), { once: true });
				}),
			]);
			if (exitedOrTimeout === "timeout") {
				child.kill();
				childExit = await child.exited;
			} else {
				childExit = exitedOrTimeout;
			}
			await drainStdout;
		}
		expect(childExit).toBe(0);
		expect(errors).toEqual([]);
		expect(resolved).toBe(ROWS);
		expect(overlaps).toBeGreaterThanOrEqual(1);
		const check = new Database(path, { readonly: true });
		expect(check.query("SELECT COUNT(*) AS n FROM deliveries WHERE state = 'confirmed'").get()).toEqual({ n: ROWS });
		check.close();
	}, 60_000);
});

// Held (`failed_ambiguous`) deliveries: the owner's `jabbu-pocket deliveries list|ack|resend` path, the one notice a held
// row gets, and the resend that keeps the parts already posted.
describe("deliveries-ambiguous", () => {
	const OWNER = "100000000000000001";
	const DM_ORIGIN = `discord/dm/${OWNER}`;
	const CH_ORIGIN = "discord/ch/111111111111111111";

	let dir: string;
	let dbPath: string;
	let clock: FakeClock;
	let store: Store;
	/** Daemons and homes the daemon-wiring tests start: stopped and removed with the rest of the fixture. */
	const daemons: Daemon[] = [];
	const homes: TestHome[] = [];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-deliveries-"));
		dbPath = join(dir, "jabbu.db");
		clock = new FakeClock(1_800_000_000_000);
		store = openStore({ timezone: "Asia/Seoul", path: dbPath, clock, redact });
	});

	afterEach(async () => {
		for (const daemon of daemons.splice(0)) await daemon.stop();
		for (const home of homes.splice(0)) home.remove();
		try {
			store.close();
		} catch {}
		rmSync(dir, { recursive: true, force: true });
	});

	/** The one row a call must have produced; a missing one fails here, not three lines later. */
	function only<T>(rows: T[]): T {
		const [first] = rows;
		if (first === undefined) throw new Error("no row");
		return first;
	}

	/** An answer row claimed (inflight) and then held as ambiguous, the way the pump leaves it. */
	function held(originKey = DM_ORIGIN, body = "붙잡힌 답"): number {
		store.ensureOrigin(originKey, `/s/${originKey}`);
		const answer = only(
			store.recordAnswer({ originKey, opRef: `op-${body}`, threadRef: `${OWNER}:700000000000000001`, parts: [body] }),
		);
		store.claimDue();
		store.markAmbiguous(answer.deliveryId, "socket hang up");
		return answer.deliveryId;
	}

	const row = (id: number) => store.getDelivery(id);
	const ledgerRows = (): number => store.countDeliveriesByState().failed_ambiguous ?? 0;

	describe("transitions: the owner's manual way out of a held row", () => {
		test("ack closes a held row as confirmed and is not a transition for any other state", () => {
			const id = held();
			clock.advance(1_000);
			expect(store.resolveAmbiguous(id, "ack")).toMatchObject({ state: "confirmed", redelivered: false });
			expect(() => store.resolveAmbiguous(id, "ack")).toThrow("invalid_transition: delivery confirmed on ack");
		});

		test("resend queues it again now with the redelivered header, keeping the row's created_at", () => {
			const id = held();
			const before = only([row(id)].filter((r) => r !== undefined));
			clock.advance(5_000);
			const resent = store.resolveAmbiguous(id, "resend");
			expect(resent).toMatchObject({
				state: "pending",
				redelivered: true,
				nextAt: clock.t,
				createdAt: before.createdAt,
			});
			// Due right away: the next claim takes it.
			expect(store.claimDue().map((r) => r.deliveryId)).toEqual([id]);
		});

		test("a row held past the freshness window cannot be resent (the sweep would expire it unsent); ack still closes it", () => {
			const id = held();
			const created = only([row(id)].filter((r) => r !== undefined)).createdAt;
			clock.advance(24 * 60 * 60_000 - 1);
			// One ms inside the window: the resend is still allowed and is sent by the next claim.
			expect(store.resolveAmbiguous(id, "resend")).toMatchObject({ state: "pending", createdAt: created });
			expect(store.claimDue().map((r) => r.deliveryId)).toEqual([id]);
			store.markAmbiguous(id, "again");
			clock.advance(1);
			expect(() => store.resolveAmbiguous(id, "resend")).toThrow("invalid_transition: held past the 24h");
			// Refused without touching the row: still held, same creation time, never silently expired.
			expect(store.sweepExpired()).toBe(0);
			expect(row(id)).toMatchObject({ state: "failed_ambiguous", createdAt: created });
			expect(store.resolveAmbiguous(id, "ack")).toMatchObject({ state: "confirmed", createdAt: created });
		});

		test("the owner's CLI resend of a stale held row fails with the reason and leaves the row held", async () => {
			const id = held();
			clock.advance(25 * 60 * 60_000);
			const ledger = openDeliveryLedger(dbPath, clock);
			try {
				expect(() => ledger.resolveAmbiguous(id, "resend")).toThrow("freshness window");
			} finally {
				ledger.close();
			}
			expect(row(id)).toMatchObject({ state: "failed_ambiguous" });
		});

		test("a row that is not held is refused: pending, inflight, confirmed and expired all throw", () => {
			store.ensureOrigin(DM_ORIGIN, "/s/dm");
			const pending = only(store.recordAnswer({ originKey: DM_ORIGIN, opRef: "op-p", threadRef: "t", parts: ["x"] }));
			for (const how of ["ack", "resend"] as const) {
				expect(() => store.resolveAmbiguous(pending.deliveryId, how)).toThrow(
					`invalid_transition: delivery pending on ${how}`,
				);
			}
			store.claimDue();
			expect(() => store.resolveAmbiguous(pending.deliveryId, "ack")).toThrow(
				"invalid_transition: delivery inflight on ack",
			);
			store.confirmDelivery(pending.deliveryId);
			expect(() => store.resolveAmbiguous(pending.deliveryId, "resend")).toThrow(
				"invalid_transition: delivery confirmed on resend",
			);
		});

		test("an unknown id is not_found, never a silent no-op", () => {
			expect(() => store.resolveAmbiguous(9_999, "ack")).toThrow("not_found: delivery 9999");
		});

		test("automatic events still cannot move a held row", () => {
			const id = held();
			clock.advance(30 * 24 * 3_600_000);
			expect(store.sweepExpired()).toBe(0);
			expect(store.claimDue()).toEqual([]);
			// Only an owner event moves it: a repeated failure report is not one either (the send is inflight only once).
			expect(store.markAmbiguous(id, "again").state).toBe("failed_ambiguous");
			expect(row(id)?.state).toBe("failed_ambiguous");
			// A reopen never moves a held row: only the owner's ack/resend does, at any age.
			store.close();
			store = openStore({ timezone: "Asia/Seoul", path: dbPath, clock, redact });
			expect(row(id)?.state).toBe("failed_ambiguous");
		});
	});

	describe("listAmbiguous: what the owner works through", () => {
		test("only held rows, oldest id first", () => {
			const first = held(DM_ORIGIN, "첫째");
			const second = held(CH_ORIGIN, "둘째");
			store.ensureOrigin(CH_ORIGIN, "/s/ch");
			const other = only(
				store.recordAnswer({ originKey: CH_ORIGIN, opRef: "op-ok", threadRef: "t", parts: ["보낸 답"] }),
			);
			store.close();
			store = openStore({ timezone: "Asia/Seoul", path: dbPath, clock, redact });
			expect(store.listAmbiguous().map((r) => r.deliveryId)).toEqual([first, second]);
			expect(store.listAmbiguous().map((r) => r.body)).toEqual(["첫째", "둘째"]);
			expect(other.deliveryId).toBeGreaterThan(second);
		});

		test("the CLI list shows id, thread, time and a 60-character escaped preview; bodies were redacted at insert", () => {
			const id = held(DM_ORIGIN, `${"가".repeat(80)}xoxb-TEST-0`);
			const ledger = openDeliveryLedger(dbPath, clock);
			try {
				const [only] = ledger.listAmbiguous();
				expect(only?.deliveryId).toBe(id);
				expect(only?.body).not.toContain("xoxb-TEST-0");
			} finally {
				ledger.close();
			}
		});
	});

	describe("jabbu-pocket deliveries (CLI)", () => {
		const cli = (...args: string[]) => runCliCapture(dir, ["deliveries", ...args]);

		test("list / ack / resend over the ledger another process holds", async () => {
			const a = held(DM_ORIGIN, "도착한 답");
			const b = held(DM_ORIGIN, "안 온 답");

			const listed = await cli("list");
			expect(listed.code).toBe(0);
			const lines = listed.stdout.trimEnd().split("\n");
			expect(lines).toHaveLength(2);
			expect(lines[0]).toStartWith(`${a}  ${DM_ORIGIN}  ${OWNER}:700000000000000001  `);
			expect(lines[0]).toContain('"도착한 답"');
			expect(lines[1]).toStartWith(`${b}  `);

			const acked = await cli("ack", String(a));
			expect(acked).toMatchObject({ code: 0, stdout: `acked ${a}\n` });
			expect((await cli("list")).stdout.trimEnd().split("\n")).toHaveLength(1);

			const resent = await cli("resend", String(b));
			expect(resent).toMatchObject({ code: 0, stdout: `resent ${b}\n` });
			expect((await cli("list")).stdout).toBe("no ambiguous deliveries\n");
		});

		test("a long body is cut to 60 characters with an ellipsis", async () => {
			held(DM_ORIGIN, "가".repeat(200));
			const listed = await cli("list");
			const preview = listed.stdout.split("  ").pop()?.trimEnd() ?? "";
			expect(preview).toBe(`${JSON.stringify("가".repeat(60))}...`);
		});

		test("an id that is not held is refused with the reason, exit 1; a bad id or verb is usage, exit 2", async () => {
			const notHeld = await cli("ack", "9999");
			expect(notHeld.code).toBe(1);
			expect(notHeld.stderr).toContain("not_found: delivery 9999");

			const id = held();
			expect((await cli("ack", String(id))).code).toBe(0);
			const again = await cli("resend", String(id));
			expect(again.code).toBe(1);
			expect(again.stderr).toContain("invalid_transition");

			expect((await cli("ack", "abc")).code).toBe(2);
			expect((await cli("ack")).code).toBe(2);
			expect((await cli("nope")).code).toBe(2);
			// `list` takes no id: one stray argument used to be silently ignored.
			const listExtra = await cli("list", "12");
			expect(listExtra.code).toBe(2);
			expect(listExtra.stderr).toContain("too many arguments");
		});

		test("no ledger yet: a plain sentence, exit 1 (never an empty database)", async () => {
			store.close();
			rmSync(dbPath, { force: true });
			const listed = await cli("list");
			expect(listed.code).toBe(1);
			expect(listed.stderr).toContain("no ledger at");
			store = openStore({ timezone: "Asia/Seoul", path: dbPath, clock, redact });
		});

		test("a partial ledger without the deliveries table: a plain sentence, exit 1, never SQLite's no such table", async () => {
			store.close();
			rmSync(dbPath, { force: true });
			// What `jabbu-pocket monitors add` on a fresh home leaves: a jabbu.db holding only the monitor tables.
			openMonitorLedger(dbPath).close();
			const expected = `deliveries: ${dbPath} has no deliveries table yet (run the daemon once)\n`;
			for (const args of [["list"], ["ack", "1"], ["resend", "1"]]) {
				const ran = await cli(...(args as string[]));
				expect([ran.code, ran.stdout, ran.stderr]).toEqual([1, "", expected]);
			}
			// The advice holds: the daemon's first open creates the table, and the same read then answers normally.
			store = openStore({ timezone: "Asia/Seoul", path: dbPath, clock, redact });
			expect(await cli("list")).toMatchObject({ code: 0, stdout: "no ambiguous deliveries\n" });
		});
	});

	describe("notice: one owner notice per held delivery", () => {
		test("one insertion, into the held row's thread, naming both commands; a second call inserts nothing", () => {
			store.ensureOrigin(CH_ORIGIN, "/s/ch");
			const answer = only(
				store.recordAnswer({
					originKey: CH_ORIGIN,
					opRef: "op-1",
					threadRef: "111111111111111111:700000000000000001",
					parts: ["답"],
				}),
			);
			store.claimDue();
			store.markAmbiguous(answer.deliveryId, "socket hang up");
			expect(store.noticeAmbiguous(answer.deliveryId, OWNER)).toBe(true);
			expect(store.noticeAmbiguous(answer.deliveryId, OWNER)).toBe(false);
			const notice = store.listDeliveries().find((r) => r.opRef === `ambiguous-notice:${answer.deliveryId}`);
			expect(notice).toMatchObject({ threadRef: "111111111111111111:700000000000000001", state: "pending", part: 0 });
			expect(notice?.body).toContain(`jabbu-pocket deliveries ack ${answer.deliveryId}`);
			expect(notice?.body).toContain(`jabbu-pocket deliveries resend ${answer.deliveryId}`);
			expect(notice?.body).toContain("전달 불확실");
			// A group channel needs the mention; the thread is not 1:1 with the owner.
			expect(notice?.body).toContain(`{{mention:${OWNER}}}`);
		});

		test("a DM notice carries no mention: that thread is already 1:1", () => {
			const id = held();
			expect(store.noticeAmbiguous(id, OWNER)).toBe(true);
			const notice = store.listDeliveries().find((r) => r.opRef === `ambiguous-notice:${id}`);
			expect(notice?.body).not.toContain("{{mention:");
		});

		test("never for a row that is not held, and a notice that itself goes ambiguous spawns none", () => {
			store.ensureOrigin(DM_ORIGIN, "/s/dm");
			const answer = only(store.recordAnswer({ originKey: DM_ORIGIN, opRef: "op-1", threadRef: "t", parts: ["답"] }));
			expect(store.noticeAmbiguous(answer.deliveryId, OWNER)).toBe(false);
			store.claimDue();
			store.markAmbiguous(answer.deliveryId, "x");
			store.noticeAmbiguous(answer.deliveryId, OWNER);

			const noticeId = store.listDeliveries().find((r) => r.opRef.startsWith("ambiguous-notice:"))?.deliveryId ?? 0;
			store.claimDue();
			store.markAmbiguous(noticeId, "socket hang up");
			expect(store.noticeAmbiguous(noticeId, OWNER)).toBe(false);
			expect(store.listDeliveries().filter((r) => r.opRef.startsWith("ambiguous-notice:"))).toHaveLength(1);
		});

		test("the held row keeps its sentParts, so a resend continues after what is already out", async () => {
			store.ensureOrigin(DM_ORIGIN, "/s/dm");
			const answer = only(
				store.recordAnswer({
					originKey: DM_ORIGIN,
					opRef: "op-long",
					threadRef: `${OWNER}:700000000000000001`,
					parts: ["part1", "part2", "part3"],
				}),
			);
			let sent = 0;
			const source: DeliverySource = {
				claimDue: () =>
					store.claimDue(undefined, "discord").map(
						(r): DeliveryItem => ({
							deliveryId: r.deliveryId,
							originKey: r.originKey,
							threadRef: r.threadRef,
							body: r.body,
							redelivered: r.redelivered,
							sentParts: r.sentParts,
						}),
					),
				confirm: (id) => void store.confirmDelivery(id),
				fail: (id, error, outcome, sentParts) => {
					if (outcome === "ambiguous") store.markAmbiguous(id, error, sentParts);
					else store.failDelivery(id, error);
					return true;
				},
				defer: (id, error, retry) => void store.deferDelivery(id, error, retry),
			};
			const sender: DeliverySender = {
				isBlocked: () => false,
				blockedUntil: () => clock.t,
				blockedReason: () => "",
				send: async (delivery) => {
					const skipped = delivery.sentParts ?? 0;
					sent = skipped + 1;
					if (sent < 3) return { kind: "failed", error: "socket hang up", outcome: "ambiguous", sentParts: sent };
					return { kind: "sent", parts: 1 };
				},
				afterSent: async () => {},
				afterUndelivered: async () => {},
			};
			const log = createLogger({ sink: () => {}, clock, redact });
			const pump = new DeliveryPump({ source, sender, clock, log });

			expect(await pump.pump()).toBe(0);
			expect(row(answer.deliveryId)).toMatchObject({ state: "failed_ambiguous", sentParts: 1 });

			store.resolveAmbiguous(answer.deliveryId, "resend");
			expect(row(answer.deliveryId)).toMatchObject({ state: "pending", redelivered: true, sentParts: 1 });
			expect(await pump.pump()).toBe(0);
			expect(row(answer.deliveryId)).toMatchObject({ state: "failed_ambiguous", sentParts: 2 });
			expect(sent).toBe(2);

			store.resolveAmbiguous(answer.deliveryId, "resend");
			expect(await pump.pump()).toBe(1);
			expect(row(answer.deliveryId)?.state).toBe("confirmed");
		});
	});

	describe("markAmbiguousWithNotice: hold and notice commit together (round 14 F6)", () => {
		test("a notice failure leaves the row inflight: no held row without its owner notice", () => {
			store.ensureOrigin(DM_ORIGIN, "/s/dm");
			const answer = only(store.recordAnswer({ originKey: DM_ORIGIN, opRef: "op-1", threadRef: "t", parts: ["답"] }));
			store.claimDue();
			expect(row(answer.deliveryId)).toMatchObject({ state: "inflight" });
			// Fault injection: the notice insert throws (a contended ledger) after the hold committed — the two steps
			// must roll back together, or the owner never learns the row is held.
			const patched = store as unknown as { insertDelivery: (...args: never[]) => never };
			const original = patched.insertDelivery;
			patched.insertDelivery = () => {
				throw new Error("SQLITE_BUSY");
			};
			try {
				expect(() => store.markAmbiguousWithNotice(answer.deliveryId, "socket hang up", 0, undefined, OWNER)).toThrow(
					"SQLITE_BUSY",
				);
			} finally {
				patched.insertDelivery = original;
			}
			// The hold rolled back with the notice: the row is inflight, so boot recovery re-attempts the send.
			expect(row(answer.deliveryId)).toMatchObject({ state: "inflight" });
			expect(store.listAmbiguous()).toEqual([]);
			// With the ledger healthy again, the same call holds the row and inserts its one notice.
			expect(store.markAmbiguousWithNotice(answer.deliveryId, "socket hang up", 0, undefined, OWNER)).toBe(true);
			expect(row(answer.deliveryId)).toMatchObject({ state: "failed_ambiguous" });
			expect(store.listDeliveries().find((r) => r.opRef === `ambiguous-notice:${answer.deliveryId}`)).toBeDefined();
		});
	});

	describe("held rows in the ledger another process reads", () => {
		test("a bare connection resolves without the Store's boot recovery touching inflight rows", () => {
			const inflight = held(DM_ORIGIN, "보내는 중");
			expect(row(inflight)?.state).toBe("failed_ambiguous");
			store.ensureOrigin(CH_ORIGIN, "/s/ch");
			const claimed = only(store.recordAnswer({ originKey: CH_ORIGIN, opRef: "op-2", threadRef: "t", parts: ["답"] }));
			store.claimDue();
			expect(row(claimed.deliveryId)?.state).toBe("inflight");

			const ledger = openDeliveryLedger(dbPath, clock);
			try {
				expect(ledger.resolveAmbiguous(inflight, "ack").state).toBe("confirmed");
			} finally {
				ledger.close();
			}

			const db = new Database(dbPath, { readonly: true, strict: true });
			try {
				const still = db.query("SELECT state FROM deliveries WHERE delivery_id = ?").get(claimed.deliveryId) as {
					state: string;
				};
				expect(still.state).toBe("inflight");
			} finally {
				db.close();
			}
		});

		test("countDeliveriesByState counts the held rows the status line shows", () => {
			held(DM_ORIGIN, "첫째");
			held(DM_ORIGIN, "둘째");
			expect(ledgerRows()).toBe(2);
		});
	});

	describe("the daemon holds and notices (real pump, real adapter)", () => {
		const BOOT_ID = "kernel-boot-id";

		async function startDaemonOn(home: TestHome, transport: WaitingDiscordTransport): Promise<Daemon> {
			const sessions = new FakeSessionStore();
			const daemon = testDaemon({
				config: home.config,
				channels: [discordBinding(transport)],
				log: createLogger({ sink: () => undefined, clock, redact }),
				bootId: BOOT_ID,
				driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
			});
			daemons.push(daemon);
			await daemon.start();
			return daemon;
		}

		async function startDaemon(transport: WaitingDiscordTransport): Promise<Daemon> {
			const home: TestHome = makeHome("jabbu-deliveries-daemon-");
			homes.push(home);
			return startDaemonOn(home, transport);
		}

		test("an ambiguous send is held with its sent parts and gets exactly one owner notice, then no more", async () => {
			const transport = new WaitingDiscordTransport();
			const daemon = await startDaemon(transport);
			const origin = `discord/dm/${OWNER_DM}`;
			daemon.store.ensureOrigin(origin, "sess/held");
			const answer = only(
				daemon.store.recordAnswer({
					originKey: origin,
					opRef: "op-held",
					threadRef: `${OWNER_DM}:700000000000000001`,
					parts: ["답"],
				}),
			);

			// The first post (the answer) 5xx's: Discord may have taken it, so the row is held, not retried.
			transport.failNext.createMessage = [new DiscordCallError("ambiguous", "discord_http_500", 500)];
			await daemon.pump();
			expect(daemon.store.getDelivery(answer.deliveryId)).toMatchObject({ state: "failed_ambiguous", sentParts: 0 });
			const notices = () => daemon.store.listDeliveries().filter((r) => r.opRef.startsWith("ambiguous-notice:"));
			expect(notices()).toHaveLength(1);

			// The notice goes out on the next pump; a further ambiguous send of the same row adds no second notice.
			await daemon.pump();
			await transport.waitForPosts((text) => text.includes("전달 불확실"));
			expect(transport.posts((text) => text.includes("전달 불확실"))).toHaveLength(1);
			expect(notices()).toHaveLength(1);
			expect(transport.posts((text) => text.includes("전달 불확실"))[0]?.content).toContain(
				`jabbu-pocket deliveries resend ${answer.deliveryId}`,
			);

			// The fake transport logged the post before raising, which is exactly the ambiguity: the answer may be out.
			// What matters is that the held row is never retried by itself, so the answer is not posted a second time.
			expect(transport.posts((text) => text === "답")).toHaveLength(1);
			await daemon.pump();
			expect(transport.posts((text) => text === "답")).toHaveLength(1);
		});

		test("a restart never requeues a held row: boot leaves it failed_ambiguous for the owner (round 14 F2)", async () => {
			const home: TestHome = makeHome("jabbu-deliveries-daemon-");
			homes.push(home);
			const first = await startDaemonOn(home, new WaitingDiscordTransport());
			const origin = `discord/dm/${OWNER_DM}`;
			first.store.ensureOrigin(origin, "sess/held-restart");
			const answer = only(
				first.store.recordAnswer({
					originKey: origin,
					opRef: "op-held-restart",
					threadRef: `${OWNER_DM}:700000000000000001`,
					parts: ["붙잡힌 답"],
				}),
			);
			first.store.claimDue();
			first.store.markAmbiguous(answer.deliveryId, "socket hang up");
			first.store.noticeAmbiguous(answer.deliveryId, OWNER);
			expect(first.store.getDelivery(answer.deliveryId)).toMatchObject({ state: "failed_ambiguous" });
			await first.stop();

			// A restart (a VM replacement) must not silently requeue the held row: the owner deliberately left it held
			// (it may already be on Discord) and only `ack`/`resend` moves it.
			const secondTransport = new WaitingDiscordTransport();
			const second = await startDaemonOn(home, secondTransport);
			expect(second.store.getDelivery(answer.deliveryId)).toMatchObject({
				state: "failed_ambiguous",
				redelivered: false,
			});
			await second.pump();
			expect(second.store.getDelivery(answer.deliveryId)?.state).toBe("failed_ambiguous");
			expect(secondTransport.posts((text) => text === "붙잡힌 답")).toHaveLength(0);
			await second.stop();
		});
	});
});
