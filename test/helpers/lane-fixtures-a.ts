import { afterEach, beforeEach } from "bun:test";
import { rmSync } from "node:fs";
import type { DiscordChannelConfig, JabbuConfig } from "../../src/config";
import { parseThreadRef } from "../../src/core/normalize";
import type { Daemon } from "../../src/daemon/daemon";
import { createLaneHostOps } from "../../src/lanes/host";
import type { LandRequest } from "../../src/lanes/land";
import { createGatedLander, type GatedLand } from "../../src/lanes/land-gate";
import type { GitRunner } from "../../src/lanes/verify";
import type { LaneRow } from "../../src/store/lane-rows";
import { CHANNEL, makeHome, type TestHome, type WaitingDiscordTransport } from "./bot-home";
import type { FakeDiscordCall } from "./discord-fake-transport";
import { type LaneHarness, type LaneHarnessExtra, laneHarness, removeRepoAndWorktrees } from "./lane-harness";
import { trackedRealTempDir } from "./tracked-temp-dir";

export const CHECK_A = 'a.txt가 있다 [check: command ["test","-f","a.txt"]]';

export type Post = Extract<FakeDiscordCall, { method: "createMessage" }>;

/**
 * Call inside a `describe`: a bot home per test plus the lists a lane test fills (repositories, scratch directories,
 * harnesses, daemons). The lists and `home` are stable objects; everything in them is closed and removed after each test.
 */
export function useLaneWorld(prefix: string) {
	const home = {} as TestHome;
	const repos: string[] = [];
	const scratch: string[] = [];
	const daemons: Daemon[] = [];
	const harnesses: LaneHarness[] = [];
	beforeEach(() => {
		Object.assign(home, makeHome(prefix));
	});
	afterEach(async () => {
		for (const h of harnesses.splice(0)) h.close();
		for (const daemon of daemons.splice(0)) await daemon.stop();
		home.remove();
		for (const repo of repos.splice(0)) removeRepoAndWorktrees(repo);
		for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
	});
	return {
		home,
		repos,
		scratch,
		daemons,
		harnesses,
		tempDir: (dirPrefix: string): string => trackedRealTempDir(scratch, dirPrefix),
		/** A lane harness over the test home; its store is closed after the test. */
		harness(extra: LaneHarnessExtra = {}): LaneHarness {
			const h = laneHarness(home.dir, extra);
			harnesses.push(h);
			return h;
		},
	};
}

export function requireLane(h: LaneHarness, name: string): LaneRow {
	const lane = h.store.getLane(name);
	if (lane === undefined) throw new Error(`no lane ${name}`);
	return lane;
}

/** The test home's config with lanes opening in the server channel `CHANNEL` (the DM has no lane channel of its own). */
export function laneConfig(home: TestHome): JabbuConfig {
	return {
		...home.config,
		channels: { discord: { ...(home.config.channels.discord as DiscordChannelConfig), laneChannelId: CHANNEL } },
	};
}

/**
 * The real landing over `git` (the lander's own defaults, push timeout included, when none is given); every worktree
 * removal is appended to `removals` (the last step of a landing).
 */
export function realLander(git?: GitRunner, removals: string[][] = []): GatedLand {
	return createGatedLander({
		...(git === undefined ? {} : { git, pushGit: git }),
		removeWorktree: (input) => {
			removals.push(["removeWorktree", input.branch]);
			return createLaneHostOps().removeWorktree(input);
		},
	});
}

/** The real landing with every call counted. */
export function countingLand(git?: GitRunner): { land: GatedLand; calls: LandRequest[] } {
	const real = realLander(git);
	const calls: LandRequest[] = [];
	return {
		calls,
		land: (request, hooks) => {
			calls.push(request);
			return real(request, hooks);
		},
	};
}

export const rootIdOf = (lane: LaneRow): string => parseThreadRef(lane.threadRef)?.threadTs ?? "";

/** Everything posted into the lane's thread except its `⏳` status message: the Outcome cards. */
export const cardPosts = (transport: WaitingDiscordTransport, lane: LaneRow): Post[] =>
	transport.posts().filter((post) => post.channelId === rootIdOf(lane) && post.id !== lane.meta.statusTs);
