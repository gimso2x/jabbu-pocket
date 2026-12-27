import type { Database } from "bun:sqlite";
import { attempt } from "../attempt";
import { defined, str } from "../omp/type-guards";
import { redact } from "../redact";
import { laneDurationSamples } from "../store/lane-duration";
import { typicalDuration } from "../store/turn-duration";
import type { PeerInstall } from "./peers";
import { peerDb, rows } from "./read-db";
import { maskText } from "./trace-transcript";
import { extractRepoName, type LaneInfo, originLabel } from "./work-types";

export { originLabel };

/** Land states of a closed lane that still has a landing to finish (SQL list). */
export const ACTIVE_LAND_STATES = "'pending','pr-open','blocked','merged-not-pushed'";

/** `origin_key -> redacted title` map for `turn-board` to display lane titles instead of initial prompts. */
export function readLaneTitleMap(db: Database): Map<string, string> {
	const map = new Map<string, string>();
	for (const row of rows<{ origin_key: string; title: string }>(db, "SELECT origin_key, title FROM lanes")) {
		const title = maskText(row.title);
		if (title !== "") map.set(row.origin_key, title);
	}
	return map;
}

interface LaneQueryRow {
	name: string;
	origin_key: string;
	title: string;
	status: string;
	cwd: string;
	created_at: number;
	updated_at: number;
	uncertain_count: number;
	evidence_file: string | null;
	evidence_sha256: string | null;
	land_state: string | null;
	pr_url: string | null;
	repo: string | null;
}

function readInstallLanes(
	db: Database,
	opts: { now: number; iso: (ms: number) => string },
	install?: string,
): Array<{ active: boolean; updatedAtMs: number; info: LaneInfo }> {
	const { now, iso } = opts;
	const prefix = install === undefined ? "" : `${install}:`;
	const typical = attempt(
		() => typicalDuration(laneDurationSamples(db, now)),
		() => undefined,
	);
	return rows<LaneQueryRow>(
		db,
		`SELECT name, origin_key, title, status, cwd, created_at, updated_at,
		json_extract(doc, '$.milestoneEvidence.file') AS evidence_file,
		json_extract(doc, '$.milestoneEvidence.sha256') AS evidence_sha256,
		json_extract(doc, '$.land.state') AS land_state,
		COALESCE(json_extract(doc, '$.land.prLand.url'), json_extract(doc, '$.pr.url')) AS pr_url,
		json_extract(doc, '$.repo') AS repo,
		(SELECT COUNT(*) FROM inbound WHERE inbound.origin_key = lane.origin_key AND inbound.state = 'uncertain') AS uncertain_count
		FROM (SELECT *, CASE WHEN json_valid(meta) THEN meta END AS doc FROM lanes) AS lane
		WHERE status != 'closed' OR json_extract(doc, '$.land.state') IN (${ACTIVE_LAND_STATES})
		ORDER BY (status != 'closed') DESC, updated_at DESC`,
	).map((r) => {
		const active = r.status !== "closed";
		const timed = typical !== undefined && r.status === "working";
		const evidence =
			r.evidence_file === null || r.evidence_sha256 === null
				? undefined
				: { file: redact(r.evidence_file), sha256: r.evidence_sha256 };
		const info = defined<LaneInfo>({
			name: `${prefix}${r.name}`,
			originKey: `${prefix}${r.origin_key}`,
			title: maskText(r.title),
			status: r.status,
			cwd: r.cwd,
			updatedAt: iso(r.updated_at),
			uncertainCount: r.uncertain_count,
			evidence,
			typical: timed ? typical : undefined,
			elapsedMs: timed ? Math.max(0, now - r.created_at) : undefined,
			install,
			landState: active ? undefined : str(r.land_state) || undefined,
			prUrl: str(r.pr_url)?.startsWith("https://") ? str(r.pr_url) : undefined,
			repo: extractRepoName(r.repo, r.cwd),
		});
		return { active, updatedAtMs: r.updated_at, info };
	});
}

/** Own and peer open or landing-active lanes, open lanes first then newest update first. */
export function buildLanesSection(
	ownDb: Database,
	opts: { now: number; iso: (ms: number) => string; peers?: readonly PeerInstall[] | undefined },
): { items: LaneInfo[] } {
	const ofPeer = (peer: PeerInstall) => {
		const db = peerDb(peer);
		return db === undefined ? [] : readInstallLanes(db, opts, peer.name);
	};
	const peers = (opts.peers ?? []).flatMap((peer) =>
		attempt(
			() => ofPeer(peer),
			() => [],
		),
	);
	const entries = [...readInstallLanes(ownDb, opts), ...peers];
	entries.sort((a, b) => Number(b.active) - Number(a.active) || b.updatedAtMs - a.updatedAtMs);
	return { items: entries.map((entry) => entry.info) };
}
