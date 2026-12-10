import { DEFAULT_STDOUT_CAP, isSshErrorText, remoteShellQuote } from "../dispatch/omp";
import type { ProcessRunner, RunProcessResult } from "../omp/process-runner-types";
import { redactThenClip } from "../redact";

/**
 * Remote file reads and writes that never follow a symlink: the guard and the open happen in ONE ssh step, so a
 * worker cannot swap the path between the check and the read (the old `test ! -L` + `cat`/`base64` pair was two
 * round-trips apart). Each program also refuses a symlinked parent directory (walked up to the `within` base,
 * or to the root when none is given) and, with a base, a path whose realpath escapes it. Both programs run
 * under `python3 -c`, which the ssh-omp runner already depends on.
 */

/**
 * `python3 -c` program (`sys.argv[1]` is the path, `[2]` the directory it must stay inside, when given): opens
 * with `O_RDONLY | O_NONBLOCK | O_NOFOLLOW`, `fstat`s the open fd and refuses anything but a regular file, then
 * reads it. Prints exactly one line: `OK <base64>` (empty for an empty file), `MISSING` (no such file), or
 * `ERROR <tag>` (`SYMLINK`, `NOTREG`, `OUTSIDE`, `TOOLARGE`, or the open error). Files past
 * `DEFAULT_STDOUT_CAP` are refused, like the local `readRegularFile`.
 */
export const REMOTE_READ_PROGRAM = [
	"import base64, errno, os, stat, sys",
	"p = sys.argv[1]",
	'base = os.path.normpath(sys.argv[2]) if len(sys.argv) > 2 else ""',
	"d = os.path.dirname(os.path.abspath(p))",
	"ds = []",
	"while d != base and d != os.path.dirname(d):",
	"    ds.append(d); d = os.path.dirname(d)",
	"if any(map(os.path.islink, ds)): print('ERROR SYMLINK'); sys.exit(1)",
	"if base and os.path.commonpath([os.path.realpath(p), os.path.realpath(base)]) != os.path.realpath(base): print('ERROR OUTSIDE'); sys.exit(1)",
	"try:",
	"    fd = os.open(p, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)",
	"except FileNotFoundError: print('MISSING')",
	"except OSError as e: print('ERROR SYMLINK' if e.errno == errno.ELOOP else 'ERROR ' + (e.strerror or 'cannot open')); sys.exit(1)",
	"else:",
	"    try:",
	"        st = os.fstat(fd)",
	"        if not stat.S_ISREG(st.st_mode): print('ERROR NOTREG'); sys.exit(1)",
	"        data = b''",
	"        while True:",
	"            chunk = os.read(fd, 65536)",
	"            if not chunk: break",
	"            data += chunk",
	`            if len(data) > ${DEFAULT_STDOUT_CAP}: print('ERROR TOOLARGE'); sys.exit(1)`,
	"    finally:",
	"        os.close(fd)",
	"    print('OK ' + base64.b64encode(data).decode('ascii'))",
].join("\n");

/**
 * `python3 -c` program (`sys.argv[1]` is the path, `sys.argv[2]` the base64 content, `[3]` the directory it
 * must stay inside when given): creates the parent directories, then opens with `O_WRONLY | O_CREAT | O_EXCL |
 * O_NOFOLLOW`, so an existing file — or a symlink in its place, dangling or not — is refused (`ERROR EXISTS`).
 * Prints `ERROR <tag>` and exits 1 on failure.
 */
export const REMOTE_WRITE_PROGRAM = [
	"import base64, os, sys",
	"p, encoded = sys.argv[1], sys.argv[2]",
	'base = os.path.normpath(sys.argv[3]) if len(sys.argv) > 3 else ""',
	"d = os.path.dirname(os.path.abspath(p))",
	"ds = []",
	"while d != base and d != os.path.dirname(d):",
	"    ds.append(d); d = os.path.dirname(d)",
	"if any(map(os.path.islink, ds)): print('ERROR SYMLINK'); sys.exit(1)",
	"if base and os.path.commonpath([os.path.realpath(p), os.path.realpath(base)]) != os.path.realpath(base): print('ERROR OUTSIDE'); sys.exit(1)",
	"os.makedirs(os.path.dirname(p), exist_ok=True)",
	"try:",
	"    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)",
	"except FileExistsError: print('ERROR EXISTS'); sys.exit(1)",
	"except OSError as e: print('ERROR ' + (e.strerror or 'cannot open')); sys.exit(1)",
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
	"except OSError as e: print('ERROR ' + (e.strerror or 'cannot lstat')); sys.exit(1)",
	"else:",
	"    if stat.S_ISLNK(st.st_mode): print('ERROR SYMLINK'); sys.exit(1)",
	"    if os.path.commonpath([os.path.realpath(p), os.path.realpath(base)]) != os.path.realpath(base): print('ERROR OUTSIDE'); sys.exit(1)",
	"    try:",
	"        fd = os.open(p, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)",
	"    except OSError as e: print('ERROR SYMLINK' if e.errno == errno.ELOOP else 'ERROR ' + (e.strerror or 'cannot open')); sys.exit(1)",
	"    else:",
	"        try:",
	"            fst = os.fstat(fd)",
	"            if not stat.S_ISREG(fst.st_mode): print('ERROR NOTREG'); sys.exit(1)",
	"            h = hashlib.sha256()",
	"            total = 0",
	"            while True:",
	"                chunk = os.read(fd, 65536)",
	"                if not chunk: break",
	"                total += len(chunk)",
	"                if total > cap: print('ERROR TOOLARGE'); sys.exit(1)",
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

/** The shared `ERROR <tag>` outcome of the read/hash programs (same tags, same messages). */
function remoteErrorOutcome(path: string, tag: string, fallback: string): { kind: "error"; message: string } {
	if (tag === "SYMLINK") return { kind: "error", message: `${path} is a symbolic link, not a regular file` };
	if (tag === "NOTREG") return { kind: "error", message: `${path} is not a regular file` };
	if (tag === "OUTSIDE") return { kind: "error", message: `${path} is outside the lane worktree` };
	if (tag === "TOOLARGE") return { kind: "error", message: `${path} is too large to read` };
	return { kind: "error", message: `${path} is unreadable on the host: ${redactThenClip(fallback, 120)}` };
}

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
	return remoteErrorOutcome(path, tag, tag || result.stderr?.trim() || `exit ${result.code}`);
}

