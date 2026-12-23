// The last-good config (`config.json.last-good`): what apply records as the rollback target, and what the
// rollback step restores. Both directions pin the validated text, never whatever `config.json` holds now.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { PRIVATE_DURABLE, writeFileAtomic } from "../atomic-write";
import { loadConfig, SETTINGS_ONLY, workspaceConflict } from "../config";

/**
 * `text` (a config that already loaded) with every relative `ompConfigOverlay`, top-level and per preset, pinned to
 * the real home: the daemon resolves it there, while the check below runs from a temp home that has no such file.
 */
function withHomeOverlays(text: string, homeDir: string): string {
	const root = JSON.parse(text.replace(/^\uFEFF/, "")) as { presets?: Record<string, object> };
	for (const holder of [root, ...Object.values(root.presets ?? {})] as Array<{ ompConfigOverlay?: string }>) {
		const overlay = holder.ompConfigOverlay;
		if (overlay !== undefined && !isAbsolute(overlay)) holder.ompConfigOverlay = resolve(homeDir, overlay);
	}
	return JSON.stringify(root);
}

/**
 * Whether `bytes` load as a config: checked from a temp home (token files are not copied, so they are not
 * checked) so a corrupt last-good is never restored blindly. A config whose repos or overlay vanished since
 * it was recorded fails too — the daemon would refuse it at boot all the same.
 */
function lastGoodConfigValid(bytes: string, homeDir: string): boolean {
	const dir = mkdtempSync(join(tmpdir(), "jabbu-last-good-"));
	try {
		chmodSync(dir, 0o700);
		const configPath = join(dir, "config.json");
		writeFileSync(configPath, bytes);
		// The recorded text itself first: a duplicated key or bad syntax would not survive the rewrite below.
		loadConfig(dir, SETTINGS_ONLY);
		writeFileSync(configPath, withHomeOverlays(bytes, homeDir));
		const { workspaceDir } = loadConfig(dir, { checkTokens: false });
		// Judged against the real home: from the temp one, a workspace inside the real home's lanes/ looks like any other.
		const inside = relative(dir, workspaceDir);
		return workspaceConflict(homeDir, inside.startsWith("..") ? workspaceDir : join(homeDir, inside)) === undefined;
	} catch {
		return false;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Restores the last-good config after validating it, or the reason it was not restored. */
export function restoreLastGoodDetail(configPath: string, lastGood: string): string {
	const bytes = readFileSync(lastGood);
	if (!lastGoodConfigValid(bytes.toString("utf8"), dirname(configPath)))
		return `last-good config invalid, not restored (${lastGood})`;
	writeFileAtomic(configPath, bytes, PRIVATE_DURABLE);
	return `config restored from ${lastGood}`;
}
