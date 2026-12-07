import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { dispatchEnv } from "../dispatch/omp";
import { type OmpUpdaterDeps, runOmpUpdate } from "../ops/omp-updater";
import type { OmpCliDeps } from "./omp";

/** The bot's trial as `omp.ts` runs it (exit code; the report lines go through `out`), injected to avoid an import cycle. */
type TrialFn = (deps: OmpCliDeps, executable?: string) => Promise<number>;

/**
 * `jabbu-pocket omp update [--target <abs>] [--dry-run] [--rollback]`: snapshot the bot's omp (install point, link
 * target, version) into `<home>/omp-update.json`, trial the candidate itself, re-point `ompExecutable` at it with
 * one atomic rename and run a short install-point check; a failed check rolls the link back at once. `--dry-run`
 * only prints the plan, `--rollback` restores the snapshot target. Exit 0 ok, 1 failed, 2 usage. `omp.ts`
 * dispatches here before its own strict parse, so these flags belong to this command alone.
 */
export async function ompUpdateCommand(args: string[], deps: OmpCliDeps, trial: TrialFn): Promise<number> {
	const { values } = parseArgs({
		args,
		options: { target: { type: "string" }, "dry-run": { type: "boolean" }, rollback: { type: "boolean" } },
		strict: true,
	});
	if (values.rollback === true && (values.target !== undefined || values["dry-run"] === true)) {
		process.stderr.write("omp update: --rollback takes no --target or --dry-run (jabbu-pocket --help)\n");
		return 2;
	}
	if (values.target !== undefined && !isAbsolute(values.target)) {
		process.stderr.write("omp update: --target must be an absolute path (jabbu-pocket --help)\n");
		return 2;
	}
	if (deps.config === undefined) {
		deps.out(`omp update failed: no config.json in ${deps.homeDir} (ompExecutable unknown)`);
		return 1;
	}
	const versionOf = async (exe: string): Promise<string> => {
		const result = await deps.run([exe, "--version"], { timeoutMs: 30_000, env: dispatchEnv(deps.env) });
		if (result.timedOut) throw new Error("--version timed out after 30s");
		if (result.code !== 0)
			throw new Error(`--version exit=${result.code ?? "killed"}: ${(result.stderr ?? "").trim()}`);
		return result.stdout.trim().split("\n")[0] ?? "";
	};
	const updater: OmpUpdaterDeps = {
		homeDir: deps.homeDir,
		executable: deps.config.ompExecutable,
		env: deps.env,
		versionOf,
		// Post-swap install-point check: the runtime check the trial starts with, plus --version through the link.
		verifyInstall: async (exe) => {
			const problem = await deps.runtimeCheck(exe);
			if (problem !== undefined) return { ok: false, detail: `${problem.code} ${problem.message}` };
			try {
				return { ok: true, detail: await versionOf(exe) };
			} catch (error) {
				return { ok: false, detail: error instanceof Error ? error.message : String(error) };
			}
		},
		// The trial's printed report doubles as the structured detail: keep the failed-stage line while it prints.
		trial: async (exe) => {
			const trialLines: string[] = [];
			const code = await trial(
				{
					...deps,
					out: (line) => {
						trialLines.push(line);
						deps.out(line);
					},
				},
				exe,
			);
			if (code === 0) return { ok: true, detail: "omp trial passed" };
			return {
				ok: false,
				detail: trialLines.find((line) => line.startsWith("omp trial failed:")) ?? "omp trial failed",
			};
		},
		ompOnPath: () => Bun.which("omp", { PATH: deps.env.PATH ?? "" }),
		out: deps.out,
		now: deps.now,
	};
	const outcome = await runOmpUpdate(updater, {
		mode: values.rollback === true ? "rollback" : values["dry-run"] === true ? "dry-run" : "apply",
		...(values.target === undefined ? {} : { target: values.target }),
	});
	return outcome.ok ? 0 : 1;
}
