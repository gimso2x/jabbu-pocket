import { listSavedSessions, readSessionHead } from "../core/sessions";
import { DEFAULT_STDOUT_CAP, isSshErrorText, type ProcessRunner, remoteShellQuote } from "../dispatch/omp";
import { redactThenClip } from "../redact";

/** One session file listed by `REMOTE_LIST_SESSIONS_PROGRAM`: its epoch dir, full path, mtime, and the first 64 KiB of the file — empty when the file is past the newest ten, whose previews the listing omits to keep the output small. */
export interface ListedSessionFile {
	epochDir: string;
	path: string;
	mtimeMs: number;
	head: string;
}

/**
 * `python3 -c` program (`sys.argv[1]` is the origin dir): walks `<origin>/e<N>/*.jsonl` with the read program's
 * guard — `lstat` (no symlink follow), regular file, no hard link — and prints one line per file, newest first:
 * `F <mtimeMs> <b64:epochDir> <b64:fullPath> <b64:head>`, the 64 KiB head for the newest ten only (older entries
 * carry an empty head). `MISSING` when the origin dir is absent, `ERROR <tag>` on failure. Never exits non-zero.
 */
export const REMOTE_LIST_SESSIONS_PROGRAM = [
	"import base64, os, re, stat, sys",
	"d = sys.argv[1]",
	"try:",
	"    names = os.listdir(d)",
	"except FileNotFoundError:",
	"    print('MISSING')",
	"    sys.exit(0)",
	"except OSError as e:",
	"    print('ERROR ' + (e.strerror or 'cannot list'))",
	"    sys.exit(0)",
	"files = []",
	"for name in names:",
	"    if not re.fullmatch(r'e\\d+', name):",
	"        continue",
	"    sub = os.path.join(d, name)",
	"    try:",
	"        entries = os.listdir(sub)",
	"    except OSError:",
	"        continue",
	"    for entry in entries:",
	"        if not entry.endswith('.jsonl'):",
	"            continue",
	"        p = os.path.join(sub, entry)",
	"        try:",
	"            st = os.lstat(p)",
	"        except OSError:",
	"            continue",
	"        if not stat.S_ISREG(st.st_mode) or st.st_nlink > 1:",
	"            continue",
	"        files.append((st.st_mtime_ns // 1000000, name, p))",
	"files.sort(key=lambda t: (-t[0], t[2]))",
	"for i, (mtime, epoch, p) in enumerate(files):",
	"    head = ''",
	"    if i < 10:",
	"        try:",
	"            fd = os.open(p, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)",
	"        except OSError:",
	"            continue",
	"        try:",
	`            head = base64.b64encode(os.read(fd, ${DEFAULT_STDOUT_CAP})).decode()`,
	"        finally:",
	"            os.close(fd)",
	"    print('F %d %s %s %s' % (mtime, base64.b64encode(epoch.encode()).decode(), base64.b64encode(p.encode()).decode(), head))",
].join("\n");

/** The stdout cap for one list run: ten 64 KiB heads, base64-inflated, plus the path lines. */
export const LIST_SESSIONS_STDOUT_CAP = 1_048_576;

/** The ssh argv for one `REMOTE_LIST_SESSIONS_PROGRAM` run over an origin dir, quoted the same way as the read argv. */
export function listSessionsArgv(dir: string): string[] {
	return ["python3", "-c", remoteShellQuote(REMOTE_LIST_SESSIONS_PROGRAM), remoteShellQuote(dir)];
}

/**
 * Parses one `REMOTE_LIST_SESSIONS_PROGRAM` run: `MISSING` is an empty list, `F` lines are the files
 * (newest first); an `ERROR` line or an unexpected line is `undefined` (the caller falls back to the local listing).
 */
export function parseRemoteSessionList(stdout: string): ListedSessionFile[] | undefined {
	const lines = stdout.split("\n").filter((line) => line !== "");
	if (lines.length === 0) return undefined;
	if (lines.length === 1 && lines[0] === "MISSING") return [];
	const files: ListedSessionFile[] = [];
	for (const line of lines) {
		if (line.startsWith("ERROR ")) return undefined;
		const match = /^F (\d+) (\S+) (\S+) ?(\S*)$/.exec(line);
		if (match === null) return undefined;
		files.push({
			mtimeMs: Number(match[1]),
			epochDir: Buffer.from(match[2] ?? "", "base64").toString("utf8"),
			path: Buffer.from(match[3] ?? "", "base64").toString("utf8"),
			head: match[4] === undefined || match[4] === "" ? "" : Buffer.from(match[4], "base64").toString("utf8"),
		});
	}
	return files;
}

/**
 * One ssh step that lists an origin's session files (`listSessionsArgv` + parse): an unreachable host, a failed run,
 * or unexpected output is `ok: false` (the caller falls back to the local listing); a missing origin dir is `[]`.
 */
export async function listRemoteSessionFiles(
	run: ProcessRunner,
	ssh: (remote: string[]) => string[],
	dir: string,
	timeoutMs: number,
): Promise<{ ok: true; value: readonly ListedSessionFile[] } | { ok: false; error: string }> {
	const result = await run(ssh(listSessionsArgv(dir)), { timeoutMs, stdoutCap: LIST_SESSIONS_STDOUT_CAP });
	if (result.timedOut || result.code === null || (result.code === 255 && isSshErrorText(result.stderr ?? "")))
		return {
			ok: false,
			error: `host unreachable: ${redactThenClip(result.stderr?.trim() || result.stdout.trim(), 120)}`,
		};
	if (result.code !== 0)
		return {
			ok: false,
			error: `list failed: ${redactThenClip(result.stderr?.trim() || result.stdout.trim() || `exit ${result.code}`, 120)}`,
		};
	const files = parseRemoteSessionList(result.stdout);
	if (files === undefined)
		return { ok: false, error: `list failed: unexpected output: ${redactThenClip(result.stdout.trim(), 120)}` };
	return { ok: true, value: files };
}

