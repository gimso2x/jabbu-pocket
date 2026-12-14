import { expect, test } from "bun:test";
import { messageContentIntentError, startRefusedForGood } from "../src/discord/app-check";

/** The chain the daemon's start throws: `Daemon.start` wraps the adapter's error, which wraps the gateway's. */
const wrapped = (inner: unknown): Error =>
	new Error("every chat adapter failed to start: discord: …", {
		cause: new Error("discord gateway did not come up: …", { cause: inner }),
	});

test("a start the gateway refused for good (4014 intents) behind the daemon's two wrappers counts as refused for good", () => {
	expect(startRefusedForGood(wrapped(messageContentIntentError(0)))).toBe(true);
});

test("a start that failed for any other reason (network, timeout) is not refused for good: systemd may retry it", () => {
	expect(startRefusedForGood(wrapped(new Error("fetch failed: ECONNRESET")))).toBe(false);
	expect(startRefusedForGood(wrapped(undefined))).toBe(false);
	expect(startRefusedForGood("discord gateway closed 4014")).toBe(false);
});
