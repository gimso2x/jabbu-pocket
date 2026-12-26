import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, linkSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { closeReadDbs } from "../src/dashboard/read-db";
import { buildSnapshot } from "../src/dashboard/snapshot";
import { createFlowReader, type FlowResult, type WorkFlow } from "../src/dashboard/work-flow";
import { readFdRange } from "../src/omp/tail-scan";
import { localIso } from "../src/time";
import { openSeeded } from "./helpers/dashboard-db";
import { stubSnapshotDeps } from "./helpers/dashboard-snapshot";
import { useTempDirs } from "./helpers/tracked-temp-dir";

afterEach(closeReadDbs);

const NOW = Date.parse("2026-11-04T12:00:00Z");
const MINUTE = 60_000;
const TZ = "Asia/Seoul";

const at = (minutesAgo: number): string => new Date(NOW - minutesAgo * MINUTE).toISOString();
const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
const session = (minutesAgo: number): string => line({ type: "session", id: "s", timestamp: at(minutesAgo) });
const user = (minutesAgo: number, text = "go"): string =>
	line({ type: "message", timestamp: at(minutesAgo), message: { role: "user", content: text } });
const assistant = (minutesAgo: number, stopReason = "stop"): string =>
	line({ type: "message", timestamp: at(minutesAgo), message: { role: "assistant", content: [], stopReason } });
const custom = (minutesAgo: number, pad = ""): string =>
	line({ type: "custom", timestamp: at(minutesAgo), customType: "note", data: pad });
const todo = (minutesAgo: number, tasks: Array<[string, string]>, over: Record<string, unknown> = {}): string =>
	line({
		type: "message",
		timestamp: at(minutesAgo),
		message: {
			role: "toolResult",
			toolName: "todo",
			content: [],
			details: { op: "done", phases: [{ name: "P", tasks: tasks.map(([content, status]) => ({ content, status })) }] },
			...over,
		},
	});
/** Lines without anything the reader looks for, `bytes` long in all. */
const filler = (bytes: number): string => {
	const one = custom(1, "x".repeat(4000));
	return one.repeat(Math.ceil(bytes / one.length));
};

