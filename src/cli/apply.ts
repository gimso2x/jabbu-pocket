import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { codeRollbackMode, defaultHomeDir, loadConfig } from "../config";
import { runDoctor } from "../daemon/doctor";
import { callDaemon } from "../daemon/ipc";
import { escapeControl } from "../escape-control";
import { pidAlive } from "../lock";
import {
	type ApplyDeps,
	type ApplyOptions,
	type ApplyReceipt,
	applyPathEnv,
	DEFAULT_DRAIN_CUT_MIN,
	DEFAULT_DRAIN_TIMEOUT_MIN,
	detachedApplyCommand,
	findBun,
	findDaemonUnits,
	isExecutableFile,
	isReportOrigin,
	type PeerApply,
	readLockStartedAt,
	receiptPathFor,
	reportThreadPattern,
	runApply,
	SYSTEMCTL_TIMEOUT_MS,
	SYSTEMD_UNIT,
	spawnRunner,
} from "../ops/apply";
import { STAMP_PATTERN } from "../ops/apply-lock";
import { restoreBackupFile } from "../ops/apply-rollback-db";
import { backupStamp, runBackup } from "../ops/backup";
import { collectGates, gateOptionsFromConfig } from "../ops/gates";
import { readSweepHeartbeat } from "../ops/heartbeat";
import { noUserSessionHint } from "../ops/user-session";
import { processStartedAt } from "../proc-start";
import { checkBackupMigrates, revalidateBackup } from "./check-backup-migrates";
import { DrainSignalGuard, socketDrainCall, waitForDrain } from "./drain";
import { lacksConfig, loadConfigIfPresent } from "./home-config";
import { runProfileSync } from "./omp";
import { APPLY_USAGE } from "./usage";

/** Checkout holding this very file's `src/main.ts` (src/cli/apply.ts → repo root). */
const REPO_DIR = resolve(import.meta.dir, "..", "..");

function usageError(message: string): number {
	process.stderr.write(`apply: ${message}\n${APPLY_USAGE}`);
	return 2;
}

/** `jabbu-pocket apply`; resolves with the exit code. */
export async function applyCommand(
	args: string[],
	homeDir: string,
	env: Record<string, string | undefined> = process.env,
): Promise<number> {
	let values: ReturnType<typeof parseValues>;
	try {
		values = parseValues(args);
	} catch (error) {
		return usageError(error instanceof Error ? error.message : String(error));
	}
	if (values.help === true) {
		process.stdout.write(`usage:\n${APPLY_USAGE}`);
		return 0;
	}
	const timeoutMin = values.timeout === undefined ? DEFAULT_DRAIN_TIMEOUT_MIN : Number(values.timeout);
	if (values.timeout !== undefined && (!/^\d+(\.\d+)?$/.test(values.timeout) || !Number.isFinite(timeoutMin)))
		return usageError("--timeout must be a non-negative number of minutes");
	const cutAfterMin = values["cut-after"] === undefined ? DEFAULT_DRAIN_CUT_MIN : Number(values["cut-after"]);
	if (
		values["cut-after"] !== undefined &&
		(!/^\d+(\.\d+)?$/.test(values["cut-after"]) || !Number.isFinite(cutAfterMin))
	) {
		return usageError("--cut-after must be a non-negative number of minutes");
	}
	const mergedAt = values["merged-at"] === undefined ? undefined : new Date(values["merged-at"]);
	if (mergedAt !== undefined && Number.isNaN(mergedAt.getTime()))
		return usageError("--merged-at must be an ISO timestamp");
	const reportOrigin = values["report-origin"],
		reportThread = values["report-thread"];
	if (reportOrigin !== undefined && !isReportOrigin(reportOrigin)) {
		return usageError("--report-origin must be discord/ch/<channel id> or discord/dm/<dm id>");
	}
	if (reportThread !== undefined && (reportOrigin === undefined || !reportThreadPattern().test(reportThread))) {
		return usageError("--report-thread needs --report-origin and a Discord message id");
	}
	if (values["report-plain"] === true && reportOrigin === undefined)
		return usageError("--report-plain needs --report-origin");
	if (values.stamp !== undefined && !STAMP_PATTERN.test(values.stamp))
		return usageError("--stamp must be YYYYMMDD-HHMMSS");
	// Refused before anything is written: the lock and the receipt would otherwise create the home (a stray empty
	// `~/.jabbu` with only `logs/`) and the apply would end on a bare ENOENT.
	if (lacksConfig(homeDir)) {
		process.stderr.write(
			`apply: home not initialized: ${escapeControl(homeDir)} has no config.json (run jabbu-pocket init first)\n`,
		);
		return 1;
	}

	const stamp = values.stamp ?? backupStamp(new Date());
	const pathEnv = applyPathEnv(env);
	if (values.detach === true) return await detach({ values, stamp, pathEnv, homeDir, env });

	const options: ApplyOptions = {
		timeoutMin,
		cutAfterMin,
		stamp,
		...(mergedAt === undefined ? {} : { mergedAt }),
		codeRollback: codeRollbackMode(loadConfig(homeDir, { checkTokens: false })),
		...(values["clear-rollback"] === true ? { clearRollback: true } : {}),
		...(values["allow-detached"] === true ? { allowDetached: true } : {}),
		...(values["no-code-rollback"] === true ? { codeRollbackOff: "--no-code-rollback" } : {}),
		...(reportOrigin === undefined ? {} : { reportOrigin }),
		...(reportThread === undefined ? {} : { reportThread }),
		...(values["report-plain"] === true ? { reportPlain: true } : {}),
	};
	// Stopping the apply (Ctrl-C, `systemctl --user stop` of its --detach unit) must not leave a daemon drained.
	const guard = new DrainSignalGuard({ log: (line) => process.stderr.write(`apply: ${line}\n`) });
	const removeGuard = guard.install();
	let outcome: Awaited<ReturnType<typeof runApply>>;
	try {
		const units = await findDaemonUnits(spawnRunner, pathEnv, REPO_DIR, defaultHomeDir({}));
		const self = resolve(homeDir);
		const peers = units.filter((u) => resolve(u.homeDir) !== self);
		const deps = homeDeps(
			homeDir,
			units.find((u) => resolve(u.homeDir) === self)?.unit ?? SYSTEMD_UNIT,
			pathEnv,
			guard,
		);
		deps.peers = async (afterCodeRollback = false) => {
			const results: PeerApply[] = [];
			for (const peer of peers) {
				const { exitCode, receipt } = await runApply(
					peerApplyOptions(options, afterCodeRollback),
					homeDeps(peer.homeDir, peer.unit, pathEnv, guard),
				);
				results.push({ unit: peer.unit, status: receipt.status, exitCode, receiptPath: receipt.receiptPath });
			}
			return results;
		};
		outcome = await runApply(options, deps);
	} finally {
		removeGuard();
	}
	const { exitCode, receipt } = outcome;
	if (values.json === true) process.stdout.write(`${JSON.stringify(receipt)}\n`);
	else process.stdout.write(receiptText(receipt, exitCode));
	return exitCode;
}

