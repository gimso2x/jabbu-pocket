import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { JabbuConfig } from "../config";
import type { BackupOptions, BackupResult } from "./backup";

/** What the boot-backup worker posts back: the backup result, or its failure as a string. */
export type BootBackupWorkerMessage = { ok: true; result: BackupResult } | { ok: false; error: string };

/**
 * How long the boot backup may run in its worker before it is abandoned: far above any healthy backup (the bundle
 * is capped at 512 MiB), so a wedged tar or VACUUM cannot hold boot forever. The daemon then boots on without the
 * backup; the `backup_age` gate stays open and the daily backup retries.
 */
export const BOOT_BACKUP_TIMEOUT_MS = 10 * 60_000;

export interface BootBackupHandle {
	/** Resolves with the backup result, or rejects when the worker fails, exits, or times out. */
	done: Promise<BackupResult>;
	/** Stops the worker (a stop requested mid-backup): `done` rejects. */
	terminate(): void;
}

/**
 * Runs the first-install boot backup off the daemon's event loop. `run` is the injected runner (tests): it cannot
 * cross into a worker, so it runs inline on a microtask instead — the caller still awaits `done` either way.
 */
export function startBootBackup(
	config: Pick<JabbuConfig, "homeDir" | "maxBundleBytes">,
	now: Date,
	run?: (options: BackupOptions) => BackupResult | Promise<BackupResult>,
	tarBin?: string,
): BootBackupHandle {
	const options: BackupOptions = {
		homeDir: config.homeDir,
		now,
		...(config.maxBundleBytes === undefined ? {} : { maxBundleBytes: config.maxBundleBytes }),
		...(tarBin === undefined ? {} : { tarBin }),
	};
	if (run !== undefined) return { done: Promise.resolve().then(() => run(options)), terminate() {} };
	const db = join(config.homeDir, "jabbu.db");
	const sess = join(config.homeDir, "sessions");
	if ((!existsSync(sess) || readdirSync(sess).length === 0) && (!existsSync(db) || statSync(db).size < 262_144)) {
		let stopped = false;
		const { promise: done, resolve, reject } = Promise.withResolvers<BackupResult>();
		queueMicrotask(() => {
			if (stopped) return;
			try {
				resolve((require("./backup") as typeof import("./backup")).runBackup(options));
			} catch (error) {
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
		const terminate = (): void => {
			stopped = true;
			reject(new Error("boot backup stopped"));
		};
		return { done, terminate };
	}
	const worker = new Worker(new URL("./boot-backup-worker.ts", import.meta.url), { workerData: options });
	const { promise: done, resolve, reject } = Promise.withResolvers<BackupResult>();
	const fail = (error: Error): void => {
		clearTimeout(timer);
		void worker.terminate();
		reject(error);
	};
	const timer = setTimeout(
		() => fail(new Error(`boot backup timed out after ${BOOT_BACKUP_TIMEOUT_MS}ms`)),
		BOOT_BACKUP_TIMEOUT_MS,
	);
	worker.once("message", (message: BootBackupWorkerMessage) => {
		clearTimeout(timer);
		void worker.terminate();
		if (message.ok) resolve(message.result);
		else reject(new Error(message.error));
	});
	worker.once("error", fail);
	// An exit after the result is a no-op (`done` is settled); one without it — code 0 included, which is what Bun
	// reports for a worker terminated before it started — fails, so `done` never hangs.
	worker.once("exit", (code) => fail(new Error(`boot backup worker exited with code ${code} and no result`)));
	return { done, terminate: () => fail(new Error("boot backup stopped")) };
}
