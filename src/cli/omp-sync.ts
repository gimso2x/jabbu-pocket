/**
 * `jabbu-pocket omp sync`: the profile-sync half of the omp CLI (split out of `omp.ts`, which keeps
 * trial/command). Mirrors the owner's agent dir into the bot profile.
 */
import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { PRIVATE_DURABLE, writeFileAtomic } from "../atomic-write";
import { escapeControl } from "../escape-control";
import { assertSkillBackupSafe, backupSkillRevision, SKILL_REVISIONS_DIR, withSkillLock } from "../review/skill-io";
import { initMemory } from "./omp-sync-memory";
import {
	checkTreeBudget,
	ensureRealDir,
	lstatOrUndefined,
	mirror,
	readLink,
	remove,
	SKIPPED_NAME,
	stashDeletedProfileOnly,
} from "./omp-sync-mirror";
import {
	attachPartialSyncResult,
	createWalkBudget,
	printPartialSyncResult,
	type SyncContext,
	type SyncResult,
	type SyncWalkBudget,
	type SyncWalkLimits,
} from "./omp-sync-partial";
import { skillTreesDiffer } from "./omp-sync-trees";

/** `<home>/omp/last-sync`: when `omp sync` last ran. */
const lastSyncPath = (homeDir: string): string => join(homeDir, "omp", "last-sync");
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

/** True when `dst` is a symlink pointing directly to `src` (intentional live-shared skill tree). */
function isSharedSourceLink(src: string, dst: string): boolean {
	if (lstatOrUndefined(dst)?.isSymbolicLink() !== true) return false;
	const raw = readLink(dst);
	return raw !== undefined && resolve(dirname(dst), raw) === resolve(src);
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

/**
 * Saves the profile copy's current SKILL.md into its own revisions/ before a sync overwrites or removes it — the same
 * safety net as an install, so the change stays reversible. Returns false when the snapshot cannot be taken, in
 * which case the caller must not overwrite or remove: a warning preserves no content, and the profile copy is often the only
 * copy of bot-side edits. A dry run writes nothing and only checks for the paths a snapshot refuses.
 */
function snapshotProfileSkill(dst: string, rel: string, ctx: SyncContext): boolean {
	try {
		if (ctx.dryRun) assertSkillBackupSafe(dst);
		else backupSkillRevision(dst, ctx.now());
		return true;
	} catch (error) {
		ctx.result.warnings.push(
			`${rel}: could not snapshot the profile SKILL.md, profile copy kept: ${error instanceof Error ? error.message : String(error)}`,
		);
		return false;
	}
}

/**
 * Mirrors one managed skill, snapshotting the profile copy first when it is about to be overwritten. The skill's
 * `revisions/` is profile-owned. When a snapshot was taken, profile-only files stay too: the snapshot covers
 * SKILL.md only, so deleting them would destroy bot-side work with no backup. When the snapshot fails the mirror
 * is skipped, so a later sync can retry once the cause is fixed.
 *
 * A source skill without a SKILL.md never costs the profile its other files. With `init` the profile's own
 * SKILL.md (that one file, never a nested one) is removed after its snapshot.
 */
function mirrorSkill(src: string, dst: string, rel: string, ctx: SyncContext, snapshot: boolean, init: boolean): void {
	// Only a real profile directory has a SKILL.md to snapshot: a plain-file or symlinked entry has none, so
	// skipping the snapshot and letting mirror() replace it is the repair, not a backup failure (r52 F4).
	const profileDir = lstatOrUndefined(dst)?.isDirectory() === true;
	// lstat, not existsSync: a broken source link is still there, so it is not a removal.
	const ownerRemoved = profileDir && lstatOrUndefined(join(src, "SKILL.md")) === undefined;
	const dstSkill = join(dst, "SKILL.md");
	// A removal needs its own snapshot: a profile SKILL.md that cannot be read hashes like the missing source one.
	const removesSkill = init && ownerRemoved && lstatOrUndefined(dstSkill) !== undefined;
	if (((snapshot && profileDir) || removesSkill) && !snapshotProfileSkill(dst, rel, ctx)) return;
	// Companion-only changes (SKILL.md untouched) still mirror fully, including owner deletions; preservation
	// applies only where the snapshot cannot restore a bot-side file.
	const preserveProfileOnly = snapshot || ownerRemoved;
	// Without a snapshot the mirror deletes every destination-only entry, and the mirror cannot tell a bot-created
	// file from an owner-deleted one: stash them first, so the deletion stays reversible. With a snapshot the
	// mirror preserves destination-only entries, but it still deletes type-changed ones (a directory where the
	// source now has a file, or the other way round), so the stash runs there too, for those entries only (r52 F1).
	// When the stash cannot be taken the mirror is skipped, like a failed snapshot.
	if (!ctx.dryRun && !stashDeletedProfileOnly(src, dst, rel, ctx, { includeDstOnly: !preserveProfileOnly })) return;
	mirror(src, dst, rel, ctx, (child, inSrc) => child === SKILL_REVISIONS_DIR || (preserveProfileOnly && !inSrc));
	if (removesSkill) remove(dstSkill, `${rel}/SKILL.md`, ctx);
}

/**
 * `managed-skills/`: a skill only the owner has is copied; one both have is replaced when the skill trees differ
 * and the owner's SKILL.md is not older (`init`: whenever the trees differ, and a SKILL.md the owner removed is
 * removed here too); one only the profile has (the bot made it) stays. An overwrite first snapshots the profile copy,
 * and a differing but older source SKILL.md warns instead of silently diverging; symlinked or non-directory entries
 * are skipped with a warning instead of being mirrored into the profile.
 */
function syncManagedSkills(source: string, target: string, init: boolean, ctx: SyncContext): void {
	const srcRoot = join(source, "managed-skills");
	const dstRoot = join(target, "managed-skills");
	if (!existsSync(srcRoot)) return;
	if (isSharedSourceLink(srcRoot, dstRoot)) return;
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
		const srcSkill = join(src, "SKILL.md");
		const run = (): void => {
			if (lstatOrUndefined(dst) === undefined) {
				mirrorSkill(src, dst, rel, ctx, false, init);
				return;
			}
			const dstSkill = join(dst, "SKILL.md");
			differ = sha256(srcSkill) !== sha256(dstSkill);
			newer = mtimeOf(srcSkill) > mtimeOf(dstSkill);
			// Mirror on any tree difference -- a changed companion file, not just SKILL.md -- but a differing
			// but older SKILL.md keeps the whole skill: warn below instead of overwriting.
			if (skillTreesDiffer(src, dst, ctx.budget) && (init || !differ || newer))
				mirrorSkill(src, dst, rel, ctx, differ, init);
		};
		if (ctx.dryRun) run();
		else withSkillLock(dst, run);
		// Warn only when the profile copy was actually kept: a differing but older source with no --init. An
		// overwrite (newer source, or --init) already replaced the profile copy, so claiming it was kept lies.
		// A missing source SKILL.md is a deletion, not a version tie: the warning says so, since --init would
		// drop the profile copy rather than install the owner's version.
		if (differ && !init && !newer)
			ctx.result.warnings.push(
				lstatOrUndefined(srcSkill) === undefined
					? `${rel}: owner's SKILL.md is gone; profile copy kept (omp sync --init to drop it)`
					: `${rel}: owner's SKILL.md differs but is not newer than the profile copy; profile version kept (omp sync --init to force)`,
			);
	}
}

