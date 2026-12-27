import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { attempt, errorMessage } from "../attempt";
import { cutCodePointSafe } from "../channel/text";
import { holderAlive } from "../lock";
import { defined, num, rec, str } from "../omp/type-guards";
import type { Gate, GateState, GatesOptions } from "../ops/gates";
import { readSweepHeartbeat } from "../ops/heartbeat";
import { HeartbeatObserver, judgeSweepHeartbeat } from "../ops/heartbeat-clock";
import type { Section } from "../ops/section";
import { cleanError } from "../ops/section-cache";
import { readAgyStatePath } from "../ops/usage-limits-agy";
import { redact } from "../redact";
import {
	type HostSessionInstallCount,
	type HostSessionsInfo,
	type InstallHome,
	ompRpcSessionsByHome,
	type ProcCmdlineReader,
} from "../turn/host-sessions";
import type { PeerInstall } from "./peers";
import { peerDb } from "./read-db";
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

const readJson = (path: string): Record<string, unknown> => rec(JSON.parse(readFileSync(path, "utf8")));
const none = (): undefined => undefined;

/** Whether the process the daemon lock names still runs; throws when there is no readable lock. */
function lockAlive(homeDir: string): boolean {
	const { pid, bootId, startedAt } = readJson(join(homeDir, "jabbu.lock"));
	if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
	// A reused pid started after the lock was written, so it is not the holder (same check as the daemon lock).
	return holderAlive(pid, str(bootId), undefined, undefined, num(startedAt));
}

function expandHomePath(raw: string): string | undefined {
	if (raw.includes("secrets")) return undefined;
	const path = raw.replace(/^~(?=\/|$)/, homedir());
	return path.startsWith("/") ? path : undefined;
}

function readAgyAccount(homeDir: string, now: number): PeerHealthInfo["agyAccount"] {
	const path = expandHomePath(readAgyStatePath(homeDir) ?? "");
	if (path === undefined || !existsSync(path)) return undefined;
	const { current, blocked } = readJson(path);
	const name = str(current)?.trim();
	if (!name) return undefined;
	const until = Array.isArray(blocked) ? [] : Object.values(rec(blocked));
	return {
		current: redact(name).slice(0, ACCOUNT_CHARS),
		blockedCount: until.filter((at) => (num(at) ?? 0) > now).length,
	};
}

const count = (db: Database, sql: string, ...params: number[]): number =>
	Number(db.query<{ n: number }, number[]>(sql).get(...params)?.n ?? 0);

const TURNS_SQL = `SELECT
	COALESCE(SUM(state = 'answered'), 0) AS answered,
	COALESCE(SUM(state IN ('pending','sending','dispatched','uncertain')), 0) AS open,
	COALESCE(SUM(state = 'failed_notified'), 0) AS failed
	FROM inbound WHERE COALESCE(last_event_at, dispatched_at, created_at) >= ?`;

/** The ledger's share of a health entry; a table an older database lacks leaves its field out (alerts: 0). */
function ledgerHealth(db: Database, now: number): Pick<PeerHealthInfo, "turns24h" | "openAlerts" | "pendingApprovals"> {
	const turns = db.query.bind(db)<{ answered: number; open: number; failed: number }, [number]>;
	return {
		turns24h: attempt(() => turns(TURNS_SQL).get(now - TURN_WINDOW_MS) ?? undefined, none),
		openAlerts: attempt(
			() => count(db, "SELECT COUNT(*) AS n FROM alert_incidents WHERE status = 'alerted'"),
			() => 0,
		),
		// Expired rows stay `pending` while their daemon is down, so the deadline is part of the count.
		// A database that predates the approvals table: unknown, not zero.
		pendingApprovals: attempt(
			() => count(db, "SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending' AND expires_at > ?", now),
			none,
		),
	};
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
	return peers.map((peer) => {
		const beat = readSweepHeartbeat(peer.home);
		const verdict = judgeSweepHeartbeat(peer.home, beat, now, { observer, monoNow, futureToleranceMs: 0 });
		const problems = peer.configError ? [cutCodePointSafe(maskText(peer.configError), ERROR_CHARS)] : [];
		const ledger = attempt(
			() => {
				const db = peerDb({ home: peer.home });
				if (db !== undefined) return ledgerHealth(db, now);
				if (problems.length === 0) problems.push("jabbu.db가 없음");
				return undefined;
			},
			(error) => {
				problems.push(cleanError(maskText(errorMessage(error)), ERROR_CHARS));
			},
		);
		return defined<PeerHealthInfo>({
			name: peer.name,
			running:
				attempt(
					() => lockAlive(peer.home),
					() => false,
				) || verdict.status === "fresh",
			// The raw age, unclamped: a future-dated stamp reads negative, and a negative age is not alive without clock proof.
			heartbeatAgeMs: beat === undefined ? undefined : now - beat.ts.getTime(),
			discord: discordOf(beat?.discord?.state),
			draining: beat?.draining,
			turns24h: ledger?.turns24h,
			sessions: sessions === undefined ? undefined : (sessions.get(peer.name) ?? 0),
			openAlerts: ledger?.openAlerts ?? 0,
			pendingApprovals: ledger?.pendingApprovals,
			agyAccount: attempt(() => readAgyAccount(peer.home, now), none),
			error: problems.length === 0 ? undefined : cutCodePointSafe(problems.join("; "), ERROR_CHARS),
		});
	});
}

/** A reconnecting gateway is still down as far as the dashboard is concerned. */
export const discordOf = (state: string | undefined): PeerHealthInfo["discord"] =>
	state === "up" ? "up" : state === "down" || state === "connecting" ? "down" : undefined;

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
	const alerted = db
		.query<
			{ id: number; scope: string; signature: string; status: string; count: number; first: number; last: number },
			[]
		>(
			"SELECT incident_id AS id, scope, signature, status, count, first_at AS first, last_at AS last FROM alert_incidents WHERE status = 'alerted' ORDER BY last_at DESC",
		)
		.all();
	const gates = alerted.some(({ scope }) => scope.startsWith("gate:")) ? getGates() : undefined;
	return alerted.map(({ id, scope, signature, status, count: times, first, last }) =>
		defined<AlertInfo>({
			install,
			scope,
			signature: maskText(signature),
			count: times,
			lastAt: iso(last),
			incidentId: id,
			firstAt: iso(first),
			status,
			gateState: scope.startsWith("gate:")
				? (gates?.find((gate) => gate.name === scope.slice(5))?.state ?? "unknown")
				: undefined,
		}),
	);
}

/** Reads `alerted` incidents from each peer install's `jabbu.db`, resolving `gate:` states against that peer's home. */
export function readPeerAlerts(
	peers: readonly PeerInstall[],
	now: number,
	iso: (ms: number) => string,
	collect: (options: GatesOptions) => Gate[],
): AlertInfo[] {
	const gatesOf = (homeDir: string) => () =>
		attempt(
			() => collect({ homeDir, now }),
			() => [],
		);
	return peers.flatMap((peer) =>
		attempt(
			() => {
				const db = peerDb(peer);
				return db === undefined ? [] : readInstallAlerts(db, iso, gatesOf(peer.home), peer.name);
			},
			// missing table or unreadable peer db: never fail the primary alerts section
			() => [],
		),
	);
}
