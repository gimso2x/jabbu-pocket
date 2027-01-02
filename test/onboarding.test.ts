import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionButton, ChannelPort, MessageRef, OutboundMessage, PostTarget } from "../src/channel/port";
import { onboardingCommand } from "../src/cli/onboarding";
import type { JabbuConfig } from "../src/config";
import type { Daemon } from "../src/daemon/daemon";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { withOnboarding } from "../src/daemon/daemon-onboarding";
import { DiscordBinding } from "../src/discord/binding";
import { DiscordChannel } from "../src/discord/channel";
import { createLogger } from "../src/log";
import type { OmpAskQuestion } from "../src/omp/driver";
import { parseForm } from "../src/omp/form";
import {
	ONBOARDING_CURSOR,
	ONBOARDING_TOOL_DENIED,
	OnboardingError,
	type OnboardingState,
	ownerNotesBlank,
	readState,
} from "../src/onboarding/state";
import {
	buildOnboardingTool,
	FINISH_TEXT_MAX_CHARS,
	READS_MAX_CHARS,
	TOOLS_MAX_ENTRIES,
} from "../src/onboarding/tools";
import { redact } from "../src/redact";
import { ApprovalBroker } from "../src/safety/approval";
import { answerDialog } from "../src/safety/choice";
import type { HostToolDef } from "../src/safety/host-tools";
import { spawnSystemPrompt } from "../src/safety/prompt";
import { openStore, type Store } from "../src/store/db";
import { ManualTimers } from "./helpers/approval-timers";
import { CHANNEL, makeHome, OWNER, OWNER_DM, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

// First-run onboarding: the state machine and its owner-words check (store + tool), the daemon's read-only guard and
// prompt line on a real daemon ledger, the owner notes append, the CLI reset and the Cataly marker gate.
const ORIGIN = `discord/dm/${OWNER_DM}`;
const quietLog = (sink: (line: string) => void = () => {}) => createLogger({ sink, clock: { now: () => 0 }, redact });
const noSignal = { signal: new AbortController().signal };

describe("state machine", () => {
	let dir: string;
	let store: Store;
	let now: number;
	let seq: number;
	let notes: string;
	let logged: string[];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-onboarding-"));
		notes = join(dir, "owner.md");
		now = 1_000;
		seq = 0;
		logged = [];
		store = openStore({
			path: join(dir, "jabbu.db"),
			clock: { now: () => now },
			redact: (text) => text,
		});
		store.ensureOrigin(ORIGIN, join(dir, "s"));
	});
	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const tool = (): HostToolDef =>
		buildOnboardingTool({
			originKey: ORIGIN,
			store,
			notesPath: notes,
			timezone: "Asia/Seoul",
			now: () => now,
			log: quietLog((line) => logged.push(line)),
		});
	const call = (params: Record<string, unknown>) => tool().execute(params, noSignal);
	/** The same tool for another origin sharing this home's single onboarding cursor. */
	const toolFor = (originKey: string): HostToolDef =>
		buildOnboardingTool({
			originKey,
			store,
			notesPath: notes,
			timezone: "Asia/Seoul",
			now: () => now,
			log: quietLog((line) => logged.push(line)),
		});
	const callFor = (originKey: string, params: Record<string, unknown>) => toolFor(originKey).execute(params, noSignal);
	/** The owner (or a peer bot) writes `text` in the conversation, with the clock moving on around it. */
	const says = (text: string, peerUserId?: string) => {
		now += 10;
		store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: `m${++seq}`,
			textRef: text,
			...(peerUserId === undefined ? {} : { peerUserId }),
		});
		now += 10;
	};
	/** `says` in another origin sharing the same store and clock. */
	const saysFor = (originKey: string, text: string) => {
		now += 10;
		store.recordInbound({ originKey, platformMessageId: `m${++seq}`, textRef: text });
		now += 10;
	};
	const stateOf = (): OnboardingState => {
		const read = readState(store);
		if (!read.ok) throw new Error("unreadable");
		return read.state;
	};
	const raw = () => store.getCursor(ONBOARDING_CURSOR);
	/** The call is refused with an onboarding error and the cursor is as it was. */
	const refused = async (params: Record<string, unknown>, before = raw()) => {
		await expect(call(params)).rejects.toBeInstanceOf(OnboardingError);
		expect(raw()).toBe(before);
	};

	test("AC-1: first run → start → consent yes → tool → finish → done; the summary lands in the notes", async () => {
		await call({ op: "start" });
		expect(stateOf().phase).toBe("running");
		says("네, 읽어도 좋아요");
		await call({ op: "consent", reply: "yes", message: "네, 읽어도 좋아요" });
		says("캘린더는 괜찮아요");
		await call({ op: "tool", name: "calendar", reply: "allowed", reads: "일정 제목", message: "캘린더는 괜찮아요" });
		expect(stateOf().tools.calendar).toMatchObject({ answer: "allowed", reads: "일정 제목" });
		await call({ op: "finish", text: "PM, 주 3회 회의" });
		expect(stateOf()).toMatchObject({ phase: "done", summary: "PM, 주 3회 회의" });
		expect(stateOf().forced).toBeUndefined();
		expect(readFileSync(notes, "utf8")).toMatch(/^## 온보딩 요약 \(\d{4}-\d{2}-\d{2}\)\nPM, 주 3회 회의\n$/);
		expect(JSON.parse(await call({ op: "view" }))).not.toHaveProperty("summary");
	});

	test("AC-1: a tool record refuses over-long reads and a 65th distinct tool; re-recording stays allowed", async () => {
		await call({ op: "start" });
		says("예");
		await call({ op: "consent", reply: "yes", message: "예" });
		const running = raw();
		await refused(
			{ op: "tool", name: "t", reply: "allowed", reads: "가".repeat(READS_MAX_CHARS + 1), message: "예" },
			running,
		);
		for (let i = 0; i < TOOLS_MAX_ENTRIES; i++) {
			says("예");
			await call({ op: "tool", name: `tool-${i}`, reply: "allowed", reads: "읽기", message: "예" });
		}
		expect(Object.keys(stateOf().tools)).toHaveLength(TOOLS_MAX_ENTRIES);
		says("예");
		await refused({ op: "tool", name: "tool-64", reply: "allowed", reads: "읽기", message: "예" });
		// re-recording an existing name is still allowed
		says("예");
		await call({ op: "tool", name: "tool-0", reply: "declined", reads: "바뀜", message: "예" });
		expect(stateOf().tools["tool-0"]).toMatchObject({ answer: "declined", reads: "바뀜" });
		expect(Object.keys(stateOf().tools)).toHaveLength(TOOLS_MAX_ENTRIES);
	});

	test("AC-1: consent no → done; start without reopen and finish are refused", async () => {
		await call({ op: "start" });
		says("아니요 괜찮아요");
		await call({ op: "consent", reply: "no", message: "아니요 괜찮아요" });
		expect(stateOf()).toMatchObject({ phase: "done", consent: { answer: "no" } });
		await refused({ op: "start" });
		await refused({ op: "finish", text: "x" });
		expect(() => readFileSync(notes, "utf8")).toThrow();
	});

	test("AC-1: consent, tool and finish outside running change nothing; tool and finish need the yes", async () => {
		const fresh = raw();
		for (const params of [
			{ op: "consent", reply: "yes", message: "예" },
			{ op: "tool", name: "t", reply: "allowed", reads: "r", message: "예" },
			{ op: "finish", text: "x" },
		]) {
			says("예");
			await refused(params, fresh);
		}
		await call({ op: "start" });
		says("예");
		await refused({ op: "tool", name: "t", reply: "allowed", reads: "r", message: "예" });
		await refused({ op: "finish", text: "x" });
		expect(stateOf().phase).toBe("running");
	});

	test("AC-1: a running start reports it; a bad tool name or reply is refused", async () => {
		await call({ op: "start" });
		expect(await call({ op: "start" })).toContain("이미 진행 중");
		says("예");
		await call({ op: "consent", reply: "yes", message: "예" });
		says("예");
		await refused({ op: "tool", name: "../x", reply: "allowed", reads: "r", message: "예" });
		await refused({ op: "tool", name: "ok", reply: "maybe", reads: "r", message: "예" });
	});

	test("AC-2: done/no and existing-notes bots need reopen and the owner's words; reopen clears the consent", async () => {
		writeFileSync(notes, "기존 관찰\n");
		await refused({ op: "start" });
		await refused({ op: "start", reopen: true });
		await refused({ op: "start", reopen: true, message: "온보딩 해줘" }); // never said
		says("온보딩 해줘");
		await call({ op: "start", reopen: true, message: "온보딩 해줘" });
		expect(stateOf()).toMatchObject({ phase: "running", reopenedBy: "온보딩 해줘" });
		says("네");
		await call({ op: "consent", reply: "no", message: "네" });
		await refused({ op: "start" });
		says("다시 온보딩 하자");
		await call({ op: "start", reopen: true, message: "다시 온보딩" });
		expect(stateOf().phase).toBe("running");
		expect(stateOf().consent).toBeUndefined();
	});

	test("round 35 F1: a wrong-typed message is a type error, not 'is required'", async () => {
		await call({ op: "start" });
		await expect(call({ op: "consent", reply: "yes", message: 123 })).rejects.toThrow("message must be a string");
	});

	test("AC-3: a made-up message, a peer bot's row and an ask auto-pick do not carry a consent", async () => {
		await call({ op: "start" });
		const running = raw();
		says("그건 나중에");
		await refused({ op: "consent", reply: "yes", message: "읽어도 됩니다" }, running);
		await refused({ op: "consent", reply: "yes", message: "   " }, running);
		says("읽어도 됩니다", "200000000000000009");
		await refused({ op: "consent", reply: "yes", message: "읽어도 됩니다" }, running);
		// an ask card's deadline pick is recorded by the approval broker, never as an inbound row
		await refused({ op: "consent", reply: "yes", message: "동의 (자동 선택)" }, running);
		says("읽어도 됩니다");
		await call({ op: "consent", reply: "yes", message: "읽어도 됩니다" });
		const consented = raw();
		await refused({ op: "tool", name: "mail", reply: "allowed", reads: "제목", message: "메일 읽어" }, consented);
	});

	test("AC-3: one typed 네 carries the consent but not a later tool record; a newer 네 carries it", async () => {
		await call({ op: "start" });
		says("네");
		await call({ op: "consent", reply: "yes", message: "네" });
		await refused({ op: "tool", name: "calendar", reply: "allowed", reads: "일정", message: "네" });
		says("네");
		await call({ op: "tool", name: "calendar", reply: "allowed", reads: "일정", message: "네" });
		expect(stateOf().tools.calendar).toMatchObject({ answer: "allowed" });
	});

	test("r46 F1: consent evidence reads only the newest rows after start, not the whole history", async () => {
		await call({ op: "start" });
		for (let i = 0; i < 150; i++) says(`msg-${String(i).padStart(3, "0")}`);
		// the oldest message is past the bounded newest-100 window: it no longer carries a record
		await refused({ op: "consent", reply: "yes", message: "msg-000" });
		await call({ op: "consent", reply: "yes", message: "msg-149" });
		expect(stateOf().consent?.message).toBe("msg-149");
	});

	test("r46 F3: a short answer does not match by being a substring of an unrelated message", async () => {
		await call({ op: "start" });
		says("네트워크 확인해줘");
		await refused({ op: "consent", reply: "yes", message: "네" });
		says("네");
		await call({ op: "consent", reply: "yes", message: "네" });
		expect(stateOf().consent?.answer).toBe("yes");
	});

	test("r46 F8: a reopen quote older than 24 hours does not reopen", async () => {
		says("다시 온보딩 하자");
		now += 24 * 60 * 60 * 1000 + 1;
		await refused({ op: "start", reopen: true, message: "다시 온보딩" });
		expect(stateOf().phase).toBe("new");
	});

	test("r46 F4: two origins onboarding at once do not block each other's evidence", async () => {
		const OTHER = "discord/dm/600000000000000002";
		store.ensureOrigin(OTHER, join(dir, "s-other"));
		await call({ op: "start" });
		saysFor(OTHER, "네");
		says("네");
		await call({ op: "consent", reply: "yes", message: "네" });
		// the other origin's earlier answer still carries its own consent
		await callFor(OTHER, { op: "consent", reply: "yes", message: "네" });
		expect(stateOf().consent?.answer).toBe("yes");
		const floors = stateOf().evidenceAtByOrigin ?? {};
		expect(floors[OTHER]).toBeDefined();
		expect(floors[ORIGIN]).toBeGreaterThan(floors[OTHER] ?? 0);
	});

	test("r46 F5: a cursor that moves between the op's read and write refuses the op", async () => {
		await call({ op: "start" });
		says("예");
		const before = raw();
		let reads = 0;
		const ledger = {
			getCursor: (key: string) => {
				reads += 1;
				// the read and its parse see the running state; the write check sees a reset that won the race
				return reads <= 2 ? store.getCursor(key) : JSON.stringify({ phase: "new", forced: true, tools: {} });
			},
			setCursor: (key: string, value: string) => store.setCursor(key, value),
			listInbound: (filter: { originKey: string }) => store.listInbound(filter),
		};
		const raced = buildOnboardingTool({
			originKey: ORIGIN,
			store: ledger,
			notesPath: notes,
			timezone: "Asia/Seoul",
			now: () => now,
			log: quietLog((line) => logged.push(line)),
		});
		await expect(raced.execute({ op: "consent", reply: "yes", message: "예" }, noSignal)).rejects.toBeInstanceOf(
			OnboardingError,
		);
		expect(raw()).toBe(before);
		expect(stateOf().phase).toBe("running");
	});

	test("AC-3: a new run does not reuse an answer typed before it started", async () => {
		await call({ op: "start" });
		says("네");
		await call({ op: "consent", reply: "yes", message: "네" });
		await call({ op: "finish", text: "하나" });
		says("네"); // typed while done, before the new run
		says("다시 온보딩 하자");
		await call({ op: "start", reopen: true, message: "다시 온보딩" });
		await refused({ op: "consent", reply: "yes", message: "네" });
		says("네");
		await call({ op: "consent", reply: "yes", message: "네" });
	});

	test("AC-3: a message from before start does not carry a consent", async () => {
		says("읽어도 좋아요");
		await call({ op: "start" });
		await refused({ op: "consent", reply: "yes", message: "읽어도 좋아요" });
	});

	test("AC-4: an unreadable cursor is running and is never overwritten", async () => {
		store.setCursor(ONBOARDING_CURSOR, "{not json");
		expect(readState(store).ok).toBe(false);
		for (const params of [
			{ op: "start" },
			{ op: "consent", reply: "yes", message: "예" },
			{ op: "tool", name: "t", reply: "allowed", reads: "r", message: "예" },
			{ op: "finish", text: "x" },
		]) {
			says("예");
			await refused(params, "{not json");
		}
		expect(logged.some((line) => line.includes("onboarding_state_unreadable"))).toBe(true);
		expect(JSON.parse(await call({ op: "view" }))).toMatchObject({ phase: "running", unreadable: true });
	});

	const toFinish = async () => {
		await call({ op: "start" });
		says("예");
		await call({ op: "consent", reply: "yes", message: "예" });
	};

	test("AC-7: finish with a missing workspace folder is an onboarding error, not a raw ENOENT", async () => {
		const missing = buildOnboardingTool({
			originKey: ORIGIN,
			store,
			notesPath: join(dir, "no-workspace", "owner.md"),
			timezone: "Asia/Seoul",
			now: () => now,
			log: quietLog((line) => logged.push(line)),
		});
		const callMissing = (params: Record<string, unknown>) => missing.execute(params, noSignal);
		await callMissing({ op: "start" });
		says("예");
		await callMissing({ op: "consent", reply: "yes", message: "예" });
		await expect(callMissing({ op: "finish", text: "요약" })).rejects.toBeInstanceOf(OnboardingError);
		expect(stateOf().phase).toBe("running");
	});

	test("AC-7: finish refuses over-long text and a symlink; running and the file stay", async () => {
		await toFinish();
		const running = raw();
		await refused({ op: "finish", text: "가".repeat(FINISH_TEXT_MAX_CHARS + 1) }, running);
		const target = join(dir, "elsewhere.md");
		writeFileSync(target, "다른 파일\n");
		symlinkSync(target, notes);
		await refused({ op: "finish", text: "요약" }, running);
		expect(readFileSync(target, "utf8")).toBe("다른 파일\n");
		expect(stateOf().phase).toBe("running");
	});

	test("AC-7: finish appends after existing notes; a missing file is created 0600", async () => {
		await toFinish();
		writeFileSync(notes, "기존 관찰\n");
		await call({ op: "finish", text: "요약" });
		expect(readFileSync(notes, "utf8")).toMatch(/^기존 관찰\n\n## 온보딩 요약 \(\d{4}-\d{2}-\d{2}\)\n요약\n$/);
		rmSync(notes);
		says("다시 해줘");
		await call({ op: "start", reopen: true, message: "다시 해줘" });
		says("예");
		await call({ op: "consent", reply: "yes", message: "예" });
		await call({ op: "finish", text: "둘째" });
		expect(readFileSync(notes, "utf8")).toContain("## 온보딩 요약 (");
		expect(statSync(notes).mode & 0o777).toBe(0o600);
	});

	test("AC-5: a FIFO, a directory or a huge whitespace-prefixed notes file still reads as blank, promptly", () => {
		execFileSync("mkfifo", [notes]);
		expect(ownerNotesBlank(notes)).toBe(true);
		rmSync(notes);
		mkdirSync(notes);
		expect(ownerNotesBlank(notes)).toBe(true);
		rmSync(notes, { recursive: true });
		writeFileSync(notes, `${" ".repeat(1 << 20)}내용\n`);
		expect(ownerNotesBlank(notes)).toBe(true);
		writeFileSync(notes, `${" ".repeat(100)}내용\n`);
		expect(ownerNotesBlank(notes)).toBe(false);
	});

	test("AC-8: --reset forces a first run (phase new, forced) even with notes; finish drops forced", async () => {
		writeFileSync(notes, "기존 관찰\n");
		store.setCursor(ONBOARDING_CURSOR, JSON.stringify({ phase: "done", tools: {} }));
		expect(onboardingCommand(["--reset"], dir)).toBe(0);
		expect(JSON.parse(await call({ op: "view" }))).toMatchObject({ phase: "new", forced: true });
		await call({ op: "start" }); // a first run again, though the notes have content
		says("예");
		await call({ op: "consent", reply: "yes", message: "예" });
		await call({ op: "finish", text: "다시" });
		expect(stateOf().forced).toBeUndefined();
		expect(stateOf().phase).toBe("done");
	});

	test("AC-8: --reset waits out a held write lock instead of failing as cannot be opened", async () => {
		// A second process holds the write lock for 500 ms; the reset must wait it out (busy_timeout) and succeed.
		const helper = join(dir, "hold-lock.ts");
		writeFileSync(
			helper,
			[
				`import { Database } from "bun:sqlite";`,
				`const db = new Database(process.argv[2] as string);`,
				`db.run("BEGIN IMMEDIATE");`,
				`console.log("locked");`,
				`setTimeout(() => { db.run("COMMIT"); db.close(); }, 500); // sleep-ok: the lock must be held while the reset runs, then released`,
				``,
			].join("\n"),
		);
		const holder = Bun.spawn(["bun", helper, join(dir, "jabbu.db")], { stdout: "pipe", stderr: "pipe" });
		const stdout = holder.stdout;
		if (!(stdout instanceof ReadableStream)) throw new Error("holder stdout is not piped");
		const reader = stdout.getReader();
		let seen = "";
		try {
			while (!seen.includes("locked")) {
				const { done, value } = await reader.read();
				if (done) break;
				seen += new TextDecoder().decode(value);
			}
			expect(seen).toContain("locked");
			expect(onboardingCommand(["--reset"], dir)).toBe(0);
		} finally {
			reader.releaseLock();
			await holder.exited;
		}
		expect(readState(store)).toMatchObject({ ok: true, state: { phase: "new", forced: true } });
	});

	test("AC-8: --reset repairs an unreadable cursor; extra arguments are a usage error", () => {
		store.setCursor(ONBOARDING_CURSOR, "{not json");
		expect(onboardingCommand([], dir)).toBe(0);
		expect(readState(store).ok).toBe(false);
		expect(onboardingCommand(["--reset"], dir)).toBe(0);
		expect(readState(store)).toMatchObject({ ok: true, state: { phase: "new", forced: true } });
		expect(onboardingCommand(["extra"], dir)).toBe(2);
	});
});

