import { describe, expect, test } from "bun:test";
import { type CiApi, GITHUB_ACTIONS_APP_ID, readCi } from "../src/lanes/pr-ci";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const REPO = "owner/repo";

interface Run {
	id: number;
	name: string;
	status?: string;
	conclusion?: string | null;
	head_sha?: string;
	app?: number;
	/** The check suite the run belongs to; absent = the fake answer carries no `check_suite`. */
	suite?: number;
}

function run(id: number, name: string, conclusion: string | null, extra: Partial<Run> = {}): Run {
	return { id, name, status: conclusion === null ? "in_progress" : "completed", conclusion, ...extra };
}

/** One workflow run as the actions/runs API prints it: `suite` is its `check_suite_id`. */
interface Workflow {
	id: number;
	path: string;
	suite: number;
}

function workflow(id: number, path: string, suite: number): Workflow {
	return { id, path, suite };
}

const CI = ".github/workflows/ci.yml";

/** A fake `gh api` over `runs` (`perPage` rows a page); `total` overrides the reported `total_count`. */
function apiOf(
	runs: Run[],
	opts: { total?: number; perPage?: number; workflows?: Workflow[] } = {},
): CiApi & { calls: string[] } {
	const calls: string[] = [];
	const perPage = opts.perPage ?? 100;
	const api = async (endpoint: string) => {
		calls.push(endpoint);
		const page = Number(/[?&]page=(\d+)/.exec(endpoint)?.[1] ?? 1);
		if (endpoint.includes("/actions/runs")) {
			const rows = (opts.workflows ?? []).slice((page - 1) * perPage, page * perPage).map((w) => ({
				id: w.id,
				path: w.path,
				check_suite_id: w.suite,
				head_sha: SHA,
			}));
			// No `workflows` given: the answer carries no list, so the reader judges without attribution, as before.
			return opts.workflows === undefined
				? { total_count: runs.length, check_runs: [] }
				: { total_count: opts.workflows.length, workflow_runs: rows };
		}
		const rows = runs.slice((page - 1) * perPage, page * perPage).map((r) => ({
			id: r.id,
			name: r.name,
			status: r.status,
			conclusion: r.conclusion,
			head_sha: r.head_sha ?? SHA,
			html_url: `https://github.com/${REPO}/actions/runs/${r.id}`,
			app: { id: r.app ?? GITHUB_ACTIONS_APP_ID },
			...(r.suite === undefined ? {} : { check_suite: { id: r.suite } }),
		}));
		return { total_count: opts.total ?? runs.length, check_runs: rows };
	};
	return Object.assign(api, { calls });
}

