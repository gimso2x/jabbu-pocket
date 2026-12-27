// `jabbu-pocket lanes agents <lane|origin>`: the sub-agents the lane's session has now, read from the transcript
// folder beside it. The session file comes from `lanes watch`'s picker (a parameter, so this module never imports the
// command module that dispatches it) and the listing is read-only: no omp RPC call, no child started.
import { timezoneOfHome } from "../config";
import { listSubAgents, renderSubAgentLines } from "../ops/subagents";
import type { sinks, WatchPick } from "./lanes";

/** `jabbu-pocket lanes agents <lane|origin>`: one head line with the session file, then one row per sub-agent. */
export async function agentsCommand(
	args: string[],
	homeDir: string,
	{ write, error }: ReturnType<typeof sinks>,
	pick: (target: string) => Promise<WatchPick>,
): Promise<number> {
	const target = args[0];
	if (target === undefined || target.startsWith("--")) {
		error("usage: jabbu-pocket lanes agents <lane|origin>");
		return 2;
	}
	const picked = await pick(target);
	write(`session ${picked.file} (${picked.source})`);
	for (const line of renderSubAgentLines(listSubAgents(picked.file), picked.label, timezoneOfHome(homeDir))) {
		write(line);
	}
	return 0;
}
