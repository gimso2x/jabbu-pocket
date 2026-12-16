import { appendFile, write as writeFd } from "node:fs";
import { workerData } from "node:worker_threads";
import { sampleHostPressure } from "./host-pressure";

/**
 * The watchdog's own thread: once the main thread's beat counter stalls for `stallMs` it logs `watchdog_kill` with the
 * host's memory/IO pressure and SIGKILLs the process for systemd (`Restart=on-failure`); it never waits on the main thread.
 */
const { beats, stallMs, logPath, killGraceMs } = workerData as {
	beats: SharedArrayBuffer;
	stallMs: number;
	logPath?: string;
	killGraceMs?: number;
};
const counter = new Int32Array(beats);
let seen = Atomics.load(counter, 0);
let movedAt = performance.now(); // monotonic clock: a wall-clock step (NTP, suspend/resume) must not read as a stall
const KILL_GRACE_MS = killGraceMs ?? 2_000; // a loaded host (the moment a stall happens) can take over 500ms to land the log append
// Ten looks per stall window, at most one a second: the 120 s limit keeps its 1 s cadence, a test's short limit is
// not held up by it.
const CHECK_MS = Math.min(1_000, stallMs / 10);

const timer = setInterval(() => {
	const now = performance.now();
	const value = Atomics.load(counter, 0);
	if (value !== seen) {
		seen = value;
		movedAt = now;
		return;
	}
	if (now - movedAt < stallMs) return;
	clearInterval(timer);
	// The record goes through the thread pool: a write that blocks (a FIFO log, a full stderr pipe) must not keep the
	// kill from happening, so SIGKILL follows when the writes settle or after KILL_GRACE_MS.
	const kill = () => process.kill(process.pid, "SIGKILL");
	// wallclock-ok: the ts of the log line is a calendar time; the stall itself is judged on performance.now()
	const line = `${JSON.stringify({ ts: new Date().toISOString(), level: "error", event: "watchdog_kill", stalled_ms: Math.round(now - movedAt), pid: process.pid, host: sampleHostPressure() })}\n`;
	setTimeout(kill, KILL_GRACE_MS); // after the host sample: its /proc reads must not eat the writes' grace
	let pending = logPath === undefined ? 1 : 2;
	const settled = () => {
		pending -= 1;
		if (pending === 0) kill();
	};
	writeFd(2, line, settled); // stderr closed or full: the file below is the record
	if (logPath !== undefined) appendFile(logPath, line, { mode: 0o600 }, settled);
}, CHECK_MS);