/**
 * The ssh argv for one `REMOTE_READ_PROGRAM` run (`path`, then `within` when the read must stay inside it).
 * Every word is quoted: ssh joins argv with spaces, so an unquoted program (one word with newlines and single
 * quotes) would split and the remote shell would run its lines as commands.
 */
export function remoteReadArgv(path: string, within?: string): string[] {
	const argv = ["python3", "-c", remoteShellQuote(REMOTE_READ_PROGRAM), remoteShellQuote(path)];
	if (within !== undefined) argv.push(remoteShellQuote(within));
	return argv;
}

/** The ssh argv for one `REMOTE_WRITE_PROGRAM` run (`path`, then the base64 content, then `within` when given). */
export function remoteWriteArgv(path: string, encoded: string, within?: string): string[] {
	const argv = [
		"python3",
		"-c",
		remoteShellQuote(REMOTE_WRITE_PROGRAM),
		remoteShellQuote(path),
		remoteShellQuote(encoded),
	];
	if (within !== undefined) argv.push(remoteShellQuote(within));
	return argv;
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
	return remoteErrorOutcome(path, tag, tag || result.stderr?.trim() || `exit ${result.code}`);
}

/** Maps one failed `REMOTE_WRITE_PROGRAM` run onto the `write <path> failed: …` error (call only when it failed). */
export function remoteWriteError(path: string, result: Pick<RunProcessResult, "code" | "stdout" | "stderr">): string {
	const line = result.stdout.trim();
	const tag = line.startsWith("ERROR ") ? line.slice(6) : "";
	if (tag === "EXISTS") return `write ${path} failed: file exists`;
	if (tag === "SYMLINK") return `write ${path} failed: a parent directory is a symbolic link`;
	if (tag === "OUTSIDE") return `write ${path} failed: outside the lane worktree`;
	return `write ${path} failed: ${redactThenClip(tag || result.stderr?.trim() || line || `exit ${result.code}`, 160)}`;
}

/**
 * `python3 -c` program (`sys.argv[1:]` are paths): stats each with the read program's guard — a symlinked
 * parent directory is refused (walked to the root), then the file is opened with `O_RDONLY | O_NONBLOCK |
 * O_NOFOLLOW` and `fstat`ed, so a symlink or a non-regular file is refused exactly where a read would refuse
 * it. Prints one line per path, in order: `OK <size> <mtimeMs>`, `MISSING`, or `ERROR <tag>` (`SYMLINK`, `NOTREG`, or the open error). Never exits non-zero for a per-path outcome.
 */
export const REMOTE_STAT_PROGRAM = [
	"import errno, os, stat, sys",
	"for p in sys.argv[1:]:",
	"    d = os.path.dirname(os.path.abspath(p))",
	"    ds = []",
	"    while d != os.path.dirname(d):",
	"        ds.append(d); d = os.path.dirname(d)",
	"    if any(map(os.path.islink, ds)): print('ERROR SYMLINK'); continue",
	"    try:",
	"        fd = os.open(p, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)",
	"    except FileNotFoundError: print('MISSING')",
	"    except OSError as e: print('ERROR SYMLINK' if e.errno == errno.ELOOP else 'ERROR ' + (e.strerror or 'cannot open'))",
	"    else:",
	"        try:",
	"            st = os.fstat(fd)",
	"            if not stat.S_ISREG(st.st_mode): print('ERROR NOTREG')",
	"            else: print('OK %d %d' % (st.st_size, st.st_mtime_ns // 1000000))",
	"        finally:",
	"            os.close(fd)",
].join("\n");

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
	const why = result.stderr?.trim() || result.stdout.trim() || `exit ${result.code}`;
	if (result.code !== 0 || lines.length !== paths.length)
		return { ok: false, error: `stat failed: ${redactThenClip(why, 120)}` };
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
