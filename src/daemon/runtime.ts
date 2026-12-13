import type { AgentKind } from "../config";
import { agyRuntime } from "./agy-runtime";
import { ompRuntime } from "./omp-runtime";
import type { AgentRuntime } from "./runtime-types";

const RUNTIMES: Record<AgentKind, AgentRuntime> = {
	omp: ompRuntime,
	agy: agyRuntime,
};

/** Resolves the configured agent runtime (defaults to omp); throws on an unknown kind. */
export function getRuntime(kind: AgentKind | undefined): AgentRuntime {
	const key = kind ?? "omp";
	const runtime = RUNTIMES[key];
	if (runtime === undefined) throw new Error(`unknown agent runtime: ${String(key)}`);
	return runtime;
}
