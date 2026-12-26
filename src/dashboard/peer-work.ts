import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { redact } from "../redact";
import { laneDurationSamples } from "../store/lane-duration";
import { type TypicalDuration, typicalDuration } from "../store/turn-duration";
import type { PeerInstall } from "./peers";
import { readDb, rows } from "./read-db";
import { maskText } from "./trace-transcript";
import { extractRepoName, type LaneInfo, originLabel } from "./work-types";

export { originLabel };

/** Land states of a closed lane that still has a landing to finish (SQL list). */
export const ACTIVE_LAND_STATES = "'pending','pr-open','blocked','merged-not-pushed'";

const safeHttpsUrl = (raw: unknown): string | undefined =>
	typeof raw === "string" && raw.startsWith("https://") ? raw : undefined;

/** `origin_key -> redacted title` map for `turn-board` to display lane titles instead of initial prompts. */
export function readLaneTitleMap(db: Database): Map<string, string> {
	const map = new Map<string, string>();
	for (const row of rows<{ origin_key: string; title: string }>(db, "SELECT origin_key, title FROM lanes")) {
		const title = maskText(row.title);
		if (title !== "") map.set(row.origin_key, title);
	}
	return map;
}

function withPeerDb<T>(peer: PeerInstall, fn: (db: Database) => T): T | undefined {
	// A remote peer's jabbu.db is not on this host's filesystem; its lanes arrive through the ssh peer view.
	if (peer.ssh !== undefined) return undefined;
	const dbPath = join(peer.home, "jabbu.db");
	if (!existsSync(dbPath)) return undefined;
	try {
		return fn(readDb(dbPath));
	} catch {
		return undefined;
	}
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
	opts: { now: number; iso: (ms: number) => string; install?: string },
): Array<{ active: boolean; updatedAtMs: number; info: LaneInfo }> {
	const { now, iso, install } = opts;
	let laneTypical: TypicalDuration | undefined;
	try {
		laneTypical = typicalDuration(laneDurationSamples(db, now));
	} catch {
		laneTypical = undefined;
	}
	return rows<LaneQueryRow>(
		db,
		`SELECT name, origin_key, title, status, cwd, created_at, updated_at,
		CASE WHEN json_valid(meta) THEN json_extract(meta, '$.milestoneEvidence.file') END AS evidence_file,
		CASE WHEN json_valid(meta) THEN json_extract(meta, '$.milestoneEvidence.sha256') END AS evidence_sha256,
		CASE WHEN json_valid(meta) THEN json_extract(meta, '$.land.state') END AS land_state,
		CASE WHEN json_valid(meta) THEN COALESCE(json_extract(meta, '$.land.prLand.url'), json_extract(meta, '$.pr.url')) END AS pr_url,
		CASE WHEN json_valid(meta) THEN json_extract(meta, '$.repo') END AS repo,
		(SELECT COUNT(*) FROM inbound WHERE inbound.origin_key = lanes.origin_key AND inbound.state = 'uncertain') AS uncertain_count
		FROM lanes
		WHERE status != 'closed'
		   OR (status = 'closed' AND json_valid(meta) AND json_extract(meta, '$.land.state') IN (${ACTIVE_LAND_STATES}))
		ORDER BY (status != 'closed') DESC, updated_at DESC`,
	).map((r) => {
		const repo = extractRepoName(r.repo, r.cwd);
		const prUrl = safeHttpsUrl(r.pr_url);
		const landState =
			r.status === "closed" && typeof r.land_state === "string" && r.land_state !== "" ? r.land_state : undefined;
		return {
			active: r.status !== "closed",
			updatedAtMs: r.updated_at,
			info: {
				name: install === undefined ? r.name : `${install}:${r.name}`,
				originKey: install === undefined ? r.origin_key : `${install}:${r.origin_key}`,
				title: maskText(r.title),
				status: r.status,
				cwd: r.cwd,
				updatedAt: iso(r.updated_at),
				uncertainCount: r.uncertain_count,
				...(r.evidence_file === null || r.evidence_sha256 === null
					? {}
					: { evidence: { file: redact(r.evidence_file), sha256: r.evidence_sha256 } }),
				...(laneTypical === undefined || r.status !== "working"
					? {}
					: { typical: laneTypical, elapsedMs: Math.max(0, now - r.created_at) }),
				...(install === undefined ? {} : { install }),
				...(landState === undefined ? {} : { landState }),
				...(prUrl === undefined ? {} : { prUrl }),
				...(repo === undefined ? {} : { repo }),
			},
		};
	});
}

/** Own and peer open or landing-active lanes, open lanes first then newest update first. */
export function buildLanesSection(
	ownDb: Database,
	opts: { now: number; iso: (ms: number) => string; peers?: readonly PeerInstall[] },
): { items: LaneInfo[] } {
	const entries = [
		...readInstallLanes(ownDb, opts),
		...(opts.peers ?? []).flatMap(
			(peer) =>
				withPeerDb(peer, (db) => readInstallLanes(db, { now: opts.now, iso: opts.iso, install: peer.name })) ?? [],
		),
	];
	entries.sort((a, b) => Number(b.active) - Number(a.active) || b.updatedAtMs - a.updatedAtMs);
	return { items: entries.map((entry) => entry.info) };
}
