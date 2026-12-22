import { expect, test } from "bun:test";
import { until } from "./helpers/process-wait";

test("until is bounded by time, not by event-loop hops: a condition 20,000 hops away is still awaited", async () => {
	let checks = 0;
	await until(() => ++checks > 20_000, "the 20,000th check");
	expect(checks).toBe(20_001);
});

test("until names what never happened once its deadline passed", async () => {
	await expect(until(() => false, "the impossible", 1)).rejects.toThrow("never happened within 1ms: the impossible");
});
