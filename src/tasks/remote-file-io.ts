import {
	DEFAULT_STDOUT_CAP,
	isSshErrorText,
	type ProcessRunner,
	type RunProcessResult,
	remoteShellQuote,
} from "../dispatch/omp";
import { redactThenClip } from "../redact";

/**
 * Remote file reads and writes that never follow a symlink: the guard and the open happen in ONE ssh step, so a
 * worker cannot swap the path between the check and the read (the old `test ! -L` + `cat`/`base64` pair was two
 * round-trips apart). Both programs run under `python3 -c`, which the ssh-omp runner already depends on.
 */

/**
 * `python3 -c` program (`sys.argv[1]` is the path): opens with `O_RDONLY | O_NONBLOCK | O_NOFOLLOW`, `fstat`s the
 * open fd and refuses anything but a regular file, then reads it. Prints exactly one line: `OK <base64>` (empty for
 * an empty file), `MISSING` (no such file), or `ERROR <tag>` (`SYMLINK`, `NOTREG`, `TOOLARGE`, or the open error).
 * Files past `DEFAULT_STDOUT_CAP` are refused, like the local `readRegularFile`.
 */
export const REMOTE_READ_PROGRAM = [
	"import base64, errno, os, stat, sys",
	"p = sys.argv[1]",
	"try:",
	"    fd = os.open(p, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)",
	"except FileNotFoundError:",
	"    print('MISSING')",
	"except OSError as e:",
	"    print('ERROR SYMLINK' if e.errno == errno.ELOOP else 'ERROR ' + (e.strerror or 'cannot open'))",
	"    sys.exit(1)",
	"else:",
	"    try:",
	"        st = os.fstat(fd)",
	"        if not stat.S_ISREG(st.st_mode):",
	"            print('ERROR NOTREG')",
	"            sys.exit(1)",
	"        data = b''",
	"        while True:",
	"            chunk = os.read(fd, 65536)",
	"            if not chunk:",
	"                break",
	"            data += chunk",
	`            if len(data) > ${DEFAULT_STDOUT_CAP}:`,
	"                print('ERROR TOOLARGE')",
	"                sys.exit(1)",
	"    finally:",
	"        os.close(fd)",
	"    print('OK ' + base64.b64encode(data).decode('ascii'))",
].join("\n");

/**
 * `python3 -c` program (`sys.argv[1]` is the path, `sys.argv[2]` the base64 content): creates the parent
 * directories, then opens with `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW`, so an existing file — or a symlink in
 * its place, dangling or not — is refused (`ERROR EXISTS`). Prints `ERROR <tag>` and exits 1 on failure.
 */
export const REMOTE_WRITE_PROGRAM = [
	"import base64, os, sys",
	"p, encoded = sys.argv[1], sys.argv[2]",
	"os.makedirs(os.path.dirname(p), exist_ok=True)",
	"try:",
	"    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)",
	"except FileExistsError:",
	"    print('ERROR EXISTS')",
	"    sys.exit(1)",
	"except OSError as e:",
	"    print('ERROR ' + (e.strerror or 'cannot open'))",
	"    sys.exit(1)",
	"else:",
	"    try:",
	"        data = base64.b64decode(encoded)",
	"        while data:",
	"            n = os.write(fd, data)",
	"            data = data[n:]",
	"    finally:",
	"        os.close(fd)",
].join("\n");

export type RemoteReadOutcome =
	| { kind: "ok"; value: Buffer }
	| { kind: "missing" }
	| { kind: "error"; message: string };

/**
 * `python3 -c` program (`sys.argv[1]` is the path, `[2]` the directory it must stay inside, `[3]` the byte cap):
 * hashes a regular file without pulling it over ssh — the evidence verifier's 10 MiB cap, not the read program's
 * 64 KiB one. `lstat` refuses a symlink final component, `realpath` refuses a symlinked directory on the way
 * (`OUTSIDE`, the local twin's `realpath` containment check), and the open itself is `O_NOFOLLOW` so a swap
 * between the checks and the open still fails. Prints exactly one line: `OK <sha256 hex>`, `MISSING`, or
 * `ERROR <tag>` (`SYMLINK`, `NOTREG`, `OUTSIDE`, `TOOLARGE`, or the open error).
 */
