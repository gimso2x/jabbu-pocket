// qa50b lane I: daemon items driven through the real daemon with fake transports.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openBotStore } from "../src/core/origin";
import type { Daemon } from "../src/daemon/daemon";
import {
	RESTART_NOTICE_FILE,
	RESTART_NOTICE_TEXT,
	takeRestartMarker,
	writeRestartMarker,
} from "../src/daemon/restart-notice";
import { fatalHandler } from "../src/daemon/run";
import { createLogger } from "../src/log";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { createAggregatingLogger } from "../src/ops/log-hygiene";
import { redact } from "../src/redact";
import {
	CHANNEL,
	discordBinding,
	GUILD,
	makeHome,
	OWNER_DM,
	type TestHome,
	WaitingDiscordTransport,
} from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { makeRepo } from "./helpers/git-fixtures";
import { removeRepoAndWorktrees } from "./helpers/lane-harness";
import { isRoot } from "./helpers/privileges";
import { echoes } from "./helpers/turn-prompt";
import { within } from "./helpers/within";

let home: TestHome;
let repos: string[];
let daemon: Daemon | undefined;
let transport: WaitingDiscordTransport;
let logLines: string[];
const DM_ORIGIN = `discord/dm/${OWNER_DM}`;
/** Lanes open from a server channel (a DM has no threads). */
const CH_ORIGIN = `discord/ch/${CHANNEL}`;

beforeEach(() => {
	home = makeHome("jabbu-qa50b-i-");
	repos = [];
	transport = new WaitingDiscordTransport();
	logLines = [];
	logWaiters.clear();
	daemon = undefined;
});

afterEach(async () => {
	await daemon?.stop();
	home.remove();
	for (const repo of repos) removeRepoAndWorktrees(repo);
});

async function startDaemon(): Promise<Daemon> {
	const sessions = new FakeSessionStore();
	const clock = { now: () => Date.now() };
	transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
	const started: Daemon = testDaemon({
		config: home.config,
		channels: [discordBinding(transport)],
		log: createLogger({ sink: writeLogLine, clock, redact }),
		// The real omp runtime starts the child in `cwdFor`'s directory (`omp-runtime.ts`); the fake asks for it too, so a
		// lane worktree deleted by hand fails this dispatch exactly as it does in production.
		driverFactory: (originKey, sessionDir) => {
			started.cwdFor(originKey);
			return new FakeOmpDriver({ sessionDir, store: sessions });
		},
	});
	daemon = started;
	await started.start();
	return started;
}

/** Every line the test loggers wrote, and the waiters a matching line resolves (see `waitForLogLine`). */
const logWaiters = new Set<(line: string) => void>();

/** The sink of every test logger: keeps the lines and wakes whoever subscribed to this line. */
function writeLogLine(line: string): void {
	logLines.push(line);
	for (const waiter of [...logWaiters]) waiter(line);
}

/** Resolves once the log gets a line matching `match`; subscribe before triggering the work that writes it. */
function waitForLogLine(match: (line: string) => boolean): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const waiter = (line: string) => {
		if (!match(line)) return;
		logWaiters.delete(waiter);
		resolve();
	};
	logWaiters.add(waiter);
	return promise;
}

