import {
	closeSync,
	type Dirent,
	existsSync,
	fstatSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	statSync,
} from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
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

const underRoot = (root: string, path: string): boolean =>
	path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

export const hasSecretsSegment = (path: string): boolean => path.split(/[\\/]/).includes("secrets");

/** Allowed real directories for job `progress` and `cwd` paths: `<jabbu home>`, `$HOME/work`, `$HOME/.jabbu-*`. */
export function jobAllowedRoots(homeDir: string, userHome: string): string[] {
	const candidates = [homeDir, join(userHome, "work")];
	try {
		for (const entry of readdirSync(userHome, { withFileTypes: true }))
			if (entry.name.startsWith(".jabbu-")) candidates.push(join(userHome, entry.name));
	} catch {
		// unreadable userHome: keep homeDir and work only
	}
	const roots: string[] = [];
	for (const candidate of candidates) {
		try {
			const real = realpathSync(candidate);
			if (statSync(real).isDirectory()) roots.push(real);
		} catch {
			// missing or inaccessible root
		}
	}
	return roots;
}

/** Resolves a job `progress` file only if it is an absolute regular file inside `roots` with no `secrets` segment. */
function resolveAllowedProgressFile(rawPath: string, roots: readonly string[]): string | undefined {
	if (!isAbsolute(rawPath) || hasSecretsSegment(rawPath)) return undefined;
	let real: string;
	try {
		real = realpathSync(rawPath);
	} catch {
		return undefined;
	}
	if (hasSecretsSegment(real) || !roots.some((root) => underRoot(root, real))) return undefined;
	try {
		if (!statSync(real).isFile()) return undefined;
	} catch {
		return undefined;
	}
	return real;
}

/** Checks whether a job `cwd` is an absolute path inside `roots` (or its nearest existing ancestor is) with no `secrets` segment. */
export function isAllowedJobCwd(rawPath: string, roots: readonly string[]): boolean {
	if (!isAbsolute(rawPath) || hasSecretsSegment(rawPath)) return false;
	let probe = rawPath;
	while (true) {
		if (hasSecretsSegment(probe)) return false;
		try {
			const real = realpathSync(probe);
			if (hasSecretsSegment(real) || !roots.some((root) => underRoot(root, real))) return false;
			return statSync(real).isDirectory();
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT") return false;
			const parent = dirname(probe);
			if (parent === probe) return false;
			probe = parent;
		}
	}
}

/** Reads up to the last 64 KiB of an allowed regular `progress` file, masks secrets before splitting, and returns at most 40 lines. */
function readProgressTail(rawPath: string, roots: readonly string[]): string[] | undefined {
	const real = resolveAllowedProgressFile(rawPath, roots);
	if (real === undefined) return undefined;
	let fd: number;
	try {
		fd = openSync(real, "r");
	} catch {
		return undefined;
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) return undefined;
		const start = Math.max(0, st.size - PROGRESS_MAX_BYTES);
		const length = st.size - start;
		if (length === 0) return [];
		const buf = Buffer.allocUnsafe(length);
		let offset = 0;
		while (offset < length) {
			const n = readSync(fd, buf, offset, length - offset, start + offset);
			if (n === 0) break;
			offset += n;
		}
		const rawText = buf.subarray(0, offset).toString("utf8");
		const clean = start > 0 ? rawText.replace(/^\uFFFD+/, "") : rawText;
		const masked = maskText(clean).replace(/\r?\n$/, "");
		if (masked === "") return [];
		return masked.split(/\r?\n/).slice(-PROGRESS_TAIL_LINES);
	} catch {
		return undefined;
	} finally {
		closeSync(fd);
	}
}

