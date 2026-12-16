/**
 * The `--init` memory half of `omp sync` (split out of `omp-sync.ts` to keep that file under the new-file line
 * limit): copies the owner's mnemopi main db and `banks/` into the bot profile once, verifying every copy.
 */
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fsyncFile, fsyncPath, sha256File } from "../ops/backup-files";
import { classifyStorageError } from "../store/sqlite-error";
import { ensureRealDir, SKIPPED_NAME } from "./omp-sync-mirror";
import type { SyncContext } from "./omp-sync-partial";

/** Whether `path` holds a usable SQLite db: non-empty and passing `quick_check`. A partial copy from a failed
 * vacuum fails this (truncated pages, or a 0-byte file when the first write never landed), so the next `--init`
 * treats it as not initialised instead of keeping it forever. A successful vacuum never leaves a 0-byte file.
 * A db that stays locked past the `busy_timeout` is a live database, not a corrupt one: it counts as valid, so
 * a transient lock never triggers an overwrite of bot-side memories (r43 F4). Only genuine corruption counts as
 * invalid: any other validation failure (I/O error, read-only, disk full, unknown) throws, failing the sync
 * loudly instead of letting `--init` overwrite a healthy profile db it merely failed to read (r52 F5). */
function dbValid(path: string, busyTimeoutMs: number): boolean {
	try {
		if (statSync(path).size === 0) return false;
		const db = new Database(path, { readonly: true });
		try {
			db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
			return (db.query("PRAGMA quick_check").get() as { quick_check?: string } | undefined)?.quick_check === "ok";
		} finally {
			db.close();
		}
	} catch (error) {
		const kind = classifyStorageError(error);
		if (kind === "locked") return true;
		if (kind === "corrupt") return false;
		throw error;
	}
}

/**
 * A consistent copy of one SQLite file (`VACUUM INTO`), readable while the owner's omp writes to it. The copy is
 * staged next to the destination under a UUID temp name, verified with `quick_check`, then renamed into place — the
 * same discipline `runBackup` uses — so a failed copy leaves no partial destination behind. Only ever called for a
 * destination that is missing or corrupt (see `initMemory`), so the rename replaces nothing usable; the old
 * destination's sidecars go after the rename, since they belong to the file being replaced — deleting them first
 * would strip the old db of its WAL if the rename then failed (r43 F3). A corrupt source names the file it
 * failed on, so the operator knows which bank (or the main db) to repair or delete. The `busy_timeout` waits out a
 * transient owner-side lock instead of failing the whole sync at once.
 */
