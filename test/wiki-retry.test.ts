import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openBotStore } from "../src/core/origin";
import type { Store } from "../src/store/db";
import { acceptanceItems } from "../src/tasks/docs";
import { spawnDetached } from "../src/wiki/outbox";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { git, makeRepo } from "./helpers/git-fixtures";
import { type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { type WikiFixture, wikiFixture } from "./helpers/wiki-fixture";

// Wiki task/lane notes whose write failed: the draft is kept and retried on
// the next flush, and a draft is never pruned. Real store, fake client.

/** 2027-01-15 12:00 KST. */
const NOON = 1_800_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

let home: TestHome;
let store: Store;
let wiki: WikiFixture;
let repos: string[];
let now: number;

beforeEach(() => {
	home = makeHome("jabbu-wiki-retry-home-");
	now = NOON;
	store = openBotStore(join(home.dir, "jabbu.db"), { now: () => now }, "Asia/Seoul");
	wiki = wikiFixture(store, { now: () => now });
	repos = [];
});

afterEach(() => {
	store.close();
	home.remove();
	wiki.remove();
	for (const repo of repos) removeRepoAndWorktrees(repo);
});

const missingClient = (): void => {
	wiki.config = { ...(wiki.config as NonNullable<typeof wiki.config>), client: join(wiki.dir, "missing-client") };
};
const restoreClient = (): void => {
	wiki.config = { ...(wiki.config as NonNullable<typeof wiki.config>), client: join(wiki.dir, "client") };
};

describe("failed wiki note retry", () => {
	test("a task note whose write failed is retried at the next flush, with the landing lines it recorded", async () => {
		const repo = makeRepo(repos);
		const row = store.tasks.register({
			title: "t",
			risk: "L1",
			originKey: "discord/dm/200000000000000001",
			threadRef: "200000000000000001:400000000000000001",
			host: null,
			repo,
			acceptance: acceptanceItems(["x"]),
		});
		store.tasks.transition(row.taskId, "done", "human");
		const landing = ["main에 머지 (abc1234)", "push origin/main"];

		missingClient();
		await wiki.notes.taskDone(row.taskId, landing);
		expect(wiki.outbox()).toEqual([`jabbu-task-${row.taskId}`]);
		expect(wiki.sweeps).toEqual([]);
		expect(store.wikiNoteState(`jabbu-task-${row.taskId}`)?.state).toBe("draft");
		expect(wiki.logs.some((line) => line.includes("wiki_note_failed") && line.includes("sweep"))).toBe(true);

		restoreClient();
		await wiki.notes.flushTurns();
		expect(store.wikiNoteState(`jabbu-task-${row.taskId}`)).toEqual({ state: "sent" });
		expect(wiki.sweeps).toHaveLength(1);
		const note = wiki.read(`jabbu-task-${row.taskId}`);
		expect(note.summary).toContain("main에 머지 (abc1234)");
		expect(note.summary).toContain("push origin/main");
		expect(note.summary).not.toContain("코어 착지가 아니라");
	});

	test("a draft of a task that is not done yet is not sent early", async () => {
		const repo = makeRepo(repos);
		const row = store.tasks.register({
			title: "t",
			risk: "L1",
			originKey: "discord/dm/200000000000000001",
			threadRef: "200000000000000001:400000000000000001",
			host: null,
			repo,
			acceptance: acceptanceItems(["x"]),
		});
		store.saveWikiDraft(
			`jabbu-task-${row.taskId}`,
			JSON.stringify({ kind: "task", sourceId: `jabbu-task-${row.taskId}` }),
		);
		await wiki.notes.flushTurns();
		expect(wiki.outbox()).toEqual([]);
		expect(store.wikiNoteState(`jabbu-task-${row.taskId}`)?.state).toBe("draft");
	});

	test("a lane note whose write failed is retried at the next flush", async () => {
		const repo = makeRepo(repos);
		const harnessHome = makeHome("jabbu-wiki-retry-lane-home-");
		let laneWiki!: WikiFixture;
		const h: LaneHarness = laneHarness(harnessHome.dir, {
			wikiNotes: {
				laneDraft: (lane) => laneWiki.notes.laneDraft(lane),
				laneDropDraft: (lane) => laneWiki.notes.laneDropDraft(lane),
				laneLanded: (lane) => laneWiki.notes.laneLanded(lane),
			},
		});
		laneWiki = wikiFixture(h.store, { now: () => now });
		const missingLaneClient = (): void => {
			laneWiki.config = {
				...(laneWiki.config as NonNullable<typeof laneWiki.config>),
				client: join(laneWiki.dir, "missing-client"),
			};
		};
		const restoreLaneClient = (): void => {
			laneWiki.config = {
				...(laneWiki.config as NonNullable<typeof laneWiki.config>),
				client: join(laneWiki.dir, "client"),
			};
		};
		try {
			const started = await h.manager.start({
				title: "a.txt 추가",
				cwd: repo,
				channel: CHANNEL,
				acceptance: ['a.txt가 있다 [check: command ["sh","-c","test -f a.txt"]]'],
				risk: "L2",
			});
			await h.settle();
			writeFileSync(join(started.cwd, "a.txt"), "a.txt\n");
			git(started.cwd, "add", "a.txt");
			git(started.cwd, "commit", "-q", "-m", "add a.txt");
			await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "a.txt 추가" });
			await h.settle();
			const lane = h.store.getLane(started.name);
			if (lane === undefined) throw new Error("lane missing");

			missingLaneClient();
			await h.manager.requestLand(lane.name, "owner");
			await h.settle();
			const id = `jabbu-lane-${lane.meta.laneId}`;
			expect(h.store.getLane(lane.name)?.meta.land?.state).toBe("landed");
			expect(laneWiki.outbox()).toEqual([id]);
			expect(laneWiki.sweeps).toEqual([]);
			expect(h.store.wikiNoteState(id)?.state).toBe("draft");

			restoreLaneClient();
			await laneWiki.notes.flushTurns();
			expect(h.store.wikiNoteState(id)).toEqual({ state: "sent" });
			expect(laneWiki.sweeps).toHaveLength(1);
			expect(laneWiki.read(id).summary).toContain("add a.txt");
		} finally {
			h.close();
			harnessHome.remove();
			laneWiki.remove();
		}
	});
	test("a lane merged outside with no saved draft still keeps its note for retry when the write fails", async () => {
		const repo = makeRepo(repos);
		const harnessHome = makeHome("jabbu-wiki-retry-lane-home-");
		let laneWiki!: WikiFixture;
		const h: LaneHarness = laneHarness(harnessHome.dir, {
			wikiNotes: {
				laneDraft: (lane) => laneWiki.notes.laneDraft(lane),
				laneDropDraft: (lane) => laneWiki.notes.laneDropDraft(lane),
				laneLanded: (lane) => laneWiki.notes.laneLanded(lane),
			},
		});
		laneWiki = wikiFixture(h.store, { now: () => now });
		const missingLaneClient = (): void => {
			laneWiki.config = {
				...(laneWiki.config as NonNullable<typeof laneWiki.config>),
				client: join(laneWiki.dir, "missing-client"),
			};
		};
		const restoreLaneClient = (): void => {
			laneWiki.config = {
				...(laneWiki.config as NonNullable<typeof laneWiki.config>),
				client: join(laneWiki.dir, "client"),
			};
		};
		try {
			const started = await h.manager.start({
				title: "a.txt 추가",
				cwd: repo,
				channel: CHANNEL,
				acceptance: ['a.txt가 있다 [check: command ["sh","-c","test -f a.txt"]]'],
				risk: "L2",
			});
			await h.settle();
			writeFileSync(join(started.cwd, "a.txt"), "a.txt\n");
			git(started.cwd, "add", "a.txt");
			git(started.cwd, "commit", "-q", "-m", "add a.txt");
			await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "a.txt 추가" });
			await h.settle();
			const lane = h.store.getLane(started.name);
			if (lane === undefined) throw new Error("lane missing");
			const id = `jabbu-lane-${lane.meta.laneId}`;
			// No landing ever started, so `laneDraft` never ran: nothing is saved yet.
			expect(h.store.wikiNoteState(id)).toBeUndefined();

			// The owner merges the lane branch outside; the tick closes it landed.
			missingLaneClient();
			git(repo, "merge", "-q", "--ff-only", started.meta.branch ?? "");
			await h.manager.tick();
			await h.settle();
			expect(h.store.getLane(lane.name)?.meta.land?.state).toBe("landed");
			expect(laneWiki.outbox()).toEqual([id]);
			expect(laneWiki.sweeps).toEqual([]);
			expect(h.store.wikiNoteState(id)?.state).toBe("draft");

			restoreLaneClient();
			await laneWiki.notes.flushTurns();
			expect(h.store.wikiNoteState(id)).toEqual({ state: "sent" });
			expect(laneWiki.sweeps).toHaveLength(1);
			expect(laneWiki.read(id).summary).toContain("add a.txt");
		} finally {
			h.close();
			harnessHome.remove();
			laneWiki.remove();
		}
	});
});