/** The text form of a receipt, one line per step: a detail can quote stderr or a path, so it is escaped. */
export function receiptText(receipt: ApplyReceipt, exitCode: number): string {
	const lines = receipt.steps.map(
		(step) => `step ${step.name} ok=${step.ok} ms=${step.ms} ${escapeControl(step.detail)}`,
	);
	if (receipt.report !== undefined)
		lines.push(`report ok=${receipt.report.ok} ${escapeControl(receipt.report.detail)}`);
	lines.push(`apply_done status=${receipt.status} exit=${exitCode} receipt=${escapeControl(receipt.receiptPath)}`);
	return `${lines.join("\n")}\n`;
}

/**
 * What the apply of every other install on the checkout runs with. The checkout is shared: only this (first) home's
 * apply reverts code, clears the journal and reports. After a code rollback every peer restarts onto the reverted
 * code, even one that started after --merged-at. `--allow-detached` goes along (peers would SKIP the detached HEAD). */
export function peerApplyOptions(options: ApplyOptions, afterCodeRollback: boolean): ApplyOptions {
	return {
		timeoutMin: options.timeoutMin,
		...(options.cutAfterMin === undefined ? {} : { cutAfterMin: options.cutAfterMin }),
		...(options.stamp === undefined ? {} : { stamp: options.stamp }),
		...(options.mergedAt === undefined || afterCodeRollback ? {} : { mergedAt: options.mergedAt }),
		...(options.allowDetached === true ? { allowDetached: true } : {}),
		...(options.codeRollback === undefined ? {} : { codeRollback: options.codeRollback }),
		codeRollbackOff: "peer install (the first home's apply owns the code rollback)",
		peerOf: options.stamp ?? "the first home's apply",
	};
}

/**
 * Everything `runApply` needs for one install: its home, socket, config-driven backup/gates, its unit and, with config
 * `ompProfile`, the profile sync. With `guard`, its drain and restart are reported to the signal handler.
 */