describe("readCi verdicts", () => {
	test("success: every latest Actions run passed (neutral and skipped pass)", async () => {
		const read = await readCi(apiOf([run(1, "test", "success"), run(2, "lint", "skipped")]), REPO, SHA);
		expect(read.verdict).toBe("success");
		expect(read.sha).toBe(SHA);
		expect(read.jobs.map((job) => [job.name, job.state])).toEqual([
			["test", "success"],
			["lint", "neutral"],
		]);
	});

	test("failure names the failed job and its URL", async () => {
		const read = await readCi(apiOf([run(1, "test", "failure"), run(2, "lint", null)]), REPO, SHA);
		expect(read.verdict).toBe("failure");
		expect(read.failed).toEqual([
			{ name: "test", conclusion: "failure", url: `https://github.com/${REPO}/actions/runs/1` },
		]);
	});

	test("pending while one runs", async () => {
		expect((await readCi(apiOf([run(1, "test", "success"), run(2, "e2e", null)]), REPO, SHA)).verdict).toBe("pending");
	});

	test("none when there is no run", async () => {
		expect((await readCi(apiOf([]), REPO, SHA)).verdict).toBe("none");
	});

	test("a required job without a run is pending; jobs outside required are not counted", async () => {
		const api = apiOf([run(1, "test", "success"), run(2, "docs", "failure")]);
		expect((await readCi(api, REPO, SHA, { required: ["test", "e2e"] })).verdict).toBe("pending");
		expect((await readCi(api, REPO, SHA, { required: ["test"] })).verdict).toBe("success");
	});

	test("r31 F1: a required matrix job is met by its legs", async () => {
		const legs = apiOf([
			run(1, "test (ubuntu-latest)", "success"),
			run(2, "test (windows-latest)", "success"),
			run(3, "lint", "success"),
		]);
		expect((await readCi(legs, REPO, SHA, { required: ["test", "lint"] })).verdict).toBe("success");
	});

	test("r31 F1: one failing matrix leg fails the verdict and names the leg", async () => {
		const legs = apiOf([run(1, "test (ubuntu-latest)", "success"), run(2, "test (windows-latest)", "failure")]);
		const read = await readCi(legs, REPO, SHA, { required: ["test"] });
		expect(read.verdict).toBe("failure");
		expect(read.failed).toEqual([
			{ name: "test (windows-latest)", conclusion: "failure", url: `https://github.com/${REPO}/actions/runs/2` },
		]);
	});

	test("r31 F1: one pending matrix leg keeps the verdict pending", async () => {
		const legs = apiOf([run(1, "test (ubuntu-latest)", "success"), run(2, "test (windows-latest)", null)]);
		expect((await readCi(legs, REPO, SHA, { required: ["test"] })).verdict).toBe("pending");
	});

	test("r31 F1: a name that merely starts with the required name does not count", async () => {
		const api = apiOf([run(1, "test-unit", "success")]);
		expect((await readCi(api, REPO, SHA, { required: ["test"] })).verdict).toBe("pending");
	});

	test("r31 F1: a run literally named `test (unit)` also satisfies `test` (fail-closed edge: it must pass too)", async () => {
		const api = apiOf([run(1, "test (unit)", "success")]);
		expect((await readCi(api, REPO, SHA, { required: ["test"] })).verdict).toBe("success");
	});

	test("r46 F5: a reusable workflow job `test / build` satisfies required `test`", async () => {
		const api = apiOf([run(1, "test / build", "success")]);
		expect((await readCi(api, REPO, SHA, { required: ["test"] })).verdict).toBe("success");
	});

	test("r46 F5: `test-unit / x` does not satisfy required `test`", async () => {
		const api = apiOf([run(1, "test-unit / x", "success")]);
		expect((await readCi(api, REPO, SHA, { required: ["test"] })).verdict).toBe("pending");
	});

	test("r46 F5: a matrix leg of a reusable caller still satisfies `test`", async () => {
		const api = apiOf([run(1, "test (ubuntu-latest) / test", "success")]);
		expect((await readCi(api, REPO, SHA, { required: ["test"] })).verdict).toBe("success");
	});

	test("r46 F5: the full reusable name still matches when required explicitly", async () => {
		const api = apiOf([run(1, "test / build", "success")]);
		expect((await readCi(api, REPO, SHA, { required: ["test / build"] })).verdict).toBe("success");
	});

	test("runs of another head_sha are strangers and do not count", async () => {
		const api = apiOf([run(1, "test", "success", { head_sha: OTHER }), run(2, "test", "failure", { head_sha: OTHER })]);
		expect((await readCi(api, REPO, SHA)).verdict).toBe("none");
		const mixed = apiOf([run(1, "test", null), run(2, "test", "success", { head_sha: OTHER })]);
		expect((await readCi(mixed, REPO, SHA)).verdict).toBe("pending");
	});

	test("a partial answer (total_count not reached) throws", async () => {
		await expect(readCi(apiOf([run(1, "test", "success")], { total: 3 }), REPO, SHA)).rejects.toThrow(
			"incomplete check runs",
		);
	});

	test("a malformed page throws", async () => {
		await expect(readCi(async () => ({ check_runs: "x" }), REPO, SHA)).rejects.toThrow("incomplete check runs");
	});

	test("pages are read until total_count", async () => {
		const runs = [run(1, "a", "success"), run(2, "b", "success"), run(3, "c", "failure")];
		const api = apiOf(runs, { perPage: 2 });
		expect((await readCi(api, REPO, SHA)).verdict).toBe("failure");
		const checkCalls = api.calls.filter((call) => call.includes("check-runs"));
		expect(checkCalls).toHaveLength(2);
		expect(checkCalls[0]).toContain(`repos/${REPO}/commits/${SHA}/check-runs?filter=latest`);
	});

	test("r25 F2: more than 500 latest check runs still read (6 pages of 100, total 550)", async () => {
		const runs = Array.from({ length: 550 }, (_, i) => run(i + 1, `job-${i + 1}`, "success"));
		const api = apiOf(runs, { perPage: 100 });
		const read = await readCi(api, REPO, SHA);
		expect(read.verdict).toBe("success");
		expect(read.jobs).toHaveLength(550);
		expect(api.calls.filter((call) => call.includes("check-runs"))).toHaveLength(6);
	});

	test("AC-19: a success from another app (not GitHub Actions) never makes it green", async () => {
		expect((await readCi(apiOf([run(1, "test", "success", { app: 99 })]), REPO, SHA)).verdict).toBe("none");
		const required = await readCi(apiOf([run(1, "test", "success", { app: 99 })]), REPO, SHA, { required: ["test"] });
		expect(required.verdict).not.toBe("success");
		const mixed = apiOf([run(1, "test", "success", { app: 99 }), run(2, "lint", "success")]);
		expect((await readCi(mixed, REPO, SHA, { required: ["test", "lint"] })).verdict).toBe("pending");
	});

	test("r25 F3: a stale check run is finished, not pending", async () => {
		const mixed = await readCi(apiOf([run(1, "test", "success"), run(2, "e2e", "stale")]), REPO, SHA);
		expect(mixed.verdict).toBe("success");
		expect(mixed.jobs.map((job) => [job.name, job.state])).toEqual([
			["test", "success"],
			["e2e", "neutral"],
		]);
		const only = await readCi(apiOf([run(1, "e2e", "stale")]), REPO, SHA);
		expect(only.verdict).toBe("success");
		expect(only.jobs[0]?.state).toBe("neutral");
	});

	test("the latest run of a name wins", async () => {
		const read = await readCi(apiOf([run(5, "test", "success"), run(3, "test", "failure")]), REPO, SHA);
		expect(read.verdict).toBe("success");
		expect(read.jobs).toHaveLength(1);
	});

	test("r55 F1: only superseded suites ran — no counted run is pending, not success", async () => {
		// A re-run created a newer ci.yml suite (12) whose jobs have not started; the check-runs answer still
		// holds only the old suite's (10) runs. With no required names that used to read as `success`.
		const api = apiOf([run(5, "test", "success", { suite: 10 })], {
			workflows: [workflow(100, CI, 10), workflow(200, CI, 12)],
		});
		const read = await readCi(api, REPO, SHA);
		expect(read.verdict).toBe("pending");
		expect(read.jobs).toHaveLength(1);
	});

	test("r47 F1: a foreign suite's success does not mask ci.yml's pending `test`", async () => {
		const api = apiOf([run(5, "test", null, { suite: 11 }), run(10, "test", "success", { suite: 22 })], {
			workflows: [workflow(100, CI, 11), workflow(90, ".github/workflows/other.yml", 22)],
		});
		const read = await readCi(api, REPO, SHA, { required: ["test"] });
		expect(read.verdict).toBe("pending");
		expect(read.jobs).toHaveLength(2);
	});

	test("r47 F1: a foreign suite's failure does not fail ci.yml's passing `test`", async () => {
		const api = apiOf([run(5, "test", "success", { suite: 11 }), run(10, "test", "failure", { suite: 22 })], {
			workflows: [workflow(100, CI, 11), workflow(90, ".github/workflows/other.yml", 22)],
		});
		const read = await readCi(api, REPO, SHA, { required: ["test"] });
		expect(read.verdict).toBe("success");
		expect(read.failed).toEqual([]);
	});

	test("r47 F1: a superseded ci.yml suite does not decide the verdict (a re-run replaces it)", async () => {
		const api = apiOf([run(5, "test", "failure", { suite: 10 }), run(9, "test", "success", { suite: 11 })], {
			workflows: [workflow(100, CI, 10), workflow(200, CI, 11)],
		});
		expect((await readCi(api, REPO, SHA, { required: ["test"] })).verdict).toBe("success");
	});

	test("r47 F1: without required names only current suites count", async () => {
		const api = apiOf([run(5, "test", "failure", { suite: 10 }), run(9, "test", "success", { suite: 11 })], {
			workflows: [workflow(100, CI, 10), workflow(200, CI, 11)],
		});
		expect((await readCi(api, REPO, SHA)).verdict).toBe("success");
	});

	test("r47 F1: a required name ci.yml never ran falls back to another workflow's current suite", async () => {
		const api = apiOf([run(5, "test", "success", { suite: 11 }), run(6, "bench", "success", { suite: 33 })], {
			workflows: [workflow(100, CI, 11), workflow(90, ".github/workflows/bench.yml", 33)],
		});
		expect((await readCi(api, REPO, SHA, { required: ["bench"] })).verdict).toBe("success");
		expect((await readCi(api, REPO, SHA, { required: ["test", "bench"] })).verdict).toBe("success");
	});

	test("r47 F1: same-named runs of two suites are both listed", async () => {
		const api = apiOf([run(5, "test", "success", { suite: 11 }), run(10, "test", "success", { suite: 22 })], {
			workflows: [workflow(100, CI, 11), workflow(90, ".github/workflows/other.yml", 22)],
		});
		const read = await readCi(api, REPO, SHA);
		expect(read.jobs.map((job) => job.name)).toEqual(["test", "test"]);
	});
});
