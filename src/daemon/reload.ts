import { CLI, type ConfigWarning, type JabbuConfig, LIVE, RESTART } from "../config";
import { asRecord } from "../config-schema";
import { applyLiveChannelsReload } from "./discord-policy";

/**
 * Config reload without a restart: `jabbu-pocket reload` or SIGHUP re-reads config.json. Policy fields apply live
 * (`channels.discord`'s connection keys too); restart-bound ones are only reported, and an invalid file changes nothing.
 */

const fieldsOf = <K extends string>(declared: Record<K, unknown>): K[] => Object.keys(declared) as K[];
/** The settings by reload class, as `config-keys.ts` declares them. */
export const LIVE_FIELDS = fieldsOf(LIVE);
export const RESTART_FIELDS = fieldsOf(RESTART);
export const CLI_FIELDS = fieldsOf(CLI);

/** Key order in the file is not a change: every object's keys are sorted, so reordering keys inside `dashboard` / `dispatchHosts` / `lanes` reports no phantom change or restart. */
const sortKeys = (_key: string, value: unknown): unknown => {
	const record = asRecord(value);
	return record === undefined ? value : Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1)));
};
/** Whether two loaded config values differ, compared as JSON. */
const differs = (a: unknown, b: unknown): boolean => JSON.stringify(a, sortKeys) !== JSON.stringify(b, sortKeys);

export interface ReloadPlan {
	/** The config the daemon runs with after the reload: live fields from the new file, everything else unchanged. */
	next: JabbuConfig;
	changed: string[];
	restartRequired: string[];
	cli: string[];
}

/** What `jabbu-pocket reload` (IPC op `reload`) answers. */
export type ReloadResult =
	| { ok: true; changed: string[]; restartRequired: string[]; cli: string[]; warnings: ConfigWarning[] }
	| { ok: false; error: string; partial?: true };
export const currentReloadStep = { field: "unknown" }; // live field being applied (reloadConfig is synchronous)
export function runStep(field: string, apply: () => void): void {
	currentReloadStep.field = field;
	apply();
}

export function planReload(current: JabbuConfig, fresh: JabbuConfig): ReloadPlan {
	const next: JabbuConfig = { ...current };
	const changed: string[] = [];
	for (const field of LIVE_FIELDS) {
		if (!differs(current[field], fresh[field])) continue;
		changed.push(field);
		if (fresh[field] === undefined) delete next[field];
		else Object.assign(next, { [field]: fresh[field] });
	}
	const restartRequired = RESTART_FIELDS.filter((field) => differs(current[field], fresh[field]));
	changed.push(...applyLiveChannelsReload(next, current, fresh, restartRequired));
	return {
		next,
		changed,
		restartRequired,
		cli: CLI_FIELDS.filter((field) => differs(current[field], fresh[field])),
	};
}
