import type { SnapshotDeps } from "../../src/dashboard/snapshot";

/**
 * SnapshotDeps for a snapshot with no daemon and no peer hosts. Defaults, each replaceable via `over`:
 * repoDir "/srv/jabbu", timezone "Asia/Seoul", config undefined, callDaemon throws "no daemon",
 * run exits 1 with empty output, ompVersion "omp-stub 0.0.0", collectGates returns [].
 * `homeDir` and `now` are always the caller's.
 */
export function stubSnapshotDeps(over: Partial<SnapshotDeps> & Pick<SnapshotDeps, "homeDir" | "now">): SnapshotDeps {
	return {
		repoDir: "/srv/jabbu",
		timezone: "Asia/Seoul",
		config: undefined,
		callDaemon: async () => {
			throw new Error("no daemon");
		},
		run: async () => ({ code: 1, stdout: "", timedOut: false }),
		ompVersion: async () => "omp-stub 0.0.0",
		collectGates: () => [],
		...over,
	};
}
