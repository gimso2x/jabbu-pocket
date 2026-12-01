// The reload field classification (which `config.json` keys the running daemon re-reads, which are boot-bound, which
// only the CLI reads) — `./reload` re-exports and judges with these; moved out to keep it within the size ratchet.

import type { JabbuConfig } from "../config";

/** Read by the running daemon on every use (after reload: the next inbound, card, answer, omp child or sweep). */
export const LIVE_FIELDS = [
	"ownerSilenceFallbackMinutes",
	"dispatchHosts",
	"recordsRepo",
	// Each new [TASK] and lane start reads it through a getter (`idStart`), never a captured copy.
	"idStart",
	"workerOmpArgs",
	// Each new [TASK] and each agy resume reads it (`DispatchToolDeps.workerAgy`).
	"workerAgy",
	// Account pool order/dir for `agent: "agy"`; read on each child spawn or turn-start check.
	"agyAccounts",
	// Each new agy session and each resume passes them (`AgyOmpDriverOptions.mcpServers`); a live conversation keeps its own.
	"agyMcpServers",
	"herdrBoard",
	"taskAutoLand",
	"restartNotice",
	"recallEnabled",
	"peerHopLimit",
	// The peer silence sweep and the call recording read it after every reload.
	"peerSilenceAlert",
	// Every upload reads `hostTools.extraForbiddenPaths` through a getter (`daemon-host-tools`), never a captured copy.
	"hostTools",
	// Every note write reads it, so an added or removed block turns the notes on or off.
	"wikiNotes",
	"costCap",
	// Each new conversation turn reads it through a getter (`coldResumeRotateTokens`), never a captured copy.
	"coldResumeRotateTokens",
	"quotaGate",
	"opsPanel",
	// The daemon's sweep reads cron and since on every beat, so adding, changing or removing the block applies at once.
	"morningBrief",
	// The lane manager reads `lanes.models` at every lane start.
	"lanes",
	// The candidate pass reads it on every sweep.
	"candidates",
	// The `#ops` panel reads `dashboard.usageLimits` on every collection; the server fields are read only when the
	// `jabbu-pocket dashboard` service starts. `applyDashboardReload` splits the field, so a server-only change
	// is restart-bound, not live — the field stays listed here so the live subfield is still reported.
	"dashboard",
] as const satisfies ReadonlyArray<keyof JabbuConfig>;

/** Bound when the daemon starts (tokens, socket, omp children, scheduler). */
export const RESTART_FIELDS = [
	// The owner of each platform: the adapters and the approval broker take it when they start. Discord's connection
	// policy keys (`guildIds`, `mentionFreeChannels`, `requireMention`) still apply on reload (`./discord-policy.ts`).
	"channels",
	"ompExecutable",
	"ompProfile",
	// The file's path; its contents are read by each new omp child, so editing the file needs no restart.
	"ompConfigOverlay",
	"workspaceDir",
	// Day keys, prompts and monitor tool descriptions take it when the daemon starts.
	"timezone",
	"agent",
	"agyExecutable",
	"model",
	"thinking",
	"idleTimeoutMinutes",
	// Read when the daemon builds the router, like the idle time itself.
	"idleKeepResident",
	// The lane manager and the [TASK] tool deps take the ceiling when the daemon starts.
	"hostSessionCeiling",
	// The daemon reads it only to decide whether the `offsite_age` gate exists; the CLI re-reads it on every run.
	"offsite",
	// The dispatch tool schema and the [TASK] sweeper are decided when the daemon starts.
	"herdr",
] as const satisfies ReadonlyArray<keyof JabbuConfig>;

/**
 * Read by the CLI levers on every run (`jabbu-pocket gc` / `jabbu-pocket backup` load config.json themselves, `jabbu-pocket apply`
 * reads `apply`), so a change needs no daemon action. The daemon reads only `maxBundleBytes`, once, for its first-boot
 * backup (`#bootBackup`); a changed value reaches that backup after a restart.
 */
export const CLI_FIELDS = ["sessionRetentionDays", "maxBundleBytes", "apply"] as const satisfies ReadonlyArray<
	keyof JabbuConfig
>;

/**
 * `dashboard` is split across the reload classes: only `usageLimits` is live (the #ops panel reads it on every
 * collection), while the server fields (`port`, `bind`, `allowedHosts`, `peerHomes`, `channelNames`, `opsStatus`,
 * `herdrWebUrl`) are read only when the `jabbu-pocket dashboard` service starts. A server-only change is therefore
 * restart-bound — and the file is not recorded last-good — never reported as applied. Mirrors
 * `applyLiveChannelsReload`: mutates `next`/`restartRequired`, returns the added `changed` entries.
 */
export function applyDashboardReload(
	next: JabbuConfig,
	current: JabbuConfig,
	fresh: JabbuConfig,
	restartRequired: string[],
): string[] {
	const serverOf = (dashboard: JabbuConfig["dashboard"]): Record<string, unknown> => {
		if (dashboard === undefined) return {};
		const { usageLimits: _live, ...server } = dashboard;
		return server;
	};
	const live = JSON.stringify(current.dashboard?.usageLimits) !== JSON.stringify(fresh.dashboard?.usageLimits);
	const server = JSON.stringify(serverOf(current.dashboard)) !== JSON.stringify(serverOf(fresh.dashboard));
	if (!live && !server) return [];
	if (live) {
		const merged: Record<string, unknown> = serverOf(current.dashboard);
		if (fresh.dashboard?.usageLimits !== undefined) merged.usageLimits = fresh.dashboard.usageLimits;
		if (Object.keys(merged).length === 0) delete next.dashboard;
		else next.dashboard = merged as NonNullable<JabbuConfig["dashboard"]>;
	}
	if (server) restartRequired.push("dashboard");
	return live ? ["dashboard"] : [];
}
