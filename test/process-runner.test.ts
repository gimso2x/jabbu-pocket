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

describe("process runner exit grace", () => {
	const sh = (script: string) => ["sh", "-c", script];
	const grace = { timeoutMs: 20_000, exitGraceMs: 100 };

	test("a background grandchild holding stdout does not turn exit 0 into a timeout", async () => {
		const started = Date.now();
		const result = await realProcessRunner(sh("echo out; echo err >&2; (sleep 3 &) ; exit 0"), grace);
		expect(result).toMatchObject({ timedOut: false, code: 0, stdout: "out\n", stderr: "err\n" });
		expect(Date.now() - started).toBeLessThan(2_500);
	});

	test("an incomplete multibyte tail is flushed into stdout and stderr when the grace settles the run", async () => {
		// "€" is E2 82 AC; the child writes only its first two bytes, so the decoder holds them until `end()`.
		const script = "printf 'a\\342\\202'; printf 'b\\342\\202' >&2; (sleep 3 &) ; exit 0";
		expect(await realProcessRunner(sh(script), grace)).toMatchObject({ code: 0, stdout: "a\uFFFD", stderr: "b\uFFFD" });
	});

	test("a normal exit settles on close without waiting for the grace", async () => {
		const started = Date.now();
		const result = await realProcessRunner(sh("printf hi; exit 3"), { timeoutMs: 20_000, exitGraceMs: 15_000 });
		expect(result).toMatchObject({ code: 3, stdout: "hi", timedOut: false });
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	test("a child ended by an external signal keeps code null", async () => {
		const result = await realProcessRunner(sh("(sleep 3 &) ; kill -KILL $$"), grace);
		expect(result).toMatchObject({ timedOut: false, code: null });
	});
});

describe("process runner head-tail stdout mode", () => {
	const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

	test("keeps both ends with a newline-delimited marker when output crosses stdoutCap across chunks", async () => {
		const code =
			'(async()=>{const w=(s)=>new Promise(r=>process.stdout.write(s,r));await w("HEAD-LINE\\n"+"a".repeat(80)+"\\n");await w("b".repeat(80)+"\\nTAIL-VERDICT");})()';
		const result = await realProcessRunner([process.execPath, "-e", code], {
			timeoutMs: 20_000,
			stdoutCap: 100,
			stdoutMode: "head-tail",
		});
		expect(result.code).toBe(0);
		expect(result.truncated).toBe(true);
		expect(result.stdout.length).toBeLessThanOrEqual(100);
		expect(result.stdout.startsWith("HEAD-LINE\n")).toBe(true);
		expect(result.stdout).toMatch(/\n…\[truncated \d+ chars\]…\n/);
		expect(result.stdout.endsWith("\nTAIL-VERDICT")).toBe(true);
	});

	test("never leaves lone surrogates at head or tail cut boundaries and preserves truncated=true", async () => {
		const code = 'process.stdout.write("😀".repeat(60))';
		const result = await realProcessRunner([process.execPath, "-e", code], {
			timeoutMs: 20_000,
			stdoutCap: 99,
			stdoutMode: "head-tail",
		});
		expect(result.truncated).toBe(true);
		expect(result.stdout.length).toBeLessThanOrEqual(99);
		expect(LONE.test(result.stdout)).toBe(false);
		expect(result.stdout.startsWith("😀")).toBe(true);
		expect(result.stdout.endsWith("😀")).toBe(true);
	});

	test("returns exact output without truncated flag when output fits within stdoutCap", async () => {
		const result = await realProcessRunner([process.execPath, "-e", 'process.stdout.write("x".repeat(100))'], {
			timeoutMs: 20_000,
			stdoutCap: 100,
			stdoutMode: "head-tail",
		});
		expect(result.truncated).toBeUndefined();
		expect(result.stdout).toBe("x".repeat(100));
	});

	test("default head mode keeps only the prefix when stdoutMode is omitted", async () => {
		const result = await realProcessRunner(
			[process.execPath, "-e", 'process.stdout.write("HEAD"+"x".repeat(120)+"TAIL")'],
			{ timeoutMs: 20_000, stdoutCap: 80 },
		);
		expect(result.truncated).toBe(true);
		expect(result.stdout.startsWith("HEAD")).toBe(true);
		expect(result.stdout).not.toContain("TAIL");
		expect(result.stdout.length).toBe(80);
	});
});
