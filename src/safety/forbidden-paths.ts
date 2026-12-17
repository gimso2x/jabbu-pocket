import { realpathSync } from "node:fs";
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
] as const;

/**
 * Subset of {@link PROTECTED_HOME_DIRS} safe for `agy` `read_file(...)` deny rules: narrows `.gemini` and drops
 * `.omp/agent` so `agy` can still read skills and rules under `~/.gemini/` and `~/.omp/agent/`.
 */
export const AGY_PROTECTED_HOME_DIRS = [
	".jabbu/secrets",
	".ssh",
	".gnupg",
	".aws",
	".agy-accounts",
	".git-credentials",
	".netrc",
	".config/gh",
	".config/gcloud",
	".npmrc",
	".kube",
	".docker",
	".gemini/oauth_creds.json",
	".gemini/antigravity-cli",
] as const;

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

/**
 * The real paths an upload must not come from: the bot home's `secrets`, the built-in credential stores under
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
		...PROTECTED_HOME_DIRS.map((rel) => join(userHome, rel)),
		...extra.map((path) => anchorProtectedPath(path, userHome, workspaceDir)),
	].map(realOrSelf);
}
