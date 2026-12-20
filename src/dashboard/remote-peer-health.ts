import { dispatchEnv, realProcessRunner, remoteShellQuote } from "../dispatch/omp";
import type { ProcessRunner } from "../omp/process-runner-types";
import { SWEEP_STALLED_MS } from "../ops/gate-thresholds";
import { type Section, section } from "../ops/section";
import { redactThenClip } from "../redact";
import { type PeerHealthInfo, readBotHealth } from "./peer-health";
import type { PeerInstall } from "./peers";

/** A `dashboard.peerHomes` entry with a mandatory ssh target: the only peers a remote probe accepts. */
export type RemotePeerRef = { name: string; home: string; ssh: string };

/** One ssh round trip per remote peer; sqlite and ps stay well inside it. */
export const REMOTE_PEER_PROBE_TIMEOUT_MS = 8_000;
/** A remote peer's health is re-probed after this long; polls in between share the last answer. */
export const REMOTE_PEER_PROBE_TTL_MS = 20_000;
const ERROR_CHARS = 120;

interface RemotePeerRunResult {
	code: number;
	stdout: string;
	stderr?: string;
	timedOut: boolean;
}

/** Local `STARTED_AT_TOLERANCE_MS` (5s) plus 1s: `ps -o etimes=` and `date +%s` are second-precision, so a computed
 * process start can read up to a second later than the real one. */
const REMOTE_LOCK_STARTED_AT_TOLERANCE_MS = 6_000;

/**
 * Single-shot remote bash script reading one peer home: the daemon lock (pid alive and started no later than the
 * lock's `startedAt` plus tolerance), the sweep heartbeat stamp, the 24h turn outcomes and open alerts out of
 * `jabbu.db` (read-only sqlite), and this home's omp RPC session count (only sessions whose `--session-dir` sits
 * under this home). A `~`/`~/` home expands against the remote `$HOME`, like the capacity probe. Every answer is
 * one `TAG value` line; the dashboard side parses them (`parseRemotePeerProbeOutput`).
 */
export function buildRemotePeerProbeScript(homeDir: string, sinceMs: number): string {
	const h = remoteShellQuote(homeDir);
	return [
		`H=${h}`,
		`case "$H" in ""|"~") H="$HOME" ;; "~/"*) H="$HOME/\${H#'~/'}" ;; esac`,
		`SINCE=${String(Math.max(0, Math.floor(sinceMs)))}`,
		"LOCK=0",
		'if [ -f "$H/jabbu.lock" ]; then',
		"  PID=$(grep -o '\"pid\"[[:space:]]*:[[:space:]]*[0-9]*' \"$H/jabbu.lock\" 2>/dev/null | grep -o '[0-9]*' | head -n1)",
		"  STARTED=$(grep -o '\"startedAt\"[[:space:]]*:[[:space:]]*[0-9]*' \"$H/jabbu.lock\" 2>/dev/null | grep -o '[0-9]*' | head -n1)",
		'  if [ -n "$PID" ] && ps -p "$PID" >/dev/null 2>&1; then',
		"    LOCK=1",
		'    if [ -n "$STARTED" ]; then',
		"      ETIMES=$(ps -o etimes= -p \"$PID\" 2>/dev/null | tr -d '[:space:]')",
		"      NOWS=$(date +%s 2>/dev/null || echo 0)",
		`      if [ "$ETIMES" -eq "$ETIMES" ] 2>/dev/null && [ $(( (NOWS - ETIMES) * 1000 )) -gt $(( STARTED + ${REMOTE_LOCK_STARTED_AT_TOLERANCE_MS} )) ]; then LOCK=0; fi`,
		"    fi",
		"  fi",
		"fi",
		"printf 'LOCK %s\\n' \"$LOCK\"",
		'if [ -f "$H/sweep-heartbeat" ]; then printf \'HB %s\\n\' "$(cat "$H/sweep-heartbeat" 2>/dev/null)"; else printf \'HB -\\n\'; fi',
		'DB="$H/jabbu.db"',
		'if [ -f "$DB" ]; then',
		"  if command -v sqlite3 >/dev/null 2>&1; then",
		"    ROW=$(cd \"$H\" && sqlite3 -separator \",\" \"file:jabbu.db?mode=ro\" \"SELECT COALESCE(SUM(CASE WHEN state='answered' THEN 1 ELSE 0 END),0),COALESCE(SUM(CASE WHEN state IN ('pending','sending','dispatched','uncertain') THEN 1 ELSE 0 END),0),COALESCE(SUM(CASE WHEN state='failed_notified' THEN 1 ELSE 0 END),0) FROM inbound WHERE COALESCE(last_event_at, dispatched_at, created_at) >= $SINCE; SELECT COUNT(*) FROM alert_incidents WHERE status='alerted';\" 2>/dev/null | tr \"\\n\" \" \")",
		"    if [ -n \"$ROW\" ]; then printf 'DB %s\\n' \"$ROW\"; else printf 'DB ERR\\n'; fi",
		"  else printf 'DB NOSQL\\n'; fi",
		"else printf 'DB NOFILE\\n'; fi",
		'SESSIONS=$(ps -eo args= 2>/dev/null | awk -v H="$H" \'{n=split($0,t," "); o=0; m=0; d=""; s=0; for(i=1;i<=n;i++){a=t[i]; sub(/.*\\//,"",a); if(a=="omp")o=1; if(t[i]=="--mode"&&(t[i+1]=="rpc"||t[i+1]=="rpc-ui"))m=1; if(!s&&t[i]=="--session-dir"){d=t[i+1]; s=1} else if(!s&&substr(t[i],1,14)=="--session-dir="){d=substr(t[i],15); s=1}} if(o&&m&&d!=""&&(d==H||substr(d,1,length(H)+1)==(H"/")))c++} END{print c+0}\')',
		"printf 'SESSIONS %s\\n' \"$SESSIONS\"",
	].join("\n");
}