describe("qa-r #16: the restart notice waits for the IPC server", () => {
	const backPosts = () => transport.posts((text) => text === RESTART_NOTICE_TEXT.back);

	test("a start that fails before the IPC server is up sends no 'back' notice and keeps the marker", async () => {
		writeRestartMarker(home.dir, { at: Date.now(), threads: [`${OWNER_DM}:700000000000000005`] });
		mkdirSync(join(home.dir, "jabbu.sock")); // the socket path is a directory: the IPC server cannot start
		await expect(startDaemon()).rejects.toThrow();
		expect(backPosts()).toHaveLength(0);
		expect(existsSync(join(home.dir, RESTART_NOTICE_FILE))).toBe(true);
	});

	test("a normal start sends one notice, consumes the marker, and says it before a recovered turn's answer", async () => {
		const seed = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
		seed.ensureOrigin(DM_ORIGIN, "sess/e1");
		seed.recordInbound({
			originKey: DM_ORIGIN,
			platformMessageId: `${OWNER_DM}:700000000000000005`,
			textRef: "left-pending",
			threadRef: `${OWNER_DM}:700000000000000005`,
		});
		seed.close();
		writeRestartMarker(home.dir, { at: Date.now(), threads: [`${OWNER_DM}:700000000000000005`] });
		await startDaemon();
		await transport.waitForPosts((text) => echoes("left-pending")(text));
		await transport.waitForPosts((text) => text === RESTART_NOTICE_TEXT.back);
		expect(backPosts()).toHaveLength(1);
		expect(existsSync(join(home.dir, RESTART_NOTICE_FILE))).toBe(false);
		const texts = transport.posts().map((call) => call.content ?? "");
		expect(texts.indexOf(RESTART_NOTICE_TEXT.back)).toBeLessThan(
			texts.findIndex((text) => echoes("left-pending")(text)),
		);
	});

	test("a stop during the backfill sends no 'back' notice and keeps the marker for the next boot", async () => {
		// 200 done tasks stretch the backfill pass so the stop lands inside it.
		const seed = openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul");
		for (let i = 0; i < 200; i++) {
			const row = seed.tasks.register({
				title: `backfill-${i}`,
				risk: "L0",
				originKey: DM_ORIGIN,
				threadRef: `${OWNER_DM}:700000000000000005`,
				host: null,
				repo: home.dir,
				acceptance: [],
			});
			seed.tasks.transition(row.taskId, "done", "human");
		}
		seed.close();
		writeRestartMarker(home.dir, { at: Date.now(), threads: [`${OWNER_DM}:700000000000000005`] });
		const sessions = new FakeSessionStore();
		const clock = { now: () => Date.now() };
		transport.setChannel({ id: CHANNEL, type: 0, guildId: GUILD });
		daemon = testDaemon({
			// The backfill only runs with wiki notes on; notes go under the test home, never the real agent dir.
			config: { ...home.config, wikiNotes: { client: "test", agentDir: join(home.dir, "agent") } },
			channels: [discordBinding(transport)],
			log: createLogger({ sink: writeLogLine, clock, redact }),
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions }),
		});
		const starting = daemon.start();
		// The socket appears at IPC start, just before the backfill: the stop lands inside the pass.
		const deadline = Date.now() + 5_000;
		while (!existsSync(daemon.socketPath)) {
			if (Date.now() > deadline) throw new Error("ipc socket never appeared");
			// sleep-ok: finite poll: 5 ms step under a 5 s deadline
			await new Promise<void>((resolve) => setTimeout(resolve, 5));
		}
		const stopping = daemon.stop();
		await expect(starting).rejects.toThrow("daemon stopped before start");
		await stopping;
		expect(backPosts()).toHaveLength(0);
		expect(existsSync(join(home.dir, RESTART_NOTICE_FILE))).toBe(true);
	});
});

describe("I-8: a lane trigger during a restart drain", () => {
	test("starts no lane (no worktree, no lane row) and says to ask again after the restart", async () => {
		const repo = makeRepo(repos);
		const d = await startDaemon();
		d.setDraining(true);
		await d.inject({ origin: CH_ORIGIN, asOwner: true, text: `작업: ask @${repo}` });
		await transport.waitForPosts((text) => text.includes("작업 레인을 시작하지 않았습니다"));
		expect(d.store.getLane("ask")).toBeUndefined();
		expect(transport.posts((text) => text.includes("시작했습니다"))).toHaveLength(0);
	});
});

describe("a lane started by the 작업: message", () => {
	test("records the starting conversation as meta.parentOrigin", async () => {
		const repo = makeRepo(repos);
		const d = await startDaemon();
		const { threadRef } = await d.inject({ origin: CH_ORIGIN, asOwner: true, text: `작업: ask @${repo}` });
		await transport.waitForPosts((text) => text.startsWith("ECHO 작업:"));
		// The injected marker's thread is the starting conversation.
		expect(d.store.getLane("ask")?.meta.parentOrigin).toBe(`${CH_ORIGIN}/t/${threadRef.split(":")[1]}`);
	});
});

