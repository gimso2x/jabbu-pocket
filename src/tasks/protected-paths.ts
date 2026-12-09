import { TASK_RISKS, type TaskRisk } from "../lane-meta-deps";

/**
 * The protected zones of docs/architecture.md §4 as path globs, with the lowest risk class a change touching them may
 * carry. A lane whose claim changes one is raised to that class at its close (`checkLaneScope`); a [TASK] registered
 * below it is not merged unasked (`pathFloorBlockers`). The files the mailbox and landing TLA+ models
 * cover (`scripts/tla-covered.ts` `COVERED`, `LAND_COVERED`) are in the list too — test/protected-paths.test.ts keeps them in step.
 */
const ZONES: ReadonlyArray<{ floor: TaskRisk; globs: readonly string[] }> = [
	// Security boundaries: the leak check and the web login are never merged unasked.
	{ floor: "L4", globs: ["src/release/leak-check.ts", "src/web/auth.ts"] },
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
			"src/store/card-answers.ts",
			"src/store/web-messages.ts",
			"src/store/db-sending.ts",
			"src/store/rename-migration.ts",
			"src/store/removed-tables.ts",
			"src/store/schema-version.ts",
			"src/tasks/ledger-schema.ts",
			"src/monitors/ledger.ts",
			"src/dashboard/server.ts",
			"src/dashboard/host-guard.ts",
			"src/allowed-hosts.ts",
			"src/web/routes.ts",
			"src/daemon/ipc.ts",
			"src/daemon/host-mcp-server.ts",
			"src/lock.ts",
			"src/omp/rpc-client.ts",
			"src/omp/rpc-driver.ts",
			"src/omp/driver.ts",
			"src/redact.ts",
			"src/safety/**",
			"src/prompt-language.ts",
			"src/lanes/pr-land.ts",
			"src/lanes/pr-land-steps.ts",
			"src/lanes/land.ts",
			"src/lanes/land-outside.ts",
			"src/tasks/pr-land-task.ts",
			"src/tasks/base-rewrite.ts",
			"spec/tla/**",
			"scripts/tla-covered.ts",
			"src/tasks/protected-paths.ts",
		],
	},
];

const MATCHERS = ZONES.map((zone) => ({ floor: zone.floor, globs: zone.globs.map((glob) => new Bun.Glob(glob)) }));
const HITS_SHOWN = 3;
const rank = (risk: TaskRisk): number => TASK_RISKS.indexOf(risk);

/** The lowest risk class the changed `files` allow (`L0` when none is protected) and the files that set it. */
export function pathRiskFloor(files: readonly string[]): { floor: TaskRisk; hits: string[] } {
	for (const zone of MATCHERS) {
		const hits = files.filter((file) => zone.globs.some((glob) => glob.match(file)));
		if (hits.length > 0) return { floor: zone.floor, hits };
	}
	return { floor: "L0", hits: [] };
}

/** The repository paths a unified git diff touches (both sides of a rename), in order of first appearance. */
export function diffFiles(diff: string): string[] {
	const files = new Set<string>();
	for (const match of diff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) {
		if (match[1] !== undefined) files.add(match[1]);
		if (match[2] !== undefined) files.add(match[2]);
	}
	return [...files];
}

/** Up to three of `hits`, `외 N개` for the rest: one line for a card or a blocker. */
export const shownHits = (hits: readonly string[]): string =>
	hits.length <= HITS_SHOWN
		? hits.join(", ")
		: `${hits.slice(0, HITS_SHOWN).join(", ")} 외 ${hits.length - HITS_SHOWN}개`;

/** A lane meta patch raising its risk to the path floor, and the protected files that set it. */
export interface RaisedLaneRisk {
	risk: TaskRisk;
	riskRaisedBy: string[];
}

/**
 * A lane's risk raised to its claim's path floor: `undefined` when `current` (the lane's own, else `fallback` — an unrated
 * lane's default) is already at or above it, so an unrated lane is never made explicit at its default class.
 */
export function raisedLaneRisk(
	current: TaskRisk | undefined,
	fallback: TaskRisk,
	files: readonly string[],
): RaisedLaneRisk | undefined {
	const { floor, hits } = pathRiskFloor(files);
	return rank(floor) > rank(current ?? fallback) ? { risk: floor, riskRaisedBy: hits } : undefined;
}

/** Why a [TASK] registered below its branch's path floor is not merged unasked; `[]` when it is not. */
export function pathFloorBlockers(risk: TaskRisk, pathRisk: { floor: TaskRisk; hits: string[] } | undefined): string[] {
	if (pathRisk === undefined || rank(pathRisk.floor) <= rank(risk)) return [];
	return [`보호 구역 변경: 등록 위험 ${risk} < 경로 하한 ${pathRisk.floor} (${shownHits(pathRisk.hits)})`];
}
