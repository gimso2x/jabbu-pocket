import { describe, expect, test } from "bun:test";
import type { LandLane, LandResult } from "../src/lanes/land";
import { moveCardPointer } from "../src/lanes/proof-card-guard";
import { defaultGit } from "../src/lanes/verify";
import type { WaitingDiscordTransport } from "./helpers/bot-home";
import { commitIn, git } from "./helpers/git-fixtures";
import { cardPosts, realLander, requireLane } from "./helpers/lane-fixtures-a";
import type { LaneHarness, LaneHarnessExtra } from "./helpers/lane-harness";
import { useLandWorld } from "./helpers/lane-land-world";
import { usePrLandWorld } from "./helpers/lane-pr-land-world";
import { within } from "./helpers/within";

// The Outcome card of a closed lane against what happens to the lane while the card is being posted or redrawn.

const WAIT_MS = 10_000;

/** The first call of `method` that `match` accepts waits before it reaches the transport, until `release`. */
function holdCall(
	transport: WaitingDiscordTransport,
	method: "createMessage" | "editMessage",
	match: (content: string) => boolean,
) {
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const real = transport[method].bind(transport) as (args: { content?: string }) => Promise<never>;
	let held = false;
	Object.assign(transport, {
		[method]: async (args: { content?: string }) => {
			if (!held && match(args.content ?? "")) {
				held = true;
				entered.resolve();
				await released.promise;
			}
			return real(args);
		},
	});
	return { entered: () => within(entered.promise, WAIT_MS, `the ${method}`), release: () => released.resolve() };
}

