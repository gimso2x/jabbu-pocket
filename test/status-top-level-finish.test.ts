import { expect, test } from "bun:test";
import { type StatusPlatform, type StatusTarget, StatusTracker } from "../src/channel/status";

/** A platform that records every reaction call; none is rate limited. */
function harness(): { tracker: StatusTracker; calls: string[] } {
	const calls: string[] = [];
	const platform: StatusPlatform = {
		create: async () => {},
		edit: async () => false,
		remove: async () => false,
		removeEyes: async (target: StatusTarget) => {
			calls.push(`-eyes ${target.channelId}/${target.messageId}`);
			return false;
		},
		addMark: async (target: StatusTarget, mark: string) => {
			calls.push(`+${mark} ${target.channelId}/${target.messageId}`);
			return false;
		},
	};
	return { tracker: new StatusTracker({ platform, clock: { now: () => 0 }, intervalMs: 15_000 }), calls };
}

test("an untracked top-level turn (a channel slash command) finishes without a reaction on the `-` placeholder", async () => {
	const { tracker, calls } = harness();
	await tracker.finish("C1:-", "discord/ch/C1", "done");
	expect(calls).toEqual([]);
	expect(tracker.tracks("C1:-", "discord/ch/C1")).toBe(false);
});

test("an untracked thread turn (after a restart) still swaps the reaction on the thread root", async () => {
	const { tracker, calls } = harness();
	await tracker.finish("C1:111", "discord/ch/C1/t/111", "done");
	expect(calls).toEqual(["-eyes C1/111", "+white_check_mark C1/111"]);
});
