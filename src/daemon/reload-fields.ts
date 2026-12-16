// The reload field classification (which `config.json` keys the running daemon re-reads, which are boot-bound, which
// only the CLI reads) — `./reload` re-exports and judges with these; moved out to keep it within the size ratchet.

import type { JabbuConfig } from "../config";

export function copyConfigField<K extends keyof JabbuConfig>(dst: JabbuConfig, src: JabbuConfig, key: K): void {
	dst[key] = src[key];
}

/** Read by the running daemon on every use (after reload: the next inbound, card, answer, omp child or sweep). */
export const LIVE_FIELDS = [
	"dispatchPool",
	"dispatchHosts",
	"recordsRepo",
	// Each new [TASK] and lane start reads it through a getter (`idStart`), never a captured copy.
	"idStart",
	"workerOmpArgs",
	// Each new [TASK] and each agy resume reads it (`DispatchToolDeps.workerAgy`).
	"workerAgy",
	// Account pool order/dir for `agent: "agy"`; read on each child spawn or turn-start check.
	"agyAccounts",
	"herdrBoard",
	"taskAutoLand",
	"restartNotice",
	// The release notice reads it on every sweep before it asks the remote (`DaemonReleaseNotice`).
	"releaseNotice",
	"recallEnabled",
	"peerHopLimit",
	// The peer silence sweep and the call recording read it after every reload.
	"peerSilenceAlert",
	// Every upload reads `hostTools.extraForbiddenPaths` through a getter (`daemon-host-tools`), never a captured copy.
	"hostTools",
	// Every note write reads it, so an added or removed block turns the notes on or off.
	"wikiNotes",
	"costCap",
	// A-1: the stall sweep reads `turnTimeouts` per sweep through a getter (`MailboxDeps.turnTimeouts`).
	"turnTimeouts",
	// Each new conversation turn reads it through a getter (`coldResumeRotateTokens`), never a captured copy.
	"coldResumeRotateTokens",
	"quotaGate",
	// The daemon's sweep reads cron and since on every beat, so adding, changing or removing the block applies at once.
	"morningBrief",
	// The routines sweep re-reads the block on every tick (`DaemonRoutines`), so a change applies without a restart.
	"routines",
	// Each `!council` command reads it when it starts, never a captured copy.
	"council",
	// The lane manager reads `lanes.models` at every lane start.
	"lanes",
	// Each `!preset`/`jabbu_set_preset` and the per-child overrides read it live, so a reload changes the list and the settings at once.
	"presets",
] as const satisfies ReadonlyArray<keyof JabbuConfig>;

/** Bound when the daemon starts (tokens, socket, omp children, scheduler). */
export const RESTART_FIELDS = [
	// The owner of each platform: the adapters and the approval broker take it when they start. Discord's connection
	// policy keys (`guildIds`, `mentionFreeChannels`, `requireMention`, `idleThreadArchive`) still apply on reload (`./discord-policy.ts`).
	"channels",
	"ompExecutable",
	"ompProfile",
	// The file's path; its contents are read by each new omp child, so editing the file needs no restart.
	"ompConfigOverlay",
	"workspaceDir",
	// Day keys, prompts and monitor tool descriptions take it when the daemon starts.
	"timezone",
	// The safety floors text is pinned per conversation epoch and built when a child spawns, with the language fixed at boot.
	"promptLanguage",
	"agent",
	"agyExecutable",
	"model",
	"thinking",
	"idleTimeoutMinutes",
	// The approval broker takes its wait when the daemon builds it.
	"approvalTimeoutMinutes",
	// Read when the daemon builds the router, like the idle time itself.
	"idleKeepResident",
	// The lane manager and the [TASK] tool deps take the ceiling when the daemon starts.
	"hostSessionCeiling",
	// The daemon reads it only to decide whether the `offsite_age` gate exists; the CLI re-reads it on every run.
	"offsite",
	// The dispatch tool schema and the [TASK] sweeper are decided when the daemon starts.
	"herdr",
	// Read only when the `jabbu-pocket dashboard` service starts.
	"dashboard",
] as const satisfies ReadonlyArray<keyof JabbuConfig>;

/**
 * Read by the CLI levers on every run (`jabbu-pocket gc` / `jabbu-pocket backup` load config.json themselves, `jabbu-pocket apply`
 * reads `apply`), so a change needs no daemon action. The daemon reads only `maxBundleBytes`, once, for its first-boot
 * backup (`#bootBackup`); a changed value reaches that backup after a restart.
 */
export const CLI_FIELDS = ["sessionRetentionDays", "maxBundleBytes", "apply"] as const satisfies ReadonlyArray<
	keyof JabbuConfig
>;

/** Key order in the file is not a change: sort object keys (recursively) before comparing, so reordering keys inside `dashboard` / `dispatchHosts` / `lanes` reports no phantom change or restart. */
const canonical = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(canonical);
	if (value === null || typeof value !== "object") return value;
	const record = value as Record<string, unknown>;
	return Object.fromEntries(
		Object.keys(record)
			.sort()
			.map((key) => [key, canonical(record[key])]),
	);
};

/** Whether two loaded config values differ, ignoring object key order. */
export function differs(a: unknown, b: unknown): boolean {
	return JSON.stringify(canonical(a)) !== JSON.stringify(canonical(b));
}
