// Shared fast-check setup for the `*.prop.test.ts` files: a fixed default seed (a run never depends on the clock, I14),
// `JABBU_PROP_SEED` to replay or explore another seed, `JABBU_PROP_RUNS` to change the run count. A failure message
// carries fast-check's `seed` and `path`, so the same counterexample replays with `JABBU_PROP_SEED=<seed>`.
import * as fc from "fast-check";

const DEFAULT_SEED = 20261202;

function envInt(name: string): number | undefined {
	const raw = process.env[name];
	if (raw === undefined || raw === "") return undefined;
	const value = Number(raw);
	if (!Number.isInteger(value)) throw new Error(`${name}는 정수여야 합니다: ${raw}`);
	return value;
}

/**
 * Runs `property` with the shared seed. `defaultRuns` is the file's own count (small for file IO); `JABBU_PROP_RUNS`
 * overrides it. A failing run rethrows fast-check's report, which names the seed and the shrunk path.
 */
export function assertProp<T>(property: fc.IPropertyWithHooks<T>, defaultRuns = 100): void {
	fc.assert(property, options(defaultRuns));
}

/** `assertProp` of an async property: awaits fast-check, so a failing run fails the test instead of racing it. */
export async function assertAsyncProp<T>(property: fc.IAsyncPropertyWithHooks<T>, defaultRuns = 100): Promise<void> {
	await fc.assert(property, options(defaultRuns));
}

function options(defaultRuns: number): { seed: number; numRuns: number } {
	return {
		seed: envInt("JABBU_PROP_SEED") ?? DEFAULT_SEED,
		numRuns: envInt("JABBU_PROP_RUNS") ?? defaultRuns,
	};
}
