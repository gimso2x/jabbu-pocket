import type { DispatchHostConfig, DispatchPoolConfig } from "../config-dispatch-hosts";
import type { ProcessRunner } from "../omp/process-runner-types";
import { defaultHostHealthCache } from "../ops/host-health";
import type { PoolNodeInfo } from "./pool-nodes";

/**
 * Attaches the light host check (`health`) to every reachable `ssh-omp` node. Hosts the capacity probe could not
 * reach are skipped (one ssh per host per refresh), herdr nodes carry none; the checks run one after another and
 * come from the TTL cache (`dispatchPool.healthTtlMs`, default 10 minutes), so an idle daemon sends nothing.
 */
export async function withPoolHealth(
	entries: ReadonlyArray<readonly [string, DispatchHostConfig]>,
	nodes: PoolNodeInfo[],
	pool: DispatchPoolConfig | undefined,
	run: ProcessRunner,
	now: () => number,
): Promise<PoolNodeInfo[]> {
	const checked = entries.filter(
		([host, entry]) => entry.runtime === "ssh-omp" && nodes.some((n) => n.host === host && n.reachable),
	);
	const results = await defaultHostHealthCache.readMany(checked, {
		run,
		now,
		...(pool?.healthTtlMs === undefined ? {} : { ttlMs: pool.healthTtlMs }),
	});
	return nodes.map((node) => {
		const h = results.get(node.host);
		return h === undefined
			? node
			: { ...node, health: { checkedAt: h.checkedAt, ok: h.ok, problems: h.problems, ompVersion: h.ompVersion } };
	});
}
