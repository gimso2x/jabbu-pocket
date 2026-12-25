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

/** A check run read, and the check suite it belongs to. */
interface Entry {
	job: CiJob;
	conclusion: string;
	suite: number | undefined;
}

interface WorkflowSuite {
	path: string;
	runId: number;
	event: string | undefined;
	status: string | undefined;
	conclusion: string | undefined;
}

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
/** One push to a PR branch starts a workflow once for each of these: neither run stands in for the other. */
const PAIRED_EVENTS = new Set(["push", "pull_request"]);

/**
 * Whether the newer run `next` of the same workflow file replaces `old`: always, except that a `push` and a
 * `pull_request` run both stand — unless `old` was cancelled (`concurrency` cancels one event's run for the other's).
 * With `pullRequest` only a `pull_request` run replaces another: no other event tests the head merged with the base.
 */
function replaces(next: WorkflowSuite, old: WorkflowSuite, pullRequest: boolean): boolean {
	if (next.path !== old.path || next.runId <= old.runId) return false;
	if (pullRequest && old.event === "pull_request" && next.event !== "pull_request") return false;
	const paired = next.event !== old.event && PAIRED_EVENTS.has(next.event ?? "") && PAIRED_EVENTS.has(old.event ?? "");
	return !paired || old.conclusion === "cancelled";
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
			suites.set(run.check_suite_id, {
				path: run.path,
				runId: run.id,
				event: text(run.event),
				status: text(run.status),
				conclusion: text(run.conclusion),
			});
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
 * current ci.yml suites (`replaces`: its newest run, or its newest push run and its newest pull_request run): a name
 * ci.yml never ran falls back to any current suite, so a `requiredChecks` name from another workflow still counts. A
 * required name is met by a run of that name or by its matrix legs (`name (…)`). With `wholeCi` every job of the
 * current ci.yml suites is counted as well, and green needs those runs to exist, to be completed and to have jobs:
 * a leg that is not created yet has no name to wait for. With `pullRequest` (`requiredOnPullRequest`) a required name
 * needs a current `pull_request` run of it: a green `push` run alone tested the head without the base, so it is `pending`.
 */
export async function readCi(
	api: CiApi,
	repo: string,
	sha: string,
	opts: { required?: readonly string[]; wholeCi?: boolean; pullRequest?: boolean } = {},
): Promise<CiRead> {
	const runs = await checkRuns(api, repo, sha);
	const suites = await workflowSuites(api, repo, sha);
	const placed = [...(suites ?? [])];
	const pullRequest = opts.pullRequest === true;
	const current = new Map(placed.filter(([, info]) => !placed.some(([, next]) => replaces(next, info, pullRequest))));
	const ciRuns = [...current].filter(([, info]) => info.path === CI_WORKFLOW_PATH);
	const inCi = (entry: Entry): boolean => ciRuns.some(([suite]) => suite === entry.suite);
	/** A run whose suite cannot be placed (no `check_suite`, or no attribution at all) counts: fail open. */
	const unplaced = (suite: number | undefined): boolean => suites === undefined || suite === undefined;
	const isCurrent = (suite: number | undefined): boolean => unplaced(suite) || current.has(suite as number);
	/** The entries a required name is judged by: its runs in the current ci.yml suites, else any current suite. */
	const entriesFor = (entries: readonly Entry[], name: string) => {
		const matching = entries.filter((entry) => matchesRequired(entry.job.name, name));
		const ofCi = matching.filter(inCi);
		return ofCi.length > 0 ? ofCi : matching.filter((entry) => isCurrent(entry.suite));
	};
	const latest = new Map<string, Entry>();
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
	const countedSet = new Set<Entry>();
	const wholeCi = opts.wholeCi === true;
	if (wholeCi) for (const entry of entries) if (inCi(entry) || unplaced(entry.suite)) countedSet.add(entry);
	if (required.length === 0 && !wholeCi) {
		for (const entry of entries) if (isCurrent(entry.suite)) countedSet.add(entry);
	} else {
		for (const name of required) for (const entry of entriesFor(entries, name)) countedSet.add(entry);
	}
	const counted = [...countedSet];
	const failed = counted
		.filter((entry) => entry.job.state === "failure")
		.map((entry) => ({ name: entry.job.name, conclusion: entry.conclusion, url: entry.job.url }));
	const ofPullRequest = (entry: Entry): boolean => current.get(entry.suite ?? -1)?.event === "pull_request";
	/** Some run has the name, and no other current ci.yml run is still to create its own job of that name. */
	const hasRequired = (name: string): boolean => {
		const found = entriesFor(entries, name);
		return (
			found.length > 0 &&
			(!pullRequest || found.some(ofPullRequest)) &&
			(!found.some(inCi) ||
				ciRuns.every(([suite, run]) => run.status === "completed" || found.some((entry) => entry.suite === suite)))
		);
	};
	const ciDone =
		ciRuns.length > 0 &&
		ciRuns.every(([suite, run]) => run.status === "completed" && entries.some((entry) => entry.suite === suite));
	let verdict: CiVerdict;
	if (jobs.length === 0) verdict = wholeCi && ciRuns.length > 0 ? "pending" : "none";
	else if (failed.length > 0) verdict = "failure";
	else if (
		counted.length === 0 ||
		(wholeCi && !ciDone) ||
		counted.some((entry) => entry.job.state === "pending") ||
		required.some((name) => !hasRequired(name))
	) {
		verdict = "pending";
	} else verdict = "success";
	return { sha, verdict, jobs, failed };
}
