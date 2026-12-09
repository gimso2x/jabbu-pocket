import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { heavyRunPaths } from "../heavy-run";
import { ledgerVersion } from "./ledger-version";
import { withTimeout } from "./peer-work";
import { cleanError } from "./section-cache";
import type { DashboardSnapshot } from "./snapshot";

/** A snapshot is reused this long: IPC, herdr, ssh and git are not asked again inside it. */
export const SNAPSHOT_TTL_MS = 10_000;
/** A snapshot build still running after this is given up (answered as a failed snapshot). */
const SNAPSHOT_BUILD_TIMEOUT_MS = 30_000;
/** An unchanged home is read again after this long at the latest: ages and load figures may be this late. */
export const SNAPSHOT_MAX_AGE_MS = 60_000;
/**
 * A snapshot of a home that changed since is no longer answered ahead of a new one once it is this old: the read
 * waits for the build. Two polls of boot-client's 15 s poll, so an open tab always gets an answer at once and sees a
 * snapshot about one poll old, while a tab that was not asking for 30 s (hidden, polling once a minute) waits.
 */
export const SNAPSHOT_STALE_MAX_MS = 30_000;
/**
 * The same limit for a home that did not change: its snapshot differs only in ages and load figures, so it is
 * refreshed in the background at {@link SNAPSHOT_MAX_AGE_MS} and answered meanwhile for as long as that build may
 * take ({@link SNAPSHOT_BUILD_TIMEOUT_MS}). With only {@link SNAPSHOT_STALE_MAX_MS} the minute-old rebuild would block a read.
 */
export const SNAPSHOT_STILL_STALE_MAX_MS = SNAPSHOT_MAX_AGE_MS + SNAPSHOT_BUILD_TIMEOUT_MS;

/**
 * A background rebuild starts this long after the read that asked for it. A build's first, synchronous stretch is
 * about 40 ms of database reads that keep the event loop from writing the answer; a macrotask or `setImmediate` is
 * not enough to let the answer out first (measured: 38~49 ms per poll), 20 ms is (2~12 ms).
 */
const REFRESH_DELAY_MS = 20;

/** Where a failed background rebuild is heard unless the caller says otherwise: the dashboard's log, redacted, one line. */
const logRefreshFailure = (error: unknown): void => {
	process.stderr.write(
		`dashboard snapshot_failed: ${cleanError(error instanceof Error ? error.message : String(error))}\n`,
	);
};

/** What a snapshot is made of that can change without a database commit: the job files and the heavy-run states. */
function filesStamp(dir: string): string {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return "";
	}
	return names
		.map((name) => {
			try {
				const stat = statSync(join(dir, name));
				return `${name}:${stat.mtimeMs}:${stat.size}`;
			} catch {
				return name;
			}
		})
		.join(",");
}

/**
 * Tells whether a home changed since the last look, cheaply: SQLite's `data_version` of the own and each peer's ledger (it moves when
 * another connection commits) and the job and heavy-run files.
 */
export function homeChangeStamp(homeDir: string, peers: readonly { home: string; ssh?: string }[] = []): () => string {
	const dbPaths = [homeDir, ...peers.filter((peer) => peer.ssh === undefined).map((peer) => peer.home)].map((home) =>
		join(home, "jabbu.db"),
	);
	return () =>
		[...dbPaths.map(ledgerVersion), filesStamp(join(homeDir, "jobs")), filesStamp(heavyRunPaths().states)].join("|");
}

/**
 * The snapshot behind a poll, answered at once from the last good build, however old it is up to
 * {@link SNAPSHOT_STALE_MAX_MS} (a home that did not change: {@link SNAPSHOT_STILL_STALE_MAX_MS}). Inside
 * {@link SNAPSHOT_TTL_MS} of that build nothing else happens. After it, one rebuild is started in the background (never two at once) when `stamp` says the home changed or
 * {@link SNAPSHOT_MAX_AGE_MS} passed; the next read gets its result. So a poll never waits for a build, and an open
 * tab sees a snapshot about one poll old. Only the first read, a clock that went back, or a last good build older
 * than the stale max waits for a build, and then fails with it. A background build that fails is handed to `onError`
 * (default: a `snapshot_failed` line on stderr) and the last good snapshot keeps being served until it is too old. A
 * build still in flight when the stamp moves is shared, not orphaned: the swap waits until it settles and the next
 * refresh rebuilds on the changed stamp.
 */