export const REMOTE_HASH_PROGRAM = [
	"import errno, hashlib, os, stat, sys",
	"p, base, cap = sys.argv[1], sys.argv[2], int(sys.argv[3])",
	"try:",
	"    st = os.lstat(p)",
	"except FileNotFoundError:",
	"    print('MISSING')",
	"except OSError as e:",
	"    print('ERROR ' + (e.strerror or 'cannot lstat'))",
	"    sys.exit(1)",
	"else:",
	"    if stat.S_ISLNK(st.st_mode):",
	"        print('ERROR SYMLINK')",
	"        sys.exit(1)",
	"    if os.path.commonpath([os.path.realpath(p), os.path.realpath(base)]) != os.path.realpath(base):",
	"        print('ERROR OUTSIDE')",
	"        sys.exit(1)",
	"    try:",
	"        fd = os.open(p, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)",
	"    except OSError as e:",
	"        print('ERROR SYMLINK' if e.errno == errno.ELOOP else 'ERROR ' + (e.strerror or 'cannot open'))",
	"        sys.exit(1)",
	"    else:",
	"        try:",
	"            fst = os.fstat(fd)",
	"            if not stat.S_ISREG(fst.st_mode):",
	"                print('ERROR NOTREG')",
	"                sys.exit(1)",
	"            h = hashlib.sha256()",
	"            total = 0",
	"            while True:",
	"                chunk = os.read(fd, 65536)",
	"                if not chunk:",
	"                    break",
	"                total += len(chunk)",
	"                if total > cap:",
	"                    print('ERROR TOOLARGE')",
	"                    sys.exit(1)",
	"                h.update(chunk)",
	"            print('OK ' + h.hexdigest())",
	"        finally:",
	"            os.close(fd)",
].join("\n");

/** The ssh argv for one `REMOTE_HASH_PROGRAM` run, quoted the same way as the read argv. */
export function remoteHashArgv(path: string, within: string, maxBytes: number): string[] {
	return [
		"python3",
		"-c",
		remoteShellQuote(REMOTE_HASH_PROGRAM),
		remoteShellQuote(path),
		remoteShellQuote(within),
		String(maxBytes),
	];
}

export type RemoteHashOutcome =
	| { kind: "ok"; value: string }
	| { kind: "missing" }
	| { kind: "error"; message: string };

/** Maps one `REMOTE_HASH_PROGRAM` run onto its sha256 (or the local `readRegularFile` error wording). */
export function parseRemoteHash(
	path: string,
	result: Pick<RunProcessResult, "code" | "stdout" | "stderr">,
): RemoteHashOutcome {
	const line = result.stdout.trim();
	if (result.code === 0 && line === "MISSING") return { kind: "missing" };
	if (result.code === 0 && line.startsWith("OK ")) {
		const hash = line.slice(3).trim();
		if (/^[0-9a-f]{64}$/.test(hash)) return { kind: "ok", value: hash };
	}
	const tag = line.startsWith("ERROR ") ? line.slice(6) : "";
	if (tag === "SYMLINK") return { kind: "error", message: `${path} is a symbolic link, not a regular file` };
	if (tag === "NOTREG") return { kind: "error", message: `${path} is not a regular file` };
	if (tag === "OUTSIDE") return { kind: "error", message: `${path} is outside the lane worktree` };
	if (tag === "TOOLARGE") return { kind: "error", message: `${path} is too large to read` };
	return {
		kind: "error",
		message: `${path} is unreadable on the host: ${redactThenClip(tag || result.stderr?.trim() || `exit ${result.code}`, 120)}`,
	};
}

/**
 * The ssh argv for one `REMOTE_READ_PROGRAM` run. Every word is quoted: ssh joins argv with spaces, so an unquoted
 * program (one word with newlines and single quotes) would split and the remote shell would run its lines as
 * commands.
 */
export function remoteReadArgv(path: string): string[] {
	return ["python3", "-c", remoteShellQuote(REMOTE_READ_PROGRAM), remoteShellQuote(path)];
}

/** The ssh argv for one `REMOTE_WRITE_PROGRAM` run (`path`, then the base64 content), quoted the same way. */
export function remoteWriteArgv(path: string, encoded: string): string[] {
	return ["python3", "-c", remoteShellQuote(REMOTE_WRITE_PROGRAM), remoteShellQuote(path), remoteShellQuote(encoded)];
}

