import type { DashboardSnapshot } from "../../src/dashboard/snapshot";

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
