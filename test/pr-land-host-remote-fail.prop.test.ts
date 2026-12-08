// Property: no matter what a remote-landing read throws, the run resolves to a non-terminal outcome — it never
// rejects (so the throw never reaches the landing error budget) — and any sha mismatch always sends the lane
// back to work for a fresh claim (r66 F1).
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { type PrLandCtx, PrLandHost } from "../src/lanes/manager-pr-land";
import { RemoteClaimMismatchError } from "../src/lanes/pr-land-remote";
import type { LaneLandMode } from "../src/lanes/pr-land-steps";
import type { LaneRow } from "../src/lanes/status";
import { assertAsyncProp } from "./helpers/prop";

function lane(): LaneRow {
	return {
		name: "land",
		meta: { host: "node2", remoteRepo: "/srv/work/repo", laneId: "L-1", land: { mode: "pr", state: "landing" } },
	} as unknown as LaneRow;
}

const mode = { config: { mode: "pr" } } as unknown as LaneLandMode;
const at = { repo: "/tmp/repo", worktree: "/tmp/wt", branch: "lane/L-1", baseBranch: "main", sha: "a".repeat(40) };

/** A `PrLandHost` whose remote read throws `error` before any fetch runs. */
function hostWithThrowingRemote(error: unknown): PrLandHost {
	const ctx = {
		deps: {
			clock: { now: () => 10 },
			remoteLane: {
				dispatchHosts: () => {
					throw error;
				},
			},
			log: { warn: () => undefined, info: () => undefined },
		},
		patchLand: () => lane(),
		preserve: async () => {},
	} as unknown as PrLandCtx;
	return new PrLandHost(ctx);
}

describe("PrLandHost.run remote-read failures (r66 F1)", () => {
	test("any remote-read throw holds as waiting, never rejects", async () => {
		await assertAsyncProp(
			fc.asyncProperty(fc.string({ maxLength: 200 }), async (message) => {
				const outcome = await hostWithThrowingRemote(new Error(message)).run(lane(), mode, at);
				expect(outcome.kind).toBe("waiting");
			}),
			50,
		);
	});

	test("any sha mismatch sends the lane back to work on the same branch", async () => {
		await assertAsyncProp(
			fc.asyncProperty(
				fc
					.tuple(fc.string({ minLength: 1, maxLength: 40 }), fc.string({ minLength: 1, maxLength: 40 }))
					.filter(([fetched, claimed]) => fetched !== claimed),
				async ([fetched, claimed]) => {
					const outcome = await hostWithThrowingRemote(new RemoteClaimMismatchError(fetched, claimed)).run(
						lane(),
						mode,
						{ ...at, sha: claimed },
					);
					expect(outcome.kind).toBe("rework");
					if (outcome.kind === "rework") expect(outcome.prLand).toEqual({ branch: at.branch });
				},
			),
			50,
		);
	});
});
