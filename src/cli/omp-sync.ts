/**
 * `jabbu-pocket omp sync`: the profile-sync half of the omp CLI (split out of `omp.ts`, which keeps
 * trial/status/command). Mirrors the owner's agent dir into the bot profile.
 */
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fsyncFile } from "../ops/backup-files";
import { readStampFields, writeAtomic0600 } from "../ops/stamp";
import { withSkillLock } from "../review/skill-io";
import { backupSkillRevision, SKILL_REVISIONS_DIR } from "../review/skills";
import { lstatOrUndefined, mirror, readLink, remove, SKIPPED_NAME, stashDeletedProfileOnly } from "./omp-sync-mirror";
import { attachPartialSyncResult, printPartialSyncResult, type SyncContext, type SyncResult } from "./omp-sync-partial";
import { skillTreesDiffer } from "./omp-sync-trees";

/** `<home>/omp/last-sync`: when `omp sync` last ran. */
export const lastSyncPath = (homeDir: string): string => join(homeDir, "omp", "last-sync");
/** The `last-sync` stamp as `omp status` prints it (`<ISO> changed=<n>`), or `never` when no valid stamp exists:
 * a torn or half-written stamp is never printed raw, and a stamp deleted between the check and the read never fails
 * the whole status command. */
export function lastSyncText(homeDir: string): string {
	const stamp = readStampFields(lastSyncPath(homeDir));
	return stamp === undefined ? "never" : `${stamp.ts.toISOString()} changed=${stamp.fields.get("changed") ?? "?"}`;
}
/** omp's agent dir of `OMP_PROFILE=<profile>` (`~/.omp/profiles/<profile>/agent`). */
export const profileAgentDir = (userHome: string, profile: string): string =>
	join(userHome, ".omp", "profiles", profile, "agent");
/** The owner's agent dir, the sync source: `PI_CODING_AGENT_DIR`, else `~/.omp/agent`. */
export const sourceAgentDir = (env: Record<string, string | undefined>): string =>
	env.PI_CODING_AGENT_DIR ?? join(userHomeOf(env), ".omp", "agent");
export const userHomeOf = (env: Record<string, string | undefined>): string => env.HOME ?? homedir();

// ---------------------------------------------------------------- profile sync

/** Entries mirrored from the owner's agent dir on every sync (removed from the profile when the owner has none). */
const SYNC_MIRRORED = ["RULES.md", "extensions", "skills", "models.yml", "mcp.json"] as const;
/** The login store: always symlinks to the owner's files, never copies (two copies would refresh OAuth tokens apart). */
const SYNC_LOGIN_LINKS = ["agent.db", "agent.db-shm", "agent.db-wal"] as const;
/** Refuses a symlinked (or non-directory) path without creating anything: for dry runs, which must still refuse. */
function assertRealDir(path: string): void {
	const d = lstatOrUndefined(path);
	if (d?.isSymbolicLink()) throw new Error(`${path} is a symbolic link, refusing to sync through it`);
	if (d !== undefined && !d.isDirectory()) throw new Error(`${path} is not a directory`);
}

/**
 * Creates `path` (and any missing parents) as real directories, never following a symlink at any level: a symlinked
 * root would redirect every later copy and deletion under it. `mirror()` lstat-guards every level below its roots;
 * this is the same guard for the roots themselves.
 */