/**
 * Brings the profile agent dir `target` in line with the owner's agent dir `source` (see `OMP_USAGE`). `dryRun` only
 * lists what would change. Sessions, caches, history, models.db and backups are never touched. When it throws, the
 * error carries the partial result (`partialSyncResult`): the changes already applied before the failure.
 */
/** Checks every mirrored and managed-skill tree against `budget` before anything in `target` is modified or deleted. */
function preflightSyncTrees(source: string, target: string, budget: SyncWalkBudget): void {
	const skipMirrored = (name: string): boolean => SKIPPED_NAME.test(name);
	for (const name of SYNC_MIRRORED) {
		const srcEntry = join(source, name);
		const dstEntry = join(target, name);
		if (name === "skills" && existsSync(srcEntry) && isSharedSourceLink(srcEntry, dstEntry)) continue;
		checkTreeBudget(srcEntry, name, budget, skipMirrored);
		checkTreeBudget(dstEntry, name, budget, skipMirrored);
	}
	const srcManaged = join(source, "managed-skills");
	const dstManaged = join(target, "managed-skills");
	if (!existsSync(srcManaged) || isSharedSourceLink(srcManaged, dstManaged)) return;
	const skipSkillChild = (name: string): boolean => name === SKILL_REVISIONS_DIR || SKIPPED_NAME.test(name);
	for (const name of readdirSync(srcManaged).sort()) {
		const src = join(srcManaged, name);
		const entry = lstatOrUndefined(src);
		if (entry?.isSymbolicLink() || (entry !== undefined && !entry.isDirectory())) continue;
		checkTreeBudget(src, `managed-skills/${name}`, budget, skipSkillChild);
		checkTreeBudget(join(dstManaged, name), `managed-skills/${name}`, budget, skipSkillChild);
	}
}

export function syncProfile(input: {
	source: string;
	target: string;
	/** Whose `~/.omp/agent` the absolute config.yml paths name; default two levels above `source`. */
	userHome?: string;
	init?: boolean;
	dryRun?: boolean;
	/** Revision timestamps; default `Date.now`. */
	now?: () => number;
	/** SQLite `busy_timeout` of the `--init` memory copy; default 5 s (tests shorten it). */
	busyTimeoutMs?: number;
	/** Tree-walk depth, entry-count and elapsed-time limits. */
	limits?: SyncWalkLimits;
	/** Monotonic clock used for elapsed-time budget checks (tests inject this). */
	clock?: () => number;
}): SyncResult {
	const ctx: SyncContext = {
		dryRun: input.dryRun === true,
		result: { changed: [], warnings: [] },
		now: input.now ?? Date.now,
		budget: createWalkBudget(input.limits, input.clock),
		...(input.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: input.busyTimeoutMs }),
	};
	try {
		return syncProfileInto(ctx, input);
	} catch (error) {
		throw attachPartialSyncResult(error, ctx.result);
	}
}

