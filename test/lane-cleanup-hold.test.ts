import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { InboundRecord } from "../src/core/types";
import { createLaneHostOps, type LaneHostOps } from "../src/lanes/host";
import type { LaneRow } from "../src/store/lane-rows";
import { CHANNEL } from "./helpers/bot-home";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { git } from "./helpers/git-fixtures";
import { requireLane } from "./helpers/lane-fixtures-a";
import type { LaneHarness, LaneHarnessExtra } from "./helpers/lane-harness";
import { useLandWorld } from "./helpers/lane-land-world";
import { usePrLandWorld } from "./helpers/lane-pr-land-world";
import { within } from "./helpers/within";

// While a cleanup removes a lane's worktree no turn starts there; what came in meanwhile is sent (or told) afterwards.

const WAIT_MS = 10_000;

/** Host ops whose worktree removal stops until `release` (`fail`: and then throws); `entered` resolves when it gets there. */
function gatedRemoval(fail = false) {
	const real = createLaneHostOps();
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let failing = fail;
	const hostOps: LaneHostOps = {
		...real,
		async removeWorktree(input) {
			entered.resolve();
			await released.promise;
			if (failing) {
				failing = false;
				throw new Error("removal broke");
			}
			return real.removeWorktree(input);
		},
	};
	return {
		hostOps,
		entered: () => within(entered.promise, WAIT_MS, "the worktree removal"),
		release: () => released.resolve(),
	};
}

/** A driver factory that notes the lane's landing state each time a child starts for it. */
function notedLaunches(harness: () => LaneHarness) {
	const sessions = new FakeSessionStore();
	const children = new Map<string, FakeOmpDriver>();
	const launches: Array<string | undefined> = [];
	const driver: NonNullable<LaneHarnessExtra["driver"]> = (origin, sessionDir) => {
		const child = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true });
		children.set(origin, child);
		launches.push(harness().store.getLaneByOrigin(origin)?.meta.land?.state);
		return child;
	};
	return { driver, children, launches };
}

const ownerMessage = (lane: LaneRow): InboundRecord => ({
	platformMessageId: "owner-during-cleanup",
	originKey: lane.originKey,
	ownerVerified: true,
	text: "이것도 봐 줘",
	threadRef: lane.threadRef,
});

/** Sends an owner message while the removal waits: it stays pending and starts no child; afterwards it is sent once. */
async function messageDuringRemoval(
	h: LaneHarness,
	lane: LaneRow,
	gate: ReturnType<typeof gatedRemoval>,
	noted: ReturnType<typeof notedLaunches>,
	cleaning: Promise<unknown>,
): Promise<void> {
	await gate.entered();
	const before = noted.launches.length;
	await h.route(ownerMessage(lane));
	expect(h.store.getInbound("owner-during-cleanup")?.state).toBe("pending");
	expect(noted.launches).toHaveLength(before);
	gate.release();
	await cleaning;
	await h.settle();
	expect(h.store.getInbound("owner-during-cleanup")?.state).toBe("dispatched");
	expect(noted.launches).toHaveLength(before + 1);
}

/** The lane's closing turn ends: its child rests. */
async function rest(h: LaneHarness, lane: LaneRow, noted: ReturnType<typeof notedLaunches>): Promise<void> {
	noted.children.get(lane.originKey)?.release();
	await h.settle();
}

const standing = (lane: LaneRow): { worktree: boolean; branch: boolean } => ({
	worktree: existsSync(lane.meta.worktree ?? ""),
	branch: git(lane.meta.repo ?? "", "branch", "--list", lane.meta.branch ?? "") !== "",
});

describe("a message that comes while a landing removes the worktree", () => {
	const { closeLane, repoWithOrigin, harness, tick, ownerLand } = useLandWorld();

	async function closedLane(extra: LaneHarnessExtra) {
		const { repo } = repoWithOrigin();
		let h!: LaneHarness;
		const noted = notedLaunches(() => h);
		h = harness({ driver: noted.driver, ...extra });
		const { lane } = await closeLane(h, repo);
		await rest(h, lane, noted);
		return { repo, h, noted, lane: requireLane(h, lane.name) };
	}

	test("merged outside: held, then sent with the landing recorded", async () => {
		const gate = gatedRemoval();
		const { repo, h, lane, noted } = await closedLane({ hostOps: gate.hostOps });
		git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
		await messageDuringRemoval(h, lane, gate, noted, h.manager.tick());
		expect(noted.launches.at(-1)).toBe("landed");
		expect(standing(lane)).toEqual({ worktree: false, branch: false });
	});

	test("the owner's merge: held, then sent with the landing recorded", async () => {
		const gate = gatedRemoval();
		const { h, lane, noted } = await closedLane({ hostOps: gate.hostOps });
		await messageDuringRemoval(h, lane, gate, noted, h.manager.requestLand(lane.name, "owner"));
		expect(noted.launches.at(-1)).toBe("landed");
		expect(standing(lane)).toEqual({ worktree: false, branch: false });
	});

	test("a removal that throws: the message is sent and the merge can be asked for again", async () => {
		const gate = gatedRemoval(true);
		const { h, lane, noted } = await closedLane({ hostOps: gate.hostOps });
		await messageDuringRemoval(h, lane, gate, noted, h.manager.requestLand(lane.name, "owner"));
		expect(requireLane(h, lane.name).meta.land?.state).toBe("pending");
		await rest(h, lane, noted);
		await ownerLand(h, lane.name);
		expect(requireLane(h, lane.name).meta.land?.state).toBe("landed");
	});

	for (const path of ["merged outside", "the owner's merge"] as const)
		test(`${path}, a turn already running when the cleanup begins: the worktree and the branch stay, and the row says so`, async () => {
			let busy = false;
			const { repo, h, lane } = await closedLane({
				laneBusy: () => busy,
				stopWhenIdle: async () => {
					busy = true;
				},
			});
			if (path === "merged outside") {
				git(repo, "merge", "-q", "--ff-only", lane.meta.branch ?? "");
				await tick(h);
			} else await ownerLand(h, lane.name);
			const land = requireLane(h, lane.name).meta.land;
			expect(land?.state).toBe("landed");
			expect(land?.cleanup).toContain(lane.meta.branch ?? "no branch");
			expect(standing(lane)).toEqual({ worktree: true, branch: true });
		});
});

