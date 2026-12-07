import { parseArgs } from "node:util";
import { collectBrief } from "../brief/collect";
import { renderBrief } from "../brief/render";
import { DEFAULT_BRIEF_SINCE, parseBriefSince } from "../config-morning-brief";
import { hostTimezone } from "../time";
import type { GatesCommandDeps } from "./gates";
import { loadConfigIfPresent } from "./home-config";

/** `jabbu-pocket brief`: 장부는 읽기 전용으로만 열고, 출력은 마스킹을 거친다. exit 2는 인자 오류, 1은 설정을 못 읽음. */
export function briefCommand(args: string[], homeDir: string, deps: GatesCommandDeps = {}): number {
	const { values } = parseArgs({ args, options: { since: { type: "string" }, json: { type: "boolean" } } });
	const sinceMs = parseBriefSince(values.since ?? DEFAULT_BRIEF_SINCE);
	if (sinceMs === undefined) {
		process.stderr.write("brief: --since must look like 30m, 12h or 2d\n");
		return 2;
	}
	const config = loadConfigIfPresent(homeDir, { checkTokens: false });
	const report = collectBrief({
		homeDir,
		now: (deps.now ?? Date.now)(),
		sinceMs,
		config,
		gateDeps: {
			...(deps.statfs === undefined ? {} : { statfs: deps.statfs }),
			...(deps.hostLoad === undefined ? {} : { hostLoad: deps.hostLoad }),
		},
	});
	process.stdout.write(
		values.json === true
			? `${JSON.stringify(report)}\n`
			: `${renderBrief(report, config?.timezone ?? hostTimezone())}\n`,
	);
	return 0;
}
