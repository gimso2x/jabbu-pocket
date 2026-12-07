import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import { protectedDirs, realOrSelf } from "../safety/forbidden-paths";

export const FSWATCH_DEBOUNCE_DEFAULT_MS = 10_000;
export const FSWATCH_DEBOUNCE_MIN_MS = 1000;
export const FSWATCH_DEBOUNCE_MAX_MS = 300_000;

/** `root` is an absolute directory; one monitor event follows once the tree has been quiet for `debounceMs`. */
export interface FsWatchTrigger {
	kind: "fswatch";
	root: string;
	debounceMs: number;
}

/** What a watched root must stay clear of; this module cannot import `./spec`, so errors come from the caller. */
export interface WatchGuard {
	userHome: string;
	/** The bot home: its database and session files change all the time, so only `workspaceDir` inside it is allowed. */
	botHome: string;
	workspaceDir: string;
	/** Recomputed on every call, so a reloaded `hostTools.extraForbiddenPaths` applies without a restart. */
	protectedPaths(): readonly string[];
}

export function watchGuardOf(input: {
	homeDir: string;
	workspaceDir: string;
	userHome?: string;
	extraForbiddenPaths?: () => readonly string[];
}): WatchGuard {
	const userHome = input.userHome ?? homedir();
	return {
		userHome,
		botHome: input.homeDir,
		workspaceDir: input.workspaceDir,
		protectedPaths: () =>
			protectedDirs(input.homeDir, userHome, input.extraForbiddenPaths?.() ?? [], input.workspaceDir),
	};
}

const inside = (dir: string, path: string): boolean =>
	path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/** The real path of an allowed watch root; throws an `Error` whose message says why `root` is refused. */
export function resolveWatchRoot(root: string, guard: WatchGuard): string {
	if (!isAbsolute(root)) throw new Error("must be an absolute path");
	let resolved: string;
	let isDirectory: boolean;
	try {
		resolved = realpathSync(root);
		isDirectory = statSync(resolved).isDirectory();
	} catch {
		throw new Error(`cannot be read: ${root}`);
	}
	if (!isDirectory) throw new Error("must be a directory");
	const userHome = realOrSelf(guard.userHome);
	if (resolved === userHome || !inside(userHome, resolved)) throw new Error("must be inside your home directory");
	if (guard.protectedPaths().some((path) => inside(path, resolved))) throw new Error("is inside a protected directory");
	if (inside(realOrSelf(guard.botHome), resolved) && !inside(realOrSelf(guard.workspaceDir), resolved)) {
		throw new Error("is inside the bot home but outside its workspace");
	}
	return resolved;
}

/** Reads an `fswatch` trigger; a field left out is inherited from `base` (`monitors update`). */
export function parseFsWatchTrigger(
	obj: Record<string, unknown>,
	base: FsWatchTrigger | undefined,
	guard: WatchGuard | undefined,
	fail: (message: string) => Error,
): FsWatchTrigger {
	if (guard === undefined) throw fail('trigger.kind "fswatch" is not available here');
	for (const key of Object.keys(obj)) {
		if (!["kind", "root", "debounceMs"].includes(key)) throw fail(`trigger: unknown field "${key}"`);
	}
	const root = obj.root ?? base?.root;
	if (typeof root !== "string" || !isAbsolute(root)) throw fail("trigger.root must be an absolute path");
	const debounceMs = obj.debounceMs ?? base?.debounceMs ?? FSWATCH_DEBOUNCE_DEFAULT_MS;
	if (
		typeof debounceMs !== "number" ||
		!Number.isInteger(debounceMs) ||
		debounceMs < FSWATCH_DEBOUNCE_MIN_MS ||
		debounceMs > FSWATCH_DEBOUNCE_MAX_MS
	) {
		throw fail(
			`trigger.debounceMs must be an integer between ${FSWATCH_DEBOUNCE_MIN_MS} and ${FSWATCH_DEBOUNCE_MAX_MS}`,
		);
	}
	try {
		resolveWatchRoot(root, guard);
	} catch (error) {
		throw fail(`trigger.root ${(error as Error).message}`);
	}
	return { kind: "fswatch", root: resolve(root), debounceMs };
}
