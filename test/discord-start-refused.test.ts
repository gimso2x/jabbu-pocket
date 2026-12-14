import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_START_REFUSED, messageContentIntentError, startRefusedForGood } from "../src/discord/app-check";

/** The chain the daemon's start throws: `Daemon.start` wraps the adapter's error, which wraps the gateway's. */
const wrapped = (inner: unknown): Error =>
	new Error("every chat adapter failed to start: discord: …", {
		cause: new Error("discord gateway did not come up: …", { cause: inner }),
	});

test("a start the gateway refused for good (4014 intents) behind the daemon's two wrappers counts as refused for good", () => {
	expect(startRefusedForGood(wrapped(messageContentIntentError(0)))).toBe(true);
});

test("D8 a 4014 close is refused for good, so the daemon exits 78 and the unit refuses to restart on it", () => {
	const refused = messageContentIntentError(0);
	expect(refused?.code).toBe(4014);
	expect(startRefusedForGood(wrapped(refused))).toBe(true);
	// The daemon's exit status for that start (src/daemon/run.ts) and the unit directive that keeps systemd from looping.
	expect(EXIT_START_REFUSED).toBe(78);
	const unit = readFileSync(join(import.meta.dir, "..", "packaging", "jabbu.service"), "utf8");
	expect(unit).toContain(`RestartPreventExitStatus=${EXIT_START_REFUSED}`);
});

test("a start that failed for any other reason (network, timeout) is not refused for good: systemd may retry it", () => {
	expect(startRefusedForGood(wrapped(new Error("fetch failed: ECONNRESET")))).toBe(false);
	expect(startRefusedForGood(wrapped(undefined))).toBe(false);
	expect(startRefusedForGood("discord gateway closed 4014")).toBe(false);
});
