import { describe, expect, spyOn, test } from "bun:test";
import type { DashboardSnapshot } from "../src/dashboard/snapshot";
import {
	createStampedSnapshotCache,
	SNAPSHOT_MAX_AGE_MS,
	SNAPSHOT_STALE_MAX_MS,
	SNAPSHOT_STILL_STALE_MAX_MS,
	SNAPSHOT_TTL_MS,
} from "../src/dashboard/snapshot-cache";
import { within } from "./helpers/within";

const snap = (name: string) => ({ generatedAt: name }) as unknown as DashboardSnapshot;

function make(options: { fail?: () => boolean; hang?: () => Promise<void> } = {}) {
	// `step` moves the clock a little at every reading of it, to tell two readings apart; 0 keeps it still.
	const clock = { t: 100_000, step: 0 };
	const state = { stamp: "a", builds: 0 };
	const errors: unknown[] = [];
	const read = createStampedSnapshotCache(
		async () => {
			state.builds += 1;
			await options.hang?.();
			if (options.fail?.() === true) throw new Error("build broke");
			return snap(String(state.builds));
		},
		() => {
			const t = clock.t;
			clock.t += clock.step;
			return t;
		},
		() => state.stamp,
		50,
		(error) => errors.push(error),
	);
	const get = async () => (await within(read(), 2_000, "a read")).generatedAt;
	return { clock, state, errors, read, get };
}

