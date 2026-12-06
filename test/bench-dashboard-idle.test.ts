import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { parseProcStat } from "../scripts/bench/dashboard-idle";

const SCRIPT = join(resolve(import.meta.dir, ".."), "scripts", "bench", "dashboard-idle.ts");

test("AC-A1: a short run prints one JSON line whose tick fields are finite and total adds up", async () => {
	const child = Bun.spawn([process.execPath, SCRIPT, "--seconds", "1", "--warmup", "2"], {
		stdout: "pipe",
		stderr: "pipe",
	});
	// A hung run is killed, which ends the reads below; this is a bound, not a pause.
	// sleep-ok: kill bound of a hung child, not a wait for a state
	const timer = setTimeout(() => child.kill("SIGKILL"), 14_000);
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	clearTimeout(timer);
	expect(err).toBe("");
	expect(code).toBe(0);
	const lines = out.trim().split("\n");
	expect(lines).toHaveLength(1);
	const result = JSON.parse(lines[0] as string) as Record<string, number>;
	for (const field of ["selfTicks", "childTicks", "totalTicks", "rssMb"]) {
		expect(Number.isFinite(result[field])).toBe(true);
	}
	expect(result.totalTicks).toBe((result.selfTicks as number) + (result.childTicks as number));
}, 15_000);

test("/proc stat: own and waited-for-children ticks are read after the name field, which may hold spaces and brackets", () => {
	const stat = "42 (bun (dash) x) S 1 2 3 4 5 6 7 8 9 10 111 22 33 4 20 0 1 0 100 1 2";
	expect(parseProcStat(stat)).toEqual({ self: 133, children: 37 });
});
