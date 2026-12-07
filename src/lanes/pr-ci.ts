import { safeText, safeUrl } from "./pr-watch";

/**
 * The CI of one pushed commit as a PR landing judges it: the latest GitHub Actions
 * check runs of exactly that commit. Read-only; a partial or malformed answer throws (the caller keeps its state).
 */

export type CiVerdict = "success" | "failure" | "pending" | "none";
export interface CiJob {
	name: string;
	state: "success" | "failure" | "pending" | "neutral";
	url: string;
	id: number;
}
export interface CiRead {
	/** The commit read; the caller compares it with the PR head. */
	sha: string;
	verdict: CiVerdict;
	/** Latest run per name. */
	jobs: CiJob[];
	failed: Array<{ name: string; conclusion: string; url: string }>;
}

/** `gh api --method GET <endpoint>` as JSON (`ghApiOf`). */
export type CiApi = (endpoint: string) => Promise<unknown>;

/** The GitHub Actions app: a check run of any other app never makes a commit green. */
export const GITHUB_ACTIONS_APP_ID = 15368;
const FAILING = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);
/** `stale` is a finished run (GitHub marked it stale for taking too long): neither pass nor fail, like `neutral`. */
const PASSING = new Set(["success", "neutral", "skipped", "stale"]);
const PAGE = 100;
/** `filter=latest` can return well past 500 rows on a big matrix (cli/cli HEAD: 571); read up to 2000. */
const PAGES_MAX = 20;
/** The workflow file `requiredChecksOf` reads the required names from: a required name is judged against its runs. */
const CI_WORKFLOW_PATH = ".github/workflows/ci.yml";
/** Workflow runs of one commit read per page; the newest run of a workflow is on the first page. */
const WORKFLOW_PAGES_MAX = 5;

const rec = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** A required name is met by a run of exactly that name, by one of its matrix legs (`name (…)`), or by a reusable
 * workflow's caller job: GitHub reports a reused workflow's job as `<caller> / <called>`, so the first segment is
 * matched with the same rule (`test / build` satisfies required `test`; `test-unit / x` still fails). */
const matchesRequired = (name: string, required: string): boolean => {
	if (name === required) return true;
	const head = name.split(" / ")[0] ?? "";
	return head === required || (head.startsWith(`${required} (`) && head.endsWith(")"));
};

/** Every check run of `sha` (`filter=latest`), all pages; throws when the pages do not add up to `total_count`. */
async function checkRuns(api: CiApi, repo: string, sha: string): Promise<Record<string, unknown>[]> {
	const runs: Record<string, unknown>[] = [];
	let total: number | undefined;
	for (let page = 1; page <= PAGES_MAX && (total === undefined || runs.length < total); page++) {
		const body = rec(await api(`repos/${repo}/commits/${sha}/check-runs?filter=latest&per_page=${PAGE}&page=${page}`));
		if (body === undefined || !Array.isArray(body.check_runs) || typeof body.total_count !== "number") {
			throw new Error("incomplete check runs");
		}
		total ??= body.total_count;
		if (body.check_runs.length === 0) break;
		for (const raw of body.check_runs) {
			const run = rec(raw);
			if (run === undefined || typeof run.id !== "number" || typeof run.name !== "string") {
				throw new Error("incomplete check runs");
			}
			runs.push(run);
		}
	}
	if (runs.length !== total) throw new Error("incomplete check runs");
	return runs;
}

function stateOf(run: Record<string, unknown>): CiJob["state"] {
	if (run.status !== "completed") return "pending";
	const conclusion = typeof run.conclusion === "string" ? run.conclusion : "";
	if (FAILING.has(conclusion)) return "failure";
	if (conclusion === "success") return "success";
	return PASSING.has(conclusion) ? "neutral" : "pending";
}

interface WorkflowSuite {
	path: string;
	runId: number;
}

/**
 * The check suite of every workflow run of `sha`, keyed by suite id (`check_suite_id` of the workflow-runs API;
 * a check run's `check_suite.id` is the same id). `undefined` when the answer has no `workflow_runs` list — an
 * answer shape this reader does not know — and the caller then judges without attribution, as before. A run the
 * answer omits (`check_suite_id`/`path`/`id` not usable) is skipped: its suite cannot be placed, so it never
 * decides which suite is current.
 */
async function workflowSuites(api: CiApi, repo: string, sha: string): Promise<Map<number, WorkflowSuite> | undefined> {
	const suites = new Map<number, WorkflowSuite>();
	let total: number | undefined;
	for (let page = 1; page <= WORKFLOW_PAGES_MAX && (total === undefined || suites.size < total); page++) {
		const body = rec(await api(`repos/${repo}/actions/runs?head_sha=${sha}&per_page=${PAGE}&page=${page}`));
		if (body === undefined || !Array.isArray(body.workflow_runs) || typeof body.total_count !== "number") {
			return undefined;
		}
		total ??= body.total_count;
		if (body.workflow_runs.length === 0) break;
		for (const raw of body.workflow_runs) {
			const run = rec(raw);
			if (
				run === undefined ||
				typeof run.check_suite_id !== "number" ||
				typeof run.path !== "string" ||
				typeof run.id !== "number"
			) {
				continue;
			}
			suites.set(run.check_suite_id, { path: run.path, runId: run.id });
		}
	}
	return suites;
}

