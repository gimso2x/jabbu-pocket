import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { openBotStore } from "../src/core/origin";
import { Daemon } from "../src/daemon/daemon";
import { realProcessRunner } from "../src/dispatch/omp";
import { createLogger } from "../src/log";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { injectTargetLine } from "../src/safety/inject-target";
import type { Store } from "../src/store/db";
import { acceptanceItems } from "../src/tasks/docs";
import { turnNoteRepos } from "../src/turn/turn-heads";
import { discordBinding, makeHome, OWNER_DM, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { daemonTestOptions } from "./helpers/disk";
import { git, makeRepo } from "./helpers/git-fixtures";
import { type WikiFixture, wikiFixture } from "./helpers/wiki-fixture";

// Notes of conversation turns (committing, or answered with a substantive body):
// one per channel thread, thread-less channel or DM and day, kept in their own
// ledger until the day is over.

/** 2027-01-15 12:00 KST. */
const NOON = 1_800_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const THREAD_ORIGIN = "discord/ch/300000000000000001/t/400000000000000100";
const THREAD_REF = "300000000000000001:400000000000000100";
const DM_ORIGIN = "discord/dm/200000000000000001";
const CHANNEL_ORIGIN = "discord/ch/300000000000000001";
/** An answer body long enough to be recorded without a commit. */
const LONG = `답 본문 ${"가".repeat(300)}`;

let home: TestHome;
let store: Store;
let wiki: WikiFixture;
let repos: string[];
let now: number;
/** Request and answer of a turn as the ledger would give them (`turnTexts`), by `<origin>|<op>`. */
let texts: Map<string, { inbound: string; conclusion: string }>;

beforeEach(() => {
	home = makeHome("jabbu-wiki-turns-home-");
	now = NOON;
	store = openBotStore(join(home.dir, "jabbu.db"), { now: () => now }, "Asia/Seoul");
	texts = new Map();
	const ledger = store.turnTexts.bind(store);
	spyOn(store, "turnTexts").mockImplementation((origin, op) => texts.get(`${origin}|${op}`) ?? ledger(origin, op));
	wiki = wikiFixture(store, { now: () => now });
	repos = [];
});

/** A conversation turn without commits that ended with `answer` (`answered` unless said otherwise). */
async function talk(input: {
	origin: string;
	op: string;
	threadRef: string;
	answer: string;
	inbound?: string;
	answered?: boolean;
	rows?: { repo: string; headBefore: string; headAfter: string; endedAt: number }[];
}): Promise<void> {
	texts.set(`${input.origin}|${input.op}`, { inbound: input.inbound ?? `요청 ${input.op}`, conclusion: input.answer });
	await wiki.notes.recordTurn({
		originKey: input.origin,
		opRef: input.op,
		threadRef: input.threadRef,
		rows: input.rows ?? [],
		answered: input.answered ?? true,
	});
}
afterEach(() => {
	store.close();
	home.remove();
	wiki.remove();
	for (const repo of repos) rmSync(repo, { recursive: true, force: true });
});

/** A turn that committed `subject` in `repo`: its before and after heads. */
function commitTurn(
	repo: string,
	subject: string,
): { headBefore: string; headAfter: string; repo: string; endedAt: number } {
	const headBefore = git(repo, "rev-parse", "HEAD");
	git(repo, "commit", "-q", "--allow-empty", "-m", subject);
	return { repo, headBefore, headAfter: git(repo, "rev-parse", "HEAD"), endedAt: now };
}

describe("conversation turn notes", () => {
	test("AC-3: two committing turns of one channel thread and day become one note after the day", async () => {
		const repo = makeRepo(repos);
		const first = commitTurn(repo, "feat: 첫 번째");
		await wiki.notes.recordTurn({ originKey: THREAD_ORIGIN, opRef: "op1", threadRef: THREAD_REF, rows: [first] });
		now += 60_000;
		const second = commitTurn(repo, "feat: 두 번째");
		await wiki.notes.recordTurn({ originKey: THREAD_ORIGIN, opRef: "op2", threadRef: THREAD_REF, rows: [second] });
		// Same day: nothing yet.
		await wiki.notes.flushTurns();
		expect(wiki.outbox()).toEqual([]);

		now += DAY_MS;
		await wiki.notes.flushTurns();
		const ids = wiki.outbox();
		expect(ids).toHaveLength(1);
		expect(ids[0]).toMatch(/^jabbu-turns-[0-9a-f]{10}-20270115$/);
		const note = wiki.read(ids[0] as string);
		expect(note.tags).toEqual(["jabbu", "session-log", "turns"]);
		expect(note.summary).toContain("feat: 첫 번째");
		expect(note.summary).toContain("feat: 두 번째");
		expect(note.project).toBe(repo.split("/").pop() ?? "");
		expect(wiki.sweeps).toHaveLength(1);

		// Written once: the drained file does not come back.
		rmSync(join(wiki.config?.agentDir ?? "", "wiki-outbox", `${ids[0]}.json`));
		await wiki.notes.flushTurns();
		expect(wiki.outbox()).toEqual([]);
	});

	test("AC-3: one repo's failing write does not drop the remaining repos' rows", async () => {
		const repoA = makeRepo(repos);
		const repoB = makeRepo(repos);
		const repoC = makeRepo(repos);
		const rows = [commitTurn(repoA, "feat: A"), commitTurn(repoB, "feat: B"), commitTurn(repoC, "feat: C")];
		const original = store.addWikiTurn.bind(store);
		const add = spyOn(store, "addWikiTurn");
		try {
			add.mockImplementation((input) => {
				if (input.repo === repoB) throw new Error("database is locked");
				return original(input);
			});
			await wiki.notes.recordTurn({ originKey: THREAD_ORIGIN, opRef: "op1", threadRef: THREAD_REF, rows });
		} finally {
			add.mockRestore();
		}
		expect(store.listUnsentWikiTurns().map((row) => row.repo)).toEqual([repoA, repoC]);
		expect(wiki.logs.some((line) => line.includes("wiki_note_failed") && line.includes(repoB))).toBe(true);
	});

	test("AC-3: a note whose sweep never started stays unsent and is retried at the next flush", async () => {
		const repo = makeRepo(repos);
		await wiki.notes.recordTurn({
			originKey: "discord/dm/200000000000000001",
			opRef: "op1",
			threadRef: "200000000000000001:400000000000000001",
			rows: [commitTurn(repo, "fix: 하나")],
		});
		// The wiki client is missing: the file is written but no sweep starts.
		wiki.config = { ...(wiki.config as NonNullable<typeof wiki.config>), client: join(wiki.dir, "missing-client") };
		now += DAY_MS;
		await wiki.notes.flushTurns();
		const ids = wiki.outbox();
		expect(ids).toHaveLength(1);
		expect(wiki.sweeps).toEqual([]);
		expect(wiki.logs.some((line) => line.includes("wiki_note_failed") && line.includes("sweep"))).toBe(true);
		expect(store.wikiNoteState(ids[0] as string)).toBeUndefined();
		expect(store.listUnsentWikiTurns()).toHaveLength(1);

		// Client back in place: the next flush retries the sweep and the note is sent.
		wiki.config = { ...(wiki.config as NonNullable<typeof wiki.config>), client: join(wiki.dir, "client") };
		await wiki.notes.flushTurns();
		expect(store.wikiNoteState(ids[0] as string)).toEqual({ state: "sent" });
		expect(store.listUnsentWikiTurns()).toEqual([]);
		expect(wiki.sweeps).toHaveLength(1);
	});

	test("AC-3: a turn recorded after its group's note was written goes out as a follow-up note", async () => {
		const repo = makeRepo(repos);
		const first = commitTurn(repo, "feat: 첫 번째");
		await wiki.notes.recordTurn({ originKey: THREAD_ORIGIN, opRef: "op1", threadRef: THREAD_REF, rows: [first] });
		now += DAY_MS;
		await wiki.notes.flushTurns();
		const ids = wiki.outbox();
		expect(ids).toHaveLength(1);
		expect(ids[0]).toMatch(/^jabbu-turns-[0-9a-f]{10}-20270115$/);

		// A turn that ended on the same day but is only recorded now (its git
		// awaits pushed the insert past the flush) must not be dropped.
		now = NOON;
		const late = commitTurn(repo, "feat: 늦은 두 번째");
		now += DAY_MS;
		await wiki.notes.recordTurn({ originKey: THREAD_ORIGIN, opRef: "op2", threadRef: THREAD_REF, rows: [late] });
		await wiki.notes.flushTurns();
		const after = wiki.outbox();
		expect(after).toHaveLength(2);
		const followUp = after.find((id) => id.endsWith("-2"));
		expect(followUp).toMatch(/^jabbu-turns-[0-9a-f]{10}-20270115-2$/);
		expect(wiki.read(followUp as string).summary).toContain("feat: 늦은 두 번째");
		expect(wiki.read(ids[0] as string).summary).not.toContain("feat: 늦은 두 번째");
		expect(store.listUnsentWikiTurns()).toEqual([]);
	});

	test("AC-3: a thread day with 25 committing turns goes out as two notes of at most 20 rows", async () => {
		const repo = makeRepo(repos);
		for (let n = 1; n <= 25; n += 1) {
			const turn = commitTurn(repo, `feat: 턴 ${String(n).padStart(2, "0")}`);
			await wiki.notes.recordTurn({ originKey: THREAD_ORIGIN, opRef: `op${n}`, threadRef: THREAD_REF, rows: [turn] });
		}
		now += DAY_MS;
		await wiki.notes.flushTurns();
		const ids = wiki.outbox();
		expect(ids).toHaveLength(2);
		expect(ids[0]).toMatch(/^jabbu-turns-[0-9a-f]{10}-20270115$/);
		expect(ids[1]).toMatch(/^jabbu-turns-[0-9a-f]{10}-20270115-2$/);
		const first = wiki.read(ids[0] as string).summary;
		const second = wiki.read(ids[1] as string).summary;
		expect(first).toContain("feat: 턴 01");
		expect(first).toContain("feat: 턴 20");
		expect(first).not.toContain("feat: 턴 21");
		expect(first).toContain("턴 20개");
		expect(second).toContain("feat: 턴 21");
		expect(second).toContain("feat: 턴 25");
		expect(second).not.toContain("feat: 턴 20");
		expect(second).toContain("턴 5개");
		expect(store.listUnsentWikiTurns()).toEqual([]);
	});

	test("AC3: DM turns and thread-less channel turns of a day each become one note, after the day", async () => {
		const repo = makeRepo(repos);
		await wiki.notes.recordTurn({
			originKey: DM_ORIGIN,
			opRef: "op1",
			threadRef: "200000000000000001:400000000000000001",
			rows: [commitTurn(repo, "fix: 하나")],
		});
		await talk({ origin: DM_ORIGIN, op: "op2", threadRef: "200000000000000001:400000000000000002", answer: LONG });
		await talk({ origin: CHANNEL_ORIGIN, op: "op3", threadRef: "300000000000000001:500000000000000001", answer: LONG });
		await talk({ origin: CHANNEL_ORIGIN, op: "op4", threadRef: "300000000000000001:500000000000000002", answer: LONG });
		// Same day: neither group goes out yet, DMs included.
		await wiki.notes.flushTurns();
		expect(wiki.outbox()).toEqual([]);

		now += DAY_MS;
		await wiki.notes.flushTurns();
		const notes = wiki.outbox().map((id) => wiki.read(id));
		expect(notes).toHaveLength(2);
		const dm = notes.find((note) => note.summary.includes("fix: 하나"));
		const channel = notes.find((note) => note.summary.includes("요청 op3"));
		expect(dm?.summary).toContain("요청 op2");
		expect(dm?.summary).toContain("### 대화 (턴 2개)");
		expect(channel?.summary).toContain("요청 op4");
		expect(channel?.summary).toContain("### 대화 (턴 2개)");
		expect(store.listUnsentWikiTurns()).toEqual([]);
	});

	test("AC-3: a turn in a lane's or a [TASK]'s own origin and a turn that did not commit are left out", async () => {
		const repo = makeRepo(repos);
		store.tasks.register({
			title: "t",
			risk: "L1",
			originKey: THREAD_ORIGIN,
			threadRef: THREAD_REF,
			host: null,
			repo,
			acceptance: acceptanceItems(["x"]),
		});
		await wiki.notes.recordTurn({
			originKey: THREAD_ORIGIN,
			opRef: "op1",
			threadRef: THREAD_REF,
			rows: [commitTurn(repo, "feat: task thread")],
		});
		await wiki.notes.recordTurn({
			originKey: "lane/L-20270115-01",
			opRef: "op1",
			threadRef: "200000000000000001:400000000000000001",
			rows: [commitTurn(repo, "feat: lane")],
		});
		const head = git(repo, "rev-parse", "HEAD");
		await wiki.notes.recordTurn({
			originKey: "discord/dm/200000000000000001",
			opRef: "op2",
			threadRef: "200000000000000001:400000000000000002",
			rows: [{ repo, headBefore: head, headAfter: head, endedAt: now }],
		});
		// AC3: an answered substantive turn of a [TASK]'s or a lane's own thread is left out as well.
		await talk({ origin: THREAD_ORIGIN, op: "op3", threadRef: THREAD_REF, answer: LONG });
		await talk({ origin: "lane/L-20270115-01", op: "op4", threadRef: THREAD_REF, answer: LONG });
		const laneOrigin = "discord/ch/300000000000000002/t/400000000000000200";
		store.insertLane({
			name: "L-20270115-02",
			title: "lane",
			threadRef: "300000000000000002:400000000000000200",
			originKey: laneOrigin,
			cwd: repo,
			sessionDir: join(home.dir, "lane-session"),
			meta: { startedAt: 0, lastProgressAt: 0, steerSeq: 0 },
		});
		await talk({ origin: laneOrigin, op: "op5", threadRef: "300000000000000002:400000000000000200", answer: LONG });
		expect(store.listUnsentWikiTurns()).toEqual([]);
		now += DAY_MS;
		await wiki.notes.flushTurns();
		expect(wiki.outbox()).toEqual([]);
	});
});

describe("thread notes of answered turns", () => {
	test("AC1: an answered turn without commits is kept from 300 characters of body outside card fences", async () => {
		await talk({ origin: DM_ORIGIN, op: "op1", threadRef: "200000000000000001:1", answer: "가".repeat(300) });
		await talk({ origin: DM_ORIGIN, op: "op2", threadRef: "200000000000000001:2", answer: "나".repeat(299) });
		const card = `\`\`\`card\n${JSON.stringify({ text: "다".repeat(400) })}\n\`\`\``;
		await talk({
			origin: DM_ORIGIN,
			op: "op3",
			threadRef: "200000000000000001:3",
			answer: `${"라".repeat(200)}\n${card}`,
		});
		await talk({ origin: DM_ORIGIN, op: "op4", threadRef: "200000000000000001:4", answer: LONG, answered: false });
		const rows = store.listUnsentWikiTurns();
		expect(rows.map((row) => row.opRef)).toEqual(["op1"]);
		expect(rows[0]?.repo).toBe("");
		expect(rows[0]?.commits).toEqual([]);
	});

	test("AC2: request and answer keep their lines; the answer is cut at 6,000 characters, whole emoji, secrets masked", async () => {
		const head = "답 첫 줄\n\n답 셋째 줄 sk-TEST0000000000000000000000\n";
		// The cut keeps 5,995 characters of the masked text and `…(잘림)`: the emoji straddles that edge and is dropped whole.
		const fill = 5994 - redact(head).length;
		const answer = `${head}${"나".repeat(fill)}😀${"꼬리".repeat(100)}`;
		await talk({
			origin: DM_ORIGIN,
			op: "op1",
			threadRef: "200000000000000001:1",
			inbound: "요청 첫 줄\n요청 둘째 줄 sk-TEST1111111111111111111111",
			answer,
		});
		now += DAY_MS;
		await wiki.notes.flushTurns();
		const [id] = wiki.outbox();
		const { summary, title } = wiki.read(id as string);
		expect(summary).toContain("**1. 요청**: 요청 첫 줄\n요청 둘째 줄 [REDACTED]");
		expect(summary).toContain("**응답**:\n답 첫 줄\n\n답 셋째 줄 [REDACTED]\n");
		expect(summary).toContain(`${"나".repeat(fill)}…(잘림)`);
		expect(summary).not.toContain("꼬리");
		expect(summary).not.toContain("sk-TEST");
		expect(summary).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
		expect(title).toBe("대화 작업: 요청 첫 줄 요청 둘째 줄 [REDACTED]");
	});

	test("AC4: a day over 20,480 bytes is cut at turn edges; a failed second chunk is retried without the first", async () => {
		wiki.remove();
		wiki = wikiFixture(store, { now: () => now, spawnFails: (n) => n === 2 });
		for (let i = 1; i <= 8; i += 1)
			await talk({ origin: DM_ORIGIN, op: `op${i}`, threadRef: `200000000000000001:${i}`, answer: "가".repeat(2000) });
		now += DAY_MS;
		await wiki.notes.flushTurns();
		// The second chunk's sweep failed: its rows stay unsent, and nothing after it went out.
		const first = wiki.outbox();
		expect(first).toHaveLength(2);
		const [base] = first;
		expect(base).toMatch(/^jabbu-turns-[0-9a-f]{10}-20270115$/);
		expect(store.wikiNoteState(base as string)).toEqual({ state: "sent" });
		expect(store.wikiNoteState(`${base}-2`)).toBeUndefined();
		const unsent = store.listUnsentWikiTurns().length;
		expect(unsent).toBeGreaterThan(0);
		expect(unsent).toBeLessThan(8);
		const sent = wiki.read(base as string).summary;
		expect(Buffer.byteLength(sent, "utf8")).toBeLessThanOrEqual(20_480);
		expect(sent).toContain(`### 대화 (턴 ${8 - unsent}개)`);
		for (const id of first) rmSync(join(wiki.config?.agentDir ?? "", "wiki-outbox", `${id}.json`));

		await wiki.notes.flushTurns();
		const rest = wiki.outbox();
		expect(rest).not.toContain(base as string);
		expect(rest[0]).toBe(`${base}-2`);
		expect(rest.length).toBeGreaterThanOrEqual(2);
		expect(store.listUnsentWikiTurns()).toEqual([]);
		let turns = 8 - unsent;
		for (const id of rest) {
			const { summary } = wiki.read(id);
			expect(Buffer.byteLength(summary, "utf8")).toBeLessThanOrEqual(20_480);
			turns += Number(/### 대화 \(턴 (\d+)개\)/.exec(summary)?.[1]);
		}
		expect(turns).toBe(8);
	});

	test("AC4: one turn over 20,480 bytes is a note of its own", async () => {
		const answer = "가".repeat(7000);
		await talk({ origin: DM_ORIGIN, op: "op1", threadRef: "200000000000000001:1", inbound: "나".repeat(1000), answer });
		await talk({ origin: DM_ORIGIN, op: "op2", threadRef: "200000000000000001:2", answer: LONG });
		now += DAY_MS;
		await wiki.notes.flushTurns();
		const notes = wiki.outbox().map((id) => wiki.read(id).summary);
		expect(notes).toHaveLength(2);
		expect(notes[0]).toContain("### 대화 (턴 1개)");
		expect(Buffer.byteLength(notes[0] as string, "utf8")).toBeGreaterThan(20_480);
		expect(notes[1]).toContain("요청 op2");
	});

	test("AC6: no line of the note starts a `#`/`##` heading; the source is `### 출처`", async () => {
		await talk({
			origin: DM_ORIGIN,
			op: "op1",
			threadRef: "200000000000000001:1",
			inbound: "## 요청 제목\n# 큰 제목",
			answer: `## 결론\n본문\n# 큰\n### 작은\n#### 더 작은\n${LONG}`,
		});
		now += DAY_MS;
		await wiki.notes.flushTurns();
		const [id] = wiki.outbox();
		const { summary } = wiki.read(id as string);
		expect(summary).not.toMatch(/^##? /m);
		expect(summary).toContain("\n### 결론\n본문\n### 큰\n### 작은\n#### 더 작은\n");
		expect(summary).toContain("### 요청 제목\n### 큰 제목");
		expect(summary).toMatch(/\n### 출처\n- 스레드 200000000000000001:1 · 날짜 20270115 · 턴 1 · 커밋 0$/);
	});

	test("AC7: no commit repository means the default project without git; commits pick their repository; two repositories are one turn", async () => {
		const gitRuns: string[][] = [];
		wiki.remove();
		wiki = wikiFixture(store, {
			now: () => now,
			run: (argv, options) => {
				gitRuns.push([...argv]);
				return realProcessRunner(argv, options);
			},
		});
		await talk({ origin: DM_ORIGIN, op: "op1", threadRef: "200000000000000001:1", answer: LONG });
		now += DAY_MS;
		await wiki.notes.flushTurns();
		const [plain] = wiki.outbox();
		expect(wiki.read(plain as string).project).toBe("unassigned");
		expect(gitRuns).toEqual([]);

		const repoA = makeRepo(repos);
		const repoB = makeRepo(repos);
		await talk({
			origin: CHANNEL_ORIGIN,
			op: "op2",
			threadRef: "300000000000000001:1",
			answer: "짧은 답",
			rows: [commitTurn(repoA, "feat: A쪽"), commitTurn(repoB, "feat: B쪽")],
		});
		now += DAY_MS;
		await wiki.notes.flushTurns();
		const committed = wiki
			.outbox()
			.map((id) => wiki.read(id))
			.find((note) => note.summary.includes("feat: A쪽"));
		expect(committed?.project).toBe(repoA.split("/").pop() ?? "");
		expect(committed?.summary).toContain("feat: B쪽");
		expect(committed?.summary).toContain("### 대화 (턴 1개)");
		expect(committed?.summary).not.toContain("**2. 요청**");
		expect(committed?.summary).toContain("턴 1 · 커밋 2");
	});
});

describe("turnNoteRepos", () => {
	const client = "/x/wiki-client";
	test("wikiNotes.repos first, then taskAutoLand.repos; nothing without wikiNotes", () => {
		expect(turnNoteRepos({ wikiNotes: { client, repos: ["/r/a"] }, taskAutoLand: { repos: ["/r/b"] } })).toEqual([
			"/r/a",
		]);
		expect(turnNoteRepos({ wikiNotes: { client, repos: [] }, taskAutoLand: { repos: ["/r/b"] } })).toEqual(["/r/b"]);
		expect(turnNoteRepos({ wikiNotes: { client } })).toEqual([]);
		expect(turnNoteRepos({ taskAutoLand: { repos: ["/r/b"] } })).toEqual([]);
		expect(turnNoteRepos({ wikiNotes: { client, turns: false }, taskAutoLand: { repos: ["/r/b"] } })).toEqual([]);
	});
});

describe("wikiNotes.turns false", () => {
	test("a committing turn records no row and a pending row is not written", async () => {
		const repo = makeRepo(repos);
		await wiki.notes.recordTurn({
			originKey: THREAD_ORIGIN,
			opRef: "op1",
			threadRef: THREAD_REF,
			rows: [commitTurn(repo, "feat: 켜진 동안")],
		});
		expect(store.listUnsentWikiTurns()).toHaveLength(1);
		wiki.config = { ...(wiki.config as NonNullable<typeof wiki.config>), turns: false };
		await wiki.notes.recordTurn({
			originKey: THREAD_ORIGIN,
			opRef: "op2",
			threadRef: THREAD_REF,
			rows: [commitTurn(repo, "feat: 꺼진 뒤")],
		});
		expect(store.listUnsentWikiTurns()).toHaveLength(1);
		now += DAY_MS;
		await wiki.notes.flushTurns();
		expect(wiki.outbox()).toEqual([]);
	});
});

describe("wiki turn notes from turn HEADs (daemon wiring)", () => {
	const ORIGIN = `discord/dm/${OWNER_DM}`;
	let transport: WaitingDiscordTransport;
	let daemon: Daemon | undefined;
	let instance: FakeOmpDriver;

	beforeEach(() => {
		transport = new WaitingDiscordTransport();
		daemon = undefined;
	});
	afterEach(async () => {
		await daemon?.stop();
	});

	async function boot(config: JabbuConfig, driver: FakeOmpDriverOptions = {}): Promise<Daemon> {
		instance = new FakeOmpDriver({ ...driver, sessionDir: join(home.dir, "s"), store: new FakeSessionStore() });
		const d = new Daemon({
			...daemonTestOptions(),
			config,
			channels: [discordBinding(transport)],
			clock: { now: () => Date.now() },
			log: createLogger({ sink: () => undefined, clock: { now: () => Date.now() }, redact: (text) => text }),
			ompVersion: "omp-test 0",
			bootId: "boot",
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			taskSweepMs: 0,
			driverFactory: () => instance,
		});
		daemon = d;
		await d.start();
		return d;
	}

	/** A bounded hop-by-hop wait (one macrotask per hop, no fixed delay) until `ready` holds. */
	async function until(ready: () => boolean, what: string, hops = 2000): Promise<void> {
		for (let hop = 0; hop < hops; hop += 1) {
			if (ready()) return;
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 0);
			await promise;
		}
		throw new Error(`never happened: ${what}`);
	}

	/** The fake driver's reply step commits in `repo`, between the before and after heads. */
	const committing = (repo: string): FakeOmpDriverOptions => ({
		respond: () => {
			writeFileSync(join(repo, "committed.txt"), "by the turn\n");
			git(repo, "add", "--", "committed.txt");
			git(repo, "commit", "-q", "-m", "feat: 대화 커밋");
			return "커밋했습니다";
		},
	});
	const wikiClient = () => join(home.dir, "wiki-client");

	test("wikiNotes.repos set: a committing chat turn becomes a wiki turn row", async () => {
		const repo = makeRepo(repos);
		const d = await boot({ ...home.config, wikiNotes: { client: wikiClient(), repos: [repo] } }, committing(repo));
		await d.inject({ origin: ORIGIN, asOwner: true, text: "커밋해줘" });
		await transport.waitForPosts((text) => text.startsWith("커밋했습니다"));
		await until(() => d.store.listUnsentWikiTurns().length > 0, "the turn's wiki row");
		const [row] = d.store.listUnsentWikiTurns();
		expect(row?.repo).toBe(repo);
		expect(row?.inbound).toBe("커밋해줘");
		expect(row?.commits.map((commit) => commit.subject)).toEqual(["feat: 대화 커밋"]);
	});

	test("AC1: an answered chat turn without commits or repositories is kept from 300 characters of answer", async () => {
		let turn = 0;
		const d = await boot(
			{ ...home.config, wikiNotes: { client: wikiClient() } },
			{
				respond: () => {
					turn += 1;
					return turn === 1 ? "짧은 답" : `긴 답 ${"가".repeat(300)}`;
				},
			},
		);
		await d.inject({ origin: ORIGIN, asOwner: true, text: "짧게 답해줘" });
		await d.inject({ origin: ORIGIN, asOwner: true, text: "길게 답해줘" });
		// Turns run one after another: once the second turn's row is there, the first one's chance has passed.
		await until(() => d.store.listUnsentWikiTurns().length > 0, "the long turn's wiki row");
		const rows = d.store.listUnsentWikiTurns();
		expect(rows.map((row) => row.inbound)).toEqual(["길게 답해줘"]);
		expect(rows[0]?.repo).toBe("");
		expect(rows[0]?.groupKey).toBe(`dm:${ORIGIN}`);
	});

	test("AC1: a failed chat turn without commits leaves no wiki row", async () => {
		const d = await boot(
			{ ...home.config, wikiNotes: { client: wikiClient() } },
			{ holdTurns: true, respond: () => `긴 답 ${"가".repeat(300)}` },
		);
		await d.inject({ origin: ORIGIN, asOwner: true, text: "실패할 턴" });
		await until(() => d.store.listInbound({ originKey: ORIGIN, state: "dispatched" }).length === 1, "the first turn");
		await instance.abort();
		await transport.waitForPosts((text) => text.startsWith("[turn failed]"));
		await d.inject({ origin: ORIGIN, asOwner: true, text: "성공할 턴" });
		await until(() => instance.calls.filter((call) => call.startsWith("prompt:")).length === 2, "the second turn");
		instance.release();
		await until(() => d.store.listUnsentWikiTurns().length > 0, "the second turn's wiki row");
		expect(d.store.listUnsentWikiTurns().map((row) => row.inbound)).toEqual(["성공할 턴"]);
	});

	test("refuses a failed or aborted turn with no commit", async () => {
		const d = await boot(
			{ ...home.config, wikiNotes: { client: wikiClient() } },
			{ holdTurns: true, respond: () => `긴 답 ${"가".repeat(400)}` },
		);
		// Every turn's answer is long here, an aborted or crashed one too: only the mailbox's `answered` keeps them out.
		const turnTexts = d.store.turnTexts.bind(d.store);
		spyOn(d.store, "turnTexts").mockImplementation((origin, op) => ({ ...turnTexts(origin, op), conclusion: LONG }));
		const prompted = (text: string) =>
			instance.calls.includes(`prompt:${injectTargetLine(ORIGIN, text)}\n\n[현재 요청]\n${text}`);
		await d.inject({ origin: ORIGIN, asOwner: true, text: "중단될 턴" });
		await until(() => prompted("중단될 턴"), "the aborted turn's prompt");
		await instance.abort();
		await transport.waitForPosts((text) => text.startsWith("[turn failed]"));
		await d.inject({ origin: ORIGIN, asOwner: true, text: "죽을 턴" });
		await until(() => prompted("죽을 턴"), "the crashed turn's prompt");
		instance.crash(137);
		await d.inject({ origin: ORIGIN, asOwner: true, text: "성공할 턴" });
		await until(() => prompted("성공할 턴"), "the completed turn's prompt");
		instance.release();
		await until(() => d.store.listUnsentWikiTurns().length > 0, "the completed turn's wiki row");
		const rows = d.store.listUnsentWikiTurns();
		expect(rows.map((row) => row.inbound)).toEqual(["성공할 턴"]);
		expect(rows.map((row) => row.repo)).toEqual([""]);
	});

	test("the turn's before-HEADs are persisted while it runs and dropped once its commits are recorded", async () => {
		const repo = makeRepo(repos);
		let seenDuringTurn: string[] = [];
		const d = await boot(
			{ ...home.config, wikiNotes: { client: wikiClient(), repos: [repo] } },
			{
				// The tool call's macrotask hop runs after the mailbox recorded the turn (and persisted its heads).
				toolCalls: [{ name: "bash" }],
				respond: () => {
					seenDuringTurn = daemon?.store.listCursorKeys("wiki-turn-heads:") ?? [];
					writeFileSync(join(repo, "committed.txt"), "by the turn\n");
					git(repo, "add", "--", "committed.txt");
					git(repo, "commit", "-q", "-m", "feat: 대화 커밋");
					return "커밋했습니다";
				},
			},
		);
		await d.inject({ origin: ORIGIN, asOwner: true, text: "커밋해줘" });
		await transport.waitForPosts((text) => text.startsWith("커밋했습니다"));
		expect(seenDuringTurn).toHaveLength(1);
		await until(() => d.store.listUnsentWikiTurns().length > 0, "the turn's wiki row");
		expect(d.store.listCursorKeys("wiki-turn-heads:")).toEqual([]);
	});

	test("wikiNotes without repos falls back to taskAutoLand.repos", async () => {
		const repo = makeRepo(repos);
		const d = await boot(
			{ ...home.config, wikiNotes: { client: wikiClient() }, taskAutoLand: { repos: [repo] } },
			committing(repo),
		);
		await d.inject({ origin: ORIGIN, asOwner: true, text: "커밋해줘" });
		await transport.waitForPosts((text) => text.startsWith("커밋했습니다"));
		await until(() => d.store.listUnsentWikiTurns().length > 0, "the turn's wiki row");
		expect(d.store.listUnsentWikiTurns().map((row) => row.repo)).toEqual([repo]);
	});

	test("no wikiNotes: a committing chat turn starts no git and leaves no wiki row", async () => {
		const repo = makeRepo(repos);
		let turn = 0;
		const d = await boot(
			{ ...home.config, taskAutoLand: { repos: [repo] } },
			{
				respond: () => {
					turn += 1;
					writeFileSync(join(repo, `turn-${turn}.txt`), "by the turn\n");
					git(repo, "add", "--", `turn-${turn}.txt`);
					git(repo, "commit", "-q", "-m", `feat: 턴 ${turn}`);
					return `답 ${turn}`;
				},
			},
		);
		const spawn = spyOn(Bun, "spawn");
		try {
			await d.inject({ origin: ORIGIN, asOwner: true, text: "커밋해줘" });
			// The second answer comes after the first turn's after-heads step ran: nothing of the first turn is still pending.
			await d.inject({ origin: ORIGIN, asOwner: true, text: "또 커밋해줘" });
			await transport.waitForPosts((text) => text.startsWith("답 2"));
			const gitRuns = spawn.mock.calls.filter(([cmd]) => Array.isArray(cmd) && cmd[0] === "git");
			expect(gitRuns).toEqual([]);
		} finally {
			spawn.mockRestore();
		}
		expect(d.store.listUnsentWikiTurns()).toEqual([]);
	});

	test("turnTexts takes the conclusion from the answer's first part, not its tail", () => {
		store.recordAnswer({
			originKey: THREAD_ORIGIN,
			opRef: "op-conclusion",
			threadRef: THREAD_REF,
			parts: ["결론: 커밋했습니다", "세부: 파일 3개, 테스트 통과"],
		});
		expect(store.turnTexts(THREAD_ORIGIN, "op-conclusion").conclusion).toBe("결론: 커밋했습니다");
	});
});