/** Parses one peer probe's `TAG value` lines into a `PeerHealthInfo`; unparsable or missing answers stay absent. */
export function parseRemotePeerProbeOutput(name: string, ssh: string, stdout: string, now: number): PeerHealthInfo {
	let lock = false;
	let beatTs: number | undefined;
	let discord: PeerHealthInfo["discord"];
	let draining: boolean | undefined;
	let turns24h: PeerHealthInfo["turns24h"];
	let openAlerts = 0;
	let dbError: string | undefined;
	let sessions: number | undefined;

	for (const line of stdout.split("\n")) {
		const tag = line.slice(0, line.indexOf(" ") > 0 ? line.indexOf(" ") : undefined);
		const rest = tag === undefined || line.length <= tag.length + 1 ? "" : line.slice(tag.length + 1).trim();
		if (tag === "LOCK") lock = rest === "1";
		else if (tag === "HB" && rest !== "" && rest !== "-") {
			const fields = new Map<string, string>();
			for (const part of rest.split(/\s+/)) {
				const eq = part.indexOf("=");
				if (eq > 0) fields.set(part.slice(0, eq), part.slice(eq + 1));
			}
			const ts = new Date(fields.get("ts") ?? Number.NaN);
			if (!Number.isNaN(ts.getTime())) {
				beatTs = ts.getTime();
				const state = fields.get("discord");
				if (state === "up" || state === "down" || state === "connecting") {
					discord = state === "connecting" ? "down" : state;
				}
				if (fields.get("draining") === "1") draining = true;
			}
		} else if (tag === "DB") {
			const values = rest.split(/\s+|,/).filter((v) => v !== "");
			// `answered,open,failed alerts` (the two statements' rows joined on one line) or a failure marker.
			const [answered, open, failed, alerts] = values;
			if (
				answered !== undefined &&
				open !== undefined &&
				failed !== undefined &&
				alerts !== undefined &&
				[answered, open, failed, alerts].every((v) => /^\d+$/.test(v))
			) {
				turns24h = { answered: Number(answered), open: Number(open), failed: Number(failed) };
				openAlerts = Number(alerts);
			} else if (values[0] === "ERR") dbError = "jabbu.db를 읽지 못함";
			else if (values[0] === "NOSQL") dbError = "sqlite3가 없음";
		} else if (tag === "SESSIONS") {
			const count = Number.parseInt(rest, 10);
			if (Number.isInteger(count) && count >= 0) sessions = count;
		}
	}

	const heartbeatAgeMs = beatTs === undefined ? undefined : now - beatTs;
	const fresh = heartbeatAgeMs !== undefined && heartbeatAgeMs >= 0 && heartbeatAgeMs <= SWEEP_STALLED_MS;
	const error = dbError === undefined ? undefined : dbError;
	return {
		name,
		host: ssh,
		running: lock || fresh,
		...(heartbeatAgeMs === undefined ? {} : { heartbeatAgeMs }),
		...(discord === undefined ? {} : { discord }),
		...(draining === undefined ? {} : { draining }),
		...(turns24h === undefined ? {} : { turns24h }),
		...(sessions === undefined ? {} : { sessions }),
		openAlerts,
		...(error === undefined ? {} : { error }),
	};
}

function failedPeerHealth(name: string, ssh: string, error: string): PeerHealthInfo {
	return { name, host: ssh, running: false, openAlerts: 0, error: redactThenClip(error, ERROR_CHARS) };
}

/** The stale-or-missing answer of one remote peer kept in the cache (per ssh target and home). */
type CacheEntry = { at: number; health: PeerHealthInfo };

/**
 * TTL + inflight-deduped cache of remote peer probes: the snapshot rebuilds more often than a remote ssh round trip
 * should run, so polls within the TTL share one answer. `clear()` empties it (tests, `reload`).
 */
