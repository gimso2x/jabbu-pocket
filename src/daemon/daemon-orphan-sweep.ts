import { realpathSync } from "node:fs";
import { linuxProc, type ProcSource, type SignalSender } from "../core/terminate-tree";
import {
	findOrphans,
	HOST_HOME_MARK,
	linuxProcDetails,
	type PendingSignal,
	type ProcDetails,
	reapOrphans,
} from "../ops/orphan-reaper";
import type { DaemonContext } from "./daemon-context";
import type { TaskRpcEnv } from "./daemon-task-resume";

export const ORPHAN_SWEEP_INTERVAL_MS = 60_000;
export const ORPHAN_KILL_AFTER_MS = 30_000;

/** The mark a home's bot children carry: `OMP_HOST_HOME=<real path of homeDir>` (homeDir itself when it cannot be resolved). */
export function hostHomeMark(homeDir: string): string {
	try {
		return realpathSync(homeDir);
	} catch {
		return homeDir; // missing or unresolvable path: the configured path is the mark
	}
}

/** Wraps the bot RPC env builder: every child env gains `OMP_HOST_HOME`, the mark the orphan reaper judges ownership by. */
export function withHostMark(
	botRpcEnv: (ompProfile: string | undefined, base?: Record<string, string | undefined>) => TaskRpcEnv,
	homeDir: string,
): (ompProfile: string | undefined, base?: Record<string, string | undefined>) => TaskRpcEnv {
	const mark = hostHomeMark(homeDir);
	return (ompProfile, base) => {
		const rpc = botRpcEnv(ompProfile, base);
		return { ...rpc, env: { ...rpc.env, [HOST_HOME_MARK]: mark } };
	};
}

/** Test seams; the defaults read and signal the real `/proc`. */
export interface OrphanSweepDeps {
	proc?: ProcSource;
	details?: ProcDetails;
	send?: SignalSender;
	/** The daemon's pid (default `process.pid`): itself, its ancestors and its descendants are never targets. */
	daemonPid?: number;
}

/**
 * Every minute: SIGTERM to the orphan omp trees a daemon that died left behind (bot RPC children carrying this home's
 * `OMP_HOST_HOME` mark that are not the daemon itself, its ancestors or its descendants), then SIGKILL to those still
 * the same process `ORPHAN_KILL_AFTER_MS` (30s) later. At boot only the SIGTERM goes out. Never throws: a failed reap
 * is logged and the next sweep judges again.
 */
export class DaemonOrphanSweep {
	readonly #ctx: DaemonContext;
	readonly #proc: ProcSource;
	readonly #details: ProcDetails;
	readonly #send: SignalSender;
	readonly #daemonPid: number;
	#lastSweepAt: number | undefined; // wall clock of the last check; the boot reap counts, so the first periodic one is a minute later
	/** Kept across sweeps: each signalled pid, its start time and when it got its SIGTERM, until its SIGKILL or its exit. */
	readonly #pending = new Map<number, PendingSignal>();

	constructor(ctx: DaemonContext, deps: OrphanSweepDeps = {}) {
		this.#ctx = ctx;
		this.#proc = deps.proc ?? linuxProc;
		this.#details = deps.details ?? linuxProcDetails;
		this.#send = deps.send ?? ((pid, signal) => process.kill(pid, signal));
		this.#daemonPid = deps.daemonPid ?? process.pid;
	}

	/** Once at boot, before any child is started: SIGTERM to what the daemon that died left behind. SIGKILL is the first periodic sweep's. */
	reapAtBoot(): void {
		this.#lastSweepAt = this.#ctx.clock.now();
		this.#reap(Number.POSITIVE_INFINITY);
	}

	/** Every `ORPHAN_SWEEP_INTERVAL_MS`: SIGTERM to new orphans, SIGKILL to those still alive `ORPHAN_KILL_AFTER_MS` after their SIGTERM. */
	maybeSweep(): void {
		const now = this.#ctx.clock.now();
		if (this.#lastSweepAt !== undefined && now - this.#lastSweepAt < ORPHAN_SWEEP_INTERVAL_MS) return;
		this.#lastSweepAt = now;
		this.#reap(ORPHAN_KILL_AFTER_MS);
	}

	/** One `/proc` snapshot judged, then signalled; the time since a SIGTERM is read on the monotonic clock when there is one. */
	#reap(killAfterMs: number): void {
		const { clock, log } = this.#ctx;
		try {
			const plan = findOrphans({
				homeMark: hostHomeMark(this.#ctx.options.config.homeDir),
				daemonPid: this.#daemonPid,
				proc: this.#proc,
				details: this.#details,
			});
			const report = reapOrphans(
				plan,
				{ proc: this.#proc, send: this.#send, now: () => clock.monoNow?.() ?? clock.now(), pending: this.#pending },
				killAfterMs,
			);
			if (report.roots + report.members + report.killed > 0)
				log.info("orphan_reaped", {
					roots: report.roots,
					members: report.members,
					termed: report.termed,
					killed: report.killed,
					skipped: report.skipped,
					unowned: report.unowned,
					live_owned: plan.liveOwned,
					signalled: report.signalled,
				});
		} catch (error) {
			log.warn("orphan_reap_failed", { error: String(error) });
		}
	}
}