function ensureRealDir(path: string): void {
	let current: string = sep;
	for (const part of resolve(path)
		.split(sep)
		.filter((segment) => segment !== "")) {
		current = join(current, part);
		const d = lstatOrUndefined(current);
		if (d?.isSymbolicLink()) throw new Error(`${current} is a symbolic link, refusing to sync through it`);
		if (d !== undefined && !d.isDirectory()) throw new Error(`${current} is not a directory`);
		if (d === undefined) mkdirSync(current, { mode: 0o700 });
	}
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `config.yml` text with every path into the owner's agent dir (`~/.omp/agent`, its absolute form, the source) moved to `target`. */
function rewriteAgentPaths(text: string, source: string, target: string, userHome: string): string {
	const forms = [...new Set(["~/.omp/agent", join(userHome, ".omp", "agent"), resolve(source)])];
	const pattern = new RegExp(`(?:${forms.map(escapeRegExp).join("|")})(?=/|["'\\s,\\]}]|$)`, "gm");
	return text.replace(pattern, target);
}

function sha256(path: string): string | undefined {
	try {
		return createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch {
		return undefined;
	}
}

function mtimeOf(path: string): number {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return 0;
	}
}

/** Whether `path` holds a usable SQLite db: non-empty and passing `quick_check`. A partial copy from a failed
 * vacuum fails this (truncated pages, or a 0-byte file when the first write never landed), so the next `--init`
 * treats it as not initialised instead of keeping it forever. A successful vacuum never leaves a 0-byte file. */
function dbValid(path: string): boolean {
	try {
		if (statSync(path).size === 0) return false;
		const db = new Database(path, { readonly: true });
		try {
			return (db.query("PRAGMA quick_check").get() as { quick_check?: string } | undefined)?.quick_check === "ok";
		} finally {
			db.close();
		}
	} catch {
		return false;
	}
}

/**
 * A consistent copy of one SQLite file (`VACUUM INTO`), readable while the owner's omp writes to it. The copy is
 * staged next to the destination under a UUID temp name, verified with `quick_check`, then renamed into place — the
 * same discipline `runBackup` uses — so a failed copy leaves no partial destination behind. Only ever called for a
 * destination that is missing or corrupt (see `initMemory`), so the rename replaces nothing usable; the old
 * destination's sidecars go first, since they belong to the file being replaced. A corrupt source names the file it
 * failed on, so the operator knows which bank (or the main db) to repair or delete. The `busy_timeout` waits out a
 * transient owner-side lock instead of failing the whole sync at once.
 */
function vacuumInto(src: string, dst: string): void {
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
			db.run("PRAGMA busy_timeout = 5000");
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
		for (const suffix of ["-wal", "-shm", "-journal"]) rmSync(`${dst}${suffix}`, { force: true });
		renameSync(tmp, dst);
	} catch (error) {
		for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(`${tmp}${suffix}`, { force: true });
		throw error;
	}
}

/** `--init` only: the owner's mnemopi memory (main db and `banks/`), copied once when the profile has none. A
 * destination db that fails `quick_check` counts as not initialised, so a profile wedged by a failed copy recovers
 * on the next `--init`; a valid destination db is never overwritten (it may hold bot-side memories). */
function initMemory(source: string, target: string, ctx: SyncContext): void {
	const srcDir = join(source, "memories", "mnemopi");
	const dstDir = join(target, "memories", "mnemopi");
	const srcMain = join(srcDir, "mnemopi.db");
	const dstMain = join(dstDir, "mnemopi.db");
	if (!existsSync(srcMain)) return;
	// A missing or corrupt destination counts as not initialised: a profile wedged by a failed copy recovers here.
	const mainNeedsCopy = !existsSync(dstMain) || !dbValid(dstMain);
	const banksDir = join(srcDir, "banks");
	const banks = existsSync(banksDir)
		? readdirSync(banksDir, { withFileTypes: true }).filter((entry) => entry.isDirectory())
		: [];
	// A bank the profile has no usable db for yet: its directory may already exist from a partial copy, so the db
	// file itself is the test, not the directory. A valid bank db is never overwritten.
	const newBanks = banks.filter((bank) => {
		const dstBankDb = join(dstDir, "banks", bank.name, "mnemopi.db");
		return !existsSync(dstBankDb) || !dbValid(dstBankDb);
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
				if (existsSync(dstBankDb) && dbValid(dstBankDb)) continue;
				vacuumInto(join(from, entry.name), dstBankDb);
			} else copyFileSync(join(from, entry.name), join(to, entry.name));
		}
	}
	// The main db last: its presence marks a finished init.
	if (mainNeedsCopy) vacuumInto(srcMain, dstMain);
	ctx.result.changed.push(`copied memories/mnemopi (banks=${newBanks.length})`);
}

/**
 * Saves the profile copy's current SKILL.md into its own revisions/ before a sync overwrites it — the same safety net
 * as an install, so a destructive overwrite stays reversible. Returns false when the snapshot cannot be taken, in
 * which case the caller must not overwrite: a warning preserves no content, and the profile copy is often the only
 * copy of bot-side edits.
 */
function snapshotProfileSkill(dst: string, rel: string, ctx: SyncContext): boolean {
	try {
		backupSkillRevision(dst, ctx.now());
		return true;
	} catch (error) {
		ctx.result.warnings.push(
			`${rel}: could not snapshot the profile SKILL.md before overwrite: ${error instanceof Error ? error.message : String(error)}`,
		);
		return false;
	}
}

/**
 * Mirrors one managed skill, snapshotting the profile copy first when it is about to be overwritten. The skill's
 * `revisions/` is profile-owned. When a snapshot was taken, profile-only files stay too: the snapshot covers
 * SKILL.md only, so deleting them would destroy bot-side work with no backup. When the snapshot fails the mirror
 * is skipped, so a later sync can retry once the cause is fixed.
 */