describe("I-14/I-15: inject arguments", () => {
	test("a --thread that is not a message id is refused before anything is posted", async () => {
		const d = await startDaemon();
		for (const thread of ["not-a-ts", "a:b", "1800000000"]) {
			await expect(d.inject({ origin: DM_ORIGIN, asOwner: true, text: "x", thread })).rejects.toThrow(
				"inject thread is not a message id",
			);
		}
		expect(transport.posts()).toHaveLength(0);
	});
});

describe("I-19: a lane whose worktree was deleted by hand", () => {
	test("is refused as the child's cwd instead of falling back to the live checkout", async () => {
		const repo = makeRepo(repos);
		const d = await startDaemon();
		await d.inject({ origin: CH_ORIGIN, asOwner: true, text: `작업: ask @${repo}` });
		await transport.waitForPosts((text) => text.startsWith("ECHO 작업:"));
		const lane = d.store.getLane("ask");
		expect(lane?.status).toBe("working");
		expect(d.cwdFor("jabbu/work/ask")).toBe(lane?.cwd ?? "");
		rmSync(lane?.cwd ?? "", { recursive: true, force: true });
		expect(() => d.cwdFor("jabbu/work/ask")).toThrow("lane_worktree_missing");
	});

	test("a closed lane still answers from the repository it was merged into", async () => {
		const repo = makeRepo(repos);
		const d = await startDaemon();
		await d.inject({ origin: CH_ORIGIN, asOwner: true, text: `작업: ask @${repo}` });
		await transport.waitForPosts((text) => text.startsWith("ECHO 작업:"));
		const lane = d.store.getLane("ask");
		expect(lane?.status).toBe("working");
		d.store.transitionLane("ask", "done-claimed", { event: "claim" });
		d.store.transitionLane("ask", "closed", { event: "closed" });
		rmSync(lane?.cwd ?? "", { recursive: true, force: true });
		expect(d.cwdFor("jabbu/work/ask")).toBe(repo);
	});

	test("the first failed message turns the lane not-done and tells the owner once; a later one stays quiet and 폐기해 works", async () => {
		const repo = makeRepo(repos);
		const booted = await startDaemon();
		await booted.inject({ origin: CH_ORIGIN, asOwner: true, text: `작업: ask @${repo}` });
		await transport.waitForPosts((text) => text.startsWith("ECHO 작업:"));
		const started = booted.store.getLane("ask");
		expect(started?.status).toBe("working");
		const thread = (started?.threadRef ?? "").split(":")[1] ?? "";
		rmSync(started?.cwd ?? "", { recursive: true, force: true });
		// Fixing the folder is not the core's call: the child is gone (a restart, an idle stop) and the next message has to start a new one.
		await booted.stop();
		const d = await startDaemon();
		const syncedAt = d.store.getLane("ask")?.meta.lastProgressAt ?? 0;
		await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "계획을 마저 세워 줘", thread });
		await transport.waitForPosts((text) => text.includes("작업 폴더가 없습니다"));
		const failed = d.store.getLane("ask");
		expect(failed?.status).toBe("not-done");
		expect(failed?.history.filter((entry) => entry.event === "not-done")).toHaveLength(1);
		expect(failed?.history.at(-1)?.detail).toBe("lane_worktree_missing");
		const notices = transport.posts((text) => text.includes("작업 폴더가 없습니다"));
		expect(notices).toHaveLength(1);
		expect(notices[0]?.content).not.toContain("dispatch_error");
		expect(notices[0]?.content).toContain(started?.cwd ?? "");
		// The transition is drawn into the lane thread too (syncLane), not only written to the registry.
		expect(d.store.getLane("ask")?.meta.lastProgressAt ?? 0).toBeGreaterThan(syncedAt);
		// 같은 스레드의 다음 메시지: 다시 옮기거나 알리지 않고 working으로 되살리지도 않는다.
		const suppressed = waitForLogLine((line) => line.includes("lane_worktree_missing_suppressed"));
		await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "그래서 어떻게 하지?", thread });
		await within(suppressed, 10_000, "the suppressed second notice");
		const quiet = d.store.getLane("ask");
		expect(quiet?.status).toBe("not-done");
		expect(quiet?.history.filter((entry) => entry.event === "not-done")).toHaveLength(1);
		expect(transport.posts((text) => text.includes("작업 폴더가 없습니다"))).toHaveLength(1);
		expect(d.store.listInbound({ originKey: "jabbu/work/ask", state: "pending" })).toHaveLength(0);
		// 폐기해: worktree가 없어도 명령은 그대로 받아 closed로 끝난다.
		await d.inject({ origin: CH_ORIGIN, asOwner: true, text: "폐기해", thread });
		await transport.waitForPosts((text) => text.includes("폐기했습니다"));
		expect(d.store.getLane("ask")?.status).toBe("closed");
	}, 30_000);
});

