/** Rejects when `promise` has not settled within `ms`, so a hung wait fails the test instead of timing out the run. */
export function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	const deadline = Promise.withResolvers<never>();
	// sleep-ok: bound of the wait, never waited for
	const timer = setTimeout(() => deadline.reject(new Error(`timeout after ${ms}ms waiting for ${what}`)), ms);
	return Promise.race([promise, deadline.promise]).finally(() => clearTimeout(timer));
}
