import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { PRIVATE_MODE, writeFileAtomic } from "../atomic-write";
import type { SloRecorder } from "./slo-recorder";
import { readStampFields } from "./stamp";

/** The histogram type `monitorEventLoopDelay` returns (derived: bun-types does not export `IntervalHistogram`). */
type LoopHistogram = ReturnType<typeof monitorEventLoopDelay>;

/** Sweep cadence of the daemon's periodic work (lanes tick, monitors, gates, approvals, media). */
export const DEFAULT_SWEEP_MS = 15_000;
/** Stamp file at `<home>/sweep-heartbeat`, updated at the end of every sweep. */
export const SWEEP_HEARTBEAT_FILE = "sweep-heartbeat";
/** A max event-loop delay past this warns `event_loop_blocked`: the one loop every mailbox depends on was stuck. */
export const EVENT_LOOP_WARN_MS = 5_000;
/** Loop-delay sampling resolution, ms: each sample wakes the idle loop; a recorded delay is up to this much short. */
const LOOP_RESOLUTION_MS = 250;

export interface SweepHeartbeat {
	/** Parsed from `ts=`. */
	ts: Date;
	/** Monotonic counter per writer (`seq=`), for clock-jump progression detection. */
	seq?: number | undefined;
	/** Max event-loop delay since previous sweep (`loop_ms=`). */
	loopMs: number | undefined;
	/** Discord gateway state (`discord=` + `discord_since=`); `connecting` is a live adapter mid-reconnect, `down` only a detached one. */
	discord?: { state: "up" | "down" | "connecting"; since: Date } | undefined;
	/** `draining=0|1`. */
	draining?: boolean | undefined;
}

/** What one beat records besides the loop delay. */
export interface BeatState {
	discord?: { state: "up" | "down" | "connecting"; since: number } | undefined;
	draining: boolean;
}

/** Reads the sweep heartbeat stamp; `undefined` when it does not exist or is unreadable. */
export function readSweepHeartbeat(homeDir: string): SweepHeartbeat | undefined {
	const stamp = readStampFields(join(homeDir, SWEEP_HEARTBEAT_FILE));
	if (stamp === undefined) return undefined;
	const { fields, ts } = stamp;
	const uint = (key: string): number | undefined => {
		const raw = fields.get(key);
		return raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : undefined;
	};
	const result: SweepHeartbeat = { ts, loopMs: uint("loop_ms") };
	const seq = uint("seq");
	if (seq !== undefined) result.seq = seq;
	const discordState = fields.get("discord");
	const discordSince = fields.get("discord_since");
	if (
		(discordState === "up" || discordState === "down" || discordState === "connecting") &&
		discordSince !== undefined
	) {
		const since = new Date(discordSince);
		if (!Number.isNaN(since.getTime())) result.discord = { state: discordState, since };
	}
	const draining = fields.get("draining");
	if (draining === "0" || draining === "1") result.draining = draining === "1";
	return result;
}

/**
 * Owns the event-loop delay histogram and the heartbeat stamp of one daemon. Every origin's mailbox runs on one Bun
 * event loop, so a blocked loop freezes everything at once — including the very `setInterval` that would notice. The
 * stamp is the proof of life after the fact: its age opens the `sweep_stalled` gate even when the loop never got a
 * chance to say anything while it was stuck, and the recorded `loop_ms` leaves a trace of how bad it was.
 */
/** How stale the stamp file may be: five rewrites per gate-window buy nothing under a 45 s stall gate. */
const HEARTBEAT_STAMP_MS = 5_000;

export class SweepHeartbeatWriter {
	readonly #homeDir: string;
	readonly #histogram: LoopHistogram;
	#seq = 0;
	/** When the stamp file was last rewritten: the file only has to be fresher than the stall gates read it. */
	#stampedAt: number | undefined;
	/** The state fields of the last written stamp: a connection or drain change is written at once, not at the window. */
	#writtenState: string | undefined;
	slo: SloRecorder | undefined;

	constructor(homeDir: string) {
		this.#homeDir = homeDir;
		this.#histogram = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS });
		this.#histogram.enable();
	}

	/** Records a finished sweep: stamps the file with the max loop delay since the last beat, then resets. */
	beat(now: number, state: BeatState = { draining: false }, monoNow = performance.now()): number {
		const loopMs = Math.round(this.#histogram.max / 1e6);
		this.#histogram.reset();
		const discord = state.discord;
		const connections =
			discord === undefined ? "" : ` discord=${discord.state} discord_since=${new Date(discord.since).toISOString()}`;
		const line = `ts=${new Date(now).toISOString()} loop_ms=${loopMs} seq=${++this.#seq}${connections} draining=${state.draining ? 1 : 0}\n`;
		// The stamp is read for its age (the `sweep_stalled` gate, 45 s in the watchdog, 2 min in the gate) and for the
		// connection fields, so a rewrite per sweep is 90 refreshes where one per window would do: each is a temp file, a
		// write and a rename. A changed state (a connection, a drain) or a changed loop maximum is written at once.
		const written = `${connections} draining=${state.draining ? 1 : 0} loop_ms=${loopMs}`;
		if (
			this.#stampedAt === undefined ||
			monoNow - this.#stampedAt >= HEARTBEAT_STAMP_MS ||
			written !== this.#writtenState
		) {
			writeFileAtomic(join(this.#homeDir, SWEEP_HEARTBEAT_FILE), line, PRIVATE_MODE);
			this.#stampedAt = monoNow;
			this.#writtenState = written;
		}
		this.slo?.tick(now);
		return loopMs;
	}

	stop(): void {
		this.#histogram.disable();
	}
}
