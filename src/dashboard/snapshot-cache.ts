import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { heavyRunPaths } from "../heavy-run";
import { ledgerVersion } from "./ledger-version";
import { withTimeout } from "./peer-work";
import type { DashboardSnapshot } from "./snapshot";

/** A snapshot is reused this long: IPC, herdr, ssh and git are not asked again inside it. */
export const SNAPSHOT_TTL_MS = 10_000;
/** A snapshot build still running after this is given up (answered as a failed snapshot). */
const SNAPSHOT_BUILD_TIMEOUT_MS = 30_000;
/** An unchanged home is read again after this long at the latest: ages and load figures may be this late. */
export const SNAPSHOT_MAX_AGE_MS = 60_000;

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
 * The snapshot, rebuilt only when it has to be: never inside {@link SNAPSHOT_TTL_MS} of the last build (a burst of
 * reads shares one), and after that only when `stamp` says the home changed or {@link SNAPSHOT_MAX_AGE_MS} passed.
 * A still home is therefore built once a minute, not once per poll of each open tab. A build still in flight when
 * the stamp moves is shared, not orphaned: the swap waits until it settles, and the next read after that rebuilds
 * on the changed stamp (at most one build stale, which the 60 s max-age rule already tolerates).
 */
export function createStampedSnapshotCache(
	build: () => Promise<DashboardSnapshot>,
	now: () => number,
	stamp: () => string,
	buildTimeoutMs: number = SNAPSHOT_BUILD_TIMEOUT_MS,
): () => Promise<DashboardSnapshot> {
	let inner = createSnapshotCache(build, now, SNAPSHOT_MAX_AGE_MS, buildTimeoutMs);
	let builtAt: number | undefined;
	let builtStamp = "";
	return () => {
		const at = now();
		const age = builtAt === undefined ? Number.POSITIVE_INFINITY : at - builtAt;
		if (age >= 0 && age < SNAPSHOT_TTL_MS) return inner();
		const current = stamp();
		if (!inner.hasPending() && (age < 0 || age >= SNAPSHOT_MAX_AGE_MS || current !== builtStamp)) {
			inner = createSnapshotCache(build, now, SNAPSHOT_MAX_AGE_MS, buildTimeoutMs);
			builtAt = at;
			builtStamp = current;
		}
		return inner();
	};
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
