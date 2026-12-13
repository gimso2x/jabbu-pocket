// The sub-agents a running session spawned: omp writes each one's transcript beside the session file
// (`<stem>/<name>.jsonl`, the files the turn's cost read already trusts), so listing them needs no omp RPC call and
// starts no child. Read-only: `jabbu-pocket lanes agents` renders these lines.
import { type Stats, statSync } from "node:fs";
import { relative, sep } from "node:path";
import { formatLocal } from "../time";
import { subAgentFiles } from "../turn/cost-cap";

/** One sub-agent transcript of a session: its name (`<phase>/<agent>`), size and last write. */
export interface SubAgentInfo {
	name: string;
	bytes: number;
	/** Last write of the transcript; a sub-agent still running keeps writing it. */
	updatedAt: number;
}

/** The sub-agent transcripts under `sessionFile`, newest write first; [] for a path that names no session file. */
export function listSubAgents(sessionFile: string): SubAgentInfo[] {
	const stem = sessionFile.replace(/\.jsonl$/, "");
	if (stem === sessionFile) return [];
	const out: SubAgentInfo[] = [];
	for (const file of subAgentFiles(stem)) {
		let stat: Stats;
		try {
			stat = statSync(file);
		} catch {
			// Gone between the listing and the read (gc, a rotated transcript): an entry that cannot be shown is no entry.
			continue;
		}
		if (!stat.isFile()) continue;
		const name = relative(stem, file)
			.split(sep)
			.join("/")
			.replace(/\.jsonl$/, "");
		out.push({ name, bytes: stat.size, updatedAt: stat.mtimeMs });
	}
	return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** `512B` / `2.3KB`: a transcript's size, one decimal above a kilobyte. */
function size(bytes: number): string {
	return bytes < 1024 ? `${bytes}B` : `${(bytes / 1024).toFixed(1)}KB`;
}

/** The owner-facing lines of `infos` under `label`: the count, then one `• name · when · size` row per sub-agent. */
export function renderSubAgentLines(
	infos: readonly SubAgentInfo[],
	label: string,
	timezone: string,
): readonly string[] {
	if (infos.length === 0) return [`하위 에이전트 없음 — ${label}`];
	return [
		`하위 에이전트 ${infos.length}개 — ${label}`,
		...infos.map(
			(info) => `• ${info.name} · ${formatLocal(info.updatedAt, timezone).slice(0, 16)} · ${size(info.bytes)}`,
		),
	];
}
