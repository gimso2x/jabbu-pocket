// Feature readiness independent of process survival: a sweep step that keeps failing is degraded even though the
// daemon itself stays up. A 5-minute sliding window counts recent failures per feature; the window emptying heals
// it. Pure in-memory state (no clock of its own) — daemon/feature-health.ts feeds failures and surfaces the report.

/** How far back a failure still counts toward degraded. */
export const READINESS_WINDOW_MS = 300_000;
/** Failures within one window that trip the degraded verdict. */
export const READINESS_FAILURE_THRESHOLD = 3;

/** One failure kept in a feature's window: when it happened and its one-line redacted cause. */
interface FeatureFailure {
	at: number;
	cause: string;
}

/** Degraded verdict for one feature: the window's count plus the first/last failure and the last cause. */
export interface FeatureReadiness {
	feature: string;
	failures: number;
	firstAt: number;
	lastAt: number;
	lastCause: string;
}

/** Readiness snapshot over every degraded feature; undefined while all are healthy. */
export interface ReadinessReport {
	windowMs: number;
	features: FeatureReadiness[];
}

/**
 * Per-feature sliding-window failure tracker: a feature is degraded while at least `threshold` failures sit inside
 * the window ending at `now` (a failure at `t` counts while `now - t < windowMs`, so the boundary itself heals),
 * and the verdict flips back on its own once the old failures leave the window.
 */
export class FunctionalReadiness {
	readonly #windowMs: number;
	readonly #threshold: number;
	readonly #failures = new Map<string, FeatureFailure[]>();

	constructor(windowMs = READINESS_WINDOW_MS, threshold = READINESS_FAILURE_THRESHOLD) {
		this.#windowMs = windowMs;
		this.#threshold = threshold;
	}

	/** Records one failure of `feature` at `now`, with a one-line cause for the report. */
	recordFailure(feature: string, cause: string, now: number): void {
		const window = this.#failures.get(feature) ?? [];
		window.push({ at: now, cause });
		this.#failures.set(feature, window);
	}

	/** True while at least `threshold` failures of `feature` sit inside the window ending at `now`. */
	degraded(feature: string, now: number): boolean {
		return this.inWindow(feature, now).length >= this.#threshold;
	}

	/** Snapshot of every currently degraded feature (sorted by feature name); undefined when none is degraded. */
	report(now: number): ReadinessReport | undefined {
		const features = [...this.#failures.keys()].sort().flatMap((feature) => this.verdict(feature, now));
		return features.length === 0 ? undefined : { windowMs: this.#windowMs, features };
	}

	private verdict(feature: string, now: number): FeatureReadiness[] {
		const window = this.inWindow(feature, now);
		if (window.length < this.#threshold) return [];
		const last = window[window.length - 1];
		const first = window[0];
		if (first === undefined || last === undefined) return [];
		return [{ feature, failures: window.length, firstAt: first.at, lastAt: last.at, lastCause: last.cause }];
	}

	private inWindow(feature: string, now: number): FeatureFailure[] {
		const window = this.#failures.get(feature) ?? [];
		const live = window.filter((failure) => failure.at > now - this.#windowMs);
		if (live.length !== window.length) this.#failures.set(feature, live);
		return live;
	}
}
