import { LANE_RISKS, type LaneRisk } from "../lane-meta-deps";

/**
 * The protected zones of docs/architecture.md §4 as path globs, with the lowest risk class a change touching them may
 * carry. A lane whose claim changes one is raised to that class at its close (`checkLaneScope`). The files the mailbox and landing TLA+ models
 * cover (`scripts/tla-covered.ts` `COVERED`, `LAND_COVERED`) are in the list too — test/protected-paths.test.ts keeps them in step.
 */
const ZONES: ReadonlyArray<{ floor: LaneRisk; globs: readonly string[] }> = [
	// Security boundary: the leak check is never merged unasked.
	{ floor: "L4", globs: ["src/release/leak-check.ts"] },
	{
		floor: "L3",
		globs: [
			"src/core/mailbox*.ts",
			"src/store/transitions.ts",
			"src/store/db.ts",
			"src/daemon/recovery.ts",
			"src/channel/pump.ts",
			"src/channel/adapter.ts",
			"src/channel/port.ts",
			"src/channel/types.ts",
			"src/store/db-schema.ts",
			// The column declarations the schema text is generated from.
			"src/store/table.ts",
			"src/store/db-rows.ts",
			"src/store/lane-rows.ts",
			"src/store/followup-timers.ts",
			"src/store/card-answers.ts",
			"src/store/db-sending.ts",
			"src/store/rename-migration.ts",
			"src/store/removed-tables.ts",
			"src/store/schema-version.ts",
			"src/store/followups.ts",
			"src/store/promises.ts",
			"src/monitors/ledger.ts",
			"src/dashboard/server.ts",
			"src/allowed-hosts.ts",
			"src/daemon/ipc.ts",
			"src/daemon/host-mcp-server.ts",
			"src/lock.ts",
			"src/omp/rpc-client.ts",
			"src/omp/rpc-driver.ts",
			"src/omp/rpc-frames.ts",
			"src/omp/rpc-tools.ts",
			"src/omp/driver.ts",
			"src/redact.ts",
			"src/safety/**",
			"src/prompt-language.ts",
			"src/lanes/pr-land.ts",
			"src/lanes/pr-land-steps.ts",
			"src/lanes/pr-ci.ts",
			"src/lanes/gh-read.ts",
			"src/lanes/land.ts",
			"src/lanes/land-outside.ts",
			"spec/tla/**",
			"scripts/tla-covered.ts",
			"src/lanes/protected-paths.ts",
			".github/workflows/**",
			".husky/**",
			".omp/**",
			".claude/**",
			".codex/**",
			".agents/**",
			".gitmodules",
			"AGENTS.md",
			"GEMINI.md",
			"CLAUDE.md",
			"**/AGENTS.md",
			"**/GEMINI.md",
			"**/CLAUDE.md",
		],
	},
];

const MATCHERS = ZONES.map((zone) => ({
	floor: zone.floor,
	patterns: zone.globs,
	globs: zone.globs.map((glob) => new Bun.Glob(glob)),
}));
const HITS_SHOWN = 3;
const rank = (risk: LaneRisk): number => LANE_RISKS.indexOf(risk);

/** The lowest risk class the changed `files` allow (`L0` when none is protected) and the files that set it. */
export function pathRiskFloor(files: readonly string[]): { floor: LaneRisk; hits: string[] } {
	for (const zone of MATCHERS) {
		const hits = files.filter((file) => zone.globs.some((glob) => glob.match(file)));
		if (hits.length > 0) return { floor: zone.floor, hits };
	}
	return { floor: "L0", hits: [] };
}

/** Up to three of `hits`, `외 N개` for the rest: one line for a card or a blocker. */
export const shownHits = (hits: readonly string[]): string =>
	hits.length <= HITS_SHOWN
		? hits.join(", ")
		: `${hits.slice(0, HITS_SHOWN).join(", ")} 외 ${hits.length - HITS_SHOWN}개`;

/** A lane meta patch raising its risk to the path floor, and the protected files that set it. */
export interface RaisedLaneRisk {
	risk: LaneRisk;
	riskRaisedBy: string[];
}

/**
 * A lane's risk raised to its claim's path floor: `undefined` when `current` (the lane's own, else `fallback` — an unrated
 * lane's default) is already at or above it, so an unrated lane is never made explicit at its default class.
 */
export function raisedLaneRisk(
	current: LaneRisk | undefined,
	fallback: LaneRisk,
	files: readonly string[],
): RaisedLaneRisk | undefined {
	const { floor, hits } = pathRiskFloor(files);
	return rank(floor) > rank(current ?? fallback) ? { risk: floor, riskRaisedBy: hits } : undefined;
}
