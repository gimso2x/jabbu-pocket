import { defaultHomeDir } from "../config";
import { createLogger } from "../log";
import { redact } from "../redact";
import { recordOpsChange } from "../review/weekly-draft";
import { loadConfigIfPresent } from "./home-config";

/**
 * Records a successful CLI `skills rollback` in the ops ledger, so a later retro does not see the restored skill as
 * unregistered noise. The home is resolved from the environment like the CLI entry point does. A home without a config
 * has no ledger to write to, and a config that cannot be read only warns: neither ever fails (or undoes) the rollback
 * itself. Only success records — a refused or failed rollback records nothing.
 */
export function recordSkillRollback(env: Record<string, string | undefined>, name: string): void {
	let config: ReturnType<typeof loadConfigIfPresent>;
	try {
		config = loadConfigIfPresent(defaultHomeDir(env), { checkTokens: false });
	} catch (error) {
		process.stderr.write(
			`skills rollback: ops change not recorded: ${error instanceof Error ? error.message : String(error)}\n`,
		);
		return;
	}
	if (config === undefined) return;
	recordOpsChange(
		createLogger({
			sink: (line) => process.stderr.write(`${line}\n`),
			clock: { now: Date.now },
			redact,
			minLevel: "warn",
		}),
		config,
		{ name, action: "rollback" },
		Date.now(),
	);
}
