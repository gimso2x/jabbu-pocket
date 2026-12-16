import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realProcessRunner } from "../src/dispatch/process-runner";

setDefaultTimeout(30_000);

/**
 * A child that traps SIGTERM, logs it, and either exits (cooperative) or keeps running (ignores it): the runner
 * must send SIGTERM first on a timeout, and SIGKILL only after the grace.
 */
const TRAP_SCRIPT = (log: string, exitOnTerm: boolean): string => `import { appendFileSync } from "node:fs";
process.on("SIGTERM", () => {
	appendFileSync(${JSON.stringify(log)}, "TERM\\n");
	${exitOnTerm ? "process.exit(0);" : ""}
});
// sleep-ok: the child's keep-alive, not a test sleep — without a live timer the child exits at once and there is nothing to SIGTERM.
setTimeout(() => {}, 30_000);
`;

describe("realProcessRunner two-wave kill (r73 F4)", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	test("a timeout sends SIGTERM first and SIGKILL only after the grace", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-term-grace-"));
		dirs.push(dir);
		const log = join(dir, "signals.log");
		const script = join(dir, "trap.mjs");
		writeFileSync(script, TRAP_SCRIPT(log, false));
		writeFileSync(log, "");
		const started = Date.now();
		const result = await realProcessRunner([process.execPath, script], { cwd: dir, timeoutMs: 200, termGraceMs: 200 });
		const elapsed = Date.now() - started;
		expect(result.timedOut).toBe(true);
		expect(result.code).toBeNull();
		// The child ignored SIGTERM, so the run only ends on the SIGKILL wave: the elapsed time is timeout + grace.
		expect(readFileSync(log, "utf8")).toContain("TERM");
		expect(elapsed).toBeGreaterThanOrEqual(350);
		expect(elapsed).toBeLessThan(10_000);
	});

	test("a child that exits on SIGTERM ends the run without waiting for SIGKILL", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-term-exit-"));
		dirs.push(dir);
		const log = join(dir, "signals.log");
		const script = join(dir, "trap.mjs");
		writeFileSync(script, TRAP_SCRIPT(log, true));
		writeFileSync(log, "");
		const started = Date.now();
		const result = await realProcessRunner([process.execPath, script], { cwd: dir, timeoutMs: 200 });
		const elapsed = Date.now() - started;
		expect(result.timedOut).toBe(true);
		expect(result.code).toBe(0);
		expect(readFileSync(log, "utf8")).toContain("TERM");
		expect(elapsed).toBeLessThan(3_000);
	});
});
