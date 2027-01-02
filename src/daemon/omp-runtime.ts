import { existsSync } from "node:fs";
import type { JabbuConfig } from "../config";
import { MONITOR_ORIGIN_PREFIX } from "../core/origin-prefixes";
import type { Logger } from "../log";
import type { OmpSessionDriver } from "../omp/driver";
import { hostedOmpOverlayPath } from "../omp/hosted-overlay";
import { RpcOmpDriver } from "../omp/rpc-driver";
import { type RpcOmpDriverOptions, systemPromptArgs } from "../omp/rpc-helpers";
import { checkOmpRuntime } from "../omp/runtime-check";
import type { StandbyRecipe } from "../omp/standby";
import { writeSystemPromptFile } from "../omp/system-prompt-file";
import { hostTimezone, localDay } from "../time";
import { recordSpawnPrompt } from "../turn/cache-miss-cause";
import { checkOmpConfigModels, checkOmpJudgeModel } from "./doctor-models";
import { checkOmpEmbeddingCoverage, checkOmpPromptFileSupport, listOmpModels, readOmpDoctorConfig } from "./doctor-omp";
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

/** How a child of `origin` waits for omp's leftover work after an answer: a monitor does not hold its turn for it. */
export const tailOptions = (
	origin: string,
	clock: { now(): number },
): Pick<RpcOmpDriverOptions, "tailHold" | "now"> => ({
	tailHold: !origin.startsWith(MONITOR_ORIGIN_PREFIX),
	now: () => clock.now(),
});

/** What a child of `origin` starts from, whether it is started now or was kept ready (`OmpStandby`). */
export function ompStartRecipe({
	deps,
	config,
	origin,
	systemPrompt,
	unattended,
	dialogs,
}: Pick<CreateOriginDriverInput, "deps" | "config" | "origin" | "systemPrompt" | "unattended"> & {
	dialogs: boolean;
}): StandbyRecipe {
	const overlayConfig = config.ompConfigOverlay;
	const now = deps.clock.now();
	return {
		options: {
			ompExecutable: config.ompExecutable,
			cwd: deps.cwdFor(origin),
			...deps.ompModel,
			...(config.thinking === undefined ? {} : { thinking: config.thinking }),
			...withUnattendedEnv(deps.botRpcEnv(config.ompProfile), unattended),
			baseOverlayConfig: hostedOmpOverlayPath(),
			...(overlayConfig === undefined ? {} : { overlayConfig }),
			onExtensionError: deps.onExtensionError,
		},
		dialogs,
		systemPrompt,
		// The bot's day and the host's: omp writes the date of its own zone, which is the host's.
		day: `${localDay(now, config.timezone)} ${localDay(now, hostTimezone())}`,
	};
}

export const ompRuntime: AgentRuntime = {
	kind: "omp",
	capabilities: {
		hostTools: true,
		hostMcp: false,
		ownerDialogs: true,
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
		const { judge, embedding } = await readOmpDoctorConfig(
			config.ompExecutable,
			config.ompConfigOverlay,
			30_000,
			config.ompProfile,
		);
		if ("model" in judge) report(true, "omp judge", `${judge.model}`);
		else if ("missing" in judge)
			warn(
				"omp judge",
				`modelRoles.judge is empty (set it in omp: /models → Roles → Judge, or modelRoles.judge in ${config.ompConfigOverlay ?? "the omp config"})`,
			);
		else warn("omp judge", `확인 불가 (${judge.unreadable})`);
		await checkOmpEmbeddingCoverage({
			embedding,
			ompExecutable: config.ompExecutable,
			ompProfile: config.ompProfile,
			report,
			warn,
		});
		if (Array.isArray(models) && models.length > 0) {
			checkOmpConfigModels(config, models, warn);
			if ("model" in judge) {
				await checkOmpJudgeModel(
					judge.model,
					models,
					() => listOmpModels(config.ompExecutable, 30_000, config.ompProfile, process.env, "judge"),
					warn,
				);
			}
		}
	},

	resolveDefaultProvider(provider: string | undefined): string | undefined {
		return provider;
	},

	createDriver(input: CreateOriginDriverInput): OmpSessionDriver {
		const { deps, origin, sessionDir, systemPrompt, answerDialog, standby } = input;
		recordSpawnPromptHash(deps.log, sessionDir, systemPrompt);
		const recipe = ompStartRecipe({ ...input, dialogs: answerDialog !== undefined });
		return new RpcOmpDriver({
			...recipe.options,
			sessionDir,
			extraArgs: systemPromptArgs(writeSystemPromptFile(sessionDir, systemPrompt)),
			...(standby === undefined ? {} : { claimStandby: () => standby.claim(recipe) }),
			hostTools: deps.hostToolsFor(origin),
			answerDialog,
			...tailOptions(origin, deps.clock),
			log: deps.log,
		});
	},
};
