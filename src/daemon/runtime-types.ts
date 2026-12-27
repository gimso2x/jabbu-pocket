import type { AgentKind, JabbuConfig } from "../config";
import type { ResolvedPreset } from "../core/presets";
import type { MailboxClock } from "../core/types";
import type { Logger } from "../log";
import type { AgyAccountPool } from "../omp/agy-account-pool";
import type { OmpDialogAnswerer, OmpSessionDriver } from "../omp/driver";
import type { OmpStandby } from "../omp/standby";
import type { HostToolDef } from "../safety/host-tools";
import type { FloorsSurface } from "../safety/prompt";
import type { McpServerRegistration } from "./host-mcp-server";

/** The `env` and `baseEnv` every bot RPC child gets (`botRpcEnv` in run.ts). */
export interface BotRpcEnv {
	env: Record<string, string>;
	baseEnv?: Record<string, string | undefined>;
}

export interface BotDriverFactoryDeps {
	getConfig: () => JabbuConfig;
	secretsDir: string;
	personaFiles: {
		persona: string;
		soul: string;
		souls?: string;
		owner: string;
		contextMap?: string;
		secrets: { secretsDir: string; configFile: string };
	};
	onPersonaError: (error: unknown, path: string) => void;
	clock: MailboxClock;
	log: Logger;
	/** The model a child starts on, of omp or agy: the boot config's, with the origin's preset laid over it per child. */
	ompModel: { provider?: string; model?: string };
	/** The preset in force for an origin (`config.presets` plus the ledger cursor); absent = the config exactly as it is. */
	presetFor?: (originKey: string) => ResolvedPreset | undefined;
	agyPool?: AgyAccountPool;
	cwdFor: (originKey: string) => string;
	peerTouched: (originKey: string) => boolean;
	floorsSurfaceFor: (originKey: string) => FloorsSurface;
	hostToolsFor: (originKey: string) => HostToolDef[];
	registerHostMcp?: (originKey: string, tools: readonly HostToolDef[]) => McpServerRegistration | undefined;
	answerDialogsFor: (originKey: string) => OmpDialogAnswerer | undefined;
	rotationContextFor: (originKey: string) => string | null;
	botRpcEnv: (ompProfile: string | undefined) => BotRpcEnv;
	/** The omp child kept ready for the next new conversation; absent unless `standbyOmp` is on. */
	standby?: OmpStandby;
	/** Who hears about `extension_error` frames of the omp children started from these settings. */
	onExtensionError?: (frame: Record<string, unknown>) => void;
}

export const withUnattendedEnv = (rpc: BotRpcEnv, unattended: boolean): BotRpcEnv =>
	unattended ? { ...rpc, env: { ...rpc.env, OMP_UNATTENDED: "1" } } : rpc;

export interface RuntimeCapabilities {
	/** `jabbu_*` 호스트 도구 지원 여부 (omp: RPC, agy: 로컬 MCP) */
	readonly hostTools: boolean;
	/** 로컬 HostMcpServer 등록을 사용하는지 여부 (false면 드라이버 자체 RPC 경로) */
	readonly hostMcp: boolean;
	/** `extension_ui_request` 기반 ask/form 대화형 카드 지원 여부 */
	readonly ownerDialogs: boolean;
}

export interface CreateOriginDriverInput {
	readonly deps: BotDriverFactoryDeps;
	readonly config: JabbuConfig;
	readonly origin: string;
	readonly sessionDir: string;
	readonly systemPrompt: string;
	/** 같은 프롬프트를 호스트 도구가 없는 자식용으로 다시 렌더한다(agy 소진 폴백의 omp 자식). */
	readonly renderSystemPrompt?: (hostTools: boolean) => string;
	readonly unattended: boolean;
	readonly answerDialog?: OmpDialogAnswerer;
	readonly mcpReg?: McpServerRegistration;
	/** Where this child may be taken from instead of started (a new conversation's first child only). */
	readonly standby?: OmpStandby;
}

export type DoctorReportFn = (ok: boolean, label: string, detail: string) => void;
export type DoctorWarnFn = (label: string, detail: string) => void;

export interface AgentRuntime {
	readonly kind: AgentKind;
	readonly capabilities: RuntimeCapabilities;
	readBootVersion(config: JabbuConfig, log: Logger): Promise<string>;
	assertRunnable(config: JabbuConfig, version: string): Promise<void>;
	runDoctorChecks(config: JabbuConfig, report: DoctorReportFn, warn: DoctorWarnFn): Promise<void>;
	resolveDefaultProvider(provider: string | undefined): string | undefined;
	createDriver(input: CreateOriginDriverInput): OmpSessionDriver;
}
