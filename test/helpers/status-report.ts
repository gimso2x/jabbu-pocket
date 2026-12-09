import type { StatusReport } from "../../src/daemon/status";

/**
 * A running-daemon StatusReport with nothing in flight. Defaults, each replaceable via `over`:
 * ompVersion "omp/0.0.0-stub", timezone "Asia/Seoul", daemonRunning true, no origins, zeroed ledger and
 * inbound counters, no monitors, no open gates. No optional field (version, head, phase, ...) is set.
 */
export function emptyStatus(over: Partial<StatusReport> = {}): StatusReport {
	return {
		ompVersion: "omp/0.0.0-stub",
		timezone: "Asia/Seoul",
		daemonRunning: true,
		origins: [],
		ledger: { pending: 0, inflight: 0, confirmed: 0, ambiguous: 0, expired: 0 },
		inbound: { pending: 0, dispatched: 0, answered: 0, failed_notified: 0, discarded: 0, uncertain: 0 },
		monitors: { count: 0, next: null },
		openGates: [],
		...over,
	};
}
