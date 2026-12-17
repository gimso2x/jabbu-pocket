import { afterEach, describe, expect, test } from "bun:test";
import { LiveTurn, type LiveView } from "../src/core/live-turn";
import type { BoardCard, BoardView } from "../src/dashboard/board";
import { renderLiveTurn } from "../src/dashboard/detail";
import { type InboxEntry, inboxEntries, tabSignal } from "../src/dashboard/inbox";
import { renderDashboardMain } from "../src/dashboard/main-view";
import { renderMarkdown } from "../src/dashboard/markdown";
import { type DashboardServerOptions, startDashboardServer } from "../src/dashboard/server";
import type { DashboardSnapshot, TaskInfo } from "../src/dashboard/snapshot";
import { DIFF_TOO_LARGE_UNMET, taskTurnFields, turnOf } from "../src/dashboard/turn";
import type { OmpEvent } from "../src/omp/driver";
import { type CommitCheck, checkTask, digest } from "../src/tasks/checker";
import { acceptanceItems, renderSpec } from "../src/tasks/docs";
import type { TaskRow } from "../src/tasks/ledger";
import { within } from "./helpers/within";

const NOW = Date.parse("2026-11-25T03:00:00Z");

const task = (taskId: string, extra: Partial<TaskInfo> = {}): TaskInfo => ({
	taskId,
	title: `title ${taskId}`,
	risk: "L3",
	status: "working",
	host: "local",
	agent: taskId.toLowerCase(),
	runtime: "herdr",
	branch: `task/${taskId}`,
	open: true,
	updatedAt: "2026-11-25T11:00:00+09:00",
	acTotal: 3,
	worker: { ok: true, status: "working" },
	...extra,
});

const card = (key: string, status: string, column: BoardCard["column"], extra: Partial<BoardCard> = {}): BoardCard => ({
	key,
	local: true,
	machineId: "local",
	machineName: "oci",
	paneId: key,
	workspaceId: "w1",
	workspaceLabel: "main",
	tabLabel: "tab",
	paneLabel: `pane ${key}`,
	name: `agent-${key}`,
	agent: "omp",
	status,
	column,
	unknown: false,
	since: NOW - 60_000,
	cwd: "/srv/work",
	...extra,
});

const lone = (info: TaskInfo): InboxEntry => ({
	id: info.taskId,
	kind: "task",
	col: "done",
	since: NOW,
	title: info.title,
	machine: info.host,
	taskId: info.taskId,
	task: info,
});

const paned = (pane: BoardCard, info?: TaskInfo): InboxEntry => ({
	id: pane.key,
	kind: "card",
	col: "done",
	since: pane.since,
	title: info?.title ?? pane.paneLabel,
	machine: pane.machineName,
	taskId: info?.taskId ?? "",
	card: pane,
	...(info === undefined ? {} : { task: info }),
});

// The table of the plan, each row against the value the daemon writes: `judge` from the sweep's notices
// (src/tasks/sweeper.ts nudge/nudgecap, src/tasks/checker.ts pendingChecks), `land.state` from `tasks.land_json`.
describe("turnOf: one group per fixed snapshot", () => {
	test("판정 막힘 diff too large (judge=diff, last unmet notice) → 내 차례", () => {
		const turn = turnOf(lone(task("T-1", { judge: "diff" })));
		expect(turn.group).toBe("mine");
		expect(turn.word).toBe("판정 막힘");
		expect(turn.mark).toBe("!");
		expect(`${turn.line} ${turn.reason}`).not.toContain("diff too large");
	});

	test("판정 막힘 nudgecap (judge=nudgecap) → 내 차례", () => {
		expect(turnOf(lone(task("T-2", { judge: "nudgecap" }))).group).toBe("mine");
	});

	test("질문 멈춤 (blocked + PROGRESS question) → 내 차례, the question is the first line", () => {
		const turn = turnOf(
			lone(task("T-3", { status: "blocked", decision: { question: "A안과 B안 중 무엇으로 갈까요?" } })),
		);
		expect(turn).toMatchObject({ group: "mine", word: "질문", line: "A안과 B안 중 무엇으로 갈까요?" });
	});

	test("질문 멈춤 (pane blocked on an ask question) → 내 차례", () => {
		const pane = card("p1", "blocked", "attention", { question: "계속할까요?" });
		expect(turnOf(paned(pane, task("T-4", { status: "working" })))).toMatchObject({
			group: "mine",
			word: "질문",
			line: "계속할까요?",
		});
	});

	test("오너 결정 review (status review, no land, no gate) → 내 차례", () => {
		expect(turnOf(lone(task("T-5", { status: "review" })))).toMatchObject({ group: "mine", word: "결정 대기" });
	});

	test("PR 착지 중 review (land.state=active) → 진행 중", () => {
		const turn = turnOf(lone(task("T-6", { status: "review", land: "active" })));
		expect(turn).toMatchObject({ group: "working", word: "머지 중", mark: "spin" });
	});

	test("게이트 진행 중 review (gate=running) → 진행 중", () => {
		expect(turnOf(lone(task("T-7", { status: "review", gate: "running" }))).group).toBe("working");
	});

	test("PR 착지 멈춤 review (land=blocked|held, stale gate=running) → 내 차례", () => {
		for (const land of ["blocked", "held"] as const) {
			expect(turnOf(lone(task("T-7b", { status: "review", land, gate: "running" })))).toMatchObject({
				group: "mine",
				mark: "!",
				word: "결정 대기",
				reason: "PR 머지 멈춤 · 오너 확인 필요",
			});
		}
	});

	test("판정 대기 pendingChecks (judge=pending) → 진행 중", () => {
		const turn = turnOf(lone(task("T-8", { judge: "pending", worker: { ok: true, status: "done" } })));
		expect(turn).toMatchObject({ group: "working", word: "판정 대기" });
	});

	test("완료 + 안 읽음 (pane done, unread) → 읽을 것", () => {
		const entry = paned(card("p2", "done", "done", { lastSay: "끝났습니다" }));
		expect(turnOf(entry, true)).toMatchObject({ group: "read", mark: "dot", word: "완료", reason: "끝났습니다" });
	});

	test("그 밖 (pane done and read, or idle) → 확인함", () => {
		expect(turnOf(paned(card("p3", "done", "done"))).group).toBe("done");
		expect(turnOf(paned(card("p4", "idle", "idle")), true).group).toBe("done");
	});

	test("a read 내 차례 question stays 내 차례", () => {
		const entry = lone(task("T-9", { status: "blocked", decision: { question: "어느 쪽?" } }));
		expect(turnOf(entry, true).group).toBe("mine");
		expect(turnOf(entry, false).group).toBe("mine");
	});

	test("inboxEntries stores the group turnOf gives without read marks", () => {
		const s = {
			tasks: { ok: true, items: [task("T-10", { judge: "diff" }), task("T-11", { status: "review", land: "active" })] },
			herdr: { ok: true, hosts: [] },
		} as unknown as DashboardSnapshot;
		expect(inboxEntries(s).map((entry) => [entry.id, entry.col])).toEqual([
			["T-10", "mine"],
			["T-11", "working"],
		]);
	});
});

