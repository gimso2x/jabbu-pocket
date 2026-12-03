import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { PENDING_ALERT_AFTER, PENDING_RETRY_MS } from "../src/daemon/daemon-constants";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { PendingDispatchSweep } from "../src/daemon/daemon-sweeps";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { Store } from "../src/store/db";

/** A `dispatch:` incident left standing across a restart must not swallow the next stuck-dispatch outage (r48 F3). */
describe("PendingDispatchSweep restart incident", () => {
	const ORIGIN = "discord/dm/200000000000000001";
	let dir: string;
	let now: number;
	let store: Store;
	let notices: string[];
	let failResume: boolean;
	let ctx: DaemonContext;

	const waiters: Array<() => void> = [];
	async function waitForNotices(n: number): Promise<void> {
		while (notices.length < n) await new Promise<void>((resolve) => waiters.push(resolve));
	}

	const dispatchIncidentRow = () =>
		(store as unknown as { db: Database }).db
			.query("SELECT status FROM alert_incidents WHERE scope = ?")
			.get(`dispatch:${ORIGIN}`) as { status: string } | null;

	/**
	 * The progress settle runs async after the retry: wait until it has resolved the standing incident before
	 * re-sticking the origin, so the next stuck episode counts on a fresh streak instead of sharing the old state.
	 */
	async function waitForIncidentResolved(): Promise<void> {
		for (let i = 0; i < 100; i++) {
			if (dispatchIncidentRow()?.status === "resolved") return;
			await Promise.resolve();
		}
		throw new Error("standing dispatch incident was not resolved after progress");
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-pending-dispatch-"));
		now = Date.UTC(2026, 11, 3, 12, 0, 0);
		const clock = { now: () => now };
		store = new Store({ path: ":memory:", clock, timezone: "UTC", redact });
		store.ensureOrigin(ORIGIN, "sess/e1");
		notices = [];
		failResume = true;
		// The mailbox drain: a failed resume strands the row; a successful one answers it (the row leaves pending).
		const mailbox = {
			state: { busy: false },
			resumePending: (): Promise<void> => {
				if (failResume) return Promise.reject(new Error("database is locked"));
				for (const row of store.listInbound({ state: "pending" })) {
					if (row.originKey === ORIGIN) store.discard(row.platformMessageId);
				}
				return Promise.resolve();
			},
		};
		const router = { draining: false, mailbox: (_originKey: string) => mailbox };
		ctx = {
			options: {
				config: { homeDir: dir, channels: { discord: { alertChannelId: "alert-ch" } } } as unknown as JabbuConfig,
				pendingRetryMs: PENDING_RETRY_MS,
			} as unknown as DaemonOptions,
			clock,
			log: createLogger({ sink: () => {}, clock, redact }),
			channels: {},
			adapters: new Map([
				[
					"discord",
					{
						postNotice: async (_channel: string, text: string) => {
							notices.push(text);
							for (const resolve of waiters.splice(0)) resolve();
							return true;
						},
					},
				],
			]),
			frozen: () => undefined,
			store,
			router,
		} as unknown as DaemonContext;
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	function strandRow(id: string): void {
		const { inserted } = store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: id,
			textRef: "stuck",
			threadRef: id,
		});
		expect(inserted).toBe(true);
	}

	/** Advances past the retry cadence and runs the sweep `times` times, synchronously: the async retry settlements drain in order when the test next awaits. */
	function retryCycle(sweep: PendingDispatchSweep, times: number): void {
		for (let i = 0; i < times; i++) {
			now += PENDING_RETRY_MS + 1_000;
			sweep.sweep();
		}
	}

	test("progress after a restart resolves the standing incident, so a repeat stuck dispatch re-alerts within 24h", async () => {
		const sweep1 = new PendingDispatchSweep(ctx);
		strandRow("msg-1");
		retryCycle(sweep1, PENDING_ALERT_AFTER);
		await waitForNotices(1);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("보내지 못하고");

		// Restart: a new sweep over the same store has no memory of the streak.
		const sweep2 = new PendingDispatchSweep(ctx);
		failResume = false;
		now += PENDING_RETRY_MS + 1_000;
		sweep2.sweep(); // the retry succeeds: the row leaves pending with a fresh (zero) streak
		expect(store.getInbound("msg-1")?.state).not.toBe("pending");
		await waitForIncidentResolved();

		// The origin gets stuck again well inside the 24h repeat window.
		strandRow("msg-2");
		failResume = true;
		retryCycle(sweep2, PENDING_ALERT_AFTER);
		await waitForNotices(2);
		expect(notices).toHaveLength(2);
		expect(notices[1]).toContain("보내지 못하고");
	});
});