/** One job file plus its unmasked `cwd` when present; a file that cannot be read as a job comes back `invalid`. */
function readJobEntry(
	dir: string,
	file: string,
	now: number,
	isAlive: (pid: number) => boolean,
	timezone: string,
	allowedRoots?: readonly string[],
): { job: JobInfo; rawCwd?: string } {
	const name = file.slice(0, -".json".length);
	const path = join(dir, file);
	const invalid = (why: string): { job: JobInfo } => {
		const modified = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? now; // gone since the listing: age unknown
		return {
			job: {
				name,
				title: file,
				state: null,
				updatedAt: localIso(modified, timezone),
				ageMs: now - modified,
				detail: jobText(why, JOB_DETAIL_CHARS) ?? "",
				health: "invalid",
			},
		};
	};
	let parsed: unknown;
	try {
		if (statSync(path).size > JOB_FILE_MAX_BYTES) return invalid("파일이 너무 큼");
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		return invalid(`읽기 실패: ${message(error)}`);
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return invalid("JSON 객체가 아님");
	const fields = parsed as Record<string, unknown>;
	const state = fields.state;
	if (state !== "running" && state !== "done" && state !== "stopped" && state !== "failed")
		return invalid("state가 없거나 running·done·stopped·failed가 아님");
	const updatedMs =
		typeof fields.updatedAt === "string" && ISO_8601.test(fields.updatedAt) ? Date.parse(fields.updatedAt) : Number.NaN;
	if (Number.isNaN(updatedMs)) return invalid("updatedAt이 없거나 ISO 8601 시각이 아님");
	const startedMs =
		typeof fields.startedAt === "string" && ISO_8601.test(fields.startedAt) ? Date.parse(fields.startedAt) : Number.NaN;
	const { done, total } = fields;
	const counts = isCount(done) && isCount(total) && done <= total;
	const pid = Number.isSafeInteger(fields.pid) && (fields.pid as number) > 0 ? (fields.pid as number) : undefined;
	const ageMs = now - updatedMs;
	const health: JobHealth =
		state === "failed"
			? "failed"
			: state === "done" || state === "stopped"
				? "ok"
				: pid !== undefined && !isAlive(pid)
					? "dead"
					: ageMs > JOB_STALE_MS
						? "stale"
						: "ok";
	const unit = jobText(fields.unit, JOB_FIELD_CHARS);
	const thread = jobText(fields.thread, JOB_FIELD_CHARS, redact);
	const detail = jobText(fields.detail, JOB_DETAIL_CHARS);
	const log = jobText(fields.log, JOB_FIELD_CHARS, redact);
	const progress = jobText(fields.progress, JOB_FIELD_CHARS, redact);
	const progressLines =
		typeof fields.progress === "string" && fields.progress.trim() !== "" && allowedRoots !== undefined
			? readProgressTail(fields.progress, allowedRoots)
			: undefined;
	const cwd = jobText(fields.cwd, JOB_FIELD_CHARS, redact);
	const rawCwd = typeof fields.cwd === "string" && fields.cwd.trim() !== "" ? fields.cwd : undefined;
	return {
		job: {
			name,
			title: jobText(fields.title, JOB_TITLE_CHARS) ?? name,
			state,
			...(counts ? { done, total } : {}),
			...(counts && total > 0 ? { percent: Math.round((done / total) * 1000) / 10 } : {}),
			...(unit === undefined ? {} : { unit }),
			...(Number.isNaN(startedMs) ? {} : { startedAt: localIso(startedMs, timezone) }),
			updatedAt: localIso(updatedMs, timezone),
			ageMs,
			...(pid === undefined ? {} : { pid }),
			...(thread === undefined ? {} : { thread }),
			...(detail === undefined ? {} : { detail }),
			...(log === undefined ? {} : { log }),
			...(progress === undefined ? {} : { progress }),
			...(progressLines === undefined ? {} : { progressLines }),
			...(cwd === undefined ? {} : { cwd }),
			health,
		},
		...(rawCwd === undefined ? {} : { rawCwd }),
	};
}

/** Reads one `<homeDir>/jobs/<name>.json` entry for on-demand trace lookup; returns undefined if absent or invalid name. */
export function readJobFile(
	homeDir: string,
	name: string,
	now: number,
	isAlive: (pid: number) => boolean,
	timezone: string,
): { job: JobInfo; rawCwd?: string } | undefined {
	if (!JOB_NAME.test(name)) return undefined;
	const dir = join(homeDir, "jobs");
	const file = `${name}.json`;
	if (!existsSync(join(dir, file))) return undefined;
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
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const kept: JobInfo[] = [];
	for (const file of entries
		.filter((entry) => entry.isFile() && entry.name.endsWith(".json") && JOB_NAME.test(entry.name.slice(0, -5)))
		.map((e) => ({ name: e.name, mtimeMs: statSync(join(dir, e.name), { throwIfNoEntry: false })?.mtimeMs ?? now }))
		.sort((a, b) => b.mtimeMs - a.mtimeMs)) {
		if (kept.length >= JOB_LIMIT && file.mtimeMs < now - Math.max(...kept.map((job) => job.ageMs))) break;
		const job = readJobEntry(dir, file.name, now, isAlive, timezone, allowedRoots).job;
		const keepMs = job.state === "failed" ? JOB_FAILED_KEEP_MS : JOB_DONE_KEEP_MS;
		const keep = job.state === "failed" || job.state === "done" || job.state === "stopped" || job.health === "dead";
		if (keep && job.ageMs > keepMs) continue;
		kept.push(job);
	}
	return kept.sort((a, b) => a.ageMs - b.ageMs).slice(0, JOB_LIMIT);
}
