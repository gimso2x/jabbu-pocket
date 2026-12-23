import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultGit, type GitRunner } from "../src/lanes/verify";
import type { OmpState } from "../src/omp/driver";
import { CHANNEL } from "./helpers/bot-home";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";
import { makeRepo } from "./helpers/git-fixtures";
import { requireLane, useLaneWorld } from "./helpers/lane-fixtures-a";
import { within } from "./helpers/within";

// The owner's `멈춰` while a terminal omp holds the lane (`lanes attach`): it outlives the hand-back, and only `계속` lifts it.

/** An omp child whose `state()` names a real session file. */
class FileDriver extends FakeOmpDriver {
	readonly #file: string;

	constructor(options: FakeOmpDriverOptions & { sessionDir: string }) {
		super(options);
		mkdirSync(options.sessionDir, { recursive: true });
		this.#file = join(options.sessionDir, "2027-01-01T00-00-00-000Z_child.jsonl");
		writeFileSync(
			this.#file,
			`${JSON.stringify({ type: "title", title: "lane" })}\n${JSON.stringify({ type: "session", id: "s-1" })}\n`,
		);
	}

	async state(): Promise<OmpState> {
		return { ...(await super.state()), sessionFile: this.#file };
	}
}

describe("`멈춰` around a terminal hand-over", () => {
	const { harness, repos } = useLaneWorld("jabbu-attach-pause-home-");

	/** A lane whose first turn runs. `gateNextGit` holds the next git call the hand-over makes. */
	async function runningLane() {
		const sessions = new FakeSessionStore();
		let gate: { entered: () => void; opened: Promise<void> } | undefined;
		const changesGit: GitRunner = async (args) => {
			const now = gate;
			gate = undefined;
			now?.entered();
			await now?.opened;
			return defaultGit(args);
		};
		const h = harness({
			changesGit,
			pidAlive: () => true,
			driver: (_origin, sessionDir) => new FileDriver({ sessionDir, store: sessions, holdTurns: true }),
		});
		const lane = await h.manager.start({ title: "hand", cwd: makeRepo(repos), channel: CHANNEL });
		await h.settle();
		const attach = () => h.manager.attach(lane.name, { pid: 4242, wait: false, keepPaused: false });
		const attached = async (): Promise<string> => {
			const answer = await attach();
			if (!answer.ok) throw new Error(answer.error);
			return answer.sessionFile;
		};
		const detach = (sessionFile: string, newFiles: string[] = []) =>
			h.manager.detach(lane.name, { sessionFile, newFiles, by: "cli" });
		const pause = () => h.manager.pause(lane.name, "owner-message");
		const row = () => requireLane(h, lane.name);
		const gateNextGit = () => {
			const entered = Promise.withResolvers<void>();
			const opened = Promise.withResolvers<void>();
			gate = { entered: entered.resolve, opened: opened.promise };
			return { entered: within(entered.promise, 10_000, "the hand-over's git call"), open: opened.resolve };
		};
		return { h, lane, attach, attached, detach, pause, row, gateNextGit };
	}

	type World = Awaited<ReturnType<typeof runningLane>>;

	/** Paused by the owner with nobody attached; ticks leave it so; `계속` gives it back. */
	async function expectHeldUntilResume({ h, lane, row }: World): Promise<void> {
		expect(row()).toMatchObject({ status: "paused", meta: { pausedBy: "owner-message" } });
		expect(row().meta.attach).toBeUndefined();
		await h.manager.tick();
		await h.settle();
		expect(row().status).toBe("paused");
		expect((await h.manager.resume(lane.name, "owner-message")).handled).toBe(true);
		expect(row().status).toBe("working");
	}

	test("before it: a lane the owner paused stays paused after the terminal", async () => {
		const world = await runningLane();
		await world.pause();
		await world.detach(await world.attached());
		await expectHeldUntilResume(world);
	});

	test("while the hand-over reads the lane: the pause is not lost", async () => {
		const world = await runningLane();
		const git = world.gateNextGit();
		const attaching = world.attach();
		await git.entered;
		await world.pause();
		git.open();
		const answer = await attaching;
		if (!answer.ok) throw new Error(answer.error);
		expect(world.row().meta.attach?.wasPaused).toBe(true);
		await world.detach(answer.sessionFile);
		await expectHeldUntilResume(world);
	});

	test("while the terminal holds it: the answer says so, and the lane stays paused after the hand-back", async () => {
		const world = await runningLane();
		const file = await world.attached();
		const held = await world.pause();
		expect(held).toMatchObject({ handled: true, text: expect.stringContaining("터미널을 끝내도 이어 가지 않고") });
		expect(world.row()).toMatchObject({ status: "paused", meta: { attach: { pid: 4242 } } });
		await world.detach(file);
		await expectHeldUntilResume(world);
	});

	test("`계속` while the terminal holds a paused lane says it has to be said again; without the pause it says the lane returns", async () => {
		const world = await runningLane();
		const file = await world.attached();
		const resume = () => world.h.manager.resume(world.lane.name, "owner-message");
		expect(await resume()).toMatchObject({
			handled: false,
			text: expect.stringContaining("터미널을 끝내면 돌아옵니다"),
		});
		await world.pause();
		const told = await resume();
		expect(told.handled).toBe(false);
		expect(told.text).toContain("끝낸 뒤 `계속`");
		expect(told.text).not.toContain("돌아옵니다");
		await world.detach(file);
		await expectHeldUntilResume(world);
	});

	test("the driver working on by itself during the terminal is stopped again without counting as the owner's pause", async () => {
		const world = await runningLane();
		const file = await world.attached();
		world.h.manager.onHeldWork(world.lane.originKey);
		await world.h.settle();
		expect(world.row()).toMatchObject({ status: "paused", meta: { pausedBy: "attach" } });
		await world.detach(file);
		expect(world.row().status).toBe("working");
	});

	test("while the hand-back runs: the lane is not given back", async () => {
		const world = await runningLane();
		const file = await world.attached();
		const git = world.gateNextGit();
		const detaching = world.detach(file);
		await git.entered;
		await world.pause();
		git.open();
		await detaching;
		await expectHeldUntilResume(world);
	});

	test("while the owner still has to pick a session file: picking it does not resume the lane", async () => {
		const world = await runningLane();
		const file = await world.attached();
		await world.detach(file, [`${file}.new`]);
		await world.pause();
		const picked = await world.h.manager.pickSession(world.lane.name, 0);
		expect(picked.text).toContain("멈춘 채입니다");
		await expectHeldUntilResume(world);
	});

	test("after the hand-back: an ordinary pause", async () => {
		const world = await runningLane();
		await world.detach(await world.attached());
		expect(world.row().status).toBe("working");
		await world.pause();
		await expectHeldUntilResume(world);
	});

	test("without a pause the lane goes on after the terminal, with and without a file to pick", async () => {
		const world = await runningLane();
		const file = await world.attached();
		await world.detach(file);
		expect(world.row().status).toBe("working");
		await world.detach(await world.attached(), [`${file}.new`]);
		expect(world.row().status).toBe("paused");
		await world.h.manager.pickSession(world.lane.name, 0);
		expect(world.row().status).toBe("working");
	});
});
