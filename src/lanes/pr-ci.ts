import { type Api, pagesOf, type Row, rec, safeText, safeUrl, shaped } from "./gh-read";

/**
 * The CI of one pushed commit as a PR landing judges it: the latest GitHub Actions
 * check runs of exactly that commit. Read-only; a partial or malformed answer throws (the caller keeps its state).
 */

export type CiVerdict = "success" | "failure" | "pending" | "none";
interface CiJob {
	name: string;
	state: "success" | "failure" | "pending" | "neutral";
	url: string;
	id: number;
}
export interface CiRead {
	/** The commit read; the caller compares it with the PR head. */
	sha: string;
	verdict: CiVerdict;
	/** Latest run per name per check suite. */
	jobs: CiJob[];
	failed: Array<{ name: string; conclusion: string; url: string }>;
}

/** The GitHub Actions app: a check run of any other app never makes a commit green. */
export const GITHUB_ACTIONS_APP_ID = 15368;
export const FAILING_RUNS = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);
/** `stale` is a finished run (GitHub marked it stale for taking too long): neither pass nor fail, like `neutral`. */
const PASSING = new Set(["success", "neutral", "skipped", "stale"]);
/** `filter=latest` can return well past 500 rows on a big matrix (cli/cli HEAD: 571); read up to 2000. */
const PAGES_MAX = 20;
/** The workflow file `requiredChecksOf` reads the required names from: a required name is judged against its runs. */
const CI_WORKFLOW_PATH = ".github/workflows/ci.yml";
/** Workflow runs of one commit read per page; the newest run of a workflow is on the first page. */
const WORKFLOW_PAGES_MAX = 5;

/** A required name is met by a run of exactly that name, by one of its matrix legs (`name (…)`), or by a reusable
 * workflow's caller job: GitHub reports a reused workflow's job as `<caller> / <called>`, so the first segment is
 * matched with the same rule (`test / build` satisfies required `test`; `test-unit / x` still fails). */
const matchesRequired = (name: string, required: string): boolean => {
	const head = name.split(" / ")[0] ?? "";
	return name === required || head === required || (head.startsWith(`${required} (`) && head.endsWith(")"));
};

/** `if:` of a job that never skips it on its own. */
const ALWAYS = /^(?:always\(\)|\$\{\{\s*always\(\)\s*\}\})$/;
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);

/** Whether a workflow's `on:` starts it when a PR to `baseBranch` is opened and on each new commit; a filter it cannot read says no. */
function startsOnPullRequest(on: unknown, baseBranch: string): boolean {
	const map = rec(on);
	if (map === undefined) return listOf(on).includes("pull_request");
	if (!("pull_request" in map)) return false;
	if (map.pull_request === null) return true;
	const filter = rec(map.pull_request);
	if (filter === undefined || Object.keys(filter).some((key) => key !== "branches" && key !== "types")) return false;
	const branches = "branches" in filter ? listOf(filter.branches) : [baseBranch];
	const types = "types" in filter ? listOf(filter.types) : ["opened", "synchronize"];
	return (
		branches.includes(baseBranch) &&
		!branches.some((branch) => String(branch).startsWith("!")) &&
		types.includes("opened") &&
		types.includes("synchronize")
	);
}

/**
 * Whether every `required` check surely runs on `pull_request`, where GitHub checks out the head merged with the base:
 * `workflows` are the texts of one commit's workflow files. Anything not understood (no required name, a file that does
 * not parse, a name without a job, a path or branch filter, a job condition, a job whose failed `needs` skips it: a
 * skipped check passes; a job that calls a reusable workflow (`uses`), whose inner conditions are not read) answers no.
 */
export function requiredOnPullRequest(
	workflows: readonly string[],
	required: readonly string[],
	baseBranch: string,
): boolean {
	const runs = new Map<string, boolean>();
	for (const source of workflows) {
		let workflow: Record<string, unknown> | undefined;
		try {
			workflow = rec(Bun.YAML.parse(source));
		} catch {
			return false;
		}
		const starts = startsOnPullRequest(workflow?.on, baseBranch);
		for (const [key, value] of Object.entries(rec(workflow?.jobs) ?? {})) {
			const job = rec(value);
			const name = typeof job?.name === "string" ? job.name : key;
			const always = typeof job?.if === "string" && ALWAYS.test(job.if.trim());
			const unconditional = always || (job?.if === undefined && job?.needs === undefined);
			const sure = starts && job?.uses === undefined && unconditional;
			runs.set(name, sure && runs.get(name) !== false);
		}
	}
	return required.length > 0 && required.every((name) => runs.get(name) === true);
}