describe("stale-first stamped snapshot cache", () => {
	test("the first read waits for the build; later reads inside the TTL share it", async () => {
		const { clock, state, get } = make();
		expect(await get()).toBe("1");
		clock.t += SNAPSHOT_TTL_MS - 1;
		expect(await get()).toBe("1");
		expect(state.builds).toBe(1);
	});

	test("after the TTL a changed home is answered with the old snapshot at once and rebuilt once in the background", async () => {
		const { clock, state, read, get } = make();
		await get();
		state.stamp = "b";
		clock.t += SNAPSHOT_TTL_MS;
		// Three polls before the background build gets to run: all get the old value, none starts a second build.
		expect(await Promise.all([get(), get(), get()])).toEqual(["1", "1", "1"]);
		await read.idle();
		expect(state.builds).toBe(2);
		expect(await get()).toBe("2");
		expect(state.builds).toBe(2);
	});

	test("a poll every 15 s on a changing home never waits for a build and sees a snapshot at most one poll old", async () => {
		const { clock, state, read, get } = make();
		await get();
		const seen: string[] = [];
		for (let poll = 0; poll < 6; poll++) {
			state.stamp = `s${poll}`;
			clock.t += 15_000;
			seen.push(await get());
			await read.idle();
		}
		// Each poll gets the build that the previous poll started; one build per poll.
		expect(seen).toEqual(["1", "2", "3", "4", "5", "6"]);
		expect(state.builds).toBe(7);
	});

	test("a still home is refreshed at the max age in the background, and the old snapshot answers meanwhile", async () => {
		const { clock, state, read, get } = make();
		await get();
		clock.t += SNAPSHOT_MAX_AGE_MS - 1_000;
		expect(await get()).toBe("1");
		await read.idle();
		expect(state.builds).toBe(1);
		clock.t += 1_000;
		expect(await get()).toBe("1");
		await read.idle();
		expect(state.builds).toBe(2);
		expect(await get()).toBe("2");
	});

	test("a snapshot of a changed home older than the stale max is not answered: the read waits for a new build", async () => {
		const { clock, state, get } = make();
		await get();
		state.stamp = "b";
		clock.t += SNAPSHOT_STALE_MAX_MS - 1;
		expect(await get()).toBe("1");
		clock.t += 1;
		expect(await get()).toBe("2");
		expect(state.builds).toBe(2);
	});

	test("an unchanged home is answered from its old snapshot past the stale max, up to the still-home max", async () => {
		const { clock, state, read, get } = make();
		await get();
		clock.t += SNAPSHOT_STALE_MAX_MS;
		expect(await get()).toBe("1");
		clock.t += SNAPSHOT_STILL_STALE_MAX_MS - SNAPSHOT_STALE_MAX_MS;
		expect(await get()).toBe("2");
		await read.idle();
		expect(state.builds).toBe(2);
		// A clock that went back is treated the same way.
		clock.t -= 1_000_000;
		expect(await get()).toBe("3");
	});

	test("a failed background build is reported, the last good snapshot keeps being served, and a later build recovers", async () => {
		let broken = false;
		const { clock, state, errors, read, get } = make({ fail: () => broken });
		await get();
		broken = true;
		state.stamp = "b";
		clock.t += SNAPSHOT_TTL_MS;
		expect(await get()).toBe("1");
		await read.idle();
		expect(errors).toHaveLength(1);
		expect((errors[0] as Error).message).toBe("build broke");
		clock.t += 15_000;
		expect(await get()).toBe("1");
		await read.idle();
		broken = false;
		state.stamp = "c";
		clock.t += 4_000;
		expect(await get()).toBe("1");
		await read.idle();
		expect(await get()).toBe(String(state.builds));
		expect(state.builds).toBeGreaterThan(1);
	});

	test("when background builds keep failing the read fails once the last good snapshot is past the stale max", async () => {
		let broken = false;
		const { clock, state, read, get } = make({ fail: () => broken });
		await get();
		broken = true;
		state.stamp = "b";
		clock.t += 15_000;
		expect(await get()).toBe("1");
		await read.idle();
		clock.t += SNAPSHOT_STALE_MAX_MS;
		await expect(within(read(), 2_000, "the failing read")).rejects.toThrow("build broke");
	});

	test("a hung background build is not started twice and does not hold the polls", async () => {
		const release = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		let hang = false;
		const { clock, state, read, get } = make({
			hang: () => {
				if (!hang) return Promise.resolve();
				started.resolve();
				return release.promise;
			},
		});
		await get();
		hang = true;
		state.stamp = "b";
		clock.t += SNAPSHOT_TTL_MS;
		expect(await get()).toBe("1");
		await within(started.promise, 2_000, "the background build to start");
		clock.t += 15_000;
		expect(await get()).toBe("1");
		expect(state.builds).toBe(2);
		release.resolve();
		await read.idle();
		expect(await get()).toBe("2");
	});

	test("a changed home is answered from its old snapshot at 29.9 s and waits for a new build at 30.1 s; an unchanged home is answered at 30.1 s", async () => {
		const early = make();
		await early.get();
		early.state.stamp = "b";
		early.clock.t += 29_900;
		expect(await early.get()).toBe("1");
		const late = make();
		await late.get();
		late.state.stamp = "b";
		late.clock.t += 30_100;
		expect(await late.get()).toBe("2");
		const still = make();
		await still.get();
		still.clock.t += 30_100;
		expect(await still.get()).toBe("1");
		await still.read.idle();
		expect(still.state.builds).toBe(1);
	});

	test("a build shared by the background refresh and a waiting read is adopted once: the age of the snapshot stays that of its first adoption", async () => {
		const release = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		let hang = false;
		const { clock, state, read, get } = make({
			hang: () => {
				if (!hang) return Promise.resolve();
				started.resolve();
				return release.promise;
			},
		});
		await get();
		hang = true;
		state.stamp = "b";
		clock.t += SNAPSHOT_TTL_MS;
		expect(await get()).toBe("1");
		await within(started.promise, 2_000, "the background build to start");
		// Past the stale max of the changed home, the read waits and joins the build the refresh is running.
		clock.t += SNAPSHOT_STALE_MAX_MS;
		const waiting = get();
		// Every reading of the clock from now on moves it by 100 ms. The first reading is the inner cache stamping its
		// build, the second the adoption of the snapshot; a third (a second adoption) would show as a later age.
		const builtAt = clock.t;
		clock.step = 100;
		release.resolve();
		expect(await waiting).toBe("2");
		await read.idle();
		clock.step = 0;
		state.stamp = "c";
		clock.t = builtAt + 100 + SNAPSHOT_STALE_MAX_MS;
		expect(await get()).toBe("3");
	});

	test("the background rebuild starts after a delay on a timer that does not keep the process alive", async () => {
		const timers: { ms: unknown; timer: unknown }[] = [];
		const real = globalThis.setTimeout;
		const spy = spyOn(globalThis, "setTimeout").mockImplementation(((
			fn: () => void,
			ms?: number,
			...rest: unknown[]
		) => {
			const timer = (real as (...args: unknown[]) => unknown)(fn, ms, ...rest);
			timers.push({ ms, timer });
			return timer;
		}) as unknown as typeof setTimeout);
		try {
			const { clock, state, read, get } = make();
			await get();
			state.stamp = "b";
			clock.t += SNAPSHOT_TTL_MS;
			expect(await get()).toBe("1");
			// The answer is out before the rebuild has begun.
			expect(state.builds).toBe(1);
			const refresh = timers.filter((entry) => entry.ms === 20);
			expect(refresh).toHaveLength(1);
			expect(refresh.map((entry) => (entry.timer as { hasRef: () => boolean }).hasRef())).toEqual([false]);
			await read.idle();
			expect(state.builds).toBe(2);
		} finally {
			spy.mockRestore();
		}
	});
});
