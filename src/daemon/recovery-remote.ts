// Remote-lane scopes at daemon restart (r61 F5): a leaked ssh-omp scope keeps the old omp alive on the host, so a
// restarted daemon that spawns a second omp on the same `remoteSessionDir` shares the session with it. Before any
// second omp starts, the live scope is stopped; at boot every remote lane's scope is swept once, whatever its
// status — a lane closed just before the restart may still have a live scope (close flips the row first and stops
// the child later, fire-and-forget), and at boot no turn runs, so a live scope is orphaned by definition.
import type { DispatchHostConfig } from "../config-dispatch-hosts";
import { dispatchEnv, type ProcessRunner, realProcessRunner } from "../dispatch/omp";
import { laneRemoteTargetOf } from "../lanes/remote-lane-target";
import type { Logger } from "../log";
import type { Store } from "../store/db";

const SCOPE_CHECK_TIMEOUT_MS = 3_000;

/** The seams a remote-lane scope check needs: the store (lane rows carry `meta.host`/`remoteSessionDir`), the live
 * `dispatchHosts` (ssh target per host) and the ssh runner (test seam; default the real runner). */
export interface RemoteScopeDeps {
	store: Store;
	log: Logger;
	/** Live `dispatchHosts`; absent: no remote lane is checked (a boot without configured hosts). */
	remoteHosts?: () => Record<string, DispatchHostConfig> | undefined;
	/** ssh runner for the scope checks (test seam; default the real runner). */
	remoteRun?: ProcessRunner;
}

/** A remote lane's live-scope target: the host's ssh target, the systemd unit its omp runs under, and the session dir. */
export interface RemoteLaneScope {
	host: string;
	ssh: string;
	unit: string;
	remoteSessionDir: string;
}

/** The live-scope target of a lane origin: `undefined` for a local lane, a lane without remote meta, or a host that
 * is no longer configured (its scope cannot be reached, so the pre-spawn check cannot judge it either). The unit
 * and ssh target are the lane's spawn target (`laneRemoteTargetOf`): the unit is named from the lane's name and
 * origin, and a herdr host lane has no ssh-omp scope to reap. */
export function remoteLaneScopeOf(
	deps: Pick<RemoteScopeDeps, "store" | "remoteHosts">,
	originKey: string,
): RemoteLaneScope | undefined {
	const lane = deps.store.getLaneByOrigin(originKey);
	const host = lane?.meta.host;
	if (lane === undefined || host === undefined) return undefined;
	const target = laneRemoteTargetOf(lane, deps.remoteHosts?.());
	const unit = target?.systemd?.unit;
	if (target === undefined || unit === undefined) return undefined;
	return { host, ssh: target.sshTarget, unit, remoteSessionDir: target.remoteSessionDir };
}

function scopeSsh(deps: Pick<RemoteScopeDeps, "remoteRun">, scope: RemoteLaneScope, args: readonly string[]) {
	return (deps.remoteRun ?? realProcessRunner)(
		["ssh", "-o", "BatchMode=yes", "-o", `ConnectTimeout=${SCOPE_CHECK_TIMEOUT_MS / 1000}`, "--", scope.ssh, ...args],
		{ timeoutMs: SCOPE_CHECK_TIMEOUT_MS, env: dispatchEnv(process.env) },
	);
}

/** `systemctl --user show -p ActiveState <unit>` on the host: `true` when the scope is live, `false` when it is
 * not, `undefined` when the host cannot be reached or the answer cannot be read. */
async function scopeActive(
	deps: Pick<RemoteScopeDeps, "remoteRun">,
	scope: RemoteLaneScope,
): Promise<boolean | undefined> {
	try {
		const res = await scopeSsh(deps, scope, ["systemctl", "--user", "show", "-p", "ActiveState", scope.unit]);
		if (res.stdout.includes("ActiveState=active")) return true;
		if (res.code === 0) return false;
		return undefined;
	} catch {
		return undefined;
	}
}

/** `systemctl --user stop <unit>` on the host, then a re-probe: stopped only when the scope reads inactive after. */
async function stopScope(deps: Pick<RemoteScopeDeps, "remoteRun">, scope: RemoteLaneScope): Promise<boolean> {
	try {
		await scopeSsh(deps, scope, ["systemctl", "--user", "stop", scope.unit]);
	} catch {
		return false;
	}
	return (await scopeActive(deps, scope)) === false;
}

/**
 * Pre-spawn gate for a remote lane origin: a live scope on the lane's host is stopped before a second omp starts on
 * the same `remoteSessionDir`. Throws when the scope cannot be checked or stopped — the caller treats it as an open
 * failure (the turn is interrupted, no second omp starts). No-op for a local lane or an unconfigured host.
 */
export async function reapRemoteScope(deps: RemoteScopeDeps, originKey: string): Promise<void> {
	const scope = remoteLaneScopeOf(deps, originKey);
	if (scope === undefined) return;
	const active = await scopeActive(deps, scope);
	if (active === undefined) throw new Error(`원격 레인 scope를 확인할 수 없습니다: ${scope.host} ${scope.unit}`);
	if (!active) return;
	if (!(await stopScope(deps, scope)))
		throw new Error(`원격 레인 scope를 멈추지 못했습니다: ${scope.host} ${scope.unit}`);
	deps.log.info("recovery_remote_scope_reaped", { origin: originKey, host: scope.host, unit: scope.unit });
}

/**
 * Boot sweep: every lane with a remote host gets its leaked scope stopped before any new child starts. At boot
 * no turn runs, so a live scope is orphaned by definition — including on a closed lane, whose close may have
 * flipped the row before the child stop ran. A host that cannot be reached is warned and left alone —
 * its lane's pre-spawn check refuses later, when a turn actually starts.
 */
export async function sweepRemoteScopes(deps: RemoteScopeDeps): Promise<void> {
	for (const lane of deps.store.listLanes()) {
		if (lane.meta.host === undefined || lane.meta.remoteSessionDir === undefined) continue;
		const scope = remoteLaneScopeOf(deps, lane.originKey);
		if (scope === undefined) continue;
		const active = await scopeActive(deps, scope);
		if (active === undefined) {
			deps.log.warn("recovery_remote_scope_check_failed", { lane: lane.name, host: scope.host, unit: scope.unit });
			continue;
		}
		if (!active) continue;
		if (await stopScope(deps, scope)) {
			deps.log.info("recovery_remote_scope_reaped", { origin: lane.originKey, host: scope.host, unit: scope.unit });
		} else {
			deps.log.warn("recovery_remote_scope_reap_failed", { lane: lane.name, host: scope.host, unit: scope.unit });
		}
	}
}