function vacuumInto(src: string, dst: string, busyTimeoutMs: number): void {
	const tmp = `${dst}.tmp-${randomUUID()}`;
	try {
		let db: Database;
		try {
			db = new Database(src, { readonly: true });
		} catch (error) {
			// The source is the file the operator has to repair or delete, so name it (the copy never starts).
			throw new Error(`cannot copy ${src}: ${error instanceof Error ? error.message : String(error)}`);
		}
		try {
			db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
			db.run("VACUUM INTO ?", [tmp]);
		} catch (error) {
			throw new Error(`cannot copy ${src}: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			db.close();
		}
		for (const suffix of ["-wal", "-shm", "-journal"]) {
			if (existsSync(`${tmp}${suffix}`)) throw new Error(`VACUUM INTO left a ${suffix} sidecar behind`);
		}
		const copy = new Database(tmp, { readonly: true });
		let check: string;
		try {
			check = (copy.query("PRAGMA quick_check").get() as { quick_check?: string } | undefined)?.quick_check ?? "";
		} finally {
			copy.close();
		}
		if (check !== "ok") throw new Error(`VACUUM INTO copy failed quick_check: ${check}`);
		chmodSync(tmp, 0o600);
		fsyncFile(tmp);
		renameSync(tmp, dst); // atomic-ok: VACUUM INTO가 만든 SQLite DB를 fsync 후 rename하므로 writeFileAtomic(텍스트 쓰기)을 쓸 수 없다
		for (const suffix of ["-wal", "-shm", "-journal"]) rmSync(`${dst}${suffix}`, { force: true });
		fsyncPath(dirname(dst));
	} catch (error) {
		for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(`${tmp}${suffix}`, { force: true });
		throw error;
	}
}

/** A bank companion (non-`.db`) file the profile is missing or holds torn: its bytes differ from the source. A
 * companion copied by an older sync had no such check, so a torn one is re-copied on the next `--init` instead of
 * surviving forever behind a valid bank db. */
function companionDiffers(from: string, to: string): boolean {
	for (const entry of readdirSync(from, { withFileTypes: true })) {
		if (!entry.isFile() || entry.name.endsWith(".db") || /\.db-(?:wal|shm|journal)$/.test(entry.name)) continue;
		if (SKIPPED_NAME.test(entry.name)) continue;
		const dst = join(to, entry.name);
		try {
			if (!existsSync(dst) || !readFileSync(join(from, entry.name)).equals(readFileSync(dst))) return true;
		} catch {
			return true;
		}
	}
	return false;
}

/** Copies a non-db bank file the way `vacuumInto` copies a db: staged to a UUID tmp, fsynced, renamed into place,
 * so a kill mid-copy leaves the old file (or nothing) rather than a truncated one. A regular destination already
 * holding identical bytes is left untouched (r43 F5); the rename replaces a planted symlink instead of writing
 * through it (r45 F3). */
function copyBankFile(from: string, to: string): void {
	const existing = lstatSync(to, { throwIfNoEntry: false });
	if (existing?.isFile() && existing.size === statSync(from).size && sha256File(to) === sha256File(from)) return;
	const tmp = `${to}.tmp-${randomUUID()}`;
	try {
		copyFileSync(from, tmp);
		fsyncFile(tmp);
		renameSync(tmp, to); // atomic-ok: 바이트 복사(tmp+fsync+rename)라 writeFileAtomic(텍스트 쓰기)을 쓸 수 없다
		fsyncPath(dirname(to));
	} catch (error) {
		rmSync(tmp, { force: true });
		throw error;
	}
}

/** `--init` only: the owner's mnemopi memory (main db and `banks/`), copied once when the profile has none. A
 * destination db that fails `quick_check` counts as not initialised, so a profile wedged by a failed copy recovers
 * on the next `--init`; a valid destination db is never overwritten (it may hold bot-side memories). */
export function initMemory(source: string, target: string, ctx: SyncContext): void {
	const srcDir = join(source, "memories", "mnemopi");
	const dstDir = join(target, "memories", "mnemopi");
	const srcMain = join(srcDir, "mnemopi.db");
	const dstMain = join(dstDir, "mnemopi.db");
	if (!existsSync(srcMain)) return;
	const busyMs = ctx.busyTimeoutMs ?? 5_000;
	// A missing or corrupt destination counts as not initialised: a profile wedged by a failed copy recovers here.
	const mainNeedsCopy = !existsSync(dstMain) || !dbValid(dstMain, busyMs);
	const banksDir = join(srcDir, "banks");
	// A symlinked bank is followed when its target is a real directory, the way mirror() follows live links;
	// any other symlink (broken, or pointing at a file) is warned about and skipped instead of being silently
	// dropped from the list (r52 F7).
	const banks = existsSync(banksDir)
		? readdirSync(banksDir, { withFileTypes: true }).filter((entry) => {
				if (entry.isDirectory()) return true;
				if (!entry.isSymbolicLink()) return false;
				let targetIsDir = false;
				try {
					targetIsDir = statSync(join(banksDir, entry.name)).isDirectory();
				} catch {
					targetIsDir = false;
				}
				if (!targetIsDir) ctx.result.warnings.push(`skipped symlinked bank ${entry.name}`);
				return targetIsDir;
			})
		: [];
	// A bank the profile has no usable db for yet: its directory may already exist from a partial copy, so the db
	// files themselves are the test, not the directory. A bank is revisited when any of the source's `.db` files
	// is missing or unusable in the destination — not just `mnemopi.db` — so a bank that gains a second db after
	// the first `--init` still gets it copied (r52 F6). A valid bank db is never overwritten. A bank whose dbs
	// are all valid but whose companion is torn is revisited too, so the companion is re-copied.
	const newBanks = banks.filter((bank) => {
		const srcBankDir = join(banksDir, bank.name);
		const dstBankDir = join(dstDir, "banks", bank.name);
		for (const entry of readdirSync(srcBankDir, { withFileTypes: true })) {
			if (!entry.isFile() || !entry.name.endsWith(".db")) continue;
			const dstBankDb = join(dstBankDir, entry.name);
			if (!existsSync(dstBankDb) || !dbValid(dstBankDb, busyMs)) return true;
		}
		return companionDiffers(srcBankDir, dstBankDir);
	});
	if (!mainNeedsCopy && newBanks.length === 0) return;
	// The `copied` line is recorded only after the copies succeed: a failed init's partial record must not claim
	// the memory was copied when it was not. A dry run lists what would be copied, so it records the line first.
	if (ctx.dryRun) {
		ctx.result.changed.push(`copied memories/mnemopi (banks=${newBanks.length})`);
		return;
	}
	ensureRealDir(dstDir);
	for (const bank of newBanks) {
		const from = join(banksDir, bank.name);
		const to = join(dstDir, "banks", bank.name);
		ensureRealDir(to);
		for (const entry of readdirSync(from, { withFileTypes: true })) {
			if (!entry.isFile() || /\.db-(?:wal|shm|journal)$/.test(entry.name) || SKIPPED_NAME.test(entry.name)) continue;
			if (entry.name.endsWith(".db")) {
				// A live source journal is not a copyable file; a valid destination bank is the bot's own memory.
				const dstBankDb = join(to, entry.name);
				if (existsSync(dstBankDb) && dbValid(dstBankDb, busyMs)) continue;
				vacuumInto(join(from, entry.name), dstBankDb, busyMs);
			} else copyBankFile(join(from, entry.name), join(to, entry.name));
		}
	}
	// The main db last: its presence marks a finished init.
	if (mainNeedsCopy) vacuumInto(srcMain, dstMain, busyMs);
	ctx.result.changed.push(`copied memories/mnemopi (banks=${newBanks.length})`);
}
