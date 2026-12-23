/**
 * Local read-only git hardening helpers (`oh-my-pi 0eef788d` pattern).
 * Blocks repository-configured programs (`core.fsmonitor`, `log.showSignature`, `filter.*`,
 * `lfs.*.clean`) and lazy remote fetches (`GIT_NO_LAZY_FETCH`, `GIT_ALLOW_PROTOCOL`) on local reads.
 * Do not apply `LOCAL_GIT_READ_ENV` to remote `fetch`/`push`/`ls-remote` runners.
 */

export const LOCAL_GIT_READ_ARGS = ["-c", "core.fsmonitor=false", "-c", "log.showSignature=false"] as const;

/**
 * A `git replace` ref shows one object as another, while a push still sends the real one: every git the lane code runs
 * (or starts through a check or gh) and every local read below sees real objects. Not set for the lane workers.
 */
export const NO_REPLACE_ENV: Readonly<Record<string, string>> = { GIT_NO_REPLACE_OBJECTS: "1" };

/** OCI git 2.43 ignores `GIT_NO_LAZY_FETCH`; empty `GIT_ALLOW_PROTOCOL` blocks fetches on older git too. */
export const LOCAL_GIT_READ_ENV: Readonly<Record<string, string>> = {
	...NO_REPLACE_ENV,
	GIT_NO_LAZY_FETCH: "1",
	GIT_ALLOW_PROTOCOL: "",
};

/** Config pattern matching programs `git status` may invoke through clean/smudge filters or LFS extensions. */
export const STATUS_FILTER_CONFIG_PATTERN = "^(filter\\.|lfs\\..*\\.clean$)";

const UNTRUSTED_SCOPES = new Set(["local", "worktree", "submodule"]);
const TRUSTED_SCOPES = new Set(["system", "global", "command"]);
const GLOBAL_VALUE_FLAGS = new Set(["-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);
const GLOBAL_BOOL_FLAGS = new Set([
	"--no-pager",
	"--paginate",
	"--bare",
	"--no-replace-objects",
	"--literal-pathspecs",
	"--glob-pathspecs",
	"--noglob-pathspecs",
	"--icase-pathspecs",
	"--no-optional-locks",
	"--no-lazy-fetch",
]);

/**
 * If `args` invokes `git status`, returns the effective repository directory (last `-C <dir>`,
 * or `"."` when no `-C` was given). Otherwise returns `undefined`.
 */
export function extractGitStatusRepoDir(args: readonly string[]): string | undefined {
	let repoDir: string | undefined;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i] ?? "";
		if (arg === "--") return undefined;
		if (arg === "-C") {
			repoDir = args[i + 1];
			i += 1;
			continue;
		}
		if (arg.startsWith("-C") && arg.length > 2) {
			repoDir = arg.slice(2);
			continue;
		}
		if (GLOBAL_VALUE_FLAGS.has(arg)) {
			i += 1;
			continue;
		}
		if (
			arg.startsWith("--git-dir=") ||
			arg.startsWith("--work-tree=") ||
			arg.startsWith("--namespace=") ||
			arg.startsWith("--super-prefix=") ||
			arg.startsWith("--config-env=") ||
			(arg.startsWith("-c") && arg.length > 2)
		) {
			continue;
		}
		if (GLOBAL_BOOL_FLAGS.has(arg)) continue;
		if (arg.startsWith("-")) return undefined;
		return arg === "status" ? (repoDir ?? ".") : undefined;
	}
	return undefined;
}

interface FilterSetting {
	fromRepository: boolean;
	trusted: { hasValue: boolean; value: string } | undefined;
}

/**
 * Parses `git config --show-scope -z --get-regexp '^(filter\.|lfs\..*\.clean$)'` output and returns
 * `-c` overrides that neutralize repository-defined filter drivers while preserving user/system filters
 * (unless the repository defines an `lfs.*.clean` extension that user LFS itself would invoke).
 */
export function parseRepoFilterOverrides(configOut: string): string[] | { error: string } {
	if (configOut === "") return [];
	const parts = configOut.split("\0");
	if (parts.at(-1) === "") parts.pop();
	if (parts.length % 2 !== 0) {
		return { error: "git config --show-scope -z returned malformed output" };
	}

	const filters = new Map<string, FilterSetting>();
	let untrustedLfsExtension = false;

	for (let i = 0; i < parts.length; i += 2) {
		const scope = parts[i] ?? "";
		const entry = parts[i + 1] ?? "";
		const nl = entry.indexOf("\n");
		const key = nl === -1 ? entry : entry.slice(0, nl);
		const value = nl === -1 ? "" : entry.slice(nl + 1);
		const hasValue = nl !== -1;
		const lowerKey = key.toLowerCase();

		if (UNTRUSTED_SCOPES.has(scope) && lowerKey.startsWith("lfs.") && lowerKey.endsWith(".clean")) {
			untrustedLfsExtension = true;
			continue;
		}
		if (!lowerKey.startsWith("filter.")) continue;

		const rest = key.slice("filter.".length);
		const lastDot = rest.lastIndexOf(".");
		if (lastDot <= 0 || lastDot === rest.length - 1) continue;
		const driver = rest.slice(0, lastDot);
		const setting = rest.slice(lastDot + 1).toLowerCase();

		const mapKey = `${driver}\0${setting}`;
		let current = filters.get(mapKey);
		if (current === undefined) {
			current = { fromRepository: false, trusted: undefined };
			filters.set(mapKey, current);
		}
		if (UNTRUSTED_SCOPES.has(scope)) {
			current.fromRepository = true;
		} else if (TRUSTED_SCOPES.has(scope)) {
			current.trusted = { hasValue, value };
		}
	}

	const overrides: string[] = [];
	const sortedKeys = [...filters.keys()].sort();
	for (const mapKey of sortedKeys) {
		const info = filters.get(mapKey);
		if (info === undefined || (!info.fromRepository && !untrustedLfsExtension)) continue;
		const sep = mapKey.indexOf("\0");
		const driver = mapKey.slice(0, sep);
		const setting = mapKey.slice(sep + 1);
		if (driver.includes("\n") || driver.includes("=")) {
			return { error: `cannot safely override git filter driver name: ${JSON.stringify(driver)}` };
		}
		const fullKey = `filter.${driver}.${setting}`;
		if (info.trusted !== undefined && !untrustedLfsExtension) {
			overrides.push("-c", info.trusted.hasValue ? `${fullKey}=${info.trusted.value}` : fullKey);
		} else if (setting === "required") {
			overrides.push("-c", `${fullKey}=false`);
		} else {
			overrides.push("-c", `${fullKey}=`);
		}
	}
	return overrides;
}
