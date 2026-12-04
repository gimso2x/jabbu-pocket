import { DEFAULT_STDOUT_CAP, type RunProcessResult, remoteShellQuote } from "../dispatch/omp";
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
