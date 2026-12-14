import type { JabbuConfig } from "../config";
import { realProcessRunner } from "../dispatch/omp";
import type { Logger } from "../log";
import { createDaemonSessionLeaseChecker, type SessionLeaseCheck } from "../omp/session-lease";
import type { Store } from "../store/db";

/**
 * The daemon's session lease checker: `createDaemonSessionLeaseChecker` plus the real child runner. The runner lives in
 * the dispatch layer, so the omp module takes it as a parameter and the daemon layer wires it here.
 */
export function daemonSessionLeaseChecker(
	store: Pick<Store, "getCursor">,
	config: () => JabbuConfig,
	log: Logger,
): (originKey: string, sessionFile: string) => Promise<SessionLeaseCheck> {
	return createDaemonSessionLeaseChecker({ config, store, log, run: realProcessRunner });
}
