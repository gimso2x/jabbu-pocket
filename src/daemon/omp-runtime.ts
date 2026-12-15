import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PRIVATE_DURABLE, writeFileAtomic } from "../atomic-write";
import type { JabbuConfig } from "../config";
import { realProcessRunner } from "../dispatch/omp";
import type { Logger } from "../log";
import type { OmpSessionDriver } from "../omp/driver";
import { buildChildEnv, withOmpProfile } from "../omp/env";
import { hostedOmpOverlayPath } from "../omp/hosted-overlay";
import { RpcOmpDriver } from "../omp/rpc-driver";
import { checkOmpRuntime } from "../omp/runtime-check";
import { usageLimitsBlock } from "../omp/usage-json";
import { recordSpawnPrompt } from "../turn/cache-miss-cause";
import { allSessionFiles, conversationSessionFiles, renderUsage, summarizeSessionFiles } from "../turn/usage";
import { checkOmpPromptFileSupport, listOmpModels, readJudgeRole } from "./doctor-omp";
import { assertOmpRunnable, checkOmpVersion } from "./omp-boot";
import {
	type AgentRuntime,
	type CreateOriginDriverInput,
	type DoctorReportFn,
	type DoctorWarnFn,
	withUnattendedEnv,
} from "./runtime-types";

function recordSpawnPromptHash(log: Logger, sessionDir: string, prompt: string): void {
	try {
		recordSpawnPrompt(sessionDir, prompt);
	} catch (error) {
		log.warn("spawn_prompt_hash_failed", { sessionDir, error: String(error) });
	}
}

/** The file in a session directory that holds the child's appended system prompt. */
export const SYSTEM_PROMPT_FILE = "system-prompt.md";

/**
 * Writes the child's appended system prompt to `<sessionDir>/system-prompt.md` and returns its absolute path, the
 * value of `--append-system-prompt`. omp reads a value without a newline as a file path, so the prompt (owner docs
 * have no size cap) never rides in argv, where one argument tops out at 128 KiB (Linux `MAX_ARG_STRLEN`).
 */
export function writeSystemPromptFile(sessionDir: string, systemPrompt: string): string {
	const path = resolve(join(sessionDir, SYSTEM_PROMPT_FILE));
	if (/[\r\n]/.test(path)) {
		throw new Error(`sessionDir must not contain a newline (got ${JSON.stringify(path)})`);
	}
	mkdirSync(dirname(path), { recursive: true });
	writeFileAtomic(path, systemPrompt, PRIVATE_DURABLE);
	return path;
}

export const ompRuntime: AgentRuntime = {
	kind: "omp",
	capabilities: {
		hostTools: true,
		hostMcp: false,
		ownerDialogs: true,
		usageMetering: true,
	},

	readBootVersion(config: JabbuConfig, log: Logger): Promise<string> {
		return checkOmpVersion(config, log);
	},

	assertRunnable(config: JabbuConfig, version: string): Promise<void> {
		return assertOmpRunnable(config, version);
	},

	async runDoctorChecks(config: JabbuConfig, report: DoctorReportFn, warn: DoctorWarnFn): Promise<void> {
		if (!existsSync(config.ompExecutable)) return;
		const problem = await checkOmpRuntime(config.ompExecutable);
		report(
			problem === undefined,
			"omp runtime",
			problem === undefined ? `executable=${config.ompExecutable}` : `${problem.code} ${problem.message}`,
		);
		if (problem === undefined) {
			const promptFile = await checkOmpPromptFileSupport(config.ompExecutable, 10_000, config.ompProfile);
			if (promptFile === "unsupported") {
				warn(
					"omp prompt file",
					`${config.ompExecutable} --help lists --append-system-prompt without file support; upgrade omp so system-prompt.md is read as a file`,
				);
			}
		}
		const models = await listOmpModels(config.ompExecutable, 30_000, config.ompProfile);
		const modelsDetail = Array.isArray(models)
			? models.length > 0
				? `available=${models.length}`
				: "available=0 (run: omp login, or set a provider API key, as the account that runs jabbu)"
			: models;
		report(Array.isArray(models) && models.length > 0, "omp models", modelsDetail);
		if (config.model !== undefined && Array.isArray(models) && models.length > 0) {
			const listed = models.includes(config.model);
			report(
				listed,
				"omp model",
				listed
					? config.model
					: `${config.model} is not among the ${models.length} models omp lists (check "model" in ${config.configPath})`,
			);
		}
		const judge = await readJudgeRole(config.ompExecutable, config.ompConfigOverlay, 30_000, config.ompProfile);
		if ("model" in judge) report(true, "omp judge", `${judge.model}`);
		else if ("missing" in judge)
			warn(
				"omp judge",
				`modelRoles.judge is empty (set it in omp: /models → Roles → Judge, or modelRoles.judge in ${config.ompConfigOverlay ?? "the omp config"})`,
			);
		else warn("omp judge", `확인 불가 (${judge.unreadable})`);
	},

	resolveDefaultProvider(provider: string | undefined): string | undefined {
		return provider;
	},

	createDriver(input: CreateOriginDriverInput): OmpSessionDriver {
		const { deps, config, origin, sessionDir, systemPrompt, unattended, answerDialog } = input;
		recordSpawnPromptHash(deps.log, sessionDir, systemPrompt);
		const overlayConfig = config.ompConfigOverlay;
		return new RpcOmpDriver({
			ompExecutable: config.ompExecutable,
			cwd: deps.cwdFor(origin),
			sessionDir,
			...deps.ompModel,
			...(config.thinking === undefined ? {} : { thinking: config.thinking }),
			...withUnattendedEnv(deps.botRpcEnv(config.ompProfile), unattended),
			baseOverlayConfig: hostedOmpOverlayPath(),
			...(overlayConfig === undefined ? {} : { overlayConfig }),
			extraArgs: ["--append-system-prompt", writeSystemPromptFile(sessionDir, systemPrompt)],
			hostTools: deps.hostToolsFor(origin),
			answerDialog,
			log: deps.log,
		});
	},

	async readUsageSummary(config: JabbuConfig, sessionDir: string, sessionsRoot: string): Promise<string> {
		const limitsPromise = usageLimitsBlock({
			executable: config.ompExecutable,
			...(config.timezone === undefined ? {} : { timezone: config.timezone }),
			...(config.ompProfile === undefined ? {} : { profile: config.ompProfile }),
			...(config.ompConfigOverlay === undefined ? {} : { overlayConfig: config.ompConfigOverlay }),
			env: buildChildEnv({}, withOmpProfile(process.env, config.ompProfile)),
			run: realProcessRunner,
		});
		const [conversation, overall, limits] = await Promise.all([
			summarizeSessionFiles(conversationSessionFiles(dirname(sessionDir))),
			summarizeSessionFiles(allSessionFiles(sessionsRoot)),
			limitsPromise,
		]);
		return `${renderUsage(conversation, overall)}

${limits}`;
	},
};
