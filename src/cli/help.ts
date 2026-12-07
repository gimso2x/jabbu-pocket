import {
	BACKUP_USAGE,
	BRIEF_USAGE,
	DAEMON_USAGE,
	DASHBOARD_USAGE,
	DELIVERIES_USAGE,
	DOCTOR_USAGE,
	DRAIN_USAGE,
	EVAL_USAGE,
	FOLLOWUP_USAGE,
	FREEZE_USAGE,
	GATES_USAGE,
	GC_USAGE,
	INJECT_USAGE,
	MONITORS_USAGE,
	NOTIFY_USAGE,
	OMP_USAGE,
	QUOTA_USAGE,
	RELOAD_USAGE,
	RESTORE_USAGE,
	SKILLMAP_USAGE,
	SKILLS_USAGE,
	STATUS_USAGE,
	TASKS_USAGE,
	TRACE_INPUTS_USAGE,
	UNFREEZE_USAGE,
	UNITS_USAGE,
	UPLOAD_USAGE,
} from "./usage";

// The usage lines live in `./usage` (a leaf module): printing help must not load the command modules, whose imports
// reach the daemon, the dashboard and the ledger (§8 CLI cold start).

/** The whole command list (`jabbu-pocket --help`, and an unknown command). */
export { USAGE } from "./usage";

/**
 * Commands that did not answer `<cmd> --help` themselves, mapped to their usage lines. `init`, `apply`, `onboarding`,
 * `check-backup-migrates` and `lanes` read their own `--help`, so they are not listed.
 */
const COMMAND_USAGE: Readonly<Record<string, string>> = {
	daemon: DAEMON_USAGE,
	status: STATUS_USAGE,
	doctor: DOCTOR_USAGE,
	gc: GC_USAGE,
	backup: BACKUP_USAGE,
	freeze: FREEZE_USAGE,
	unfreeze: UNFREEZE_USAGE,
	gates: GATES_USAGE,
	inject: INJECT_USAGE,
	notify: NOTIFY_USAGE,
	followup: FOLLOWUP_USAGE,
	drain: DRAIN_USAGE,
	deliveries: DELIVERIES_USAGE,
	omp: OMP_USAGE,
	quota: QUOTA_USAGE,
	restore: RESTORE_USAGE,
	reload: RELOAD_USAGE,
	monitors: MONITORS_USAGE,
	tasks: TASKS_USAGE,
	skills: SKILLS_USAGE,
	skillmap: SKILLMAP_USAGE,
	dashboard: DASHBOARD_USAGE,
	"trace-inputs": TRACE_INPUTS_USAGE,
	eval: EVAL_USAGE,
	brief: BRIEF_USAGE,
	units: UNITS_USAGE,
	upload: UPLOAD_USAGE,
};

/** `usage:` text of `<command> --help` (exactly that one argument), or undefined when the command is not one of the listed ones. */
export function commandHelp(command: string | undefined, rest: readonly string[]): string | undefined {
	if (command === undefined || rest.length !== 1 || rest[0] !== "--help") return undefined;
	const usage = Object.hasOwn(COMMAND_USAGE, command) ? COMMAND_USAGE[command] : undefined;
	return usage === undefined ? undefined : `usage:\n${usage}`;
}
