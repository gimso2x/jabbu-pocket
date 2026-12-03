/** Shapes of herdr's JSON outputs (outside-controlled data, read at one boundary). */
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
