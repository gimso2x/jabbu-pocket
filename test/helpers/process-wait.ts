import { readFileSync } from "node:fs";

/** Yields to the event loop up to `hops` times until `ready()`; throws `never happened: <what>` when it never is. */
export async function until(ready: () => boolean, what: string, hops = 2000): Promise<void> {
	for (let hop = 0; hop < hops; hop += 1) {
		if (ready()) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	}
	throw new Error(`never happened: ${what}`);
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
