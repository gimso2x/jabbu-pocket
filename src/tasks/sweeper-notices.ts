import { digest } from "./checker";
import type { TaskRow, TaskTransitionRow } from "./ledger";

/** `blocked:<transition id>:<reason hash>`: the reason is worker prose (`blocked_reason`), so the key carries its digest, not the text — otherwise every distinct reason is an ever-longer key. The flow view shows the transition's reason instead (see `taskFlowStatus`). */
export const blockedNoticeKey = (since: number, reason: string): string => `blocked:${since}:${digest(reason)}`;

/** `silence:<transition id>:<reason hash>`: the same shape as `blockedNoticeKey`, for the owner-silence fallback. */
export const silenceNoticeKey = (since: number, reason: string): string => `silence:${since}:${digest(reason)}`;

/** Newest keys kept per timestamped family. */
const MAX_NOTICE_KEYS_PER_FAMILY = 10;
/** A timestamped-family key older than this is dropped even when its family is under the cap. */
const NOTICE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Notice-key families that grow one key per event, and how each is pruned (`cap`: keep only the newest N;
 * `retention`: drop keys older than NOTICE_RETENTION_MS even under the cap). `resume:`/`pause:`/`unpause:` are
 * the task's current state, not history — `nudgeBase` and `isPaused` read their latest mark — so they are exempt
 * from retention: only the cap bounds them, and the latest mark can never age out. The dead families are read
 * only for their newest or current key, so the rest are pruned (`blockcleared:` keeps its newest few as well;
 * `gate:`/`reached:rework:`/`rework_defer:`/`stop:` need no cap — a current key is always recent). Other keys
 * are dedup keys (one per distinct sha/reason) and stay.
 */
const PRUNED_NOTICE_FAMILIES: Array<[prefix: string, policy: { cap?: number; retention?: boolean }]> = [
	["resume:", { cap: MAX_NOTICE_KEYS_PER_FAMILY }],
	["pause:", { cap: MAX_NOTICE_KEYS_PER_FAMILY }],
	["unpause:", { cap: MAX_NOTICE_KEYS_PER_FAMILY }],
	["restated-before:", { cap: MAX_NOTICE_KEYS_PER_FAMILY, retention: true }],
	["blockretry:", { cap: MAX_NOTICE_KEYS_PER_FAMILY, retention: true }],
	["model-change:", { cap: MAX_NOTICE_KEYS_PER_FAMILY, retention: true }],
	["blockcleared:", { cap: MAX_NOTICE_KEYS_PER_FAMILY, retention: true }],
	["gate:", { retention: true }],
	["reached:rework:", { retention: true }],
	["rework_defer:", { retention: true }],
	["stop:", { retention: true }],
];

/**
 * Drops timestamped-family keys past the per-family cap or the retention window (`now` is the ledger clock).
 * Pure: `TaskLedger.recordNotice` and `#writePauseMark` apply it before writing, so `notices_json` stops growing forever.
 */
export function pruneNotices(notices: Record<string, number>, now: number): Record<string, number> {
	const kept: Record<string, number> = {};
	const byFamily = new Map<string, { policy: { cap?: number; retention?: boolean }; list: Array<[string, number]> }>();
	for (const [key, at] of Object.entries(notices)) {
		const family = PRUNED_NOTICE_FAMILIES.find(([prefix]) => key.startsWith(prefix));
		if (family === undefined) {
			kept[key] = at;
			continue;
		}
		const [prefix, policy] = family;
		const entry = byFamily.get(prefix) ?? { policy, list: [] };
		entry.list.push([key, at]);
		byFamily.set(prefix, entry);
	}
	for (const { policy, list } of byFamily.values()) {
		list.sort((a, b) => b[1] - a[1]);
		const capped = policy.cap === undefined ? list : list.slice(0, policy.cap);
		for (const [key, at] of capped) if (policy.retention !== true || now - at <= NOTICE_RETENTION_MS) kept[key] = at;
	}
	return kept;
}

/** Where the nudge count starts: the latest `resume:<ms>` mark of `resumeTask`, else the registration. */
export function nudgeBase(row: TaskRow): number {
	const resumes = Object.keys(row.notices)
		.filter((key) => key.startsWith("resume:"))
		.map((key) => Number(key.slice("resume:".length)))
		.filter((at) => Number.isFinite(at));
	return Math.max(row.createdAt, ...resumes);
}

/**
 * When the task was last resumed: the latest `resume:<ms>` mark of `resumeTask`, or a `resume dispatch` transition of
 * the ledger (resumes marked before the marks existed); `undefined` for a task never resumed.
 */
export function lastResumeAt(row: TaskRow, history: readonly TaskTransitionRow[]): number | undefined {
	const resumes = [
		...Object.keys(row.notices)
			.filter((key) => key.startsWith("resume:"))
			.map((key) => Number(key.slice("resume:".length)))
			.filter((at) => Number.isFinite(at)),
		...history.filter((entry) => entry.reason === "resume dispatch").map((entry) => entry.at),
	];
	return resumes.length === 0 ? undefined : Math.max(...resumes);
}

/** An agy limit block since `nudgeBase` (the latest resume, else the registration): no prompt goes to the worker. */
export function agyLimitHeld(row: TaskRow): boolean {
	return Object.entries(row.notices).some(([key, at]) => key.startsWith("agylimit:") && at >= nudgeBase(row));
}

/** Unmet-condition nudges recorded since `nudgeBase`. */
export function nudgesSince(row: TaskRow): number {
	return Object.entries(row.notices).filter(([key, at]) => key.startsWith("unmet:") && at >= nudgeBase(row)).length;
}

/** The `<ms>` of every `blockretry:<ms>` mark (one per retry prompt actually sent). */
function blockRetryMarks(row: TaskRow): number[] {
	return Object.keys(row.notices)
		.filter((key) => key.startsWith("blockretry:"))
		.map((key) => Number(key.slice("blockretry:".length)))
		.filter((at) => Number.isFinite(at));
}

/** Retry prompts since `nudgeBase` (the latest resume, else the registration). */
export function blockRetriesSince(row: TaskRow): number {
	const since = nudgeBase(row);
	return blockRetryMarks(row).filter((at) => at >= since).length;
}

/**
 * The retry prompt the current block is waiting on: the latest `blockretry:<ms>` without its `blockcleared:<ms>` and
 * with no working → blocked move since (the card went up); `undefined` when there is none.
 */
export function pendingBlockRetry(row: TaskRow, history: readonly TaskTransitionRow[]): number | undefined {
	const marks = blockRetryMarks(row);
	if (marks.length === 0) return undefined;
	const latest = Math.max(...marks);
	if (`blockcleared:${latest}` in row.notices) return undefined;
	const carded = history.some(
		(entry) => entry.fromStatus === "working" && entry.toStatus === "blocked" && entry.at >= latest,
	);
	return carded ? undefined : latest;
}
