import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnProcessGroup } from "../src/omp/rpc-client";

/** A bounded hop-by-hop wait (one macrotask per hop, no fixed delay) until `ready` holds. */
async function until(ready: () => boolean, what: string, hops = 2000): Promise<void> {
	for (let hop = 0; hop < hops; hop += 1) {
		if (ready()) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	}
	throw new Error(`never happened: ${what}`);
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

test("spawnProcessGroup signal() kills a descendant spawned between the SIGTERM and SIGKILL waves", async () => {
	const root = mkdtempSync(join(tmpdir(), "jabbu-spawn-group-"));
	const readyFile = join(root, "ready");
	const pidFile = join(root, "sleeper.pid");
	const script = join(root, "trap.sh");
	// On SIGTERM the leader spawns a setsid sleeper that records its pid and keeps running: the trap returns and
	// the leader goes on waiting, so the sleeper is still the leader's child (by ppid) when the SIGKILL wave
	// re-reads the tree. A leader that exited in its trap would reparent the sleeper to init, where no tree read
	// from the leader can see it — that orphan is out of scope for this fix. The ready file proves the trap is
	// installed before the first signal: a SIGTERM before that would kill the leader with its default disposition.
	writeFileSync(
		script,
		[
			"#!/bin/sh",
			`READYFILE="${readyFile}"`,
			`PIDFILE="${pidFile}"`,
			`trap 'setsid sleep 30 & echo $! > "$PIDFILE"' TERM`,
			`echo started > "$READYFILE"`,
			"while true; do sleep 1; done",
			"",
		].join("\n"),
	);
	let sleeper: number | undefined;
	try {
		const child = spawnProcessGroup(["/bin/sh", script], {
			cwd: root,
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
		});
		await until(() => existsSync(readyFile), "the leader is ready");
		child.signal("SIGTERM");
		await until(() => existsSync(pidFile), "the setsid sleeper pid");
		sleeper = Number(readFileSync(pidFile, "utf8").trim());
		expect(Number.isInteger(sleeper) && sleeper > 0).toBe(true);
		child.signal("SIGKILL");
		await child.exited.catch(() => null);
		await until(() => !alive(sleeper as number), "the between-waves sleeper dies with the child");
	} finally {
		if (sleeper !== undefined && alive(sleeper)) process.kill(sleeper, "SIGKILL");
		rmSync(root, { recursive: true, force: true });
	}
}, 30_000);
