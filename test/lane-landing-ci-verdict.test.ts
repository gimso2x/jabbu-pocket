import { describe, expect, test } from "bun:test";
import type { LaneLandRepoConfig } from "../src/config-validate";
import type { FakeCheckRun, FakeWorkflowRun } from "./helpers/fake-gh";
import { usePrLandWorld } from "./helpers/lane-pr-land-world";

// Which CI state merges a PR: every case goes through the lane manager's poll, and what counts is whether `gh pr merge`
// was called.

const CI = ".github/workflows/ci.yml";
const MATRIX_YML = `on: [push, pull_request]
jobs:
  lint:
    runs-on: x
  shard:
    name: shard \${{ matrix.n }}
    runs-on: x
`;
const FIXED_YML = `on: [push, pull_request]
jobs:
  lint:
    runs-on: x
  test:
    runs-on: x
`;

type Outcome = "ok" | "red" | "skip" | "cancel" | "run";
/** `[run id, event, status or conclusion, jobs]`: a workflow run and the check runs its suite has so far. */
type Run = [number, string, "success" | "failure" | "cancelled" | "in_progress", Record<string, Outcome>, string?];
interface Case {
	name: string;
	yml: string;
	runs: Run[];
	config?: Partial<LaneLandRepoConfig>;
	/** `merged`: the merge was called; `waits`: the PR stays open; `rework`: the lane goes back to work. */
	want: "merged" | "waits" | "rework";
}

const CONCLUSION = { ok: "success", red: "failure", skip: "skipped", cancel: "cancelled" } as const;

function checksOf(runs: readonly Run[]): { checks: FakeCheckRun[]; workflows: FakeWorkflowRun[] } {
	return {
		checks: runs.flatMap(([id, , , jobs]) =>
			Object.entries(jobs).map(([name, outcome]) => ({
				name,
				suite: id,
				...(outcome === "run"
					? { status: "in_progress" as const }
					: { status: "completed" as const, conclusion: CONCLUSION[outcome] }),
			})),
		),
		workflows: runs.map(([id, event, state, , path]) => ({
			id,
			suite: id,
			path: path ?? CI,
			event,
			...(state === "in_progress" ? { status: state } : { status: "completed" as const, conclusion: state }),
		})),
	};
}

