import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STEER_ANSWER_NOTE } from "../src/core/mailbox-notices";
import { normalizePeerInbound } from "../src/core/normalize";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import { listSavedSessions, pickSession } from "../src/core/sessions";
import { COMMAND_TEXT, type InboundRecord, parseCommand, promptTextOf } from "../src/core/types";
import { REPAIR_BUSY_TEXT, REPAIR_START_TEXT, RepairService } from "../src/dispatch/repair";
import { createLogger } from "../src/log";
import { OmpDriverError } from "../src/omp/driver";
import type { RunProcessOptions } from "../src/omp/process-runner-types";
import { redact } from "../src/redact";
import { injectTargetLine } from "../src/safety/inject-target";
import type { Store } from "../src/store/db";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";

describe("chat-commands", () => {
	const ORIGIN = "discord/dm/200000000000000001";

	/** A new turn's prompt and a steer's text as the mailbox composes them: the request under the Discord target line. */
	const turnText = (text: string): string => `${injectTargetLine(ORIGIN, text)}\n\n[현재 요청]\n${text}`;
	const steerText = (text: string): string =>
		`${injectTargetLine(ORIGIN, text)}\n\n${STEER_ANSWER_NOTE}\n\n[현재 요청]\n${text}`;
	let dir: string;
	let sessionsRoot: string;
	let now: number;
	let store: Store;
	let drivers: FakeOmpDriver[];
	let driverOptions: FakeOmpDriverOptions;
	let sessionStore: FakeSessionStore;
	let idleStopMs: number | undefined;
	let secretProvider: ((originKey: string, threadRef: string, arg: string) => Promise<string>) | undefined;
	let router: OriginRouter;

	const clock = { now: () => now };

	function makeRouter(): OriginRouter {
		return new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot,
			log: createLogger({ sink: () => undefined, clock, redact }),
			statusProvider: () => "status",
			...(idleStopMs === undefined ? {} : { idleStopMs }),
			...(secretProvider === undefined ? {} : { secretProvider }),
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ ...driverOptions, sessionDir, store: sessionStore });
				drivers.push(driver);
				return driver;
			},
		});
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-cmd-"));
		sessionsRoot = join(dir, "sessions");
		now = 1_000_000;
		store = openBotStore(join(dir, "jabbu.db"), clock);
		drivers = [];
		driverOptions = {};
		sessionStore = new FakeSessionStore();
		idleStopMs = undefined;
		secretProvider = undefined;
		router = makeRouter();
	});

	afterEach(async () => {
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	let counter = 0;
	function msg(text: string): InboundRecord {
		const id = `m${++counter}`;
		return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: `t-${id}` };
	}

	/** Routes `text` and returns the reply recorded for its thread. */
	async function send(text: string): Promise<string> {
		const record = msg(text);
		await router.route(record);
		return replyIn(record.threadRef);
	}

	function replyIn(threadRef: string): string {
		return store
			.listDeliveries({ originKey: ORIGIN })
			.filter((d) => d.threadRef === threadRef)
			.map((d) => d.body)
			.join("\n");
	}

	const lastDriver = (): FakeOmpDriver => {
		const driver = drivers.at(-1);
		if (!driver) throw new Error("no driver started");
		return driver;
	};

	/** Run `action` and wait until the driver's next final has been handled by the mailbox. */
	async function untilFinal(driver: FakeOmpDriver, action: () => void): Promise<void> {
		const seen = Promise.withResolvers<void>();
		const off = driver.onFinal(() => {
			off();
			seen.resolve();
		});
		action();
		await seen.promise;
		await router.mailbox(ORIGIN).sweepIdle(); // queued behind the final handler on the actor chain
	}

	describe("command parsing", () => {
		test("slash form and ! form, arguments only for kinds that take one", () => {
			expect(parseCommand("/model-jabbu fake/beta")).toEqual({ kind: "model", arg: "fake/beta" });
			expect(parseCommand("  !model   beta ")).toEqual({ kind: "model", arg: "beta" });
			expect(parseCommand("!followup 다음에\n이것도")).toEqual({ kind: "followup", arg: "다음에\n이것도" });
			expect(parseCommand("/queue-jabbu")).toEqual({ kind: "queue", arg: "" });
			expect(parseCommand("!queue drop 1")).toEqual({ kind: "queue", arg: "drop 1" });
			expect(parseCommand("/queue-jabbu drop 2")).toEqual({ kind: "queue", arg: "drop 2" });
			expect(parseCommand("!queue now")).toEqual({ kind: "queue", arg: "now" });
			expect(parseCommand("!queue close 1")).toEqual({ kind: "queue", arg: "close 1" });
			expect(parseCommand("/queue-jabbu retry 2")).toEqual({ kind: "queue", arg: "retry 2" });
			for (const t of ["!help", "/help-jabbu", "  !help  "]) expect(parseCommand(t)).toEqual({ kind: "help", arg: "" });
			for (const t of ["!help foo", "/help-jabbu foo"]) expect(parseCommand(t)).toBeUndefined();
			expect(parseCommand("/new-jabbu please")).toBeUndefined();
			expect(parseCommand("/model 이거 어때")).toBeUndefined();
			expect(parseCommand("모델 바꿔 !model")).toBeUndefined();
			expect(promptTextOf("/followup-jabbu 테스트 돌려")).toBe("테스트 돌려");
			expect(promptTextOf("그냥 메시지")).toBe("그냥 메시지");
		});

		test("!undo and /undo-jabbu are no longer commands", () => {
			expect(parseCommand("!undo")).toBeUndefined();
			expect(parseCommand("/undo-jabbu")).toBeUndefined();
		});

		test("!stop and /stop-jabbu parse as the stop command and take no argument", () => {
			expect(parseCommand("!stop")).toEqual({ kind: "stop", arg: "" });
			expect(parseCommand("/stop-jabbu")).toEqual({ kind: "stop", arg: "" });
			expect(parseCommand("  !stop  ")).toEqual({ kind: "stop", arg: "" });
			// No argument: anything after the word is a prompt, not this command.
			expect(parseCommand("!stop 지금")).toBeUndefined();
			expect(parseCommand("멈춰 !stop")).toBeUndefined();
		});

		test("!restart and /restart-jabbu parse as the restart command and take no argument", () => {
			expect(parseCommand("!restart")).toEqual({ kind: "restart", arg: "" });
			expect(parseCommand("/restart-jabbu")).toEqual({ kind: "restart", arg: "" });
			expect(parseCommand("!restart 지금")).toBeUndefined();
			expect(parseCommand("!restart now")).toBeUndefined();
		});

		test("removed commands (!btw, !budget, !brief, !브리핑, !용도) are not commands while !followup remains one", () => {
			for (const input of [
				"!btw x",
				"/btw-jabbu x",
				"!btw",
				"!budget",
				"/budget-jabbu",
				"!brief",
				"/brief-jabbu",
				"!브리핑",
				"!용도",
				"!용도 메모",
			]) {
				expect(parseCommand(input)).toBeUndefined();
			}
			expect(promptTextOf("!btw x")).toBe("!btw x");
			expect(parseCommand("!followup 이어서")).toEqual({ kind: "followup", arg: "이어서" });
			expect(promptTextOf("!followup 이어서")).toBe("이어서");
		});
	});

	describe("commands removed after they had been in use", () => {
		const removed = ["distill", "handoff", "usage", "usage-reset", "thinking", "fast"];
		const forms = removed.flatMap((name) =>
			[`!${name}`, `/${name}-jabbu`].flatMap((word) => [word, `${word} high 지금`]),
		);

		test.each(forms)("%s is answered with one line and never reaches the model", async (text) => {
			const reply = await send(text);
			const name = removed.filter((n) => text.startsWith(`!${n}`) || text.startsWith(`/${n}-jabbu`)).at(-1);
			expect(reply).toContain(`!${name}`);
			expect(reply).toContain("지웠습니다");
			expect(reply.split("\n")).toHaveLength(1);
			expect(drivers).toHaveLength(0);
		});

		test("they answer at once while a turn runs, without steering it", async () => {
			driverOptions = { holdTurns: true };
			await router.route(msg("long job"));
			for (const text of forms) expect(await send(text)).toContain("지웠습니다");
			expect(lastDriver().calls.filter((c) => /^(prompt|steer|set)/.test(c))).toEqual([
				`prompt:${turnText("long job")}`,
			]);
		});

		test("a row left pending by the previous version is answered, and the prompt behind it still runs", async () => {
			const old = msg("!usage");
			store.ensureOrigin(ORIGIN, sessionDirFor(sessionsRoot, ORIGIN, 1));
			store.recordInbound({ ...old, textRef: old.text });
			const next = msg("이어서 해줘");
			await router.route(next);
			await router.mailbox(ORIGIN).sweepIdle();
			expect(replyIn(old.threadRef)).toContain("지웠습니다");
			expect(replyIn(next.threadRef)).toBe(`ECHO ${turnText("이어서 해줘")}`);
		});

		test("a longer word that only starts like one is an ordinary message; a peer bot's fenced text never parses as one", () => {
			expect(parseCommand("!usages")).toBeUndefined();
			expect(parseCommand("사용량 !usage")).toBeUndefined();
			const peer = normalizePeerInbound({
				peer: { userId: "UPEER00001", name: "떡" },
				text: "!distill",
				quoted: [],
				platformMessageId: "300000000000000001:700000000000000001",
				originKey: "discord/ch/300000000000000001/t/700000000000000001",
				threadRef: "300000000000000001:700000000000000001",
			});
			if (!peer.accept) throw new Error("rejected");
			expect(parseCommand(peer.inbound.text)).toBeUndefined();
		});

		test("!help lists none of them", async () => {
			const help = await send("!help");
			for (const name of removed) expect(help).not.toContain(`!${name}`);
		});
	});

	describe("① model", () => {
		test("list shows the current model; a unique fragment switches it and the choice is stored", async () => {
			const listed = await send("/model-jabbu");
			expect(listed).toContain("현재 모델: fake/alpha");
			expect(listed).toContain("2. fake/beta");
			await send("!model beta");
			expect(lastDriver().calls).toContain("setModel:fake/beta");
			expect(store.getOrigin(ORIGIN)?.model).toBe("fake/beta");
			expect(await send("/model-jabbu")).toContain("현재 모델: fake/beta");
		});

		test("an ambiguous or unknown model changes nothing", async () => {
			const ambiguous = await send("/model-jabbu fake");
			expect(ambiguous).toContain("하나로 고를 수 없습니다");
			expect(ambiguous.split("\n").slice(-2)).toEqual(["fake/alpha", "fake/beta"]);
			expect(await send("/model-jabbu gamma")).toContain("하나로 고를 수 없습니다");
			expect(lastDriver().calls.some((c) => c.startsWith("setModel:"))).toBe(false);
			expect(store.getOrigin(ORIGIN)?.model).toBeNull();
		});

		test("read-only commands answer while a turn runs; valid !model queues for after the turn", async () => {
			driverOptions = { holdTurns: true };
			await router.route(msg("long job"));
			const ambiguous = await send("!model fake");
			expect(ambiguous).toContain("하나로 고를 수 없습니다");
			expect(store.getOrigin(ORIGIN)?.model).toBeNull();
			const missing = await send("!model gamma");
			expect(missing).toContain("하나로 고를 수 없습니다");
			expect(store.getOrigin(ORIGIN)?.model).toBeNull();

			const queued = await send("/model-jabbu fake/beta");
			expect(queued).toContain("작업이 끝나면");
			expect(queued).toContain("fake/beta");
			expect(store.getOrigin(ORIGIN)?.model).toBeNull();
			expect(lastDriver().calls.filter((c) => c.startsWith("set"))).toEqual([]);
			expect(await send("!model")).toContain("대기 중인 모델 변경: fake/beta");
			expect(await send("!queue")).toContain("다음 작업 전 모델 변경 대기: fake/beta");

			const h = await send("!help");
			expect(h.length <= 2000).toBe(true);
			for (const k of Object.keys(COMMAND_TEXT)) expect(h.includes(`/${k}`) || h.includes(`!${k}`)).toBe(true);
			expect([h.includes("!prwatch off <레인>"), h.includes("작업:")]).toEqual([true, true]);

			// Second mid-turn !model overwrites the queued choice and applies once when the turn finishes.
			await send("!model alpha");
			expect(await send("!model")).toContain("대기 중인 모델 변경: fake/alpha");
			expect(lastDriver().calls.filter((c) => c.startsWith("set"))).toEqual([]);

			await untilFinal(lastDriver(), () => lastDriver().release());
			expect(lastDriver().calls.filter((c) => c.startsWith("setModel:"))).toEqual(["setModel:fake/alpha"]);
			expect(store.getOrigin(ORIGIN)?.model).toBe("fake/alpha");
			expect(await send("!model")).not.toContain("대기 중인 모델 변경:");
		});
	});

	describe("② compact and resume", () => {
		test("compact runs while idle and reports the size before", async () => {
			await router.route(msg("hello"));
			await router.mailbox(ORIGIN).sweepIdle();
			const reply = await send("/compact-jabbu 결정 사항만 남겨");
			expect(lastDriver().calls).toContain("compact:결정 사항만 남겨");
			expect(reply).toContain("압축했습니다");
			expect(reply).toContain("400 토큰"); // seed(2) + user + assistant = 4 entries x 100
		});

		test("an agy compact refusal is answered as a notice, not a failed turn (qa50b L-4)", async () => {
			await router.route(msg("hello"));
			await router.mailbox(ORIGIN).sweepIdle();
			lastDriver().compact = () =>
				Promise.reject(new OmpDriverError("rpc_error", "agy 세션은 compact를 지원하지 않습니다"));
			const reply = await send("/compact-jabbu");
			expect(reply).toContain("agy 세션은 compact를 지원하지 않습니다");
			expect(reply).not.toContain("[turn failed]");
		});

		test("resume in an agy session says the list is unsupported instead of 'no saved sessions' (qa50b L-4)", async () => {
			await router.route(msg("hello"));
			await router.mailbox(ORIGIN).sweepIdle();
			const sessionDir = store.getOrigin(ORIGIN)?.sessionDir;
			if (sessionDir === undefined) throw new Error("origin not created");
			mkdirSync(sessionDir, { recursive: true });
			writeFileSync(join(sessionDir, "agy-conversation.json"), JSON.stringify({ conversationId: "c1" }));
			const reply = await send("/resume-jabbu");
			expect(reply).toContain("agy 세션은 저장된 세션 목록·이어가기를 지원하지 않습니다");
			expect(reply).not.toContain("저장된 세션이 없습니다");
		});

		test("stale omp sessions in an agy session dir are not offered: list and pick both get the guidance (r46 F3)", async () => {
			await router.route(msg("hello"));
			await router.mailbox(ORIGIN).sweepIdle();
			writeSession("e1", "11111111-aaaa", "옛날 작업", 1_700_000_000);
			writeSession("e2", "22222222-bbbb", "최근 작업", 1_800_000_000);
			const sessionDir = store.getOrigin(ORIGIN)?.sessionDir;
			if (sessionDir === undefined) throw new Error("origin not created");
			mkdirSync(sessionDir, { recursive: true });
			writeFileSync(join(sessionDir, "agy-conversation.json"), JSON.stringify({ conversationId: "c1" }));
			const epochBefore = store.getOrigin(ORIGIN)?.epoch ?? 0;
			expect(await send("/resume-jabbu")).toContain("agy 세션은 저장된 세션 목록·이어가기를 지원하지 않습니다");
			expect(await send("/resume-jabbu 1")).toContain("agy 세션은 저장된 세션 목록·이어가기를 지원하지 않습니다");
			// No stale session was pinned and no new epoch started: the owner is never told "이어갑니다" for a fresh start.
			expect(store.getOrigin(ORIGIN)?.sessionFile).toBeNull();
			expect(store.getOrigin(ORIGIN)?.epoch).toBe(epochBefore);
			expect(lastDriver().calls.some((c) => c.startsWith("switchSession"))).toBe(false);
		});

		test("compact is refused while a turn runs", async () => {
			driverOptions = { holdTurns: true };
			await router.route(msg("long job"));
			expect(await send("/compact-jabbu")).toContain("작업 중에는");
			expect(lastDriver().calls.some((c) => c.startsWith("compact"))).toBe(false);
		});

		function writeSession(epochDir: string, id: string, firstUser: string, mtimeSec: number): string {
			const dirPath = join(sessionDirFor(sessionsRoot, ORIGIN, 1), "..", epochDir);
			mkdirSync(dirPath, { recursive: true });
			const file = join(dirPath, `2026_${id}.jsonl`);
			const lines = [
				{ type: "title", v: 1, title: "" },
				{ type: "session", version: 3, id, timestamp: "2026-10-01T00:00:00Z" },
				{ type: "message", id: "a", message: { role: "user", content: [{ type: "text", text: firstUser }] } },
			];
			writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
			utimesSync(file, mtimeSec, mtimeSec);
			return file;
		}

		test("list is newest first; picking one pins its file and the next prompt runs in that session", async () => {
			const old = writeSession("e1", "11111111-aaaa", "옛날 작업", 1_700_000_000);
			writeSession("e2", "22222222-bbbb", "최근 작업", 1_800_000_000);
			const listed = await send("/resume-jabbu");
			expect(listed.split("\n").slice(0, 2)).toEqual([
				expect.stringContaining("1. 22222222"),
				expect.stringContaining("2. 11111111"),
			]);
			expect(listed).toContain("옛날 작업");
			const epochBefore = store.getOrigin(ORIGIN)?.epoch ?? 0;

			expect(await send("/resume-jabbu 1111")).toContain("이어갑니다");
			const origin = store.getOrigin(ORIGIN);
			expect(origin?.sessionFile).toBe(old);
			expect(origin?.epoch).toBe(epochBefore + 1);
			expect(lastDriver().calls).toContain(`switchSession:${old}`);

			await router.route(msg("이어서 해줘"));
			const session = sessionStore.sessions.get(old);
			expect(session?.entries.some((e) => JSON.stringify(e.message ?? "").includes("이어서 해줘"))).toBe(true);
		});

		test("a number picks the session the list showed, even after a newer session appears", async () => {
			writeSession("e1", "11111111-aaaa", "옛날 작업", 1_700_000_000);
			const listedFirst = writeSession("e2", "22222222-bbbb", "최근 작업", 1_800_000_000);
			const listed = await send("/resume-jabbu");
			expect(listed.split("\n").slice(0, 2)).toEqual([
				expect.stringContaining("1. 22222222"),
				expect.stringContaining("2. 11111111"),
			]);
			// A newer session appears between the list and the pick: the number still means the listed one.
			writeSession("e3", "33333333-cccc", "가장 최근 작업", 1_900_000_000);
			expect(await send("/resume-jabbu 1")).toContain("이어갑니다");
			expect(store.getOrigin(ORIGIN)?.sessionFile).toBe(listedFirst);
			expect(lastDriver().calls).toContain(`switchSession:${listedFirst}`);
		});

		test("unknown pick changes nothing", async () => {
			writeSession("e1", "11111111-aaaa", "옛날 작업", 1_700_000_000);
			expect(await send("/resume-jabbu 9")).toContain("찾지 못했습니다");
			expect(store.getOrigin(ORIGIN)?.sessionFile).toBeNull();
		});

		test("a resume omp refuses fails the command but leaves no pin, and the next turn works", async () => {
			writeSession("e1", "11111111-aaaa", "옛날 작업", 1_700_000_000);
			writeSession("e2", "22222222-bbbb", "최근 작업", 1_800_000_000);
			await send("/resume-jabbu");
			const epochBefore = store.getOrigin(ORIGIN)?.epoch ?? 0;
			driverOptions = { switchError: new OmpDriverError("rpc_error", "Could not restore model: fake/dead") };
			expect(await send("/resume-jabbu 1111")).toContain("[turn failed]");
			const origin = store.getOrigin(ORIGIN);
			expect(origin?.sessionFile).toBeNull();
			expect(origin?.epoch).toBe(epochBefore);
			driverOptions = {};
			await router.route(msg("이어서 해줘"));
			const session = sessionStore.sessions.get(sessionDirFor(sessionsRoot, ORIGIN, 1));
			expect(session?.entries.some((e) => JSON.stringify(e.message ?? "").includes("이어서 해줘"))).toBe(true);
			expect(session?.entries.some((e) => JSON.stringify(e.message ?? "").includes("ECHO"))).toBe(true);
		});

		test("pickSession: index, unique id prefix of 4+ chars", () => {
			const sessions = [
				{ file: "a", id: "abcd1", epochDir: "e1", modifiedAt: 2, preview: "" },
				{ file: "b", id: "abce2", epochDir: "e1", modifiedAt: 1, preview: "" },
			];
			expect(pickSession(sessions, "2")?.file).toBe("b");
			expect(pickSession(sessions, "abcd")?.file).toBe("a");
			expect(pickSession(sessions, "abc")).toBeUndefined();
			expect(pickSession(sessions, "0")).toBeUndefined();
			expect(listSavedSessions(join(dir, "missing"))).toEqual([]);
		});
	});

	describe("③ idle release", () => {
		test("an idle child is stopped, the session stays, and chat settings come back with the next child", async () => {
			idleStopMs = 60_000;
			await router.close();
			router = makeRouter();
			await send("/model-jabbu fake/beta");
			store.setOriginSettings(ORIGIN, { thinking: "low" });
			await router.route(msg("first"));
			const first = lastDriver();
			const sessionId = (await first.state()).sessionId;
			now += 60_000;
			expect(await router.mailbox(ORIGIN).sweepIdle()).toBe(true);
			expect(router.mailbox(ORIGIN).state.driverRunning).toBe(false);
			expect(await send("/queue-jabbu")).toContain("쉬는 중");

			await router.route(msg("second"));
			const second = lastDriver();
			expect(second).not.toBe(first);
			expect(second.calls.slice(0, 3)).toEqual(["openSession", "setModel:fake/beta", "setThinking:low"]);
			expect((await second.state()).sessionId).toBe(sessionId);
		});

		test("a quiet child is kept before the timeout and always when the timeout is 0", async () => {
			idleStopMs = 60_000;
			await router.close();
			router = makeRouter();
			await router.route(msg("first"));
			now += 59_999;
			expect(await router.mailbox(ORIGIN).sweepIdle()).toBe(false);
			idleStopMs = 0;
			await router.close();
			router = makeRouter();
			await router.route(msg("again"));
			now += 10 * 24 * 3_600_000;
			expect(await router.mailbox(ORIGIN).sweepIdle()).toBe(false);
		});
	});

	describe("④ queue and followup", () => {
		test("followup waits for the running turn while plain messages are still steered; queue shows both", async () => {
			driverOptions = { holdTurns: true };
			const a = msg("A 작업");
			await router.route(a);
			const followup = msg("/followup-jabbu B 작업");
			await router.route(followup);
			await router.route(msg("A에 덧붙임"));
			const driver = lastDriver();
			expect(driver.calls.filter((c) => c.startsWith("prompt:") || c.startsWith("steer:"))).toEqual([
				`prompt:${turnText("A 작업")}`,
				`steer:${steerText("A에 덧붙임")}`,
			]);
			expect(store.getInbound(followup.platformMessageId)?.state).toBe("pending");

			const queue = await send("/queue-jabbu");
			expect(queue).toContain("▶ 진행 중");
			expect(queue).toContain("1. [다음 작업] B 작업");

			await untilFinal(driver, () => driver.release());
			expect(replyIn(a.threadRef)).toBe(`ECHO ${turnText("A 작업")} | ${steerText("A에 덧붙임")}`);
			expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toEqual([
				`prompt:${turnText("A 작업")}`,
				`prompt:${turnText("B 작업")}`,
			]);
			await untilFinal(driver, () => driver.release());
			expect(replyIn(followup.threadRef)).toBe(`ECHO ${turnText("B 작업")}`);
		});

		test("followup while idle starts a turn at once; without text it explains usage", async () => {
			const record = msg("!followup 바로 실행");
			await router.route(record);
			await router.mailbox(ORIGIN).sweepIdle();
			expect(replyIn(record.threadRef)).toBe(`ECHO ${turnText("바로 실행")}`);
			expect(await send("/followup-jabbu")).toContain("사용법");
		});

		test("queue drop cancels one waiting followup; the rest of the queue still runs", async () => {
			driverOptions = { holdTurns: true };
			const a = msg("A 작업");
			await router.route(a);
			const keep = msg("/followup-jabbu 남길 작업");
			await router.route(keep);
			const drop = msg("/followup-jabbu 버릴 작업");
			await router.route(drop);
			const driver = lastDriver();

			const reply = await send("!queue drop 2");
			expect(reply).toContain("🚫 대기 2번을 취소했습니다");
			expect(reply).toContain("[다음 작업] 버릴 작업");
			const dropped = store.getInbound(drop.platformMessageId);
			expect(dropped?.state).toBe("discarded");
			expect(dropped?.opRef).toContain("queue:");
			expect(await send("/queue-jabbu")).toContain("1. [다음 작업] 남길 작업");

			await untilFinal(driver, () => driver.release());
			await untilFinal(driver, () => driver.release());
			expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toEqual([
				`prompt:${turnText("A 작업")}`,
				`prompt:${turnText("남길 작업")}`,
			]);
			expect(replyIn(keep.threadRef)).toBe(`ECHO ${turnText("남길 작업")}`);
			expect(replyIn(drop.threadRef)).toBe("");
		});

		test("queue drop with an unknown number or a wrong tail explains itself and drops nothing", async () => {
			driverOptions = { holdTurns: true };
			await router.route(msg("A 작업"));
			await router.route(msg("/followup-jabbu B 작업"));
			expect(await send("!queue drop 5")).toContain("대기 5번이 없습니다");
			expect(await send("!queue drop")).toContain("사용법");
			expect(await send("!queue 지워줘")).toContain("사용법");
			expect(await send("!queue")).toContain("drop <번호>");
			expect(store.listInbound({ originKey: ORIGIN, state: "pending" })).toHaveLength(1);
		});
	});

	describe("secret", () => {
		test("!secret, !secret test and /secret-jabbu parse with their argument", () => {
			expect(parseCommand("!secret")).toEqual({ kind: "secret", arg: "" });
			expect(parseCommand("!secret test")).toEqual({ kind: "secret", arg: "test" });
			expect(parseCommand("  !secret  api-key ")).toEqual({ kind: "secret", arg: "api-key" });
			expect(parseCommand("/secret-jabbu")).toEqual({ kind: "secret", arg: "" });
			expect(parseCommand("/secret-jabbu test")).toEqual({ kind: "secret", arg: "test" });
			expect(parseCommand("비밀 !secret")).toBeUndefined();
		});

		test("the provider gets the origin, thread and argument and its string is the reply", async () => {
			await router.close();
			const asked: Array<[string, string, string]> = [];
			secretProvider = async (originKey, threadRef, arg) => {
				asked.push([originKey, threadRef, arg]);
				return `카드 ${arg}`;
			};
			router = makeRouter();
			const record = msg("!secret test");
			await router.route(record);
			expect(replyIn(record.threadRef)).toBe("카드 test");
			expect(asked).toEqual([[ORIGIN, record.threadRef, "test"]]);
			const bare = msg("/secret-jabbu");
			await router.route(bare);
			expect(replyIn(bare.threadRef)).toBe("카드 ");
			expect(asked[1]).toEqual([ORIGIN, bare.threadRef, ""]);
		});

		test("without a provider it says secret input is not wired", async () => {
			expect(await send("!secret test")).toBe("비밀 입력이 연결되지 않았습니다");
		});

		test("!help lists !secret", async () => {
			expect(await send("!help")).toContain("!secret");
		});
	});
});

