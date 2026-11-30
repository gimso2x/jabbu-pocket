import {
	accessSync,
	closeSync,
	constants,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killTree } from "../core/terminate-tree";
import { buildChildEnv } from "./env";

/**
 * Why `ompExecutable` cannot host an RPC child, checked before every spawn, by the `omp_runtime` gate, `jabbu-pocket doctor`
 * and `jabbu-pocket omp trial`. The child is the executable itself (the package's `dist/cli.js` or the standalone binary), so
 * the only requirement is that it runs and names itself `omp/<x.y.z>`.
 */
export interface OmpRuntimeProblem {
	code: "omp_executable_missing";
	/** Short `key=value` detail for gates and logs. */
	detail: string;
	/** Human-readable cause with the fix. */
	message: string;
}

const VERSION_TIMEOUT_MS = 15_000;
const VERSION_LINE = /^omp\/(\d+\.\d+\.\d+\S*)/;

/** Versions and failures already read, by executable identity (realpath, mtime, size, mode): unchanged executables run `--version` once per process, and a remembered failure keeps the gate reporting it without re-spawning. */
const knownVersions = new Map<string, string>();
const knownProblems = new Map<string, OmpRuntimeProblem>();

/** Remember a failure verdict under this identity and return it. */
function rememberProblem(key: string, failure: OmpRuntimeProblem): OmpRuntimeProblem {
	knownProblems.set(key, failure);
	return failure;
}

function errProblem(executable: string, error: unknown, verb: string): OmpRuntimeProblem {
	const reason = error instanceof Error && "code" in error ? String(error.code) : String(error);
	return problem(executable, `error=${reason}`, `${executable} cannot be ${verb} (${reason})`);
}

function identity(executable: string): string | OmpRuntimeProblem {
	try {
		const real = realpathSync(executable);
		accessSync(real, constants.X_OK);
		const stat = statSync(real);
		return `${real}\0${stat.mtimeMs}\0${stat.size}\0${stat.mode}`;
	} catch (error) {
		return errProblem(executable, error, "read");
	}
}

const killGroup = (pid: number): void => killTree(pid, "SIGKILL");

const timeoutProblem = (executable: string, timeoutMs: number): OmpRuntimeProblem =>
	problem(executable, "error=timeout", `\`${executable} --version\` did not finish within ${timeoutMs / 1000}s`);

function problem(executable: string, detail: string, cause: string): OmpRuntimeProblem {
	return {
		code: "omp_executable_missing",
		detail: `${detail} path=${executable}`,
		message: `${cause}; point ompExecutable at an omp executable (\`command -v omp\`, or the standalone binary / dist/cli.js of the package).`,
	};
}

/** The verdict on one `--version` run; a version is remembered under `key`. */
function verdict(
	executable: string,
	key: string,
	run: { exitCode: number | null; stdout: string; stderr: string },
): OmpRuntimeProblem | undefined {
	const version = VERSION_LINE.exec(run.stdout.trim())?.[1];
	if (run.exitCode === 0 && version !== undefined) {
		knownVersions.set(key, version);
		return undefined;
	}
	const shown = (run.stdout.trim() || run.stderr.trim()).split("\n")[0]?.slice(0, 200) ?? "";
	const msg = `\`${executable} --version\` did not print omp/<version> (exit ${run.exitCode ?? "killed"}: ${shown || "no output"})`;
	return rememberProblem(key, problem(executable, `version=unrecognized exit=${run.exitCode ?? "killed"}`, msg));
}

/**
 * Runs `<executable> --version` with `env` (the child's PATH decides which bun runs `cli.js`); by default the
 * environment an omp child gets, without the bot's `SLACK_`/`JABBU_` secrets.
 */
export async function checkOmpRuntime(
	executable: string,
	env: Record<string, string | undefined> = buildChildEnv(),
	timeoutMs = VERSION_TIMEOUT_MS,
): Promise<OmpRuntimeProblem | undefined> {
	const key = identity(executable);
	if (typeof key !== "string") return key;
	if (knownVersions.has(key)) return undefined;
	if (knownProblems.has(key)) return knownProblems.get(key);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		// Own process group: on timeout the whole tree is killed, because a launcher's grandchild holding stdout open
		// would keep the read waiting past the limit.
		const child = Bun.spawn([executable, "--version"], {
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			detached: true,
		});
		const timedOut = new Promise<"timeout">((resolve) => {
			timer = setTimeout(() => resolve("timeout"), timeoutMs);
		});
		const finished = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
		const result = await Promise.race([finished, timedOut]);
		if (result === "timeout") {
			killGroup(child.pid);
			await child.exited;
			return rememberProblem(key, timeoutProblem(executable, timeoutMs));
		}
		const [stdout, stderr, exitCode] = result;
		return verdict(executable, key, { exitCode, stdout, stderr });
	} catch (error) {
		return errProblem(executable, error, "run");
	} finally {
		// Never fire after a normal exit: the pgid may be reused by then.
		clearTimeout(timer);
	}
}

/** `checkOmpRuntime` for synchronous callers (the gate list); shares its remembered versions. */
export function checkOmpRuntimeSync(
	executable: string,
	env: Record<string, string | undefined> = buildChildEnv(),
	timeoutMs = VERSION_TIMEOUT_MS,
): OmpRuntimeProblem | undefined {
	const key = identity(executable);
	if (typeof key !== "string") return key;
	if (knownVersions.has(key)) return undefined;
	if (knownProblems.has(key)) return knownProblems.get(key);
	// Output goes to a file, not a pipe: a grandchild holding a pipe open would keep the call waiting past the limit.
	let [dir, outFd, errFd]: [string?, number?, number?] = [];
	try {
		dir = mkdtempSync(join(tmpdir(), "jabbu-omp-version-"));
		outFd = openSync(join(dir, "out"), "w");
		errFd = openSync(join(dir, "err"), "w");
		// Own process group and SIGKILL (a launcher may ignore SIGTERM): the whole tree dies with the timeout.
		const run = Bun.spawnSync([executable, "--version"], {
			env,
			stdin: "ignore",
			stdout: outFd,
			stderr: errFd,
			detached: true,
			timeout: timeoutMs,
			killSignal: "SIGKILL",
		});
		if (run.exitedDueToTimeout) {
			killGroup(run.pid);
			return rememberProblem(key, timeoutProblem(executable, timeoutMs));
		}
		return verdict(executable, key, {
			exitCode: run.exitCode,
			stdout: readFileSync(join(dir, "out"), "utf8"),
			stderr: readFileSync(join(dir, "err"), "utf8"),
		});
	} catch (error) {
		return errProblem(executable, error, "run");
	} finally {
		for (const fd of [outFd, errFd]) if (fd !== undefined) closeSync(fd);
		if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
	}
}