const off = { ok: false as const, error: "not in this test" };
const snapshotOf = (items: TaskInfo[]): DashboardSnapshot => ({
	generatedAt: "2026-11-25T12:00:00+09:00",
	timezone: "Asia/Seoul",
	daemon: off,
	turns: off,
	tasks: { ok: true, items },
	lanes: off,
	herdr: { ok: true, hosts: [] },
	approvals: off,
	monitors: off,
	alerts: off,
	gates: off,
	backup: off,
	jobs: off,
});
const boardOf = (cards: BoardCard[]): BoardView => ({
	ok: true,
	generatedAt: NOW,
	machines: [{ id: "local", name: "oci", connected: true }],
	cards,
});
/** One `<a …>` row of the inbox by its `data-row`. */
const rowHtml = (html: string, id: string): string => {
	const at = html.indexOf(`data-row="${id}"`);
	if (at < 0) throw new Error(`no row ${id}`);
	return html.slice(html.lastIndexOf("<a ", at), html.indexOf("</a>", at) + 4);
};
const groupIds = (html: string, id: string): string[] => {
	const start = html.indexOf(`id="col-${id}"`);
	const section = html.slice(start, html.indexOf("</section>", start));
	return [...section.matchAll(/<a class="card trow[^"]*"[^>]*data-row="([^"]+)"/g)].map((m) => m[1] ?? "");
};

const BRIEF = "너는 T-20261125-31 담당이다. 작업 디렉터리는 /srv/work 이다";
const MIXED_SNAPSHOT = snapshotOf([
	task("T-20261125-31", { status: "blocked", decision: { question: "A안으로 갈까요?" } }),
	task("T-20261125-32", {
		judge: "diff",
		progress: { status: "working", updated: "", current: "diff too large 반복", blockedReason: "" },
	}),
	task("T-20261125-33", { status: "review", land: "active" }),
	task("T-20261125-34", { worker: { ok: true, status: "working" } }),
]);
const MIXED_BOARD = boardOf([
	card("p31", "idle", "idle", { taskId: "T-20261125-31", lastPrompt: { preview: BRIEF, at: NOW, kind: "start" } }),
	card("p32", "idle", "idle", { taskId: "T-20261125-32", lastPrompt: { preview: BRIEF, at: NOW, kind: "remind" } }),
	card("p33", "idle", "idle", { taskId: "T-20261125-33" }),
	card("p34", "working", "working", { taskId: "T-20261125-34" }),
	card("pd", "done", "done", { lastSay: "끝냈습니다." }),
	card("pi", "idle", "idle"),
]);

describe("the inbox draws turnOf only", () => {
	test("AC-2: a read 내 차례 question stays in 내 차례; reading only turns its unread dot off", () => {
		const unread = renderDashboardMain(MIXED_SNAPSHOT, MIXED_BOARD, NOW, { unread: ["p31"] });
		const read = renderDashboardMain(MIXED_SNAPSHOT, MIXED_BOARD, NOW, { unread: [] });
		expect(groupIds(unread, "mine")).toContain("p31");
		expect(groupIds(read, "mine")).toContain("p31");
		expect(rowHtml(unread, "p31")).toContain('class="unread-dot"');
		expect(rowHtml(read, "p31")).not.toContain("unread-dot");
		expect(rowHtml(read, "p31").replace(/ data-order="\d"|<span class="order-no">\d<\/span>/g, "")).toBe(
			rowHtml(unread, "p31")
				.replace(/<span class="unread-dot"[^>]*><\/span>/, "")
				.replace(/ data-order="\d"|<span class="order-no">\d<\/span>/g, ""),
		);
		expect(rowHtml(read, "p31")).toContain('<span class="t1"><span class="order-no">');
		expect(rowHtml(read, "p31")).toContain("A안으로 갈까요?</span>");
	});

	test("AC-3: the inbox and the list show the same groups and counts; 확인 필요 is the 내 차례 row count", () => {
		for (const unread of [[], ["pd"]]) {
			const inbox = renderDashboardMain(MIXED_SNAPSHOT, MIXED_BOARD, NOW, { unread });
			const list = renderDashboardMain(MIXED_SNAPSHOT, MIXED_BOARD, NOW, { view: "list", unread });
			const sumOf = (html: string): string => /<p class="badges group-sum">[\s\S]*?<\/p>/.exec(html)?.[0] ?? "";
			expect(sumOf(inbox)).not.toBe("");
			expect(sumOf(list)).toBe(sumOf(inbox));
			const listGroups = (group: string): string[] => groupIds(list, group);
			for (const group of ["mine", "working", "read", "done"]) {
				const rows = groupIds(inbox, group);
				expect([group, listGroups(group).sort()]).toEqual([group, rows.slice().sort()]);
				expect(sumOf(inbox)).toContain(`href="#col-${group}">`);
				expect(sumOf(inbox)).toMatch(new RegExp(`#col-${group}">[^<]+ <b>${rows.length}</b>`));
			}
			const mine = groupIds(inbox, "mine").length;
			expect(mine).toBe(2);
			expect(inbox).toContain(`<span class="view-sum">확인 필요 <b>${mine}</b></span>`);
			expect(tabSignal(MIXED_SNAPSHOT, MIXED_BOARD, false).count).toBe(mine);
		}
		const read = renderDashboardMain(MIXED_SNAPSHOT, MIXED_BOARD, NOW, { unread: ["pd"] });
		expect(groupIds(read, "read")).toEqual(["pd"]);
		expect(groupIds(read, "done")).toEqual(["pi"]);
	});

	test("AC-4: no row renders a worker brief or the judge's 'diff too large'", () => {
		for (const view of ["inbox", "list"]) {
			const html = renderDashboardMain(MIXED_SNAPSHOT, MIXED_BOARD, NOW, { view, unread: ["pd"] });
			const rows = [...html.matchAll(/<(a|tr) [^>]*data-row="[^"]+"[\s\S]*?<\/\1>/g)].map((m) => m[0]).join("\n");
			expect(rows).toContain("T-20261125-32");
			expect(rows).not.toContain("diff too large");
			expect(rows).not.toContain("너는 T-");
			expect(html).not.toContain("diff too large");
			expect(html).not.toContain(BRIEF);
		}
		const stuck = rowHtml(renderDashboardMain(MIXED_SNAPSHOT, MIXED_BOARD, NOW), "p32");
		expect(stuck).toContain('<b class="tw">판정 막힘</b>');
	});
});

const row = (extra: Partial<TaskRow> = {}): TaskRow =>
	({
		taskId: "T-20261125-99",
		status: "working",
		repo: "local:/srv/work/demo-repo",
		createdAt: NOW - 3_600_000,
		notices: {},
		workerModel: null,
		gate: null,
		land: null,
		...extra,
	}) as TaskRow;
const judged = (reached: boolean, question = "") => ({
	reached,
	decision: { question, recommend: "", impact: "", fallbackOk: false },
});

describe("taskTurnFields: the ledger values behind judge, land and gate", () => {
	test("the diff-too-large unmet key is the one checkTask's judgement digests", async () => {
		const meta = {
			taskId: "T-20261125-99",
			hostLabel: "local",
			repo: "/w/repo",
			worktree: "/w/repo-T",
			branch: "task/T-20261125-99",
			agent: "t-20261125-99",
			threadLink: "x",
			registeredAt: 0,
			timezone: "Asia/Seoul",
		};
		const snapshot = acceptanceItems(["기준"]);
		const spec = renderSpec(
			meta,
			{ title: "t", risk: "L2", goal: "g", scope: [], exclusions: [], acceptance: [], repo: meta.repo },
			snapshot,
		).replaceAll("- [ ] AC-", "- [x] AC-");
		const progress = `---\ntask: ${meta.taskId}\nstatus: working\nupdated: 2026-11-25T10:00:00+09:00\ncurrent: S1\nnext: x\nblocked_reason: \n---\n# 단계\n- [x] S1: a | 완료 조건: b | 증거: test\n`;
		const judgement = await checkTask({
			snapshot,
			spec,
			progress,
			outcome: "## AC-1\n- test: bun test → 5 pass 0 fail\n",
			commitCheck: async (): Promise<CommitCheck> => "ok",
			integrity: async () => ({ error: "diff too large" }),
		});
		expect(`unmet:${digest(judgement.problems)}`).toBe(DIFF_TOO_LARGE_UNMET);
	});

	test("judge: diff from the last unmet since the nudge base, nudgecap, pending from a met judgement", () => {
		const at = NOW - 60_000;
		expect(taskTurnFields(row({ notices: { [DIFF_TOO_LARGE_UNMET]: at } }), judged(true)).judge).toBe("diff");
		const newer = { [DIFF_TOO_LARGE_UNMET]: at - 10, "unmet:000000000000": at };
		expect(taskTurnFields(row({ notices: newer }), judged(false)).judge).toBeUndefined();
		const resumed = { [DIFF_TOO_LARGE_UNMET]: at - 10, [`resume:${at}`]: at };
		expect(taskTurnFields(row({ notices: resumed }), judged(true)).judge).toBe("pending");
		const created = NOW - 3_600_000;
		expect(taskTurnFields(row({ notices: { [`nudgecap:${created}`]: at } }), judged(false)).judge).toBe("nudgecap");
		expect(taskTurnFields(row(), judged(true)).judge).toBe("pending");
		expect(taskTurnFields(row({ status: "blocked" }), judged(true)).judge).toBeUndefined();
	});

	test("repo, worker model, land state, decision question and a gate start newer than its receipt", () => {
		const review = row({
			status: "review",
			workerModel: "glm/glm-5.4:high",
			notices: { "gate:abc123:rt0:review:1": NOW },
			gate: { review: { at: NOW - 10 } } as TaskRow["gate"],
		});
		expect(taskTurnFields(review, judged(true, "머지할까요?"))).toEqual({
			repo: "demo-repo",
			workerModel: "glm/glm-5.4:high",
			decision: { question: "머지할까요?" },
			gate: "running",
		});
		const landing = row({
			status: "review",
			land: { state: "active" } as TaskRow["land"],
		});
		expect(taskTurnFields(landing, undefined)).toEqual({
			repo: "demo-repo",
			land: "active",
		});
		const done = row({
			status: "review",
			notices: { "gate:abc123:rt0:review:1": NOW - 10 },
			gate: { review: { at: NOW } } as TaskRow["gate"],
		});
		expect(taskTurnFields(done, undefined).gate).toBeUndefined();
	});

	test("gate=running is suppressed once PR landing moved past rework, and kept for rework/none", () => {
		for (const state of ["active", "blocked", "held"] as const) {
			for (const kind of ["review", "qa"] as const) {
				const fields = taskTurnFields(
					row({
						status: "review",
						land: { state } as TaskRow["land"],
						notices: { [`gate:abc123:rt0:${kind}:1`]: NOW },
					}),
					undefined,
				);
				expect(fields.gate).toBeUndefined();
			}
		}
		const blockedFields = taskTurnFields(
			row({
				status: "review",
				land: { state: "blocked" } as TaskRow["land"],
				notices: { "gate:abc123:rt0:review:1": NOW },
			}),
			undefined,
		);
		expect(turnOf(lone(task("T-20261126-08", { status: "review", ...blockedFields })))).toMatchObject({
			group: "mine",
			word: "결정 대기",
			reason: "PR 머지 멈춤 · 오너 확인 필요",
		});
		expect(
			taskTurnFields(
				row({
					status: "review",
					land: { state: "rework" } as TaskRow["land"],
					notices: { "gate:abc123:rt0:qa:1": NOW },
				}),
				undefined,
			).gate,
		).toBe("running");
		expect(
			taskTurnFields(
				row({
					status: "review",
					land: null,
					notices: { "gate:abc123:rt0:review:1": NOW },
				}),
				undefined,
			).gate,
		).toBe("running");
	});
});

describe("dashboard-turn-live", () => {
	const WAIT_MS = 5_000;
	const ORIGIN = "discord/ch/300000000000000001/t/900000000000000009";

	const view = (seq: number, text = `글 ${seq}`): LiveView => ({
		seq,
		updatedAt: 1_000 + seq,
		inboundId: "m1",
		text,
		thinking: "",
		toolCalls: [],
		running: [],
		done: [],
	});

	/** Bounded wait for a promise; a test never hangs on a missed signal. */
	const bounded = <T>(promise: Promise<T>, what: string): Promise<T> => within(promise, WAIT_MS, what);

	/** `liveSchedule` the test runs by hand: jobs pile up until `runNext`. */
	class ManualScheduler {
		readonly jobs: Array<() => void> = [];
		#waiters: Array<() => void> = [];

		readonly schedule = (fn: () => void): (() => void) => {
			this.jobs.push(fn);
			for (const wake of this.#waiters.splice(0)) wake();
			return () => {
				const at = this.jobs.indexOf(fn);
				if (at >= 0) this.jobs.splice(at, 1);
			};
		};

		/** Resolves once a job is waiting (at once if one already is). */
		scheduled(): Promise<void> {
			if (this.jobs.length > 0) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#waiters.push(resolve);
			return bounded(promise, "a scheduled live read");
		}

		runNext(): void {
			const job = this.jobs.shift();
			if (job === undefined) throw new Error("no live read is scheduled");
			job();
		}
	}

	/** Subscriber counts the server reports per change, with a bounded wait for a given count. */
	class Subscribers {
		count = 0;
		#waiters: Array<{ n: number; resolve: () => void }> = [];

		readonly hear = (_origin: string, count: number): void => {
			this.count = count;
			this.#waiters = this.#waiters.filter((waiter) => {
				if (waiter.n !== count) return true;
				waiter.resolve();
				return false;
			});
		};

		reach(n: number): Promise<void> {
			if (this.count === n) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#waiters.push({ n, resolve });
			return bounded(promise, `${n} live subscribers`);
		}
	}

	/** One open `api/thread/live/events` stream. */
	class LiveStream {
		#buffer = "";
		readonly #decoder = new TextDecoder();

		private constructor(
			private readonly reader: { read(): Promise<{ value?: Uint8Array; done: boolean }>; cancel(): Promise<void> },
		) {}

		static async open(base: string, origin = ORIGIN): Promise<LiveStream> {
			const response = await fetch(`${base}/api/thread/live/events?origin=${encodeURIComponent(origin)}`);
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toStartWith("text/event-stream");
			if (response.body === null) throw new Error("no event stream body");
			return new LiveStream(response.body.getReader());
		}

		/** The next `live` event's data, parsed; keep-alive comments are skipped. */
		async next(): Promise<{ live: LiveView | null; error?: string }> {
			const read = async () => {
				for (;;) {
					const end = this.#buffer.indexOf("\n\n");
					if (end >= 0) {
						const frame = this.#buffer.slice(0, end);
						this.#buffer = this.#buffer.slice(end + 2);
						const data = /^data: (.*)$/m.exec(frame)?.[1];
						if (/^event: live$/m.test(frame) && data !== undefined) return JSON.parse(data);
						continue;
					}
					const { value, done } = await this.reader.read();
					if (done) throw new Error("live event stream ended");
					this.#buffer += this.#decoder.decode(value, { stream: true });
				}
			};
			return bounded(read(), "a live event");
		}

		close(): Promise<void> {
			return this.reader.cancel();
		}
	}

	const stops: Array<() => void> = [];
	afterEach(() => {
		for (const stop of stops.splice(0)) stop();
	});

	function serve(extra: Partial<DashboardServerOptions>): string {
		const server = startDashboardServer({
			port: 0,
			hostname: "127.0.0.1",
			snapshot: async () => {
				throw new Error("the page is not under test here");
			},
			...extra,
		});
		stops.push(() => server.stop(true));
		return `http://127.0.0.1:${server.port}`;
	}

	/** A dashboard whose `live` answers come from `answers` in order (a function answer runs per call). */
	function setup(answers: Array<LiveView | null | (() => Promise<LiveView | null>)>) {
		const scheduler = new ManualScheduler();
		const subscribers = new Subscribers();
		const calls: string[] = [];
		const base = serve({
			live: async (origin) => {
				calls.push(origin);
				const next = answers.shift();
				if (next === undefined) throw new Error("no answer left");
				return typeof next === "function" ? next() : next;
			},
			liveSchedule: scheduler.schedule,
			onLiveSubscribers: subscribers.hear,
		});
		return { base, scheduler, subscribers, calls };
	}

	/** Lets every pending promise continuation of the server run (one macrotask hop; no timing involved). */
	const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

	describe("live event stream", () => {
		test("AC-6: two subscribers share one read per tick and hear only seq changes", async () => {
			const { base, scheduler, subscribers, calls } = setup([view(1), view(1), view(2), null]);
			const clients = [await LiveStream.open(base), await LiveStream.open(base)];
			await subscribers.reach(2);
			expect(scheduler.jobs).toHaveLength(1);

			scheduler.runNext();
			for (const client of clients) expect((await client.next()).live?.seq).toBe(1);
			expect(calls).toEqual([ORIGIN]);

			await scheduler.scheduled();
			scheduler.runNext(); // seq 1 again: nobody hears it
			await scheduler.scheduled();
			expect(calls).toHaveLength(2);
			scheduler.runNext();
			for (const client of clients) expect((await client.next()).live?.seq).toBe(2);
			await scheduler.scheduled();
			scheduler.runNext();
			for (const client of clients) expect((await client.next()).live).toBeNull();
			expect(calls).toHaveLength(4);
			await Promise.all(clients.map((client) => client.close()));
		});

		test("AC-6: no read is scheduled while one runs; one is once it ends", async () => {
			const held = Promise.withResolvers<LiveView | null>();
			const { base, scheduler, subscribers } = setup([() => held.promise]);
			const client = await LiveStream.open(base);
			await subscribers.reach(1);
			scheduler.runNext();
			await settle();
			expect(scheduler.jobs).toHaveLength(0);
			held.resolve(view(7));
			expect((await client.next()).live?.seq).toBe(7);
			expect(scheduler.jobs).toHaveLength(1);
			await client.close();
		});

		test("AC-6: once every subscriber is gone nothing is scheduled, even after the running read ends", async () => {
			const held = Promise.withResolvers<LiveView | null>();
			const { base, scheduler, subscribers } = setup([view(1), () => held.promise]);
			const clients = [await LiveStream.open(base), await LiveStream.open(base)];
			await subscribers.reach(2);
			scheduler.runNext();
			for (const client of clients) expect((await client.next()).live?.seq).toBe(1);
			await scheduler.scheduled();
			scheduler.runNext(); // this read stays open past the last subscriber
			await Promise.all(clients.map((client) => client.close()));
			await subscribers.reach(0);
			expect(scheduler.jobs).toHaveLength(0);
			held.resolve(view(2));
			await settle();
			expect(scheduler.jobs).toHaveLength(0);

			// A pending (not running) read is cancelled when the last subscriber goes.
			const again = await LiveStream.open(base);
			await subscribers.reach(1);
			expect(scheduler.jobs).toHaveLength(1);
			await again.close();
			await subscribers.reach(0);
			expect(scheduler.jobs).toHaveLength(0);
		});

		test("AC-7: a failing read is told once as daemon_unreachable, and the next answer comes through", async () => {
			const fail = async (): Promise<LiveView | null> => {
				throw new Error("ENOENT jabbu.sock");
			};
			const { base, scheduler, subscribers } = setup([fail, fail, view(3)]);
			const client = await LiveStream.open(base);
			await subscribers.reach(1);
			scheduler.runNext();
			expect(await client.next()).toEqual({ live: null, error: "daemon_unreachable" });
			await scheduler.scheduled();
			scheduler.runNext();
			await scheduler.scheduled();
			scheduler.runNext();
			expect((await client.next()).live?.seq).toBe(3);
			await client.close();
		});
	});

	describe("live routes", () => {
		test("AC-7: one-shot read, daemon failure 503, bad origin 400, no live option 404", async () => {
			let fail = false;
			const base = serve({
				live: async (origin) => {
					if (fail) throw new Error("ipc timeout after 800ms");
					return origin === ORIGIN ? view(4) : null;
				},
			});
			const once = await fetch(`${base}/api/thread/live?origin=${encodeURIComponent(ORIGIN)}`);
			expect(once.status).toBe(200);
			expect(await once.json()).toMatchObject({ live: { seq: 4 } });
			const otherOrigin = "discord/ch/300000000000000002/t/900000000000000010";
			expect(await (await fetch(`${base}/api/thread/live?origin=${encodeURIComponent(otherOrigin)}`)).json()).toEqual({
				live: null,
			});
			const malformedOnce = await fetch(`${base}/api/thread/live?origin=other`);
			expect(malformedOnce.status).toBe(400);
			expect(await malformedOnce.json()).toEqual({ error: "invalid_origin" });
			fail = true;
			const down = await fetch(`${base}/api/thread/live?origin=${encodeURIComponent(ORIGIN)}`);
			expect(down.status).toBe(503);
			expect(await down.json()).toEqual({ error: "daemon_unreachable" });

			for (const path of ["api/thread/live", "api/thread/live/events"]) {
				for (const query of ["", "?origin=", "?origin=%20%20"]) {
					const bad = await fetch(`${base}/${path}${query}`);
					expect(bad.status).toBe(400);
					expect(await bad.json()).toEqual({ error: "invalid_origin" });
				}
			}

			const bare = serve({});
			for (const path of ["api/thread/live", "api/thread/live/events"]) {
				const disabled = await fetch(`${bare}/${path}?origin=${encodeURIComponent(ORIGIN)}`);
				expect(disabled.status).toBe(404);
				expect(await disabled.json()).toEqual({ error: "live_disabled" });
			}
		});

		test("AC-7: a failing live read is heard by onError (stream and one-shot) while the client still sees daemon_unreachable", async () => {
			const heard: unknown[] = [];
			const scheduler = new ManualScheduler();
			const subscribers = new Subscribers();
			const base = serve({
				live: async () => {
					throw new Error("ENOENT jabbu.sock");
				},
				liveSchedule: scheduler.schedule,
				onLiveSubscribers: subscribers.hear,
				onError: (error) => {
					heard.push(error);
				},
			});
			const client = await LiveStream.open(base);
			await subscribers.reach(1);
			scheduler.runNext();
			expect(await client.next()).toEqual({ live: null, error: "daemon_unreachable" });
			expect(heard).toHaveLength(1);
			expect(String((heard[0] as Error).message)).toContain("ENOENT jabbu.sock");
			await client.close();

			const down = await fetch(`${base}/api/thread/live?origin=${encodeURIComponent(ORIGIN)}`);
			expect(down.status).toBe(503);
			expect(await down.json()).toEqual({ error: "daemon_unreachable" });
			expect(heard).toHaveLength(2);
			expect(String((heard[1] as Error).message)).toContain("ENOENT jabbu.sock");
		});

		test("AC-7: the events path rejects malformed origins and caps distinct origins at 32", async () => {
			const scheduler = new ManualScheduler();
			const counts = new Map<string, number>();
			const base = serve({
				live: async () => null,
				liveSchedule: scheduler.schedule,
				onLiveSubscribers: (origin, count) => {
					counts.set(origin, count);
				},
			});
			const events = (origin: string) => fetch(`${base}/api/thread/live/events?origin=${encodeURIComponent(origin)}`);
			for (const bad of [
				"!!!",
				"discord/ch/abc",
				"discord/ch/123/t/",
				"monitor/",
				"monitor/a/b",
				"jabbu/task/",
				"review/skills/extra",
				"discord/dm/w_xyz",
			]) {
				const res = await events(bad);
				expect(res.status).toBe(400);
				expect(await res.json()).toEqual({ error: "invalid_origin" });
			}
			const opened: Response[] = [];
			for (const good of [
				"monitor/m1",
				"jabbu/task/agent-1",
				"jabbu/work/lane-1",
				"review/skills",
				"web/dm/w_abcdefgh",
			]) {
				const res = await events(good);
				expect(res.status).toBe(200);
				expect(res.headers.get("content-type")).toStartWith("text/event-stream");
				opened.push(res);
			}
			// 27 more distinct chat origins to reach 32 channels (5 already open).
			for (let i = 0; i < 27; i += 1) {
				const res = await events(`discord/ch/${900000000000001 + i}`);
				expect(res.status).toBe(200);
				opened.push(res);
			}
			expect(scheduler.jobs).toHaveLength(32);
			const over = await events("discord/ch/900000000000099");
			expect(over.status).toBe(429);
			expect(await over.json()).toEqual({ error: "too_many_live_origins" });
			// Closing every stream frees the channels: a new origin is accepted again. The disconnect reaches the
			// server as an event (each origin's subscriber count falling to 0), so wait for that event with a bound
			// instead of hopping a fixed number of times: under load the socket close is slow to arrive.
			await Promise.all(opened.map((res) => res.body?.cancel()));
			await bounded(
				(async () => {
					for (;;) {
						if (counts.size === 32 && [...counts.values()].every((n) => n === 0)) return;
						await settle();
					}
				})(),
				"all live channels to close",
			);
			expect(scheduler.jobs).toHaveLength(0);
			const again = await events("discord/ch/900000000000099");
			expect(again.status).toBe(200);
			await again.body?.cancel();
		});
	});

	describe("live block renderer", () => {
		test("AC-8: script and image markdown in the streamed text render as text, never as elements", () => {
			const html = renderLiveTurn(
				{
					...view(1, "<script>alert(1)</script>\n\n![x](https://evil/x.png)"),
					thinking: "<img src=x onerror=alert(1)>",
					toolCalls: [{ name: "<script>", summary: "<img src=y>" }],
					running: [{ name: "bash", summary: "<b>빌드</b>", ageMs: 3000, outputTail: "<script>x</script>" }],
					retry: { attempt: 1, error: "<img src=z>" },
				},
				renderMarkdown,
				{ settling: false },
			);
			expect(html).toContain("is-live");
			expect(html).not.toMatch(/<script/i);
			expect(html).not.toMatch(/<img/i);
			expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
			expect(html).toContain("재시도 1회");
		});
	});

	describe("finished tool steps", () => {
		const clock = {
			t: 5_000,
			now(): number {
				return this.t;
			},
		};
		const start = (id: string, name: string, intent: string): OmpEvent => ({
			type: "tool_execution_start",
			toolCallId: id,
			toolName: name,
			args: {},
			intent,
		});
		const end = (id: string, isError?: boolean): OmpEvent => ({
			type: "tool_execution_end",
			toolCallId: id,
			...(isError === undefined ? {} : { isError }),
		});

		test("AC-1: start then end puts name, summary, elapsed ms and failure in view().done", () => {
			const live = new LiveTurn(clock, "m1");
			live.feed(start("a", "read", "파일 읽기"));
			clock.t += 1_500;
			live.feed(end("a"));
			live.feed(start("b", "bash", "빌드"));
			clock.t += 200;
			live.feed(end("b", true));
			live.feed(start("c", "grep", "찾기"));
			expect(live.view()?.done).toEqual([
				{ name: "read", summary: "파일 읽기", ms: 1_500, failed: false },
				{ name: "bash", summary: "빌드", ms: 200, failed: true },
			]);
			expect(live.view()?.running.map((tool) => tool.name)).toEqual(["grep"]);
		});

		test("AC-1: from the 7th finished step on, the oldest drops", () => {
			const live = new LiveTurn(clock, "m1");
			for (let i = 1; i <= 8; i++) {
				live.feed(start(`t${i}`, `tool${i}`, `단계 ${i}`));
				live.feed(end(`t${i}`));
			}
			live.feed(start("last", "x", "진행"));
			expect(live.view()?.done.map((step) => step.name)).toEqual([
				"tool3",
				"tool4",
				"tool5",
				"tool6",
				"tool7",
				"tool8",
			]);
		});

		test("AC-2: an end with no matching start, or an empty id, leaves done alone", () => {
			const live = new LiveTurn(clock, "m1");
			live.feed(start("a", "read", "읽기"));
			live.feed(end("never-started"));
			live.feed(end(""));
			const seq = live.view()?.seq;
			expect(live.view()?.done).toEqual([]);
			live.feed(end("never-started"));
			expect(live.view()?.seq).toBe(seq as number);
		});

		test("AC-1: the render shows finished and running steps in one live-steps list, in order", () => {
			const html = renderLiveTurn(
				{
					...view(1, ""),
					done: [
						{ name: "read", summary: "<b>읽기</b>", ms: 1_200, failed: false },
						{ name: "bash", summary: "빌드", ms: 62_000, failed: true },
					],
					running: [{ name: "grep", summary: "찾는 중", ageMs: 3_000, outputTail: "" }],
				},
				renderMarkdown,
				{ settling: false },
			);
			expect(html).toContain('class="live-steps"');
			const read = html.indexOf("<b>read</b>");
			const bash = html.indexOf("<b>bash</b>");
			const grep = html.indexOf("<b>grep</b>");
			expect(read).toBeGreaterThan(0);
			expect(bash).toBeGreaterThan(read);
			expect(grep).toBeGreaterThan(bash);
			expect(html).toContain("&lt;b&gt;읽기&lt;/b&gt;");
			expect(html).toContain("1초");
			expect(html).toContain("실패 · 1분 2초");
			expect(html).toContain("live-step is-running");
		});

		test("AC-1: a view with no done, or an empty one, keeps today's running folds", () => {
			const running = [{ name: "grep", summary: "찾는 중", ageMs: 3_000, outputTail: "" }];
			const old = { ...view(1, ""), running } as Partial<LiveView>;
			delete old.done;
			for (const shown of [old, { ...old, done: [] }]) {
				const html = renderLiveTurn(shown, renderMarkdown, { settling: false });
				expect(html).not.toContain("live-steps");
				expect(html).toContain("tool-call");
			}
		});
	});
});

describe("dashboard-live-latency", () => {
	const ORIGIN = "discord/ch/300000000000000001/t/900000000000000009";
	/** The bound of the claim: a turn start or end reaches a subscriber within this long. */
	const LATENCY_MS = 1_000;
	/** A bound on the wait for any one event, so a missed one fails the test instead of hanging it. */
	const WAIT_MS = 5_000;

	const running = (seq: number): LiveView => ({
		seq,
		updatedAt: 1_000 + seq,
		inboundId: "m1",
		text: "",
		thinking: "",
		toolCalls: [],
		running: [],
		done: [],
	});

	/** The live state the daemon would report; the test flips it to start and end a turn. */
	let state: LiveView | null = null;
	const stops: Array<() => void> = [];
	afterEach(() => {
		state = null;
		for (const stop of stops.splice(0)) stop();
	});

	interface EventReader {
		read(): Promise<{ value?: Uint8Array; done: boolean }>;
		cancel(): Promise<void>;
	}

	/** Reads `live` events off the stream until one satisfies `want`; resolves with the time it arrived. */
	async function arrival(
		reader: EventReader,
		buffer: { text: string },
		want: (live: LiveView | null) => boolean,
	): Promise<number> {
		const decoder = new TextDecoder();
		const timer = setTimeout(() => void reader.cancel(), WAIT_MS);
		try {
			for (;;) {
				const frame = /event: live\ndata: (.*)\n\n/.exec(buffer.text);
				if (frame !== null) {
					buffer.text = buffer.text.slice((frame.index ?? 0) + frame[0].length);
					if (want((JSON.parse(frame[1] as string) as { live: LiveView | null }).live)) return performance.now();
					continue;
				}
				const { value, done } = await reader.read();
				if (done) throw new Error("the live stream ended before the expected event");
				buffer.text += decoder.decode(value, { stream: true });
			}
		} finally {
			clearTimeout(timer);
		}
	}

	test("AC-A3: a turn starting and a turn ending reach a live subscriber within one second", async () => {
		// The live reads run when the test fires them; each keeps the gap the server asked for (its real interval), so
		// the worst case of a change made right after a read is that gap plus the measured read and delivery.
		const reads: Array<{ ms: number; run: () => void }> = [];
		let planned = Promise.withResolvers<void>();
		const nextRead = async (): Promise<{ ms: number; run: () => void }> => {
			while (reads.length === 0) {
				planned = Promise.withResolvers<void>();
				await within(planned.promise, WAIT_MS, "the next live read planned");
			}
			return reads.shift() as { ms: number; run: () => void };
		};
		const server = startDashboardServer({
			port: 0,
			hostname: "127.0.0.1",
			snapshot: async () => {
				throw new Error("the page is not under test here");
			},
			live: async () => state,
			liveSchedule: (fn, ms) => {
				let cancelled = false;
				reads.push({
					ms,
					run: () => {
						if (!cancelled) fn();
					},
				});
				planned.resolve();
				return () => {
					cancelled = true;
				};
			},
		});
		stops.push(() => server.stop(true));
		const opening = fetch(
			`http://127.0.0.1:${server.port}/api/thread/live/events?origin=${encodeURIComponent(ORIGIN)}`,
		);
		// The first subscriber's read runs at once.
		const first = await nextRead();
		expect(first.ms).toBe(0);
		first.run();
		const response = await opening;
		if (response.body === null) throw new Error("no event stream body");
		const reader = response.body.getReader();
		stops.push(() => void reader.cancel());
		const buffer = { text: "" };

		// The idle answer first: the next read follows right behind it, the worst moment to change state.
		await arrival(reader, buffer, (live) => live === null);

		const toStart = await nextRead();
		state = running(1);
		const started = performance.now();
		toStart.run();
		const startedAt = await arrival(reader, buffer, (live) => live?.seq === 1);
		expect(toStart.ms + (startedAt - started)).toBeLessThan(LATENCY_MS);

		const toEnd = await nextRead();
		state = null;
		const ended = performance.now();
		toEnd.run();
		const endedAt = await arrival(reader, buffer, (live) => live === null);
		expect(toEnd.ms + (endedAt - ended)).toBeLessThan(LATENCY_MS);
	});
});
