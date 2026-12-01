import { expect, test } from "bun:test";
import { within } from "./helpers/within";

test("within rejects a promise that never settles after the limit", async () => {
	const never = new Promise<never>(() => {});
	await expect(within(never, 20, "x")).rejects.toThrow("timeout after 20ms waiting for x");
});

test("within returns the value when the promise settles before the limit", async () => {
	expect(await within(Promise.resolve("ok"), 1000, "x")).toBe("ok");
});