function mirrorSkill(src: string, dst: string, rel: string, ctx: SyncContext, snapshot: boolean): void {
	if (snapshot && !ctx.dryRun && !snapshotProfileSkill(dst, rel, ctx)) return;
	// Companion-only changes (SKILL.md untouched) still mirror fully, including owner deletions; preservation
	// applies only where the snapshot cannot restore a bot-side file.
	const preserveProfileOnly = snapshot && !ctx.dryRun;
	// Without a snapshot the mirror deletes every destination-only entry, and the mirror cannot tell a bot-created
	// file from an owner-deleted one: stash them first, so the deletion stays reversible. When the stash cannot be
	// taken the mirror is skipped, like a failed snapshot.
	if (!preserveProfileOnly && !ctx.dryRun && !stashDeletedProfileOnly(src, dst, rel, ctx)) return;
	mirror(src, dst, rel, ctx, (child, inSrc) => child === SKILL_REVISIONS_DIR || (preserveProfileOnly && !inSrc));
}

/**
 * `managed-skills/`: a skill only the owner has is copied; one both have is replaced when the skill trees differ
 * and the owner's SKILL.md is not older (`init`: whenever the trees differ); one only the profile has (the bot made
 * it) stays. An overwrite first snapshots the profile copy, and a differing but older source SKILL.md warns instead
 * of silently diverging; symlinked or non-directory entries are skipped with a warning instead of being mirrored
 * into the profile.
 */
function syncManagedSkills(source: string, target: string, init: boolean, ctx: SyncContext): void {
	const srcRoot = join(source, "managed-skills");
	const dstRoot = join(target, "managed-skills");
	if (!existsSync(srcRoot)) return;
	assertRealDir(dstRoot);
	if (!existsSync(dstRoot)) {
		ctx.result.changed.push("created managed-skills/");
		if (!ctx.dryRun) ensureRealDir(dstRoot);
	}
	for (const name of readdirSync(srcRoot).sort()) {
		// No SKIPPED_NAME check here: a skill directory is never a `.bak` file, so even a skill named
		// `demo.bak` syncs. The skip applies only to entries inside mirrored trees (see mirror()).
		const src = join(srcRoot, name);
		const dst = join(dstRoot, name);
		const rel = `managed-skills/${name}`;
		// Never mirror a symlinked skill entry: mirror() would re-create it as a live absolute symlink, and
		// install/rollback/lock all refuse symlinked skills. A plain file is not a skill directory either.
		// Skip both with a warning and leave the profile entry alone (managed-skills only; the legacy skills/
		// tree still mirrors links, as pinned by the --init test).
		const entry = lstatOrUndefined(src);
		if (entry?.isSymbolicLink() || (entry !== undefined && !entry.isDirectory())) {
			ctx.result.warnings.push(
				`${rel}: skipped ${entry?.isSymbolicLink() ? "symlinked skill" : "non-directory skill entry"} ${name}`,
			);
			continue;
		}
		// The check-and-mirror of one skill runs under its per-skill lock — the same lock install/rollback take —
		// so a sync cannot interleave with an install of the same skill. A dry run writes nothing, so it takes no lock.
		let differ = false;
		let newer = false;
		const run = (): void => {
			if (lstatOrUndefined(dst) === undefined) {
				mirrorSkill(src, dst, rel, ctx, false);
				return;
			}
			const srcSkill = join(src, "SKILL.md");
			const dstSkill = join(dst, "SKILL.md");
			differ = sha256(srcSkill) !== sha256(dstSkill);
			newer = mtimeOf(srcSkill) > mtimeOf(dstSkill);
			// Mirror on any tree difference -- a changed companion file, not just SKILL.md -- but a differing
			// but older SKILL.md keeps the whole skill: warn below instead of overwriting.
			if (skillTreesDiffer(src, dst) && (init || !differ || newer)) mirrorSkill(src, dst, rel, ctx, differ);
		};
		if (ctx.dryRun) run();
		else withSkillLock(dst, run);
		// Warn only when the profile copy was actually kept: a differing but older source with no --init. An
		// overwrite (newer source, or --init) already replaced the profile copy, so claiming it was kept lies.
		if (differ && !init && !newer)
			ctx.result.warnings.push(
				`${rel}: owner's SKILL.md differs but is not newer than the profile copy; profile version kept (omp sync --init to force)`,
			);
	}
}

/**
 * Brings the profile agent dir `target` in line with the owner's agent dir `source` (see `OMP_USAGE`). `dryRun` only
 * lists what would change. Sessions, caches, history, models.db and backups are never touched. When it throws, the
 * error carries the partial result (`partialSyncResult`): the changes already applied before the failure.
 */
