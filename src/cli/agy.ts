// `jabbu-pocket agy unblock` CLI 명령.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { escapeControl } from "../escape-control";
import { AgyAccountPool } from "../omp/agy-account-pool";
import { command, fail, out, parseUpTo, usageError, verbOf } from "./command";
import { loadConfigIfPresent } from "./home-config";
import { AGY_USAGE } from "./usage";

const ACCOUNT_ARG = /^(?:\*|[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;

/**
 * Unblocks the exhausted accounts of an `agent: "agy"` bot (`account`, or `*` for all) in the pool's state file, which
 * the daemon reads again before every pick.
 */
function unblock(args: string[], homeDir: string, now: () => number): void {
	const { positionals } = parseUpTo(1, "agy unblock", args, {}, AGY_USAGE);
	const account = positionals[0] ?? "*";
	if (!ACCOUNT_ARG.test(account)) usageError(`agy unblock: invalid account ${account}`, AGY_USAGE);
	if (!existsSync(homeDir)) fail(`agy unblock: home directory does not exist: ${escapeControl(homeDir)}`);
	const config = loadConfigIfPresent(homeDir);
	if (config?.agent !== "agy") fail('agy unblock: this bot does not run agy (config agent is not "agy")');
	const at = now();
	const pool = new AgyAccountPool({
		config: () => config.agyAccounts,
		// The daemon's own pool file (src/daemon/run.ts); `agyAccounts.statePath` replaces both.
		statePath: join(homeDir, "agy-quota-state.json"),
		now: () => at,
	});
	const cleared = pool.clearBlocked(account, at);
	// The pool only logs a failed save: read the file back so a block that stayed is not reported as cleared.
	const stuck = cleared.filter((name) => pool.isBlocked(name, at));
	if (stuck.length > 0) fail(`agy unblock: could not save the agy account state (still blocked: ${stuck.join(",")})`);
	out(`agy_unblocked accounts=${cleared.join(",") || "none"}`);
}

/** `jabbu-pocket agy unblock` 실행기. */
export const agyCommand = command((args: string[], homeDir: string, now: () => number = Date.now) => {
	const [sub, ...rest] = args;
	verbOf("agy", { unblock }, sub, AGY_USAGE)(rest, homeDir, now);
	return 0;
});