/** One session file listed by `REMOTE_SESSION_FILE_STATS_PROGRAM`: its epoch dir, full path, and mtime. */
export interface SessionFileStat {
	epochDir: string;
	path: string;
	mtimeMs: number;
}

/**
 * `python3 -c` program (`sys.argv[1]` is the origin dir) for the remote gc pass: walks `<origin>/e<N>/*.jsonl`
 * with the read program's guard — `lstat` (no symlink follow), regular file, no hard link — and prints one line
 * per file, sorted by path: `F <mtimeMs> <b64:epochDir> <b64:fullPath>`. No heads: gc decides by mtime only.
 * `MISSING` when the origin dir is absent, `ERROR <tag>` on failure. Never exits non-zero.
 */
export const REMOTE_SESSION_FILE_STATS_PROGRAM = [
	"import base64, os, re, stat, sys",
	"d = sys.argv[1]",
	"try:",
	"    names = os.listdir(d)",
	"except FileNotFoundError:",
	"    print('MISSING')",
	"    sys.exit(0)",
	"except OSError as e:",
	"    print('ERROR ' + (e.strerror or 'cannot list'))",
	"    sys.exit(0)",
	"files = []",
	"for name in names:",
	"    if not re.fullmatch(r'e\\d+', name):",
	"        continue",
	"    sub = os.path.join(d, name)",
	"    try:",
	"        entries = os.listdir(sub)",
	"    except OSError:",
	"        continue",
	"    for entry in entries:",
	"        if not entry.endswith('.jsonl'):",
	"            continue",
	"        p = os.path.join(sub, entry)",
	"        try:",
	"            st = os.lstat(p)",
	"        except OSError:",
	"            continue",
	"        if not stat.S_ISREG(st.st_mode) or st.st_nlink > 1:",
	"            continue",
	"        files.append((st.st_mtime_ns // 1000000, name, p))",
	"files.sort(key=lambda t: t[2])",
	"for mtime, epoch, p in files:",
	"    print('F %d %s %s' % (mtime, base64.b64encode(epoch.encode()).decode(), base64.b64encode(p.encode()).decode()))",
].join("\n");

/** The ssh argv for one `REMOTE_SESSION_FILE_STATS_PROGRAM` run over an origin dir, quoted like the read argv. */
export function listSessionFileStatsArgv(dir: string): string[] {
	return ["python3", "-c", remoteShellQuote(REMOTE_SESSION_FILE_STATS_PROGRAM), remoteShellQuote(dir)];
}

/**
 * Parses one `REMOTE_SESSION_FILE_STATS_PROGRAM` run: `MISSING` is an empty list, `F` lines are the files; an
 * `ERROR` line, an empty run, or an unexpected line is `undefined` (the caller skips the lane for this gc).
 */
export function parseRemoteSessionFileStats(stdout: string): SessionFileStat[] | undefined {
	const lines = stdout.split("\n").filter((line) => line !== "");
	if (lines.length === 0) return undefined;
	if (lines.length === 1 && lines[0] === "MISSING") return [];
	const files: SessionFileStat[] = [];
	for (const line of lines) {
		if (line.startsWith("ERROR ")) return undefined;
		const match = /^F (\d+) (\S+) (\S+)$/.exec(line);
		if (match === null) return undefined;
		files.push({
			mtimeMs: Number(match[1]),
			epochDir: Buffer.from(match[2] ?? "", "base64").toString("utf8"),
			path: Buffer.from(match[3] ?? "", "base64").toString("utf8"),
		});
	}
	return files;
}

/**
 * One ssh step that lists an origin's session files (`listSessionFileStatsArgv` + parse): an unreachable host, a
 * failed run, or unexpected output is `ok: false` (the caller skips the lane for this gc); a missing origin dir is `[]`.
 */
export async function listRemoteSessionFileStats(
	run: ProcessRunner,
	ssh: (remote: string[]) => string[],
	dir: string,
	timeoutMs: number,
): Promise<{ ok: true; value: readonly SessionFileStat[] } | { ok: false; error: string }> {
	const result = await run(ssh(listSessionFileStatsArgv(dir)), { timeoutMs });
	if (result.timedOut || result.code === null || (result.code === 255 && isSshErrorText(result.stderr ?? "")))
		return {
			ok: false,
			error: `host unreachable: ${redactThenClip(result.stderr?.trim() || result.stdout.trim(), 120)}`,
		};
	if (result.code !== 0)
		return {
			ok: false,
			error: `list failed: ${redactThenClip(result.stderr?.trim() || result.stdout.trim() || `exit ${result.code}`, 120)}`,
		};
	const files = parseRemoteSessionFileStats(result.stdout);
	if (files === undefined)
		return { ok: false, error: `list failed: unexpected output: ${redactThenClip(result.stdout.trim(), 120)}` };
	return { ok: true, value: files };
}

/** The local counterpart of `listRemoteSessionFiles`: the same guards, heads re-read for the newest ten. */
export function listLocalSessionFiles(originDir: string): ListedSessionFile[] {
	return listSavedSessions(originDir).map((session, i) => ({
		epochDir: session.epochDir,
		path: session.file,
		mtimeMs: session.modifiedAt,
		head: i < 10 ? readSessionHead(session.file) : "",
	}));
}
