/**
 * Manually advanced clock for tests: pass `clock.now` (wall) or `clock.monoNow` (monotonic) wherever the code takes a
 * time source. `advance` moves both; `advanceWall`/`advanceMono` step one alone (NTP/VM jump, backward jump).
 */
export class FakeClock {
	constructor(
		public t = 1_000_000,
		public m = t,
	) {}
	now = (): number => this.t;
	monoNow = (): number => this.m;
	advance(ms: number): void {
		this.t += ms;
		this.m += ms;
	}
	/** Wall-only step: the monotonic clock does not follow. */
	advanceWall(ms: number): void {
		this.t += ms;
	}
	/** Monotonic-only step: real time passes while the wall clock stands still. */
	advanceMono(ms: number): void {
		this.m += ms;
	}
}
