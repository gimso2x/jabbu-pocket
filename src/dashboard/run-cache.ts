import { basename } from "node:path";
import type { ProcessRunner, RunProcessResult } from "../omp/process-runner-types";

/** How long a slow command's answer is reused. Numbers and listings may be this late; state changes ride other paths. */
export const SLOW_COMMAND_TTL_MS = 60_000;

/** The commands whose answers change slowly and cost a process each: the checkout's HEAD, user units, herdr (local or over ssh). */
const SLOW_COMMANDS = new Set(["git", "systemctl", "herdr", "ssh"]);

interface Entry {
	at: number;
	result: Promise<RunProcessResult>;
}

/**
 * Wraps `run` so a slow command runs at most once per {@link SLOW_COMMAND_TTL_MS}: the snapshot is rebuilt on every
 * poll, and each rebuild used to start herdr, ssh, systemctl and git again. A failed or timed-out run is reused too, so
 * an unreachable host is asked once a minute, not once per poll. Other commands pass through.
 */
export function cacheSlowCommands(run: ProcessRunner, now: () => number): ProcessRunner {
	const entries = new Map<string, Entry>();
	return (cmd, opts) => {
		if (!SLOW_COMMANDS.has(basename(cmd[0] ?? ""))) return run(cmd, opts);
		const key = JSON.stringify([cmd, opts.cwd ?? null]);
		const hit = entries.get(key);
		const at = now();
		if (hit !== undefined && at - hit.at >= 0 && at - hit.at < SLOW_COMMAND_TTL_MS) return hit.result;
		const result = run(cmd, opts);
		entries.set(key, { at, result });
		return result;
	};
}
