import {
	backgroundResumeLine,
	buildFloorsPrompt,
	buildWorkerFloorsPrompt,
	type FloorsSurface,
	JABBU_BUN,
	JABBU_MAIN,
	peerTouchedTurnNotice,
} from "../../src/safety/prompt";
import type { PromptLanguage } from "../../src/safety/prompt-language";

const SECRETS = "/tmp/jabbu-floors-home/secrets";
const DM = "discord/dm/200000000000000001";
const THREAD = "discord/ch/300000000000000001/t/400000000000000001";
const SURFACE: FloorsSurface = {
	timezone: { name: "Asia/Seoul", offset: "+09:00" },
	peers: [{ name: "봇", mention: "<@5>" }],
	inlineChannel: true,
	onboarding: "ONBOARDING-LINE",
};

/** Every floors text the prompt builders can give for the fixed inputs below, by scenario name; `language` undefined = the default. */
export function floorsScenarios(language?: PromptLanguage): Record<string, string> {
	// The resume line names the detached CLI call for the daemon home (`jabbuCli(process.env)`), so a developer
	// shell's `JABBU_HOME` would change these texts (and the golden hashes pinned from them) per machine. Build
	// with it unset: the pinned text is the env-independent one any plain checkout produces, CI included.
	const home = process.env.JABBU_HOME;
	delete process.env.JABBU_HOME;
	try {
		return Object.fromEntries(
			Object.entries(rawScenarios(language)).map(([name, text]) => [
				name,
				// The bun and checkout paths differ per machine.
				text.replaceAll(JABBU_MAIN, "<MAIN>").replaceAll(JABBU_BUN, "<BUN>"),
			]),
		);
	} finally {
		if (home !== undefined) process.env.JABBU_HOME = home;
	}
}

function rawScenarios(language?: PromptLanguage): Record<string, string> {
	const extra = language === undefined ? [] : [language];
	const floors = (
		origin: string | undefined,
		herdr: boolean,
		ownerDialogs: boolean,
		peerTouched: boolean,
		surface: FloorsSurface,
		hostTools: boolean,
	) =>
		(buildFloorsPrompt as (...args: unknown[]) => string)(
			SECRETS,
			origin,
			herdr,
			ownerDialogs,
			peerTouched,
			surface,
			hostTools,
			...extra,
		);
	return {
		noOrigin: floors(undefined, false, false, false, {}, false),
		dmAskable: floors(DM, true, true, false, SURFACE, true),
		dmForbidden: floors(DM, false, false, false, { timezone: SURFACE.timezone }, true),
		dmNoHostTools: floors(DM, false, true, false, {}, false),
		dmNoZone: floors(DM, false, false, false, {}, true),
		threadPeerTouched: floors(THREAD, true, true, true, { peers: SURFACE.peers }, true),
		threadNoLane: floors(THREAD, false, true, false, { noLaneChannel: true }, true),
		lane: floors("lane/L-1", false, true, false, { lanePlatform: "discord", laneCwd: "/tmp/lane-wt" }, true),
		monitor: floors("monitor/m1", false, false, false, {}, true),
		worker: (buildWorkerFloorsPrompt as (...args: unknown[]) => string)(
			SECRETS,
			{ branch: "lane/x", worktree: "/tmp/wt" },
			...extra,
		),
		peerNotice: (peerTouchedTurnNotice as (...args: unknown[]) => string)(DM, ...extra),
		resume: (backgroundResumeLine as (...args: unknown[]) => string | undefined)(THREAD, {}, ...extra) ?? "",
	};
}
