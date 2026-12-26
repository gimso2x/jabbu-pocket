import { describe, expect, test } from "bun:test";
import { offSnapshot, runningDaemon } from "./helpers/dashboard-fixtures";
import { type DrawnElement, drawPage } from "./helpers/dashboard-page";

const NOW = "2026-11-25T10:00:00+09:00";
const key = (name: string) => `discord:jabbu/work/${name}`;

const flow = (name: string, over: Record<string, unknown> = {}) => ({
	originKey: key(name),
	startedAt: "2026-11-25T09:47:00+09:00",
	live: true,
	subs: [],
	subsTotal: 0,
	subsRunning: 0,
	...over,
});

const thread = (name: string, column: string, over: Record<string, unknown> = {}) => ({
	originKey: key(name),
	threadRef: null,
	title: `title-${name}`,
	column,
	updatedAt: NOW,
	latest: { ageMs: 120_000 },
	...over,
});

const snapshot = (flows: unknown[], over: Record<string, unknown> = {}, flowsTotal = flows.length) => ({
	...offSnapshot({ generatedAt: NOW, daemon: runningDaemon() }),
	lanes: {
		ok: true,
		items: flows.map((f) => {
			const { originKey } = f as { originKey: string };
			return { originKey, title: `title-${originKey.split("/").at(-1)}` };
		}),
	},
	turns: { ok: true, threads: [] },
	approvals: { ok: true, items: [] },
	flows: { ok: true, items: flows, flowsTotal, cut: [] },
	...over,
});

type Page = Awaited<ReturnType<typeof drawPage>>;

const cards = (page: Page) => page.all.filter((n) => n.cls === "job");
const card = (page: Page, name: string) =>
	cards(page).find((n) => page.text(n).includes(`title-${name}`)) as DrawnElement;
const pressed = (page: Page) =>
	cards(page)
		.filter((n) => n.attrs["aria-pressed"] === "true")
		.map((n) => page.text(n.kids[0] as DrawnElement));
const count = (page: Page, label: string) => {
	const chip = page.all.find((n) => n.cls.startsWith("chip") && n.kids[0] === label) as DrawnElement;
	return Number(page.text(chip.kids[1] as DrawnElement));
};

