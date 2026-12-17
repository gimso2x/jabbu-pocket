import { resolve } from "node:path";
import type { JabbuConfig } from "../config";
import { remoteSshArgv } from "../core/remote-shell";
import { runDoctor } from "../daemon/doctor";
import { dispatchEnv, realProcessRunner } from "../dispatch/omp";
import { escapeControl } from "../escape-control";
import type { ProcessRunner, RunProcessResult } from "../omp/process-runner-types";
import { sshOmpCheckHost } from "../tasks/ssh-omp-runtime";
import { loadConfigIfPresent } from "./home-config";
import { stripExtensionPath } from "./linear-text";

/** ssh's own ConnectTimeout is 5 s; the whole check gets a little more. */
const DISPATCH_HOST_CHECK_MS = 10_000;

/** This checkout (src/cli/doctor.ts → repo root): the daemon's code and any code rollback journal. */
const REPO_DIR = resolve(import.meta.dir, "..", "..");

const firstLine = (text: string | undefined): string => escapeControl(text?.trim().split("\n")[0]?.trim() ?? "");

const failReason = (result: RunProcessResult): string =>
	result.timedOut ? "timed out" : firstLine(result.stderr) || firstLine(result.stdout) || `exit ${result.code}`;

/**
 * Reach check per `dispatchHosts` entry, run together: one `ok`/`fail <ssh's first stderr line>` line each, in config
 * order, each followed by that host's herdr omp integration line.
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
					? // the remote's stdout is the detail: escaped here, once, like the herdr branch's own detail
						sshOmpCheckHost(host.ssh, host.ompBin ?? "omp", run, DISPATCH_HOST_CHECK_MS).then((check) => ({
							...check,
							detail: escapeControl(check.detail),
						}))
					: checkHerdrIntegration(remoteSshArgv(host.ssh, host.herdrBin ?? "herdr", ["integration", "status"]), run),
			]);
			const label = isSshOmp ? "ssh-omp runtime" : "herdr omp integration";
			const integrationLine = `${integration.ok ? "ok" : "fail"} ${label} on ${name}: ${integration.detail}`;
			if (result.code === 0 && !result.timedOut)
				return [`ok dispatch host ${name}: ssh ${escapeControl(host.ssh)}`, integrationLine];
			const reason = failReason(result);
			return [`fail dispatch host ${name}: ${reason} (warning only)`, integrationLine];
		}),
	);
	return perHost.flat();
}

/**
 * `herdr integration status` (one `<agent>: <state> (…)` line per agent): the `omp:` line must say `current`, or the
 * agent_status herdr reports for omp workers (blocked, idle…) never changes. A miss is a warning: the detail ends in
 * the install command and `(warning only)`.
 */
async function checkHerdrIntegration(cmd: string[], run: ProcessRunner): Promise<{ ok: boolean; detail: string }> {
	const result = await run(cmd, { timeoutMs: DISPATCH_HOST_CHECK_MS, env: dispatchEnv(process.env) });
	const fix = "— herdr integration install omp (warning only)";
	if (result.code !== 0 || result.timedOut) {
		const reason = failReason(result);
		return { ok: false, detail: `integration status failed: ${reason} ${fix}` };
	}
	const omp = result.stdout
		.split("\n")
		.map((line) => line.trim())
		.find((line) => line.startsWith("omp:"));
	if (omp === undefined) return { ok: false, detail: `no omp line ${fix}` };
	const summary = escapeControl(stripExtensionPath(omp));
	return /^omp:\s*current\b/.test(omp) ? { ok: true, detail: summary } : { ok: false, detail: `${summary} ${fix}` };
}

/** Local herdr (config `herdr` on): `<bin> --version` must answer; the line carries its first output line or why not. */
async function checkLocalHerdr(herdr: { bin?: string }, run: ProcessRunner): Promise<{ ok: boolean; line: string }> {
	const bin = herdr.bin ?? "herdr";
	const result = await run([bin, "--version"], { timeoutMs: DISPATCH_HOST_CHECK_MS, env: dispatchEnv(process.env) });
	if (result.code === 0 && !result.timedOut)
		return { ok: true, line: `ok herdr: ${escapeControl(bin)} ${firstLine(result.stdout)}`.trim() };
	const reason = failReason(result);
	return { ok: false, line: `fail herdr: ${escapeControl(bin)} ${reason}` };
}

/** `jabbu-pocket doctor`: runs doctor checks, local/remote herdr status, and dispatchHost reachability (host lines warn only). */
export async function doctorCommand(
	homeDir: string,
	write: (line: string) => void,
	deps: { doctor?: typeof runDoctor; run?: ProcessRunner } = {},
): Promise<number> {
	const code = await (deps.doctor ?? runDoctor)(homeDir, write, REPO_DIR);
	let config: JabbuConfig | undefined;
	try {
		// runDoctor already reports a broken token file; reading it again here would end the herdr and dispatch checks.
		config = loadConfigIfPresent(homeDir, { checkTokens: false });
	} catch {
		return code;
	}
	if (config === undefined) return code;
	const run = deps.run ?? realProcessRunner;
	let exit = code;
	if (config.herdr !== undefined) {
		const herdr = await checkLocalHerdr(config.herdr, run);
		write(herdr.line);
		if (!herdr.ok && exit === 0) exit = 1;
		const integration = await checkHerdrIntegration([config.herdr.bin ?? "herdr", "integration", "status"], run);
		write(`${integration.ok ? "ok" : "fail"} herdr omp integration: ${integration.detail}`);
	}
	for (const line of await checkDispatchHosts(config, run)) write(line);
	return exit;
}