/** Whether `inner` is `outer` itself or sits inside it (a trailing separator on `outer` is tolerated). */
function isSameOrInside(inner: string, outer: string): boolean {
	return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : `${outer}${sep}`);
}

/** The body of `syncProfile`, split out so the wrapper can attach the partial result to any throw. */
function syncProfileInto(ctx: SyncContext, input: Parameters<typeof syncProfile>[0]): SyncResult {
	const { source, target } = input;
	// Refuse a source that is the target, contains it, or sits inside it, before anything is written: with the
	// same directory the login-link loop below would delete the owner's agent.db and symlink it to itself, and
	// a target inside the source would make mirror() recurse into its own output (r52 F8).
	if (isSameOrInside(resolve(source), resolve(target)) || isSameOrInside(resolve(target), resolve(source)))
		throw new Error(
			`source agent dir ${source} and profile agent dir ${target} must not be the same or contain each other`,
		);
	if (!existsSync(source)) throw new Error(`source agent dir ${source} does not exist`);
	assertRealDir(target);
	const budget = ctx.budget ?? createWalkBudget(input.limits, input.clock);
	preflightSyncTrees(source, target, budget.withFreshEntries());
	ctx.budget = budget.withFreshEntries();
	ctx.preflightDone = true;
	// A dry run lists every change the real sync would apply, so it does not stop at the missing target: the
	// mirror steps below already handle a missing destination by listing what they would create.
	if (!existsSync(target)) ctx.result.changed.push(`created ${target}`);
	if (!ctx.dryRun) {
		ensureRealDir(target);
		chmodSync(target, 0o700);
	}
	for (const name of SYNC_MIRRORED) {
		const srcEntry = join(source, name);
		const dstEntry = join(target, name);
		if (name === "skills" && existsSync(srcEntry) && isSharedSourceLink(srcEntry, dstEntry)) continue;
		mirror(srcEntry, dstEntry, name, ctx);
	}

	const srcConfig = join(source, "config.yml");
	const dstConfig = join(target, "config.yml");
	if (!existsSync(srcConfig)) {
		if (lstatOrUndefined(dstConfig) !== undefined) remove(dstConfig, "config.yml", ctx);
	} else {
		const userHome = input.userHome ?? resolve(source, "..", "..");
		const text = rewriteAgentPaths(readFileSync(srcConfig, "utf8"), source, target, userHome);
		const d = lstatOrUndefined(dstConfig);
		if (!(d?.isFile() === true && readFileSync(dstConfig, "utf8") === text)) {
			// The write lands atomically (temp + rename) before the change is recorded: a failed write
			// leaves the old config in place and the partial record never claims the copy happened.
			if (!ctx.dryRun) writeFileAtomic(dstConfig, text, PRIVATE_DURABLE);
			ctx.result.changed.push("copied config.yml (agent paths rewritten)");
		}
	}

	for (const name of SYNC_LOGIN_LINKS) {
		const link = join(target, name);
		const want = join(source, name);
		const d = lstatOrUndefined(link);
		if (d?.isSymbolicLink() && readLink(link) === want) continue;
		// A real directory at the login path is never the login store: refuse it with a warning instead of
		// recursively deleting it (r52 F3).
		if (d?.isDirectory()) {
			ctx.result.warnings.push(`${name} is a directory, refusing to replace it with a login link`);
			continue;
		}
		if (ctx.dryRun) {
			ctx.result.changed.push(`linked ${name} -> ${want}`);
			continue;
		}
		// Atomic like copyBankFile/vacuumInto: stage the link at a UUID temp name and rename it into place, so
		// a kill or a failed create in the gap never leaves the profile with no login link at all. The `linked`
		// line is recorded only after the rename succeeds.
		const tmp = `${link}.tmp-${randomUUID()}`;
		try {
			symlinkSync(want, tmp);
			renameSync(tmp, link); // atomic-ok: symlink swap (tmp+rename) — writeFileAtomic writes file bytes, it cannot stage a symlink
		} catch (error) {
			rmSync(tmp, { force: true });
			throw error;
		}
		ctx.result.changed.push(`linked ${name} -> ${want}`);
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
	for (const warning of result.warnings) input.out(`warn ${escapeControl(warning)}`);
	for (const line of result.changed) input.out(escapeControl(line));
	// The stamp is atomic (temp + fsync + rename), so a half-written stamp is never observable. The sync already
	// applied: a stamp failure warns instead of reporting the sync itself as failed.
	try {
		mkdirSync(dirname(lastSyncPath(input.homeDir)), { recursive: true, mode: 0o700 });
		writeFileAtomic(
			lastSyncPath(input.homeDir),
			`ts=${new Date(input.now()).toISOString()} changed=${result.changed.length}\n`,
			PRIVATE_DURABLE,
		);
	} catch (error) {
		input.out(
			`warn last-sync stamp not written: ${escapeControl(error instanceof Error ? error.message : String(error))}`,
		);
	}
	input.out(`omp_profile_sync changed=${result.changed.length}`);
	return result.changed.length;
}
