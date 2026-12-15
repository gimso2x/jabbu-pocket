import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { LiveTurn, type LiveView } from "../src/core/live-turn";
import { ContextMemory } from "../src/core/mailbox-context";
import { originDirName } from "../src/core/origin-dir";
import { clearContextLoad, withContextLoad } from "../src/dashboard/context-load";
import {
	COST_LEDGER_TTL_MS,
	clearCostLedgerCache,
	readCostLedger,
	updateCostLedger,
} from "../src/dashboard/cost-ledger";
import {
	findOverlaps,
	type OverlapSession,
	overlapView,
	readEditOverlaps,
	readWrites,
	shownOverlaps,
} from "../src/dashboard/edit-overlap";
import { SCRIPT } from "../src/dashboard/html";
import { inboxAttention } from "../src/dashboard/inbox";
import { renderDashboardMain } from "../src/dashboard/main-view";
import { closeReadDbs } from "../src/dashboard/read-db";
import {
	buildSnapshot,
	type DashboardSnapshot,
	type SnapshotDeps,
	type TaskInfo,
	type ThreadInfo as ThreadInfoFromSnapshot,
} from "../src/dashboard/snapshot";
import { STYLE } from "../src/dashboard/style";
import { turnOf } from "../src/dashboard/turn";
import type { ThreadInfo } from "../src/dashboard/turn-board";
import type { OmpState } from "../src/omp/driver";
import { openStore } from "../src/store/db";
import { stubSnapshotDeps } from "./helpers/dashboard-snapshot";
import { useTempDirs } from "./helpers/tracked-temp-dir";

afterEach(closeReadDbs);

