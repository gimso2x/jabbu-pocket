import { DEFAULT_STDOUT_CAP, remoteShellQuote } from "../dispatch/omp";
import type { RunProcessResult } from "../omp/process-runner-types";
import { redactThenClip } from "../redact";

/**
 * Remote file reads and hashes that never follow a symlink: the guard and the open happen in ONE ssh step, so a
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
const REMOTE_READ_PROGRAM = [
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

type RemoteReadOutcome = { kind: "ok"; value: Buffer } | { kind: "missing" } | { kind: "error"; message: string };

/**
 * `python3 -c` program (`sys.argv[1]` is the path, `[2]` the directory it must stay inside, `[3]` the byte cap):
 * hashes a regular file without pulling it over ssh — the evidence verifier's 10 MiB cap, not the read program's
 * 64 KiB one. `lstat` refuses a symlink final component, `realpath` refuses a symlinked directory on the way
 * (`OUTSIDE`, the local twin's `realpath` containment check), and the open itself is `O_NOFOLLOW` so a swap
 * between the checks and the open still fails. Prints exactly one line: `OK <sha256 hex>`, `MISSING`, or
 * `ERROR <tag>` (`SYMLINK`, `NOTREG`, `OUTSIDE`, `TOOLARGE`, or the open error).
 */
const REMOTE_HASH_PROGRAM = [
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

type RemoteHashOutcome = { kind: "ok"; value: string } | { kind: "missing" } | { kind: "error"; message: string };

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
