import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { requiredOnPullRequest } from "../src/lanes/pr-ci";
import { usePrLandWorld } from "./helpers/lane-pr-land-world";

// Which required checks surely run on a pull request when a job calls a reusable workflow.

const CI = ".github/workflows/ci.yml";
const PR_YML = "on: [push, pull_request]\njobs:\n  test:\n    runs-on: x\n";
const CALLER_YML = "on: [push, pull_request]\njobs:\n  test:\n    uses: ./.github/workflows/inner.yml\n";
const INNER_YML =
	"on: workflow_call\njobs:\n  unit:\n    if: github.event_name == 'push'\n    runs-on: x\n    steps: [{run: 'true'}]\n";

describe("a required check run by a reusable workflow", () => {
	test("a job with uses does not surely run, whatever else it says; one that is not required changes nothing", () => {
		const judge = (yml: string, required = ["test"]) => requiredOnPullRequest([yml], required, "main");
		expect(judge(PR_YML)).toBe(true);
		expect(judge(CALLER_YML)).toBe(false);
		expect(judge(`${CALLER_YML}    if: always()\n`)).toBe(false);
		expect(judge(CALLER_YML.replace("./.github/workflows/inner.yml", "acme/ci/.github/workflows/x.yml@v1"))).toBe(
			false,
		);
		expect(judge(`${PR_YML}  docs:\n    uses: ./.github/workflows/inner.yml\n`)).toBe(true);
		expect(judge(`${PR_YML}  docs:\n    uses: ./.github/workflows/inner.yml\n`, ["test", "docs"])).toBe(false);
	});

	test("every unconditional and always() job of this repository's ci.yml still surely runs", () => {
		const ci = readFileSync(join(import.meta.dir, "..", CI), "utf8");
		for (const name of ["test", "static", "dashboard-smoke", "ci-required"])
			expect([name, requiredOnPullRequest([ci], [name], "main")]).toEqual([name, true]);
	});

	const { fixture, pushMain, prHarness, startLane, land, landOf, requireLane, pushes } = usePrLandWorld();
	for (const [name, yml, status] of [
		["a called workflow sends the lane back to merge the base", CALLER_YML, "working"],
		["a job of its own goes on with the same commit", PR_YML, "closed"],
	] as const) {
		test(`the base is ahead without a conflict: ${name}`, async () => {
			const fx = fixture({ requiredChecks: ["test"] });
			pushMain(fx, { [CI]: yml, ".github/workflows/inner.yml": INNER_YML });
			const h = prHarness(fx);
			const lane = await startLane(h, fx.repo);
			await lane.claim(["a.txt"]);
			pushMain(fx, { "elsewhere.txt": "main\n" });
			await land(h, lane.name);
			expect(requireLane(h, lane.name).status).toBe(status);
			expect(pushes(fx)).toHaveLength(status === "working" ? 0 : 1);
			expect(landOf(h, lane.name)?.state).toBe(status === "working" ? "pending" : "pr-open");
			h.close();
		});
	}
});
