import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { JabbuConfig } from "../config";
import { AgyOmpDriver } from "../omp/agy-driver";
import { AgyFallbackDriver } from "../omp/agy-fallback-driver";
import type { OmpSessionDriver } from "../omp/driver";
import { hostedOmpOverlayPath } from "../omp/hosted-overlay";
import { RpcOmpDriver } from "../omp/rpc-driver";
import { writeSystemPromptFile } from "../omp/system-prompt-file";
import { readVersion } from "../ops/read-version";
import { checkAgyConfigModels, checkOmpConfigModels, collectOmpConfigModels } from "./doctor-models";
import { listOmpModels } from "./doctor-omp";
import { tailOptions } from "./omp-runtime";
import {
	type AgentRuntime,
	type CreateOriginDriverInput,
	type DoctorReportFn,
	type DoctorWarnFn,
	withUnattendedEnv,
} from "./runtime-types";

/** agy 소진 폴백의 omp 자식은 호스트 도구를 등록하지 않는다: 그 프롬프트가 도구를 광고하면 안 된다(qa-ai n=49). */
export const fallbackSystemPrompt = (input: CreateOriginDriverInput): string =>
	input.renderSystemPrompt?.(false) ?? input.systemPrompt;

/** The fallback child's `--append-system-prompt`: the chat prompt carries the owner docs (no size cap), so it is a file in the fallback's session dir, never argv text (as `omp-runtime`). */
export const fallbackSystemPromptArgs = (fallbackDir: string, input: CreateOriginDriverInput): string[] => [
	"--append-system-prompt",
	writeSystemPromptFile(fallbackDir, fallbackSystemPrompt(input)),
];

export const agyRuntime: AgentRuntime = {
	kind: "agy",
	capabilities: {
		hostTools: true,
		hostMcp: true,
		ownerDialogs: false,
	},

	async readBootVersion(): Promise<string> {
		return "unknown";
	},

	async assertRunnable(): Promise<void> {
		// agy spawns no omp child at boot
	},

	async runDoctorChecks(config: JabbuConfig, report: DoctorReportFn, warn: DoctorWarnFn): Promise<void> {
		const given = config.agyExecutable ?? "agy";
		let agyBin: string | undefined;
		try {
			const executable = given.includes("/") ? given : (Bun.which(given) ?? "");
			if (executable === "") throw new Error("not on PATH");
			accessSync(executable, constants.X_OK);
			const version = await readVersion([executable, "--version"]);
			report(version !== "unknown", "agy", `${executable} ${version}`);
			agyBin = executable;
		} catch {
			report(false, "agy", `${given} not executable`);
		}
		const credentials = join(homedir(), ".gemini", "oauth_creds.json");
		const present = existsSync(credentials);
		report(present, "agy auth", present ? `${credentials} present` : `no ${credentials} (run: agy, then sign in)`);
		if (config.agyAccounts !== undefined) {
			const order = join(config.agyAccounts.dir, "order");
			let readable = false;
			try {
				accessSync(order, constants.R_OK);
				readable = statSync(order).isFile();
			} catch {} // catch-ok: unreadable stays false
			report(
				readable,
				"agy accounts",
				readable
					? `${order} readable`
					: `${order} is not a readable file (check "agyAccounts.dir" in ${config.configPath})`,
			);
		}
		if (agyBin !== undefined) await checkAgyConfigModels(config, agyBin, report, warn);
		const ompRefs = collectOmpConfigModels(config);
		if (ompRefs.size > 0 && existsSync(config.ompExecutable)) {
			const ompModels = await listOmpModels(config.ompExecutable, 30_000, config.ompProfile);
			if (Array.isArray(ompModels) && ompModels.length > 0) checkOmpConfigModels(config, ompModels, warn);
			else if (typeof ompModels === "string") warn("config model", `omp 모델 목록 확인 불가 (${ompModels})`);
			else warn("config model", `omp 모델 목록이 비어 있어 설정 모델 ${ompRefs.size}건을 검증하지 못했습니다`);
		}
	},

	resolveDefaultProvider(provider: string | undefined): string | undefined {
		return provider === undefined || provider === "agy" ? "agy" : provider;
	},

	createDriver(input: CreateOriginDriverInput): OmpSessionDriver {
		const { deps, config, origin, sessionDir, systemPrompt, unattended, mcpReg } = input;
		const overlayConfig = config.ompConfigOverlay;
		// The model in force (preset over config) when it is agy's; another provider's leaves the child on agy's own default.
		const { provider, model } = deps.ompModel;
		const agyModel = provider === undefined || provider === "agy" ? model : undefined;
		const agy = new AgyOmpDriver({
			agyExecutable: config.agyExecutable ?? "agy",
			cwd: deps.cwdFor(origin),
			sessionDir,
			...(agyModel === undefined ? {} : { model: agyModel }),
			...(config.thinking === undefined ? {} : { thinking: config.thinking }),
			systemPrompt,
			...(mcpReg === undefined ? {} : { mcpServers: [mcpReg.descriptor], onStop: () => mcpReg.revoke() }),
			...(deps.agyPool === undefined ? {} : { accounts: deps.agyPool }),
			autoResumeMidTurn: () => deps.getConfig().agyAccounts?.autoResumeMidTurn === true,
			rotationContext: () => deps.rotationContextFor(origin),
			timezone: config.timezone,
			now: () => deps.clock.now(),
			log: deps.log,
			originKey: origin,
			inboundRoot: join(config.homeDir, "media", "inbound"),
		});
		const fallbackModel = config.agyAccounts?.fallbackModel;
		if (fallbackModel === undefined) return agy;
		return new AgyFallbackDriver({
			agy,
			createFallback: () => {
				const fallbackDir = join(sessionDir, "omp-fallback");
				return new RpcOmpDriver({
					ompExecutable: config.ompExecutable,
					cwd: deps.cwdFor(origin),
					sessionDir: fallbackDir,
					provider: fallbackModel.slice(0, fallbackModel.indexOf("/")),
					model: fallbackModel.slice(fallbackModel.indexOf("/") + 1),
					...(config.thinking === undefined ? {} : { thinking: config.thinking }),
					...withUnattendedEnv(deps.botRpcEnv(config.ompProfile), unattended),
					baseOverlayConfig: hostedOmpOverlayPath(),
					...(overlayConfig === undefined ? {} : { overlayConfig }),
					extraArgs: fallbackSystemPromptArgs(fallbackDir, input),
					hostTools: [],
					...tailOptions(origin, deps.clock),
					log: deps.log,
				});
			},
			fallbackModel,
			...(deps.agyPool === undefined ? {} : { accounts: deps.agyPool }),
			now: () => deps.clock.now(),
			rotationContext: () => deps.rotationContextFor(origin),
			log: deps.log,
			originKey: origin,
		});
	},
};
