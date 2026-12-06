import { APPLY_USAGE } from "./apply";
import { BRIEF_USAGE } from "./brief";
import { CHECK_BACKUP_MIGRATES_USAGE } from "./check-backup-migrates";
import { DASHBOARD_USAGE } from "./dashboard";
import { DELIVERIES_USAGE } from "./deliveries";
import { DRAIN_USAGE } from "./drain";
import { EVAL_USAGE } from "./eval";
import { GATES_USAGE } from "./gates";
import { INIT_USAGE } from "./init";
import { LANES_USAGE } from "./lanes";
import { MONITORS_USAGE } from "./monitors";
import { FOLLOWUP_USAGE, NOTIFY_USAGE } from "./notify";
import { OMP_USAGE } from "./omp";
import { ONBOARDING_USAGE } from "./onboarding";
import { QUOTA_USAGE } from "./quota";
import { RESTORE_USAGE } from "./restore";
import { SKILLMAP_USAGE } from "./skillmap";
import { SKILLS_USAGE } from "./skills";
import { TASKS_USAGE } from "./tasks";
import { TRACE_INPUTS_USAGE } from "./trace-inputs";
import { UNITS_USAGE } from "./units";
import { UPLOAD_USAGE } from "./upload";

const DAEMON_USAGE = `  daemon                         run the bot (single instance)
`;

const STATUS_USAGE = `  status [--json]                ledger counts, origins, omp version
`;

const DOCTOR_USAGE = `  doctor                         check home, secrets, omp, omp runtime, bun, Discord auth, backup bundle; then herdr --version and the herdr omp
                                 integration (herdr on), and ssh reach plus the herdr omp integration per dispatchHosts entry (integration
                                 and host lines are warnings and do not change the exit code)
`;

const GC_USAGE = `  gc [--dry-run]                 delete previous-epoch session dirs, idle thread origins and deleted-monitor origins older than sessionRetentionDays (default 30)
`;

const BACKUP_USAGE = `  backup [--keep N] [--max-bundle-bytes N]    consistent jabbu.db snapshot (VACUUM INTO), quick_check, retention: 14 days (one per day, all of the run's day) + stamp
                                 + sessions/config.json/workspace/scripts bundle (tar.gz, sha256 in the stamp) when they exist; the
                                 bundle source-bytes cap (sum of the sources, not the tar.gz size) defaults to 512MB (config maxBundleBytes, --max-bundle-bytes overrides)
                                 with config offsite {ssh, remoteDir, keep?}, a good backup is then copied off-site
                                 (exit 4 when only the off-site copy failed; the local backup and its stamp stay)
`;

const FREEZE_USAGE = `  freeze [--reason <t>]          write <home>/FROZEN: remote dispatch, monitor fires, new work lanes, running lanes' automatic
                                 re-prompts, pending autonomous rows (peer mentions, monitor and lane-directive rows), task
                                 reminders and skill reviews stop within seconds (owner chat turns keep
                                 working); a due 'at' monitor waits and fires once after unfreeze; the 'frozen' gate stays
                                 open until unfreeze
`;

const UNFREEZE_USAGE = `  unfreeze                       remove <home>/FROZEN
`;

const INJECT_USAGE = `  inject --origin discord/<dm|ch>/ID --as-owner --text <t> [--quoted <q>] [--thread <message id>] [--followup-id <id>]
                                 --followup-id closes that armed follow-up (\`followup arm\`) once the message is in the ledger
                                 while no daemon listens (a restart) it tries again every 2s for up to 3 minutes
`;

const RELOAD_USAGE = `  reload                         running daemon re-reads config.json (also SIGHUP): policy fields apply live,
                                 startup-bound fields are listed as restart_required; an invalid file changes nothing
`;

/** The whole command list (`jabbu-pocket --help`, and an unknown command). */
export const USAGE = `usage: jabbu-pocket <command> [--version]
${INIT_USAGE}${UNITS_USAGE}${UPLOAD_USAGE}${DAEMON_USAGE}${STATUS_USAGE}${DOCTOR_USAGE}${GC_USAGE}${BACKUP_USAGE}${FREEZE_USAGE}${UNFREEZE_USAGE}${GATES_USAGE}${INJECT_USAGE}${NOTIFY_USAGE}${FOLLOWUP_USAGE}${RELOAD_USAGE}${ONBOARDING_USAGE}${DRAIN_USAGE}${DELIVERIES_USAGE}${APPLY_USAGE}${OMP_USAGE}${QUOTA_USAGE}${RESTORE_USAGE}${CHECK_BACKUP_MIGRATES_USAGE}${MONITORS_USAGE}${TASKS_USAGE}${LANES_USAGE}${SKILLS_USAGE}${SKILLMAP_USAGE}${DASHBOARD_USAGE}${TRACE_INPUTS_USAGE}${EVAL_USAGE}${BRIEF_USAGE}`;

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
