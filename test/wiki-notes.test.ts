import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBotStore } from "../src/core/origin";
import type { Store } from "../src/store/db";
import { oneLine } from "../src/wiki/notes";
import { spawnDetached } from "../src/wiki/outbox";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { commitIn, git, makeRepo } from "./helpers/git-fixtures";
import { type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { type WikiFixture, wikiFixture } from "./helpers/wiki-fixture";

describe("wiki-lane", () => {
	// The wiki result note of a landed lane: real git repositories in temp
	// directories, the wiki client's `--sweep` replaced by a recorder.

	const CHECK_A = 'a.txt가 있다 [check: command ["sh","-c","test -f a.txt"]]';

	let homes: TestHome[];
	let repos: string[];
	let scratch: string[];
	let fixtures: WikiFixture[];

	beforeEach(() => {
		homes = [];
		repos = [];
		scratch = [];
		fixtures = [];
	});
	afterEach(() => {
		for (const home of homes) home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
		for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
		for (const fixture of fixtures) fixture.remove();
	});

	const baseOf = (repo: string): string => git(repo, "symbolic-ref", "--short", "HEAD");

	function repoWithOrigin(): { repo: string; bare: string; base: string } {
		const repo = makeRepo(repos);
		const bare = realpathSync(mkdtempSync(join(tmpdir(), "jabbu-wiki-bare-")));
		scratch.push(bare);
		git(bare, "init", "-q", "--bare");
		git(repo, "remote", "add", "origin", bare);
		git(repo, "push", "-q", "origin", baseOf(repo));
		return { repo, bare, base: baseOf(repo) };
	}

	/** A harness whose lanes report to a `WikiNotes` over the harness's own store. */
	function withNotes(options: { spawnFails?: boolean } = {}): { h: LaneHarness; wiki: WikiFixture } {
		let wiki!: WikiFixture;
		// One bot home (one ledger) per harness: a test may build several.
		const home = makeHome("jabbu-wiki-lane-home-");
		homes.push(home);
		const h = laneHarness(home.dir, {
			wikiNotes: {
				laneDraft: (lane) => wiki.notes.laneDraft(lane),
				laneDropDraft: (lane) => wiki.notes.laneDropDraft(lane),
				laneLanded: (lane) => wiki.notes.laneLanded(lane),
			},
		});
		wiki = wikiFixture(h.store, options);
		fixtures.push(wiki);
		return { h, wiki };
	}

	async function closeLane(h: LaneHarness, repo: string, title = "a.txt 추가") {
		const started = await h.manager.start({ title, cwd: repo, channel: CHANNEL, acceptance: [CHECK_A], risk: "L2" });
		await h.settle();
		commitIn(started.cwd, "a.txt");
		await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "a.txt 추가" });
		await h.settle();
		const lane = h.store.getLane(started.name);
		if (lane === undefined) throw new Error("lane missing");
		return lane;
	}

	describe("lane result note", () => {
		test("AC-1: landed writes jabbu-lane-<id>.json once with goal, criteria and commits, after the worktree is gone; a tick does not write it again", async () => {
			const { repo } = repoWithOrigin();
			const { h, wiki } = withNotes();
			const lane = await closeLane(h, repo);
			expect(wiki.outbox()).toEqual([]);

			await h.manager.requestLand(lane.name, "owner");
			await h.settle();
			const id = `jabbu-lane-${lane.meta.laneId}`;
			expect(existsSync(lane.meta.worktree ?? "")).toBe(false);
			expect(wiki.outbox()).toEqual([id]);
			const note = wiki.read(id);
			expect(note.title).toBe("작업 결과: a.txt 추가");
			expect(note.tags).toEqual(["jabbu", "work-outcome", "lane"]);
			expect(note.project).toBe(repo.split("/").pop() ?? "");
			expect(note.summary).toContain("## 목표");
			expect(note.summary).toContain("AC-1 (통과)");
			expect(note.summary).toContain("add a.txt");
			expect(note.summary).toContain("머지");
			expect(wiki.sweeps).toHaveLength(1);
			expect(wiki.sweeps[0]).toEqual(["python3", expect.stringContaining("omp-wiki-session-note.py"), "--sweep"]);

			// The sweep drained the file; a later tick must not bring it back.
			rmSync(join(wiki.config?.agentDir ?? "", "wiki-outbox", `${id}.json`));
			await h.manager.tick();
			await h.settle();
			expect(wiki.outbox()).toEqual([]);
			expect(wiki.sweeps).toHaveLength(1);
			h.close();
		});

		test("a lane that merged its base branch lists only its own commits, not the base branch's", async () => {
			const { repo, base } = repoWithOrigin();
			const { h, wiki } = withNotes();
			const started = await h.manager.start({
				title: "a.txt 추가",
				cwd: repo,
				channel: CHANNEL,
				acceptance: [CHECK_A],
				risk: "L2",
			});
			await h.settle();
			commitIn(started.cwd, "a.txt");
			commitIn(repo, "b.txt"); // someone else's work lands on the base branch meanwhile
			git(started.cwd, "merge", "-q", "--no-edit", base);
			await h.manager.claimDone(started.originKey, { repo: started.cwd, commit: "HEAD", summary: "a.txt 추가" });
			await h.settle();

			await h.manager.requestLand(started.name, "owner");
			await h.settle();
			const summary = wiki.read(`jabbu-lane-${started.meta.laneId}`).summary;
			expect(summary).toContain("add a.txt");
			expect(summary).not.toContain("add b.txt");
			h.close();
		});

		test("AC-1: merged-not-pushed writes nothing until the origin catches up; then it is written once", async () => {
			const { repo, bare, base } = repoWithOrigin();
			const { h, wiki } = withNotes();
			const lane = await closeLane(h, repo);
			const other = realpathSync(mkdtempSync(join(tmpdir(), "jabbu-wiki-clone-")));
			scratch.push(other);
			git(other, "clone", "-q", bare, ".");
			commitIn(other, "theirs.txt");
			git(other, "push", "-q", "origin", `HEAD:refs/heads/${base}`);

			await h.manager.requestLand(lane.name, "owner");
			await h.settle();
			expect(h.store.getLane(lane.name)?.meta.land?.state).toBe("merged-not-pushed");
			expect(wiki.outbox()).toEqual([]);

			git(repo, "pull", "-q", "--rebase", "origin", base);
			git(repo, "push", "-q", "origin", `HEAD:refs/heads/${base}`);
			await h.manager.tick();
			await h.settle();
			expect(h.store.getLane(lane.name)?.meta.land?.state).toBe("landed");
			const id = `jabbu-lane-${lane.meta.laneId}`;
			expect(wiki.outbox()).toEqual([id]);
			expect(wiki.read(id).summary).toContain("add a.txt");
			h.close();
		});

		test("AC-1: a discarded lane writes nothing", async () => {
			const second = repoWithOrigin();
			const again = withNotes();
			const discarded = await closeLane(again.h, second.repo);
			await again.h.manager.discard(discarded.name);
			await again.h.settle();
			expect(again.h.store.getLane(discarded.name)?.meta.land?.state).toBe("discarded");
			expect(again.wiki.outbox()).toEqual([]);
			again.h.close();
		});

		test("AC-1: discarding a lane with a saved draft drops the draft", async () => {
			const { repo } = repoWithOrigin();
			const { h, wiki } = withNotes();
			const lane = await closeLane(h, repo);
			await wiki.notes.laneDraft(lane);
			const id = `jabbu-lane-${lane.meta.laneId}`;
			expect(h.store.wikiNoteState(id)?.state).toBe("draft");
			await h.manager.discard(lane.name);
			await h.settle();
			expect(h.store.getLane(lane.name)?.meta.land?.state).toBe("discarded");
			expect(h.store.wikiNoteState(id)).toBeUndefined();
			expect(wiki.outbox()).toEqual([]);
			h.close();
		});

		// One scenario per test: a lane cycle spawns a few dozen git subprocesses, so a test that chains three cycles
		// outruns bun's default 5 s per-test budget under load (a work bound, not a race — T-20261119-06).
		test("AC-4: without wikiNotes nothing is written and the landing stands", async () => {
			const first = repoWithOrigin();
			const { h, wiki } = withNotes();
			wiki.config = undefined;
			const off = await closeLane(h, first.repo);
			await h.manager.requestLand(off.name, "owner");
			await h.settle();
			expect(h.store.getLane(off.name)?.meta.land?.state).toBe("landed");
			expect(wiki.outbox()).toEqual([]);
			expect(wiki.sweeps).toEqual([]);
			h.close();
		});

		test("AC-4: a write failure changes no landing and logs wiki_note_failed", async () => {
			// Writing fails: the agent dir sits below a regular file.
			const second = repoWithOrigin();
			const failing = withNotes();
			const blocker = join(failing.wiki.dir, "blocker");
			writeFileSync(blocker, "x");
			failing.wiki.config = {
				...(failing.wiki.config as NonNullable<typeof failing.wiki.config>),
				agentDir: join(blocker, "agent"),
			};
			const lane = await closeLane(failing.h, second.repo);
			await failing.h.manager.requestLand(lane.name, "owner");
			await failing.h.settle();
			expect(failing.h.store.getLane(lane.name)?.meta.land?.state).toBe("landed");
			expect(failing.wiki.logs.some((line) => line.includes("wiki_note_failed") && line.includes("outbox"))).toBe(true);
			failing.h.close();
		});

		test("AC-4: a sweep that cannot start changes no landing; the note waits in the outbox", async () => {
			// Only the sweep cannot start: the file is there, the landing stands, a warning is logged.
			const third = repoWithOrigin();
			const spawning = withNotes({ spawnFails: true });
			const spawned = await closeLane(spawning.h, third.repo);
			await spawning.h.manager.requestLand(spawned.name, "owner");
			await spawning.h.settle();
			expect(spawning.h.store.getLane(spawned.name)?.meta.land?.state).toBe("landed");
			expect(spawning.wiki.outbox()).toEqual([`jabbu-lane-${spawned.meta.laneId}`]);
			expect(spawning.wiki.logs.some((line) => line.includes("wiki_note_failed") && line.includes("sweep"))).toBe(true);
			// The sweep never started, so the note must not be recorded sent: the
			// draft stays for a later retry instead of the ledger claiming delivery.
			expect(spawning.h.store.wikiNoteState(`jabbu-lane-${spawned.meta.laneId}`)?.state).toBe("draft");
			spawning.h.close();
		});

		test("AC-6: secret-looking text in the title is masked in the file", async () => {
			const { repo } = repoWithOrigin();
			const { h, wiki } = withNotes();
			const lane = await closeLane(h, repo, "키 sk-live1234567890abcdef 와 xoxb-123-abc 정리");
			await h.manager.requestLand(lane.name, "owner");
			await h.settle();
			const raw = JSON.stringify(wiki.read(`jabbu-lane-${lane.meta.laneId}`));
			expect(raw).not.toContain("sk-live");
			expect(raw).not.toContain("xoxb-123");
			expect(raw).toContain("[REDACTED]");
			h.close();
		});
	});
});

