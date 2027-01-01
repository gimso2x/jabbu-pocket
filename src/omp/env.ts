import { OmpDriverError } from "./driver";

export const RESERVED_ENV_PREFIXES = ["SLACK_", "DISCORD_", "JABBU_", "LD_", "DYLD_"] as const;

/**
 * Forced (not defaulted) for omp children without a tty: an inherited `GIT_EDITOR=vim` or HTTPS password prompt
 * hangs a headless turn. `false` (never `true`) makes git refuse with its own message instead of approving an
 * unread rebase plan or reusing a commit message; explicit caller `extras` still win.
 */
export const NONINTERACTIVE_GIT_ENV: Readonly<Record<string, string>> = {
	GIT_EDITOR: "false",
	GIT_SEQUENCE_EDITOR: "false",
	GIT_TERMINAL_PROMPT: "0",
	GCM_INTERACTIVE: "Never",
};

const CREDENTIAL_ENV_MARKERS = [
	"_API_KEY",
	"_TOKEN",
	"_SECRET",
	"_ACCESS_KEY",
	"_PRIVATE_KEY",
	"_CREDENTIAL",
	"_CREDENTIALS",
	"PASSWORD",
	"PASSWD",
	"_AUTH_TOKEN",
	"_BEARER",
] as const;

const CREDENTIAL_ENV_EXACT = new Set([
	"API_KEY",
	"TOKEN",
	"SECRET",
	"CREDENTIALS",
	"AUTHORIZATION",
	"AUTH_HEADER",
	"DATABASE_URL",
]);

function isCredentialEnvKey(key: string): boolean {
	const upper = key.toUpperCase();
	if (CREDENTIAL_ENV_EXACT.has(upper) || upper.endsWith("_KEY")) return true;
	return CREDENTIAL_ENV_MARKERS.some((marker) => upper.includes(marker));
}

function buildFilteredChildEnv(
	extras: Record<string, string>,
	base: Record<string, string | undefined>,
	scrubCredentials: boolean,
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(base)) {
		if (value === undefined) continue;
		if (RESERVED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
		if (scrubCredentials && isCredentialEnvKey(key)) continue;
		env[key] = value;
	}
	if (!scrubCredentials) Object.assign(env, NONINTERACTIVE_GIT_ENV);
	for (const [key, value] of Object.entries(extras)) {
		if (RESERVED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
			throw new OmpDriverError("invalid_env", `child env extra "${key}" uses a reserved prefix`);
		}
		env[key] = value;
	}
	return env;
}

/**
 * Environment for the omp child: parent env minus keys starting with `SLACK_`, `DISCORD_`,
 * `JABBU_`, `LD_` or `DYLD_` (loader injection), non-interactive git defaults (`NONINTERACTIVE_GIT_ENV`, overriding
 * inherited values so editors/prompts cannot hang headless runs), plus caller extras (e.g. `OMP_WIKI_NOTE_DISABLE=1`).
 * Extras with a stripped prefix are rejected so the invariant cannot be bypassed.
 */
export function buildChildEnv(
	extras: Record<string, string> = {},
	base: Record<string, string | undefined> = process.env,
): Record<string, string> {
	return buildFilteredChildEnv(extras, base, false);
}

/**
 * Environment for non-authenticated children (`docker`, `--version`, local read-only `git`, `tar`):
 * applies `buildChildEnv`'s reserved-prefix filter and also strips credential-bearing parent variables
 * (including marker-less `*_KEY` names like `AZURE_ANTHROPIC_KEY` and `FAL_KEY`). Caller extras pass through.
 */
export function buildScrubbedChildEnv(
	extras: Record<string, string> = {},
	base: Record<string, string | undefined> = process.env,
): Record<string, string> {
	return buildFilteredChildEnv(extras, base, true);
}

/**
 * The env of a bot omp child under config `ompProfile`: `OMP_PROFILE=<profile>` and no inherited `PI_CODING_AGENT_DIR`
 * (omp would take that agent dir over the profile's). Without a profile `env` itself is returned, unchanged.
 */
export function withOmpProfile(env: Record<string, string>, profile: string | undefined): Record<string, string>;
export function withOmpProfile(
	env: Record<string, string | undefined>,
	profile: string | undefined,
): Record<string, string | undefined>;
export function withOmpProfile(
	env: Record<string, string | undefined>,
	profile: string | undefined,
): Record<string, string | undefined> {
	if (profile === undefined) return env;
	const { PI_CODING_AGENT_DIR: _dropped, ...rest } = env;
	return { ...rest, OMP_PROFILE: profile };
}
