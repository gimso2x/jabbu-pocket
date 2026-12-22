import { readFileSync } from "node:fs";

/**
 * Resolves when `ready()` holds, checked between event-loop hops; throws `never happened within <ms>ms: <what>` when it
 * never does. `ms` is a failure deadline (default under Bun's 5s test timeout), never a wait for time to pass. It is a
 * time, not a hop count: 2000 hops take about 2ms, less than a killed process takes to leave `/proc` on a busy host.
 */
export async function until(ready: () => boolean, what: string, ms = 4_000): Promise<void> {
	const end = performance.now() + ms;
	while (!ready()) {
		if (performance.now() > end) throw new Error(`never happened within ${ms}ms: ${what}`);
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	}
}

/** Whether a process with this pid exists (signal 0). A zombie still counts as alive. */
export function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Linux: whether the pid exists and is not a zombie (`/proc/<pid>/stat` state is not `Z`). */
export function aliveNotZombie(pid: number): boolean {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
	} catch {
		return false;
	}
}

/** Best-effort SIGKILL for test `finally` cleanup: ignores ESRCH when the process exited between check and kill. */
export function killIfAlive(pid: number | undefined): void {
	if (pid === undefined || pid <= 0) return;
	try {
		process.kill(pid, "SIGKILL");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
	}
}