/** Maps one `REMOTE_READ_PROGRAM` run onto the local `readRegularFile` outcomes (same error wording). */
export function parseRemoteRead(
	path: string,
	result: Pick<RunProcessResult, "code" | "stdout" | "stderr">,
): RemoteReadOutcome {
	const line = result.stdout.trim();
	if (result.code === 0 && line === "MISSING") return { kind: "missing" };
	if (result.code === 0 && (line === "OK" || line.startsWith("OK ")))
		return { kind: "ok", value: Buffer.from(line.slice(2).trim(), "base64") };
	const tag = line.startsWith("ERROR ") ? line.slice(6) : "";
	if (tag === "SYMLINK") return { kind: "error", message: `${path} is a symbolic link, not a regular file` };
	if (tag === "NOTREG") return { kind: "error", message: `${path} is not a regular file` };
	if (tag === "TOOLARGE") return { kind: "error", message: `${path} is too large to read` };
	return {
		kind: "error",
		message: `${path} is unreadable on the host: ${redactThenClip(tag || result.stderr?.trim() || `exit ${result.code}`, 120)}`,
	};
}

/** Maps one failed `REMOTE_WRITE_PROGRAM` run onto the `write <path> failed: …` error (call only when it failed). */
export function remoteWriteError(path: string, result: Pick<RunProcessResult, "code" | "stdout" | "stderr">): string {
	const line = result.stdout.trim();
	const tag = line.startsWith("ERROR ") ? line.slice(6) : "";
	if (tag === "EXISTS") return `write ${path} failed: file exists`;
	return `write ${path} failed: ${redactThenClip(tag || result.stderr?.trim() || line || `exit ${result.code}`, 160)}`;
}

/**
 * `python3 -c` program (`sys.argv[1:]` are paths): stats each with the read program's guard — opens with
 * `O_RDONLY | O_NONBLOCK | O_NOFOLLOW` and `fstat`s the fd, so a symlink or a non-regular file is refused exactly
 * where a read would refuse it. Prints one line per path, in order: `OK <size> <mtimeMs>`, `MISSING`, or
 * `ERROR <tag>` (`SYMLINK`, `NOTREG`, or the open error). Never exits non-zero for a per-path outcome.
 */
export const REMOTE_STAT_PROGRAM = [
	"import errno, os, stat, sys",
	"for p in sys.argv[1:]:",
	"    try:",
	"        fd = os.open(p, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)",
	"    except FileNotFoundError:",
	"        print('MISSING')",
	"    except OSError as e:",
	"        print('ERROR SYMLINK' if e.errno == errno.ELOOP else 'ERROR ' + (e.strerror or 'cannot open'))",
	"    else:",
	"        try:",
	"            st = os.fstat(fd)",
	"            if not stat.S_ISREG(st.st_mode):",
	"                print('ERROR NOTREG')",
	"            else:",
	"                print('OK %d %d' % (st.st_size, st.st_mtime_ns // 1000000))",
	"        finally:",
	"            os.close(fd)",
].join("\n");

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

/** The ssh argv for one `REMOTE_STAT_PROGRAM` run over every path, quoted the same way as the read argv. */
export function statArgv(paths: readonly string[]): string[] {
	return ["python3", "-c", remoteShellQuote(REMOTE_STAT_PROGRAM), ...paths.map(remoteShellQuote)];
}

/**
 * One ssh step that stats every path (`statArgv` + parse): an unreachable host, a failed run, or an unexpected line
 * is `ok: false` (the caller reads instead); a missing file is `undefined`, never an error.
 */
export async function statRemote(
	run: ProcessRunner,
	ssh: (remote: string[]) => string[],
	paths: readonly string[],
	timeoutMs: number,
): Promise<
	{ ok: true; value: readonly ({ size: number; mtimeMs: number } | undefined)[] } | { ok: false; error: string }
> {
	const result = await run(ssh(statArgv(paths)), { timeoutMs });
	if (result.timedOut || result.code === null || (result.code === 255 && isSshErrorText(result.stderr ?? "")))
		return {
			ok: false,
			error: `host unreachable: ${redactThenClip(result.stderr?.trim() || result.stdout.trim(), 120)}`,
		};
	const lines = result.stdout.split("\n").filter((line) => line !== "");
	if (result.code !== 0 || lines.length !== paths.length)
		return {
			ok: false,
			error: `stat failed: ${redactThenClip(result.stderr?.trim() || result.stdout.trim() || `exit ${result.code}`, 120)}`,
		};
	const value: ({ size: number; mtimeMs: number } | undefined)[] = [];
	for (let i = 0; i < paths.length; i++) {
		const line = lines[i] ?? "";
		if (line === "MISSING") {
			value.push(undefined);
			continue;
		}
		const match = /^OK (\d+) (\d+)$/.exec(line);
		if (match === null)
			return { ok: false, error: `stat failed: ${paths[i]}: ${redactThenClip(line || "no output", 120)}` };
		value.push({ size: Number(match[1]), mtimeMs: Number(match[2]) });
	}
	return { ok: true, value };
}
