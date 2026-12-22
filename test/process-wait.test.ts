import { expect, spyOn, test } from "bun:test";
import { until } from "./helpers/process-wait";

test("until gives up by the clock, not by a number of event-loop hops", async () => {
	let now = 0;
	let checks = 0;
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	try {
		const never = (): boolean => {
			checks += 1;
			now += 10;
			return false;
		};
		await expect(until(never, "the impossible", 50)).rejects.toThrow("never happened within 50ms: the impossible");
	} finally {
		clock.mockRestore();
	}
	// The 5th check lands on the deadline itself, the 6th is past it.
	expect(checks).toBe(6);
});
