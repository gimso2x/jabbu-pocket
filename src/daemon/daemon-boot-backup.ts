import { join } from "node:path";
import type { JabbuConfig } from "../config";
import type { Logger } from "../log";
import { type BackupOptions, type BackupResult, readStamp } from "../ops/backup";
import { type BootBackupHandle, startBootBackup } from "../ops/boot-backup";

/** What a backup step needs from the daemon: the home to bundle, the clock for its stamp name, and an injected runner (tests). */
export interface BootBackupStepOptions {
	config: Pick<JabbuConfig, "homeDir" | "maxBundleBytes">;
	now: () => number;
	run?: (options: BackupOptions) => BackupResult | Promise<BackupResult>;
	/** The tar the worker backup runs (tests); default `tar` on PATH. */
	tarBin?: string;
	log: Logger;
}

/**
 * The first-install bundle backup of a home: `start` puts its tar+VACUUM in a worker as soon as the store exists, and
 * `done` waits it out at the point boot must not pass before the ledger is copied (a home with a stamp starts none,
 * `start` says so). Overlapping the worker with the rest of boot hides most of its seconds; a failure is logged and
 * boot goes on without it (the `backup_age` gate stays open and the daily backup retries).
 */
export class BootBackupStep {
	readonly #options: BootBackupStepOptions;
	#worker: BootBackupHandle | undefined;

	constructor(options: BootBackupStepOptions) {
		this.#options = options;
	}

	/** Starts the worker; `false` when a stamp already proves a backup, so nothing will be awaited. */
	start(): boolean {
		if (readStamp(join(this.#options.config.homeDir, "backups")) !== undefined) return false;
		const { config, now, run, tarBin } = this.#options;
		this.#worker = startBootBackup(config, new Date(now()), run, tarBin);
		return true;
	}

	/** Waits the started backup out; `true` once it finished (or failed: logged here), `false` when none was started. */
	async done(): Promise<boolean> {
		const worker = this.#worker;
		if (worker === undefined) return false;
		try {
			const result = await worker.done;
			this.#options.log.info("boot_backup_done", { file: result.file, bundle: result.bundle ?? "none" });
		} catch (error) {
			this.#options.log.warn("boot_backup_failed", { error: String(error) });
		}
		return true;
	}

	/** A stop mid-backup: the worker is killed and a pending `done` rejects into its log line. */
	terminate(): void {
		this.#worker?.terminate();
	}
}
