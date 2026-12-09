import type { DashboardSnapshot, SnapshotDeps } from "../../src/dashboard/snapshot";

/**
 * SnapshotDeps for a snapshot with no daemon and no peer hosts. Defaults, each replaceable via `over`:
 * repoDir "/srv/jabbu", timezone "Asia/Seoul", config undefined, callDaemon throws "no daemon",
 * run exits 1 with empty output, ompVersion "omp-stub 0.0.0", hostOps throws "no hosts", collectGates returns [].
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
		hostOps: () => {
			throw new Error("no hosts");
		},
		collectGates: () => [],
		...over,
	};
}

/** Minimal disconnected DashboardSnapshot for web/dashboard tests that do not exercise real snapshot data. */
export function emptySnapshot(overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot {
	return {
		generatedAt: "2026-11-25T12:00:00+09:00",
		timezone: "Asia/Seoul",
		daemon: { ok: false, error: "daemon_down" },
		turns: { ok: false, error: "no_db" },
		tasks: { ok: false, error: "no_db" },
		lanes: { ok: false, error: "no_db" },
		herdr: { ok: false, error: "off" },
		approvals: { ok: false, error: "no_db" },
		monitors: { ok: false, error: "no_db" },
		alerts: { ok: false, error: "no_db" },
		gates: { ok: false, error: "no_db" },
		backup: { ok: false, error: "no_db" },
		jobs: { ok: false, error: "no_db" },
		...overrides,
	};
}