describe("status page flows", () => {
	const talk = flow("talk");
	const landing = flow("landing", { stage: "land", live: false });
	const held = flow("held", { stage: "work", note: "멈춰 둠", pausedAt: NOW, live: false });
	const working = flow("working", { stage: "work" });
	const fanned = flow("fanned", {
		stage: "check",
		subs: [{ name: "Checker", state: "running", ms: 60_000 }],
		subsTotal: 1,
		subsRunning: 1,
	});

	test("opens a lane with running subtasks, then a working lane, then a landing one, then a conversation", async () => {
		for (const [flows, expected] of [
			[[talk, landing, held, working, fanned], "title-fanned"],
			[[talk, landing, held, working], "title-working"],
			[[talk, held, landing], "title-landing"],
			[[talk], "title-talk"],
			[[flow("parked", { stage: "check", note: "멈춰 둠", live: false }), talk], "title-talk"],
		] as const) {
			const page = await drawPage(snapshot([...flows]));
			expect(pressed(page)).toEqual([expected]);
		}
	});

	test("a clicked card stays chosen across polls until its flow ends", async () => {
		const page = await drawPage(snapshot([working, landing]));
		card(page, "landing").emit("click");
		expect(pressed(page)).toEqual(["title-landing"]);

		await page.refresh(snapshot([fanned, working, landing]));
		expect(pressed(page)).toEqual(["title-landing"]);
		// One poll that cannot read the flows ends none of them.
		await page.refresh(snapshot([], { flows: { ok: false, error: "x" } }));
		await page.refresh(snapshot([fanned, working, landing]));
		expect(pressed(page)).toEqual(["title-landing"]);

		await page.refresh(snapshot([fanned, working]));
		expect(pressed(page)).toEqual(["title-fanned"]);
	});

	test("does not count the work past the limit a second time", async () => {
		const page = await drawPage(
			snapshot([flow("a", { stage: "work" })], {
				flows: {
					ok: true,
					items: [flow("a", { stage: "work" })],
					flowsTotal: 3,
					cut: [{ originKey: key("cut"), threadRef: "1:9" }, { originKey: key("asked") }],
				},
				turns: { ok: true, threads: [thread("cut", "working")] },
				approvals: { ok: true, items: [{ summary: "go?", originKey: key("asked") }] },
				jobs: { ok: true, items: [{ title: "job-in-cut", state: "running", health: "ok", thread: "1:9" }] },
			}),
		);
		expect(count(page, "진행")).toBe(2);
		expect(cards(page)).toHaveLength(1);
	});

	test("counts each conversation once and leaves the ones that need a look out of the count only", async () => {
		const flows = [
			flow("a", { stage: "work", threadRef: "1:2" }),
			flow("b", { stage: "land", live: false }),
			flow("c"),
		];
		const job = (title: string, ref?: string) => ({ title, state: "running", health: "ok", thread: ref });
		const page = await drawPage(
			snapshot(
				flows,
				{
					turns: {
						ok: true,
						threads: [thread("a", "working"), thread("peer", "working"), thread("c", "attention")],
					},
					approvals: { ok: true, items: [{ summary: "go?", originKey: key("b") }] },
					jobs: { ok: true, items: [job("job-in-a", "1:2"), job("job-alone")] },
				},
				5,
			),
		);
		// 5 flows + the peer thread + the lone job - the two that are asked about.
		expect(count(page, "진행")).toBe(5);
		expect(cards(page).map((n) => page.text(n.kids[0] as DrawnElement))).toEqual([
			"title-a",
			"title-b",
			"title-c",
			"title-peer",
			"job-alone",
		]);
		expect(page.all.some((n) => n.cls === "note more" && page.text(n).startsWith("2"))).toBe(true);
	});

	test("a card says what is being done, without the criterion prefix", async () => {
		const todo = (...items: Array<[string, string]>) => ({
			done: 1,
			total: items.length,
			items: items.map(([text, status]) => ({ text, status })),
		});
		const page = await drawPage(
			snapshot([
				flow("doing", {
					todo: todo(["AC-1: read", "completed"], ["AC-3: wire it", "in_progress"], ["later", "pending"]),
				}),
				flow("between", { todo: todo(["read", "completed"], ["AC-12: verify", "pending"]) }),
				flow("bare"),
			]),
		);
		const line = (name: string) =>
			page.text(card(page, name).kids.find((k) => typeof k !== "string" && k.cls === "now") as DrawnElement);
		expect(line("doing")).toBe("wire it");
		expect(line("between")).toBe("다음: verify");
		expect(line("bare")).toContain("없음");
		expect(page.all.map(page.text).join("\n")).not.toContain("AC-3");
	});

	const nowOf = (page: Page, name: string) =>
		page.text(card(page, name).kids.find((k) => typeof k !== "string" && k.cls === "now") as DrawnElement);

	test("AC-13: a lane still waiting to land is not also listed or counted as finished", async () => {
		const page = await drawPage(
			snapshot([flow("landing", { stage: "land", note: "머지 기다림", live: false })], {
				flows: {
					ok: true,
					items: [flow("landing", { stage: "land", note: "머지 기다림", live: false })],
					flowsTotal: 2,
					cut: [{ originKey: key("cut") }],
				},
				turns: { ok: true, threads: ["landing", "cut", "over"].map((name) => thread(name, "done")) },
			}),
		);
		expect(count(page, "하루 새 끝난 일")).toBe(1);
		const rows = page.all
			.filter((n) => n.cls === "row")
			.map(page.text)
			.join("\n");
		expect(rows).toContain("title-over");
		expect(rows).not.toContain("title-landing");
		expect(rows).not.toContain("title-cut");
	});

	test("AC-14: a card past the work stage or paused says what it waits for", async () => {
		const done = { done: 1, total: 1, items: [{ text: "read", status: "completed" }] };
		const page = await drawPage(
			snapshot([
				flow("checking", { stage: "check", todo: done }),
				flow("landing", { stage: "land", note: "머지 확인 필요", todo: done }),
				flow("parked", { stage: "work", note: "멈춰 둠", pausedAt: NOW, todo: done }),
				flow("fixing", { stage: "work", note: "고칠 것 있음", todo: done }),
			]),
		);
		expect(nowOf(page, "checking")).toBe("검사 중");
		expect(nowOf(page, "landing")).toBe("머지 확인 필요");
		expect(nowOf(page, "parked")).toBe("멈춰 둠");
		expect(nowOf(page, "fixing")).toBe("할 일 모두 끝남");
	});

	test("AC-15: stacked criterion prefixes all come off", async () => {
		const items = [{ text: "AC-1: AC-B1: wire it", status: "in_progress" }];
		const page = await drawPage(snapshot([flow("doing", { todo: { done: 0, total: 1, items } })]));
		expect(nowOf(page, "doing")).toBe("wire it");
		expect(page.all.map(page.text).join("\n")).not.toContain("AC-");
	});

	test("an opened fold stays open when the page redraws", async () => {
		const page = await drawPage(snapshot([working]));
		const folds = () => page.all.filter((n) => n.tag === "details");
		const first = folds()[0] as DrawnElement;
		first.open = true;
		first.emit("toggle");
		await page.refresh(snapshot([working]));
		expect(folds()[0]).not.toBe(first);
		expect(folds().map((n) => n.open)).toEqual(folds().map((_, i) => i === 0));
	});

	test("says so when nothing is running, and names unread flows", async () => {
		const idle = await drawPage(snapshot([]));
		expect(idle.all.map(idle.text).join("\n")).toContain("지금 도는 일 없음");
		expect(cards(idle)).toEqual([]);

		const unread = await drawPage(snapshot([], { flows: { ok: false, error: "raw-read-error" } }));
		const shown = unread.all.map(unread.text).join("\n");
		expect(shown).toContain("작업 흐름");
		expect(shown).not.toContain("raw-read-error");
	});
});