/**
 * The verdict of `sha`: only GitHub Actions runs whose `head_sha` is `sha` count, the latest per (name, check
 * suite) — a job name is scoped to its suite, so a same-named job of another workflow never decides the verdict.
 * `failure` = a counted job failed; `pending` = one still runs, a `required` name has no run, or no run counts
 * at all (a re-run's suite has no jobs yet: only superseded suites ran); `none` = no run at all; `success` =
 * at least one counted run, and everything counted passed. With `required` only those names are counted, judged against the
 * current ci.yml suite (its newest workflow run; an older run's suite is superseded by a re-run): a name ci.yml
 * never ran falls back to any current suite, so a `requiredChecks` name from another workflow still counts. A
 * required name is met by a run of that name or by its matrix legs (`name (…)`).
 */
export async function readCi(
	api: CiApi,
	repo: string,
	sha: string,
	opts: { required?: readonly string[] } = {},
): Promise<CiRead> {
	const runs = await checkRuns(api, repo, sha);
	const suites = await workflowSuites(api, repo, sha);
	// The newest run of each workflow is the current one; an older run's suite is superseded (a re-run replaces it).
	const currentSuite = new Map<string, number>();
	if (suites !== undefined) {
		const newest = new Map<string, { suite: number; runId: number }>();
		for (const [suite, info] of suites) {
			const held = newest.get(info.path);
			if (held === undefined || held.runId < info.runId) newest.set(info.path, { suite, runId: info.runId });
		}
		for (const [path, entry] of newest) currentSuite.set(path, entry.suite);
	}
	const ciSuite = currentSuite.get(CI_WORKFLOW_PATH);
	/** A run whose suite cannot be placed (no `check_suite`, or no attribution at all) counts: fail open. */
	const isCurrent = (suite: number | undefined): boolean =>
		suites === undefined || suite === undefined || [...currentSuite.values()].includes(suite);
	/** The entries a required name is judged by: its runs in the current ci.yml suite, else any current suite. */
	const entriesFor = (
		entries: readonly { job: CiJob; conclusion: string; suite: number | undefined }[],
		name: string,
	) => {
		const matching = entries.filter((entry) => matchesRequired(entry.job.name, name));
		if (ciSuite !== undefined) {
			const inCi = matching.filter((entry) => entry.suite === ciSuite);
			if (inCi.length > 0) return inCi;
		}
		return matching.filter((entry) => isCurrent(entry.suite));
	};
	const latest = new Map<string, { job: CiJob; conclusion: string; suite: number | undefined }>();
	for (const run of runs) {
		if (run.head_sha !== sha || rec(run.app)?.id !== GITHUB_ACTIONS_APP_ID) continue;
		const name = safeText(String(run.name), 200);
		const id = run.id as number;
		const suite = rec(run.check_suite)?.id;
		const key = `${typeof suite === "number" ? suite : ""}\0${name}`;
		const held = latest.get(key);
		if (held !== undefined && held.job.id > id) continue;
		const url = safeUrl(typeof run.html_url === "string" ? run.html_url : null);
		const conclusion = typeof run.conclusion === "string" ? run.conclusion : "";
		latest.set(key, {
			job: { name, state: stateOf(run), url, id },
			conclusion,
			suite: typeof suite === "number" ? suite : undefined,
		});
	}
	const entries = [...latest.values()];
	/** Latest run per name per check suite. */
	const jobs = entries.map((entry) => entry.job);
	const required = opts.required ?? [];
	const countedSet = new Set<(typeof entries)[number]>();
	if (required.length === 0) {
		for (const entry of entries) if (isCurrent(entry.suite)) countedSet.add(entry);
	} else {
		for (const name of required) for (const entry of entriesFor(entries, name)) countedSet.add(entry);
	}
	const counted = [...countedSet];
	const failed = counted
		.filter((entry) => entry.job.state === "failure")
		.map((entry) => ({ name: entry.job.name, conclusion: entry.conclusion, url: entry.job.url }));
	const hasRequired = (name: string): boolean => entriesFor(entries, name).length > 0;
	let verdict: CiVerdict;
	if (jobs.length === 0) verdict = "none";
	else if (failed.length > 0) verdict = "failure";
	else if (
		counted.length === 0 ||
		counted.some((entry) => entry.job.state === "pending") ||
		required.some((name) => !hasRequired(name))
	) {
		verdict = "pending";
	} else verdict = "success";
	return { sha, verdict, jobs, failed };
}
