import { OmpDriverError } from "./driver";

export const RESERVED_ENV_PREFIXES = ["SLACK_", "DISCORD_", "JABBU_", "LD_", "DYLD_"] as const;

/**
 * Environment for the omp child: parent env minus keys starting with `SLACK_`, `DISCORD_`,
 * `JABBU_`, `LD_` or `DYLD_` (loader injection), plus caller extras (e.g. `OMP_WIKI_NOTE_DISABLE=1`).
 * Extras with a stripped prefix are rejected so the invariant cannot be bypassed.
 */
export function buildChildEnv(
	extras: Record<string, string> = {},
	base: Record<string, string | undefined> = process.env,
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(base)) {
		if (value === undefined) continue;
		if (RESERVED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
		env[key] = value;
	}
	for (const [key, value] of Object.entries(extras)) {
		if (RESERVED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
			throw new OmpDriverError("invalid_env", `child env extra "${key}" uses a reserved prefix`);
		}
		env[key] = value;
	}
	return env;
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