describe("I-22: an unreadable restart marker", () => {
	// skipIf(isRoot): root reads a 0o000 marker, so no EACCES arises
	// biome-ignore format: keeps the reason link on the skip line
	test.skipIf(isRoot)("is removed and the drop has a reason", () => { // root ignores permission bits, so this setup cannot fail
		const path = join(home.dir, RESTART_NOTICE_FILE);
		writeFileSync(path, '{"at":1,"threads":[]}\n', { mode: 0o600 });
		chmodSync(path, 0o000);
		const reasons: string[] = [];
		expect(takeRestartMarker(home.dir, (reason) => reasons.push(reason))).toBeUndefined();
		expect(existsSync(path)).toBe(false);
		expect(reasons).toEqual(["EACCES"]);
	});

	test("the daemon logs restart_notice_dropped with the reason at start", async () => {
		const path = join(home.dir, RESTART_NOTICE_FILE);
		writeFileSync(path, "{torn", { mode: 0o600 });
		await startDaemon();
		expect(logLines.some((line) => line.includes("event=restart_notice_dropped") && line.includes("unparsable"))).toBe(
			true,
		);
		expect(existsSync(path)).toBe(false);
	});
});

describe("I-12: the crash exit path", () => {
	test("writes the folded counts (log_summary) before it exits", () => {
		const clock = { now: () => 0 };
		const lines: string[] = [];
		const sink = (line: string) => lines.push(line);
		const log = createAggregatingLogger(createLogger({ sink, clock, redact }), { clock, schedule: () => () => {} });
		log.info("inbound_dropped", { reason: "bot_message" });
		const exits: number[] = [];
		const fatal = fatalHandler(createLogger({ sink, clock, redact }), log, (code) => {
			exits.push(code);
		});
		fatal("uncaughtException", new Error("boom"));
		expect(exits).toEqual([1]);
		expect(
			lines.some((line) => line.includes("event=log_summary") && line.includes("inbound_dropped_bot_message=1")),
		).toBe(true);
		expect(lines.findIndex((line) => line.includes("daemon_fatal"))).toBeGreaterThanOrEqual(0);
	});

	test("daemon_fatal carries the cause chain", () => {
		const clock = { now: () => 0 };
		const lines: string[] = [];
		const sink = (line: string) => lines.push(line);
		const log = createAggregatingLogger(createLogger({ sink, clock, redact }), { clock, schedule: () => () => {} });
		const fatal = fatalHandler(createLogger({ sink, clock, redact }), log, () => {});
		fatal(
			"uncaughtException",
			new Error("omp did not become ready", { cause: new Error("connect ECONNREFUSED 127.0.0.1:11434") }),
		);
		const line = lines.find((l) => l.includes("daemon_fatal")) ?? "";
		expect(line).toContain("cause=");
		expect(line).toContain("ECONNREFUSED");
	});
});
