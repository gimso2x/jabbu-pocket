import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLaneHostOps, type LaneHostOps } from "../src/lanes/host";
import { defaultGit, type GitRunner } from "../src/lanes/verify";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { git } from "./helpers/git-fixtures";
import { requireLane } from "./helpers/lane-fixtures-a";
import type { LaneHarness, LaneHarnessExtra } from "./helpers/lane-harness";
import { useLandWorld } from "./helpers/lane-land-world";

/** A point the code under test stops at: `entered` resolves when it gets there, `release` lets it go on. */
function gate() {
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	return {
		entered: entered.promise,
		release: () => released.resolve(),
		async pass() {
			entered.resolve();
			await released.promise;
		},
	};
}

describe("discard against writers that arrive while it runs", () => {
	const { repoWithOrigin, harness, startLandLane, closeLane, claim, tempDir } = useLandWorld();

	/** Host ops whose worktree removal waits at `at`; `keepBranch` makes that removal fail by leaving the branch. */
	function gatedRemoval(at: ReturnType<typeof gate>, keepBranch = false): LaneHostOps {
		const real = createLaneHostOps();
		return {
			...real,
			async removeWorktree(input) {
				await at.pass();
				if (keepBranch) git(input.repo, "worktree", "remove", "--force", input.worktree);
				else await real.removeWorktree(input);
			},
		};
	}

	/** A lane whose claim was refused (no commit): `not-done`, worktree and branch still there. */
	async function notDoneLane(extra: LaneHarnessExtra = {}) {
		const { repo } = repoWithOrigin();
		const h = harness({ stopWhenIdle: async () => {}, ...extra });
		const lane = await startLandLane(h, repo);
		await claim(h, lane, "아무것도 안 함");
		expect(requireLane(h, lane.name).status).toBe("not-done");
		return { repo, h, lane: requireLane(h, lane.name) };
	}

	function expectDiscarded(h: LaneHarness, name: string, worktree: string | undefined): void {
		const row = requireLane(h, name);
		expect(row.status).toBe("closed");
		expect(row.meta.land?.state).toBe("discarded");
		expect(existsSync(worktree ?? "")).toBe(false);
	}

	for (const stage of ["stopWhenIdle", "removal"] as const) {
		test(`a pause during ${stage} leaves the row alone and the discard completes`, async () => {
			const at = gate();
			const { h, lane } = await notDoneLane(
				stage === "removal" ? { hostOps: gatedRemoval(at) } : { stopWhenIdle: () => at.pass() },
			);

			const discard = h.manager.discard(lane.name);
			await at.entered;
			const paused = await h.manager.pause(lane.name, "owner-message");
			expect(requireLane(h, lane.name).status).toBe("not-done");
			at.release();

			expect((await discard).handled).toBe(true);
			await h.settle();
			expect(paused.handled).toBe(false);
			expect(paused.text).toContain("폐기");
			expectDiscarded(h, lane.name, lane.meta.worktree);
		});
	}

	test("a pause after a failed removal stops the lane as before", async () => {
		const at = gate();
		const { h, lane } = await notDoneLane({ hostOps: gatedRemoval(at, true) });

		const discard = h.manager.discard(lane.name);
		await at.entered;
		at.release();
		expect((await discard).handled).toBe(false);
		expect(requireLane(h, lane.name).status).toBe("not-done");

		expect((await h.manager.pause(lane.name, "button")).handled).toBe(true);
		await h.settle();
		expect(requireLane(h, lane.name).status).toBe("paused");
	});

	test("a pause on a closed lane being discarded names the discard, not a merge", async () => {
		const at = gate();
		const { repo } = repoWithOrigin();
		const h = harness({ hostOps: gatedRemoval(at), stopWhenIdle: async () => {} });
		const { lane } = await closeLane(h, repo);

		const discard = h.manager.discard(lane.name);
		await at.entered;
		const paused = await h.manager.pause(lane.name, "owner-message");
		at.release();

		expect((await discard).handled).toBe(true);
		await h.settle();
		expect(paused.text).toContain("폐기");
		expect(paused.text).not.toContain("머지");
		expectDiscarded(h, lane.name, lane.meta.worktree);
	});

	test("a claim during the removal is not recorded", async () => {
		const at = gate();
		const { h, lane } = await notDoneLane({ hostOps: gatedRemoval(at) });
		const before = requireLane(h, lane.name).meta.claim;

		const discard = h.manager.discard(lane.name);
		await at.entered;
		const reply = await h.manager.claimDone(lane.originKey, { repo: lane.cwd, commit: "HEAD", summary: "늦은 주장" });
		expect(requireLane(h, lane.name).meta.claim).toEqual(before);
		at.release();

		expect((await discard).handled).toBe(true);
		await h.settle();
		expect(reply).toContain("being discarded");
		expectDiscarded(h, lane.name, lane.meta.worktree);
	});

	test("an attach during the removal is refused and the discard completes", async () => {
		const at = gate();
		const { h, lane } = await notDoneLane({ hostOps: gatedRemoval(at), driver: withSessionFile() });

		const discard = h.manager.discard(lane.name);
		await at.entered;
		const attached = await h.manager.attach(lane.name, { pid: 4242, wait: false, keepPaused: false });
		at.release();

		expect((await discard).handled).toBe(true);
		await h.settle();
		expect(attached.ok).toBe(false);
		expectDiscarded(h, lane.name, lane.meta.worktree);
	});

	test("an attach that began before the discard does not reopen the discarded lane", async () => {
		const at = gate();
		let armed = false;
		const changesGit: GitRunner = async (args) => {
			if (armed) {
				armed = false;
				await at.pass();
			}
			return defaultGit(args);
		};
		const { h, lane } = await notDoneLane({ changesGit, driver: withSessionFile() });

		armed = true;
		const attach = h.manager.attach(lane.name, { pid: 4242, wait: false, keepPaused: false });
		await at.entered;
		expect((await h.manager.discard(lane.name)).handled).toBe(true);
		at.release();

		expect((await attach).ok).toBe(false);
		await h.settle();
		expect(requireLane(h, lane.name).meta.attach).toBeUndefined();
		expectDiscarded(h, lane.name, lane.meta.worktree);
	});

	test("a lane moved while stopWhenIdle was awaited keeps its worktree", async () => {
		const at = gate();
		const { h, lane } = await notDoneLane({ stopWhenIdle: () => at.pass() });

		const discard = h.manager.discard(lane.name);
		await at.entered;
		h.store.transitionLane(lane.name, "paused", { event: "paused" }, { pausedFrom: "not-done" });
		at.release();

		expect((await discard).handled).toBe(false);
		await h.settle();
		expect(requireLane(h, lane.name).status).toBe("paused");
		expect(existsSync(lane.meta.worktree ?? "")).toBe(true);
		expect(git(lane.meta.repo ?? "", "branch", "--list", lane.meta.branch ?? "")).not.toBe("");
	});

	/** A driver whose child reports a session file that exists, as `attach` requires. */
	function withSessionFile(): NonNullable<LaneHarnessExtra["driver"]> {
		const file = join(tempDir("jabbu-discard-session-"), "session.jsonl");
		writeFileSync(file, "");
		const store = new FakeSessionStore();
		class FileDriver extends FakeOmpDriver {
			override async state() {
				return { ...(await super.state()), sessionFile: file };
			}
		}
		return (_origin, sessionDir) => new FileDriver({ sessionDir, store, holdTurns: true });
	}
});