// T-20261125-08 item 3: the thread card's context bar — from the daemon's `live` answer for a running turn, from the
// session file's last assistant usage (with a window a `live` answer taught) for an ended one; tones at 79/80/90%.
describe("dashboard-context-load", () => {
	const tempDir = useTempDirs();

	const NOW = Date.parse("2026-11-25T03:00:00Z");
	const ORIGIN = "discord/ch/300000000000000001/t/100000000000000001";
	const WINDOW = 100_000;

	let home: string;
	beforeEach(() => {
		home = tempDir("jabbu-context-load-");
		clearContextLoad();
	});
	/** A home with one conversation: its session file ends with an assistant message using `tokens` context tokens. */
	function seed(state: "dispatched" | "answered", tokens: number): void {
		const dbPath = join(home, "jabbu.db");
		openStore({ timezone: "Asia/Seoul", path: dbPath, clock: { now: () => NOW }, redact: (text) => text }).close();
		const dir = join(home, "sessions", encodeURIComponent(ORIGIN));
		mkdirSync(dir, { recursive: true });
		const message = (usage: unknown): string =>
			`${JSON.stringify({ type: "message", message: { role: "assistant", provider: "p", model: "m", usage } })}\n`;
		// The last call is cut three ways (input, cache read, cache write); an error reply with no usage follows it.
		writeFileSync(
			join(dir, "s.jsonl"),
			message({ input: 5, cacheRead: 5, cacheWrite: 5, output: 9 }) +
				message({ input: 1000, cacheRead: tokens - 1500, cacheWrite: 500, output: 3 }) +
				message({ input: 0, cacheRead: 0, cacheWrite: 0 }),
		);
		const db = new Database(dbPath, { strict: true });
		db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, ?, ?)", [ORIGIN, dir, NOW]);
		db.run(
			`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, dispatched_at, last_event_at, thread_ref)
		 VALUES ('m0', ?, 1, '요청', ?, ?, ?, ?, 'ch:1')`,
			[ORIGIN, state, NOW - 60_000, NOW - 60_000, NOW - 30_000],
		);
		db.close();
	}

	function finish(state: "answered" | "failed_notified" = "answered"): void {
		const db = new Database(join(home, "jabbu.db"), { strict: true });
		db.run("UPDATE inbound SET state = ?", [state]);
		db.close();
	}

	/** `live` answers with `context` (or a bare view, or null); every other op fails like a missing daemon. */
	function deps(live: unknown): SnapshotDeps {
		return stubSnapshotDeps({
			homeDir: home,
			now: () => NOW,
			usageLimits: true,
			callDaemon: async (_socket, request) => {
				if (live === undefined || opOf(request) !== "live") throw new Error("no daemon");
				return { ok: true, live };
			},
		});
	}

	const opOf = (request: unknown): unknown =>
		typeof request === "object" && request !== null && "op" in request ? request.op : undefined;
	const context = (tokens: number | null, window = WINDOW, percent: number | null = null) => ({
		context: { tokens, window, percent },
	});
	const view = (extra: object) => ({ seq: 1, inboundId: "m0", text: "", running: [], done: [], ...extra });

	const turnsOf = (snapshot: DashboardSnapshot) => {
		if (!snapshot.turns.ok) throw new Error(snapshot.turns.error);
		return snapshot.turns.threads;
	};
	const barOf = (html: string): string =>
		/<span class="limit-row[^"]*" title="컨텍스트[\s\S]*?<\/b><\/span>/.exec(html)?.[0] ?? "";
	const tone = (html: string): string =>
		/class="limit-row( is-warn| is-danger)?"/.exec(barOf(html))?.[1]?.trim() ?? "none";

	describe("context bar", () => {
		test("a running turn's live context draws the bar: 79% plain, 80% warn, 90% danger", async () => {
			for (const [percent, expected] of [
				[79, "none"],
				[80, "is-warn"],
				[90, "is-danger"],
			] as const) {
				clearContextLoad();
				rmSync(join(home, "jabbu.db"), { force: true });
				seed("dispatched", 1000);
				const snapshot = await buildSnapshot(deps(view(context((percent * WINDOW) / 100, WINDOW, percent))));
				expect(turnsOf(snapshot)[0]?.context?.percent).toBe(percent);
				const html = renderDashboardMain(snapshot, undefined, NOW, { view: "turns" });
				expect(tone(html)).toBe(expected);
				expect(barOf(html)).toContain(`aria-label="컨텍스트 ${percent}%"`);
				expect(barOf(html)).toContain(`style="width:${percent}%"`);
			}
		});

		test("an ended attention turn's bar comes from the last assistant usage and the window a live answer taught", async () => {
			for (const [tokens, expected] of [
				[79_000, "none"],
				[80_000, "is-warn"],
				[90_000, "is-danger"],
			] as const) {
				clearContextLoad();
				rmSync(join(home, "jabbu.db"), { force: true });
				seed("dispatched", tokens);
				await buildSnapshot(deps(view(context(1, WINDOW, 1))));
				finish("failed_notified");
				const snapshot = await buildSnapshot(deps(undefined));
				expect(turnsOf(snapshot)[0]?.context).toEqual({ tokens, percent: (tokens / WINDOW) * 100 });
				expect(tone(renderDashboardMain(snapshot, undefined, NOW, { view: "turns" }))).toBe(expected);
			}
		});

		test("a long tool result after the last usage is skipped: the bar keeps the same tokens", async () => {
			clearContextLoad();
			seed("dispatched", 40_000);
			// The run's tool output lands after the last assistant message: long, and with no usage to find.
			const toolResult = JSON.stringify({
				type: "message",
				message: { role: "toolResult", content: [{ type: "text", text: "가".repeat(20_000) }] },
			});
			appendFileSync(join(home, "sessions", encodeURIComponent(ORIGIN), "s.jsonl"), `${toolResult}\n`);
			await buildSnapshot(deps(view(context(1, WINDOW, 1))));
			finish("failed_notified");
			const snapshot = await buildSnapshot(deps(undefined));
			expect(turnsOf(snapshot)[0]?.context).toEqual({ tokens: 40_000, percent: 40 });
		});

		test("done cards compute context load in the snapshot but hide the bar in SSR and client renders", async () => {
			seed("dispatched", 90_000);
			await buildSnapshot(deps(view(context(1, WINDOW, 1))));
			finish("answered");
			const snapshot = await buildSnapshot(deps(undefined));
			expect(turnsOf(snapshot)[0]?.column).toBe("done");
			expect(turnsOf(snapshot)[0]?.context).toEqual({ tokens: 90_000, percent: 90 });
			const server = renderDashboardMain(snapshot, undefined, NOW, { view: "turns" });
			expect(barOf(server)).toBe("");
			const client = new Function("document", "setInterval", `${SCRIPT}\nreturn renderDashboardMain;`)(
				{ getElementById: () => ({}) },
				() => 0,
			) as typeof renderDashboardMain;
			expect(barOf(client(snapshot, undefined, NOW, { view: "turns" }))).toBe("");
		});

		test("card-meta overrides .limit-row's 4-column grid so the context bar stays inside the card", () => {
			expect(STYLE).toContain(".card-meta .limit-row { display: inline-flex;");
			expect(STYLE).toMatch(/\.card-meta \.limit-row \.meter\s*\{[^}]*width:\s*48px/);
		});

		test("no bar without a value: unknown window, tokens omp does not know yet, no live view", async () => {
			seed("answered", 90_000);
			const noWindow = await buildSnapshot(deps(undefined));
			expect(turnsOf(noWindow)[0]?.context).toBeUndefined();
			expect(barOf(renderDashboardMain(noWindow, undefined, NOW, { view: "turns" }))).toBe("");

			rmSync(join(home, "jabbu.db"), { force: true });
			seed("dispatched", 90_000);
			const unknownTokens = await buildSnapshot(deps(view(context(null, WINDOW, null))));
			expect(turnsOf(unknownTokens)[0]?.context).toBeUndefined();
			// Tokens unknown right now but the window known: the session file's last usage still fills the bar.
			expect(turnsOf(await buildSnapshot(deps(null)))[0]?.context?.percent).toBe(90);
			clearContextLoad();
			expect(turnsOf(await buildSnapshot(deps(null)))[0]?.context).toBeUndefined();
		});

		test("the daemon is asked only when usageLimits is true", async () => {
			seed("dispatched", 1000);
			const asked: unknown[] = [];
			const base = deps(view(context(50_000, WINDOW, 50)));
			const snapshot = await buildSnapshot({
				...base,
				usageLimits: false,
				callDaemon: async (socket, request, timeout) => {
					asked.push(request);
					return base.callDaemon(socket, request, timeout);
				},
			});
			expect(asked.some((request) => opOf(request) === "live")).toBe(false);
			expect(turnsOf(snapshot)[0]?.context).toBeUndefined();
		});

		test("past 200k tokens the share carries `200k+`", async () => {
			seed("dispatched", 1000);
			const snapshot = await buildSnapshot(deps(view(context(250_000, 1_000_000, 25))));
			const html = renderDashboardMain(snapshot, undefined, NOW, { view: "turns" });
			expect(barOf(html)).toContain("25% · 200k+</b>");
			expect(tone(html)).toBe("none");
			const small = await buildSnapshot(deps(view(context(200_000, 1_000_000, 20))));
			expect(barOf(renderDashboardMain(small, undefined, NOW, { view: "turns" }))).toContain("20%</b>");
		});

		test("the page script draws the same bar without an exception", async () => {
			seed("dispatched", 1000);
			const snapshot = await buildSnapshot(deps(view(context(260_000, 1_000_000, 91))));
			const server = renderDashboardMain(snapshot, undefined, NOW, { view: "turns" });
			const client = new Function("document", "setInterval", `${SCRIPT}\nreturn renderDashboardMain;`)(
				{ getElementById: () => ({}) },
				() => 0,
			) as typeof renderDashboardMain;
			expect(() => client(snapshot, undefined, NOW, { view: "turns" })).not.toThrow();
			expect(barOf(server)).toContain("200k+");
			expect(client(snapshot, undefined, NOW, { view: "turns" })).toBe(server);
		});

		test("windows cache evicts the oldest origin past 1000 entries", async () => {
			const dbPath = join(home, "jabbu.db");
			openStore({ timezone: "Asia/Seoul", path: dbPath, clock: { now: () => NOW }, redact: (text) => text }).close();
			const dir = join(home, "sessions", "shared");
			mkdirSync(dir, { recursive: true });
			writeFileSync(
				join(dir, "s.jsonl"),
				`${JSON.stringify({
					type: "message",
					message: {
						role: "assistant",
						provider: "p",
						model: "m",
						usage: { input: 50_000, cacheRead: 0, cacheWrite: 0 },
					},
				})}\n`,
			);
			const origin0 = "discord/ch/300000000000000001/t/0";
			const originLast = "discord/ch/300000000000000001/t/1004";
			const db = new Database(dbPath, { strict: true });
			db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, ?, ?)", [
				origin0,
				dir,
				NOW,
			]);
			db.run("INSERT INTO origins (origin_key, epoch, session_dir, updated_at) VALUES (?, 1, ?, ?)", [
				originLast,
				dir,
				NOW,
			]);
			db.close();

			const mkThread = (originKey: string, openCount: number): ThreadInfo => ({
				originKey,
				threadRef: "ch:1",
				kind: "message",
				title: "t",
				column: openCount > 0 ? "working" : "done",
				latest: {
					inboundId: 1,
					state: openCount > 0 ? "dispatched" : "answered",
					createdAt: "2026-11-25T03:00:00Z",
					preview: "x",
					ageMs: 1_000,
					silentMs: 1_000,
					stalled: false,
					waitReason: null,
				},
				turnCount: 1,
				openCount,
				runCount: openCount,
				pendingCount: 0,
				stalledCount: 0,
				updatedAt: "2026-11-25T03:00:00Z",
				recent: [],
			});

			const ro = new Database(dbPath, { readonly: true, strict: true });
			try {
				const batch = Array.from({ length: 1005 }, (_, i) => mkThread(`discord/ch/300000000000000001/t/${i}`, 1));
				await withContextLoad({ threads: batch }, ro, {
					homeDir: home,
					usageLimits: true,
					callDaemon: async () => ({ ok: true, live: { context: { tokens: 1_000, window: WINDOW, percent: 1 } } }),
				});
				const checked = await withContextLoad({ threads: [mkThread(origin0, 0), mkThread(originLast, 0)] }, ro, {
					homeDir: home,
					usageLimits: false,
					callDaemon: async () => {
						throw new Error("should not call daemon");
					},
				});
				expect(checked.threads[0]?.context).toBeUndefined();
				expect(checked.threads[1]?.context).toEqual({ tokens: 50_000, percent: 50 });
			} finally {
				ro.close();
			}
		});
	});

	describe("mailbox live context", () => {
		const state = (over: Partial<OmpState>): OmpState =>
			({ sessionId: "s", idle: true, settled: true, queuedMessageCount: 0, messageCount: 0, ...over }) as OmpState;
		const live = (): LiveView | null => {
			const turn = new LiveTurn({ now: () => NOW } as never, "m0");
			turn.feed({ type: "message_update", message: { content: [{ type: "text", text: "hi" }] } } as never);
			return turn.view();
		};

		test("the context a state() call answered rides on the live view; no call is made for it", async () => {
			const memory = new ContextMemory();
			let calls = 0;
			const driver = {
				state: async () => {
					calls += 1;
					return state({ context: { tokens: 42_000, window: WINDOW, percent: 42 } });
				},
			};
			memory.watch(driver as never);
			expect(memory.attach(live())?.context).toBeUndefined();
			await driver.state();
			expect(calls).toBe(1);
			expect(memory.attach(live())?.context).toEqual({ tokens: 42_000, window: WINDOW, percent: 42 });
			expect(calls).toBe(1);
			expect(memory.attach(null)).toBeNull();
		});

		test("an answer without context keeps the last one; a new child forgets it", async () => {
			const memory = new ContextMemory();
			const answers = [state({ context: { tokens: 1, window: WINDOW, percent: 1 } }), state({})];
			const driver = { state: async () => answers.shift() as OmpState };
			memory.watch(driver as never);
			await driver.state();
			await driver.state();
			expect(memory.attach(live())?.context?.tokens).toBe(1);
			memory.watch({ state: async () => state({}) } as never);
			expect(memory.attach(live())?.context).toBeUndefined();
		});

		test("an older state() answer resolving after a newer one does not overwrite it", async () => {
			const memory = new ContextMemory();
			const resolvers: Array<(answer: OmpState) => void> = [];
			const answers = [0, 1].map(
				() =>
					new Promise<OmpState>((resolve) => {
						resolvers.push(resolve);
					}),
			);
			const driver = { state: async () => answers.shift() as Promise<OmpState> };
			memory.watch(driver as never);
			const first = driver.state();
			const second = driver.state();
			resolvers[1]?.(state({ context: { tokens: 2, window: WINDOW, percent: 2 } }));
			await second;
			expect(memory.attach(live())?.context?.tokens).toBe(2);
			resolvers[0]?.(state({ context: { tokens: 1, window: WINDOW, percent: 1 } }));
			await first;
			expect(memory.attach(live())?.context?.tokens).toBe(2);
		});

		test("an in-flight answer of a replaced driver does not resurrect its context", async () => {
			const memory = new ContextMemory();
			let resolveOld: (answer: OmpState) => void = () => undefined;
			const old = new Promise<OmpState>((resolve) => {
				resolveOld = resolve;
			});
			const driver = { state: async () => old };
			memory.watch(driver as never);
			const pending = driver.state();
			memory.watch({ state: async () => state({}) } as never);
			expect(memory.attach(live())?.context).toBeUndefined();
			resolveOld(state({ context: { tokens: 9, window: WINDOW, percent: 9 } }));
			await pending;
			expect(memory.attach(live())?.context).toBeUndefined();
		});
	});
});

