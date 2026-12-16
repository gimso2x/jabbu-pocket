export interface BoundedResult {
	stdout: string;
	stderr: string;
	timedOut: boolean;
}

/** How long the pipe drains may lag behind the child's exit before the helper gives up on their contents. */
const DRAIN_GRACE_MS = 2_000;

/**
 * Runs `bun -e <code>` and kills it after `limitMs`, so a test of code that used to block forever (a read of a FIFO)
 * fails with `timedOut` instead of hanging the suite. The pipe drains are bounded too: a grandchild that inherited
 * the pipes keeps them open past the kill, so after the child exits the drains race a short grace period instead of
 * awaiting EOF forever (`drainGraceMs`, default 2 s).
 */
export async function runBounded(
	code: string,
	limitMs = 20_000,
	drainGraceMs = DRAIN_GRACE_MS,
): Promise<BoundedResult> {
	const proc = Bun.spawn(["bun", "-e", code], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, FORCE_COLOR: "0", CLICOLOR: "0", CLICOLOR_FORCE: "0" },
	});
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		proc.kill("SIGKILL");
	}, limitMs);
	const drains = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	await proc.exited;
	clearTimeout(timer);
	let graceTimer: Timer | undefined;
	const grace = new Promise<[string, string]>((resolve) => {
		graceTimer = setTimeout(() => resolve(["", ""]), drainGraceMs);
	});
	const [stdout, stderr] = await Promise.race([drains, grace]);
	clearTimeout(graceTimer);
	return { stdout, stderr, timedOut };
}