describe("repair", () => {
	const ORIGIN = "discord/dm/200000000000000001";
	const clock = { now: () => 1_000_000 };

	let dir: string;
	let store: Store;
	let router: OriginRouter;
	let service: RepairService;
	let drivers: FakeOmpDriver[];
	let captured: { cmd: string[]; opts: RunProcessOptions } | undefined;
	let gate: PromiseWithResolvers<void>;
	let posts: Array<{ originKey: string; threadRef: string; opRef: string; text: string }>;
	let counter = 0;

	function replyIn(threadRef: string): string {
		return store
			.listDeliveries({ originKey: ORIGIN })
			.filter((d) => d.threadRef === threadRef)
			.map((d) => d.body)
			.join("\n");
	}

	async function send(text: string): Promise<string> {
		const record: InboundRecord = {
			platformMessageId: `m${++counter}`,
			originKey: ORIGIN,
			ownerVerified: true,
			text,
			threadRef: `t-${text}`,
		};
		await router.route(record);
		return replyIn(record.threadRef);
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-repair-"));
		store = openBotStore(join(dir, "jabbu.db"), clock);
		drivers = [];
		captured = undefined;
		posts = [];
		gate = Promise.withResolvers<void>();
		const sessionStore = new FakeSessionStore();
		service = new RepairService({
			homeDir: dir,
			ompBin: "omp-test",
			ompProfile: "bot-profile",
			model: "test/model",
			systemPromptAppendix: "floors",
			statusText: () => "STATUS: main busy 40분 · token xoxb-TEST-0",
			post: (input) => {
				posts.push(input);
				store.recordAnswer({
					originKey: input.originKey,
					threadRef: input.threadRef,
					opRef: input.opRef,
					parts: [input.text],
				});
			},
			inheritedEnv: { HOME: "/auth/home", OMP_PROFILE: "wrong-profile", PATH: process.env.PATH },
			run: async (cmd, opts) => {
				captured = { cmd, opts };
				await gate.promise;
				return { code: 0, stdout: "HEALTHY\n관찰: 대기 상태다.", timedOut: false };
			},
			now: () => clock.now(),
			log: createLogger({ sink: () => undefined, clock, redact }),
		});
		router = new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: createLogger({ sink: () => undefined, clock, redact }),
			statusProvider: () => "status",
			repairProvider: (origin, thread, focus, opRef) => service.request(origin, thread, focus, opRef),
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ sessionDir, store: sessionStore });
				drivers.push(driver);
				return driver;
			},
		});
	});

	afterEach(async () => {
		gate.resolve();
		service.stop();
		await service.idle();
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("!repair parses with and without a focus, as text or the slash form", () => {
		expect(parseCommand("!repair")).toEqual({ kind: "repair", arg: "" });
		expect(parseCommand(" /repair-jabbu ")).toEqual({ kind: "repair", arg: "" });
		expect(parseCommand("!repair 모델이 안 됨")).toEqual({ kind: "repair", arg: "모델이 안 됨" });
		expect(parseCommand("!repairx")).toBeUndefined();
		expect(parseCommand("앞말 !repair")).toBeUndefined();
	});

	describe("!repair diagnosis", () => {
		test("runs one isolated stock OMP session with the bot auth route and posts the report to the original thread", async () => {
			const start = await send("!repair 모델 확인");
			expect(start).toContain(REPAIR_START_TEXT);
			if (captured === undefined) throw new Error("no repair run");
			const { cmd, opts } = captured;
			// 격리: 새 세션·격리 overlay·발견(확장/스킬/규칙/컨텍스트) 배제·읽기 전용 도구. cwd는 작업 트리가 아닌 임시 디렉터리다.
			expect(cmd.slice(0, 3)).toEqual(["omp-test", "-p", "--no-session"]);
			expect(cmd[3]).toBe("--config");
			expect(cmd.slice(5, 9)).toEqual(["--no-extensions", "--no-skills", "--no-rules", "--no-context-files"]);
			expect(cmd).toContain("--tools");
			expect(cmd[cmd.indexOf("--tools") + 1]).toBe("read,grep,glob");
			expect(cmd.at(-2)).toBe("--");
			expect(opts.cwd).toBeString();
			expect(opts.cwd?.startsWith(join(dir, "repair", "run-"))).toBe(true);
			expect(opts.cwd).not.toContain(process.cwd());
			expect(statSync(opts.cwd ?? "").isDirectory()).toBe(true);
			// 원본 인증 경로: 봇의 HOME을 그대로 물려받고 프로필만 봇 설정으로 고정한다(진단용 새 홈 없음).
			expect(opts.env?.HOME).toBe("/auth/home");
			expect(opts.env?.OMP_PROFILE).toBe("bot-profile");
			// 관찰 글은 마스킹해 넣고, 오너 초점·답 형식을 프롬프트에 담는다.
			const task = cmd.at(-1) ?? "";
			expect(task).toContain("STATUS: main busy 40분");
			expect(task).not.toContain("xoxb-TEST-0");
			expect(task).toContain("## 오너가 적은 초점\n모델 확인");
			expect(task).toContain("HEALTHY");
			// 같은 대화방에 하나만: 돌고 있는 동안 두 번째 요청은 시작하지 않는다.
			expect(await service.request(ORIGIN, "t-second", "", "repair:second")).toBe(REPAIR_BUSY_TEXT);
			gate.resolve();
			await service.idle();
			// 결과는 원래 스레드로, 시작 안내 뒤에 이어진다. 메인 세션 드라이버는 열리지 않았고 임시 디렉터리는 지워졌다.
			const answer = replyIn("t-!repair 모델 확인");
			expect(answer).toContain("🩺 격리 진단 결과");
			expect(answer).toContain("HEALTHY");
			expect(posts).toHaveLength(1);
			expect(posts[0]?.threadRef).toBe("t-!repair 모델 확인");
			expect(posts[0]?.opRef.startsWith("repair:")).toBe(true);
			expect(drivers).toHaveLength(0);
			expect(() => statSync(opts.cwd ?? "")).toThrow();
		});
	});
});
