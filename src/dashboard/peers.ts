import type { JabbuConfig } from "../config";
import { resolvePeer } from "./peer-config";

/** Another install whose monitors, open turns and bot health the dashboard reads (config `dashboard.peerHomes`), read-only. */
export interface PeerInstall {
	name: string;
	home: string;
	/** The remote host (`alias` or `user@host`) when the peer lives off-host; absent for a same-host peer. */
	ssh?: string;
	/** The peer's own `workspaceDir` (procedure file root); `<home>/workspace` when its config could not be read. */
	workspaceDir: string;
	/** The peer's zone; the dashboard's when its config could not be read. */
	timezone: string;
	/** Why the peer's config.json was not used, one masked-by-caller line; absent when it was read. */
	configError?: string;
}

/**
 * Each peer's workspace and zone from `<home>/config.json` (no token files read). A peer without a readable config
 * still gets its monitors listed, with `<home>/workspace` and the dashboard's zone, and the reason in `configError`.
 * A peer with `ssh` is never opened on this host's filesystem; its workspace is `<home>/workspace` and its zone is
 * the dashboard's, and the ssh probe supplies its health.
 */
export function resolvePeers(dashboard: JabbuConfig["dashboard"], timezone: string): PeerInstall[] {
	return (dashboard?.peerHomes ?? []).map(({ name, home, ssh }) => resolvePeer(name, home, timezone, ssh));
}
