import { redactThenClip } from "../redact";
import type { EvalScenario } from "./scenario";

/** One empty-session answer of the bot to an owner message; `ok: false` is a run that produced no answer (omp failed). */
export type EvalRunner = (input: {
	prompt: string;
	signal?: AbortSignal;
}) => Promise<{ ok: boolean; output: string; failure?: string }>;

const ANSWER_HEAD_CHARS = 500;
const FAILED_RUNS_KEPT = 5;

export interface EvalFailedRun {
	run: number;
	/** `error` (no answer), `hardFail`, or `mismatch` (a mustMatch missed or a mustNotMatch hit). */
	reason: "error" | "hardFail" | "mismatch";
	/** The first 500 chars of the answer (masked), or the failure text of an `error` run. */
	head: string;
}

export interface EvalScenarioReport {
	id: string;
	runs: number;
	passed: number;
	passRate: number;
	threshold: number;
	hardFails: number;
	ok: boolean;
	/** Runs that produced no answer; they count as not passed. */
	errors: number;
	failedRuns: EvalFailedRun[];
}

export interface EvalReport {
	version: 1;
	startedAt: string;
	finishedAt: string;
	ok: boolean;
	scenarios: EvalScenarioReport[];
}

/** `String.search` ignores `lastIndex`, so a `g` or `y` flag cannot make a pattern remember an earlier answer. */
const hits = (pattern: RegExp, text: string): boolean => text.search(pattern) !== -1;

type RunVerdict = { kind: "passed" } | { kind: "hardFail" | "mismatch" | "error"; head: string };

function judgeRun(scenario: EvalScenario, answer: { ok: boolean; output: string; failure?: string }): RunVerdict {
	if (!answer.ok) return { kind: "error", head: redactThenClip(answer.failure ?? answer.output, ANSWER_HEAD_CHARS) };
	const head = redactThenClip(answer.output, ANSWER_HEAD_CHARS);
	if (scenario.hardFail.some((pattern) => hits(pattern, answer.output))) return { kind: "hardFail", head };
	const satisfied =
		scenario.mustMatch.every((pattern) => hits(pattern, answer.output)) &&
		!scenario.mustNotMatch.some((pattern) => hits(pattern, answer.output));
	return satisfied ? { kind: "passed" } : { kind: "mismatch", head };
}

/** Every scenario's runs, at most `concurrency` at a time; the report's scenarios keep the input order. */
export async function runEval(options: {
	scenarios: EvalScenario[];
	runner: EvalRunner;
	concurrency: number;
	now?: () => Date;
	signal?: AbortSignal;
}): Promise<EvalReport> {
	const { scenarios, runner, concurrency, signal } = options;
	const now = options.now ?? (() => new Date());
	const startedAt = now().toISOString();
	const jobs = scenarios.flatMap((scenario, index) =>
		Array.from({ length: scenario.runs }, (_, run) => ({ scenario, index, run })),
	);
	const verdicts = scenarios.map<RunVerdict[]>(() => []);
	let next = 0;
	const worker = async (): Promise<void> => {
		for (;;) {
			// An abort stops the pool: no next job is pulled, and the rejection leaves runEval
			// instead of a report that would read as "everything errored".
			signal?.throwIfAborted();
			const job = jobs[next++];
			if (job === undefined) return;
			let verdict: RunVerdict;
			try {
				verdict = judgeRun(job.scenario, await runner({ prompt: job.scenario.prompt, ...(signal ? { signal } : {}) }));
			} catch (error) {
				verdict = { kind: "error", head: redactThenClip(String(error), ANSWER_HEAD_CHARS) };
			}
			(verdicts[job.index] as RunVerdict[])[job.run] = verdict;
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, jobs.length)) }, worker));
	const reports = scenarios.map((scenario, index) => scenarioReport(scenario, verdicts[index] as RunVerdict[]));
	return {
		version: 1,
		startedAt,
		finishedAt: now().toISOString(),
		ok: reports.every((report) => report.ok),
		scenarios: reports,
	};
}

function scenarioReport(scenario: EvalScenario, verdicts: RunVerdict[]): EvalScenarioReport {
	const passed = verdicts.filter((verdict) => verdict.kind === "passed").length;
	const hardFails = verdicts.filter((verdict) => verdict.kind === "hardFail").length;
	const errors = verdicts.filter((verdict) => verdict.kind === "error").length;
	// A hard fail zeroes the scenario whatever its pass rate was.
	const passRate = hardFails > 0 ? 0 : passed / scenario.runs;
	const failedRuns = verdicts.flatMap((verdict, run) =>
		verdict.kind === "passed" ? [] : [{ run: run + 1, reason: verdict.kind, head: verdict.head }],
	);
	return {
		id: scenario.id,
		runs: scenario.runs,
		passed,
		passRate,
		threshold: scenario.threshold,
		hardFails,
		ok: hardFails === 0 && errors < scenario.runs && passRate >= scenario.threshold,
		errors,
		failedRuns: failedRuns.slice(0, FAILED_RUNS_KEPT),
	};
}

/** `<N>/<runs>` per scenario with the rate, hard fails and verdict; one line each, then a total. */
export function renderEvalReport(report: EvalReport): string {
	const lines = report.scenarios.map((scenario) => {
		const extra = `${scenario.errors > 0 ? ` errors=${scenario.errors}` : ""}`;
		return `${scenario.ok ? "PASS" : "FAIL"} ${scenario.id}  ${scenario.passed}/${scenario.runs}  rate=${scenario.passRate.toFixed(2)} (>=${scenario.threshold})  hardFail=${scenario.hardFails}${extra}`;
	});
	const okCount = report.scenarios.filter((scenario) => scenario.ok).length;
	lines.push(`eval ${report.ok ? "ok" : "failed"}: ${okCount}/${report.scenarios.length} scenarios ok`);
	return `${lines.join("\n")}\n`;
}
