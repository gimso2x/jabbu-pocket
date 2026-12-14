import type { AgentKind } from "../config";
import { ompRuntime } from "./omp-runtime";
import type { AgentRuntime } from "./runtime-types";

/** The agy runtime loads on first use: an `omp` daemon (the default) never parses its 13-module driver graph at boot. */
const RUNTIMES: Record<AgentKind, AgentRuntime> = {
	omp: ompRuntime,
	get agy() {
		return (require("./agy-runtime") as typeof import("./agy-runtime")).agyRuntime;
	},
};

/** Resolves the configured agent runtime (defaults to omp); throws on an unknown kind. */
export function getRuntime(kind: AgentKind | undefined): AgentRuntime {
	const key = kind ?? "omp";
	const runtime = RUNTIMES[key];
	if (runtime === undefined) throw new Error(`unknown agent runtime: ${String(key)}`);
	return runtime;
}

/**
 * Whether a child of `kind` actually receives `jabbu_*` host tools: the runtime declares `hostTools`,
 * and when it delivers them over the local `HostMcpServer` (`hostMcp`), that server/registration is active.
 */
export function runtimeHasHostTools(kind: AgentKind | undefined, hostMcpReady: boolean): boolean {
	const { hostTools, hostMcp } = getRuntime(kind).capabilities;
	return hostTools && (!hostMcp || hostMcpReady);
}
