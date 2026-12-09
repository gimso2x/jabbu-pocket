import { describe, expect, test } from "bun:test";
import { type PrLandCtx, PrLandHost } from "../src/lanes/manager-pr-land";
import type { LaneLand } from "../src/store/lane-meta";
import type { LaneRow } from "../src/store/lane-rows";

// A waiting poll is a successful, non-terminal run: it resets the consecutive land-error budget (guide: "세 번
// 연속"), as the task side deletes its counter on every successful run. No fixture: `settle` is stubbed at the
// manager boundary, so this runs where the lane-pr-land fixtures cannot (the hatch-git wrapper drops `insteadOf`).

describe("PrLandHost.settle waiting (r39 B-F2)", () => {
	test("a successful waiting poll resets the consecutive land-error budget", async () => {
		const saved = {
			branch: "lane/x",
			number: 1,
			slug: "acme/widgets",
			pushedSha: "a".repeat(40),
			pushedAt: 0,
			step: "pr-created" as const,
			lastPolledAt: 5,
		};
		const patches: Partial<LaneLand>[] = [];
		const lane = {
			name: "land",
			meta: { land: { state: "pr-open", errors: 2, prLand: saved } },
		} as unknown as LaneRow;
		const ctx = {
			deps: {
				store: { getLane: () => lane },
				clock: { now: () => 10 },
				log: { warn: () => undefined, info: () => undefined },
			},
			patchLand: (_name: string, patch: Partial<LaneLand>) => {
				patches.push(patch);
				return lane;
			},
		} as unknown as PrLandCtx;
		const host = new PrLandHost(ctx);
		const text = await host.settle(lane, { kind: "waiting" }, false);
		expect(text).toContain("CI를 기다리는");
		expect(patches).toHaveLength(1);
		const patch = patches[0];
		if (patch === undefined) throw new Error("no patch recorded");
		expect("errors" in patch).toBe(true);
		expect(patch.errors).toBeUndefined();
		expect(patch.prLand).toMatchObject({ ...saved, lastPolledAt: 10 });
	});
});