export function createRemotePeerHealthCache() {
	const cached = new Map<string, CacheEntry>();
	const inflight = new Map<string, Promise<PeerHealthInfo>>();

	async function probePeer(
		peer: RemotePeerRef,
		opts: { timeoutMs?: number; ttlMs?: number; run?: ProcessRunner; now?: () => number } = {},
	): Promise<PeerHealthInfo> {
		const ttlMs = opts.ttlMs ?? REMOTE_PEER_PROBE_TTL_MS;
		const now = opts.now ?? Date.now;
		const key = `${peer.ssh}\0${peer.home}`;
		const at = now();
		const known = cached.get(key);
		if (known !== undefined && at >= known.at && at - known.at < ttlMs) return known.health;
		const pending = inflight.get(key);
		if (pending !== undefined) return pending;
		const run = opts.run ?? realProcessRunner;
		const timeoutMs = opts.timeoutMs ?? REMOTE_PEER_PROBE_TIMEOUT_MS;
		const connectSec = Math.max(1, Math.ceil(timeoutMs / 1000));
		const argv = [
			"ssh",
			"-o",
			"BatchMode=yes",
			"-o",
			`ConnectTimeout=${connectSec}`,
			"--",
			peer.ssh,
			"bash",
			"-lc",
			remoteShellQuote(buildRemotePeerProbeScript(peer.home, at - 24 * 3_600_000)),
		];
		const flight = (async (): Promise<PeerHealthInfo> => {
			try {
				const res = (await run(argv, { timeoutMs, env: dispatchEnv(process.env) })) as RemotePeerRunResult;
				if (res.timedOut) return failedPeerHealth(peer.name, peer.ssh, "timed out");
				if (res.code !== 0) {
					const msg = redactThenClip(res.stderr?.trim() || res.stdout.trim() || `exit ${res.code}`, ERROR_CHARS);
					return failedPeerHealth(peer.name, peer.ssh, msg);
				}
				return parseRemotePeerProbeOutput(peer.name, peer.ssh, res.stdout, now());
			} catch (error) {
				return failedPeerHealth(
					peer.name,
					peer.ssh,
					redactThenClip(error instanceof Error ? error.message : String(error), ERROR_CHARS),
				);
			} finally {
				inflight.delete(key);
			}
		})();
		inflight.set(key, flight);
		const health = await flight;
		cached.set(key, { at: now(), health });
		return health;
	}

	return {
		probePeer,
		/** Every remote peer, in parallel; each answer cached per ssh target and home. */
		async probeAll(
			peers: ReadonlyArray<RemotePeerRef>,
			opts: { timeoutMs?: number; ttlMs?: number; run?: ProcessRunner; now?: () => number } = {},
		): Promise<PeerHealthInfo[]> {
			return Promise.all(peers.map((peer) => probePeer(peer, opts)));
		},
		clear(): void {
			cached.clear();
			inflight.clear();
		},
	};
}

/** The snapshot's shared cache: one probe per remote peer per TTL, wherever the snapshot rebuilds. */
const defaultRemotePeerHealth = createRemotePeerHealthCache();

/** Merges every remote peer's cached ssh probe into the peer health list. */
export function probeRemotePeerHealth(
	peers: ReadonlyArray<RemotePeerRef>,
	opts: { timeoutMs?: number; ttlMs?: number; run?: ProcessRunner; now?: () => number } = {},
): Promise<PeerHealthInfo[]> {
	return defaultRemotePeerHealth.probeAll(peers, opts);
}

/** Test seam: forget every cached remote peer answer. */
export function clearRemotePeerHealthCache(): void {
	defaultRemotePeerHealth.clear();
}

/** Starts the remote peer probes now, so the snapshot build overlaps them with the daemon IPC. The later
 * {@link mergedPeerHealthSection} call reuses the in-flight (or cached) answer through the shared probe cache,
 * so this promise is intentionally not awaited here. Never rejects (a failed probe is failed health). */
export function startRemotePeerHealth(
	peers: readonly PeerInstall[],
	opts: { run: ProcessRunner; now: () => number },
): Promise<PeerHealthInfo[]> {
	return probeRemotePeerHealth(
		peers.filter((peer): peer is PeerInstall & { ssh: string } => peer.ssh !== undefined),
		opts,
	);
}

/** Assembles the peerHealth section: this bot and its local peers read from this host's filesystem, then remote peers
 * probed over ssh. Returns `undefined` when there is nothing to show — no per-bot session counts and no reachable
 * remote peer answers. */
export async function mergedPeerHealthSection(
	bot: { homeDir: string; primary: string; timezone: string },
	peers: readonly PeerInstall[],
	sessions: ReadonlyMap<string, number>,
	now: number,
	run: ProcessRunner,
): Promise<Section<{ items: PeerHealthInfo[] }> | undefined> {
	const remotePeers = peers.filter((peer): peer is PeerInstall & { ssh: string } => peer.ssh !== undefined);
	const remoteProbe =
		remotePeers.length === 0
			? undefined
			: await section(() => probeRemotePeerHealth(remotePeers, { run, now: () => now }).then((items) => ({ items })));
	const remoteHealth = remoteProbe === undefined || !remoteProbe.ok ? [] : remoteProbe.items;
	if (sessions.size === 0 && remoteHealth.length === 0) return undefined;
	return section(() => ({
		items: [
			...readBotHealth(
				bot.homeDir,
				bot.primary,
				peers.filter((peer) => peer.ssh === undefined),
				now,
				bot.timezone,
				sessions,
			),
			...remoteHealth,
		],
	}));
}
