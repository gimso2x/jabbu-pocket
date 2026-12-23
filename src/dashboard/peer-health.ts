import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { cutCodePointSafe } from "../channel/text";
import { holderAlive } from "../lock";
import type { Gate, GateState, GatesOptions } from "../ops/gates";
import { readSweepHeartbeat } from "../ops/heartbeat";
import { HeartbeatObserver, judgeSweepHeartbeat } from "../ops/heartbeat-clock";
import type { Section } from "../ops/section";
import { cleanError } from "../ops/section-cache";
import { redact } from "../redact";
import {
	type HostSessionInstallCount,
	type HostSessionsInfo,
	type InstallHome,
	ompRpcSessionsByHome,
	type ProcCmdlineReader,
} from "../turn/host-sessions";
import type { PeerInstall } from "./peers";
import { readDb } from "./read-db";
import { maskText } from "./trace-transcript";

const TURN_WINDOW_MS = 24 * 3_600_000;
const ERROR_CHARS = 160;
const ACCOUNT_CHARS = 40;
const defaultPeerHeartbeats = new HeartbeatObserver();

/** Read-only status summary of one peer install (`dashboard.peerHomes`). */
export interface PeerHealthInfo {
	name: string;
	/** The peer's host (`ssh` target) when it lives off-host; absent for a same-host peer. */
	host?: string;
	running: boolean;
	heartbeatAgeMs?: number;
	discord?: "up" | "down";
	draining?: boolean;
	turns24h?: { answered: number; open: number; failed: number };
	/** This install's running omp RPC sessions (`세션 N개`); absent when the snapshot did not aggregate per-bot counts. */
	sessions?: number;
	openAlerts: number;
	/** Approvals this install is still waiting on (pending and not past their deadline); absent when unreadable, never 0 for that. */
	pendingApprovals?: number;
	agyAccount?: { current: string; blockedCount: number };
	error?: string;
}

/** One alerted incident read from the primary or a peer install's `jabbu.db`. */
export interface AlertInfo {
	install?: string;
	scope: string;
	signature: string;
	count: number;
	lastAt: string;
	incidentId: number;
	firstAt: string;
	status: string;
	/** `gate:<name>` rows only: that gate in this snapshot's `gates`; `unknown` when gates failed or lack it. */
	gateState?: GateState | "unknown";
}

function lockAlive(homeDir: string): boolean {
	try {
		const raw = JSON.parse(readFileSync(join(homeDir, "jabbu.lock"), "utf8")) as unknown;
		if (typeof raw !== "object" || raw === null) return false;
		const { pid, bootId, startedAt } = raw as { pid?: unknown; bootId?: unknown; startedAt?: unknown };
		if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
		// A reused pid started after the lock was written, so it is not the holder (same check as the daemon lock).
		const recordedStartedAt = typeof startedAt === "number" && Number.isFinite(startedAt) ? startedAt : undefined;
		return holderAlive(pid, typeof bootId === "string" ? bootId : undefined, undefined, undefined, recordedStartedAt);
	} catch {
		return false;
	}
}

function expandHomePath(raw: string): string | undefined {
	if (raw.includes("secrets")) return undefined;
	if (raw === "~") return homedir();
	if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
	return raw.startsWith("/") ? raw : undefined;
}

function readAgyAccount(homeDir: string, now: number): PeerHealthInfo["agyAccount"] {
	try {
		const cfg = JSON.parse(readFileSync(join(homeDir, "config.json"), "utf8")) as unknown;
		if (typeof cfg !== "object" || cfg === null) return undefined;
		const stateRaw = (cfg as { agyAccounts?: { statePath?: unknown } }).agyAccounts?.statePath;
		if (typeof stateRaw !== "string" || stateRaw.trim() === "") return undefined;
		const resolved = expandHomePath(stateRaw.trim());
		if (resolved === undefined || !existsSync(resolved)) return undefined;
		const state = JSON.parse(readFileSync(resolved, "utf8")) as unknown;
		if (typeof state !== "object" || state === null) return undefined;
		const { current, blocked } = state as { current?: unknown; blocked?: unknown };
		if (typeof current !== "string" || current.trim() === "") return undefined;
		let blockedCount = 0;
		if (typeof blocked === "object" && blocked !== null && !Array.isArray(blocked)) {
			for (const until of Object.values(blocked)) {
				if (typeof until === "number" && Number.isFinite(until) && until > now) blockedCount += 1;
			}
		}
		return { current: redact(current.trim()).slice(0, ACCOUNT_CHARS), blockedCount };
	} catch {
		return undefined;
	}
}

