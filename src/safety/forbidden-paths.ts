import { readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** Credential stores under the user's home no upload may come from (the bot home's `secrets` is added per call). */
export const PROTECTED_HOME_DIRS = [
	".jabbu/secrets",
	".ssh",
	".gnupg",
	".aws",
	".omp/agent",
	".agy-accounts",
	".gemini",
	".git-credentials",
	".netrc",
	".config/gh",
	".config/gcloud",
	".npmrc",
	".kube",
	".docker",
	".codex",
	".claude",
	".claude.json",
] as const;

const FORBIDDEN_ENV_BASENAMES: ReadonlySet<string> = new Set([
	".env",
	".env.local",
	".env.development",
	".env.development.local",
	".env.production",
	".env.production.local",
	".env.test",
	".env.test.local",
	".env.staging",
	".env.staging.local",
	".envrc",
]);
const FORBIDDEN_ENV_BACKUP_RE =
	/^\.env(?:\.(?:local|development|production|test|staging))?\.(?:bak.*|backup.*|pre-docker-migrate\..+)$/;

/**
 * True when `name` is a secret-bearing project `.env` file or backup copy (`.env.bak*`, `.env.pre-docker-migrate.*`).
 * NFKC + lowercase folds Unicode case-fold lookalikes (e.g. APFS `ſ` → `s`). Templates (`.env.example`, `.env.sample`,
 * `.env.template`) and lookalikes (`env.bak`) stay allowed.
 */
export function isForbiddenEnvBasename(name: string): boolean {
	const folded = name.normalize("NFKC").toLowerCase();
	return FORBIDDEN_ENV_BASENAMES.has(folded) || FORBIDDEN_ENV_BACKUP_RE.test(folded);
}

/** The real path of `path`; a path that is not there stays as given. */
export function realOrSelf(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** Resolves `~/…` against `userHome`, relative entries against `workspaceDir` (or cwd), and keeps absolute paths. */
export function anchorProtectedPath(path: string, userHome: string, workspaceDir?: string): string {
	if (path === "~") return userHome;
	if (path.startsWith("~/")) return join(userHome, path.slice(2));
	if (isAbsolute(path) || workspaceDir === undefined) return path;
	return join(workspaceDir, path);
}

/** `secrets` of every bot home by name under `userHome`: `~/.jabbu` and each named install's `~/.jabbu-<name>`. */
function botSecretsDirs(userHome: string): string[] {
	try {
		return readdirSync(userHome)
			.filter((name) => name.startsWith(".jabbu"))
			.map((name) => join(userHome, name, "secrets"));
	} catch {
		// catch-ok: a user home that cannot be listed names no other bot; the fixed stores below still count
		return [];
	}
}

/**
 * The real paths an upload must not come from: the `secrets` of this bot's home and of every other bot home, the built-in credential stores under
 * `userHome`, and `extra` (`~/…` against `userHome`, a relative entry against `workspaceDir` — upload paths
 * resolve there too — an absolute entry as given). Each is compared after resolving symlinks. Without a workspace
 * (web upload, dashboard overlay) a relative entry stays relative and resolves against the process working directory.
 */
export function protectedDirs(
	homeDir: string,
	userHome: string,
	extra: readonly string[] = [],
	workspaceDir?: string,
): string[] {
	return [
		join(homeDir, "secrets"),
		...botSecretsDirs(userHome),
		...PROTECTED_HOME_DIRS.map((rel) => join(userHome, rel)),
		...extra.map((path) => anchorProtectedPath(path, userHome, workspaceDir)),
	].map(realOrSelf);
}