export function syncProfile(input: {
	source: string;
	target: string;
	/** Whose `~/.omp/agent` the absolute config.yml paths name; default two levels above `source`. */
	userHome?: string;
	init?: boolean;
	dryRun?: boolean;
	/** Revision timestamps; default `Date.now`. */
	now?: () => number;
}): SyncResult {
	const ctx: SyncContext = {
		dryRun: input.dryRun === true,
		result: { changed: [], warnings: [] },
		now: input.now ?? Date.now,
	};
	try {
		return syncProfileInto(ctx, input);
	} catch (error) {
		throw attachPartialSyncResult(error, ctx.result);
	}
}

/** The body of `syncProfile`, split out so the wrapper can attach the partial result to any throw. */
function syncProfileInto(ctx: SyncContext, input: Parameters<typeof syncProfile>[0]): SyncResult {
	const { source, target } = input;
	if (!existsSync(source)) throw new Error(`source agent dir ${source} does not exist`);
	assertRealDir(target);
	// A dry run lists every change the real sync would apply, so it does not stop at the missing target: the
	// mirror steps below already handle a missing destination by listing what they would create.
	if (!existsSync(target)) ctx.result.changed.push(`created ${target}`);
	if (!ctx.dryRun) {
		ensureRealDir(target);
		chmodSync(target, 0o700);
	}
	for (const name of SYNC_MIRRORED) mirror(join(source, name), join(target, name), name, ctx);

	const srcConfig = join(source, "config.yml");
	const dstConfig = join(target, "config.yml");
	if (!existsSync(srcConfig)) {
		if (lstatOrUndefined(dstConfig) !== undefined) remove(dstConfig, "config.yml", ctx);
	} else {
		const userHome = input.userHome ?? resolve(source, "..", "..");
		const text = rewriteAgentPaths(readFileSync(srcConfig, "utf8"), source, target, userHome);
		const d = lstatOrUndefined(dstConfig);
		if (!(d?.isFile() === true && readFileSync(dstConfig, "utf8") === text)) {
			ctx.result.changed.push("copied config.yml (agent paths rewritten)");
			if (!ctx.dryRun) {
				if (d !== undefined) rmSync(dstConfig, { recursive: true, force: true });
				writeFileSync(dstConfig, text, { mode: 0o600 });
			}
		}
	}

	for (const name of SYNC_LOGIN_LINKS) {
		const link = join(target, name);
		const want = join(source, name);
		const d = lstatOrUndefined(link);
		if (d?.isSymbolicLink() && readLink(link) === want) continue;
		ctx.result.changed.push(`linked ${name} -> ${want}`);
		if (ctx.dryRun) continue;
		if (d !== undefined) rmSync(link, { recursive: true, force: true });
		symlinkSync(want, link);
	}

	syncManagedSkills(source, target, input.init === true, ctx);
	if (input.init === true) initMemory(source, target, ctx);
	return ctx.result;
}

/**
 * `jabbu-pocket omp sync`: the profile of `config.ompProfile` from the owner's agent dir. Prints every change and ends with
 * `omp_profile_sync changed=<n>`; records the time in `<home>/omp/last-sync`. Throws when there is no profile to sync.
 * On failure it first prints the partial record (what already applied, as `partial ...` lines) and leaves last-sync
 * at the last successful sync.
 */
export function runProfileSync(input: {
	homeDir: string;
	profile: string | undefined;
	env: Record<string, string | undefined>;
	init?: boolean;
	out: (line: string) => void;
	now: () => number;
}): number {
	if (input.profile === undefined) throw new Error("config ompProfile is not set: there is no bot profile to sync");
	const source = sourceAgentDir(input.env);
	const target = profileAgentDir(userHomeOf(input.env), input.profile);
	let result: SyncResult;
	try {
		result = syncProfile({
			source,
			target,
			userHome: userHomeOf(input.env),
			...(input.init === true ? { init: true } : {}),
			now: input.now,
		});
	} catch (error) {
		printPartialSyncResult(error, input.out);
		throw error;
	}
	for (const warning of result.warnings) input.out(`warn ${warning}`);
	for (const line of result.changed) input.out(line);
	// The stamp is atomic (temp + fsync + rename), so a half-written stamp is never observable, and it carries a
	// `ts=` field so `lastSyncText` can validate it. The sync already applied: a stamp failure warns instead of
	// reporting the sync itself as failed.
	try {
		mkdirSync(dirname(lastSyncPath(input.homeDir)), { recursive: true, mode: 0o700 });
		writeAtomic0600(
			lastSyncPath(input.homeDir),
			`ts=${new Date(input.now()).toISOString()} changed=${result.changed.length}\n`,
		);
	} catch (error) {
		input.out(`warn last-sync stamp not written: ${error instanceof Error ? error.message : String(error)}`);
	}
	input.out(`omp_profile_sync changed=${result.changed.length}`);
	return result.changed.length;
}
