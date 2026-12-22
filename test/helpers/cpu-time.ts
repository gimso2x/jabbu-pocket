/**
 * CPU milliseconds this thread has used so far: `cpuNow() - started` is the cost of the synchronous code in between.
 * A complexity budget on `performance.now()` also counts the time other processes held the core, so a linear scan fails
 * on a busy runner. Never for code that awaits, sleeps or waits for a child process: that time costs no CPU.
 */
export function cpuNow(): number {
	const { user, system } = process.threadCpuUsage();
	return (user + system) / 1000;
}