describe("the CI state a PR is merged on", () => {
	const { fixture, pushMain, prHarness, startLane, land, poll, landOf, reasonOf, requireLane } = usePrLandWorld();

	async function openedWith({ yml, runs, config }: Pick<Case, "yml" | "runs" | "config">) {
		const fx = fixture(config);
		pushMain(fx, { [CI]: yml });
		const h = prHarness(fx);
		const lane = await startLane(h, fx.repo);
		const sha = await lane.claim(["a.txt"]);
		await land(h, lane.name);
		expect(landOf(h, lane.name)?.state).toBe("pr-open");
		const show = (now: readonly Run[]) => {
			const { checks, workflows } = checksOf(now);
			fx.fake.ci.set(sha, checks);
			fx.fake.workflows.set(sha, workflows);
		};
		show(runs);
		return { fx, h, lane, show };
	}

	const matrix: Case[] = [
		{
			name: "one leg failed while another still runs",
			yml: MATRIX_YML,
			runs: [[1, "push", "in_progress", { lint: "ok", "shard 1": "red", "shard 2": "run" }]],
			want: "rework",
		},
		{
			name: "a leg still runs",
			yml: MATRIX_YML,
			runs: [[1, "push", "in_progress", { lint: "ok", "shard 1": "ok", "shard 2": "run" }]],
			want: "waits",
		},
		{
			name: "only some legs are created",
			yml: MATRIX_YML,
			runs: [[1, "push", "in_progress", { lint: "ok", "shard 1": "ok" }]],
			want: "waits",
		},
		{
			name: "no ci.yml run, another workflow is green",
			yml: MATRIX_YML,
			runs: [[1, "push", "success", { lint: "ok" }, ".github/workflows/other.yml"]],
			want: "waits",
		},
		{
			name: "a completed ci.yml run without a job",
			yml: MATRIX_YML,
			runs: [
				[1, "push", "success", {}],
				[2, "push", "success", { lint: "ok" }, ".github/workflows/other.yml"],
			],
			want: "waits",
		},
		{
			name: "a re-run of the same run: its old failure is replaced, the new attempt still runs",
			yml: MATRIX_YML,
			runs: [
				[1, "push", "in_progress", { lint: "ok", "shard 1": "red" }],
				[1, "push", "in_progress", { "shard 1": "run" }],
			],
			want: "waits",
		},
		{
			name: "a re-run of the same run that passed",
			yml: MATRIX_YML,
			runs: [
				[1, "push", "success", { lint: "ok", "shard 1": "red" }],
				[1, "push", "success", { "shard 1": "ok" }],
			],
			want: "merged",
		},
		{
			name: "every job done, one skipped",
			yml: MATRIX_YML,
			runs: [[1, "push", "success", { lint: "ok", "shard 1": "ok", "shard 2": "skip" }]],
			want: "merged",
		},
		{
			name: "the legs skipped under their unexpanded name",
			yml: MATRIX_YML,
			runs: [[1, "push", "success", { lint: "ok", "shard ${{ matrix.n }}": "skip" }]],
			want: "merged",
		},
		{
			name: "both events' runs green",
			yml: MATRIX_YML,
			runs: [
				[1, "push", "success", { lint: "ok", "shard 1": "ok" }],
				[2, "pull_request", "success", { lint: "ok", "shard 1": "ok" }],
			],
			want: "merged",
		},
		{
			name: "`requiredChecks` alone decides, whatever the legs do",
			yml: MATRIX_YML,
			config: { requiredChecks: ["lint"] },
			runs: [
				[1, "push", "in_progress", { lint: "ok", "shard 1": "red", "shard 2": "run" }],
				[2, "pull_request", "in_progress", { lint: "ok", "shard 1": "red", "shard 2": "run" }],
			],
			want: "merged",
		},
		{
			name: "fixed names only: a job outside ci.yml's names does not count",
			yml: FIXED_YML,
			runs: [
				[1, "push", "success", { lint: "ok", test: "ok" }],
				[2, "push", "failure", { docs: "red" }, ".github/workflows/docs.yml"],
			],
			want: "merged",
		},
	];

	const events: Case[] = [
		{
			name: "the push run failed, the newer pull_request run only skipped",
			yml: FIXED_YML,
			runs: [
				[1, "push", "failure", { lint: "ok", test: "red" }],
				[2, "pull_request", "success", { lint: "skip", test: "skip" }],
			],
			want: "rework",
		},
		{
			name: "the push run still runs, the newer pull_request run is green",
			yml: FIXED_YML,
			runs: [
				[1, "push", "in_progress", { lint: "ok", test: "run" }],
				[2, "pull_request", "success", { lint: "ok", test: "ok" }],
			],
			want: "waits",
		},
		{
			name: "the pull_request run has not created a job yet that the push run passed",
			yml: FIXED_YML,
			runs: [
				[1, "push", "success", { lint: "ok", test: "ok" }],
				[2, "pull_request", "in_progress", { lint: "ok" }],
			],
			want: "waits",
		},
		{
			name: "the push run green, the pull_request run skipped",
			yml: FIXED_YML,
			runs: [
				[1, "push", "success", { lint: "ok", test: "ok" }],
				[2, "pull_request", "success", { lint: "skip", test: "skip" }],
			],
			want: "merged",
		},
		{
			name: "the older event's run cancelled by the newer one, which is green",
			yml: FIXED_YML,
			runs: [
				[1, "push", "cancelled", { lint: "ok", test: "cancel" }],
				[2, "pull_request", "success", { lint: "ok", test: "ok" }],
			],
			want: "merged",
		},
		{
			name: "the older event's run cancelled, the newer one still runs",
			yml: FIXED_YML,
			runs: [
				[1, "push", "cancelled", { lint: "ok", test: "cancel" }],
				[2, "pull_request", "in_progress", { lint: "ok", test: "run" }],
			],
			want: "waits",
		},
		{
			name: "a file that runs on one event only",
			yml: FIXED_YML,
			runs: [[1, "pull_request", "success", { lint: "ok", test: "ok" }]],
			want: "merged",
		},
		{
			name: "one event: the newer run replaces the failed one",
			yml: FIXED_YML,
			runs: [
				[1, "push", "failure", { lint: "ok", test: "red" }],
				[2, "push", "success", { lint: "ok", test: "ok" }],
			],
			want: "merged",
		},
		{
			name: "one event: the newer run that failed replaces the green one",
			yml: FIXED_YML,
			runs: [
				[1, "push", "success", { lint: "ok", test: "ok" }],
				[2, "push", "failure", { lint: "ok", test: "red" }],
			],
			want: "rework",
		},
		{
			name: "a run started by hand still replaces the push run",
			yml: FIXED_YML,
			runs: [
				[1, "push", "failure", { lint: "ok", test: "red" }],
				[2, "workflow_dispatch", "success", { lint: "ok", test: "ok" }],
			],
			want: "merged",
		},
	];

	const requiredChecks = { requiredChecks: ["lint", "test"] };
	const green: Record<string, Outcome> = { lint: "ok", test: "ok" };
	const required: Case[] = [
		{
			name: "only the push run is there, green",
			yml: FIXED_YML,
			config: requiredChecks,
			runs: [[1, "push", "success", green]],
			want: "waits",
		},
		{
			name: "the push run green, the pull_request run without one of the names",
			yml: FIXED_YML,
			config: requiredChecks,
			runs: [
				[1, "push", "success", green],
				[2, "pull_request", "in_progress", { lint: "ok" }],
			],
			want: "waits",
		},
		{
			name: "the pull_request run green too",
			yml: FIXED_YML,
			config: requiredChecks,
			runs: [
				[1, "push", "success", green],
				[2, "pull_request", "success", green],
			],
			want: "merged",
		},
		{
			name: "the pull_request run cancelled for the newer green push run",
			yml: FIXED_YML,
			config: requiredChecks,
			runs: [
				[1, "pull_request", "cancelled", { lint: "ok", test: "cancel" }],
				[2, "push", "success", green],
			],
			want: "rework",
		},
		{
			name: "a green pull_request run, then a green run started by hand",
			yml: FIXED_YML,
			config: requiredChecks,
			runs: [
				[1, "pull_request", "success", green],
				[2, "workflow_dispatch", "success", green],
			],
			want: "merged",
		},
		{
			name: "a repository whose CI starts on push only",
			yml: FIXED_YML.replace("[push, pull_request]", "push"),
			config: requiredChecks,
			runs: [[1, "push", "success", green]],
			want: "merged",
		},
	];

	for (const [group, cases] of [
		["a job named at run time", matrix],
		["push and pull_request runs", events],
		["required checks that run on pull_request", required],
	] as const) {
		describe(group, () => {
			for (const { name, want, ...given } of cases) {
				test(`${name}: ${want}`, async () => {
					const { fx, h, lane } = await openedWith(given);
					// A red run may be rebuilt for a while: the second poll is past that grace.
					await poll(h);
					h.advance(5 * 60_000);
					await poll(h);
					expect(fx.fake.callsOf("gh", "merge")).toHaveLength(want === "merged" ? 1 : 0);
					const row = requireLane(h, lane.name);
					if (want === "merged") expect(row.meta.land?.state).toBe("landed");
					if (want === "waits") expect(row.meta.land?.state).toBe("pr-open");
					if (want === "rework") expect(row.status).toBe("working");
					h.close();
				});
			}
		});
	}

	test("a wait ends: without a ci.yml run the landing is held at the CI timeout, never merged", async () => {
		const { fx, h, lane } = await openedWith({
			yml: MATRIX_YML,
			config: { ciTimeoutMs: 60 * 60_000 },
			runs: [[1, "push", "success", { lint: "ok" }, ".github/workflows/other.yml"]],
		});
		h.advance(60 * 60_000);
		await poll(h);
		expect(reasonOf(h, lane.name)).toBe("보류: CI 시간 초과");
		expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
		h.close();
	});

	test("a green push run alone waits; the pull_request run arrives green: merged then", async () => {
		const push: Run = [1, "push", "success", green];
		const { fx, h, lane, show } = await openedWith({ yml: FIXED_YML, config: requiredChecks, runs: [push] });
		await poll(h);
		expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
		show([push, [2, "pull_request", "success", green]]);
		await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("landed");
		h.close();
	});

	test("the legs that were missing arrive green: merged then", async () => {
		const { fx, h, lane, show } = await openedWith({
			yml: MATRIX_YML,
			runs: [[1, "push", "in_progress", { lint: "ok", "shard 1": "ok" }]],
		});
		await poll(h);
		expect(fx.fake.callsOf("gh", "merge")).toHaveLength(0);
		show([[1, "push", "success", { lint: "ok", "shard 1": "ok", "shard 2": "ok" }]]);
		await poll(h);
		expect(landOf(h, lane.name)?.state).toBe("landed");
		h.close();
	});
});
