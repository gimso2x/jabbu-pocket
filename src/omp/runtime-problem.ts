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

/** Errno codes of a failed spawn that may clear by itself (fd or process limits). */
const TRANSIENT_ERRNOS = new Set(["EAGAIN", "EMFILE", "ENFILE", "ENOMEM"]);

/**
 * Whether a failed spawn may clear by itself (fd or process limits): reported like any failure, but not remembered, so
 * the next check runs the executable again.
 */
export function isTransientSpawnError(error: unknown): boolean {
	return TRANSIENT_ERRNOS.has(error instanceof Error && "code" in error ? String(error.code) : String(error));
}

export function problem(executable: string, detail: string, cause: string): OmpRuntimeProblem {
	return {
		code: "omp_executable_missing",
		detail: `${detail} path=${executable}`,
		message: `${cause}; point ompExecutable at an omp executable (\`command -v omp\`, or the standalone binary / dist/cli.js of the package).`,
	};
}

/** The executable could not be read or run: the reason is its errno code when it has one. */
export function errProblem(executable: string, error: unknown, verb: string): OmpRuntimeProblem {
	const reason = error instanceof Error && "code" in error ? String(error.code) : String(error);
	return problem(executable, `error=${reason}`, `${executable} cannot be ${verb} (${reason})`);
}
