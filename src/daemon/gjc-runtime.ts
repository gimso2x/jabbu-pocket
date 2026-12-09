import type { JabbuConfig } from "../config";
import type { Logger } from "../log";
import type { OmpSessionDriver } from "../omp/driver";
import { GjcBroker, type GjcMcpServer } from "../omp/gjc-broker";
import {
	isGjcVersionSupported,
	isVerifiedGjcVersion,
	MIN_GJC_VERSION,
	VERIFIED_GJC_THROUGH,
} from "../omp/gjc-contract";
import { GjcDriver, gjcModelIdOf } from "../omp/gjc-driver";
import type { McpServerRegistration } from "./host-mcp-server";
import type { AgentRuntime, CreateOriginDriverInput, DoctorReportFn } from "./runtime-types";

function brokerOf(config: JabbuConfig, cwd: string): GjcBroker {
	const gjc = config.runtime?.gjc;
	return new GjcBroker({
		cwd,
		...(gjc?.executable === undefined ? {} : { executable: gjc.executable }),
		...(gjc?.agentDir === undefined ? {} : { agentDir: gjc.agentDir }),
	});
}

/** The daemon's host-tool MCP endpoint in the shape `session.create` takes (`mcpServers[]`). */
function mcpServerOf(registration: McpServerRegistration): GjcMcpServer {
	const { descriptor } = registration;
	return {
		type: "http",
		name: descriptor.name,
		url: descriptor.url,
		headers: Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value])),
	};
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
			const verified = supported && isVerifiedGjcVersion(version);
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
		// A model gjc does not know fails every session create with an opaque `operation_failed`.
		const modelId = gjcModelIdOf(config.model);
		if (modelId === undefined) return;
		const known = await broker.models().catch(() => undefined);
		if (known === undefined) return;
		report(known.includes(modelId), "gjc model", known.includes(modelId) ? modelId : `${modelId} not in "gjc models"`);
	},

	resolveDefaultProvider(provider: string | undefined): string | undefined {
		return provider === undefined || provider === "gjc" ? "gjc" : provider;
	},

	createDriver(input: CreateOriginDriverInput): OmpSessionDriver {
		const { deps, config, origin, sessionDir, systemPrompt, mcpReg } = input;
		const modelId = gjcModelIdOf(config.model);
		const cwd = deps.cwdFor(origin);
		return new GjcDriver({
			broker: brokerOf(config, cwd),
			originKey: origin,
			cwd,
			sessionDir,
			...(modelId === undefined ? {} : { modelId }),
			...(mcpReg === undefined ? {} : { mcpServers: [mcpServerOf(mcpReg)], onStop: () => mcpReg.revoke() }),
			...(systemPrompt === "" ? {} : { systemPrompt }),
			rotationContext: () => deps.rotationContextFor(origin),
			log: deps.log,
		});
	},

	async readUsageSummary(): Promise<string> {
		return "gjc 세션은 집계하지 않습니다";
	},
};
