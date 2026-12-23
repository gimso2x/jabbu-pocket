import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { OWNER_STOPPED_TEXT } from "../src/core/mailbox-notices";
import { openBotStore, sessionDirFor } from "../src/core/origin";
import { RESTART_CHECK_NOTE } from "../src/core/restart-check";
import type { Daemon } from "../src/daemon/daemon";
import { createLogger } from "../src/log";
import { CONTINUE_NOTICE, writeRestartCut } from "../src/ops/recovery-restart-cut";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { discordBinding, makeHome, OWNER_DM, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { testDaemon } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { until } from "./helpers/process-wait";

const DM_ORIGIN = `discord/dm/${OWNER_DM}`;
const CHANNEL = "111111111111111111"; // gitleaks:allow (fake snowflake)
const ROOT = "700000000000000001";
const THREAD_ORIGIN = `discord/ch/${CHANNEL}/t/${ROOT}`;
/** Message ids in send order: `msg(1)` opened the cut turn. From 10 on they are of a day after any test run. */
const msg = (n: number): string => (n < 10 ? `70000000000000000${n}` : `90000000000000000${n}`);
const FOLLOWUP = "lane:job:parent:landed:1";

interface Held {
	n: number;
	text: string;
	/** Thread the message was written in; absent, a top-level message of its own. */
	thread?: string;
}

// A `!stop` or `/new` held by a restart drain, sent after the turn the restart cut: the turn is over for the owner.
describe("commands held by a restart and the turn it cut", () => {
	const clock = { now: () => Date.now() };
	let home: TestHome;
	let transport: WaitingDiscordTransport;
	let daemon: Daemon | undefined;
	let drivers: FakeOmpDriver[];
	let lines: string[];
	let sessions: FakeSessionStore;

	beforeEach(() => {
		home = makeHome("jabbu-restart-commands-");
		transport = new WaitingDiscordTransport();
		daemon = undefined;
		drivers = [];
		lines = [];
		sessions = new FakeSessionStore();
	});

	afterEach(async () => {
		await stop();
		home.remove();
	});

	async function stop(): Promise<void> {
		for (const driver of drivers.splice(0)) driver.crash(137);
		const stopping = daemon?.stop();
		daemon = undefined;
		await stopping;
	}

	function withStore(use: (store: Store) => void): void {
		const store = openBotStore(join(home.dir, "jabbu.db"), clock);
		try {
			use(store);
		} finally {
			store.close();
		}
	}

	function hold(store: Store, conversation: string, originKey: string, held: Held): void {
		const id = `${conversation}:${msg(held.n)}`;
		const threadRef = held.thread === undefined ? id : `${conversation}:${held.thread}`;
		store.recordInbound({ originKey, platformMessageId: id, textRef: held.text, threadRef });
	}

	/** A home whose last process was cut in the turn of `msg(1)`, with `held` recorded while it drained. */
	async function cutHome(
		held: readonly Held[],
		originKey = DM_ORIGIN,
		options: { cursor?: null; followupUnder?: number } = {},
	): Promise<void> {
		const conversation = originKey === DM_ORIGIN ? OWNER_DM : CHANNEL;
		const sessionDir = sessionDirFor(join(home.dir, "sessions"), originKey, 1);
		const driver = new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true });
		await driver.start();
		await driver.openSession();
		const entryCursor = await driver.leafId();
		const opRef = await driver.prompt("long job");
		driver.crash(137);
		withStore((store) => {
			store.ensureOrigin(originKey, sessionDir);
			const under = options.followupUnder;
			if (under === undefined) hold(store, conversation, originKey, { n: 1, text: "long job" });
			else {
				// The turn is a lane's follow-up, answered under an earlier message of the conversation.
				hold(store, conversation, originKey, { n: under, text: "earlier" });
				store.discard(`${conversation}:${msg(under)}`, "earlier");
				const threadRef = `${conversation}:${msg(under)}`;
				store.recordInbound({ originKey, platformMessageId: FOLLOWUP, textRef: "long job", threadRef, injected: true });
			}
			const lead = under === undefined ? `${conversation}:${msg(1)}` : FOLLOWUP;
			store.markDispatched(lead, { opRef, entryCursor: options.cursor === null ? null : entryCursor });
			for (const row of held) hold(store, conversation, originKey, row);
		});
		cut(originKey, opRef);
	}

	const cut = (originKey: string, opRef: string): void =>
		writeRestartCut(home.dir, { at: Date.now(), applyStamp: "test-stamp", opRefs: [{ originKey, opRef }] });

	async function start(): Promise<Daemon> {
		const started = testDaemon({
			config: home.config,
			channels: [discordBinding(transport)],
			clock,
			log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ holdTurns: true, sessionDir, store: sessions });
				drivers.push(driver);
				return driver;
			},
		});
		daemon = started;
		await started.start();
		return started;
	}

	const prompts = (): string[] =>
		drivers.flatMap((driver) => driver.calls).filter((call) => call.startsWith("prompt:"));
	const row = (n: number, prefix = "", conversation = OWNER_DM) =>
		daemon?.store.getInbound(`${prefix}${conversation}:${msg(n)}`);
	const settled = (n: number, conversation = OWNER_DM) =>
		until(() => !["pending", "dispatched"].includes(row(n, "", conversation)?.state ?? "pending"), `message ${n}`);
	const bodies = (): string[] => (daemon?.store.listDeliveries() ?? []).map((delivery) => delivery.body);

	for (const command of ["!stop", "!new"]) {
		test(`a held ${command} ends the cut turn: no resume, no notice, and the next start brings nothing back`, async () => {
			await cutHome([{ n: 2, text: command }]);
			await start();
			await settled(2);
			const opRef = `${command.slice(1)}:${OWNER_DM}:${msg(2)}`;
			expect(row(1)).toMatchObject({ state: "discarded", opRef });
			expect(row(1, "cut-")).toBeUndefined();
			expect(prompts()).toEqual([]);
			expect(bodies()).toHaveLength(1);
			if (command === "!stop") expect(bodies()).toEqual([OWNER_STOPPED_TEXT]);
			expect(daemon?.store.getOrigin(DM_ORIGIN)?.epoch).toBe(command === "!new" ? 2 : 1);
			expect(lines.some((line) => line.includes("event=recovery_cancelled"))).toBe(true);

			const closed = daemon?.store.listInbound();
			await stop();
			await start();
			expect(daemon?.store.listInbound()).toEqual(closed ?? []);
			expect(bodies()).toHaveLength(1);
			expect(prompts()).toEqual([]);
		});
	}

	test("a held !stop written in the cut turn's server thread counts", async () => {
		await cutHome([{ n: 2, text: "!stop", thread: ROOT }], THREAD_ORIGIN);
		await start();
		await settled(2, CHANNEL);
		expect(row(1, "", CHANNEL)?.state).toBe("discarded");
		expect(bodies()).toEqual([OWNER_STOPPED_TEXT]);
		expect(prompts()).toEqual([]);
	});

	for (const command of ["!stop", "!new"]) {
		test(`a held ${command} ends a cut lane follow-up answered under an earlier message of the DM`, async () => {
			await cutHome([{ n: 10, text: command }], DM_ORIGIN, { followupUnder: 0 });
			await start();
			await settled(10);
			expect(daemon?.store.getInbound(FOLLOWUP)?.state).toBe("discarded");
			expect(bodies()).not.toContain(CONTINUE_NOTICE);
			expect(prompts()).toEqual([]);
		});

		test(`a held ${command} ends a cut turn whose session cannot be read, with no other notice`, async () => {
			await cutHome([{ n: 2, text: command }], DM_ORIGIN, { cursor: null });
			await start();
			await settled(2);
			expect(row(1)?.state).toBe("discarded");
			expect(bodies()).toHaveLength(1);
			if (command === "!stop") expect(bodies()).toEqual([OWNER_STOPPED_TEXT]);
		});

		test(`a ${command} recorded after a later message says that the cut turn ended and leaves the later one`, async () => {
			await cutHome([
				{ n: 3, text: "나중 글" },
				{ n: 2, text: command },
			]);
			await start();
			await settled(2);
			expect(row(1)?.state).toBe("discarded");
			expect(row(3)?.state).toBe("dispatched");
			expect(bodies()).toHaveLength(1);
			expect(bodies()[0]?.startsWith("재시작으로 끊긴 작업은 취소했습니다. ")).toBe(true);
		});
	}

	test("a command of another thread does not count: the cut turn resumes first", async () => {
		await cutHome([{ n: 2, text: "!stop", thread: "700000000000000099" }]);
		await start();
		await settled(2);
		expect(row(1)?.state).toBe("failed_notified");
		expect(row(1, "cut-")).toBeDefined();
		expect(bodies()).toContain(CONTINUE_NOTICE);
		expect(prompts()).toHaveLength(1);
	});

	test("without a command the cut turn resumes ahead of what waited", async () => {
		await cutHome([{ n: 2, text: "다음 일" }]);
		await start();
		await until(() => row(2)?.state === "dispatched", "the waiting message");
		expect(row(1)?.state).toBe("failed_notified");
		expect(bodies()).toEqual([CONTINUE_NOTICE]);
		expect(prompts()).toHaveLength(1);
		expect(drivers.flatMap((driver) => driver.calls).some((call) => call.startsWith("steer:"))).toBe(true);
		expect(row(2)?.opRef).toBe(row(1, "cut-")?.opRef ?? "none");
	});

	test("a held command that is neither !stop nor !new leaves the resume alone", async () => {
		await cutHome([{ n: 2, text: "!help" }]);
		await start();
		await settled(2);
		expect(row(1, "cut-")).toBeDefined();
		expect(prompts()).toHaveLength(1);
	});

	test("messages between the cut turn and the !stop still run in order before it, later ones after it", async () => {
		await cutHome([
			{ n: 2, text: "사이 글" },
			{ n: 3, text: "!stop" },
			{ n: 4, text: "나중 글" },
		]);
		await start();
		await until(() => row(4)?.state === "dispatched", "the later message");
		expect(row(1)?.state).toBe("discarded");
		const [between, later, ...more] = prompts();
		expect(between).toContain("사이 글");
		expect(later).toContain("나중 글");
		expect(more).toEqual([]);
		expect(row(2)).toMatchObject({ state: "discarded", opRef: `stop:${OWNER_DM}:${msg(3)}` });
		expect(bodies()).toEqual([OWNER_STOPPED_TEXT]);
	});

	test("a !stop sent before the cut turn but read late does not end it", async () => {
		await cutHome([{ n: 0, text: "!stop" }]);
		await start();
		await settled(0);
		expect(row(1, "cut-")).toBeDefined();
		expect(prompts()).toHaveLength(1);
	});

	test("a resume row still waiting at the next restart is ended by a !stop that came after it", async () => {
		await cutHome([]);
		const resumeId = `cut-${OWNER_DM}:${msg(1)}`;
		withStore((store) => {
			const cutRow = store.getInbound(`${OWNER_DM}:${msg(1)}`);
			store.recordContinuation({
				originKey: DM_ORIGIN,
				opRef: cutRow?.opRef ?? "missing",
				threadRef: `${OWNER_DM}:${msg(1)}`,
				notice: CONTINUE_NOTICE,
				platformMessageId: resumeId,
				textRef: "이어서",
				peerUserId: null,
				injected: false,
			});
			hold(store, OWNER_DM, DM_ORIGIN, { n: 2, text: "!stop" });
		});
		await start();
		await settled(2);
		expect(row(1, "cut-")?.state).toBe("discarded");
		expect(prompts()).toEqual([]);
		expect(bodies()).toEqual([CONTINUE_NOTICE, OWNER_STOPPED_TEXT]);
	});

	for (const [command, told] of [
		["!stop", true],
		["!new", false],
	] as const)
		test(`after a held ${command} the next turn is ${told ? "" : "not "}told that the cut call may be half done`, async () => {
			await cutHome([
				{ n: 2, text: command },
				{ n: 3, text: "다음 일" },
			]);
			await start();
			await until(() => row(3)?.state === "dispatched", "the next turn");
			expect(prompts()).toHaveLength(1);
			expect(prompts()[0]?.includes(RESTART_CHECK_NOTE)).toBe(told);
		});
});
