import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildSkillMap, SKILL_MAP_DEFAULT_DAYS, writeSkillMap } from "../ops/skill-map";
import { hasHomeDatabase } from "./home-config";

export const SKILLMAP_USAGE = `  skillmap [--days 30] [--write]  table of which tier and worker worked for which kind of finished [TASK]/lane work;
                                 --write also saves workspace/skill-map.md (generated; jabbu_dispatch points to it)
`;

/** `jabbu-pocket skillmap [--days N] [--write]`: reads the ledger read-only; only `--write` touches the workspace. */
export function skillmapCommand(args: string[], homeDir: string, now: number = Date.now()): number {
	const { values } = parseArgs({ args, options: { days: { type: "string" }, write: { type: "boolean" } } });
	let days = SKILL_MAP_DEFAULT_DAYS;
	if (values.days !== undefined) {
		days = /^\d+$/.test(values.days) ? Number(values.days) : Number.NaN;
	}
	if (!Number.isInteger(days) || days < 1) {
		process.stderr.write(`skillmap: --days must be a positive integer (got ${values.days})\n`);
		return 2;
	}
	if (!hasHomeDatabase("skillmap", homeDir)) return 1;
	const write = values.write === true;
	try {
		const text = buildSkillMap(join(homeDir, "jabbu.db"), now, days, write);
		process.stdout.write(text);
		if (write) process.stderr.write(`skillmap: wrote ${writeSkillMap(homeDir, text)}\n`);
		return 0;
	} catch (error) {
		process.stderr.write(`skillmap: ${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	}
}
