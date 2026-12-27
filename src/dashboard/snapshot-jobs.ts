import { type Dirent, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import { attempt, errorCode } from "../attempt";
import { readFileRange } from "../omp/tail-scan";
import { defined, isRecord, str } from "../omp/type-guards";
import { message } from "../ops/section";
import { type Redactor, redact } from "../redact";
import { localIso } from "../time";
import { maskText } from "./trace-transcript";

/** `<home>/jobs/<name>.json` names the dashboard reads; any other entry of the directory is skipped unread. */
export const JOB_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const JOB_LIMIT = 50;
/** A running job whose `updatedAt` is older than this reads as `stale`. */
const JOB_STALE_MS = 10 * 60_000;
/** A `done`/`stopped` job, or a `running` one whose `pid` is gone (`dead`), leaves once `updatedAt` is older than this. */
const JOB_DONE_KEEP_MS = 24 * 3_600_000;
/** A `failed` job stays longer to be looked at, then leaves once its `updatedAt` is older than this. */
const JOB_FAILED_KEEP_MS = 7 * 24 * 3_600_000;
export const JOB_TITLE_CHARS = 120;
export const JOB_DETAIL_CHARS = 200;
const JOB_FIELD_CHARS = 200;
const PROGRESS_MAX_BYTES = 64 * 1024;
/** A job file past this is not parsed at all: job files are small status objects, and their writers are outside the dashboard. */
const JOB_FILE_MAX_BYTES = 1_000_000;
const PROGRESS_TAIL_LINES = 40;
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

export type JobState = "running" | "done" | "stopped" | "failed";
/**
 * ok: running and updated within {@link JOB_STALE_MS}, or done, or stopped on purpose · stale: running, not updated since · dead: running, its
 * `pid` is gone · failed: `state: "failed"` · invalid: the file is not JSON or lacks `state`/`updatedAt`.
 */
export type JobHealth = "ok" | "stale" | "dead" | "failed" | "invalid";

/** One long-running job's progress file (`<home>/jobs/<name>.json`), read and never written by the dashboard. */
export interface JobInfo {
	name: string;
	/** Masked, at most 120 chars; the file name for an `invalid` file. */
	title: string;
	/** null for an `invalid` file. */
	state: JobState | null;
	/** `done`/`total` only when both are integers ≥ 0 with `done ≤ total`. */
	done?: number;
	total?: number;
	unit?: string;
	/** `done/total` in percent, one decimal; absent when `total` is 0 or the counts are absent. */
	percent?: number;
	startedAt?: string;
	/** The file's `updatedAt` (its modification time for an `invalid` file), in the bot's zone. */
	updatedAt: string;
	ageMs: number;
	pid?: number;
	/** Conversation the job was started from (`<channel>:<ts>`); shown as text only. */
	thread?: string;
	/** Masked, at most 200 chars; what was wrong for an `invalid` file. */
	detail?: string;
	/** Log path as text; the file is never opened. */
	log?: string;
	/** Progress file path as text; opened only when under allowed roots without a `secrets` path component. */
	progress?: string;
	/** Masked last 40 lines from the tail 64 KiB of `progress`; absent when unread or disallowed. */
	progressLines?: string[];
	/** Working directory path as text; used to locate the job's omp session folder when under allowed roots. */
	cwd?: string;
	health: JobHealth;
}

/**
 * Masked and cut to `limit` chars (the last one `…` when cut); undefined for a missing or blank value. `mask` is
 * `redact` alone for refs and paths, which are not prose.
 */
export function jobText(value: unknown, limit: number, mask: Redactor = maskText): string | undefined {
	if (typeof value !== "string" || value.trim() === "") return undefined;
	const chars = Array.from(mask(value));
	return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : chars.join("");
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

export const hasSecretsSegment = (path: string): boolean => path.split(/[\\/]/).includes("secrets");

/** Whether the real path `real` is one of `roots` or under one, with no `secrets` segment. */
const isAllowed = (real: string, roots: readonly string[]): boolean =>
	!hasSecretsSegment(real) &&
	roots.some((root) => real === root || real.startsWith(root.endsWith(sep) ? root : root + sep));

/** Allowed real directories for job `progress` and `cwd` paths: `<jabbu home>`, `$HOME/work`, `$HOME/.jabbu-*`. */
export function jobAllowedRoots(homeDir: string, userHome: string): string[] {
	// unreadable userHome: keep homeDir and work only
	const beside = attempt(
		() => readdirSync(userHome),
		() => [],
	).filter((name) => name.startsWith(".jabbu-"));
	return [homeDir, ...["work", ...beside].map((name) => join(userHome, name))].flatMap((candidate) =>
		attempt(
			() => {
				const real = realpathSync(candidate);
				return statSync(real).isDirectory() ? real : [];
			},
			// missing or inaccessible root
			() => [],
		),
	);
}

/** Checks whether a job `cwd` is an absolute path inside `roots` (or its nearest existing ancestor is) with no `secrets` segment. */
export function isAllowedJobCwd(rawPath: string, roots: readonly string[]): boolean {
	if (!isAbsolute(rawPath) || hasSecretsSegment(rawPath)) return false;
	return attempt(
		() => {
			const real = realpathSync(rawPath);
			return isAllowed(real, roots) && statSync(real).isDirectory();
		},
		(error) =>
			errorCode(error) === "ENOENT" && dirname(rawPath) !== rawPath && isAllowedJobCwd(dirname(rawPath), roots),
	);
}

/**
 * Up to the last 64 KiB of a job's `progress` file, secrets masked before splitting, at most 40 lines; undefined unless
 * it is an absolute regular file inside `roots` with no `secrets` segment.
 */
function readProgressTail(rawPath: string, roots: readonly string[]): string[] | undefined {
	if (!isAbsolute(rawPath) || hasSecretsSegment(rawPath)) return undefined;
	const real = realpathSync(rawPath);
	const stat = statSync(real);
	if (!isAllowed(real, roots) || !stat.isFile()) return undefined;
	const start = Math.max(0, stat.size - PROGRESS_MAX_BYTES);
	const text = readFileRange(real, start, stat.size).toString("utf8");
	const masked = maskText(start > 0 ? text.replace(/^\uFFFD+/, "") : text).replace(/\r?\n$/, "");
	return masked === "" ? [] : masked.split(/\r?\n/).slice(-PROGRESS_TAIL_LINES);
}

const isoMs = (value: unknown): number => (ISO_8601.test(str(value) ?? "") ? Date.parse(str(value) ?? "") : Number.NaN);
const isJobState = (value: unknown): value is JobState =>
	value === "running" || value === "done" || value === "stopped" || value === "failed";

/** One job file plus its unmasked `cwd` when present; a file that cannot be read as a job comes back `invalid`. */
function readJobEntry(
	dir: string,
	file: string,
	now: number,
	isAlive: (pid: number) => boolean,
	timezone: string,
	allowedRoots?: readonly string[],
): { job: JobInfo; rawCwd?: string | undefined } {
	const name = file.slice(0, -".json".length);
	const path = join(dir, file);
	const invalid = (why: string): { job: JobInfo } => {
		const modified = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? now; // gone since the listing: age unknown
		const [updatedAt, detail] = [localIso(modified, timezone), jobText(why, JOB_DETAIL_CHARS) ?? ""];
		return { job: { name, title: file, state: null, updatedAt, ageMs: now - modified, detail, health: "invalid" } };
	};
	const read = attempt(
		() => (statSync(path).size > JOB_FILE_MAX_BYTES ? "파일이 너무 큼" : [JSON.parse(readFileSync(path, "utf8"))]),
		(error) => `읽기 실패: ${message(error)}`,
	);
	if (typeof read === "string") return invalid(read);
	const fields: unknown = read[0];
	if (!isRecord(fields) || Array.isArray(fields)) return invalid("JSON 객체가 아님");
	const { state, done, total } = fields;
	if (!isJobState(state)) return invalid("state가 없거나 running·done·stopped·failed가 아님");
	const updatedMs = isoMs(fields.updatedAt);
	if (Number.isNaN(updatedMs)) return invalid("updatedAt이 없거나 ISO 8601 시각이 아님");
	const startedMs = isoMs(fields.startedAt);
	const counts = isCount(done) && isCount(total) && done <= total ? { done, total } : undefined;
	const pid = isCount(fields.pid) && fields.pid > 0 ? fields.pid : undefined;
	const ageMs = now - updatedMs;
	const health = (): JobHealth => {
		if (state !== "running") return state === "failed" ? "failed" : "ok";
		if (pid !== undefined && !isAlive(pid)) return "dead";
		return ageMs > JOB_STALE_MS ? "stale" : "ok";
	};
	const field = (key: string, mask?: Redactor) => jobText(fields[key], JOB_FIELD_CHARS, mask);
	const progress = str(fields.progress)?.trim() ? str(fields.progress) : undefined;
	return {
		job: defined<JobInfo>({
			name,
			title: jobText(fields.title, JOB_TITLE_CHARS) ?? name,
			state,
			...counts,
			percent: counts && counts.total > 0 ? Math.round((counts.done / counts.total) * 1000) / 10 : undefined,
			unit: field("unit"),
			startedAt: Number.isNaN(startedMs) ? undefined : localIso(startedMs, timezone),
			updatedAt: localIso(updatedMs, timezone),
			ageMs,
			pid,
			thread: field("thread", redact),
			detail: jobText(fields.detail, JOB_DETAIL_CHARS),
			log: field("log", redact),
			progress: field("progress", redact),
			progressLines:
				progress === undefined || allowedRoots === undefined
					? undefined
					: attempt(
							() => readProgressTail(progress, allowedRoots),
							() => undefined,
						),
			cwd: field("cwd", redact),
			health: health(),
		}),
		rawCwd: str(fields.cwd)?.trim() ? str(fields.cwd) : undefined,
	};
}

/** Reads one `<homeDir>/jobs/<name>.json` entry for on-demand trace lookup; returns undefined if absent or invalid name. */
export function readJobFile(
	homeDir: string,
	name: string,
	now: number,
	isAlive: (pid: number) => boolean,
	timezone: string,
): { job: JobInfo; rawCwd?: string | undefined } | undefined {
	const dir = join(homeDir, "jobs");
	const file = `${name}.json`;
	if (!JOB_NAME.test(name) || !existsSync(join(dir, file))) return undefined;
	return readJobEntry(dir, file, now, isAlive, timezone);
}

/**
 * `<home>/jobs/<name>.json` files whose name passes {@link JOB_NAME}: newest update first, at most {@link JOB_LIMIT},
 * `done`, `stopped` and `dead` jobs only for {@link JOB_DONE_KEEP_MS}, `failed` ones for {@link JOB_FAILED_KEEP_MS}. No directory means no jobs. Reads only; never creates or removes.
 * Files are scanned newest-mtime first and the scan stops once the kept jobs are all newer than the files left:
 * writers refresh mtime together with `updatedAt`, so a file older than the oldest kept update cannot displace one.
 */
export function readJobs(
	homeDir: string,
	now: number,
	isAlive: (pid: number) => boolean,
	timezone: string,
	allowedRoots: readonly string[],
): JobInfo[] {
	const dir = join(homeDir, "jobs");
	const entries = attempt(
		(): Dirent[] => readdirSync(dir, { withFileTypes: true }),
		(error) => {
			if (errorCode(error) === "ENOENT") return [];
			throw error;
		},
	);
	const kept: JobInfo[] = [];
	for (const file of entries
		.filter((entry) => entry.isFile() && entry.name.endsWith(".json") && JOB_NAME.test(entry.name.slice(0, -5)))
		.map((e) => ({ name: e.name, mtimeMs: statSync(join(dir, e.name), { throwIfNoEntry: false })?.mtimeMs ?? now }))
		.sort((a, b) => b.mtimeMs - a.mtimeMs)) {
		if (kept.length >= JOB_LIMIT && file.mtimeMs < now - Math.max(...kept.map((job) => job.ageMs))) break;
		const job = readJobEntry(dir, file.name, now, isAlive, timezone, allowedRoots).job;
		const keepMs = job.state === "failed" ? JOB_FAILED_KEEP_MS : JOB_DONE_KEEP_MS;
		const ended = (job.state !== null && job.state !== "running") || job.health === "dead";
		if (ended && job.ageMs > keepMs) continue;
		kept.push(job);
	}
	return kept.sort((a, b) => a.ageMs - b.ageMs).slice(0, JOB_LIMIT);
}
