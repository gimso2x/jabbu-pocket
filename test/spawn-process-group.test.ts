import { test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnProcessGroup } from "../src/omp/rpc-child";
import { alive, until } from "./helpers/process-wait";

/** The pid the trap wrote, `0` while the file is still empty or half written (never a pid to signal). */
const sleeperPid = (file: string): number => {
	const pid = Number(readFileSync(file, "utf8").trim());
	return Number.isInteger(pid) && pid > 0 ? pid : 0;
};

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
		// The shell creates the file (`>`) before `echo` writes the pid: an empty read is `Number("") === 0`, and
		// `process.kill(0, …)` in the cleanup below would signal this test runner's own process group.
		await until(() => existsSync(pidFile) && sleeperPid(pidFile) > 0, "the setsid sleeper pid");
		sleeper = sleeperPid(pidFile);
		child.signal("SIGKILL");
		await child.exited.catch(() => null);
		await until(() => !alive(sleeper as number), "the between-waves sleeper dies with the child");
	} finally {
		if (sleeper !== undefined && sleeper > 0 && alive(sleeper)) process.kill(sleeper, "SIGKILL");
		rmSync(root, { recursive: true, force: true });
	}
}, 30_000);