export function homeDeps(homeDir: string, unit: string, pathEnv: string, guard?: DrainSignalGuard): ApplyDeps {
	// The restart below loads all of it: refuse here, before the drain, what the new daemon would refuse at boot.
	const config = loadConfigIfPresent(homeDir, {});
	const socketPath = join(homeDir, "jabbu.sock");
	return {
		homeDir,
		unit,
		repoDir: REPO_DIR,
		pathEnv,
		now: () => Date.now(),
		sleep: (ms) => Bun.sleep(ms),
		run: spawnRunner,
		...(guard === undefined ? {} : { onRestart: () => guard.restartRequested() }),
		callDaemon: (request, timeoutMs) => callDaemon(socketPath, request, timeoutMs),
		drain: (min, cutAfterMin) => {
			guard?.drainStarted(socketPath);
			return waitForDrain({
				call: socketDrainCall(socketPath),
				timeoutMin: min,
				...(cutAfterMin === undefined ? {} : { cutAfterMin }),
			});
		},
		// The db snapshot is what an apply rolls back to; the session bundle is the daily backup's job.
		backup: () => {
			const result = runBackup({ homeDir, skipBundle: true });
			checkBackupMigrates(result.file);
			return result;
		},
		// HEAD moved after preflight: re-open the snapshot with the checkout's current code (fresh process) before restarting.
		revalidateBackup: (backupFile) => revalidateBackup(homeDir, pathEnv, backupFile),
		// The code rollback restores the snapshot when the ledger is newer than the rolled-back code's schema.
		restoreBackup: (backupFile) =>
			restoreBackupFile(homeDir, () => callDaemon(socketPath, { op: "status" }, 5_000), backupFile),
		gates: () =>
			collectGates({
				homeDir,
				now: Date.now(),
				...gateOptionsFromConfig(config),
			}),
		doctor: async () => {
			const lines: string[] = [];
			const code = await runDoctor(homeDir, (line) => lines.push(line), REPO_DIR);
			return { code, lines };
		},
		...(config?.ompProfile === undefined
			? {}
			: {
					ompSync: () => ({
						changed: runProfileSync({
							homeDir,
							profile: config.ompProfile,
							env: process.env,
							out: (line) => process.stderr.write(`omp sync: ${line}\n`),
							now: () => Date.now(),
						}),
					}),
				}),
		lockStartedAt: () => readLockStartedAt(homeDir),
		heartbeat: () => readSweepHeartbeat(homeDir),
		pid: process.pid,
		isAlive: pidAlive,
		processStartedAt,
		isExecutable: isExecutableFile,
		log: (line) => process.stderr.write(`${line}\n`),
	};
}

/** Options `apply` and `update` both accept (update forwards them to apply). */
export const SHARED_APPLY_OPTIONS = {
	detach: { type: "boolean" },
	timeout: { type: "string" },
	"cut-after": { type: "string" },
	"merged-at": { type: "string" },
	"report-origin": { type: "string" },
	"report-thread": { type: "string" },
	"report-plain": { type: "boolean" },
	json: { type: "boolean" },
	"no-code-rollback": { type: "boolean" },
	stamp: { type: "string" },
	help: { type: "boolean" },
} as const;

function parseValues(args: string[]) {
	return parseArgs({
		args,
		options: {
			...SHARED_APPLY_OPTIONS,
			"clear-rollback": { type: "boolean" },
			"allow-detached": { type: "boolean" },
		},
		strict: true,
	}).values;
}

/** Re-launches `apply` (same arguments, plus a fixed stamp) as a transient user unit and returns immediately. */
async function detach(input: {
	values: ReturnType<typeof parseValues>;
	stamp: string;
	pathEnv: string;
	homeDir: string;
	env: Record<string, string | undefined>;
}): Promise<number> {
	const { values, stamp, pathEnv, homeDir, env } = input;
	const bun = findBun(pathEnv, isExecutableFile);
	if (bun === undefined) {
		process.stderr.write(`apply: bun not found on PATH (${pathEnv})\n`);
		return 3;
	}
	const childArgs = ["apply", "--stamp", stamp];
	for (const key of ["timeout", "cut-after", "merged-at", "report-origin", "report-thread"] as const)
		if (values[key] !== undefined) childArgs.push(`--${key}`, values[key]);
	if (values.json === true) childArgs.push("--json");
	for (const key of ["no-code-rollback", "clear-rollback", "allow-detached", "report-plain"] as const)
		if (values[key] === true) childArgs.push(`--${key}`);
	const { unit, argv } = detachedApplyCommand({
		bun,
		repoDir: REPO_DIR,
		pathEnv,
		stamp,
		childArgs,
		...(env.JABBU_HOME === undefined ? {} : { homeEnv: homeDir }),
	});
	const options = { env: { PATH: pathEnv }, timeoutMs: SYSTEMCTL_TIMEOUT_MS };
	const result = await spawnRunner(argv, options);
	if (result.code !== 0) {
		process.stderr.write(`apply: systemd-run failed rc=${result.code}: ${result.stderr.trim()}\n`);
		const hint = await noUserSessionHint(spawnRunner, options);
		if (hint !== undefined) process.stderr.write(`apply: ${hint}\n`);
		return 1;
	}
	process.stdout.write(`apply_detached unit=${unit} receipt=${escapeControl(receiptPathFor(homeDir, stamp))}\n`);
	return 0;
}