// T-20261125-08 item 2: sessions that edit the same file (15 min) or the same checkout (10 min).
describe("dashboard-edit-overlap", () => {
	const tempDir = useTempDirs();

	const NOW = Date.parse("2026-11-25T03:00:00Z");
	const MIN = 60_000;

	let root: string;
	beforeEach(() => {
		root = tempDir("edit-overlap-");
	});
	type Call = { tool: string; at: number; path?: string; paths?: string[]; command?: string };

	/** A session jsonl whose assistant messages hold one tool call each, as omp writes them. */
	function session(name: string, calls: Call[]): string {
		const file = join(root, `${name}.jsonl`);
		const lines = calls.map((call, index) =>
			JSON.stringify({
				type: "message",
				id: `${name}${index}`,
				timestamp: new Date(call.at).toISOString(),
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: `c${index}`,
							name: call.tool,
							arguments:
								call.command === undefined ? { path: call.path, paths: call.paths } : { command: call.command },
						},
					],
				},
			}),
		);
		writeFileSync(file, `${lines.join("\n")}\n`);
		utimesSync(file, NOW / 1000, NOW / 1000); // the fake clock: the file was last written "now"
		return file;
	}

	/** A plain checkout (`.git` directory) or a linked worktree (`.git` file) holding `src/`. */
	function checkout(name: string, worktree: boolean): string {
		const dir = join(root, name);
		mkdirSync(join(dir, "src"), { recursive: true });
		if (worktree) writeFileSync(join(dir, ".git"), "gitdir: /elsewhere/.git/worktrees/x\n");
		else mkdirSync(join(dir, ".git"));
		return dir;
	}

	const turn = (id: string, file: string, kind: OverlapSession["kind"] = "turn"): OverlapSession => ({
		id,
		kind,
		name: `n-${id}`,
		file,
	});

	describe("findOverlaps", () => {
		test("the same path written by two sessions within 15 minutes is a file overlap", () => {
			const repo = checkout("repo", false);
			const path = join(repo, "src/a.ts");
			const a = session("a", [{ tool: "edit", at: NOW - 14 * MIN, path }]);
			const b = session("b", [{ tool: "write", at: NOW - MIN, path }]);
			const found = findOverlaps([turn("a", a), turn("b", b)], NOW);
			expect(found.find((o) => o.kind === "file")).toMatchObject({ key: path });
			expect(found.find((o) => o.kind === "file")?.sessions.map((s) => s.id)).toEqual(["a", "b"]);
		});

		test("a write 16 minutes ago is no overlap", () => {
			const repo = checkout("repo", false);
			const path = join(repo, "src/a.ts");
			const a = session("a", [{ tool: "edit", at: NOW - 16 * MIN, path }]);
			const b = session("b", [{ tool: "edit", at: NOW - MIN, path }]);
			expect(findOverlaps([turn("a", a), turn("b", b)], NOW)).toEqual([]);
		});

		test("different worktrees are no repository overlap, even for the same relative file", () => {
			const one = checkout("wt1", true);
			const two = checkout("wt2", true);
			const a = session("a", [{ tool: "edit", at: NOW - MIN, path: join(one, "src/a.ts") }]);
			const b = session("b", [{ tool: "edit", at: NOW - MIN, path: join(two, "src/a.ts") }]);
			expect(findOverlaps([turn("a", a, "lane"), turn("b", b, "lane")], NOW)).toEqual([]);
		});

		test("two sessions in the same checkout overlap by repository, within 10 minutes only", () => {
			const repo = checkout("repo", false);
			const a = session("a", [{ tool: "edit", at: NOW - 9 * MIN, path: join(repo, "src/a.ts") }]);
			const b = session("b", [{ tool: "ast_edit", at: NOW - MIN, paths: [join(repo, "src/b.ts")] }]);
			const late = session("c", [{ tool: "edit", at: NOW - 11 * MIN, path: join(repo, "src/c.ts") }]);
			const found = findOverlaps([turn("a", a), turn("b", b), turn("c", late)], NOW);
			expect(found).toHaveLength(1);
			expect(found[0]).toMatchObject({ kind: "repo", key: repo });
			expect(found[0]?.sessions.map((s) => s.id)).toEqual(["a", "b"]);
		});

		test("bash and relative paths are not counted; a group of TASKs only is left to the sweeper", () => {
			const repo = checkout("repo", false);
			const path = join(repo, "src/a.ts");
			const a = session("a", [
				{ tool: "bash", at: NOW - MIN, command: `echo > ${path}` },
				{ tool: "edit", at: NOW - MIN, path: "src/a.ts" },
			]);
			const b = session("b", [{ tool: "edit", at: NOW - MIN, path }]);
			const c = session("c", [{ tool: "edit", at: NOW - MIN, path }]);
			expect(findOverlaps([turn("a", a), turn("b", b)], NOW)).toEqual([]);
			expect(findOverlaps([turn("t1", b, "task"), turn("t2", c, "task")], NOW)).toEqual([]);
			expect(findOverlaps([turn("t1", b, "task"), turn("l", c, "lane")], NOW).length).toBeGreaterThan(0);
		});

		test("the git calls are injectable", () => {
			const fake = { writesOf: () => [{ path: "/x/y.ts", at: NOW }], checkoutOf: () => "/x" };
			const found = findOverlaps([turn("a", "/a"), turn("b", "/b")], NOW, fake);
			expect(found.map((o) => [o.kind, o.key])).toEqual([
				["file", "/x/y.ts"],
				["repo", "/x"],
			]);
		});

		test("readWrites skips a file untouched since the window and a missing file", () => {
			const path = join(root, "src.ts");
			const file = session("a", [{ tool: "edit", at: NOW - MIN, path }]);
			expect(readWrites(file, NOW + 24 * 60 * MIN)).toEqual([]);
			expect(readWrites(join(root, "nope.jsonl"), 0)).toEqual([]);
			expect(readWrites(file, 0)).toEqual([{ path, at: NOW - MIN }]);
		});
	});

	describe("overlapView", () => {
		test("hover lists the path and the others; a TASK keeps one line; agy ids are carried", () => {
			const s = [turn("a", "/a"), turn("t", "/t", "task"), turn("b", "/b", "lane")];
			const view = overlapView(
				[
					{ kind: "file", key: "/r/f.ts", sessions: s },
					{ kind: "repo", key: "/r", sessions: s },
				],
				["agy1"],
			);
			expect(view?.hints.a).toBe("파일 겹침 /r/f.ts ↔ n-t, n-b\n저장소 겹침 /r ↔ n-t, n-b");
			expect(view?.hints.t).toBe("파일 겹침 /r/f.ts ↔ n-a, n-b");
			expect(view?.lines).toEqual(["파일 겹침 /r/f.ts · n-a ↔ n-t ↔ n-b", "저장소 겹침 /r · n-a ↔ n-t ↔ n-b"]);
			expect(view?.agy).toEqual(["agy1"]);
			expect(overlapView([], [])).toBeUndefined();
		});
	});

	describe("shownOverlaps", () => {
		test("keeps only agy ids a turn card or lane row shows; nothing left is no view", () => {
			const turns = { ok: true as const, threads: [{ originKey: "turn" }] };
			const lanes = { ok: true as const, items: [{ originKey: "lane" }] };
			const lines = { hints: { a: "h" }, lines: ["l"], agy: ["turn", "lane", "peer:old"] };
			expect(shownOverlaps(lines, turns, lanes)).toEqual({
				overlaps: { hints: { a: "h" }, lines: ["l"], agy: ["turn", "lane"] },
			});
			expect(shownOverlaps({ hints: {}, lines: [], agy: ["peer:old"] }, turns, lanes)).toEqual({});
			expect(shownOverlaps({ hints: {}, lines: [], agy: ["lane"] }, { ok: false }, lanes)).toEqual({
				overlaps: { hints: {}, lines: [], agy: ["lane"] },
			});
			expect(shownOverlaps(undefined, turns, lanes)).toEqual({});
		});
	});

	describe("readEditOverlaps", () => {
		test("maps origins, lanes, agy sessions and TASK workers to sessions", async () => {
			const repo = checkout("repo", false);
			const path = join(repo, "src/a.ts");
			const lane = session("lane", [{ tool: "edit", at: NOW - MIN, path }]);
			const chat = session("chat", [{ tool: "edit", at: NOW - 2 * MIN, path }]);
			const worker = session("worker", [{ tool: "write", at: NOW - 3 * MIN, path }]);
			const agyDir = join(root, "agy-dir");
			mkdirSync(agyDir);
			writeFileSync(join(agyDir, "agy-conversation.json"), "{}");
			const db = new Database(join(root, "jabbu.db"), { strict: true });
			db.run("CREATE TABLE origins (origin_key TEXT, session_dir TEXT, session_file TEXT, updated_at INTEGER)");
			db.run("CREATE TABLE lanes (origin_key TEXT, name TEXT, status TEXT)");
			db.run("CREATE TABLE tasks (task_id TEXT, agent TEXT, host TEXT, status TEXT)");
			db.run("INSERT INTO origins VALUES ('slack/dm/1', ?, ?, 2)", [root, chat]);
			db.run("INSERT INTO origins VALUES ('lane/x', ?, ?, 3)", [root, lane]);
			db.run("INSERT INTO origins VALUES ('slack/dm/agy', ?, NULL, 1)", [agyDir]);
			db.run("INSERT INTO lanes VALUES ('lane/x', 'x', 'working')");
			db.run("INSERT INTO tasks VALUES ('T-1', 'w1', NULL, 'working')");
			try {
				const { overlaps } = await readEditOverlaps({
					db,
					now: NOW,
					peers: [],
					threads: [{ originKey: "slack/dm/1", title: "고쳐 줘" }],
					listing: async (host) =>
						host === "local" ? { ok: true, agents: [{ name: "w1", sessionPath: worker }] } : { ok: false },
				});
				expect(overlaps?.agy).toEqual(["slack/dm/agy"]);
				expect(overlaps?.hints["lane/x"]).toContain(`파일 겹침 ${path}`);
				expect(overlaps?.hints["lane/x"]).toContain("고쳐 줘");
				expect(overlaps?.hints["lane/x"]).toContain("TASK T-1");
				expect(overlaps?.hints["task:T-1"]).toContain("레인 x");
				expect(overlaps?.hints["slack/dm/1"]).toContain("레인 x");
				expect(overlaps?.lines.some((line) => line.startsWith(`저장소 겹침 ${repo} `))).toBe(true);
			} finally {
				db.close();
			}
		});

		test("without a database there is nothing to show", async () => {
			expect(
				await readEditOverlaps({ db: undefined, now: NOW, peers: [], threads: [], listing: () => undefined }),
			).toEqual({});
		});
	});

	describe("display", () => {
		const thread = (originKey: string, title: string): ThreadInfoFromSnapshot => ({
			originKey,
			threadRef: null,
			kind: "message",
			title,
			column: "working",
			latest: {
				inboundId: 1,
				state: "dispatched",
				createdAt: "2026-11-25T11:50:00+09:00",
				preview: title,
				ageMs: 1000,
				silentMs: 1000,
				stalled: false,
				waitReason: null,
			},
			turnCount: 1,
			openCount: 1,
			runCount: 1,
			pendingCount: 0,
			stalledCount: 0,
			updatedAt: "2026-11-25T11:59:00+09:00",
			recent: [],
		});
		const off = { ok: false as const, error: "not in this test" };
		const snapshot: DashboardSnapshot = {
			generatedAt: "2026-11-25T12:00:00+09:00",
			timezone: "Asia/Seoul",
			daemon: off,
			turns: {
				ok: true,
				items: [],
				threads: [thread("k1", "겹치는 턴"), thread("k2", "agy 턴"), thread("k3", "조용한 턴")],
			},
			tasks: off,
			lanes: {
				ok: true,
				items: [
					{
						name: "x",
						originKey: "lane/x",
						title: "레인 제목",
						status: "working",
						cwd: "/w/x",
						updatedAt: "2026-11-25T11:59:00+09:00",
						uncertainCount: 0,
					},
				],
			},
			herdr: { ok: true, hosts: [] },
			approvals: off,
			monitors: off,
			alerts: { ok: true, items: [] },
			gates: off,
			backup: off,
			jobs: off,
			overlaps: {
				hints: { k1: "파일 겹침 /r/a.ts ↔ 레인 x", "lane/x": "파일 겹침 /r/a.ts ↔ 겹치는 턴" },
				lines: ["파일 겹침 /r/a.ts · 겹치는 턴 ↔ 레인 x"],
				agy: ["k2"],
			},
		};
		const client = new Function("document", "setInterval", `${SCRIPT}\nreturn renderDashboardMain;`)(
			{ getElementById: () => ({}) },
			() => 0,
		) as typeof renderDashboardMain;

		test("turn cards and lane rows carry the badge and hover; agy cards say they are not checked", () => {
			const turns = renderDashboardMain(snapshot, undefined, NOW, { view: "turns" });
			const card = (key: string): string =>
				new RegExp(`<article[^>]*data-row="${key}"[\\s\\S]*?</article>`).exec(turns)?.[0] ?? "";
			expect(card("k1")).toContain('<span title="파일 겹침 /r/a.ts ↔ 레인 x">겹침</span>');
			expect(card("k2")).toContain(' title="agy 세션은 검사 안 함"');
			expect(card("k2")).not.toContain("겹침</span>");
			expect(card("k3")).not.toContain("겹침");
			const lanes = renderDashboardMain(snapshot, undefined, NOW, { view: "lanes" });
			expect(lanes).toContain('<span title="파일 겹침 /r/a.ts ↔ 겹치는 턴">겹침</span>');
			const agyLanes = renderDashboardMain(
				{ ...snapshot, overlaps: { hints: {}, lines: [], agy: ["lane/x"] } },
				undefined,
				NOW,
				{
					view: "lanes",
				},
			);
			expect(agyLanes).toContain('<span title="agy 세션은 검사 안 함">/w/x</span>');
			const alerts = renderDashboardMain(snapshot, undefined, NOW, { view: "alerts" });
			expect(alerts).toContain("파일 겹침 /r/a.ts · 겹치는 턴 ↔ 레인 x");
			expect(alerts).not.toContain("열린 알림이 없어요");
		});

		test("the page script renders the same marks without an exception", () => {
			for (const view of ["turns", "lanes", "alerts"]) {
				const ui = { view };
				expect(() => client(snapshot, undefined, NOW, ui)).not.toThrow();
				expect(client(snapshot, undefined, NOW, ui)).toBe(renderDashboardMain(snapshot, undefined, NOW, ui));
			}
		});

		test("a TASK's inbox reason gets the overlap line; nothing else is added to the inbox", () => {
			const task: TaskInfo = {
				taskId: "T-1",
				title: "t",
				risk: "L2",
				status: "blocked",
				host: "local",
				agent: "w1",
				runtime: "herdr",
				branch: "task/T-1",
				open: true,
				updatedAt: "2026-11-25T11:59:00+09:00",
				acTotal: 1,
				progress: { status: "blocked", updated: "2026-11-25T11:59:00+09:00", current: "", blockedReason: "입력 필요" },
				overlap: "파일 겹침 /r/a.ts ↔ 레인 x",
			};
			const withTask = { ...snapshot, tasks: { ok: true as const, items: [task] } };
			const [entry, ...rest] = inboxAttention(withTask);
			expect(rest).toEqual([]);
			expect(entry && turnOf(entry).reason).toBe("입력 필요");
			expect(renderDashboardMain(withTask, undefined, NOW)).toContain(
				'<span class="next-why">입력 필요 · 파일 겹침 /r/a.ts ↔ 레인 x · local · task/T-1</span>',
			);
		});
	});
});

