import type { JabbuConfig } from "../config";
import type { Logger } from "../log";
import type { OmpSessionDriver } from "../omp/driver";
import { GjcBroker } from "../omp/gjc-broker";
import {
	isGjcVersionSupported,
	isVerifiedGjcVersion,
	MIN_GJC_VERSION,
	VERIFIED_GJC_THROUGH,
} from "../omp/gjc-contract";
import { GjcDriver } from "../omp/gjc-driver";
import type { AgentRuntime, CreateOriginDriverInput, DoctorReportFn } from "./runtime-types";

function brokerOf(config: JabbuConfig, cwd: string): GjcBroker {
	const gjc = config.runtime?.gjc;
	return new GjcBroker({
		cwd,
		...(gjc?.executable === undefined ? {} : { executable: gjc.executable }),
		...(gjc?.agentDir === undefined ? {} : { agentDir: gjc.agentDir }),
	});
}

export const gjcRuntime: AgentRuntime = {
	kind: "gjc",
	capabilities: {
		hostTools: true,
		hostMcp: true,
		ownerDialogs: false,
		usageMetering: false,
	},

	async readBootVersion(config: JabbuConfig, log: Logger): Promise<string> {
		const broker = brokerOf(config, config.workspaceDir);
		const { version, supported } = await broker.checkVersion().catch(() => ({ version: "unknown", supported: false }));
		if (supported && !isVerifiedGjcVersion(version))
			log.warn("gjc_version_unverified", { version, verifiedThrough: VERIFIED_GJC_THROUGH });
		return version;
	},

	async assertRunnable(_config: JabbuConfig, version: string): Promise<void> {
		if (!isGjcVersionSupported(version)) throw new Error(`gjc_version_unsupported: ${version} < ${MIN_GJC_VERSION}`);
	},

	async runDoctorChecks(config: JabbuConfig, report: DoctorReportFn): Promise<void> {
		const broker = brokerOf(config, config.workspaceDir);
		try {
			const { version, supported } = await broker.checkVersion();
			const verified = isVerifiedGjcVersion(version);
			report(
				supported,
				"gjc",
				supported
					? `${version}${verified ? "" : ` (verified through ${VERIFIED_GJC_THROUGH})`}`
					: `${version} < ${MIN_GJC_VERSION}`,
			);
		} catch (error) {
			report(false, "gjc", `not runnable: ${String(error)}`);
			return;
		}
		try {
			report(true, "gjc broker", `${await broker.listSessions()} sessions`);
		} catch (error) {
			report(false, "gjc broker", String(error));
		}
	},

	resolveDefaultProvider(provider: string | undefined): string | undefined {
		return provider === undefined || provider === "gjc" ? "gjc" : provider;
	},

	createDriver(input: CreateOriginDriverInput): OmpSessionDriver {
		const { deps, config, origin, sessionDir, systemPrompt, mcpReg } = input;
		const gjc = config.runtime?.gjc;
		const cwd = deps.cwdFor(origin);
		return new GjcDriver({
			broker: brokerOf(config, cwd),
			originKey: origin,
			cwd,
			sessionDir,
			systemPrompt,
			...(gjc?.preset === undefined ? {} : { preset: gjc.preset }),
			...(gjc?.terminateHostOnStop === undefined ? {} : { terminateHostOnStop: gjc.terminateHostOnStop }),
			...(mcpReg === undefined ? {} : { mcpDescriptor: mcpReg.descriptor, onStop: () => mcpReg.revoke() }),
			log: deps.log,
		});
	},

	async readUsageSummary(): Promise<string> {
		return "gjc 세션은 집계하지 않습니다";
	},
};