describe("dashboard work flows", () => {
	const tempDir = useTempDirs();
	let home: string;
	let db: Database;
	let seq: number;

	beforeEach(() => {
		home = tempDir("jabbu-flow-");
		db = openSeeded(join(home, "jabbu.db"), NOW);
		seq = 0;
	});
	afterEach(() => db.close());

	interface LaneSeed {
		status?: string;
		meta?: Record<string, unknown> | string;
		history?: unknown[] | string;
		createdAgo?: number;
		updatedAgo?: number;
	}
	function lane(name: string, seed: LaneSeed = {}): { key: string; file: string } {
		const key = `discord:g:${name}`;
		const dir = join(home, "sessions", name);
		mkdirSync(dir, { recursive: true });
		const text = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));
		db.run(
			`INSERT INTO lanes (name, title, thread_ref, origin_key, cwd, session_dir, status, history, meta, created_at, updated_at)
			 VALUES (?, ?, ?, ?, '/tmp', ?, ?, ?, ?, ?, ?)`,
			[
				name,
				name,
				`g:${name}`,
				key,
				dir,
				seed.status ?? "working",
				text(seed.history ?? []),
				text(seed.meta ?? {}),
				NOW - (seed.createdAgo ?? 30) * MINUTE,
				NOW - (seed.updatedAgo ?? 1) * MINUTE,
			],
		);
		return { key, file: join(dir, "main.jsonl") };
	}
	function origin(key: string, file: string): void {
		db.run("INSERT INTO origins (origin_key, epoch, session_dir, session_file, updated_at) VALUES (?, 1, ?, ?, ?)", [
			key,
			join(file, ".."),
			file,
			NOW,
		]);
	}
	function turn(key: string, dispatchedAgo: number, state = "dispatched"): void {
		seq += 1;
		db.run(
			`INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, state, created_at, dispatched_at, thread_ref)
			 VALUES (?, ?, 1, 't', ?, ?, ?, ?)`,
			[`m${seq}`, key, state, NOW - dispatchedAgo * MINUTE, NOW - dispatchedAgo * MINUTE, `g:${seq}`],
		);
	}
	function sub(main: string, name: string, content: string): string {
		const dir = main.replace(/\.jsonl$/, "");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, `${name}.jsonl`);
		writeFileSync(file, content);
		return file;
	}
	const input = () => ({ db, now: NOW, iso: (ms: number) => localIso(ms, TZ) });
	async function flows(): Promise<FlowResult> {
		const snapshot = await buildSnapshot(stubSnapshotDeps({ homeDir: home, now: () => NOW }));
		if (!snapshot.flows?.ok) throw new Error(`flows failed: ${snapshot.flows?.error}`);
		return snapshot.flows;
	}
	const only = async (): Promise<WorkFlow> => {
		const { items } = await flows();
		expect(items).toHaveLength(1);
		return items[0] as WorkFlow;
	};

	test("AC-1: a working lane carries its stage, to-do counts, sub-agents and last report", async () => {
		const { key, file } = lane("a", {
			history: [
				{ at: NOW - 9 * MINUTE, event: "needs_owner", detail: "older question" },
				{ at: NOW - 5 * MINUTE, event: "progress", detail: "half done" },
				{ at: NOW - 4 * MINUTE, event: "steered", detail: "not a report" },
			],
		});
		turn(key, 20);
		writeFileSync(
			file,
			session(30) +
				todo(10, [
					["AC-1: read", "completed"],
					["AC-2: write", "in_progress"],
					["drop", "abandoned"],
					["wait", "blocked"],
				]) +
				todo(9, [["seen only", "pending"]], { isError: true }) +
				todo(8, [["seen only", "pending"]], { details: { op: "view", phases: [] } }),
		);
		sub(file, "Scout", session(10) + user(10) + assistant(2));
		sub(file, "changes", session(10) + custom(3));
		const flow = await only();
		expect(flow).toMatchObject({ originKey: key, threadRef: "g:a", stage: "work", live: true });
		expect(flow.startedAt).toBe(localIso(NOW - 30 * MINUTE, TZ));
		expect(flow.todo).toEqual({
			done: 1,
			total: 3,
			items: [
				{ text: "AC-1: read", status: "completed" },
				{ text: "AC-2: write", status: "in_progress" },
				{ text: "wait", status: "blocked" },
			],
		});
		expect(flow.subs).toEqual([{ name: "Scout", state: "done", ms: 8 * MINUTE }]);
		expect(flow).toMatchObject({ subsTotal: 1, subsRunning: 0 });
		expect(flow.report).toEqual({ text: "half done", at: localIso(NOW - 5 * MINUTE, TZ), asksOwner: false });
	});

	test.each([
		["working", {}, "work", undefined],
		["not-done", {}, "work", "고칠 것 있음"],
		["done-claimed", {}, "check", undefined],
		["closed", { land: { state: "pending" } }, "land", "머지 기다림"],
		["closed", { land: { state: "pending", requestedBy: "auto" } }, "land", "반영 중"],
		["closed", { land: { state: "pr-open" } }, "land", "PR 검사·머지 기다림"],
		["closed", { land: { state: "blocked" } }, "land", "머지 확인 필요"],
		["closed", { land: { state: "merged-not-pushed" } }, "land", "확인 필요"],
		["paused", { pausedFrom: "done-claimed", pausedAt: NOW - MINUTE }, "check", "멈춰 둠"],
		["paused", { pausedFrom: "not-done", pausedAt: NOW - MINUTE }, "work", "멈춰 둠"],
		["paused", {}, "work", "멈춰 둠"],
	])("AC-1: a %s lane with %j is at stage %s", async (status, meta, stage, note) => {
		lane("a", { status, meta });
		const flow = await only();
		expect(flow.stage).toBe(stage as "work");
		expect(flow.note).toBe(note);
		expect(flow.pausedAt).toBe("pausedAt" in meta ? localIso(NOW - MINUTE, TZ) : undefined);
	});

	test("AC-1: landed, discarded and land-less closed lanes have no flow", async () => {
		lane("a", { status: "closed", meta: { land: { state: "landed" } } });
		lane("b", { status: "closed", meta: { land: { state: "discarded" } } });
		lane("c", { status: "closed" });
		expect(await flows()).toMatchObject({ items: [], flowsTotal: 0 });
	});

	test("AC-2: sub-agent endings, durations and the same file after the main turn ended", async () => {
		const { key, file } = lane("a");
		turn(key, 20);
		writeFileSync(file, session(30));
		sub(file, "Stopped", session(20) + user(20) + assistant(12) + custom(5));
		sub(file, "Errored", session(20) + assistant(11, "error"));
		sub(file, "Aborted", session(20) + assistant(13, "aborted") + user(10));
		sub(file, "Again", session(20) + assistant(12) + user(6));
		sub(file, "Busy", session(20) + user(20) + assistant(4, "toolUse"));
		const states = async () =>
			Object.fromEntries((await only()).subs.map((item) => [item.name, [item.state, item.ms / MINUTE]]));
		expect(await states()).toEqual({
			Stopped: ["done", 8],
			Errored: ["aborted", 9],
			Aborted: ["aborted", 10],
			Again: ["running", 20],
			Busy: ["running", 20],
		});
		expect((await only()).subsRunning).toBe(2);
		db.run("UPDATE inbound SET state = 'answered'");
		expect(await states()).toMatchObject({ Again: ["done", 14], Busy: ["done", 16] });
	});

	test("shows at most six sub-agents, running first then the latest ended", async () => {
		const { key, file } = lane("a");
		turn(key, 20);
		writeFileSync(file, session(30));
		for (let i = 1; i <= 7; i++) sub(file, `done${i}`, session(20) + assistant(i));
		sub(file, "live", session(20) + user(19));
		const flow = await only();
		expect(flow.subs.map((item) => item.name)).toEqual(["live", "done1", "done2", "done3", "done4", "done5"]);
		expect(flow).toMatchObject({ subsTotal: 8, subsRunning: 1 });
	});

	test("AC-3: usual needs ten first claims of the same risk", async () => {
		const sample = (name: string, minutes: number, meta: Record<string, unknown> | string = {}, history?: string) =>
			lane(name, {
				status: "closed",
				meta,
				createdAgo: 1000,
				history: history ?? [
					{ at: NOW - (1000 - minutes) * MINUTE, event: "claim" },
					{ at: NOW, event: "claim" },
				],
			});
		for (let i = 1; i <= 10; i++) sample(`l3-${i}`, i, i % 2 === 0 ? { risk: "L3" } : {});
		for (let i = 1; i <= 9; i++) sample(`l2-${i}`, i, { risk: "L2" });
		sample("discarded", 500, { risk: "L2", land: { state: "discarded" } });
		sample("unclaimed", 500, { risk: "L2" }, "[]");
		sample("broken", 500, { risk: "L2" }, "{not json");
		sample("broken-meta", 500, "{not json");
		lane("unrated", { createdAgo: 2 });
		lane("rated", { meta: { risk: "L2" }, createdAgo: 3 });
		lane("claimed", { status: "done-claimed", createdAgo: 4 });
		const { items } = await flows();
		const usual = Object.fromEntries(items.map((item) => [item.threadRef, item.usual]));
		expect(usual).toEqual({
			"g:unrated": { p20Ms: 2 * MINUTE, p80Ms: 8 * MINUTE, count: 10 },
			"g:rated": undefined,
			"g:claimed": undefined,
		});
	});

	test("AC-4: to-do text, sub-agent names and reports are masked before the cut, and no brief leaves", async () => {
		const straddling = `${"a".repeat(72)} xoxb-TEST-0123456789`;
		const { key, file } = lane("a", {
			history: [{ at: NOW, event: "needs_owner", detail: `${"b".repeat(294)} xoxb-TEST-0123456789 me@example.com` }],
		});
		turn(key, 20);
		writeFileSync(file, session(30) + todo(5, [[straddling, "pending"]]));
		sub(file, "xoxb-TEST-0", session(20) + user(20, "SECRET-BRIEF xoxb-TEST-1") + assistant(2));
		const flow = await only();
		const out = JSON.stringify(flow);
		expect(out).not.toContain("xoxb");
		expect(out).not.toContain("example.com");
		expect(out).not.toContain("SECRET-BRIEF");
		expect(flow.todo?.items[0]?.text.length).toBeLessThanOrEqual(80);
		expect(flow.report?.text.length).toBeLessThanOrEqual(300);
		expect(flow.report?.asksOwner).toBe(true);
		expect(flow.subs).toHaveLength(1);
	});

	test("AC-5: a lane without a readable session keeps its stage; a broken row drops only itself", async () => {
		const missing = lane("missing", { createdAgo: 1 });
		const broken = lane("broken", { createdAgo: 2 });
		writeFileSync(broken.file, 'garbage "toolName":"todo"\n{"half');
		const agy = lane("agy", { createdAgo: 3 });
		writeFileSync(agy.file, todo(1, [["x", "pending"]]));
		writeFileSync(join(agy.file, "..", "agy-conversation.json"), "{}");
		const linked = lane("linked", { createdAgo: 4 });
		const target = join(home, "elsewhere.jsonl");
		writeFileSync(target, todo(1, [["x", "pending"]]));
		symlinkSync(target, linked.file);
		origin(linked.key, linked.file);
		const good = lane("good", { createdAgo: 5 });
		writeFileSync(good.file, todo(1, [["x", "pending"]]));
		linkSync(target, sub(good.file, "keep", assistant(1)).replace("keep", "hard"));
		symlinkSync(target, join(good.file.replace(/\.jsonl$/, ""), "soft.jsonl"));
		lane("bad-row", { meta: "{not json" });
		const { items, flowsTotal } = await flows();
		expect(flowsTotal).toBe(5);
		expect(items.map((item) => item.threadRef)).toEqual(["g:missing", "g:broken", "g:agy", "g:linked", "g:good"]);
		for (const item of items.slice(0, 4)) {
			expect(item).toMatchObject({ stage: "work", subs: [], subsTotal: 0 });
			expect(item.todo).toBeUndefined();
		}
		expect(items[4]?.todo?.total).toBe(1);
		expect(items[4]?.subs.map((item) => item.name)).toEqual(["keep"]);
		expect(missing.key).toBe(items[0]?.originKey as string);
	});

	test("AC-7: a lane with an open turn counts once; a conversation starts at its first dispatched message", async () => {
		const open = lane("open", { createdAgo: 100 });
		turn(open.key, 10);
		const chatDir = join(home, "sessions", "chat");
		mkdirSync(chatDir, { recursive: true });
		const chat = join(chatDir, "main.jsonl");
		origin("discord:g:chat", chat);
		turn("discord:g:chat", 8, "sending");
		turn("discord:g:chat", 2);
		turn("discord:g:idle", 2, "answered");
		writeFileSync(chat, session(60) + todo(30, [["last turn", "pending"]]) + user(8) + user(2));
		sub(chat, "Old", assistant(20));
		sub(chat, "New", assistant(3));
		const { items } = await flows();
		expect(items.map((item) => item.originKey)).toEqual([open.key, "discord:g:chat"]);
		const conversation = items[1] as WorkFlow;
		expect(conversation.startedAt).toBe(localIso(NOW - 8 * MINUTE, TZ));
		expect(conversation.stage).toBeUndefined();
		expect(conversation.todo).toBeUndefined();
		expect(conversation.subs.map((item) => item.name)).toEqual(["New"]);
	});

	test("AC-7: orders by open turn, stage and start time and cuts at twelve", async () => {
		turn("discord:g:chat", 1);
		lane("paused", { status: "paused", createdAgo: 1 });
		lane("landing", { status: "closed", meta: { land: { state: "pr-open" } }, createdAgo: 1 });
		lane("claimed", { status: "done-claimed", createdAgo: 1 });
		lane("old", { createdAgo: 50 });
		lane("new", { status: "not-done", createdAgo: 2 });
		turn(lane("running", { status: "done-claimed", createdAgo: 500 }).key, 1);
		const order = async () => (await flows()).items.map((item) => item.originKey.split(":")[2]);
		expect(await order()).toEqual(["running", "new", "old", "claimed", "landing", "paused", "chat"]);
		for (let i = 0; i < 8; i++) lane(`more${i}`);
		const { items, flowsTotal, cut } = await flows();
		expect(items).toHaveLength(12);
		expect(flowsTotal).toBe(15);
		expect(cut.map((item) => item.originKey.split(":")[2]).at(-1)).toBe("chat");
		expect(cut).toHaveLength(3);
	});

	test("AC-6: unchanged files are not read again; appended and replaced ones are", () => {
		let reads = 0;
		const build = createFlowReader((fd, from, to) => {
			reads += 1;
			return readFdRange(fd, from, to);
		});
		const { file } = lane("a");
		writeFileSync(file, todo(5, [["one", "pending"]]));
		sub(file, "S", assistant(2));
		const first = build(input()).items[0];
		expect(reads).toBeGreaterThan(0);
		reads = 0;
		expect(build(input()).items[0]).toEqual(first);
		expect(reads).toBe(0);
		appendFileSync(file, todo(1, [["one", "completed"]]));
		expect(build(input()).items[0]?.todo?.done).toBe(1);
		writeFileSync(`${file}.next`, todo(1, [["two", "pending"]]));
		renameSync(`${file}.next`, file);
		expect(build(input()).items[0]?.todo?.items[0]?.text).toBe("two");
	});

	test("AC-6: a to-do further back than 4MB is not looked for", () => {
		const { file } = lane("a");
		writeFileSync(file, todo(5, [["far", "pending"]]) + filler(4 * 1024 * 1024 + 8192));
		expect(createFlowReader()(input()).items[0]?.todo).toBeUndefined();
	});

	test("AC-6: a build reads at most 32MB and does not cache what the budget cut", () => {
		let bytes = 0;
		const build = createFlowReader((fd, from, to) => {
			bytes += to - from;
			return readFdRange(fd, from, to);
		});
		const big = filler(4 * 1024 * 1024 + 8192);
		for (let i = 0; i < 8; i++) writeFileSync(lane(`big${i}`, { createdAgo: i + 1 }).file, big);
		writeFileSync(lane("last", { createdAgo: 100 }).file, todo(5, [["here", "pending"]]));
		expect(build(input()).items.at(-1)?.todo).toBeUndefined();
		expect(bytes).toBe(32 * 1024 * 1024);
		bytes = 0;
		expect(build(input()).items.at(-1)?.todo?.total).toBe(1);
		expect(bytes).toBeLessThan(64 * 1024);
	});
});
