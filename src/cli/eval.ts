// `jabbu-pocket eval`: run scenario files against the bot's chat prompt and report pass rates.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ConfigError, loadConfig } from "../config";
import { createOmpEvalRunner } from "../eval/omp-runner";
import { type EvalReport, type EvalRunner, renderEvalReport, runEval } from "../eval/run";
import { EvalFileError, loadScenarios } from "../eval/scenario";
import { indexEnvSecrets } from "../safety/secret-index";

export const EVAL_USAGE = `  eval [path…] [--model <m>] [--concurrency <n>]
                                 run the bot's behavior scenarios: each run of a scenario (id, prompt, runs=5, threshold=0.8,
                                 mustMatch/mustNotMatch/hardFail regexes) is one 'omp -p' in an empty session with the chat
                                 prompt (floors, soul, owner, persona), read-only tools, no jabbu host tools. Paths are files or
                                 directories of *.json (default <home>/evals/*.json). Prints passed/runs, rate, hardFail and
                                 verdict per scenario and writes <home>/evals/reports/<UTC stamp>.json. --model defaults to
                                 config model, --concurrency to 2. Exit 0 all scenarios ok, 1 some failed, 2 config or file error
`;

const DEFAULT_CONCURRENCY = 2;
const MAX_CONCURRENCY = 16;

export interface EvalCliDeps {
	/** Replaces the `omp -p` runner (tests); the config is then not loaded. */
	runner?: EvalRunner;
}

/**
 * `<home>/evals/reports/<YYYYMMDDTHHMMSSZ>.json` (0600) named by the run's start: the latest report is the greatest
 * file name. A second run started in the same second takes the next free second, so no report is overwritten.
 */
export function writeEvalReport(homeDir: string, report: EvalReport): string {
	const dir = join(homeDir, "evals", "reports");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	for (let at = Date.parse(report.startedAt); ; at += 1000) {
		const stamp = `${new Date(at).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
		const path = join(dir, `${stamp}.json`);
		try {
			writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600, flag: "wx" });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
			throw error;
		}
		return path;
	}
}

const fail = (message: string): number => {
	process.stderr.write(`eval: ${message}\n`);
	return 2;
};

export async function evalCommand(
	args: string[],
	homeDir: string,
	env: Record<string, string | undefined>,
	deps: EvalCliDeps = {},
): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		options: { model: { type: "string" }, concurrency: { type: "string" }, help: { type: "boolean", short: "h" } },
	});
	if (values.help === true) {
		process.stdout.write(`usage: jabbu-pocket\n${EVAL_USAGE}`);
		return 0;
	}
	let concurrency = DEFAULT_CONCURRENCY;
	if (values.concurrency !== undefined) {
		concurrency = /^\d+$/.test(values.concurrency) ? Number(values.concurrency) : Number.NaN;
	}
	if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY)
		return fail(`--concurrency는 1~${MAX_CONCURRENCY}의 정수여야 함`);
	let scenarios: ReturnType<typeof loadScenarios>;
	try {
		scenarios = loadScenarios(positionals.length > 0 ? positionals : [join(homeDir, "evals")]);
	} catch (error) {
		if (!(error instanceof EvalFileError)) throw error;
		return fail(error.message);
	}
	let session: ReturnType<typeof createOmpEvalRunner> | undefined;
	let runner = deps.runner;
	if (runner === undefined) {
		// Masking sits below the model: known secret values from the environment are masked in the answers too.
		indexEnvSecrets(env);
		try {
			session = createOmpEvalRunner({ config: loadConfig(homeDir), model: values.model, env });
		} catch (error) {
			if (!(error instanceof ConfigError)) throw error;
			return fail(error.message);
		}
		runner = session.runner;
	}
	// Ctrl-C aborts the pool instead of letting it burn the whole job list; an aborted run writes no report.
	const controller = new AbortController();
	const onSigint = () => controller.abort();
	process.once("SIGINT", onSigint);
	try {
		const report = await runEval({ scenarios, runner, concurrency, signal: controller.signal });
		process.stdout.write(renderEvalReport(report));
		process.stdout.write(`report: ${writeEvalReport(homeDir, report)}\n`);
		return report.ok ? 0 : 1;
	} catch (error) {
		if (controller.signal.aborted) return 130;
		throw error;
	} finally {
		process.removeListener("SIGINT", onSigint);
		session?.dispose();
	}
}
