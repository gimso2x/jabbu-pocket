// `jabbu-pocket deliveries ack|resend` is a second process on the daemon's ledger. Its resolve must not fail with
// SQLITE_BUSY when the daemon commits between its read and its write: the transaction takes the write lock up front.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBotStore, sessionDirFor } from "../src/core/origin";
import { openDeliveryLedger } from "../src/store/db";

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