describe("a message that comes while a PR landing removes the worktree", () => {
	const { fixture, prHarness, closeLane, land, poll } = usePrLandWorld();

	async function openedPr(extra: LaneHarnessExtra) {
		const fx = fixture();
		let h!: LaneHarness;
		const noted = notedLaunches(() => h);
		h = prHarness(fx, { driver: noted.driver, ...extra });
		const { name, sha } = await closeLane(h, fx.repo);
		const lane = requireLane(h, name);
		await rest(h, lane, noted);
		await land(h, name);
		fx.fake.setCi(sha, "success");
		return { h, lane, noted };
	}

	test("held, then sent with the landing recorded", async () => {
		const gate = gatedRemoval();
		const { h, lane, noted } = await openedPr({ hostOps: gate.hostOps });
		await messageDuringRemoval(h, lane, gate, noted, poll(h));
		expect(noted.launches.at(-1)).toBe("landed");
		expect(standing(lane)).toEqual({ worktree: false, branch: false });
	});

	test("a turn already running when the cleanup begins: the worktree and the branch stay", async () => {
		let busy = false;
		const { h, lane } = await openedPr({
			laneBusy: () => busy,
			stopWhenIdle: async () => {
				busy = true;
			},
		});
		await poll(h);
		const row = requireLane(h, lane.name).meta.land;
		expect(row?.state).toBe("landed");
		expect(row?.cleanup).toContain(lane.meta.branch ?? "no branch");
		expect(standing(lane)).toEqual({ worktree: true, branch: true });
	});
});

describe("a message that comes while a failed start removes the worktree", () => {
	const { repoWithOrigin, harness } = useLandWorld();

	/** Starts a lane whose first prompt cannot be built (the other open lane's repository cannot be compared). */
	function failingStart(extra: LaneHarnessExtra) {
		const { repo } = repoWithOrigin();
		let h!: LaneHarness;
		const noted = notedLaunches(() => h);
		h = harness({
			driver: noted.driver,
			landMode: async () => {
				if (h.store.listLanes().length > 0) throw new Error("land mode unavailable");
				return undefined;
			},
			...extra,
		});
		const started = expect(h.manager.start({ title: "next step", cwd: repo, channel: CHANNEL })).rejects.toThrow(
			"land mode unavailable",
		);
		const row = (): LaneRow => {
			const lane = h.store.listLanes()[0];
			if (lane === undefined) throw new Error("no lane");
			return lane;
		};
		return { h, noted, started, row };
	}
	const noticeOf = (h: LaneHarness) =>
		h.transport.posts((text) => text.includes("레인을 시작하지 못했습니다")).at(-1)?.content;

	test("it starts no turn, is not sent, and the notice counts it", async () => {
		const gate = gatedRemoval();
		const { h, noted, started, row } = failingStart({ hostOps: gate.hostOps });
		await gate.entered();
		const lane = row();
		await h.route(ownerMessage(lane));
		expect(h.store.getInbound("owner-during-cleanup")?.state).toBe("pending");
		gate.release();
		await started;
		await h.settle();
		expect(noted.launches).toEqual([]);
		expect(h.store.getInbound("owner-during-cleanup")?.state).toBe("discarded");
		expect(row().status).toBe("closed");
		expect(noticeOf(h)).toContain("메시지 1건은 보내지 않았습니다");
		expect(standing(lane)).toEqual({ worktree: false, branch: false });
	});

	test("a turn already running there keeps the worktree and the branch, and the row says so", async () => {
		const { h, started, row } = failingStart({ laneBusy: () => true });
		await started;
		await h.settle();
		const lane = row();
		expect(lane.status).toBe("closed");
		expect(lane.meta.land?.cleanup).toContain(lane.meta.branch ?? "no branch");
		expect(standing(lane)).toEqual({ worktree: true, branch: true });
	});
});
