import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, SETTINGS_ONLY } from "../config";
import type { PeerInstall } from "./peers";

/** A peer already read, with the config.json it was read from: the live tick asks for the peers every second. */
const resolved = new Map<string, { stamp: string; checkedAt: number; peer: PeerInstall }>();

/** A peer's config.json is looked at again after this long; an edit takes at most this long to show. */
const PEER_RECHECK_MS = 5_000;

/**
 * A remote peer (`ssh` set) never touches this host's filesystem: its config.json cannot be read from here, so its
 * workspace is `<home>/workspace` and its zone is the dashboard's; the ssh probe (`remote-peer-health.ts`) supplies
 * the rest. Only same-host peers are stat'ed and re-read here.
 */
export function resolvePeer(name: string, home: string, timezone: string, ssh?: string): PeerInstall {
	const key = `${name}\0${home}\0${timezone}\0${ssh ?? ""}`;
	const known = resolved.get(key);
	const at = Date.now();
	if (known !== undefined && at >= known.checkedAt && at - known.checkedAt < PEER_RECHECK_MS) return known.peer;
	if (ssh !== undefined) {
		const peer: PeerInstall = { name, home, ssh, workspaceDir: join(home, "workspace"), timezone };
		resolved.set(key, { stamp: "remote", checkedAt: at, peer });
		return peer;
	}
	const file = join(home, "config.json");
	const fallback = { name, home, workspaceDir: join(home, "workspace"), timezone };
	const stat = existsSync(file) ? statSync(file) : undefined;
	const stamp = stat === undefined ? "missing" : `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
	if (known?.stamp === stamp) {
		known.checkedAt = at;
		return known.peer;
	}
	let peer: PeerInstall;
	if (stat === undefined) {
		peer = { ...fallback, configError: "config.json이 없음" };
	} else {
		try {
			const config = loadConfig(home, SETTINGS_ONLY);
			peer = { name, home, workspaceDir: config.workspaceDir, timezone: config.timezone };
		} catch (error) {
			peer = {
				...fallback,
				configError: `config.json을 읽지 못함: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}
	resolved.set(key, { stamp, checkedAt: at, peer });
	return peer;
}