describe("an Outcome card posted while the lane moves on", () => {
	const { harness, repoWithOrigin, startLandLane, closedLane, tick, shownNow, mergeId } = useLandWorld();
	const isAskCard = (content: string): boolean => content.includes("머지 대기");
	const isMerging = (content: string): boolean => content.includes("머지 중") || content.includes("머지 예약");

	/** A lane whose claim passed and whose Outcome card is held on its way up. */
	async function cardOnItsWay(extra: LaneHarnessExtra = {}) {
		const { repo } = repoWithOrigin();
		const h = harness(extra);
		const started = await startLandLane(h, repo);
		const post = holdCall(h.transport, "createMessage", isAskCard);
		commitIn(started.cwd, "a.txt");
		const claim = () =>
			h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "a.txt 추가" });
		expect(await claim()).toContain("검증 통과");
		await post.entered();
		const land = () => requireLane(h, started.name).meta.land;
		return { h, lane: requireLane(h, started.name), post, claim, land };
	}

	const isLive = (h: LaneHarness, id: string): boolean => shownNow(h.transport, id).components.includes("jabbu:lane:");
	const liveCards = (h: LaneHarness, name: string): string[] =>
		cardPosts(h.transport, requireLane(h, name))
			.map((post) => post.id ?? "")
			.filter((id) => isLive(h, id));

	test("`머지해` while the card goes up keeps its number, and `멈춰` after it asks on the same card", async () => {
		const { h, lane, post, land } = await cardOnItsWay({ laneBusy: () => true });
		await h.manager.requestLand(lane.name, "owner");
		post.release();
		await h.settle();
		const cardTs = land()?.cardTs ?? "";
		expect(cardTs).not.toBe("");
		expect(isMerging(shownNow(h.transport, cardTs).text)).toBe(true);
		expect(liveCards(h, lane.name)).toEqual([]);

		expect((await h.manager.pause(lane.name, "owner-message")).handled).toBe(true);
		await tick(h);
		expect(land()?.cardTs).toBe(cardTs);
		expect(shownNow(h.transport, cardTs).components).toContain(mergeId(lane));
		expect(liveCards(h, lane.name)).toEqual([cardTs]);
		expect(cardPosts(h.transport, lane)).toHaveLength(1);
	});

	test("`머지해` and `멈춰` both while the card goes up leave one card that asks", async () => {
		const { h, lane, post, land } = await cardOnItsWay({ laneBusy: () => true });
		await h.manager.requestLand(lane.name, "owner");
		await h.manager.pause(lane.name, "owner-message");
		post.release();
		await h.settle();
		await tick(h);
		expect(liveCards(h, lane.name)).toEqual([land()?.cardTs ?? ""]);
		expect(cardPosts(h.transport, lane)).toHaveLength(1);
	});

	test("a merge that ended before the card was up retires that card", async () => {
		const { h, lane, post, land } = await cardOnItsWay();
		await h.manager.requestLand(lane.name, "owner");
		expect(land()?.state).toBe("landed");
		const result = land()?.cardTs;
		post.release();
		await h.settle();
		expect(land()?.cardTs).toBe(result);
		expect(cardPosts(h.transport, lane)).toHaveLength(2);
		expect(liveCards(h, lane.name).filter((id) => id !== result)).toEqual([]);
	});

	for (const editFails of [false, true]) {
		test(`\`!reopen\` and a new claim of the same commit retire the card of the old claim${
			editFails ? " (its edit is tried again after a failure)" : ""
		}`, async () => {
			const { h, lane, post, claim, land } = await cardOnItsWay();
			h.manager.onOwnerMessage(requireLane(h, lane.name), "!reopen 다시 봐줘");
			expect(requireLane(h, lane.name).status).toBe("working");
			// The claim check wants a commit past the reopened one; the same commit again stands for a claim that passes it.
			h.store.patchLane(lane.name, undefined, { baseSha: lane.meta.baseSha });
			expect(await claim()).toContain("검증 통과");
			expect(requireLane(h, lane.name).meta.sha).toBe(lane.meta.sha);

			if (editFails) {
				// Only the edit that retires the old card is refused, once.
				const real = h.transport.editMessage.bind(h.transport);
				let refused = false;
				h.transport.editMessage = async (args) => {
					if (!refused && (args.content ?? "").includes("지난 카드")) {
						refused = true;
						throw new Error("edit refused");
					}
					return real(args);
				};
			}
			post.release();
			await h.settle();
			await tick(h);
			const cards = cardPosts(h.transport, lane).map((card) => card.id ?? "");
			expect(cards).toHaveLength(2);
			expect(land()?.cardTs).toBe(cards[1] ?? "");
			expect(liveCards(h, lane.name)).toEqual([cards[1] ?? ""]);
			if (editFails) expect(h.logs.some((line) => line.includes("lane_card_edit_failed"))).toBe(true);
		});
	}

	test("a late `머지 중` does not stay over the result", async () => {
		let busy = true;
		const { h, lane, post, land } = await cardOnItsWay({ laneBusy: () => busy });
		await h.manager.requestLand(lane.name, "owner");
		const merging = holdCall(h.transport, "editMessage", isMerging);
		post.release();
		await merging.entered();
		busy = false;
		await h.manager.tick();
		await h.manager.settledInBackground();
		expect(land()?.state).toBe("landed");
		merging.release();
		await h.settle();
		const shown = shownNow(h.transport, land()?.cardTs ?? "");
		expect(isMerging(shown.text)).toBe(false);
		expect(shown.text).toContain("✅");
	});

	test("a late `머지 중` does not stay over a card `멈춰` made ask again", async () => {
		const { h, lane, post, land } = await cardOnItsWay({ laneBusy: () => true });
		await h.manager.requestLand(lane.name, "owner");
		const merging = holdCall(h.transport, "editMessage", isMerging);
		post.release();
		await merging.entered();
		expect((await h.manager.pause(lane.name, "owner-message")).handled).toBe(true);
		merging.release();
		await h.settle();
		expect(shownNow(h.transport, land()?.cardTs ?? "").components).toContain(mergeId(lane));
		expect(liveCards(h, lane.name)).toHaveLength(1);
	});

	/** A landing that waits at its start until `release`, then ends as `end` says (`undefined`: the real one runs). */
	function heldLanding(end?: LandResult) {
		const entered = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const land: LandLane = async (request, hooks) => {
			entered.resolve();
			await released.promise;
			return end ?? realLander(defaultGit)(request, hooks);
		};
		return { land, entered: () => within(entered.promise, WAIT_MS, "the landing"), release: () => released.resolve() };
	}

	test("a card that went up while the landing ran is the one a landing sent back to work redraws and retires", async () => {
		const landing = heldLanding({ state: "not-ff", reason: "main이 앞서 있습니다" });
		const { h, lane, post, land } = await cardOnItsWay({ land: landing.land });
		const merge = h.manager.requestLand(lane.name, "owner");
		await landing.entered();
		post.release();
		await h.settle();
		const cardTs = land()?.cardTs ?? "";
		expect(isMerging(shownNow(h.transport, cardTs).text)).toBe(true);
		landing.release();
		await merge;
		expect(requireLane(h, lane.name).meta.guard?.retiredCardTs).toContain(cardTs);
		expect(isMerging(shownNow(h.transport, cardTs).text)).toBe(false);
		await h.settle();
		expect(liveCards(h, lane.name).filter((id) => id !== land()?.cardTs)).toEqual([]);
	});

	test("a late `머지 중` of a merge asked for again does not stay over the result", async () => {
		const landing = heldLanding();
		const { h, lane } = await closedLane({ land: landing.land });
		const merge = h.manager.requestLand(lane.name, "owner");
		await landing.entered();
		expect((await h.manager.pause(lane.name, "owner-message")).handled).toBe(true);
		const merging = holdCall(h.transport, "editMessage", isMerging);
		const again = h.manager.requestLand(lane.name, "owner");
		await merging.entered();
		landing.release();
		await merge;
		merging.release();
		await again;
		await h.settle();
		const { land } = requireLane(h, lane.name).meta;
		expect(land?.state).toBe("landed");
		expect(shownNow(h.transport, land?.cardTs ?? "").text).toContain("✅");
	});

	test("merged outside: the card that asked is retired by the result card", async () => {
		const { h, lane, repo } = await closedLane();
		const asked = requireLane(h, lane.name).meta.land?.cardTs ?? "";
		expect(liveCards(h, lane.name)).toEqual([asked]);
		git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
		await tick(h);
		const { land } = requireLane(h, lane.name).meta;
		expect(land?.state).toBe("landed");
		expect(land?.cardTs).not.toBe(asked);
		expect(shownNow(h.transport, land?.cardTs ?? "").text).toContain("✅");
		expect(liveCards(h, lane.name).filter((id) => id !== land?.cardTs)).toEqual([]);
	});

	test("the pointer moves from the card the ledger has now, not the one the caller read", async () => {
		const { h, lane } = await closedLane();
		const stale = requireLane(h, lane.name);
		moveCardPointer(h.store, stale, "card-b");
		moveCardPointer(h.store, stale, "card-c");
		const { land, guard } = requireLane(h, lane.name).meta;
		expect(land?.cardTs).toBe("card-c");
		expect(guard?.retiredCardTs).toEqual([stale.meta.land?.cardTs ?? "", "card-b"]);
	});
});

describe("the card of a PR landing sent back to work", () => {
	const { fixture, prHarness, closeLane, land, poll } = usePrLandWorld();

	test("joins the cards the lane's next card retires", async () => {
		const fx = fixture();
		const h = prHarness(fx);
		const { name, sha } = await closeLane(h, fx.repo);
		await land(h, name);
		const cardTs = requireLane(h, name).meta.land?.cardTs ?? "no card";
		fx.fake.setCi(sha, "failure");
		await poll(h);
		expect(requireLane(h, name).status).toBe("working");
		expect(requireLane(h, name).meta.guard?.retiredCardTs).toContain(cardTs);
	});
});