describe("wiki-retry", () => {
	// Wiki lane notes whose write failed: the draft is kept and retried on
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
		store = openBotStore(join(home.dir, "jabbu.db"), { now: () => now });
		wiki = wikiFixture(store, { now: () => now });
		repos = [];
	});

	afterEach(() => {
		store.close();
		home.remove();
		wiki.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
	});

	const setClient = (dir: string): void => {
		wiki.config = { ...(wiki.config as NonNullable<typeof wiki.config>), client: join(wiki.dir, dir) };
	};
	const missingClient = (): void => setClient("missing-client");
	const restoreClient = (): void => setClient("client");

	async function withClaimedLaneWiki(
		fn: (ctx: {
			repo: string;
			h: LaneHarness;
			laneWiki: WikiFixture;
			started: Awaited<ReturnType<LaneHarness["manager"]["start"]>>;
			lane: NonNullable<ReturnType<LaneHarness["store"]["getLane"]>>;
			setLaneClient: (dir: string) => void;
		}) => Promise<void>,
	): Promise<void> {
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
		const setLaneClient = (dir: string): void => {
			laneWiki.config = {
				...(laneWiki.config as NonNullable<typeof laneWiki.config>),
				client: join(laneWiki.dir, dir),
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
			await fn({ repo, h, laneWiki, started, lane, setLaneClient });
		} finally {
			h.close();
			harnessHome.remove();
			laneWiki.remove();
		}
	}

	async function seedPruningTurn(): Promise<void> {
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
	}

	describe("failed wiki note retry", () => {
		test("a lane note whose write failed is retried at the next flush", async () => {
			await withClaimedLaneWiki(async ({ h, laneWiki, lane, setLaneClient }) => {
				setLaneClient("missing-client");
				await h.manager.requestLand(lane.name, "owner");
				await h.settle();
				const id = `jabbu-lane-${lane.meta.laneId}`;
				expect(h.store.getLane(lane.name)?.meta.land?.state).toBe("landed");
				expect(laneWiki.outbox()).toEqual([id]);
				expect(laneWiki.sweeps).toEqual([]);
				expect(h.store.wikiNoteState(id)?.state).toBe("draft");

				setLaneClient("client");
				await laneWiki.notes.flushTurns();
				expect(h.store.wikiNoteState(id)).toEqual({ state: "sent" });
				expect(laneWiki.sweeps).toHaveLength(1);
				expect(laneWiki.read(id).summary).toContain("add a.txt");
			});
		});
		test("a lane merged outside with no saved draft still keeps its note for retry when the write fails", async () => {
			await withClaimedLaneWiki(async ({ repo, h, laneWiki, started, lane, setLaneClient }) => {
				const id = `jabbu-lane-${lane.meta.laneId}`;
				// No landing ever started, so `laneDraft` never ran: nothing is saved yet.
				expect(h.store.wikiNoteState(id)).toBeUndefined();

				// The owner merges the lane branch outside; the tick closes it landed.
				setLaneClient("missing-client");
				git(repo, "merge", "-q", "--ff-only", started.meta.branch ?? "");
				await h.manager.tick();
				await h.settle();
				expect(h.store.getLane(lane.name)?.meta.land?.state).toBe("landed");
				expect(laneWiki.outbox()).toEqual([id]);
				expect(laneWiki.sweeps).toEqual([]);
				expect(h.store.wikiNoteState(id)?.state).toBe("draft");

				setLaneClient("client");
				await laneWiki.notes.flushTurns();
				expect(h.store.wikiNoteState(id)).toEqual({ state: "sent" });
				expect(laneWiki.sweeps).toHaveLength(1);
				expect(laneWiki.read(id).summary).toContain("add a.txt");
			});
		});
	});

	describe("wiki note pruning", () => {
		test("a draft is never pruned, while a sent note and an unsent turn row are", async () => {
			await seedPruningTurn();

			now += 31 * DAY_MS;
			await wiki.notes.flushTurns();
			expect(store.wikiNoteState("jabbu-task-old")).toEqual({ state: "draft", draft: "{}" });
			expect(store.wikiNoteState("jabbu-task-sent")).toBeUndefined();
			expect(store.listUnsentWikiTurns()).toEqual([]);
		});

		test("turns false still prunes, while writing no turn note", async () => {
			await seedPruningTurn();

			wiki.config = { ...(wiki.config as NonNullable<typeof wiki.config>), turns: false };
			restoreClient();
			// The turn's day is over at the next flush; turns off must not write its note.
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
});

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

describe("wiki note oneLine", () => {
	test("a cap between the halves of an emoji drops the whole emoji and keeps the ellipsis inside the cap", () => {
		expect(oneLine(`${"a".repeat(8)}😀tail`, 10)).toBe(`${"a".repeat(8)}…`);
		expect(oneLine(`${"a".repeat(7)}😀tail`, 10)).toBe(`${"a".repeat(7)}😀…`);
		expect(oneLine(`${"a".repeat(8)}😀`, 10)).toBe(`${"a".repeat(8)}😀`);
	});

	test("every cap over emoji text leaves valid UTF-16 within the cap, and other text is cut as before", () => {
		for (const text of ["😀".repeat(30), `가${"😀".repeat(30)}`, "a😀".repeat(30)]) {
			for (let max = 1; max <= 40; max++) {
				const out = oneLine(text, max);
				expect(LONE_SURROGATE.test(out)).toBe(false);
				expect(out.length).toBeLessThanOrEqual(max);
			}
		}
		for (let max = 1; max <= 12; max++) {
			const text = "가나다라마바사아자차카타".repeat(2);
			expect(oneLine(text, max)).toBe(text.length > max ? `${text.slice(0, max - 1)}…` : text);
		}
		expect(oneLine("abcdef", 0)).toBe("abcde…");
		expect(oneLine("  a \n\t b  ", 50)).toBe("a b");
	});
});