function safeCount(db: Database, sql: string, ...params: Array<string | number>): number {
	try {
		const row = db.query(sql).get(...params) as { n?: number | null } | null;
		return Number(row?.n ?? 0);
	} catch {
		return 0;
	}
}

/** Expired rows stay `pending` while their daemon is down, so the deadline is part of the count. */
function readPendingApprovals(db: Database, now: number): number | undefined {
	try {
		const row = db
			.query("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending' AND expires_at > ?")
			.get(now) as { n: number };
		return Number(row.n);
	} catch {
		// database predates the approvals table: unknown, not zero
		return undefined;
	}
}

/** Collects read-only health, 24h turn outcomes, open alert and pending approval counts, and active AGY quota slot per peer install. Remote
 * peers (with `ssh`) never reach the local filesystem here; the snapshot probes them through `remote-peer-health.ts`. */
export function readPeerHealth(
	peers: readonly PeerInstall[],
	now: number,
	observer: HeartbeatObserver = defaultPeerHeartbeats,
	monoNow?: number,
	/** Bot-name → omp RPC session count from `withInstallSessions`; when given, each item gains `sessions`. */
	sessions?: ReadonlyMap<string, number>,
): PeerHealthInfo[] {
	const since = now - TURN_WINDOW_MS;
	return peers.map((peer) => {
		const beat = readSweepHeartbeat(peer.home);
		// The raw age, unclamped: a future-dated stamp reads negative, and a negative age is not alive without clock proof.
		const heartbeatAgeMs = beat === undefined ? undefined : now - beat.ts.getTime();
		const verdict = judgeSweepHeartbeat(peer.home, beat, now, { observer, monoNow, futureToleranceMs: 0 });
		const running = lockAlive(peer.home) || verdict.status === "fresh";
		const agyAccount = readAgyAccount(peer.home, now);
		// A reconnecting gateway is still down as far as the dashboard is concerned.
		const discord =
			beat?.discord === undefined ? undefined : beat.discord.state === "connecting" ? "down" : beat.discord.state;
		const dbPath = join(peer.home, "jabbu.db");
		let turns24h: PeerHealthInfo["turns24h"];
		let openAlerts = 0;
		let pendingApprovals: number | undefined;
		let error = peer.configError ? cutCodePointSafe(maskText(peer.configError), ERROR_CHARS) : undefined;
		if (existsSync(dbPath)) {
			try {
				const db = readDb(dbPath);
				try {
					const row = db
						.query(
							`SELECT
								COALESCE(SUM(CASE WHEN state = 'answered' THEN 1 ELSE 0 END), 0) AS answered,
								COALESCE(SUM(CASE WHEN state IN ('pending','sending','dispatched','uncertain') THEN 1 ELSE 0 END), 0) AS open,
								COALESCE(SUM(CASE WHEN state = 'failed_notified' THEN 1 ELSE 0 END), 0) AS failed
							 FROM inbound WHERE COALESCE(last_event_at, dispatched_at, created_at) >= ?`,
						)
						.get(since) as { answered: number; open: number; failed: number } | null;
					if (row !== null) {
						turns24h = { answered: Number(row.answered), open: Number(row.open), failed: Number(row.failed) };
					}
				} catch {
					// database predates inbound table
				}
				openAlerts = safeCount(db, "SELECT COUNT(*) AS n FROM alert_incidents WHERE status = 'alerted'");
				pendingApprovals = readPendingApprovals(db, now);
			} catch (err) {
				const msg = cleanError(maskText(err instanceof Error ? err.message : String(err)), ERROR_CHARS);
				error = error === undefined ? msg : cutCodePointSafe(`${error}; ${msg}`, ERROR_CHARS);
			}
		} else {
			error = error === undefined ? "jabbu.db가 없음" : error;
		}
		return {
			name: peer.name,
			running,
			...(heartbeatAgeMs === undefined ? {} : { heartbeatAgeMs }),
			...(discord === undefined ? {} : { discord }),
			...(beat?.draining === undefined ? {} : { draining: beat.draining }),
			...(turns24h === undefined ? {} : { turns24h }),
			...(sessions === undefined ? {} : { sessions: sessions.get(peer.name) ?? 0 }),
			openAlerts,
			...(pendingApprovals === undefined ? {} : { pendingApprovals }),
			...(agyAccount === undefined ? {} : { agyAccount }),
			...(error === undefined ? {} : { error }),
		};
	});
}