export function createStampedSnapshotCache(
	build: () => Promise<DashboardSnapshot>,
	now: () => number,
	stamp: () => string,
	buildTimeoutMs: number = SNAPSHOT_BUILD_TIMEOUT_MS,
	onError: (error: unknown) => void = logRefreshFailure,
): (() => Promise<DashboardSnapshot>) & { idle: () => Promise<void> } {
	let inner = createSnapshotCache(build, now, SNAPSHOT_MAX_AGE_MS, buildTimeoutMs);
	let builtAt: number | undefined;
	let builtStamp = "";
	/** The inner cache, swapped for a new one when the home changed or the max age passed. */
	const current = (): Promise<{ snapshot: DashboardSnapshot; stamp: string }> => {
		const at = now();
		const age = builtAt === undefined ? Number.POSITIVE_INFINITY : at - builtAt;
		if (age < 0 || age >= SNAPSHOT_TTL_MS) {
			const seen = stamp();
			if (!inner.hasPending() && (age < 0 || age >= SNAPSHOT_MAX_AGE_MS || seen !== builtStamp)) {
				inner = createSnapshotCache(build, now, SNAPSHOT_MAX_AGE_MS, buildTimeoutMs);
				builtAt = at;
				builtStamp = seen;
			}
		}
		const builtFor = builtStamp;
		return inner().then((snapshot) => ({ snapshot, stamp: builtFor }));
	};
	let last: { at: number; snapshot: DashboardSnapshot; stamp: string } | undefined;
	let refreshing: Promise<void> | undefined;
	const adopt = ({ snapshot, stamp: built }: { snapshot: DashboardSnapshot; stamp: string }): DashboardSnapshot => {
		if (last?.snapshot !== snapshot) last = { at: now(), snapshot, stamp: built };
		return snapshot;
	};
	const read = (): Promise<DashboardSnapshot> => {
		const age = last === undefined ? Number.POSITIVE_INFINITY : now() - last.at;
		if (last === undefined || age < 0) return current().then(adopt);
		const tooOld = (): boolean =>
			age >= (stamp() === last?.stamp ? SNAPSHOT_STILL_STALE_MAX_MS : SNAPSHOT_STALE_MAX_MS);
		if (age >= SNAPSHOT_TTL_MS && tooOld()) return current().then(adopt);
		if (age >= SNAPSHOT_TTL_MS && refreshing === undefined) {
			refreshing = new Promise<void>((resolve) => setTimeout(resolve, REFRESH_DELAY_MS).unref())
				.then(current)
				.then(adopt)
				.then(() => undefined, onError)
				.finally(() => {
					refreshing = undefined;
				});
		}
		return Promise.resolve(last.snapshot);
	};
	return Object.assign(read, { idle: async () => void (await refreshing) });
}

/** The snapshot behind every request: reused for `ttlMs` after it was built, and requests that arrive while one is
 * being built wait for that same build. A failed build is remembered the same long: reads inside the TTL get the same
 * rejection instead of starting a new build each time, and only after the TTL may one rebuild be tried. The timeout
 * only bounds each waiter's wait: a build still running after `buildTimeoutMs` stays shared until it settles, and
 * only then may the next request start a new build.
 */
export function createSnapshotCache(
	build: () => Promise<DashboardSnapshot>,
	now: () => number,
	ttlMs: number = SNAPSHOT_TTL_MS,
	buildTimeoutMs: number = SNAPSHOT_BUILD_TIMEOUT_MS,
): (() => Promise<DashboardSnapshot>) & { hasPending: () => boolean } {
	let cached: { at: number; snapshot: DashboardSnapshot } | undefined;
	let failed: { at: number; error: unknown } | undefined;
	let pending: Promise<DashboardSnapshot> | undefined;
	const read = (): Promise<DashboardSnapshot> => {
		if (cached !== undefined) {
			const age = now() - cached.at;
			if (age >= 0 && age < ttlMs) return Promise.resolve(cached.snapshot);
		}
		if (failed !== undefined) {
			const age = now() - failed.at;
			if (age >= 0 && age < ttlMs) return Promise.reject(failed.error);
		}
		if (pending === undefined) {
			pending = build()
				.then(
					(snapshot) => {
						cached = { at: now(), snapshot };
						failed = undefined;
						return snapshot;
					},
					(error: unknown) => {
						failed = { at: now(), error };
						throw error;
					},
				)
				.finally(() => {
					pending = undefined;
				});
		}
		return withTimeout(pending, buildTimeoutMs, "snapshot build");
	};
	return Object.assign(read, { hasPending: () => pending !== undefined });
}
