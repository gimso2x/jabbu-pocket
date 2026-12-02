import type { JabbuConfig } from "../config";
import { resolvePeer } from "./peer-config";

/** Another install on this host whose monitors and open turns the dashboard reads (config `dashboard.peerHomes`), read-only. */
export interface PeerInstall {
	name: string;
	home: string;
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
 */
export function resolvePeers(dashboard: JabbuConfig["dashboard"], timezone: string): PeerInstall[] {
	return (dashboard?.peerHomes ?? []).map(({ name, home }) => resolvePeer(name, home, timezone));
}