/**
 * Reads this bot and every peer install as one equal list: a synthetic primary entry (`workspaceDir` unused by
 * {@link readPeerHealth}) joins the peers, so both come out with the same shape and labels.
 */
export function readBotHealth(
	homeDir: string,
	primaryName: string,
	peers: readonly PeerInstall[],
	now: number,
	timezone: string,
	sessions?: ReadonlyMap<string, number>,
): PeerHealthInfo[] {
	return readPeerHealth(
		[{ name: primaryName, home: homeDir, workspaceDir: "", timezone }, ...peers],
		now,
		undefined,
		undefined,
		sessions,
	);
}

/**
 * Aggregates per-bot omp RPC session counts once peer installs exist: the primary bot's home and each peer home feed
 * `ompRpcSessionsByHome`, the daemon section gains `hostSessions.byInstall`, and the bot-name map feeds
 * `readPeerHealth`. Without peers the daemon passes through untouched and the map is empty.
 */
export function withInstallSessions<T extends { hostSessions?: HostSessionsInfo }>(
	daemon: Section<T>,
	homeDir: string,
	primaryName: string,
	peers: readonly PeerInstall[],
	list?: ProcCmdlineReader,
): { daemon: Section<T>; peerSessions: Map<string, number> } {
	const peerSessions = new Map<string, number>();
	if (peers.length === 0) return { daemon, peerSessions };
	const installs: InstallHome[] = [
		{ name: primaryName, home: homeDir },
		...peers.filter((peer) => peer.ssh === undefined).map((peer) => ({ name: peer.name, home: peer.home })),
	];
	const byInstall: HostSessionInstallCount[] = ompRpcSessionsByHome(installs, list);
	if (daemon.ok && daemon.hostSessions !== undefined) {
		daemon.hostSessions = { ...daemon.hostSessions, byInstall };
	}
	for (const { name, count } of byInstall) peerSessions.set(name, count);
	return { daemon, peerSessions };
}

/** Reads `alerted` incidents from a single install's `jabbu.db`, resolving `gate:` states lazily. */
export function readInstallAlerts(
	db: Database,
	iso: (ms: number) => string,
	getGates: () => readonly Gate[] | undefined,
	install?: string,
): AlertInfo[] {
	const rows = db
		.query(
			"SELECT incident_id, scope, signature, status, count, first_at, last_at FROM alert_incidents WHERE status = 'alerted' ORDER BY last_at DESC",
		)
		.all() as Array<{
		incident_id: number;
		scope: string;
		signature: string;
		status: string;
		count: number;
		first_at: number;
		last_at: number;
	}>;
	let gates: readonly Gate[] | undefined;
	let loaded = false;
	return rows.map((r) => {
		let gateState: GateState | "unknown" | undefined;
		if (r.scope.startsWith("gate:")) {
			if (!loaded) {
				loaded = true;
				gates = getGates();
			}
			const name = r.scope.slice(5);
			gateState = gates?.find((g) => g.name === name)?.state ?? "unknown";
		}
		return {
			...(install === undefined ? {} : { install }),
			scope: r.scope,
			signature: maskText(r.signature),
			count: r.count,
			lastAt: iso(r.last_at),
			incidentId: r.incident_id,
			firstAt: iso(r.first_at),
			status: r.status,
			...(gateState === undefined ? {} : { gateState }),
		};
	});
}

/** Reads `alerted` incidents from each peer install's `jabbu.db`, resolving `gate:` states against that peer's home. */
export function readPeerAlerts(
	peers: readonly PeerInstall[],
	now: number,
	iso: (ms: number) => string,
	collect: (options: GatesOptions) => Gate[],
): AlertInfo[] {
	const out: AlertInfo[] = [];
	for (const peer of peers) {
		// A remote peer's jabbu.db is not on this host's filesystem; its alerts arrive through the ssh peer view.
		if (peer.ssh !== undefined) continue;
		const dbPath = join(peer.home, "jabbu.db");
		if (!existsSync(dbPath)) continue;
		try {
			const db = readDb(dbPath);
			out.push(
				...readInstallAlerts(
					db,
					iso,
					() => {
						try {
							return collect({ homeDir: peer.home, now });
						} catch {
							return [];
						}
					},
					peer.name,
				),
			);
		} catch {
			// missing table or unreadable peer db: never fail the primary alerts section
		}
	}
	return out;
}