describe("wiki note pruning", () => {
	test("a draft is never pruned, while a sent note and an unsent turn row are", async () => {
		const repo = makeRepo(repos);
		store.saveWikiDraft("jabbu-task-old", "{}");
		store.markWikiNoteSent("jabbu-task-sent");
		missingClient();
		const headBefore = git(repo, "rev-parse", "HEAD");
		git(repo, "commit", "-q", "--allow-empty", "-m", "fix: 하나");
		await wiki.notes.recordTurn({
			originKey: "discord/dm/200000000000000001",
			opRef: "op1",
			threadRef: "200000000000000001:400000000000000001",
			rows: [{ repo, headBefore, headAfter: git(repo, "rev-parse", "HEAD"), endedAt: now }],
		});
		await wiki.notes.flushTurns();
		expect(store.listUnsentWikiTurns()).toHaveLength(1);

		now += 31 * DAY_MS;
		await wiki.notes.flushTurns();
		expect(store.wikiNoteState("jabbu-task-old")).toEqual({ state: "draft", draft: "{}" });
		expect(store.wikiNoteState("jabbu-task-sent")).toBeUndefined();
		expect(store.listUnsentWikiTurns()).toEqual([]);
	});

	test("turns false still prunes, while writing no turn note", async () => {
		const repo = makeRepo(repos);
		store.saveWikiDraft("jabbu-task-old", "{}");
		store.markWikiNoteSent("jabbu-task-sent");
		missingClient();
		const headBefore = git(repo, "rev-parse", "HEAD");
		git(repo, "commit", "-q", "--allow-empty", "-m", "fix: 하나");
		await wiki.notes.recordTurn({
			originKey: "discord/dm/200000000000000001",
			opRef: "op1",
			threadRef: "200000000000000001:400000000000000001",
			rows: [{ repo, headBefore, headAfter: git(repo, "rev-parse", "HEAD"), endedAt: now }],
		});
		await wiki.notes.flushTurns();
		expect(store.listUnsentWikiTurns()).toHaveLength(1);

		wiki.config = { ...(wiki.config as NonNullable<typeof wiki.config>), turns: false };
		restoreClient();
		// The first flush (client missing) already left the turn file in the
		// outbox; turns off must not write another one.
		const outboxBefore = wiki.outbox();
		now += 31 * DAY_MS;
		await wiki.notes.flushTurns();
		expect(store.wikiNoteState("jabbu-task-old")).toEqual({ state: "draft", draft: "{}" });
		expect(store.wikiNoteState("jabbu-task-sent")).toBeUndefined();
		expect(store.listUnsentWikiTurns()).toEqual([]);
		expect(wiki.outbox()).toEqual(outboxBefore);
	});
});

describe("spawnDetached", () => {
	test("a binary missing from PATH throws instead of being swallowed", () => {
		expect(() => spawnDetached(["jabbu-no-such-binary-xyz"], {})).toThrow("not found on PATH");
		expect(() => spawnDetached(["true"], {})).not.toThrow();
	});
});
