import type { BoardCard, BoardView } from "../../src/dashboard/board";
import { SCRIPT } from "../../src/dashboard/html";
import type { renderDashboardMain } from "../../src/dashboard/main-view";
import type { DashboardSnapshot, TaskInfo } from "../../src/dashboard/snapshot";
import type { ThreadInfo } from "../../src/dashboard/turn-board";

/**
 * The page's inline SCRIPT evaluated as the browser runs it, exposing the shipped globals in `names`
 * (`"renderDashboardMain, turnOf"`). `doc` replaces the stub `document`.
 */
export function shipped<T>(names: string, doc: object = { getElementById: () => ({}) }): T {
	return new Function("document", "setInterval", `${SCRIPT}\nreturn { ${names} };`)(doc, () => 0) as T;
}

/** The shipped client's renderDashboardMain: it must draw what the server draws. */
export const clientRender = (): typeof renderDashboardMain =>
	shipped<{ renderDashboardMain: typeof renderDashboardMain }>("renderDashboardMain").renderDashboardMain;

/** A BoardCard factory: key = paneId, a local "oci" pane, `since` and `workspaceId` the file's own. */
export function cardMaker(since: number, workspaceId = "w1") {
	return (key: string, status: string, column: BoardCard["column"], extra: Partial<BoardCard> = {}): BoardCard => ({
		key,
		local: true,
		machineId: "local",
		machineName: "oci",
		paneId: key,
		workspaceId,
		workspaceLabel: "main",
		tabLabel: "tab",
		paneLabel: `pane ${key}`,
		name: `agent-${key}`,
		agent: "omp",
		status,
		column,
		unknown: false,
		since,
		cwd: "/srv/work",
		...extra,
	});
}

/** A TaskInfo factory: `defaults` (risk, updatedAt, acTotal, …) replace the shared ones, `extra` replaces per call. */
export function taskMaker(defaults: Partial<TaskInfo> = {}) {
	return (taskId: string, extra: Partial<TaskInfo> = {}): TaskInfo => ({
		taskId,
		title: `title ${taskId}`,
		risk: "L2",
		status: "working",
		host: "local",
		agent: taskId.toLowerCase(),
		runtime: "herdr",
		branch: `task/${taskId}`,
		open: true,
		updatedAt: "2026-11-04T09:30:00+09:00",
		acTotal: 3,
		...defaults,
		...extra,
	});
}

/** The `{ ok: false }` section value of a snapshot that does not exercise the section. */
export const OFF = { ok: false as const, error: "not in this test" };

/** A snapshot whose daemon and every section but tasks/herdr are off; `over` replaces sections. */
export function offSnapshot(
	over: Partial<DashboardSnapshot> = {},
	off: { ok: false; error: string } = OFF,
): DashboardSnapshot {
	return {
		generatedAt: "2026-11-04T10:00:00+09:00",
		timezone: "Asia/Seoul",
		daemon: off,
		turns: off,
		tasks: { ok: true, items: [] },
		lanes: off,
		herdr: { ok: true, hosts: [] },
		approvals: off,
		monitors: off,
		alerts: off,
		gates: off,
		backup: off,
		jobs: off,
		...over,
	};
}

type LiveDaemon = Extract<DashboardSnapshot["daemon"], { ok: true }>;

/** A running daemon with all counters at zero (no timezone); `over` replaces fields. */
export function runningDaemon(over: Partial<LiveDaemon> = {}): LiveDaemon {
	return {
		ok: true,
		running: true,
		ompVersion: "1",
		origins: 1,
		busy: 0,
		ledger: { pending: 0, inflight: 0, confirmed: 0, ambiguous: 0, expired: 0 },
		inbound: { pending: 0, dispatched: 0, answered: 0, failed_notified: 0, discarded: 0, uncertain: 0 },
		monitors: { count: 0, next: null },
		openGates: [],
		...over,
	};
}

/** A snapshot with every section ok and empty, a closed "daemon" gate and a backup 30 minutes old at `backupAt`. */
export function liveSnapshot(
	generatedAt: string,
	backupAt: string,
	daemon: LiveDaemon,
	over: Partial<DashboardSnapshot> = {},
): DashboardSnapshot {
	return {
		generatedAt,
		timezone: "Asia/Seoul",
		daemon,
		turns: { ok: true, items: [], threads: [] },
		tasks: { ok: true, items: [] },
		lanes: { ok: true, items: [] },
		herdr: { ok: true, hosts: [] },
		approvals: {
			ok: true,
			stats: { days: 7, approved: 0, denied: 0, expired: 0, replied: 0, medianAnswerMs: null },
			recent: [],
			items: [],
		},
		monitors: { ok: true, items: [] },
		alerts: { ok: true, items: [] },
		gates: { ok: true, items: [{ name: "daemon", state: "closed", detail: "ok" }] },
		backup: { ok: true, local: { at: backupAt, ageMs: 1_800_000 }, offsite: null },
		jobs: { ok: true, items: [] },
		...over,
	};
}

/** A connected board view of `cards` at `now`; `machines` default to the one local "oci". */
export function boardViewOf(
	now: number,
	cards: BoardCard[] = [],
	machines: BoardView["machines"] = [{ id: "local", name: "oci", connected: true }],
): BoardView {
	return { ok: true, generatedAt: now, machines, cards };
}

type ThreadOver = Partial<Omit<ThreadInfo, "latest">> & { latest?: Partial<ThreadInfo["latest"]> };

/** A ThreadInfo factory: `defaults` replace the shared fields (and merge into `latest`), `over` replaces per call. */
export function threadMaker(defaults: ThreadOver = {}) {
	return (over: ThreadOver = {}): ThreadInfo => ({
		originKey: "discord/ch/300000000000000001/t/1",
		threadRef: "300000000000000001:1",
		kind: "message",
		title: "t",
		column: "working",
		turnCount: 1,
		openCount: 1,
		runCount: 1,
		pendingCount: 0,
		stalledCount: 0,
		updatedAt: "2026-11-25T03:00:00Z",
		recent: [],
		...defaults,
		...over,
		latest: {
			inboundId: 1,
			state: "dispatched",
			createdAt: "2026-11-25T03:00:00Z",
			preview: "x",
			ageMs: 1000,
			silentMs: 1000,
			stalled: false,
			waitReason: null,
			...defaults.latest,
			...over.latest,
		},
	});
}
