import { errorFields } from "../channel/text";
import type { Logger } from "../log";
import { shutdownTimeoutMs, testStopStallMs } from "./run-test-hooks";
import type { PendingTeardown } from "./teardown";

/** What `runDaemon` hands the signal handler: the daemon stop, the log, and the exit-code promise. */
export interface ShutdownDeps {
	/** Stops the daemon; called lazily — the handler is built before the daemon exists. */
	stop: () => Promise<void>;
	log: Logger;
	env: Record<string, string | undefined>;
	/** Resolved with the process exit code once the stop settles. */
	exited: PromiseWithResolvers<number>;
	/** Reads in-flight shutdown steps to include in `stop_timeout` / `stop_forced`. */
	pending?: () => readonly PendingTeardown[];
	/** Test seam for the process exit; default `process.exit`. */
	exit?: (code: number) => void;
}

/** The installed handler plus the stop request it records for `runDaemon` (a signal during `start()`). */
export interface ShutdownHandle {
	/** The SIGTERM/SIGINT handler. */
	handle: (signal: string) => void;
	/** True once the first stop signal arrived. */
	readonly stopping: boolean;
	/** The first stop signal, if any. */
	readonly signal: string | undefined;
}

/**
 * Bounds a cleanup stop the way the signal path is bounded: the stop runs to its end, but a stop that never settles
 * warns `stop_timeout` and lets the caller proceed (log stop, lock release, exit) instead of wedging the process
 * with the single-instance lock held. The stop keeps running in the background; the process exit abandons it, as
 * the signal path's force-exit does.
 */
function pendingField(pending?: () => readonly PendingTeardown[]): { pending?: readonly PendingTeardown[] } {
	if (pending === undefined) return {};
	try {
		const items = pending();
		return items.length > 0 ? { pending: items } : {};
	} catch {
		return {};
	}
}

export async function stopBounded(
	stop: () => Promise<void>,
	boundMs: number,
	log: Logger,
	pending?: () => readonly PendingTeardown[],
): Promise<void> {
	const done = await Promise.race([
		stop()
			.catch(() => undefined)
			.then(() => true),
		Bun.sleep(boundMs).then(() => false),
	]);
	if (!done) log.warn("stop_timeout", { boundMs, ...pendingField(pending) });
}

/**
 * The SIGTERM/SIGINT handler of `runDaemon`. The first signal starts a graceful stop under one overall bound
 * (60 s, inside the packaged unit's TimeoutStopSec=90); a second signal, or the bound expiring while the stop is
 * still in flight, force-exits 1 at once instead of waiting out a hung pump or idle-wait. The bound timer is
 * cleared when the stop settles, so a clean stop never logs `stop_timeout` late. A signal after the stop settled
 * is ignored instead: the clean exit is already on its way, and force-exiting would skip the lock release and
 * restart the daemon under `Restart=on-failure`.
 */
export function createShutdown(deps: ShutdownDeps): ShutdownHandle {
	const { stop, log, env, exited, pending } = deps;
	const exit = deps.exit ?? ((code) => process.exit(code));
	const boundMs = shutdownTimeoutMs(env, 60_000);
	let signals = 0;
	/** The stop already settled: a later signal must not force-exit, the clean exit is already on its way. */
	let settled = false;
	let firstSignal: string | undefined;
	const handle = (signal: string) => {
		log.info("signal", { signal });
		if (++signals > 1) {
			if (settled) {
				// The stop settled and `runDaemon` is doing its synchronous cleanup (lock release, then exit 0):
				// a late signal must not turn the clean stop into a force-exit 1 and a daemon restart.
				log.info("signal_after_stop", { signal });
				return;
			}
			log.warn("stop_forced", { signal, ...pendingField(pending) });
			exit(1);
			return;
		}
		firstSignal = signal;
		const timer = setTimeout(() => {
			log.warn("stop_timeout", { boundMs, ...pendingField(pending) });
			exit(1);
		}, boundMs);
		const stallMs = testStopStallMs(env);
		const stopped = stallMs === undefined ? stop() : Bun.sleep(stallMs).then(() => stop());
		stopped
			.then(
				() => {
					settled = true;
					exited.resolve(0);
				},
				(error: unknown) => {
					settled = true;
					log.error("stop_failed", { ...errorFields(error) });
					exited.resolve(1);
				},
			)
			.finally(() => clearTimeout(timer));
	};
	return {
		handle,
		get stopping() {
			return signals > 0;
		},
		get signal() {
			return firstSignal;
		},
	};
}
