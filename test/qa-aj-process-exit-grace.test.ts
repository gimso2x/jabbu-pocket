import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { realProcessRunner } from "../src/dispatch/process-runner";

setDefaultTimeout(30_000);

const sh = (script: string) => ["sh", "-c", script];

describe("process runner exit grace", () => {
	test("a background grandchild holding stdout does not turn exit 0 into a timeout", async () => {
		const started = Date.now();
		const result = await realProcessRunner(sh("echo out; echo err >&2; (sleep 3 &) ; exit 0"), {
			timeoutMs: 20_000,
			exitGraceMs: 100,
		});
		expect(result.timedOut).toBe(false);
		expect(result.code).toBe(0);
		expect(result.stdout).toBe("out\n");
		expect(result.stderr).toBe("err\n");
		expect(Date.now() - started).toBeLessThan(2_500);
	});

	test("an incomplete multibyte tail is flushed into stdout and stderr when the grace settles the run", async () => {
		// "€" is E2 82 AC; the child writes only its first two bytes, so the decoder holds them until `end()`.
		const result = await realProcessRunner(sh("printf 'a\\342\\202'; printf 'b\\342\\202' >&2; (sleep 3 &) ; exit 0"), {
			timeoutMs: 20_000,
			exitGraceMs: 100,
		});
		expect(result.code).toBe(0);
		expect(result.stdout).toBe("a\uFFFD");
		expect(result.stderr).toBe("b\uFFFD");
	});

	test("a normal exit settles on close without waiting for the grace", async () => {
		const started = Date.now();
		const result = await realProcessRunner(sh("printf hi; exit 3"), { timeoutMs: 20_000, exitGraceMs: 15_000 });
		expect(result).toMatchObject({ code: 3, stdout: "hi", timedOut: false });
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	test("a child ended by an external signal keeps code null", async () => {
		const result = await realProcessRunner(sh("(sleep 3 &) ; kill -KILL $$"), { timeoutMs: 20_000, exitGraceMs: 100 });
		expect(result.timedOut).toBe(false);
		expect(result.code).toBeNull();
	});
});