/** A latest check run of `sha`, and the check suite it belongs to (`undefined` = it cannot be placed). */
interface Entry extends CiJob {
	conclusion: string;
	suite: number | undefined;
}

/**
 * The Actions jobs of exactly `sha` (`filter=latest`), all pages; throws when the pages do not add up to
 * `total_count`. A job name is scoped to its suite, so a same-named job of another workflow never decides the verdict.
 */
async function jobsOf(api: Api, repo: string, sha: string): Promise<Entry[]> {
	const bad = "incomplete check runs";
	const latest = new Map<string, Entry>();
	let read = 0;
	let total: number | undefined;
	for await (const body of pagesOf(api, `repos/${repo}/commits/${sha}/check-runs?filter=latest`, PAGES_MAX)) {
		const page = shaped(body, { check_runs: "list", total_count: "number" }, bad);
		total ??= page.total_count;
		read += page.check_runs.length;
		for (const raw of page.check_runs) {
			const run = shaped(raw, { id: "number", name: "string" }, bad);
			if (run.head_sha !== sha || rec(run.app)?.id !== GITHUB_ACTIONS_APP_ID) continue;
			const { id } = run;
			const name = safeText(run.name, 200);
			const suiteId = rec(run.check_suite)?.id;
			const suite = typeof suiteId === "number" ? suiteId : undefined;
			const key = `${suite ?? ""}\0${name}`;
			const held = latest.get(key);
			if (held !== undefined && held.id > id) continue;
			const conclusion = typeof run.conclusion === "string" ? run.conclusion : "";
			latest.set(key, {
				name,
				state: stateOf(run.status, conclusion),
				url: safeUrl(run.html_url),
				id,
				conclusion,
				suite,
			});
		}
		if (page.check_runs.length === 0 || read >= total) break;
	}
	if (read !== total) throw new Error(bad);
	return [...latest.values()];
}

function stateOf(status: unknown, conclusion: string): CiJob["state"] {
	if (status !== "completed") return "pending";
	if (FAILING_RUNS.has(conclusion)) return "failure";
	if (conclusion === "success") return "success";
	return PASSING.has(conclusion) ? "neutral" : "pending";
}

type WorkflowRun = Row & { check_suite_id: number; path: string; id: number };
/** One push to a PR branch starts a workflow once for each of these: neither run stands in for the other. */
const PAIRED_EVENTS = new Set<unknown>(["push", "pull_request"]);

/**
 * Whether the newer run `next` of the same workflow file replaces `old`: always, except that a `push` and a
 * `pull_request` run both stand — unless `old` was cancelled (`concurrency` cancels one event's run for the other's).
 * With `pullRequest` only a `pull_request` run replaces another: no other event tests the head merged with the base.
 */
function replaces(next: WorkflowRun, old: WorkflowRun, pullRequest: boolean): boolean {
	if (next.path !== old.path || next.id <= old.id) return false;
	if (pullRequest && old.event === "pull_request" && next.event !== "pull_request") return false;
	const paired = next.event !== old.event && PAIRED_EVENTS.has(next.event) && PAIRED_EVENTS.has(old.event);
	return !paired || old.conclusion === "cancelled";
}

/**
 * The workflow runs of `sha`, one per check suite (`check_suite_id` is a check run's `check_suite.id`). `undefined`
 * when the answer has no `workflow_runs` list — an answer shape this reader does not know — and the caller then judges
 * without attribution, as before. A run the answer omits (`check_suite_id`/`path`/`id` not usable) is skipped: its
 * suite cannot be placed, so it never decides which suite is current.
 */
async function workflowRuns(api: Api, repo: string, sha: string): Promise<WorkflowRun[] | undefined> {
	const runs = new Map<number, WorkflowRun>();
	const placed = (run: Row | undefined): run is WorkflowRun =>
		typeof run?.check_suite_id === "number" && typeof run.path === "string" && typeof run.id === "number";
	let total: number | undefined;
	for await (const body of pagesOf(api, `repos/${repo}/actions/runs?head_sha=${sha}`, WORKFLOW_PAGES_MAX)) {
		const page = rec(body);
		if (!Array.isArray(page?.workflow_runs) || typeof page.total_count !== "number") return undefined;
		total ??= page.total_count;
		for (const run of page.workflow_runs.map(rec)) if (placed(run)) runs.set(run.check_suite_id, run);
		if (page.workflow_runs.length === 0 || runs.size >= total) break;
	}
	return [...runs.values()];
}

