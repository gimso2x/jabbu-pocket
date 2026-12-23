import { describe, expect, test } from "bun:test";
import { LaneCapError } from "../src/lanes/manager-constants";
import { CHANNEL } from "./helpers/bot-home";
import { makeRepo } from "./helpers/git-fixtures";
import { useLaneWorld } from "./helpers/lane-fixtures-a";
import { within } from "./helpers/within";

describe("the lane cap counts each start once", () => {
	const { harness, repos } = useLaneWorld("jabbu-lane-cap-home-");

	/** One open lane, and a start of "first" held after its registry row exists: `release` lets it go on. */
	async function heldStart(cap: number) {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let held = false;
		const h = harness({
			maxLanes: () => cap,
			// Asked for the first prompt's list of lanes on the same repository, right after the row is written.
			repoMatches: async () => {
				if (!held && h.store.countOpenLanes() === 2) {
					held = true;
					entered.resolve();
					await gate.promise;
				}
				return false;
			},
		});
		const start = (title: string) => h.manager.start({ title, cwd: makeRepo(repos), channel: CHANNEL });
		await start("earlier");
		const first = start("first");
		await within(entered.promise, 10_000, "the first start's row");
		return { h, first, start, release: gate.resolve };
	}

	test("a start whose row exists already leaves the last place free, and no more", async () => {
		const { h, first, start, release } = await heldStart(3);
		expect((await start("second")).title).toBe("second");
		expect(await start("third").catch((error: unknown) => error)).toBeInstanceOf(LaneCapError);
		release();
		await first;
		await h.settle();
		expect(h.store.countOpenLanes()).toBe(3);
		expect(await start("fourth").catch((error: unknown) => error)).toBeInstanceOf(LaneCapError);
	});

	test("a start that fails before its row gives its place back once", async () => {
		const h = harness({ maxLanes: () => 1 });
		const post = h.transport.createMessage.bind(h.transport);
		h.transport.createMessage = () => Promise.reject(new Error("no post"));
		const failed = await h.manager
			.start({ title: "broken", cwd: makeRepo(repos), channel: CHANNEL })
			.catch((error: unknown) => error);
		expect(failed).toBeInstanceOf(Error);
		expect(failed).not.toBeInstanceOf(LaneCapError);
		h.transport.createMessage = post;
		const next = (title: string) => h.manager.start({ title, cwd: makeRepo(repos), channel: CHANNEL });
		expect((await next("good")).title).toBe("good");
		expect(await next("over").catch((error: unknown) => error)).toBeInstanceOf(LaneCapError);
		await h.settle();
	});
});
