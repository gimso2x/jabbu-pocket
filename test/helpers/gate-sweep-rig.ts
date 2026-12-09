import type { Database } from "bun:sqlite";
import type { JabbuConfig } from "../../src/config";
import type { DaemonContext } from "../../src/daemon/daemon-context";
import { GateSweep } from "../../src/daemon/daemon-sweeps";
import type { DaemonOptions } from "../../src/daemon/daemon-types";
import { createLogger } from "../../src/log";
import { redact } from "../../src/redact";
import type { Store } from "../../src/store/db";

/** A config with a Discord alert channel, the routable owner target every notice-posting sweep test needs. */
export function alertConfig(home: string): Record<string, unknown> {
	return { homeDir: home, channels: { discord: { alertChannelId: "alert-channel" } } };
}

/** The status of one gate's alert incident (`gate:<name>`), or null when the gate never opened. */
export function gateIncident(store: Store, gate: string): { status: string } | null {
	return (store as unknown as { db: Database }).db
		.query("SELECT status FROM alert_incidents WHERE scope = ?")
		.get(`gate:${gate}`) as { status: string } | null;
}

export interface BootSweepOptions {
	config: Record<string, unknown>;
	store: Store;
	/** Wall clock shared by the context and the logger. */
	clock: { now: () => number };
	/** Monotonic clock the sweep throttle and jump guard read. */
	monoNow: () => number;
	/** Pushes each notice text posted through a Discord adapter; without it no adapter is registered. */
	notices?: string[];
	/** Receives each log line; without it the logger is silent. */
	logs?: string[];
	/** Pins a 1 s sweep throttle and idle host probes (zero load, 4 CPUs, roomy disks). */
	quietHost?: boolean;
}

/** A `GateSweep` over a caller-owned store whose wall and monotonic clocks are independent. */
export function bootSweep(opts: BootSweepOptions): GateSweep {
	const { clock, notices, logs } = opts;
	const options = {
		config: opts.config as unknown as JabbuConfig,
		monoNow: opts.monoNow,
		...(opts.quietHost
			? {
					gateSweepMs: 1000,
					hostLoad: {
						loadavg: () => [0, 0, 0],
						cpuCount: () => 4,
						meminfo: () => undefined,
						cgroup: () => undefined,
					},
					statfs: (_path: string) => ({ bavail: 50 * 262_144, blocks: 100 * 262_144, bsize: 4096 }),
				}
			: {}),
	} as unknown as DaemonOptions;
	const adapters = new Map(
		notices
			? [
					[
						"discord",
						{
							postNotice: async (_channel: string, text: string) => {
								notices.push(text);
								return true;
							},
						},
					],
				]
			: [],
	);
	const ctx = {
		options,
		clock,
		clockFormat: new Intl.DateTimeFormat("en-US", { timeZone: "UTC" }),
		log: createLogger({ sink: (line) => logs?.push(line), clock, redact }),
		channels: {},
		adapters,
		frozen: () => undefined,
		store: opts.store,
		router: undefined,
		lanes: undefined,
		broker: undefined,
		wikiNotes: undefined,
		taskGates: undefined,
		lander: undefined,
		checkRunner: undefined,
		remoteCheckRunner: undefined,
		taskSweeper: undefined,
		requestIdleSweep: () => {},
	} as unknown as DaemonContext;
	return new GateSweep(ctx);
}