/**
 * The verdict of `sha`: only GitHub Actions runs whose `head_sha` is `sha` count, the latest per (name, check
 * suite) — a job name is scoped to its suite, so a same-named job of another workflow never decides the verdict.
 * `failure` = a counted job failed; `pending` = one still runs, a `required` name has no run, or no run counts
 * at all (a re-run's suite has no jobs yet: only superseded suites ran); `none` = no run at all; `success` =
 * at least one counted run, and everything counted passed. With `required` only those names are counted, judged against the
 * current ci.yml suites (`replaces`: its newest run, or its newest push run and its newest pull_request run): a name
 * ci.yml never ran falls back to any current suite, so a `requiredChecks` name from another workflow still counts. A
 * required name is met by a run of that name or by its matrix legs (`name (…)`). With `wholeCi` every job of the
 * current ci.yml suites is counted as well, and green needs those runs to exist, to be completed and to have jobs:
 * a leg that is not created yet has no name to wait for. With `pullRequest` (`requiredOnPullRequest`) a required name
 * needs a current `pull_request` run of it: a green `push` run alone tested the head without the base, so it is `pending`.
 */
export async function readCi(
	api: Api,
	repo: string,
	sha: string,
	opts: { required?: readonly string[]; wholeCi?: boolean; pullRequest?: boolean } = {},
): Promise<CiRead> {
	const { required = [], wholeCi = false, pullRequest = false } = opts;
	const jobs = await jobsOf(api, repo, sha);
	const runs = await workflowRuns(api, repo, sha);
	const current = (runs ?? []).filter((old) => !runs?.some((next) => replaces(next, old, pullRequest)));
	const ciRuns = current.filter((run) => run.path === CI_WORKFLOW_PATH);
	const ranIn = (run: WorkflowRun) => (job: Entry) => job.suite === run.check_suite_id;
	const inCi = (job: Entry): boolean => ciRuns.some((run) => ranIn(run)(job));
	/** A run whose suite cannot be placed (no `check_suite`, or no attribution at all) counts: fail open. */
	const unplaced = (job: Entry): boolean => runs === undefined || job.suite === undefined;
	const isCurrent = (job: Entry): boolean => unplaced(job) || current.some((run) => ranIn(run)(job));
	/** The jobs a required name is judged by: its runs in the current ci.yml suites, else in any current suite. */
	const named = (name: string): Entry[] => {
		const matching = jobs.filter((job) => matchesRequired(job.name, name));
		const ofCi = matching.filter(inCi);
		return ofCi.length > 0 ? ofCi : matching.filter(isCurrent);
	};
	/** Some run has the name, and no other current ci.yml run is still to create its own job of that name. */
	const hasRequired = (name: string): boolean => {
		const found = named(name);
		return (
			found.length > 0 &&
			(!pullRequest || current.some((run) => run.event === "pull_request" && found.some(ranIn(run)))) &&
			(!found.some(inCi) || ciRuns.every((run) => run.status === "completed" || found.some(ranIn(run))))
		);
	};
	const unnamed = wholeCi ? (job: Entry) => inCi(job) || unplaced(job) : isCurrent;
	const counted = [
		...new Set([...(wholeCi || required.length === 0 ? jobs.filter(unnamed) : []), ...required.flatMap(named)]),
	];
	const failed = counted
		.filter((job) => job.state === "failure")
		.map(({ name, conclusion, url }) => ({ name, conclusion, url }));
	const ciDone = ciRuns.length > 0 && ciRuns.every((run) => run.status === "completed" && jobs.some(ranIn(run)));
	let verdict: CiVerdict;
	if (jobs.length === 0) verdict = wholeCi && ciRuns.length > 0 ? "pending" : "none";
	else if (failed.length > 0) verdict = "failure";
	else if (
		counted.length === 0 ||
		(wholeCi && !ciDone) ||
		counted.some((job) => job.state === "pending") ||
		!required.every(hasRequired)
	) {
		verdict = "pending";
	} else verdict = "success";
	return { sha, verdict, jobs: jobs.map(({ name, state, url, id }) => ({ name, state, url, id })), failed };
}
