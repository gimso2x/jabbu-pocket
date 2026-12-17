import { resolve } from "node:path";
import type { JabbuConfig } from "../config";
import { runDoctor } from "../daemon/doctor";
import { dispatchEnv, realProcessRunner } from "../dispatch/omp";
import { escapeControl } from "../escape-control";
import type { ProcessRunner, RunProcessResult } from "../omp/process-runner-types";
import { sshOmpCheckHost } from "../tasks/ssh-omp-runtime";
import { loadConfigIfPresent } from "./home-config";

/** ssh's own ConnectTimeout is 5 s; the whole check gets a little more. */
const DISPATCH_HOST_CHECK_MS = 10_000;

/** This checkout (src/cli/doctor.ts → repo root): the daemon's code and any code rollback journal. */
const REPO_DIR = resolve(import.meta.dir, "..", "..");

const firstLine = (text: string | undefined): string => escapeControl(text?.trim().split("\n")[0]?.trim() ?? "");

const failReason = (result: RunProcessResult): string =>
	result.timedOut ? "timed out" : firstLine(result.stderr) || firstLine(result.stdout) || `exit ${result.code}`;

/**
 * Reach check per `dispatchHosts` entry, run together: one `ok`/`fail <ssh's first stderr line>` line each, in config
 * order, each ssh-omp host followed by its ssh-omp runtime line.
 */
async function checkDispatchHosts(config: JabbuConfig, run: ProcessRunner): Promise<string[]> {
	const perHost = await Promise.all(
		Object.entries(config.dispatchHosts ?? {}).map(async ([key, host]) => {
			// config only warns about a control character in a host name; on a doctor line it must not start a new line.
			const name = escapeControl(key);
			const isSshOmp = host.runtime === "ssh-omp";
			const [result, integration] = await Promise.all([
				run(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", host.ssh, "true"], {
					timeoutMs: DISPATCH_HOST_CHECK_MS,
					env: dispatchEnv(process.env),
				}),
				isSshOmp
					? // the remote's stdout is the detail: escaped here, once
						sshOmpCheckHost(host.ssh, host.ompBin ?? "omp", run, DISPATCH_HOST_CHECK_MS).then((check) => ({
							...check,
							detail: escapeControl(check.detail),
						}))
					: undefined,
			]);
			const hostLines =
				integration === undefined
					? []
					: [`${integration.ok ? "ok" : "fail"} ssh-omp runtime on ${name}: ${integration.detail}`];
			if (result.code === 0 && !result.timedOut)
				return [`ok dispatch host ${name}: ssh ${escapeControl(host.ssh)}`, ...hostLines];
			const reason = failReason(result);
			return [`fail dispatch host ${name}: ${reason} (warning only)`, ...hostLines];
		}),
	);
	return perHost.flat();
}

/** `jabbu-pocket doctor`: runs doctor checks and dispatchHost reachability (host lines warn only). */
export async function doctorCommand(
	homeDir: string,
	write: (line: string) => void,
	deps: { doctor?: typeof runDoctor; run?: ProcessRunner } = {},
): Promise<number> {
	const code = await (deps.doctor ?? runDoctor)(homeDir, write, REPO_DIR);
	let config: JabbuConfig | undefined;
	try {
		// runDoctor already reports a broken token file; reading it again here would end the dispatch checks.
		config = loadConfigIfPresent(homeDir, { checkTokens: false });
	} catch {
		return code;
	}
	if (config === undefined) return code;
	const run = deps.run ?? realProcessRunner;
	for (const line of await checkDispatchHosts(config, run)) write(line);
	return code;
}
