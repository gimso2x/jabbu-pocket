import { TASK_RISKS, type TaskRisk } from "../lane-meta-deps";

/**
 * The protected zones of docs/architecture.md §4 as path globs, with the lowest risk class a change touching them may
 * carry. A lane whose claim changes one is raised to that class at its close (`checkLaneScope`); a [TASK] registered
 * below it is not merged unasked (`pathFloorBlockers`). The files the mailbox and landing TLA+ models
 * cover (`scripts/tla-covered.ts` `COVERED`, `LAND_COVERED`) are in the list too — test/protected-paths.test.ts keeps them in step.
 */
const ZONES: ReadonlyArray<{ floor: TaskRisk; globs: readonly string[] }> = [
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
			"src/store/card-answers.ts",
			"src/store/db-sending.ts",
			"src/store/rename-migration.ts",
			"src/store/removed-tables.ts",
			"src/store/schema-version.ts",
			"src/tasks/ledger-schema.ts",
			"src/tasks/queue-schema.ts",
			"src/store/followups.ts",
			"src/store/promises.ts",
			"src/monitors/ledger.ts",
			"src/dashboard/server.ts",
			"src/dashboard/host-guard.ts",
			"src/allowed-hosts.ts",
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

// A path-shaped word of a scope line: letters, digits and `_ . @ + -` in slash-separated segments (a glob may hold `*`, including a leading `**/`).
const SCOPE_TOKEN = /^(?:\*\*\/)?[A-Za-z0-9_.@+-]+(?:\/[A-Za-z0-9_.@+*-]+)*$/;
/** Root-level metadata files and dot-directories (after trailing `/` is stripped) that lack `/` in `scope` tokens. */
const ROOT_PROTECTED_NAMES = new Set([
	".github",
	".husky",
	".omp",
	".claude",
	".codex",
	".agents",
	".gitmodules",
	"AGENTS.md",
	"GEMINI.md",
	"CLAUDE.md",
]);
/** What separates one path candidate of a scope line from the next: blanks, `, ; ( ) （ ）`, backticks and quotes. */
const SCOPE_SPLIT = /[\s,;()（）`"']+/;

/** The part of a path glob before its first `*` (the whole glob without one). */
const globPrefix = (glob: string): string => glob.slice(0, glob.indexOf("*") === -1 ? glob.length : glob.indexOf("*"));

/** Whether a scope candidate and a zone glob may name the same files: a literal is matched by the glob, holds a file the glob names, or is a directory the glob starts under; a glob overlaps when their literal prefixes prefix each other and neither is empty. */
function zoneOverlap(candidate: string, pattern: string, matcher: Bun.Glob): boolean {
	if (candidate === pattern) return true;
	const zone = globPrefix(pattern);
	if (!candidate.includes("*")) {
		if (matcher.match(candidate) || matcher.match(`${candidate}/x`)) return true;
		return zone !== "" && (zone.startsWith(`${candidate}/`) || `${candidate}/`.startsWith(zone));
	}
	const own = globPrefix(candidate);
	return own !== "" && zone !== "" && (own.startsWith(zone) || zone.startsWith(own));
}

/**
 * The risk floor a task's `scope` lines put under it (the highest protected zone they name) and the scope lines that set
 * it; `{floor: "L0", hits: []}` when none is named. A glob scope is raised conservatively: any zone whose literal prefix
 * overlaps it counts, because the files it will touch cannot be known before the work.
 */
export function scopeRiskFloor(scope: readonly string[]): { floor: TaskRisk; hits: string[] } {
	const perLine = scope.map((line) => {
		const floors = new Set<TaskRisk>();
		for (const word of line.split(SCOPE_SPLIT)) {
			const candidate = word.replace(/\/+$/, "");
			if (
				!SCOPE_TOKEN.test(candidate) ||
				!(candidate.includes("/") || candidate.endsWith("**") || ROOT_PROTECTED_NAMES.has(candidate))
			)
				continue;
			for (const zone of MATCHERS)
				if (zone.globs.some((matcher, index) => zoneOverlap(candidate, zone.patterns[index] ?? "", matcher)))
					floors.add(zone.floor);
		}
		return floors;
	});
	let floor: TaskRisk = "L0";
	for (const floors of perLine) for (const risk of floors) if (rank(risk) > rank(floor)) floor = risk;
	if (floor === "L0") return { floor, hits: [] };
	return { floor, hits: scope.filter((_line, index) => perLine[index]?.has(floor) === true) };
}