describe("daemon: prompt line, tools and the read-only guard", () => {
	let home: TestHome;
	let daemon: Daemon | undefined;
	let lines: string[];
	const sessions = new FakeSessionStore();

	const notesFile = () => join(home.dir, "workspace", "owner.md");

	async function boot(config: JabbuConfig): Promise<Daemon> {
		const clock = { now: () => Date.now() };
		const started = testDaemon({
			config,
			channels: [
				new DiscordBinding(new DiscordChannel(new WaitingDiscordTransport(), { ownerUserId: OWNER }), {
					peerPartWaitMs: 0,
				}),
			],
			clock,
			log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
			bootId: "boot-onboarding",
			stopDrainMs: 0,
			gateSweepMs: 0,
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		daemon = started;
		await started.start();
		return started;
	}

	beforeEach(() => {
		home = makeHome("jabbu-onboarding-daemon-");
		lines = [];
		daemon = undefined;
		mkdirSync(join(home.dir, "workspace"), { recursive: true });
	});
	afterEach(async () => {
		await daemon?.stop();
		home.remove();
	});

	const toolOf = (made: Daemon, name: string, origin = ORIGIN): HostToolDef => {
		const found = made.hostToolsFor(origin).find((t) => t.name === name);
		if (found === undefined) throw new Error(`no tool ${name}`);
		return found;
	};
	const run = (t: HostToolDef, params: Record<string, unknown> = {}) => t.execute(params, noSignal);
	const setState = (made: Daemon, state: unknown) =>
		made.store.setCursor(ONBOARDING_CURSOR, typeof state === "string" ? state : JSON.stringify(state));
	const posts = (made: Daemon) => made.store.laneBoard.listPosts("general", 0, 10);

	test("AC-5: notes with content and no force: no line, no denial; missing or blank notes: first-run line", async () => {
		const made = await boot(home.config);
		expect(made.floorsSurfaceFor(ORIGIN).onboarding).toContain("첫 실행");
		writeFileSync(notesFile(), "  \n\n");
		expect(made.floorsSurfaceFor(ORIGIN).onboarding).toContain("첫 실행");
		writeFileSync(notesFile(), "오너는 개발자\n");
		expect(made.floorsSurfaceFor(ORIGIN).onboarding).toBeUndefined();
		await run(toolOf(made, "jabbu_board_post"), { text: "그대로 동작" });
		expect(posts(made)).toHaveLength(1);
	});

	test("AC-5: a home with prior turns and blank notes is not a first run on upgrade (seeded done)", async () => {
		const seed = openStore({
			path: join(home.dir, "jabbu.db"),
			clock: { now: () => Date.now() },
			redact: (text) => text,
		});
		seed.ensureOrigin(ORIGIN, join(home.dir, "sessions", "e0"));
		seed.recordInbound({ originKey: ORIGIN, platformMessageId: "m0", textRef: "오래된 대화" });
		seed.close();
		const made = await boot(home.config);
		expect(made.floorsSurfaceFor(ORIGIN).onboarding).toBeUndefined();
		expect(JSON.parse(made.store.getCursor(ONBOARDING_CURSOR) ?? "")).toMatchObject({ phase: "done" });
	});

	test("r46 F7: peer-bot and injected rows alone do not seed an established home done", async () => {
		const seed = openStore({
			path: join(home.dir, "jabbu.db"),
			clock: { now: () => Date.now() },
			redact: (text) => text,
		});
		const CHANNEL_ORIGIN = "discord/ch/700000000000000001";
		seed.ensureOrigin(CHANNEL_ORIGIN, join(home.dir, "sessions", "e0"));
		seed.recordInbound({
			originKey: CHANNEL_ORIGIN,
			platformMessageId: "p0",
			textRef: "피어 봇 글",
			peerUserId: "1569531887364349952",
		});
		seed.recordInbound({
			originKey: CHANNEL_ORIGIN,
			platformMessageId: "i0",
			textRef: "핸드오프 주입",
			injected: true,
		});
		seed.close();
		const made = await boot(home.config);
		expect(made.store.getCursor(ONBOARDING_CURSOR)).toBeUndefined();
		expect(made.floorsSurfaceFor(ORIGIN).onboarding).toContain("첫 실행");
	});

	test("AC-5: a FIFO owner.md does not hang the first-run line", async () => {
		execFileSync("mkfifo", [notesFile()]);
		const made = await boot(home.config);
		expect(made.floorsSurfaceFor(ORIGIN).onboarding).toContain("첫 실행");
	});

	test("AC-5: the first-run line reaches the prompt as the dynamic line tagged onboarding", async () => {
		const made = await boot(home.config);
		const sessionDir = join(home.dir, "sessions", "e9");
		mkdirSync(sessionDir, { recursive: true });
		const logged: string[] = [];
		const text = spawnSystemPrompt({
			secretsDir: join(home.dir, "secrets"),
			originKey: ORIGIN,
			sessionDir,
			surface: made.floorsSurfaceFor(ORIGIN),
			now: Date.now(),
			log: quietLog((line) => logged.push(line)),
		});
		expect(text).toContain("첫 실행: 오너에게 먼저 인사하고");
		expect(logged.find((line) => line.includes("omp_spawn_prompt"))).toMatch(/floors_dynamic="?[^"\s]*onboarding/);
	});

	test("AC-5: the line follows the stored state (running, declined, done, forced)", async () => {
		const made = await boot(home.config);
		writeFileSync(notesFile(), "관찰\n");
		setState(made, { phase: "running", tools: {} });
		expect(made.floorsSurfaceFor(ORIGIN).onboarding).toContain("동의 답 전");
		setState(made, { phase: "running", tools: {}, consent: { answer: "yes", message: "m", at: 1 } });
		expect(made.floorsSurfaceFor(ORIGIN).onboarding).toContain("읽기 전용");
		setState(made, { phase: "done", tools: {}, consent: { answer: "no", message: "m", at: 1 } });
		expect(made.floorsSurfaceFor(ORIGIN).onboarding).toContain("거절됨");
		setState(made, { phase: "done", tools: {}, consent: { answer: "yes", message: "m", at: 1 } });
		expect(made.floorsSurfaceFor(ORIGIN).onboarding).toBeUndefined();
		setState(made, { phase: "new", forced: true, tools: {} });
		expect(made.floorsSurfaceFor(ORIGIN).onboarding).toContain("첫 실행");
	});

	test("r46 F6: jabbu_open_thread is denied while onboarding runs on an inline channel origin", async () => {
		const inlineOrigin = `discord/ch/${CHANNEL}`;
		const discord = home.config.channels.discord;
		if (discord === undefined) throw new Error("makeHome without channels.discord");
		const made = await boot({
			...home.config,
			channels: { ...home.config.channels, discord: { ...discord, inlineReplyChannels: [CHANNEL] } },
		});
		expect(made.hostToolsFor(inlineOrigin).map((t) => t.name)).toContain("jabbu_open_thread");
		setState(made, { phase: "running", tools: {} });
		await expect(run(toolOf(made, "jabbu_open_thread", inlineOrigin), { title: "무거운 요청" })).rejects.toThrow(
			ONBOARDING_TOOL_DENIED,
		);
	});

	test("AC-4: a lane child's board post and an agy bot's tools are not denied while onboarding runs", async () => {
		const made = await boot(home.config);
		const LANE_ORIGIN = "jabbu/work/fix-login";
		made.store.insertLane({
			name: "fix-login",
			title: "fix login",
			threadRef: `${OWNER_DM}:fix-login`,
			originKey: LANE_ORIGIN,
			cwd: home.dir,
			sessionDir: join(home.dir, "sessions", "fix-login"),
			meta: { startedAt: 0, lastProgressAt: 0, steerSeq: 0 },
		});
		setState(made, { phase: "running", tools: {} });
		await run(toolOf(made, "jabbu_board_post", LANE_ORIGIN), { text: "레인 게시" });
		expect(posts(made)).toHaveLength(1);
		// the chat origin is still denied while the same home state runs
		await expect(run(toolOf(made, "jabbu_board_post"), { text: "x" })).rejects.toThrow(ONBOARDING_TOOL_DENIED);
		await made.stop();
		daemon = undefined;
		const agy = await boot({ ...home.config, agent: "agy" });
		setState(agy, { phase: "running", tools: {} });
		await run(toolOf(agy, "jabbu_board_post"), { text: "agy 게시" });
		expect(posts(agy)).toHaveLength(2);
	});

	test("AC-4: while running the posting and work tools are denied unrun; done runs them again", async () => {
		const made = await boot(home.config);
		const names = made.hostToolsFor(ORIGIN).map((t) => t.name);
		const guarded = [
			"jabbu_dispatch",
			"jabbu_work_start",
			"jabbu_board_post",
			"jabbu_monitor_add",
			"jabbu_monitor_remove",
			"discord_send_file",
		].filter((name) => names.includes(name));
		for (const must of ["jabbu_dispatch", "jabbu_board_post", "jabbu_monitor_add", "discord_send_file"]) {
			expect(guarded).toContain(must);
		}
		setState(made, { phase: "running", tools: {} });
		for (const name of guarded) {
			await expect(run(toolOf(made, name), { text: "x" })).rejects.toThrow(ONBOARDING_TOOL_DENIED);
		}
		expect(posts(made)).toHaveLength(0);
		expect(lines.some((line) => line.includes("host_tool_denied_onboarding"))).toBe(true);
		// an unreadable cursor counts as running and stays as it is
		setState(made, "{not json");
		await expect(run(toolOf(made, "jabbu_board_post"), { text: "x" })).rejects.toThrow(ONBOARDING_TOOL_DENIED);
		for (const params of [{ op: "start" }, { op: "finish", text: "x" }]) {
			await expect(run(toolOf(made, "jabbu_onboarding"), params)).rejects.toBeInstanceOf(OnboardingError);
		}
		expect(made.store.getCursor(ONBOARDING_CURSOR)).toBe("{not json");
		expect(lines.some((line) => line.includes("onboarding_state_unreadable"))).toBe(true);
		setState(made, { phase: "done", tools: {} });
		await run(toolOf(made, "jabbu_board_post"), { text: "다시 동작" });
		expect(posts(made)).toHaveLength(1);
	});

	test("AC-4: the guard reads the state at every call of an already built tool", async () => {
		const made = await boot(home.config);
		const post = toolOf(made, "jabbu_board_post");
		await run(post, { text: "하나" });
		setState(made, { phase: "running", tools: {} });
		await expect(run(post, { text: "둘" })).rejects.toThrow(ONBOARDING_TOOL_DENIED);
		expect(posts(made)).toHaveLength(1);
	});

	test("AC-1/AC-3 on the daemon ledger: first run → consent → finish writes the notes", async () => {
		const made = await boot(home.config);
		made.store.ensureOrigin(ORIGIN, join(home.dir, "sessions", "e1"));
		const onboarding = toolOf(made, "jabbu_onboarding");
		await run(onboarding, { op: "start" });
		await expect(run(onboarding, { op: "consent", reply: "yes", message: "읽어도 됩니다" })).rejects.toBeInstanceOf(
			OnboardingError,
		);
		// the owner's reply must be stamped after start's millisecond (a spin on the clock, not a sleep)
		for (const t = Date.now(); Date.now() === t; ) {}
		made.store.recordInbound({ originKey: ORIGIN, platformMessageId: "m1", textRef: "읽어도 됩니다" });
		await run(onboarding, { op: "consent", reply: "yes", message: "읽어도 됩니다" });
		await run(onboarding, { op: "finish", text: "개발자" });
		expect(readFileSync(notesFile(), "utf8")).toContain("개발자");
		expect(made.floorsSurfaceFor(ORIGIN).onboarding).toBeUndefined();
	});

	test("AC-6: lane, monitor and [TASK] origins and agy bots get no onboarding line or tool", async () => {
		const made = await boot(home.config);
		for (const origin of ["jabbu/work/some-lane", "monitor/some-monitor", "jabbu/task/T-20260101-01"]) {
			expect(made.floorsSurfaceFor(origin).onboarding).toBeUndefined();
			expect(made.hostToolsFor(origin).map((t) => t.name)).not.toContain("jabbu_onboarding");
		}
		expect(made.hostToolsFor(ORIGIN).map((t) => t.name)).toContain("jabbu_onboarding");
		await made.stop();
		daemon = undefined;
		const agy = await boot({ ...home.config, agent: "agy" });
		expect(agy.floorsSurfaceFor(ORIGIN).onboarding).toBeUndefined();
		expect(agy.hostToolsFor(ORIGIN).map((t) => t.name)).not.toContain("jabbu_onboarding");
	});
});

type Card = { ts: string; buttons: readonly ActionButton[] };

/** A channel port that hands a test each card version carrying buttons (awaited by event, no polling). */
class CardPort implements ChannelPort {
	readonly platform = "discord" as const;
	readonly cards: Card[] = [];
	#waiter: ((card: Card) => void) | undefined;
	#next = 1;

	#note(ts: string, msg: OutboundMessage): void {
		if ((msg.buttons?.length ?? 0) === 0) return;
		const card = { ts, buttons: msg.buttons ?? [] };
		this.cards.push(card);
		this.#waiter?.(card);
	}
	async post(target: PostTarget, msg: OutboundMessage): Promise<MessageRef> {
		const ts = String(900_000_000_000_000_000n + BigInt(this.#next++));
		this.#note(ts, msg);
		return { platform: "discord", conversationId: target.conversationId, messageId: ts };
	}
	async edit(ref: MessageRef, msg: OutboundMessage): Promise<void> {
		this.#note(ref.messageId, msg);
	}
	async react(): Promise<void> {}
	async uploadFile(): Promise<{ fileId: string }> {
		return { fileId: "F1" };
	}
	async permalink(): Promise<string | undefined> {
		return undefined;
	}
	mentionUser(userId: string): string {
		return `<@${userId}>`;
	}
	/** The card version after the first `seen` ones. */
	next(seen: number): Promise<Card> {
		const found = this.cards[seen];
		if (found !== undefined) return Promise.resolve(found);
		const { promise, resolve, reject } = Promise.withResolvers<Card>();
		// sleep-ok: 카드가 안 올 때 실패시키는 제한 시간일 뿐, 도착은 이벤트로 기다린다
		const timer = setTimeout(() => reject(new Error("card did not arrive")), 2_000);
		this.#waiter = (card) => {
			clearTimeout(timer);
			this.#waiter = undefined;
			resolve(card);
		};
		return promise;
	}
}

describe("ask buttons as the consent and tool answers (the daemon's wiring)", () => {
	const THREAD = "700000000000000001";
	const ORIGIN_OF = { originKey: ORIGIN, channel: OWNER_DM, threadTs: THREAD };
	let dir: string;
	let store: Store;
	let now: number;
	let port: CardPort;
	let timers: ManualTimers;
	let broker: ApprovalBroker;
	let onboarding: HostToolDef;

	const q = (id: string, question: string, labels: string[], recommended?: number): OmpAskQuestion => ({
		id,
		question,
		options: labels.map((label) => ({ label })),
		...(recommended === undefined ? {} : { recommended }),
	});

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-onboarding-ask-"));
		now = 1_000;
		const clock = { now: () => now };
		store = openStore({ path: join(dir, "jabbu.db"), clock, redact: (text) => text });
		store.ensureOrigin(ORIGIN, join(dir, "s"));
		port = new CardPort();
		timers = new ManualTimers();
		broker = new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(port),
			ownerUserId: OWNER,
			log: quietLog(),
			store,
			clock,
			timers,
		});
		const config = makeHome("jabbu-onboarding-ask-home-");
		const ctx = {
			store,
			options: { config: config.config },
			clock,
			log: quietLog(),
			broker,
		} as unknown as DaemonContext;
		const tools = withOnboarding(ctx, ORIGIN, false, []);
		onboarding = tools.find((t) => t.name === "jabbu_onboarding") as HostToolDef;
		config.remove();
		await onboarding.execute({ op: "start" }, noSignal);
		now += 100;
	});
	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	/** Shows `questions` as one ask card, lets `act` answer it, and returns the dialog result. */
	async function asked(questions: OmpAskQuestion[], act: (card: Card) => void | Promise<void>) {
		const seen = port.cards.length;
		const done = answerDialog(broker, ORIGIN_OF, { method: "ask", id: "a", questions }, new AbortController().signal);
		await act(await port.next(seen));
		return done;
	}
	const click = (card: Card, index: number, userId = OWNER) =>
		broker.handleAction({ actionId: card.buttons[index]?.actionId ?? "", userId });
	const consent = (message: string) => onboarding.execute({ op: "consent", reply: "yes", message }, noSignal);
	const tool = (message: string, name = "calendar") =>
		onboarding.execute({ op: "tool", name, reply: "allowed", reads: "일정", message }, noSignal);
	const stateOf = () => {
		const read = readState(store);
		if (!read.ok) throw new Error("unreadable");
		return read.state;
	};

	test("AC-1: the owner's click on 네 is the consent and 허용 the tool answer; a many-question card's `1. 네` counts as 네", async () => {
		await asked([q("c", "읽어도 될까요?", ["네", "아니요"], 1)], (card) => void click(card, 0));
		await consent("네");
		expect(stateOf().consent?.message).toBe("네");
		now += 100; // the tool answer comes after the consent in real time; the frozen test clock must move too
		await asked([q("t", "캘린더 허용?", ["허용", "거절"], 1)], (card) => void click(card, 0));
		await tool("허용");
		expect(stateOf().tools.calendar?.answer).toBe("allowed");
	});

	test("AC-1: a card with several questions numbers its buttons, and `1. 네` is accepted as 네", async () => {
		await asked([q("c", "읽어도 될까요?", ["네", "아니요"], 1), q("x", "다른 질문", ["a", "b"])], (card) => {
			click(card, 0);
			click(card, 2);
		});
		await consent("1. 네");
		expect(stateOf().consent?.answer).toBe("yes");
	});

	test("AC-2: a click before the onboarding started, a part of a label and another user's click are refused", async () => {
		now = 500; // before start's 1_000
		await asked([q("c", "읽어도 될까요?", ["네", "아니요"])], (card) => void click(card, 0));
		now = 2_000;
		await expect(consent("네")).rejects.toBeInstanceOf(OnboardingError);
		await asked([q("c", "읽어도 될까요?", ["네, 읽어도 됨", "아니요"])], (card) => void click(card, 0));
		await expect(consent("읽어도 됨")).rejects.toBeInstanceOf(OnboardingError);
		await expect(consent("네")).rejects.toBeInstanceOf(OnboardingError);
		await asked([q("c", "읽어도 될까요?", ["네", "아니요"])], (card) => {
			expect(click(card, 0, "someone-else")).toBe(false);
			click(card, 1);
		});
		await expect(consent("네")).rejects.toBeInstanceOf(OnboardingError);
		expect(stateOf().consent).toBeUndefined();
	});

	test("r46 F2: a tool-card click from before the consent does not carry a tool record", async () => {
		// the owner taps 허용 before answering the consent question
		await asked([q("t", "캘린더 허용?", ["허용", "거절"], 1)], (card) => void click(card, 0));
		now += 100;
		store.recordInbound({ originKey: ORIGIN, platformMessageId: "m-f2", textRef: "네" });
		await consent("네");
		expect(stateOf().consent?.answer).toBe("yes");
		await expect(tool("허용")).rejects.toBeInstanceOf(OnboardingError);
		expect(stateOf().tools.calendar).toBeUndefined();
		// a fresh click after the consent still carries the tool record
		now += 100;
		await asked([q("t", "캘린더 허용?", ["허용", "거절"], 1)], (card) => void click(card, 0));
		await tool("허용");
		expect(stateOf().tools.calendar?.answer).toBe("allowed");
	});

	test("AC-2: a deadline auto-pick is no answer, whole or partial in a many-question card", async () => {
		const timedOut = await asked([q("c", "읽어도 될까요?", ["네", "아니요"], 0)], () => timers.fireAll());
		expect(timedOut).toEqual({ cancelled: true, timedOut: true });
		await expect(consent("네")).rejects.toBeInstanceOf(OnboardingError);
		// the owner answered question one only; the deadline filled question two with 허용
		await asked([q("a", "하나", ["왼쪽", "오른쪽"]), q("b", "동의?", ["허용", "거절"], 0)], (card) => {
			click(card, 1);
			timers.fireAll();
		});
		await expect(consent("2. 허용")).rejects.toBeInstanceOf(OnboardingError);
		await expect(consent("허용")).rejects.toBeInstanceOf(OnboardingError);
		expect(stateOf().consent).toBeUndefined();
	});

	test("AC-3: a card reply and a number reply confirm a label too", async () => {
		await asked([q("c", "읽어도 될까요?", ["네", "아니요"])], (card) => {
			expect(
				broker.handleCardReply({ approvalId: `${OWNER_DM}:${card.ts}`, ts: "700000000000000091", text: "네" }),
			).toEqual({ kind: "settled" });
		});
		await consent("네");
		now += 100; // the tool answer comes after the consent in real time; the frozen test clock must move too
		await asked([q("t", "캘린더 허용?", ["허용", "거절"], 1)], async () => {
			expect(await broker.answerDialog(ORIGIN, "1")).toBe(true);
		});
		await tool("허용");
		expect(stateOf().tools.calendar?.answer).toBe("allowed");
	});

	/** Shows an HTML `<form>` ask card (`method: "form"`), lets `act` answer it, and returns the dialog result. */
	async function askedForm(html: string, act: (card: Card) => void | Promise<void>) {
		const form = parseForm(html);
		if (form === undefined) throw new Error("form fixture did not parse");
		const seen = port.cards.length;
		const done = answerDialog(broker, ORIGIN_OF, { method: "form", id: "f", form }, new AbortController().signal);
		await act(await port.next(seen));
		return done;
	}

	test("AC-3: one confirmed label is evidence for one record only", async () => {
		await asked([q("c", "읽어도 될까요?", ["네", "아니요"])], (card) => void click(card, 0));
		await consent("네");
		await expect(tool("네")).rejects.toBeInstanceOf(OnboardingError);
		now += 100; // the tool answer comes after the consent in real time; the frozen test clock must move too
		await asked([q("t", "도구 허용?", ["허용", "거절"], 1)], (card) => void click(card, 0));
		await tool("허용", "calendar");
		await expect(tool("허용", "mail")).rejects.toBeInstanceOf(OnboardingError);
		expect(Object.keys(stateOf().tools)).toEqual(["calendar"]);
	});

	test("omp 19.1 HTML form ask: button click, number reply and many-field prefix carry consent/tool once", async () => {
		const consentForm = `<form><fieldset><legend>온보딩을 진행할까?</legend><label><input type="radio" name="c" value="네"> 네</label><label><input type="radio" name="c" value="아니요" checked> 아니요</label></fieldset></form>`;
		await askedForm(consentForm, (card) => void click(card, 0));
		await consent("네");
		expect(stateOf().consent?.message).toBe("네");
		now += 100;
		const toolForm = `<form><fieldset><legend>read 허용?</legend><label><input type="radio" name="t" value="허용"> 허용</label><label><input type="radio" name="t" value="거절" checked> 거절</label></fieldset></form>`;
		await askedForm(toolForm, (card) => void click(card, 0));
		await tool("허용", "read");
		await expect(tool("허용", "mail")).rejects.toBeInstanceOf(OnboardingError);
		now += 100;
		const manyForm = `<form><fieldset><legend>캘린더 허용?</legend><label><input type="radio" name="t" value="허용"> 허용</label><label><input type="radio" name="t" value="거절" checked> 거절</label></fieldset><fieldset><legend>추가</legend><label><input type="radio" name="x" value="a"> a</label><label><input type="radio" name="x" value="b"> b</label></fieldset></form>`;
		await askedForm(manyForm, async () => {
			expect(await broker.answerDialog(ORIGIN, "1")).toBe(true);
			expect(await broker.answerDialog(ORIGIN, "1")).toBe(true);
		});
		await tool("1. 허용", "calendar");
		expect(stateOf().tools.read?.answer).toBe("allowed");
		expect(stateOf().tools.calendar?.answer).toBe("allowed");
	});

	test("omp 19.1 HTML form ask: deadline auto-pick (whole or partial) does not carry consent", async () => {
		const consentForm = `<form><fieldset><legend>진행?</legend><label><input type="radio" name="c" value="네" checked> 네</label><label><input type="radio" name="c" value="아니요"> 아니요</label></fieldset></form>`;
		const timedOut = await askedForm(consentForm, () => timers.fireAll());
		expect(timedOut).toEqual({ cancelled: true, timedOut: true });
		await expect(consent("네")).rejects.toBeInstanceOf(OnboardingError);
		const partialForm = `<form><fieldset><legend>하나</legend><label><input type="radio" name="a" value="왼쪽"> 왼쪽</label><label><input type="radio" name="a" value="오른쪽"> 오른쪽</label></fieldset><fieldset><legend>동의?</legend><label><input type="radio" name="b" value="허용" checked> 허용</label><label><input type="radio" name="b" value="거절"> 거절</label></fieldset></form>`;
		await askedForm(partialForm, (card) => {
			click(card, 1);
			timers.fireAll();
		});
		await expect(consent("허용")).rejects.toBeInstanceOf(OnboardingError);
		expect(stateOf().consent).toBeUndefined();
	});
});

