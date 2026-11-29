import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** Credential stores under the user's home no upload may come from (the bot home's `secrets` is added per call). */
const PROTECTED_HOME_DIRS = [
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
];

/** The real path of `path`; a path that is not there stays as given. */
export function realOrSelf(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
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
	const anchor = (path: string): string => {
		if (path.startsWith("~/")) return join(userHome, path.slice(2));
		if (isAbsolute(path) || workspaceDir === undefined) return path;
		return join(workspaceDir, path);
	};
	return [join(homeDir, "secrets"), ...PROTECTED_HOME_DIRS.map((rel) => join(userHome, rel)), ...extra.map(anchor)].map(
		realOrSelf,
	);
}
