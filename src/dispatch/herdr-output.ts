/** Shapes of herdr's JSON outputs (outside-controlled data, read at one boundary). */

import type { RunProcessResult } from "../omp/process-runner-types";
import { redactThenClip } from "../redact";
export type HerdrAgentList = {
	result?: {
		agents?: Array<{
			name?: string;
			pane_id?: string;
			tab_id?: string;
			workspace_id?: string;
			agent_status?: string;
			agent_session?: unknown;
		}>;
	};
};
export type HerdrWorkspaceList = { result?: { workspaces?: Array<{ workspace_id?: string; label?: string }> } };
export type HerdrWorkspaceCreated = {
	result?: { workspace?: { workspace_id?: string }; tab?: { tab_id?: string }; root_pane?: { pane_id?: string } };
};
export type HerdrTabCreated = { result?: { tab?: { tab_id?: string }; root_pane?: { pane_id?: string } } };

/** JSON.parse at the herdr output boundary: unparseable output reads as `undefined`, never throws. */
export function parseHerdrJson<T>(stdout: string): T | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return undefined;
	}
	// herdr answers with an object; `null` or a bare number is as unusable as text that is not JSON.
	return parsed !== null && typeof parsed === "object" ? (parsed as T) : undefined;
}

/** `result.agents` of a herdr agent list: `undefined` when the output is not JSON or `agents` is present but not an array (a missing `agents` reads as empty, like the workspace list); else only its object entries. */
export function parseHerdrAgents(
	stdout: string,
): NonNullable<NonNullable<HerdrAgentList["result"]>["agents"]> | undefined {
	const parsed = parseHerdrJson<HerdrAgentList>(stdout);
	if (parsed === undefined) return undefined;
	const agents: unknown = parsed.result?.agents;
	if (agents === undefined) return [];
	if (!Array.isArray(agents)) return undefined;
	return agents.filter((agent) => agent !== null && typeof agent === "object");
}

/** The `{…}` object starting at `start` (braces inside strings ignored), or `undefined` when unbalanced. */
function extractBalancedObject(text: string, start: number): string | undefined {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i += 1) {
		const ch = text[i] ?? "";
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "{") depth += 1;
		else if (ch === "}") {
			depth -= 1;
			if (depth === 0) return text.slice(start, i + 1);
		}
	}
	return undefined;
}

/**
 * herdr's `{"error":{code,message}}` from stderr. The collector keeps only a 4KB tail, which can cut the JSON's head:
 * then the last `{…}` object in the tail carrying an `error.code` is tried instead. The collection cap itself is unchanged.
 */
export function parseHerdrError(stderr: string): { error?: { code?: unknown; message?: unknown } } | undefined {
	const full = parseHerdrJson<{ error?: { code?: unknown; message?: unknown } }>(stderr);
	if (full !== undefined) return full;
	for (const start of [...stderr.matchAll(/\{/g)].map((match) => match.index ?? 0).reverse()) {
		const object = extractBalancedObject(stderr, start);
		if (object === undefined) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(object);
		} catch {
			continue;
		}
		if (parsed === null || typeof parsed !== "object") continue;
		const error = (parsed as { error?: unknown }).error;
		if (error !== null && typeof error === "object" && typeof (error as { code?: unknown }).code === "string")
			return parsed as { error?: { code?: unknown; message?: unknown } };
	}
	return undefined;
}

/** Why a herdr call failed, at most `max` chars: herdr's stderr `{"error":{code,message}}` as `code: message` (e.g. `agent_blocked` when the agent waits on an approval), else the raw stderr/stdout, else the exit code. A deadline-aborted run is "deadline exceeded", a caller-aborted one "aborted" — never "exit null". */
export function herdrFailure(result: RunProcessResult, max = 160): string {
	if (result.timedOut) return "timed out";
	if (result.aborted === "deadline") return "deadline exceeded";
	if (result.aborted === "caller") return "aborted";
	const stderr = result.stderr?.trim() ?? "";
	const error = parseHerdrError(stderr)?.error;
	const detail =
		typeof error?.code === "string"
			? `${error.code}${typeof error.message === "string" ? `: ${error.message}` : ""}`
			: stderr || result.stdout.trim() || `exit ${result.code}`;
	// Masked before the cut, like every other output of these runs: a secret cut short no longer matches its shape.
	return redactThenClip(detail, max);
}
