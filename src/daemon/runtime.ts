import type { AgentKind } from "../config";
import { agyRuntime } from "./agy-runtime";
import { gjcRuntime } from "./gjc-runtime";
import { ompRuntime } from "./omp-runtime";
import type { AgentRuntime } from "./runtime-types";

const RUNTIMES: Record<AgentKind, AgentRuntime> = {
	omp: ompRuntime,
	agy: agyRuntime,
	gjc: gjcRuntime,
};

/** Resolves the configured agent runtime (defaults to omp); throws on an unknown kind. */
export function getRuntime(kind: AgentKind | undefined): AgentRuntime {
	const key = kind ?? "omp";
	const runtime = RUNTIMES[key];
	if (runtime === undefined) throw new Error(`unknown agent runtime: ${String(key)}`);
	return runtime;
}
