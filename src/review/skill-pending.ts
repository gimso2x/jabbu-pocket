import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SkillProposal } from "./skills";

/**
 * Writes pending proposals as JSON files (mode 600) under `<home>/skills-pending/`. A proposal whose name is
 * already pending from an earlier batch (denied, never installed) is not written again as a new file: the existing
 * path is returned instead, so a repeated `!distill` cannot stack duplicate pending files and approval cards for
 * it — but the existing file is refreshed with the new proposal content, so the card and the file it points to
 * never disagree.
 */
export function savePendingProposals(homeDir: string, proposals: SkillProposal[], now: number): string[] {
	const dir = join(homeDir, "skills-pending");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
	const paths: string[] = [];
	const used = new Set<string>();
	// Names already pending, by the `name` inside each pending file (a torn or foreign file matches nothing).
	const pendingByName = new Map<string, string>();
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json")) continue;
		try {
			const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as { name?: unknown };
			if (typeof parsed.name === "string" && !pendingByName.has(parsed.name))
				pendingByName.set(parsed.name, join(dir, name));
		} catch {
			// Not a readable proposal: it cannot be the same proposal.
		}
	}
	for (const proposal of proposals) {
		const existing = pendingByName.get(proposal.name);
		if (existing !== undefined) {
			// Same path, new content: the pending file is "the latest proposal of this name", not a snapshot
			// of the first one. Mode stays 0o600; no new file is created.
			writeFileSync(existing, `${JSON.stringify(proposal, null, 2)}\n`, { mode: 0o600 });
			paths.push(existing);
			continue;
		}
		// Same-name proposals in one batch get an index suffix instead of overwriting each other.
		let path = join(dir, `${stamp}-${proposal.name}.json`);
		for (let index = 2; used.has(path); index += 1) path = join(dir, `${stamp}-${proposal.name}-${index}.json`);
		used.add(path);
		writeFileSync(path, `${JSON.stringify(proposal, null, 2)}\n`, { mode: 0o600 });
		paths.push(path);
	}
	return paths;
}
