import { describe, expect, test } from "bun:test";
import { runBounded } from "./helpers/bounded-child";

/** A grandchild that inherits the piped stdout and outlives its parent: the pipe never reaches EOF on its own. */
const GRANDCHILD = 'Bun.spawn(["sleep","10"],{stdout:"inherit"}); await new Promise(()=>{})';

describe("runBounded", () => {
	test("a quick child still returns its output with timedOut false", async () => {
		const result = await runBounded('console.log("hi"); console.error("err");');
		expect(result).toEqual({ stdout: "hi\n", stderr: "err\n", timedOut: false });
	});

	test("a grandchild holding the pipes does not hang past the limit", async () => {
		const started = Date.now();
		const result = await runBounded(GRANDCHILD, 200);
		expect(result.timedOut).toBe(true);
		expect(Date.now() - started).toBeLessThan(5000);
	});

	test("a grandchild holding the pipes does not hang a child that already exited", async () => {
		// The middle child backgrounds the sleep and exits at once (a plain Bun.spawn would wait for it).
		const started = Date.now();
		const result = await runBounded('Bun.spawn(["sh","-c","sleep 10 &"],{stdout:"inherit"});');
		expect(result.timedOut).toBe(false);
		expect(Date.now() - started).toBeLessThan(5000);
	});
});
