import { Database } from "bun:sqlite";
import { mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../atomic-write";
import { skillMapFile } from "../safety/prompt-files";
import { agyModelOf } from "../tasks/worker-tier";

/** Window of the generated map unless `--days` says otherwise. */
export const SKILL_MAP_DEFAULT_DAYS = 30;
/** Cells with fewer finished runs than this say `표본 부족` instead of a rate. */
export const SKILL_MAP_MIN_SAMPLES = 3;
/** The daemon rewrites the file when it is older than this. */
const SKILL_MAP_REFRESH_MS = 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** How one finished [TASK] or lane ended: 완료 (`done`), 실패 (gave up after being blocked, or never started), 폐기 (dropped), 대기 (`pending`, a closed lane whose land has not resolved yet — excluded from the map until it does). */
type SkillOutcome = "done" | "failed" | "discarded" | "pending";

/** One finished piece of work, read from the ledger's existing columns. */
export interface SkillRun {
	kind: "TASK" | "레인";
	tier: string;
	worker: "omp" | "agy";
	risk: string;
	outcome: SkillOutcome;
	/** Sent back for rework at least once (a task back from review, a lane reopened). */
	rework: boolean;
	minutes: number;
}

/** One table row: the runs of a (kind, tier, worker, risk) cell. */
export interface SkillCell {
	kind: SkillRun["kind"];
	tier: string;
	worker: SkillRun["worker"];
	risk: string;
	runs: number;
	/** Done without rework: what "worked" means. */
	clean: number;
	rework: number;
	failed: number;
	discarded: number;
	medianMinutes: number;
}

interface TaskDbRow {
	risk: string;
	tier: string | null;
	worker_model: string | null;
	status: string;
	created_at: number;
	closed_at: number | null;
	updated_at: number;
	reworks: number;
	blocked: number;
}

interface LaneDbRow {
	meta: string;
	history: string;
	created_at: number;
	updated_at: number;
}

const workerOf = (workerModel: string | null | undefined): SkillRun["worker"] =>
	agyModelOf(workerModel ?? null) === undefined ? "omp" : "agy";

function taskRuns(db: Database, since: number): SkillRun[] {
	const rows = db
		.query(
			`SELECT risk, tier, worker_model, status, created_at, closed_at, updated_at,
				(SELECT COUNT(*) FROM task_transitions x WHERE x.task_id = t.task_id AND x.from_status = 'review' AND x.to_status = 'working') AS reworks,
				(SELECT COUNT(*) FROM task_transitions x WHERE x.task_id = t.task_id AND x.to_status = 'blocked') AS blocked
			FROM tasks t WHERE status IN ('done','cancelled') AND COALESCE(closed_at, updated_at) >= ?`,
		)
		.all(since) as TaskDbRow[];
	return rows.map((row) => ({
		kind: "TASK",
		tier: row.tier ?? "미지정",
		worker: workerOf(row.worker_model),
		risk: row.risk,
		outcome: row.status === "done" ? "done" : row.blocked > 0 ? "failed" : "discarded",
		rework: row.reworks > 0,
		minutes: Math.max(0, ((row.closed_at ?? row.updated_at) - row.created_at) / 60_000),
	}));
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function laneRuns(db: Database, since: number): SkillRun[] {
	const rows = db
		.query("SELECT meta, history, created_at, updated_at FROM lanes WHERE status = 'closed' AND updated_at >= ?")
		.all(since) as LaneDbRow[];
	return rows.flatMap((row) => {
		// An unparseable meta row is corrupt data, never a finished run.
		const parsedMeta = parseJson(row.meta);
		if (parsedMeta === undefined) return [];
		const meta = (parsedMeta ?? {}) as Record<string, unknown>;
		const parsedHistory = parseJson(row.history);
		const history = (Array.isArray(parsedHistory) ? parsedHistory : []) as Array<{ at?: number; event?: string }>;
		const land = meta.land as { state?: string } | undefined;
		// A non-numeric `closed` time is corrupt data: fall back to the row's update time, never NaN.
		const closedEntry = history.findLast((entry) => entry.event === "closed");
		const closedAt =
			typeof closedEntry?.at === "number" && Number.isFinite(closedEntry.at) ? closedEntry.at : row.updated_at;
		const failed =
			typeof meta.launchFailed === "string" || land?.state === "blocked" || land?.state === "merged-not-pushed";
		return [
			{
				kind: "레인",
				tier: typeof meta.tier === "string" ? meta.tier : "미지정",
				worker: workerOf(typeof meta.workerModel === "string" ? meta.workerModel : null),
				risk: typeof meta.risk === "string" ? meta.risk : "미지정",
				outcome: failed
					? "failed"
					: land?.state === "discarded"
						? "discarded"
						: land?.state === "pending" || land?.state === "pr-open"
							? "pending"
							: "done",
				rework: history.some((entry) => entry.event === "reopened"),
				minutes: Math.max(0, (closedAt - row.created_at) / 60_000),
			},
		];
	});
}

/** Finished [TASK]s (closed `done`/`cancelled`) and closed lanes whose end falls in the last `days` days. */
function readSkillRuns(dbPath: string, now: number, days: number): SkillRun[] {
	const db = new Database(dbPath, { readonly: true, strict: true });
	try {
		const since = now - days * DAY_MS;
		return [...taskRuns(db, since), ...laneRuns(db, since)];
	} finally {
		db.close();
	}
}

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** Groups runs into cells, ordered by kind, tier, worker, risk. */
export function aggregateSkillRuns(runs: readonly SkillRun[]): SkillCell[] {
	const groups = new Map<string, SkillRun[]>();
	for (const run of runs) {
		// A pending lane has not landed yet: it is not a finished run and stays out of the counts and the rate.
		if (run.outcome === "pending") continue;
		const key = [run.kind, run.tier, run.worker, run.risk].join("\0");
		const group = groups.get(key);
		if (group !== undefined) group.push(run);
		else groups.set(key, [run]);
	}
	return [...groups.entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([, group]) => {
			const first = group[0] as SkillRun;
			return {
				kind: first.kind,
				tier: first.tier,
				worker: first.worker,
				risk: first.risk,
				runs: group.length,
				clean: group.filter((run) => run.outcome === "done" && !run.rework).length,
				rework: group.filter((run) => run.rework).length,
				failed: group.filter((run) => run.outcome === "failed").length,
				discarded: group.filter((run) => run.outcome === "discarded").length,
				medianMinutes: median(group.map((run) => run.minutes)),
			};
		});
}

const rateOf = (cell: SkillCell): string =>
	cell.runs < SKILL_MAP_MIN_SAMPLES
		? "표본 부족"
		: `${Math.round((cell.clean / cell.runs) * 100)}% (${cell.clean}/${cell.runs})`;

/** The table (and its note); `generatedAt` set → the head says the file is generated, and when. */
function renderSkillMap(cells: readonly SkillCell[], days: number, generatedAt?: Date): string {
	const head =
		generatedAt === undefined
			? []
			: [
					`<!-- 생성 파일: jabbu-pocket skillmap --write 가 만듭니다. 직접 고치지 마세요 (${generatedAt.toISOString()}) -->`,
				];
	const note = `최근 ${days}일에 끝난 [TASK]·작업 레인. 성공률은 재작업 없이 완료한 비율이고, 종결이 ${SKILL_MAP_MIN_SAMPLES}건 미만인 칸은 표본 부족입니다. 착지가 정해지지 않은 레인(land pending·pr-open)과 meta를 읽을 수 없는 행은 표에서 빠집니다.`;
	const rows =
		cells.length === 0
			? ["| (종결된 작업 없음) | | | | | | | | | |"]
			: cells.map(
					(cell) =>
						`| ${cell.kind} | ${cell.tier} | ${cell.worker} | ${cell.risk} | ${cell.runs} | ${rateOf(cell)} | ${cell.rework} | ${cell.failed} | ${cell.discarded} | ${Math.round(cell.medianMinutes)}분 |`,
				);
	return [
		...head,
		"# 스킬맵: 어떤 일에 어떤 등급·워커가 통했나",
		"",
		note,
		"",
		"| 종류 | 등급 | 워커 | risk | 종결 | 성공률 | 재작업 | 실패 | 폐기 | 중앙 소요 |",
		"| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
		...rows,
		"",
	].join("\n");
}

/** Reads the ledger and returns the rendered map; `generated` adds the generated-file head. */
export function buildSkillMap(dbPath: string, now: number, days: number, generated: boolean): string {
	const cells = aggregateSkillRuns(readSkillRuns(dbPath, now, days));
	return renderSkillMap(cells, days, generated ? new Date(now) : undefined);
}

/** Writes `text` to `<home>/workspace/skill-map.md` (temp file, then rename). Returns the path. */
export function writeSkillMap(homeDir: string, text: string): string {
	const path = skillMapFile(homeDir);
	mkdirSync(dirname(path), { recursive: true });
	return writeFileAtomic(path, text);
}

/** The daemon's daily refresh: rewrites the map when it is missing or older than a day. True when it wrote. */
export function refreshSkillMapIfDue(homeDir: string, now: number, days = SKILL_MAP_DEFAULT_DAYS): boolean {
	const written = statSync(skillMapFile(homeDir), { throwIfNoEntry: false });
	if (written !== undefined && now - written.mtimeMs < SKILL_MAP_REFRESH_MS) return false;
	writeSkillMap(homeDir, buildSkillMap(join(homeDir, "jabbu.db"), now, days, true));
	return true;
}