// T-20261125-08 item 4: the seven-day cost ledger — byte offsets per session file, a shrunk file read again,
// per-day costs, the costliest sessions with their kind, the cache-write share and the 15-minute cache.
describe("dashboard-cost-ledger", () => {
	const tempDir = useTempDirs();

	/** 2026-11-25 12:00 KST. */
	const NOW = Date.parse("2026-11-25T03:00:00Z");
	const DAY = 86_400_000;
	const TZ = "Asia/Seoul";

	const call = (at: number, total: number, cacheWrite = 0): string =>
		`${JSON.stringify({
			type: "message",
			timestamp: new Date(at).toISOString(),
			message: { role: "assistant", usage: { input: 1, output: 1, cost: { total, cacheWrite } } },
		})}\n`;
	const user = (text: string): string =>
		`${JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text }] } })}\n`;

	let home: string;
	const session = (origin: string): string => {
		const dir = join(home, "sessions", encodeURIComponent(origin), "e1");
		mkdirSync(dir, { recursive: true });
		return join(dir, "s.jsonl");
	};

	beforeEach(() => {
		home = tempDir("jabbu-cost-");
		clearCostLedgerCache();
	});
	describe("AC-5: offsets", () => {
		test("the second run reads only the appended bytes; a truncated file is read from the start", async () => {
			const file = session("discord/ch/1/t/2");
			const first = user("배포 점검") + call(NOW - DAY, 1.5, 0.5) + call(NOW, 2);
			writeFileSync(file, first);
			const one = await updateCostLedger(home, NOW, TZ);
			expect(one.bytesRead).toBe(Buffer.byteLength(first));
			expect(one.info.total).toBeCloseTo(3.5);

			const more = call(NOW, 0.25);
			appendFileSync(file, more);
			const two = await updateCostLedger(home, NOW, TZ);
			expect(two.bytesRead).toBe(Buffer.byteLength(more));
			expect(two.info.total).toBeCloseTo(3.75);

			expect((await updateCostLedger(home, NOW, TZ)).bytesRead).toBe(0);

			const shorter = call(NOW, 1);
			writeFileSync(file, shorter);
			const three = await updateCostLedger(home, NOW, TZ);
			expect(three.bytesRead).toBe(Buffer.byteLength(shorter));
			expect(three.info.total).toBeCloseTo(1);
		});

		test("an offset kept in memory: the card writes no file, and clearing the cache drops the offset", async () => {
			const file = session("discord/ch/1/t/2");
			const first = user("배포 점검") + call(NOW - DAY, 1.5);
			writeFileSync(file, first);
			expect((await updateCostLedger(home, NOW, TZ)).bytesRead).toBe(Buffer.byteLength(first));
			expect(existsSync(join(home, "state", "cost-ledger.json"))).toBe(false);

			const more = call(NOW, 0.5);
			appendFileSync(file, more);
			const card = await readCostLedger(home, () => NOW, TZ);
			expect(card.ok && card.total).toBeCloseTo(2);
			expect(existsSync(join(home, "state", "cost-ledger.json"))).toBe(false);
			expect((await updateCostLedger(home, NOW, TZ)).bytesRead).toBe(0);

			clearCostLedgerCache();
			const cold = await updateCostLedger(home, NOW, TZ);
			expect(cold.bytesRead).toBe(Buffer.byteLength(first + more));
			expect(cold.info.total).toBeCloseTo(2);
		});

		test("a long tool result between model calls is skipped, and a long call still adds its cost", async () => {
			const file = session("discord/ch/1/t/9");
			const longCall = (at: number, total: number): string =>
				`${JSON.stringify({
					type: "message",
					timestamp: new Date(at).toISOString(),
					message: {
						role: "assistant",
						content: [{ type: "text", text: "가".repeat(20_000) }],
						usage: { input: 1, output: 1, cost: { total, cacheWrite: 0 } },
					},
				})}\n`;
			const toolResult = `${JSON.stringify({ type: "message", timestamp: new Date(NOW).toISOString(), message: { role: "toolResult", content: [{ type: "text", text: "가".repeat(20_000) }] } })}\n`;
			writeFileSync(
				file,
				`${user("긴 출력") + longCall(NOW, 1) + toolResult + call(NOW, 2)}{"type":"corrupt\n${call(NOW, 4)}`,
			);
			expect((await updateCostLedger(home, NOW, TZ)).info.total).toBeCloseTo(7);
		});

		test("a torn last line waits for its newline", async () => {
			const file = session("discord/ch/1/t/2");
			const whole = call(NOW, 1);
			const torn = call(NOW, 2);
			writeFileSync(file, whole + torn.slice(0, 20));
			expect((await updateCostLedger(home, NOW, TZ)).info.total).toBeCloseTo(1);
			appendFileSync(file, torn.slice(20));
			const next = await updateCostLedger(home, NOW, TZ);
			expect(next.bytesRead).toBe(Buffer.byteLength(torn));
			expect(next.info.total).toBeCloseTo(3);
		});
	});

	describe("AC-5: the card", () => {
		test("seven days oldest first, top sessions with their kind, the cache-write share", async () => {
			writeFileSync(session("discord/ch/1/t/2"), user("배포 점검") + call(NOW - DAY, 4, 2) + call(NOW, 1));
			writeFileSync(session("jabbu/work/ui-fix"), call(NOW, 3, 1));
			writeFileSync(session("jabbu/task/t-1"), call(NOW, 2));
			writeFileSync(session("monitor/m1"), call(NOW - 2 * DAY, 0.5));
			writeFileSync(session("discord/ch/1/t/3"), call(NOW - 10 * DAY, 9));
			const { info } = await updateCostLedger(home, NOW, TZ);
			expect(info.days.map((d) => d.day)).toEqual(["11-19", "11-20", "11-21", "11-22", "11-23", "11-24", "11-25"]);
			expect(info.days.map((d) => d.cost)).toEqual([0, 0, 0, 0, 0.5, 4, 6]);
			expect(info.top).toEqual([
				{ title: "배포 점검", kind: "대화", cost: 5 },
				{ title: "ui-fix", kind: "레인", cost: 3 },
				{ title: "t-1", kind: "TASK", cost: 2 },
				{ title: "monitor/m1", kind: "모니터", cost: 0.5 },
			]);
			expect(info.total).toBeCloseTo(10.5);
			expect(info.cacheWritePct).toBe(29);
		});

		test("r71 F3: a long-title lane's cost shows its full title, not the shortened dir's garbled head", async () => {
			// The 2026-12-09 lane whose session dir is shortened (279 encoded bytes): decoding the dir name back
			// gives the head + `~hash`, not the title — the store row maps the dir back to the full title.
			const title = "다이어트-16-9-현황판-요청-미리보기를-빌드-사이에도-재사용하기-비밀값";
			const dir = originDirName(`jabbu/work/${title}`);
			const file = join(home, "sessions", dir, "e1", "s.jsonl");
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, call(NOW, 1.5));
			const db = new Database(join(home, "jabbu.db"), { create: true });
			try {
				db.run("CREATE TABLE lanes (title TEXT, session_dir TEXT)");
				db.run("INSERT INTO lanes (title, session_dir) VALUES (?, ?)", [title, join(home, "sessions", dir, "e1")]);
			} finally {
				db.close();
			}
			const { info } = await updateCostLedger(home, NOW, TZ);
			expect(info.top).toEqual([{ title, kind: "레인", cost: 1.5 }]);
		});

		test("the window walks calendar days: the 23-hour DST spring-forward day is not skipped", async () => {
			// 2026-03-09 00:30 in New York (EDT); 2026-03-08 is the 23-hour day the clocks jump over.
			const nyNow = Date.parse("2026-03-09T04:30:00Z");
			writeFileSync(session("discord/ch/1/t/2"), call(Date.parse("2026-03-08T12:00:00Z"), 7));
			const { info } = await updateCostLedger(home, nyNow, "America/New_York");
			expect(info.days.map((d) => d.day)).toEqual(["03-03", "03-04", "03-05", "03-06", "03-07", "03-08", "03-09"]);
			expect(info.days.map((d) => d.cost)).toEqual([0, 0, 0, 0, 0, 7, 0]);
			expect(info.total).toBeCloseTo(7);
		});

		test("one computation per 15 minutes", async () => {
			const file = session("discord/ch/1/t/2");
			writeFileSync(file, call(NOW, 1));
			const first = await readCostLedger(home, () => NOW, TZ);
			appendFileSync(file, call(NOW, 1));
			expect(await readCostLedger(home, () => NOW + COST_LEDGER_TTL_MS - 1, TZ)).toBe(first);
			const later = await readCostLedger(home, () => NOW + COST_LEDGER_TTL_MS, TZ);
			expect(later.ok && later.total).toBeCloseTo(2);
		});
	});

	describe("the system view's 7일 비용 card", () => {
		const snapshotOf = (usageLimits: boolean): Promise<DashboardSnapshot> => {
			const deps: SnapshotDeps = stubSnapshotDeps({
				homeDir: home,
				timezone: TZ,
				now: () => NOW,
				...(usageLimits ? { usageLimits } : {}),
			});
			return buildSnapshot(deps);
		};
		const cardOf = (html: string): string =>
			/<section class="sys-card[^"]*" data-card="cost"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";

		test("a day bar per day, the top sessions with their kind and the cache-write share; the client draws the same", async () => {
			writeFileSync(session("discord/ch/1/t/2"), user("배포 점검") + call(NOW - DAY, 4, 2) + call(NOW, 1));
			writeFileSync(session("jabbu/work/ui-fix"), call(NOW, 3, 1));
			const snapshot = await snapshotOf(true);
			const server = renderDashboardMain(snapshot, undefined, NOW, { view: "system" });
			const card = cardOf(server);
			expect(card.match(/<button type="button" class="limit-row" data-day=/g)).toHaveLength(7);
			expect(card).toContain('data-day="11-24" aria-pressed="false"><span class="limit-name">11-24</span>');
			expect(card).toContain('<b class="limit-pct">$4.00</b>');
			expect(card).toContain(
				'<span class="gate-word">대화</span><span class="gate-label">배포 점검</span><code class="gate-detail">$5.00</code>',
			);
			expect(card).toContain('<span class="gate-word">레인</span><span class="gate-label">ui-fix</span>');
			expect(card).toContain("7일 합계 $8.00 · 캐시 쓰기 38% · 이 기기 세션만 집계 (원격 호스트 제외)");
			const client = new Function("document", "setInterval", `${SCRIPT}\nreturn renderDashboardMain;`)(
				{ getElementById: () => ({}) },
				() => 0,
			) as typeof renderDashboardMain;
			expect(client(snapshot, undefined, NOW, { view: "system" })).toBe(server);
		});

		test("a failed read is the card's note; without the dashboard flag there is no card and no ledger file", async () => {
			const snapshot = await snapshotOf(false);
			expect(snapshot.costLedger).toBeUndefined();
			expect(cardOf(renderDashboardMain(snapshot, undefined, NOW, { view: "system" }))).toBe("");
			const failed = { ...snapshot, costLedger: { ok: false as const, error: "boom" } };
			expect(cardOf(renderDashboardMain(failed, undefined, NOW, { view: "system" }))).toContain("읽지 못했어요: boom");
		});

		test("UX-005: strips Discord channel context header before [현재 요청] and keeps cost values unwrapped", async () => {
			const wrapped =
				"[이 방의 자리와 용도 — Discord 채널 정보]\n```\n자리: #bot-a\n```\n\n[현재 요청]\n실제 작업 제목";
			writeFileSync(session("discord/ch/1/t/99"), user(wrapped) + call(NOW, 77.43, 0));
			const ledger = await readCostLedger(home, () => NOW, TZ);
			if (!ledger.ok) throw new Error(ledger.error);
			expect(ledger.top[0]?.title).toBe("실제 작업 제목");
			expect(STYLE).toContain('[data-card="cost"] .limit-row');
			expect(STYLE).toContain('[data-card="cost"] .limit-pct { white-space: nowrap; }');
		});

		test("streams lines across 256 KiB chunk boundaries without losing usage records", async () => {
			const filler = `${JSON.stringify({ type: "message", message: { role: "tool", text: "x".repeat(300_000) } })}
`;
			const spanned = `${JSON.stringify({
				type: "message",
				timestamp: new Date(NOW).toISOString(),
				message: {
					role: "assistant",
					content: [{ type: "text", text: "y".repeat(270_000) }],
					usage: { cost: { total: 1.5, cacheWrite: 0.5 } },
				},
			})}
`;
			const payload = filler + spanned + call(NOW, 2.5, 1);
			writeFileSync(session("discord/ch/1/t/chunk"), payload);
			const res = await updateCostLedger(home, NOW, TZ);
			expect(res.bytesRead).toBe(Buffer.byteLength(payload));
			expect(res.info.total).toBeCloseTo(4, 6);
			expect(res.info.cacheWritePct).toBe(38);
			expect((await updateCostLedger(home, NOW, TZ)).bytesRead).toBe(0);
		});
	});
});