describe("AC-9: no Cataly port marker in the repository", () => {
	test("no tracked file carries the port marker", async () => {
		const marker = ["Ported from", ["vntrevx", "Cataly"].join("/")].join(" ");
		const proc = Bun.spawn(["git", "grep", "-l", "-F", marker], { cwd: join(import.meta.dir, ".."), stdout: "pipe" });
		const out = await new Response(proc.stdout).text();
		await proc.exited;
		expect(out.trim()).toBe("");
	});
});

const REPO_ROOT = join(import.meta.dir, "..");
const MAIN = join(REPO_ROOT, "src", "main.ts");

describe("qa12 item 8: --help on onboarding and check-backup-migrates", () => {
	test("onboarding --help prints usage and exits 0", () => {
		const res = Bun.spawnSync([process.execPath, MAIN, "onboarding", "--help"], { stdout: "pipe", stderr: "pipe" });
		expect(res.exitCode).toBe(0);
		expect(res.stdout.toString()).toContain("usage:");
		expect(res.stdout.toString()).toContain("onboarding [--reset]");
		expect(res.stderr.toString()).toBe("");
	});

	test("check-backup-migrates --help prints usage and top-level --help lists it", () => {
		const sub = Bun.spawnSync([process.execPath, MAIN, "check-backup-migrates", "--help"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(sub.exitCode).toBe(0);
		expect(sub.stdout.toString()).toContain("usage:");
		expect(sub.stdout.toString()).toContain("check-backup-migrates <backup>");
		expect(sub.stderr.toString()).toBe("");

		const top = Bun.spawnSync([process.execPath, MAIN, "--help"], { stdout: "pipe", stderr: "pipe" });
		expect(top.exitCode).toBe(0);
		expect(top.stderr.toString()).toContain("check-backup-migrates <backup>");
	});
});
