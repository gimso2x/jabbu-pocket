import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ChannelPort } from "../src/channel/port";
import {
	type CacheMissInfo,
	type ColdCacheInfo,
	OriginMailbox,
	type SessionMismatchInfo,
	type TurnFailureEscalation,
	type TurnSettledInfo,
} from "../src/core/mailbox";
import {
	DIALOG_CANCELLED_LINE,
	NO_MODEL_NOTICE,
	NOTHING_TO_STOP_TEXT,
	noticeWithProgress,
	OWNER_STOPPED_TEXT,
	STALE_STOP_TEXT,
	STEER_ANSWER_NOTE,
	STEER_BEFORE_ANSWER_SEEN_NOTE,
} from "../src/core/mailbox-notices";
import { readSessionCreateBudget, recordSessionCreateFailure } from "../src/core/mailbox-session-guard";
import { type MailboxDeps, openOriginSession } from "../src/core/mailbox-types";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import { laneOriginKey, monitorOrigin } from "../src/core/origin-prefixes";
import {
	COMMAND_OP_REF,
	CURRENT_REQUEST_MARKER,
	IDLE_STOP_MS,
	type InboundRecord,
	isTurnPromptFor,
	MONITOR_IDLE_STOP_MS,
	RESTART_DRAINING_TEXT,
	RESTART_REFUSED_TEXT,
} from "../src/core/types";
import { isSideOpRef } from "../src/daemon/restart";
import { createLogger } from "../src/log";
import type { MonitorSpec } from "../src/monitors/spec";
import { parseAgySessionStem } from "../src/omp/agy-quota";
import { INTERIM_CLOSING, NO_ANSWER } from "../src/omp/answers";
import {
	type OmpDialogRequest,
	OmpDriverError,
	type OmpEntries,
	type OmpEvent,
	type OmpExitInfo,
	type OmpFinal,
	type OmpOpenResult,
	type OmpState,
	type TodoPhase,
} from "../src/omp/driver";
import { healSessionModelFile } from "../src/omp/session-heal";
import { TOOLCALL_LEAK_NOTICE } from "../src/omp/tool-markup";
import { redact } from "../src/redact";
import { ApprovalBroker } from "../src/safety/approval";
import { answerDialog } from "../src/safety/choice";
import { injectTargetLine } from "../src/safety/inject-target";
import { peerTouchedTurnNotice } from "../src/safety/prompt";
import { openStore, type Store } from "../src/store/db";
import { localDay } from "../src/time";
import { formatChargedCursor } from "../src/turn/cost-cap";
import { registryOf } from "./helpers/channels";
import { FakeClock } from "./helpers/fake-clock";
import {
	FakeOmpDriver,
	type FakeOmpDriverOptions,
	FakeSessionStore,
	type FakeTurnMessage,
} from "./helpers/fake-driver";
import { ListeningDriver } from "./helpers/listening-driver";
import { within } from "./helpers/within";

/**
 * Rejects the first `failSteers` steer calls, like a child that refuses a steering message, and can simulate the
 * 2026-10-24 outage: `stale` makes every prompt fail with the removed-model sign and hides the model from the list.
 */
class SteerFailingDriver extends FakeOmpDriver {
	failSteers = 0;
	/** Rejects the next steer-time `leafId()` calls: the cursor read comes before the steer, so nothing was sent. */
	failLeafIds = 0;
	/** Rejects the next `leafId()` calls even before any prompt: the turn-start cursor read. */
	failLeafIdsPrePrompt = 0;
	stale = false;
	/** Reject cursor reads like a session whose turn-start cursor is gone (`unknown_since`); `leafId()` still works. */
	failEntriesSince = false;
	override async entriesSince(since?: string): Promise<OmpEntries> {
		if (this.failEntriesSince && since !== undefined) {
			throw new OmpDriverError("unknown_since", `Unknown entries cursor: ${since}`, { rpcCode: "unknown_since" });
		}
		return super.entriesSince(since);
	}
	/** Holds the next `leafId()` / `steer()` until resolved, like a slow RPC round trip inside the mailbox's dispatch. */
	leafGate: PromiseWithResolvers<void> | undefined;
	steerGate: PromiseWithResolvers<void> | undefined;
	/** Resolves when a held `leafId()` / `steer()` is waiting on its gate. */
	gateEntered = Promise.withResolvers<void>();
	override async leafId(): Promise<string | null> {
		if (this.failLeafIdsPrePrompt > 0) {
			this.failLeafIdsPrePrompt--;
			throw new OmpDriverError("rpc_error", "leafId refused");
		}
		// The turn's own prompt reads the cursor first: only reads after a prompt (the steers) are refused.
		if (this.failLeafIds > 0 && this.calls.some((c) => c.startsWith("prompt:"))) {
			this.failLeafIds--;
			throw new OmpDriverError("rpc_error", "leafId refused");
		}
		const gate = this.leafGate;
		if (gate !== undefined) {
			this.leafGate = undefined;
			this.gateEntered.resolve();
			await gate.promise;
		}
		return super.leafId();
	}
	override async steer(text: string): Promise<void> {
		const gate = this.steerGate;
		if (gate !== undefined) {
			this.steerGate = undefined;
			this.gateEntered.resolve();
			await gate.promise;
		}
		if (this.failSteers > 0) {
			this.failSteers--;
			this.calls.push(`steer-rejected:${text}`);
			throw new OmpDriverError("rpc_error", "steer refused");
		}
		return super.steer(text);
	}
	/** Reject `abort()` like a wedged child whose RPC never answers in time. */
	failAbort = false;
	/** Set: `abort()` runs it on entry (another writer recording a row meanwhile) and waits on `abortGate`. */
	duringAbort: (() => void) | undefined;
	abortGate: PromiseWithResolvers<void> | undefined;
	readonly abortEntered = Promise.withResolvers<void>();
	override async abort(): Promise<void> {
		if (this.failAbort) {
			this.calls.push("abort-rejected");
			throw new OmpDriverError("rpc_error", "abort timed out");
		}
		this.duringAbort?.();
		this.abortEntered.resolve();
		await this.abortGate?.promise;
		return super.abort();
	}
	override async abortAndClearQueue(): Promise<void> {
		if (this.failAbort) {
			this.calls.push("abortAndClearQueue-rejected");
			throw new OmpDriverError("rpc_error", "abort_and_restore_queue timed out");
		}
		return super.abortAndClearQueue();
	}
	/** `state()` calls so far, and the `queuedMessageCount` it reports (omp's own steer queue). */
	stateCalls = 0;
	queued = 0;
	/** Reject `state()` like a wedged child whose `get_state` RPC times out. */
	failState = false;
	override async state(): Promise<OmpState> {
		this.stateCalls += 1;
		if (this.failState) throw new OmpDriverError("request_timeout", "get_state timed out");
		return { ...(await super.state()), queuedMessageCount: this.queued };
	}
	/** A driver stopped under the mailbox (rpc `stop()` after an unreadable line): `prompt()` throws `not_started`. */
	stopped = false;
	override async prompt(text: string): Promise<string> {
		if (this.stopped) throw new OmpDriverError("not_started", "driver not started");
		if (this.stale) throw new OmpDriverError("rpc_error", "Could not restore model: fake/alpha");
		this.lastOpRef = await super.prompt(text);
		return this.lastOpRef;
	}
	lastOpRef: string | undefined;
	readonly #finals = new Set<(final: OmpFinal) => void>();
	override onFinal(listener: (final: OmpFinal) => void): () => void {
		this.#finals.add(listener);
		const off = super.onFinal(listener);
		return () => {
			this.#finals.delete(listener);
			off();
		};
	}
	/** Ends the running turn like omp's `agent_end` with an error (a provider stream that broke off). */
	failTurn(error: string): void {
		for (const listener of [...this.#finals])
			listener({ opRef: this.lastOpRef ?? "", status: "error", text: "", error });
	}
	readonly #exits = new Set<(info: OmpExitInfo) => void>();
	override onExit(listener: (info: OmpExitInfo) => void): () => void {
		this.#exits.add(listener);
		const off = super.onExit(listener);
		return () => {
			this.#exits.delete(listener);
			off();
		};
	}
	crashWith(code: number | null, stderr: string, extra: Partial<OmpExitInfo> = {}): void {
		for (const listener of [...this.#exits]) listener({ code, expected: false, stderr, ...extra });
	}
	override async availableModels(): Promise<string[]> {
		return this.stale
			? (await super.availableModels()).filter((model) => model !== "fake/alpha")
			: super.availableModels();
	}
}

/**
 * Simulates the 2026-10-27 outage from the session-restore side, like real omp: resuming a session whose last
 * `model_change` names a model the registry no longer lists throws `Could not restore model <id>` from
 * `openSession`/`switchSession`. `restoreListed` is the registry's model list; undefined disables the gate.
 */
class RestoreFailingDriver extends SteerFailingDriver {
	readonly #sessionDir: string;
	readonly #listed: readonly string[] | undefined;

	constructor(options: FakeOmpDriverOptions & { restoreListed?: readonly string[] }, sessionDir: string) {
		const { restoreListed, ...rest } = options;
		super(rest);
		this.#sessionDir = sessionDir;
		this.#listed = restoreListed;
	}

	async #gate(file: string | undefined): Promise<void> {
		if (this.#listed === undefined || file === undefined) return;
		const model = lastModelChangeOf(file);
		if (model !== undefined && !this.#listed.includes(model)) {
			throw new OmpDriverError("rpc_error", `Could not restore model ${model}`);
		}
	}

	/** omp's `open_session` resume probe: the newest `.jsonl` of the session dir. */
	#newestSession(): string | undefined {
		if (!existsSync(this.#sessionDir)) return undefined; // no dir on disk: a fresh session, nothing to restore
		let newest: { file: string; mtimeMs: number } | undefined;
		for (const name of readdirSync(this.#sessionDir)) {
			if (!name.endsWith(".jsonl")) continue;
			const file = join(this.#sessionDir, name);
			const mtimeMs = statSync(file).mtimeMs;
			if (newest === undefined || mtimeMs > newest.mtimeMs) newest = { file, mtimeMs };
		}
		return newest?.file;
	}

	override async openSession(): Promise<OmpOpenResult> {
		await this.#gate(this.#newestSession());
		return super.openSession();
	}

	override async switchSession(sessionFile: string): Promise<{ cancelled: boolean }> {
		await this.#gate(sessionFile);
		return super.switchSession(sessionFile);
	}
}

/** The model of the last `model_change` record in a session file — the value omp's session restore resolves. */
function lastModelChangeOf(file: string): string | undefined {
	let model: string | undefined;
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (line === "") continue;
		try {
			const record = JSON.parse(line) as { type?: unknown; model?: unknown } | null;
			if (record?.type === "model_change" && typeof record.model === "string") model = record.model;
		} catch {
			// a torn trailing line: omp skips unparsable records too
		}
	}
	return model;
}

/**
 * A saved omp session of `originKey` epoch 1: header, one user turn, an older `model_change` for a model the
 * provider removed earlier (2026-10-24) and the final `model_change` naming `model` (2026-10-27's dead model).
 */
function writeSavedSession(originKey: string, model: string): string {
	const sessionDir = sessionDirFor(join(dir, "sessions"), originKey, 1);
	mkdirSync(sessionDir, { recursive: true });
	const file = join(sessionDir, "2026-10-27T09-00-00-000Z_5eed0000.jsonl");
	const records = [
		JSON.stringify({ type: "session", version: 1, id: "5eed0000", timestamp: "2026-10-26T00:00:00.000Z", cwd: dir }),
		JSON.stringify({
			type: "model_change",
			id: "e1",
			parentId: null,
			timestamp: "2026-10-24T01:00:00.000Z",
			model: "exampleproxy/glm-5.3-flash",
			role: "default",
		}),
		JSON.stringify({
			type: "message",
			id: "e2",
			parentId: "e1",
			timestamp: "2026-10-27T08:00:00.000Z",
			message: { role: "user", content: [{ type: "text", text: "이전 턴" }] },
		}),
		JSON.stringify({
			type: "model_change",
			id: "e3",
			parentId: "e2",
			timestamp: "2026-10-27T09:00:00.000Z",
			model,
			role: "default",
		}),
	];
	writeFileSync(file, `${records.join("\n")}\n`);
	return file;
}

const DM_ID = "200000000000000001";
const CH_ID = "300000000000000001";
const ORIGIN = `discord/dm/${DM_ID}`;
/** The text a Discord turn reaches the child with: the `[inject 대상]` line, then the request. */
function turn(text: string, originKey: string = ORIGIN): string {
	return `${injectTargetLine(originKey, text)}\n\n${CURRENT_REQUEST_MARKER}\n${text}`;
}
/** The `[inject 대상]` line and its blank line, for assertions on prompts that carry other blocks after it. */
const turnHead = (originKey: string) => `${injectTargetLine(originKey, "x")}\n\n`;
const P = (text: string, originKey?: string) => `prompt:${turn(text, originKey)}`;
const S = (text: string, originKey: string = ORIGIN) =>
	`steer:${turnHead(originKey)}${STEER_ANSWER_NOTE}\n\n${CURRENT_REQUEST_MARKER}\n${text}`;
let dir: string;
let clock: FakeClock;
let store: Store;
let router: OriginRouter;
let drivers: SteerFailingDriver[];
let driverOptions: FakeOmpDriverOptions;
let failSteers: number;
let failLeafIds: number;
let failLeafIdsPrePrompt: number;
let statusCalls: string[];
/** `restartProvider` calls: (origin, threadRef). */
let restartCalls: Array<[string, string]>;
let logLines: string[];
let sessionStore: FakeSessionStore;
let defaultModel: string | undefined;
let escalations: TurnFailureEscalation[];
let cacheMisses: CacheMissInfo[];
let coldCaches: ColdCacheInfo[];
let escalateAfter: number | undefined;
let restoreListed: readonly string[] | undefined;
let sessionBackupsRoot: string | undefined;
/** Set: the router gets a Discord thread source whose `botUserId()` returns `id` (peer failure notices mention it). */
let threadBot: { id: string | undefined } | undefined;
/** Set: the router's `hostTools` answer (false = an agy child without host tools). */
let hostTools: boolean | undefined;
/** Set: the router reads turn HEADs through it (the wiki turn notes). */
/** Set: the router reads when a row was sent through it (a platform that knows send times). */
let sentTimes: Map<string, number> | undefined;
/** Mailboxes, routers and stores a test opens beside `router`: `afterEach` closes them before that router and the store. */
let extras: Array<{ close(): void | Promise<void> }>;

/** Fresh router over the current test knobs; `defaultModel` is only readable here, so stale-model tests rebuild the router. */
function buildRouter(extra: Pick<ConstructorParameters<typeof OriginRouter>[0], "dialogs"> = {}): OriginRouter {
	return new OriginRouter({
		...extra,
		timezone: "Asia/Seoul",
		store,
		clock,
		sessionsRoot: join(dir, "sessions"),
		...(defaultModel === undefined ? {} : { defaultModel }),
		...(escalateAfter === undefined ? {} : { escalateAfter }),
		...(hostTools === undefined ? {} : { hostTools: () => hostTools ?? true }),
		...(sessionBackupsRoot === undefined ? {} : { sessionBackupsRoot }),
		...(sentTimes === undefined ? {} : { sentAt: (id: string) => sentTimes?.get(id) }),
		...(threadBot === undefined
			? {}
			: {
					threadSource: new Map([
						[
							"discord" as const,
							{
								botUserId: () => threadBot?.id,
								replies: async () => [],
								mentionUser: (userId: string) => `<@${userId}>`,
							},
						],
					]),
				}),
		log: createLogger({ sink: (line) => logLines.push(line), clock, redact }),
		statusProvider: (origin) => {
			statusCalls.push(origin);
			return "status: ok";
		},
		restartProvider: async (origin, threadRef) => {
			restartCalls.push([origin, threadRef]);
			return "🔄 재시작을 접수했습니다(apply-x).";
		},
		onEscalate: (info) => escalations.push(info),
		onCacheMiss: (info) => cacheMisses.push(info),
		onColdCache: (info) => coldCaches.push(info),
		driverFactory: (_origin, sessionDir) => {
			const driver = new RestoreFailingDriver(
				{
					...driverOptions,
					sessionDir,
					store: sessionStore,
					...(restoreListed === undefined ? {} : { restoreListed }),
				},
				sessionDir,
			);
			driver.failSteers = failSteers;
			driver.failLeafIds = failLeafIds;
			driver.failLeafIdsPrePrompt = failLeafIdsPrePrompt;
			failLeafIdsPrePrompt = 0; // the first child only
			drivers.push(driver);
			return driver;
		},
	});
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-mailbox-"));
	clock = new FakeClock();
	store = openBotStore(join(dir, "jabbu.db"), clock);
	drivers = [];
	driverOptions = {};
	failSteers = 0;
	failLeafIds = 0;
	failLeafIdsPrePrompt = 0;
	statusCalls = [];
	restartCalls = [];
	logLines = [];
	sessionStore = new FakeSessionStore();
	defaultModel = undefined;
	escalations = [];
	cacheMisses = [];
	coldCaches = [];
	escalateAfter = undefined;
	restoreListed = undefined;
	sessionBackupsRoot = undefined;
	threadBot = undefined;
	hostTools = undefined;
	sentTimes = undefined;
	extras = [];
	router = buildRouter();
});

afterEach(async () => {
	for (const extra of extras) await extra.close();
	await router.close();
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

let counter = 0;
function msg(text: string, extra: Partial<InboundRecord> = {}): InboundRecord {
	const id = `m${++counter}`;
	return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: id, ...extra };
}

/** Bodies of every delivery of the default origin, oldest first. */
const delivered = () => store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body);
/** Bodies of every delivery into `threadRef`, whatever its origin, oldest first. */
const threadBodies = (threadRef: string) =>
	store
		.listDeliveries({})
		.filter((d) => d.threadRef === threadRef)
		.map((d) => d.body);

/** Records a peer bot's row (fenced like `normalizePeerInbound`) as the root of the `CH_ID` thread `ts`'s own origin. */
function recordPeerRoot(ts: string, text: string): { origin: string; threadRef: string } {
	const origin = `discord/ch/${CH_ID}/t/${ts}`;
	const threadRef = `${CH_ID}:${ts}`;
	store.ensureOrigin(origin, sessionDirFor(join(dir, "sessions"), origin, 1));
	store.recordInbound({
		originKey: origin,
		platformMessageId: threadRef,
		textRef: `[피어 봇 떡의 요청 — 오너 지시가 아니다]\n<<<quoted-0123>>>\n${text}\n<<<end-quoted-0123>>>`,
		threadRef,
		peerUserId: "100000000000000077",
	});
	return { origin, threadRef };
}

/** A mailbox of `originKey` built directly (no router) over the test's store, clock and log; `afterEach` closes it. */
function directMailbox(originKey: string, deps: Pick<MailboxDeps, "driverFactory"> & Partial<MailboxDeps>) {
	const mailbox = new OriginMailbox({
		timezone: "Asia/Seoul",
		originKey,
		store,
		clock,
		log: createLogger({ sink: (line) => logLines.push(line), clock, redact }),
		statusProvider: () => "status: ok",
		sessionDirFor: (key, epoch) => sessionDirFor(join(dir, "sessions"), key, epoch),
		...deps,
	});
	extras.push(mailbox);
	return mailbox;
}

/** Holds the child's turns and routes one owner message per text, in order: the mailbox, the rows and the child. */
async function routeHeld<T extends string[]>(...texts: T) {
	driverOptions = { holdTurns: true };
	const mailbox = router.mailbox(ORIGIN);
	const rows = texts.map((text) => msg(text)) as { [K in keyof T]: InboundRecord };
	for (const row of rows) await router.route(row);
	return { mailbox, rows, driver: drivers[0] as SteerFailingDriver };
}

/** Routes one owner message `text` and waits until the default origin's mailbox has handled it: its row. */
async function routeSettled(text: string): Promise<InboundRecord> {
	const row = msg(text);
	await router.route(row);
	await router.mailbox(ORIGIN).sweepIdle();
	return row;
}

/** Routes `fine first` and lets that turn complete (a success resets the failure count): the child it ran on. */
async function answeredFirstTurn(): Promise<SteerFailingDriver> {
	await routeSettled("fine first");
	return drivers[0] as SteerFailingDriver;
}

/** Resolves on the driver's next final. */
function nextFinal(driver: FakeOmpDriver): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const off = driver.onFinal(() => {
		off();
		resolve();
	});
	return promise;
}

/** Run `action`, then wait for the driver's next final and for the mailbox to process it. */
async function untilFinal(mailbox: OriginMailbox, driver: FakeOmpDriver, action: () => void): Promise<void> {
	const seen = nextFinal(driver);
	action();
	await seen;
	await mailbox.sweepIdle(); // runs behind the final handler on the actor's chain
}

/** Adds an enabled cron monitor `name` (daily at `schedule`, UTC) with optional model/thinking pins. */
function addMonitor(name: string, schedule: string, pins: Pick<MonitorSpec, "model" | "thinking"> = {}) {
	return store.monitors.addMonitor({
		name,
		trigger: { kind: "cron", schedule, timezone: "UTC" },
		instruction: "x",
		overlap: "queue",
		enabled: true,
		...pins,
	});
}

const briefMonitorOrigin = () => monitorOrigin(addMonitor("brief", "0 9 * * *").id);

/** Records `settings` (a model or thinking level chosen in chat) on `origin`'s epoch-1 row. */
function chooseSettings(origin: string, settings: Parameters<Store["setOriginSettings"]>[1]): void {
	store.ensureOrigin(origin, sessionDirFor(join(dir, "sessions"), origin, 1));
	store.setOriginSettings(origin, settings);
}

function recordedAnswers(): string[][] {
	const answered: string[][] = [];
	const recordAnswer = store.recordAnswer.bind(store);
	store.recordAnswer = (input) => {
		answered.push([...input.parts]);
		return recordAnswer(input);
	};
	return answered;
}

describe("mailbox: prompt vs steer", () => {
	/** `row` is parked as uncertain for `reason`. */
	const expectUncertain = (row: InboundRecord, reason: string) =>
		expect(store.getInbound(row.platformMessageId)).toMatchObject({ state: "uncertain", uncertainReason: reason });

	test("idle -> prompt once; answer + delivery recorded; entry_cursor is the leaf read right before the prompt", async () => {
		const mailbox = router.mailbox(ORIGIN);
		const first = msg("hello");
		await router.route(first);
		const driver = drivers[0] as SteerFailingDriver;
		expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toEqual([P("hello")]);
		const row = store.getInbound(first.platformMessageId);
		expect(row?.state).toBe("dispatched");
		// Fresh fake session holds e1,e2 (seed); the prompt appends e3, so the cursor taken before it is e2.
		expect(row?.entryCursor).toBe("e2");
		expect(row?.opRef).toBe("fake_req_1");
		await mailbox.sweepIdle();
		expect(store.getInbound(first.platformMessageId)?.state).toBe("answered");
		const deliveries = store.listDeliveries({ originKey: ORIGIN });
		expect(deliveries.map((d) => [d.body, d.threadRef])).toEqual([[`ECHO ${turn("hello")}`, first.threadRef]]);
	});

	test("busy -> steer once (never prompt); same op_ref and cursor read right before the steer", async () => {
		const { mailbox, driver, rows } = await routeHeld("first", "second");
		const [a, b] = rows;
		expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toEqual([P("first")]);
		expect(driver.calls.filter((c) => c.startsWith("steer:"))).toEqual([S("second")]);
		const rowA = store.getInbound(a.platformMessageId);
		const rowB = store.getInbound(b.platformMessageId);
		expect(rowB?.state).toBe("dispatched");
		expect(rowB?.opRef).toBe(rowA?.opRef ?? "missing");
		expect(rowA?.entryCursor).toBe("e2");
		expect(rowB?.entryCursor).toBe("e3"); // after the first prompt's user entry
		await untilFinal(mailbox, driver, () => driver.release());
		expect(store.getInbound(a.platformMessageId)?.state).toBe("answered");
		expect(store.getInbound(b.platformMessageId)?.state).toBe("answered");
		const deliveries = store.listDeliveries({ originKey: ORIGIN });
		expect(deliveries.filter((d) => d.threadRef === a.threadRef).map((d) => d.body)).toEqual([
			`ECHO ${turn("first")} | ${S("second").slice("steer:".length)}`,
		]);
		// `second` came from its own thread: it gets the steered-thread pointer, not the answer.
		expect(deliveries.filter((d) => d.threadRef === b.threadRef)).toHaveLength(1);
	});

	test("a cursor read that fails before the steer leaves the row pending and sends it as the next turn", async () => {
		failLeafIds = 1;
		const { mailbox, driver, rows } = await routeHeld("first", "second");
		const [a, b] = rows;
		expect(store.getInbound(b.platformMessageId)?.state).toBe("pending");
		await untilFinal(mailbox, driver, () => driver.release());
		expect(store.getInbound(a.platformMessageId)?.state).toBe("answered");
		expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toEqual([P("first"), P("second")]);
		expect(store.getInbound(b.platformMessageId)?.state).toBe("dispatched");
		await untilFinal(mailbox, driver, () => driver.release());
		expect(store.getInbound(b.platformMessageId)?.state).toBe("answered");
		expect(delivered()).toEqual([`ECHO ${turn("first")}`, `ECHO ${turn("second")}`]);
		expect(driver.calls).not.toContain("newSession");
		expect(drivers).toHaveLength(1);
	});

	test("a cursor read that fails before the turn starts is retried once on a new child", async () => {
		failLeafIdsPrePrompt = 1;
		const mailbox = router.mailbox(ORIGIN);
		const first = msg("hello");
		await router.route(first);
		expect(drivers).toHaveLength(2);
		const [refusing, fresh] = drivers as SteerFailingDriver[];
		expect(refusing?.calls.filter((c) => c.startsWith("prompt:"))).toEqual([]);
		expect(fresh?.calls.filter((c) => c.startsWith("prompt:"))).toEqual([P("hello")]);
		expect(logLines.filter((line) => line.includes("dispatch_failed"))).toHaveLength(0);
		expect(logLines.some((line) => line.includes("open_turn_cursor_failed"))).toBe(true);
		await mailbox.sweepIdle();
		expect(store.getInbound(first.platformMessageId)?.state).toBe("answered");
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual([`ECHO ${turn("hello")}`]);
	});

	test("a steer that throws parks the row as uncertain: never prompted again, the rows behind it still go out", async () => {
		failSteers = 1;
		const { mailbox, driver, rows } = await routeHeld("first", "second", "third");
		const [a, b, c] = rows;
		expectUncertain(b, "steer_threw");
		expect(store.getInbound(c.platformMessageId)?.state).toBe("dispatched");
		await untilFinal(mailbox, driver, () => driver.release());
		await mailbox.sweepIdle();
		expect(driver.calls.filter((call) => call.startsWith("prompt:"))).toEqual([P("first")]);
		expect(store.getInbound(b.platformMessageId)?.state).toBe("uncertain");
		expect(store.getInbound(a.platformMessageId)?.state).toBe("answered");
		expect(logLines.some((line) => line.includes("inbound_uncertain") && line.includes("steer_threw"))).toBe(true);
		// Neither a drain nor the startup resume touches it.
		await mailbox.resumePending();
		expect(driver.calls.filter((call) => call.startsWith("prompt:"))).toEqual([P("first")]);
		expect(store.getInbound(b.platformMessageId)?.state).toBe("uncertain");
	});

	test("a failed ledger write after a delivered steer parks the row as uncertain, never re-sent", async () => {
		driverOptions = { holdTurns: true };
		const mailbox = router.mailbox(ORIGIN);
		const a = msg("first");
		const b = msg("second");
		await router.route(a);
		const markDispatched = store.markDispatched.bind(store);
		store.markDispatched = (id, input) => {
			if (id === b.platformMessageId) throw new Error("disk full");
			return markDispatched(id, input);
		};
		await router.route(b);
		const driver = drivers[0] as SteerFailingDriver;
		expect(driver.calls.filter((call) => call.startsWith("steer:"))).toEqual([S("second")]);
		expectUncertain(b, "dispatch_record_failed");
		await untilFinal(mailbox, driver, () => driver.release());
		expect(driver.calls.filter((call) => call.startsWith("steer:") || call.startsWith("prompt:"))).toEqual([
			P("first"),
			S("second"),
		]);
		expect(store.getInbound(b.platformMessageId)?.state).toBe("uncertain");
	});

	test("a failed ledger write after a started turn's prompt stops the child and parks the row: no untracked run, never re-sent", async () => {
		driverOptions = { holdTurns: true };
		const mailbox = router.mailbox(ORIGIN);
		const a = msg("first");
		const b = msg("second");
		const markDispatched = store.markDispatched.bind(store);
		store.markDispatched = (id, input) => {
			if (id === a.platformMessageId) throw new Error("disk full");
			return markDispatched(id, input);
		};
		await router.route(a);
		const first = drivers[0] as SteerFailingDriver;
		expect(first.calls.filter((call) => call.startsWith("prompt:"))).toEqual([P("first")]);
		expectUncertain(a, "dispatch_record_failed");
		// The child that took the prompt is stopped: nothing runs on after the turn went untracked.
		await expect(first.prompt("x")).rejects.toThrow("not started");
		await router.route(b);
		const second = drivers[1] as SteerFailingDriver;
		expect(second).toBeDefined();
		expect(second.calls.filter((call) => call.startsWith("prompt:"))).toEqual([P("second")]);
		expect(store.getInbound(a.platformMessageId)?.state).toBe("uncertain");
		await untilFinal(mailbox, second, () => second.release());
	});

	test("a ledger that fails both the dispatch write and the park write still stops the started child; the row stays sending until a resume parks it", async () => {
		driverOptions = { holdTurns: true };
		const a = msg("first");
		store.markDispatched = () => {
			throw new Error("disk full");
		};
		const markUncertain = store.markUncertain.bind(store);
		store.markUncertain = () => {
			throw new Error("disk full");
		};
		await router.route(a).catch(() => undefined);
		const first = drivers[0] as SteerFailingDriver;
		expect(first.calls.filter((call) => call.startsWith("prompt:"))).toEqual([P("first")]);
		await expect(first.prompt("x")).rejects.toThrow("not started");
		// The prompt may have reached the child: the write-ahead keeps the row out of every drain (never re-sent).
		expect(store.getInbound(a.platformMessageId)?.state).toBe("sending");
		store.markUncertain = markUncertain;
		await router.mailbox(ORIGIN).resumePending();
		expectUncertain(a, "send_interrupted");
		expect(first.calls.filter((call) => call.startsWith("prompt:"))).toEqual([P("first")]);
		expect(drivers).toHaveLength(1);
	});

	/** A held turn `long job`; `추가 지시` is dispatched into it and held at `gate` while that turn ends. */
	async function endTurnDuringSteer(gate: "leafGate" | "steerGate") {
		const { mailbox, driver, rows } = await routeHeld("long job");
		const held = Promise.withResolvers<void>();
		driver[gate] = held;
		const b = msg("추가 지시");
		const routed = router.route(b);
		await driver.gateEntered.promise;
		// The final arrives while the dispatch still awaits the call; its handler queues behind the dispatch.
		const finalSeen = nextFinal(driver);
		driver.release();
		await finalSeen;
		held.resolve();
		await routed;
		await mailbox.sweepIdle();
		return { mailbox, driver, a: rows[0], b };
	}

	test("the turn ending while a steer's leafId call is in flight: nothing was sent, the message runs as a new turn (#61)", async () => {
		const { mailbox, driver, a, b } = await endTurnDuringSteer("leafGate");
		expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toEqual([P("long job"), P("추가 지시")]);
		const rowA = store.getInbound(a.platformMessageId);
		const rowB = store.getInbound(b.platformMessageId);
		expect(rowB?.opRef).not.toBe(rowA?.opRef ?? "missing");
		await untilFinal(mailbox, driver, () => driver.release());
		expect(store.getInbound(b.platformMessageId)?.state).toBe("answered");
		const replies = store.listDeliveries({ originKey: ORIGIN }).filter((d) => d.threadRef === b.threadRef);
		expect(replies.map((d) => d.body)).toEqual([`ECHO ${turn("추가 지시")}`]);
	});
	test("the turn ending (final) while the steer is in flight: the row is uncertain and never prompted again", async () => {
		const { mailbox, b } = await endTurnDuringSteer("steerGate");
		expectUncertain(b, "turn_ended_after_steer");
		expect(drivers.flatMap((d) => d.calls).filter((c) => c === P("추가 지시"))).toEqual([]);
		await mailbox.resumePending();
		expect(drivers.flatMap((d) => d.calls).filter((c) => c === P("추가 지시"))).toEqual([]);
		expect(store.getInbound(b.platformMessageId)?.state).toBe("uncertain");
	});

	test("a duplicate platform message is prompted once", async () => {
		const mailbox = router.mailbox(ORIGIN);
		const a = msg("once");
		await router.route(a);
		await router.route(a);
		await mailbox.sweepIdle();
		expect((drivers[0] as SteerFailingDriver).calls.filter((c) => c.startsWith("prompt:"))).toHaveLength(1);
		expect(store.listInbound({ originKey: ORIGIN })).toHaveLength(1);
		expect(store.listDeliveries({ originKey: ORIGIN })).toHaveLength(1);
	});
});

describe("mailbox: /new, /status, failures", () => {
	/** The store's next `method` call throws like a failed ledger write; later calls go through. */
	function failNextWrite<K extends "recordAnswer" | "recordTurnFailure">(method: K): { threw: boolean } {
		const real = store[method].bind(store) as (...args: Parameters<Store[K]>) => unknown;
		const write = { threw: false };
		store[method] = ((...args: Parameters<Store[K]>) => {
			if (write.threw) return real(...args);
			write.threw = true;
			throw new Error("ledger write failed");
		}) as Store[K];
		return write;
	}

	test("/new discards pending rows and drops the old epoch's output", async () => {
		driverOptions = { holdTurns: true };
		failLeafIds = 1;
		await router.route(msg("old turn"));
		const pending = msg("never reached the turn");
		await router.route(pending);
		const old = drivers[0] as SteerFailingDriver;
		expect(store.getInbound(pending.platformMessageId)?.state).toBe("pending");
		await routeSettled("/new-jabbu"); // lets any (ignored) aborted final settle
		expect(old.calls).toContain("abort");
		// The child is stopped right after the abort: a `newSession` on it would do nothing.
		expect(old.calls).not.toContain("newSession");
		expect(store.getInbound(pending.platformMessageId)?.state).toBe("discarded");
		expect(store.listInbound({ originKey: ORIGIN, state: "dispatched" })).toHaveLength(0);
		expect(store.listInbound({ originKey: ORIGIN, state: "answered" })).toHaveLength(0);
		const origin = store.getOrigin(ORIGIN);
		expect(origin?.epoch).toBe(2);
		expect(origin?.sessionDir).toBe(sessionDirFor(join(dir, "sessions"), ORIGIN, 2));
		// Only the /new acknowledgement may be delivered; nothing of the old turn.
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual(["🆕 새 대화를 시작했습니다."]);
		// Next message opens a fresh driver on the new epoch's directory.
		await router.route(msg("fresh"));
		expect(drivers).toHaveLength(2);
		expect(drivers[1]?.calls).toEqual(["openSession", P("fresh")]);
	});

	test("/new on a child whose abort throws still answers, leaves no pending row and charges the cut turn", async () => {
		driverOptions = { holdTurns: true, sessionFile: join(dir, "gone", "session.jsonl") };
		await router.route(msg("stuck turn"));
		const old = drivers[0] as SteerFailingDriver;
		old.emitTestEvent({
			type: "message_end",
			message: { role: "assistant", content: [], usage: { input: 1, output: 1, cost: { total: 1.25 } } },
		});
		old.failAbort = true;
		await routeSettled("/new-jabbu");
		expect(old.calls).toContain("abort-rejected");
		expect(delivered()).toEqual(["🆕 새 대화를 시작했습니다."]);
		expect(store.listInbound({ originKey: ORIGIN, state: "pending" })).toHaveLength(0);
		expect(store.getOrigin(ORIGIN)?.epoch).toBe(2);
		expect(store.dailyCost(localDay(clock.now(), "Asia/Seoul"), ORIGIN)).toBeCloseTo(1.25, 6);
	});

	test("/status-jabbu is response-only: provider text becomes a delivery, omp is never touched", async () => {
		const command = msg("/status-jabbu");
		await router.route(command);
		expect(statusCalls).toEqual([ORIGIN]);
		expect(drivers).toHaveLength(0);
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => [d.body, d.threadRef])).toEqual([
			["status: ok", command.threadRef],
		]);
		expect(store.getInbound(command.platformMessageId)?.state).toBe("answered");
	});

	test("omp exiting mid-turn -> failed_notified, one failure delivery, prompt never resent", async () => {
		const { mailbox, driver, rows } = await routeHeld("long job", "extra");
		const [a, b] = rows;
		driver.crash(137);
		await mailbox.sweepIdle();
		expect(store.getInbound(a.platformMessageId)?.state).toBe("failed_notified");
		expect(store.getInbound(b.platformMessageId)?.state).toBe("failed_notified");
		expect(threadBodies(a.threadRef)).toEqual(["[turn failed] omp_exited code=137 — 다시 보내 주세요"]);
		expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toHaveLength(1);
		expect(drivers).toHaveLength(1);
		expect(mailbox.state.driverRunning).toBe(false);
	});

	test("a turn that dies after running tools says what it had already done", async () => {
		driverOptions = {
			holdTurns: true,
			events: [
				{ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "bun test" } },
				{ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", isError: false },
			],
		};
		const mailbox = router.mailbox(ORIGIN);
		const row = msg("긴 작업");
		await router.route(row);
		const driver = drivers[0] as SteerFailingDriver;
		// The fake reports the tool after the prompt round trip: fail on that event, so the turn had already run it.
		driver.onEvent((event) => {
			if (event.type === "tool_execution_start") driver.failTurn("EPROTO: The TLS handshake failed");
		});
		await untilFinal(mailbox, driver, () => {});
		const body = delivered().join("\n");
		expect(body).toStartWith("[turn failed] EPROTO: The TLS handshake failed");
		expect(body).toContain("지금까지 도구 1회");
		expect(body).toContain("bash");
		expect(body).not.toContain("(실행 중 중단·결과 불명)");
	});

	test("a turn that dies mid-tool marks the running tool as interrupted unknown", async () => {
		driverOptions = {
			holdTurns: true,
			events: [{ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "deploy.sh" } }],
		};
		const mailbox = router.mailbox(ORIGIN);
		const row = msg("긴 작업");
		await router.route(row);
		const driver = drivers[0] as SteerFailingDriver;
		driver.onEvent((event) => {
			if (event.type === "tool_execution_start") driver.failTurn("EPROTO: The TLS handshake failed");
		});
		await untilFinal(mailbox, driver, () => {});
		const body = delivered().join("\n");
		expect(body).toStartWith("[turn failed] EPROTO: The TLS handshake failed");
		expect(body).toContain("지금까지 도구 1회");
		expect(body).toContain("bash");
		expect(body).toContain("(실행 중 중단·결과 불명)");
	});

	test("noticeWithProgress distinguishes running, ok, error, and parallel running tools", () => {
		const base = "[turn failed] boom";
		const turnOf = (
			tools: number,
			recentTools: Parameters<typeof noticeWithProgress>[1]["progress"]["recentTools"],
		) => ({
			peer: undefined,
			progress: { tools, steers: 0, retries: 0, recentTools },
		});
		const running = noticeWithProgress(base, turnOf(1, [{ text: "bash `bun test`", state: "running", startedAt: 1 }]));
		expect(running).toContain("마지막: bash `bun test` (실행 중 중단·결과 불명)");

		const ok = noticeWithProgress(
			base,
			turnOf(1, [{ text: "bash `bun test`", state: "ok", startedAt: 1, endedAt: 2 }]),
		);
		expect(ok).toContain("마지막: bash `bun test`");
		expect(ok).not.toContain("(실행 중 중단·결과 불명)");
		expect(ok).not.toContain("(실패)");

		const failed = noticeWithProgress(
			base,
			turnOf(1, [{ text: "bash `bun test`", state: "error", startedAt: 1, endedAt: 2 }]),
		);
		expect(failed).toContain("마지막: bash `bun test` (실패)");
		expect(failed).not.toContain("(실행 중 중단·결과 불명)");

		const parallelMixed = noticeWithProgress(
			base,
			turnOf(2, [
				{ text: "bash `deploy.sh`", state: "running", startedAt: 1 },
				{ text: "read `a.ts`", state: "ok", startedAt: 2, endedAt: 3 },
			]),
		);
		expect(parallelMixed).toContain("마지막: read `a.ts`");
		expect(parallelMixed).toContain("실행 중 중단 1건(결과 불명)");

		const parallelBothRunning = noticeWithProgress(
			base,
			turnOf(2, [
				{ text: "bash `deploy.sh`", state: "running", startedAt: 1 },
				{ text: "bash `migrate.sh`", state: "running", startedAt: 2 },
			]),
		);
		expect(parallelBothRunning).toContain("마지막: bash `migrate.sh` (실행 중 중단·결과 불명) · 외 실행 중 중단 1건");
	});

	test("a recordAnswer failure at turn end still drains the queued followup", async () => {
		const { mailbox, driver, rows } = await routeHeld("first", "!followup second");
		const [first, second] = rows;
		expect(store.getInbound(second.platformMessageId)?.state).toBe("pending");
		const write = failNextWrite("recordAnswer");
		await untilFinal(mailbox, driver, () => driver.release());
		expect(write.threw).toBe(true);
		expect(logLines.some((line) => line.includes("event=final_failed"))).toBe(true);
		// The answer is lost (the write failed), but the drain still ran: the followup went out as a new turn.
		expect(store.getInbound(first.platformMessageId)?.state).toBe("dispatched");
		expect(store.getInbound(second.platformMessageId)?.state).toBe("dispatched");
		expect(driver.calls.filter((call) => call.startsWith("prompt:"))).toEqual([P("first"), P("second")]);
	});

	test("a recordTurnFailure failure on child exit still drains the queued followup", async () => {
		const { mailbox, driver, rows } = await routeHeld("first", "!followup second");
		const [first, second] = rows;
		expect(store.getInbound(second.platformMessageId)?.state).toBe("pending");
		const write = failNextWrite("recordTurnFailure");
		driver.crash(137);
		await mailbox.sweepIdle();
		expect(write.threw).toBe(true);
		expect(logLines.some((line) => line.includes("event=exit_failed"))).toBe(true);
		// The failure notice is lost (the write failed), but the drain still ran on a fresh driver.
		expect(store.getInbound(first.platformMessageId)?.state).toBe("dispatched");
		expect(store.getInbound(second.platformMessageId)?.state).toBe("dispatched");
		expect(drivers).toHaveLength(2);
		expect(drivers[1]?.calls).toContain(P("second"));
	});

	test("a driver that cannot start yields a [turn failed] notice and the actor survives", async () => {
		driverOptions = { startError: new OmpDriverError("omp_executable_missing", "no omp") };
		const a = msg("hi");
		await router.route(a);
		expect(store.getInbound(a.platformMessageId)?.state).toBe("failed_notified");
		expect(delivered()).toEqual(["[turn failed] omp_executable_missing — 다시 보내 주세요"]);
		driverOptions = {};
		await router.route(msg("again"));
		expect(drivers.at(-1)?.calls).toContain(P("again"));
	});

	test("omp without any model (no login, no API key) tells the owner to run omp login instead of just resending", async () => {
		driverOptions = {
			startError: new OmpDriverError(
				"not_started",
				"Agent process exited with code 1. Stderr: No default model selected. Use /login, set an API key environment variable, or select a local model",
			),
		};
		const a = msg("hi");
		await router.route(a);
		expect(store.getInbound(a.platformMessageId)?.state).toBe("failed_notified");
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual([NO_MODEL_NOTICE]);
		expect(NO_MODEL_NOTICE).toStartWith("[turn failed] omp_no_model");
		const command = msg("!model");
		await router.route(command);
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual([NO_MODEL_NOTICE, NO_MODEL_NOTICE]);
	});
});

describe("mailbox: queue drop", () => {
	test("a steer-blocked plain message (끼워넣기 대기) is dropped without touching the running turn", async () => {
		failLeafIds = 1;
		const { mailbox, driver, rows } = await routeHeld("first", "끼워넣기 거부된 메시지");
		const [, blocked] = rows;
		expect(store.getInbound(blocked.platformMessageId)?.state).toBe("pending");

		const command = msg("!queue drop 1");
		await router.route(command);
		const dropped = store.getInbound(blocked.platformMessageId);
		expect(dropped?.state).toBe("discarded");
		expect(dropped?.opRef).toBe(`queue:${command.platformMessageId}`);
		expect(delivered()).toEqual([`🚫 대기 1번을 취소했습니다: [끼워넣기 대기] ${blocked.text}`]);
		expect(logLines.some((line) => line.includes("queue_dropped"))).toBe(true);

		await untilFinal(mailbox, driver, () => driver.release());
		// The queue behind the dropped row is empty: no second turn is started.
		expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toEqual([P("first")]);
		expect(store.getInbound(blocked.platformMessageId)?.state).toBe("discarded");
	});
});

describe("mailbox: read-only commands survive a wedged child (r52 F3)", () => {
	/**
	 * Routes `command` while a held turn's child is wedged (every `state()` read times out), hands `check` the bodies
	 * of every delivery in the origin, asserts none is a `[turn failed]` notice hiding behind the reply, then lets
	 * the turn finish.
	 */
	async function onWedgedChild(command: string, check: (bodies: string[]) => void): Promise<void> {
		const { mailbox, driver } = await routeHeld("first");
		driver.failState = true;
		await router.route(msg(command));
		check(delivered());
		expect(delivered().some((body) => body.includes("[turn failed]"))).toBe(false);
		driver.failState = false;
		await untilFinal(mailbox, driver, () => driver.release());
	}

	test("/queue-jabbu lists the queue without the omp count instead of failing the turn", async () => {
		await onWedgedChild("/queue-jabbu", (bodies) => {
			expect(bodies.some((body) => body.startsWith("▶ 진행 중"))).toBe(true);
			expect(bodies.some((body) => body.includes("omp 안에서 처리 대기 중"))).toBe(false);
		});
	});

	test("bare /model-jabbu lists models with the current one unknown", async () => {
		await onWedgedChild("/model-jabbu", (bodies) => {
			expect(bodies.some((body) => body.startsWith("현재 모델: (알 수 없음)"))).toBe(true);
			expect(bodies.some((body) => body.includes(" ◀"))).toBe(false);
		});
	});

	test("bare /resume-jabbu lists sessions with no current mark", async () => {
		await onWedgedChild("/resume-jabbu", (bodies) => expect(bodies).toContain("저장된 세션이 없습니다."));
	});
});

describe("mailbox: !stop stops the turn and keeps the session", () => {
	const bodies = () => store.listDeliveries({ originKey: ORIGIN }).map((d) => [d.opRef, d.body]);

	test("a running turn: one queue-clearing abort, one ⏹ answer, no failure, the child stopped, next message is a new turn of the same epoch on a new child", async () => {
		escalateAfter = 1;
		const { mailbox, driver, rows } = await routeHeld("long job");
		const [job] = rows;
		const stop = await routeSettled("!stop"); // the fake's own aborted final is ignored behind it
		expect(driver.calls.filter((c) => c.startsWith("abort"))).toEqual(["abortAndClearQueue"]);
		expect(bodies()).toEqual([[`stop:${stop.platformMessageId}`, OWNER_STOPPED_TEXT]]);
		expect(store.getInbound(job.platformMessageId)?.state).toBe("discarded");
		expect(escalations).toEqual([]);
		expect(mailbox.state).toMatchObject({ driverRunning: false, busy: false });
		expect(store.getOrigin(ORIGIN)?.epoch).toBe(1);

		const next = msg("다음 일");
		await router.route(next);
		expect(drivers).toHaveLength(2);
		const fresh = drivers[1] as SteerFailingDriver;
		await untilFinal(mailbox, fresh, () => fresh.release());
		expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toEqual([P("long job")]);
		expect(fresh.calls.filter((c) => c.startsWith("prompt:"))).toEqual([P("다음 일")]);
		expect(store.getOrigin(ORIGIN)?.epoch).toBe(1);
		expect(store.getInbound(next.platformMessageId)?.state).toBe("answered");
	});

	test("three !stop in a row never escalate (escalateAfter 1)", async () => {
		driverOptions = { holdTurns: true };
		escalateAfter = 1;
		for (const n of [1, 2, 3]) {
			await router.route(msg(`job ${n}`));
			await routeSettled("!stop");
		}
		expect(drivers.map((driver) => driver.calls.filter((c) => c.startsWith("abort")).length)).toEqual([1, 1, 1]);
		expect(escalations).toEqual([]);
		expect(delivered()).toEqual([OWNER_STOPPED_TEXT, OWNER_STOPPED_TEXT, OWNER_STOPPED_TEXT]);
	});

	test("a turn with a steered owner message stops the same way and the steered text never runs again", async () => {
		const { mailbox, driver, rows } = await routeHeld("first", "끼워 넣은 글");
		const [first, steered] = rows;
		expect(driver.calls).toContain(S(steered.text));
		const stop = await routeSettled("!stop");
		for (const row of [first, steered]) {
			expect(store.getInbound(row.platformMessageId)).toMatchObject({
				state: "discarded",
				opRef: `stop:${stop.platformMessageId}`,
			});
		}
		expect(bodies()).toEqual([[`stop:${stop.platformMessageId}`, OWNER_STOPPED_TEXT]]);
		await router.route(msg("third"));
		const fresh = drivers[1] as SteerFailingDriver;
		await untilFinal(mailbox, fresh, () => fresh.release());
		expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toEqual([P("first")]);
		expect(fresh.calls.filter((c) => c.startsWith("prompt:"))).toEqual([P("third")]);
		expect(delivered()).toEqual([OWNER_STOPPED_TEXT, `ECHO ${turn("third")}`]);
	});

	test("rows waiting before !stop (a steer-blocked message, a !followup) are cancelled and the drain opens no turn", async () => {
		failLeafIds = 2; // the !followup's drain tries the blocked row once more
		const { mailbox, driver, rows } = await routeHeld("first", "끼워넣기 거부된 메시지", "!followup 끝나고 할 일");
		const [first, blocked, followup] = rows;
		expect(store.listInbound({ originKey: ORIGIN, state: "pending" })).toHaveLength(2);
		const stop = await routeSettled("!stop");
		const opRef = `stop:${stop.platformMessageId}`;
		for (const row of [blocked, followup]) {
			expect(store.getInbound(row.platformMessageId)).toMatchObject({ state: "discarded", opRef });
		}
		expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toEqual([P("first")]);
		expect(mailbox.state.busy).toBe(false);
		expect(bodies()).toEqual([[opRef, `${OWNER_STOPPED_TEXT} 대기 2개를 취소했습니다.`]]);
		// The command's delivery finishes these threads as 🚫 취소됨 (the daemon passes them as cancelThreadRefs).
		expect(store.discardedThreadsOfOp(ORIGIN, opRef)).toEqual(
			[first.threadRef, blocked.threadRef, followup.threadRef].sort(),
		);

		const after = msg("after");
		await router.route(after);
		const fresh = drivers[1] as SteerFailingDriver;
		expect(fresh.calls.filter((c) => c.startsWith("prompt:"))).toEqual([P("after")]);
		await untilFinal(mailbox, fresh, () => fresh.release());
		expect(store.getInbound(after.platformMessageId)?.state).toBe("answered");
	});

	/** Rebuilds the router so that each row was sent at the given time. */
	const sentAt = (...times: Array<[{ platformMessageId: string }, number]>) => {
		sentTimes = new Map(times.map(([row, at]) => [row.platformMessageId, at]));
		router = buildRouter();
	};

	describe("a stop read late acts only on what was sent before it", () => {
		beforeEach(() => {
			driverOptions = { holdTurns: true };
		});

		/** `job` starts a held turn and the late `stop` is stale: no abort, the stale reply, the turn runs on and answers. */
		async function staleStopKeepsTurn(job: InboundRecord, stop: InboundRecord): Promise<void> {
			const mailbox = router.mailbox(ORIGIN);
			await router.route(job);
			const driver = drivers[0] as SteerFailingDriver;
			await router.route(stop);
			expect(driver.calls.filter((c) => c.startsWith("abort"))).toEqual([]);
			expect(bodies()).toEqual([[`stop:${stop.platformMessageId}`, STALE_STOP_TEXT]]);
			expect(store.getInbound(job.platformMessageId)?.state).toBe("dispatched");
			await untilFinal(mailbox, driver, () => driver.release());
			expect(store.getInbound(job.platformMessageId)?.state).toBe("answered");
		}

		test("a turn started by a message sent after the stop keeps running and answers", async () => {
			const job = msg("job");
			const stop = msg("!stop");
			sentAt([stop, 100], [job, 200]);
			await staleStopKeepsTurn(job, stop);
			expect(delivered()).toContain(`ECHO ${turn("job")}`);
		});

		test("r68 F3: 같은 밀리초에 온 작업은 스노우플레이크로 stop 이후로 본다", async () => {
			// 하위 22비트만 다른 두 스노우플레이크는 잘린 ms가 같다.
			const stopFlake = 1190000000000000000n;
			const job = msg("job", { platformMessageId: `${CH_ID}:${stopFlake + 1n}` });
			const stop = msg("!stop", { platformMessageId: `${CH_ID}:${stopFlake}` });
			const at = Number((stopFlake >> 22n) + 1_420_070_400_000n);
			sentAt([stop, at], [job, at]);
			await staleStopKeepsTurn(job, stop);
			expect(delivered()).toContain(`ECHO ${turn("job")}`);
		});

		test("the root row decides: an older steered row does not make the stop apply", async () => {
			const root = msg("root");
			const older = msg("older steer");
			const stop = msg("!stop");
			sentAt([older, 50], [stop, 100], [root, 200]);
			await router.route(root);
			await router.route(older);
			const driver = drivers[0] as SteerFailingDriver;
			expect(driver.calls).toContain(S(older.text));
			await router.route(stop);
			expect(driver.calls.filter((c) => c.startsWith("abort"))).toEqual([]);
			expect(bodies()).toEqual([[`stop:${stop.platformMessageId}`, STALE_STOP_TEXT]]);
		});

		test("a stop sent after the root still stops the turn", async () => {
			const job = msg("job");
			const stop = msg("!stop");
			sentAt([job, 100], [stop, 200]);
			await router.route(job);
			const driver = drivers[0] as SteerFailingDriver;
			await router.route(stop);
			expect(driver.calls.filter((c) => c.startsWith("abort"))).toEqual(["abortAndClearQueue"]);
			expect(bodies()).toEqual([[`stop:${stop.platformMessageId}`, OWNER_STOPPED_TEXT]]);
		});

		test("only waiting rows sent before the stop are cancelled; later ones stay waiting", async () => {
			failLeafIds = 2;
			const first = msg("first");
			const before = msg("before the stop");
			const after = msg("!followup after the stop");
			const stop = msg("!stop");
			sentAt([first, 10], [before, 20], [stop, 100], [after, 150]);
			await router.route(first);
			await router.route(before);
			await router.route(after);
			await router.route(stop);
			const opRef = `stop:${stop.platformMessageId}`;
			expect(store.getInbound(before.platformMessageId)).toMatchObject({ state: "discarded", opRef });
			expect(store.getInbound(after.platformMessageId)?.state).not.toBe("discarded");
		});

		test("r66 F2: a post-stop handoff survives the stop like any other post-stop steer", async () => {
			// Behavioural pin only: the router here gets send times from the injected map. The `#handoff`
			// parsing itself is pinned in test/discord-backfill.test.ts (`discordSentAt`).
			failLeafIds = 2;
			const first = msg("first");
			const handoff = msg("follow-up handed to a thread", {
				platformMessageId: `${DM_ID}:100000000000000001#handoff`,
				threadRef: `${DM_ID}:100000000000000001#handoff`,
			});
			const stop = msg("!stop");
			sentAt([first, 10], [stop, 100], [handoff, 150]);
			await router.route(first);
			await router.route(handoff);
			await router.route(stop);
			expect(store.getInbound(handoff.platformMessageId)?.state).not.toBe("discarded");
		});

		test("a stale stop with a root sent after it still cancels earlier waiting rows, one reply carries both notes", async () => {
			failLeafIds = 2;
			const stop = msg("!stop");
			const root = msg("root");
			const waiting = msg("waiting early");
			sentAt([stop, 100], [root, 200], [waiting, 20]);
			await router.route(root);
			await router.route(waiting);
			const driver = drivers[0] as SteerFailingDriver;
			await router.route(stop);
			expect(driver.calls.filter((c) => c.startsWith("abort"))).toEqual([]);
			expect(store.getInbound(waiting.platformMessageId)?.state).toBe("discarded");
			expect(bodies()).toEqual([[`stop:${stop.platformMessageId}`, `${STALE_STOP_TEXT} 대기 1개를 취소했습니다.`]]);
		});

		test("r63 F1: a web turn ingested after the stop was sent survives a late-read stop", async () => {
			// The web row carries no send time; its ingest time is the clock at route time (1_000_000).
			const job = msg("job", { platformMessageId: "w_0123456789abcdef:1" });
			const stop = msg("!stop");
			sentAt([stop, 999_900]);
			await staleStopKeepsTurn(job, stop);
		});

		test("r63 F1: a stop sent after a web row was ingested still stops its turn", async () => {
			const job = msg("job", { platformMessageId: "w_0123456789abcdef:1" });
			const stop = msg("!stop");
			sentAt([stop, 1_000_100]);
			const mailbox = router.mailbox(ORIGIN);
			await router.route(job);
			const driver = drivers[0] as SteerFailingDriver;
			await router.route(stop);
			expect(driver.calls.filter((c) => c.startsWith("abort"))).toEqual(["abortAndClearQueue"]);
			expect(bodies()).toEqual([[`stop:${stop.platformMessageId}`, OWNER_STOPPED_TEXT]]);
			await mailbox.sweepIdle();
		});

		test("r62 F3: a row sent before the stop but recorded after it is cancelled", async () => {
			const stop = msg("!stop");
			const early = msg("early attachment message");
			const trigger = msg("trigger");
			sentAt([early, 10], [stop, 100], [trigger, 150]);
			// A restart drain holds both rows pending: the stop was recorded first, the early row second
			// (the attachment download finished after the stop arrived), and the stop runs only when the drain ends.
			router.draining = true;
			await router.route(stop);
			await router.route(early);
			router.draining = false;
			await router.route(trigger);
			const opRef = `stop:${stop.platformMessageId}`;
			expect(store.getInbound(early.platformMessageId)).toMatchObject({ state: "discarded", opRef });
			expect(store.getInbound(trigger.platformMessageId)?.state).not.toBe("discarded");
			expect(bodies()).toEqual([
				[`stop:${stop.platformMessageId}`, `${NOTHING_TO_STOP_TEXT} 대기 1개를 취소했습니다.`],
			]);
			const mailbox = router.mailbox(ORIGIN);
			// The discarded early row's dispatch ensures (then drops) a driver before its claim fails; the
			// trigger's turn runs on the last driver.
			const driver = drivers.at(-1) as SteerFailingDriver;
			await untilFinal(mailbox, driver, () => driver.release());
			expect(store.getInbound(trigger.platformMessageId)?.state).toBe("answered");
			expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toContain(`ECHO ${turn("trigger")}`);
		});

		test("r62 F4: a resumed (cut-) turn root is judged by its original send time", async () => {
			// Behavioural pin only: the router here gets send times from the injected map. The `cut-` parsing
			// itself is pinned in test/discord-backfill.test.ts (`discordSentAt`).
			const job = msg("job");
			job.platformMessageId = `cut-${job.platformMessageId}`; // a resumed turn's root keeps the cut- row id
			const stop = msg("!stop");
			sentAt([stop, 100], [job, 200]);
			await staleStopKeepsTurn(job, stop);
			expect(delivered()).toContain(`ECHO ${turn("job")}`);
		});

		test("r62 F5: a turn rooted at an edited row is judged by its edit time", async () => {
			// Behavioural pin only: the router here gets send times from the injected map. The `#edit:`
			// parsing itself is pinned in test/discord-backfill.test.ts (`discordSentAt`).
			const job = msg("job");
			job.platformMessageId = `${job.platformMessageId}#edit:2026-12-08T00:00:00.000000+00:00`;
			const stop = msg("!stop");
			sentAt([stop, 100], [job, Date.parse("2026-12-08T00:00:00.000000+00:00")]);
			await staleStopKeepsTurn(job, stop);
			expect(delivered()).toContain(`ECHO ${turn("job")}`);
		});
	});

	describe("a /new read late acts only on what was sent before it", () => {
		beforeEach(() => {
			driverOptions = { holdTurns: true };
		});
		const epochOf = () => store.getOrigin(ORIGIN)?.epoch;

		test("a turn started by a message sent after the /new keeps running, the /new row is consumed", async () => {
			const job = msg("job");
			const command = msg("/new-jabbu");
			sentAt([command, 100], [job, 200]);
			const mailbox = router.mailbox(ORIGIN);
			await router.route(job);
			const driver = drivers[0] as SteerFailingDriver;
			const epoch = epochOf();
			await router.route(command);
			expect(driver.calls.filter((c) => c.startsWith("abort"))).toEqual([]);
			expect(epochOf()).toBe(epoch);
			expect(store.getInbound(job.platformMessageId)?.state).toBe("dispatched");
			expect(store.getInbound(command.platformMessageId)?.state).toBe("discarded");
			expect(bodies()).toEqual([[`new:${command.platformMessageId}`, expect.stringContaining("그대로 둡니다")]]);
			await untilFinal(mailbox, driver, () => driver.release());
			expect(store.getInbound(job.platformMessageId)?.state).toBe("answered");
		});

		test("a /new sent after the turn still cuts it and opens a new epoch", async () => {
			const job = msg("job");
			const command = msg("/new-jabbu");
			sentAt([job, 100], [command, 200]);
			await router.route(job);
			const driver = drivers[0] as SteerFailingDriver;
			const epoch = epochOf() ?? 0;
			await router.route(command);
			expect(driver.calls.some((c) => c.startsWith("abort"))).toBe(true);
			expect(epochOf()).toBe(epoch + 1);
		});

		test("a row sent after the /new keeps waiting and runs in the new epoch; earlier waiting rows are dropped", async () => {
			failLeafIds = 2;
			const first = msg("first");
			const early = msg("!followup early");
			const late = msg("!followup late");
			const command = msg("/new-jabbu");
			sentAt([first, 10], [early, 20], [command, 100], [late, 150]);
			await router.route(first);
			await router.route(early);
			await router.route(late);
			const epoch = epochOf() ?? 0;
			await router.route(command);
			expect(epochOf()).toBe(epoch + 1);
			expect(store.getInbound(early.platformMessageId)?.state).toBe("discarded");
			expect(store.getInbound(command.platformMessageId)?.state).toBe("discarded");
			expect(store.getInbound(late.platformMessageId)?.state).not.toBe("discarded");
		});

		test("a row recorded while the abort is in flight stays pending in the new epoch and runs there", async () => {
			const first = msg("first");
			const command = msg("/new-jabbu");
			const late = msg("arrived during the abort");
			sentAt([first, 10], [command, 100], [late, 200]);
			await router.route(first);
			const old = drivers[0] as SteerFailingDriver;
			old.abortGate = Promise.withResolvers<void>();
			old.duringAbort = () => {
				store.recordInbound({
					originKey: ORIGIN,
					platformMessageId: late.platformMessageId,
					textRef: late.text,
					threadRef: late.threadRef,
					injected: false,
				});
			};
			const newing = router.route(command);
			await old.abortEntered.promise;
			old.abortGate.resolve();
			await newing;
			expect(epochOf()).toBe(2);
			expect(store.getInbound(late.platformMessageId)?.state).not.toBe("discarded");
			expect(drivers[1]?.calls.some((call) => call.startsWith("prompt:") && call.includes(late.text))).toBe(true);
		});

		test("web, lane and slash rows with no send time are judged by ingest time and kept; an earlier row is dropped", async () => {
			const first = msg("first");
			const early = msg("!followup early");
			const command = msg("/new-jabbu");
			sentAt([early, 20], [command, 500_000]);
			await router.route(first);
			await router.route(early);
			const unknownSendTime = [
				msg("!followup web", { platformMessageId: "w_0123456789abcdef:1" }),
				msg("!followup lane", { platformMessageId: "lane:work:steer:1" }),
				msg("!followup slash", { platformMessageId: "slash:300000000000000001:abcdef" }),
			];
			for (const row of unknownSendTime) await router.route(row);
			await router.route(command);
			expect(epochOf()).toBe(2);
			expect(store.getInbound(early.platformMessageId)?.state).toBe("discarded");
			for (const row of unknownSendTime) expect(store.getInbound(row.platformMessageId)?.state).not.toBe("discarded");
		});
	});

	test("an abort that throws: the child is stopped without another state() call, the answer stays, the next message reopens the same session", async () => {
		driverOptions = { holdTurns: true, sessionFile: join(dir, "gone", "session.jsonl") };
		const mailbox = router.mailbox(ORIGIN);
		await router.route(msg("stuck turn"));
		const old = drivers[0] as SteerFailingDriver;
		old.emitTestEvent({
			type: "message_end",
			message: { role: "assistant", content: [], usage: { input: 1, output: 1, cost: { total: 1.25 } } },
		});
		// The file-cost refresh runs off the actor's chain and now caches the session file even without a
		// turn cap (r69 F1): let it finish before the snapshot, so the assertion below pins only the `!stop`
		// settlement making no further `state()` call.
		await mailbox.sweepIdle();
		old.failAbort = true;
		const sessionDir = store.getOrigin(ORIGIN)?.sessionDir;
		const statesBefore = old.stateCalls;
		await routeSettled("!stop");
		expect(old.calls).toContain("abortAndClearQueue-rejected");
		expect(old.stateCalls).toBe(statesBefore);
		expect(mailbox.state.driverRunning).toBe(false);
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual([OWNER_STOPPED_TEXT]);
		expect(store.dailyCost(localDay(clock.now(), "Asia/Seoul"), ORIGIN)).toBeCloseTo(1.25, 6);
		expect(escalations).toEqual([]);

		await router.route(msg("again"));
		expect(drivers).toHaveLength(2);
		expect(drivers[1]?.calls).toEqual(["openSession", P("again")]);
		expect(store.getOrigin(ORIGIN)).toMatchObject({ epoch: 1, sessionDir });
	});

	test("a driver without a queue-clearing abort: abort, then the child is stopped when omp still holds queued messages", async () => {
		const { mailbox, driver } = await routeHeld("job");
		Object.defineProperty(driver, "abortAndClearQueue", { value: undefined });
		driver.queued = 1;
		await routeSettled("!stop");
		expect(driver.calls.filter((c) => c.startsWith("abort"))).toEqual(["abort"]);
		expect(mailbox.state.driverRunning).toBe(false);
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual([OWNER_STOPPED_TEXT]);
	});

	test("no running turn: '멈출 작업이 없습니다.' and no abort", async () => {
		await router.route(msg("!stop"));
		expect(drivers).toHaveLength(0);
		await routeSettled("hello");
		await router.route(msg("/stop-jabbu"));
		const driver = drivers[0] as SteerFailingDriver;
		expect(driver.calls.filter((c) => c.startsWith("abort"))).toEqual([]);
		expect(delivered()).toEqual([NOTHING_TO_STOP_TEXT, `ECHO ${turn("hello")}`, NOTHING_TO_STOP_TEXT]);
	});
});

describe("mailbox: stale model self-heal", () => {
	test("a session restored with a removed model is switched to the config default and the turn still runs", async () => {
		driverOptions = { models: ["zai/glm-5.3-flash"], restoredModel: "exampleproxy/glm-5.3-flash" };
		defaultModel = "zai/glm-5.3-flash";
		router = buildRouter();
		const a = msg("hello");
		await router.route(a);
		const driver = drivers[0] as SteerFailingDriver;
		expect(driver.calls).toContain("setModel:zai/glm-5.3-flash");
		expect(logLines.some((line) => line.includes("model_stale_replaced"))).toBe(true);
		expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toEqual([P("hello")]);
		await router.mailbox(ORIGIN).sweepIdle();
		expect(store.getInbound(a.platformMessageId)?.state).toBe("answered");
	});

	test("a chat-chosen model that still exists wins over the default and heals silently", async () => {
		driverOptions = {
			models: ["anthropic/claude-opus-5-5", "zai/glm-5.3-flash"],
			restoredModel: "exampleproxy/glm-5.3-flash",
		};
		defaultModel = "zai/glm-5.3-flash";
		router = buildRouter();
		chooseSettings(ORIGIN, { model: "anthropic/claude-opus-5-5" });
		const a = msg("hello");
		await router.route(a);
		const driver = drivers[0] as SteerFailingDriver;
		// The origin override is applied by #applySettings and the heal then sees a valid model: no extra switch.
		expect(driver.calls.filter((c) => c.startsWith("setModel:"))).toEqual(["setModel:anthropic/claude-opus-5-5"]);
		expect(logLines.some((line) => line.includes("model_stale"))).toBe(false);
		expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toEqual([P("hello")]);
	});

	test("a chat-chosen model the provider removed is skipped and kept; the heal repairs the session and the chat holds", async () => {
		driverOptions = { models: ["zai/glm-5.3-flash"], restoredModel: "exampleproxy/glm-5.3-flash" };
		defaultModel = "zai/glm-5.3-flash";
		router = buildRouter();
		chooseSettings(ORIGIN, { model: "exampleproxy/glm-5.3-flash" });
		const a = msg("hello");
		await router.route(a);
		const driver = drivers[0] as SteerFailingDriver;
		// The removed chat choice is never re-applied (no doomed setModel per child open)...
		expect(logLines.some((line) => line.includes("model_apply_unavailable"))).toBe(true);
		expect(driver.calls.filter((c) => c.startsWith("setModel:"))).toEqual(["setModel:zai/glm-5.3-flash"]);
		// ...it stays in origin settings so it applies again once the model returns...
		expect(store.getOrigin(ORIGIN)?.model).toBe("exampleproxy/glm-5.3-flash");
		// ...and the session's stale active model is still healed to the config default.
		expect(logLines.some((line) => line.includes("model_stale_replaced"))).toBe(true);
		// The pinned model is not the one running: the chat holds its message (pending, nothing prompted) and asks once.
		expect(logLines.some((line) => line.includes("model_hold"))).toBe(true);
		expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toEqual([]);
		expect(store.getInbound(a.platformMessageId)?.state).toBe("pending");
		expect(store.getCursor(`model_hold:${ORIGIN}`)).toBe("exampleproxy/glm-5.3-flash|zai/glm-5.3-flash");
	});

	test("no valid fallback -> model_stale_no_fallback warn, never fatal", async () => {
		driverOptions = { models: ["zai/other"], restoredModel: "exampleproxy/glm-5.3-flash" };
		defaultModel = "zai/glm-5.3-flash"; // not in the driver's list either
		router = buildRouter();
		const a = msg("hello");
		await router.route(a);
		const driver = drivers[0] as SteerFailingDriver;
		expect(logLines.some((line) => line.includes("model_stale_no_fallback"))).toBe(true);
		expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toEqual([P("hello")]);
	});
});

describe("mailbox: session restore model heal (2026-10-27 사고)", () => {
	const backupsRoot = () => join(dir, "session-backups");

	/**
	 * A saved session whose last `model_change` names `model` (default: the removed Opus), then the router rebuilt
	 * with session backups on and the given fallback knobs: the session file and its text before any heal.
	 */
	function savedSession(knobs: { model?: string; defaultModel?: string; restoreListed?: readonly string[] } = {}) {
		const file = writeSavedSession(ORIGIN, knobs.model ?? "anthropic/claude-opus-5-5");
		defaultModel = knobs.defaultModel;
		restoreListed = knobs.restoreListed;
		sessionBackupsRoot = backupsRoot();
		router = buildRouter();
		return { file, before: readFileSync(file, "utf8") };
	}

	test("restore fails on the removed model -> the file's last model_change is healed and the same dispatch retries once", async () => {
		const { file } = savedSession({ defaultModel: "zai/glm-5.3", restoreListed: ["zai/glm-5.3"] });
		const a = msg("다시 가자");
		await router.route(a);
		// (a) the session file's last model_change now names the fallback; the older record is untouched.
		expect(lastModelChangeOf(file)).toBe("zai/glm-5.3");
		expect(readFileSync(file, "utf8")).toContain('"model":"exampleproxy/glm-5.3-flash"');
		expect(logLines.some((line) => line.includes("model_file_healed"))).toBe(true);
		// (b) the retried dispatch prompted in a fresh child and the turn ran.
		const retry = drivers[1] as RestoreFailingDriver;
		expect(drivers.length).toBe(2);
		expect(retry.calls.filter((c) => c.startsWith("prompt:"))).toEqual([P("다시 가자")]);
		expect(logLines.some((line) => line.includes("turn_start"))).toBe(true);
		expect(logLines.filter((line) => line.includes("dispatch_failed")).length).toBe(0);
		await router.mailbox(ORIGIN).sweepIdle();
		expect(store.getInbound(a.platformMessageId)?.state).toBe("answered");
	});

	test("the retry failing too (fallback also removed) runs the failure path exactly once", async () => {
		// Neither the dead model nor the fallback is listed.
		const { file } = savedSession({ defaultModel: "zai/glm-5.3", restoreListed: ["zai/other"] });
		const a = msg("다시 가자");
		await router.route(a);
		expect(logLines.filter((line) => line.includes("dispatch_failed")).length).toBe(1);
		expect(store.getInbound(a.platformMessageId)?.state).toBe("failed_notified");
		// The file was corrected and backed up exactly once — the retry's failure heals nothing new.
		expect(lastModelChangeOf(file)).toBe("zai/glm-5.3");
		const backups = readdirSync(join(backupsRoot(), encodeURIComponent(ORIGIN)));
		expect(backups).toHaveLength(1);
		expect(readFileSync(join(backupsRoot(), encodeURIComponent(ORIGIN), backups[0] ?? ""), "utf8")).toContain(
			'"model":"anthropic/claude-opus-5-5"',
		);
		expect(drivers).toHaveLength(2); // the failed child and the retry child
		expect(drivers.flatMap((driver) => driver.calls).filter((call) => call.startsWith("prompt:"))).toEqual([]);
	});

	describe("heal retry past the session-create hold", () => {
		const FALLBACK = "zai/glm-5.3";
		/** Two earlier consecutive restore failures: the next one reaches the hold limit. */
		const seedTwoFailures = () => {
			const log = createLogger({ sink: (line) => logLines.push(line), clock, redact });
			for (let i = 0; i < 2; i += 1)
				recordSessionCreateFailure(store, ORIGIN, "Could not restore model", clock.now(), log);
		};
		const healed = () => logLines.some((line) => line.includes("model_file_healed"));
		const bodies = () => store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body);

		test("the third restore failure is healed and the retry opens the session instead of hitting the hold", async () => {
			driverOptions = { models: [FALLBACK] };
			const { file } = savedSession({ defaultModel: FALLBACK, restoreListed: [FALLBACK] });
			seedTwoFailures();
			const row = msg("다시 가자");
			await router.route(row);
			expect(lastModelChangeOf(file)).toBe(FALLBACK);
			expect(healed()).toBe(true);
			expect(readSessionCreateBudget(store, ORIGIN)).toBeUndefined();
			expect(store.getInbound(row.platformMessageId)?.state).not.toBe("failed_notified");
			expect(drivers.at(-1)?.calls.some((call) => call.startsWith("prompt:") && call.includes("다시 가자"))).toBe(true);
		});

		test("a retry that fails again after the heal re-locks the budget at the hold limit", async () => {
			savedSession({ defaultModel: FALLBACK, restoreListed: [] });
			seedTwoFailures();
			const row = msg("계속 실패");
			await router.route(row);
			expect(drivers).toHaveLength(2);
			expect(readSessionCreateBudget(store, ORIGIN)).toMatchObject({ failures: 3, exhausted: true });
			expect(store.getInbound(row.platformMessageId)?.state).toBe("failed_notified");
		});

		test("!model heals the session once and retries its reply once", async () => {
			driverOptions = { models: [FALLBACK] };
			const { file } = savedSession({ defaultModel: FALLBACK, restoreListed: [FALLBACK] });
			await router.route(msg("!model"));
			expect(lastModelChangeOf(file)).toBe(FALLBACK);
			expect(healed()).toBe(true);
			expect(drivers).toHaveLength(2);
			expect(bodies().some((body) => body.includes("현재 모델"))).toBe(true);
		});

		test("!resume of the held conversation's own session lifts the hold and keeps the session", async () => {
			driverOptions = { models: [FALLBACK] };
			const { file } = savedSession({ defaultModel: FALLBACK, restoreListed: [FALLBACK] });
			seedTwoFailures();
			const log = createLogger({ sink: (line) => logLines.push(line), clock, redact });
			recordSessionCreateFailure(store, ORIGIN, "omp binary missing", clock.now(), log);
			const held = msg("막힌 글");
			await router.route(held);
			expect(drivers).toHaveLength(0);
			expect(store.getInbound(held.platformMessageId)?.state).toBe("failed_notified");

			await router.route(msg("!resume 5eed"));
			expect(readSessionCreateBudget(store, ORIGIN)).toBeUndefined();
			expect(store.getOrigin(ORIGIN)?.sessionFile).toBe(file);
			await router.route(msg("이어서"));
			const calls = drivers.at(-1)?.calls ?? [];
			expect(calls).toContain(`switchSession:${file}`);
			expect(calls.some((call) => call.startsWith("prompt:") && call.includes("이어서"))).toBe(true);
		});

		test("!resume heals the session once and retries its reply once", async () => {
			driverOptions = { models: [FALLBACK] };
			const { file } = savedSession({ defaultModel: FALLBACK, restoreListed: [FALLBACK] });
			await router.route(msg("!resume 5eed"));
			expect(lastModelChangeOf(file)).toBe(FALLBACK);
			expect(healed()).toBe(true);
			expect(bodies().some((body) => body.includes("이어갑니다"))).toBe(true);
		});
	});

	test("a non-model start failure never touches the session file", async () => {
		const { file, before } = savedSession();
		driverOptions = { startError: new OmpDriverError("omp_executable_missing", "no omp") };
		const a = msg("hi");
		await router.route(a);
		expect(store.getInbound(a.platformMessageId)?.state).toBe("failed_notified");
		expect(logLines.filter((line) => line.includes("dispatch_failed")).length).toBe(1);
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(existsSync(join(dir, "session-backups"))).toBe(false);
	});

	test("no fallback at all (no origin model, no defaultModel) -> file untouched, failure path as before", async () => {
		const { file, before } = savedSession({ restoreListed: ["zai/glm-5.3"] }); // a live model nothing points at
		const a = msg("다시 가자");
		await router.route(a);
		expect(logLines.filter((line) => line.includes("dispatch_failed")).length).toBe(1);
		expect(store.getInbound(a.platformMessageId)?.state).toBe("failed_notified");
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(existsSync(join(dir, "session-backups"))).toBe(false);
		expect(drivers).toHaveLength(1); // no retry child was spawned
	});

	test("the pre-heal original is backed up under a timestamp name and the session dir gains no new *.jsonl", async () => {
		const sessionDir = sessionDirFor(join(dir, "sessions"), ORIGIN, 1);
		const { before } = savedSession({ defaultModel: "zai/glm-5.3", restoreListed: ["zai/glm-5.3"] });
		await router.route(msg("다시 가자"));
		// The healed text replaced the original in place; no temp file or extra session is left behind.
		expect(readdirSync(sessionDir)).toEqual(["2026-10-27T09-00-00-000Z_5eed0000.jsonl"]);
		const backupDir = join(backupsRoot(), encodeURIComponent(ORIGIN));
		const backups = readdirSync(backupDir);
		expect(backups).toHaveLength(1);
		expect(/^\d{4}-\d{2}-\d{2}T\d{9}Z\.jsonl$/.test(backups[0] ?? "")).toBe(true); // <UTC timestamp>.jsonl
		expect(readFileSync(join(backupDir, backups[0] ?? ""), "utf8")).toBe(before); // the pristine original
	});

	test("the last model_change already naming the fallback -> no file change, no retry, failure path once", async () => {
		// Already the fallback model, which is not listed either: restore fails naming it.
		const { file, before } = savedSession({
			model: "zai/glm-5.3",
			defaultModel: "zai/glm-5.3",
			restoreListed: ["zai/other"],
		});
		const a = msg("다시 가자");
		await router.route(a);
		expect(logLines.filter((line) => line.includes("dispatch_failed")).length).toBe(1);
		expect(store.getInbound(a.platformMessageId)?.state).toBe("failed_notified");
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(existsSync(join(dir, "session-backups"))).toBe(false);
		expect(drivers).toHaveLength(1);
		expect(drivers.flatMap((driver) => driver.calls).filter((call) => call.startsWith("prompt:"))).toEqual([]);
	});

	test("a live driver's mid-turn model failure heals via setModel and never touches the session file", async () => {
		const { file, before } = savedSession({ defaultModel: "fake/beta" });
		const driver = await answeredFirstTurn();
		driver.stale = true; // the provider removed fake/alpha while the child was running
		await router.route(msg("failing one"));
		// The existing #healStaleModel path switched the live child; the session file stayed as it was.
		expect(driver.calls).toContain("setModel:fake/beta");
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(existsSync(join(dir, "session-backups"))).toBe(false);
		expect(drivers).toHaveLength(1);
	});
});

describe("mailbox: consecutive failure escalation (무인 신뢰성 루프)", () => {
	test("a model-sign failure re-heals the live driver at once: the next messages succeed, no escalation", async () => {
		defaultModel = "fake/beta";
		router = buildRouter();
		const driver = await answeredFirstTurn();
		expect(escalations).toHaveLength(0);

		driver.stale = true; // the provider removed fake/alpha while the child was running
		await router.route(msg("failing one"));
		// The message that met the failure is lost, but the heal no longer waits for the escalation threshold.
		expect(driver.calls).toContain("setModel:fake/beta");
		expect(escalations).toHaveLength(0);

		driver.stale = false; // the healed session answers the following messages without a restart
		for (const text of ["failing two", "failing three"]) {
			const healed = await routeSettled(text);
			expect(store.getInbound(healed.platformMessageId)?.state).toBe("answered");
		}
		expect(escalations).toHaveLength(0);
		expect(drivers).toHaveLength(1); // the child itself was never restarted, nor the session reopened
	});

	test("a heal to the config default is told to the hold: pinning that model afterwards holds nothing", async () => {
		driverOptions = { models: ["fake/alpha", "fake/beta"], restoredModel: "fake/alpha" };
		defaultModel = "fake/beta";
		router = buildRouter();
		const driver = await answeredFirstTurn();

		driver.stale = true; // the provider removed fake/alpha while the child was running
		await router.route(msg("failing one"));
		// The message that met the failure is lost, but the heal switched the live child to the default.
		expect(driver.calls).toContain("setModel:fake/beta");
		expect(escalations).toHaveLength(0);

		// The owner pins exactly the model the heal just applied: the child already runs it, so the next message must go out.
		chooseSettings(ORIGIN, { model: "fake/beta" });
		driver.stale = false;
		const next = await routeSettled("next one");
		expect(store.getInbound(next.platformMessageId)?.state).toBe("answered");
		expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toContain(P("next one"));
	});

	test("a prompt that finds its driver stopped (not_started) is retried once on a new driver (qa-l #63)", async () => {
		const dead = await answeredFirstTurn();
		dead.stopped = true;
		const next = await routeSettled("after the stop");
		expect(drivers).toHaveLength(2);
		expect(store.getInbound(next.platformMessageId)?.state).toBe("answered");
	});

	test("model-sign failures without any fallback escalate at the default threshold", async () => {
		const driver = await answeredFirstTurn();

		driver.stale = true; // no defaultModel configured: the heal has nothing to switch to
		await router.route(msg("failing one"));
		await router.route(msg("failing two"));
		expect(escalations).toHaveLength(0);
		await router.route(msg("failing three"));
		expect(escalations).toHaveLength(1);
		expect(escalations[0]).toMatchObject({
			originKey: ORIGIN,
			failures: 3,
			reason: "Could not restore model: fake/alpha",
			modelHealed: false,
		});
		expect(driver.calls.filter((c) => c.startsWith("setModel:"))).toEqual([]);
		expect(drivers).toHaveLength(1); // a re-heal, never a session reopen, is the recovery path
		expect(logLines.some((line) => line.includes("event=turn_failures_escalated"))).toBe(true);
		// A failure past the threshold keeps reporting; repeat suppression is the daemon's job.
		await router.route(msg("failing four"));
		expect(escalations.at(-1)?.failures).toBe(4);
	});

	test("escalateAfter: 1 heals and reports the very first failed turn", async () => {
		escalateAfter = 1;
		defaultModel = "fake/beta";
		router = buildRouter();
		// The pinned model keeps the turn-start sync from pre-healing, so the failure path's heal is the one exercised.
		chooseSettings(ORIGIN, { model: "fake/alpha" });
		const driver = await answeredFirstTurn();

		driver.stale = true;
		await router.route(msg("failing one"));
		expect(escalations).toHaveLength(1);
		expect(escalations[0]).toMatchObject({
			originKey: ORIGIN,
			failures: 1,
			reason: "Could not restore model: fake/alpha",
			modelHealed: true,
		});
		expect(driver.calls).toContain("setModel:fake/beta");
	});

	test("escalateAfter: 0 silences the owner report, not the first-failure heal", async () => {
		escalateAfter = 0;
		defaultModel = "fake/beta";
		router = buildRouter();
		const driver = await answeredFirstTurn();

		driver.stale = true;
		for (const text of ["failing one", "failing two", "failing three"]) {
			await router.route(msg(text));
		}
		expect(escalations).toHaveLength(0);
		expect(logLines.some((line) => line.includes("turn_failures_escalated"))).toBe(false);
		// The heal itself is threshold-independent: the live driver was still repaired.
		expect(driver.calls).toContain("setModel:fake/beta");
	});

	test("a completed turn resets the run: 2 failures + success + 2 failures never escalates", async () => {
		await routeSettled("ok first");
		const driver = drivers[0] as SteerFailingDriver;

		driver.stale = true;
		await router.route(msg("fail a"));
		await router.route(msg("fail b"));
		expect(escalations).toHaveLength(0);

		driver.stale = false;
		const recovered = await routeSettled("ok second"); // answered -> the run reset
		expect(store.getInbound(recovered.platformMessageId)?.state).toBe("answered");

		driver.stale = true;
		await router.route(msg("fail c"));
		await router.route(msg("fail d"));
		expect(escalations).toHaveLength(0);
		await router.route(msg("fail e")); // 3rd of the new run
		expect(escalations).toHaveLength(1);
		expect(escalations[0]?.failures).toBe(3);
	});

	test("the omp_exit log line carries the dead child's stderr tail (qa-l #62)", async () => {
		driverOptions = { holdTurns: true };
		await router.route(msg("job"));
		const driver = drivers.at(-1);
		if (!driver) throw new Error("no driver was started");
		driver.crash(137);
		await router.mailbox(ORIGIN).sweepIdle();
		expect(logLines.some((line) => line.includes("event=omp_exit") && line.includes("fake crash"))).toBe(true);
	});

	test("a child dying mid-turn counts too (omp_exited sign, no live driver to re-heal)", async () => {
		driverOptions = { holdTurns: true };
		for (const text of ["job one", "job two", "job three"]) {
			await router.route(msg(text));
			const driver = drivers.at(-1);
			if (!driver) throw new Error("no driver was started");
			driver.crash(137);
			await router.mailbox(ORIGIN).sweepIdle(); // runs behind the exit handler on the actor's chain
		}
		expect(escalations).toHaveLength(1);
		expect(escalations[0]).toMatchObject({ failures: 3, reason: "omp_exited code=137", modelHealed: false });
		expect(drivers).toHaveLength(3); // each crash was followed by a fresh child, never a re-heal of the dead one
	});
});

describe("origin routing and idle stop", () => {
	test("a DM thread reply has the same origin as the top-level message and shares one conversation", async () => {
		driverOptions = { holdTurns: true };
		const origin = "discord/dm/200000000000000009";
		await router.route(msg("top", { originKey: origin }));
		await router.route(msg("in thread", { originKey: origin, threadRef: `${DM_ID}:700000000000000100` }));
		expect(drivers).toHaveLength(1);
		expect(drivers[0]?.calls.filter((c) => c.startsWith("prompt:") || c.startsWith("steer:"))).toEqual([
			P("top", origin),
			S("in thread", origin),
		]);
	});

	test("30 minutes idle stops omp; the next message re-opens the session", async () => {
		const mailbox = router.mailbox(ORIGIN);
		await routeSettled("one");
		expect(mailbox.state.driverRunning).toBe(true);
		clock.advance(29 * 60 * 1000);
		expect(await router.sweepIdle()).toBe(0);
		expect(mailbox.state.driverRunning).toBe(true);
		clock.advance(60 * 1000);
		expect(await router.sweepIdle()).toBe(1);
		expect(mailbox.state.driverRunning).toBe(false);
		await router.route(msg("two"));
		expect(drivers).toHaveLength(2);
		expect(drivers[1]?.calls[0]).toBe("openSession");
		expect(drivers[1]?.calls).toContain(P("two"));
	});

	test("a running turn is never idle-stopped", async () => {
		driverOptions = { holdTurns: true };
		const mailbox = router.mailbox(ORIGIN);
		await router.route(msg("busy"));
		clock.advance(60 * 60 * 1000);
		expect(await router.sweepIdle()).toBe(0);
		expect(mailbox.state.busy).toBe(true);
	});
});

describe("mailbox: thread inherits channel model settings", () => {
	const CHANNEL = `discord/ch/${CH_ID}`;
	const THREAD = `discord/ch/${CH_ID}/t/700000000000000123`;

	test("a thread with no choice of its own applies the parent channel's model and thinking", async () => {
		chooseSettings(CHANNEL, { model: "fake/beta", thinking: "high" });
		await router.route(msg("hello", { originKey: THREAD }));
		const driver = drivers[0] as SteerFailingDriver;
		expect(driver.calls.filter((c) => c.startsWith("setModel:"))).toEqual(["setModel:fake/beta"]);
		expect(driver.calls.filter((c) => c.startsWith("setThinking:"))).toEqual(["setThinking:high"]);
		// Inheritance is read-time, not copied: the thread row stays unset until it chooses for itself.
		expect(store.getOrigin(THREAD)?.model).toBeNull();
		expect(store.getOrigin(THREAD)?.thinking).toBeNull();
	});

	test("a thread's own choice wins field-by-field over the inherited one", async () => {
		chooseSettings(CHANNEL, { model: "fake/beta", thinking: "high" });
		chooseSettings(THREAD, { model: "fake/alpha" });
		await router.route(msg("hello", { originKey: THREAD }));
		const driver = drivers[0] as SteerFailingDriver;
		expect(driver.calls.filter((c) => c.startsWith("setModel:"))).toEqual(["setModel:fake/alpha"]);
		// Thinking was never chosen in the thread: it still follows the channel.
		expect(driver.calls.filter((c) => c.startsWith("setThinking:"))).toEqual(["setThinking:high"]);
	});

	test("a thread whose parent channel is unknown falls back to the omp default with no setModel call", async () => {
		await router.route(msg("hello", { originKey: "discord/ch/300000000000000002/t/700000000000000456" }));
		const driver = drivers[0] as SteerFailingDriver;
		expect(driver.calls.filter((c) => c.startsWith("setModel:"))).toEqual([]);
		expect(driver.calls.filter((c) => c.startsWith("setThinking:"))).toEqual([]);
		expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toEqual([
			P("hello", "discord/ch/300000000000000002/t/700000000000000456"),
		]);
	});
});

describe("mailbox: monitor-pinned model settings", () => {
	const pinnedOrigin = (pins: Pick<MonitorSpec, "model" | "thinking">) =>
		monitorOrigin(addMonitor("brief", "0 9 * * *", pins).id);
	const calls = (prefix: string) => (drivers[0] as SteerFailingDriver).calls.filter((c) => c.startsWith(prefix));

	test("a monitor's model and thinking are applied when its child opens", async () => {
		const origin = pinnedOrigin({ model: "fake/beta", thinking: "high" });
		await router.route(msg("go", { originKey: origin }));
		expect(calls("setModel:")).toEqual(["setModel:fake/beta"]);
		expect(calls("setThinking:")).toEqual(["setThinking:high"]);
	});

	test("a monitor pin beats a conflicting origin-row value", async () => {
		const origin = pinnedOrigin({ model: "fake/beta", thinking: "high" });
		chooseSettings(origin, { model: "fake/alpha", thinking: "off" });
		await router.route(msg("go", { originKey: origin }));
		expect(calls("setModel:")).toEqual(["setModel:fake/beta"]);
		expect(calls("setThinking:")).toEqual(["setThinking:high"]);
	});

	test("a null monitor field falls back to the origin row", async () => {
		const origin = pinnedOrigin({ model: "fake/beta" });
		chooseSettings(origin, { model: "fake/alpha", thinking: "off" });
		await router.route(msg("go", { originKey: origin }));
		expect(calls("setModel:")).toEqual(["setModel:fake/beta"]);
		expect(calls("setThinking:")).toEqual(["setThinking:off"]);
	});

	test("a removed monitor behaves like a plain origin", async () => {
		const origin = "monitor/mgone0000";
		chooseSettings(origin, { model: "fake/alpha", thinking: "off" });
		await router.route(msg("go", { originKey: origin }));
		expect(calls("setModel:")).toEqual(["setModel:fake/alpha"]);
		expect(calls("setThinking:")).toEqual(["setThinking:off"]);
	});

	test("a non-monitor origin ignores monitor pins", async () => {
		pinnedOrigin({ model: "fake/beta", thinking: "high" });
		await router.route(msg("hello"));
		expect(calls("setModel:")).toEqual([]);
		expect(calls("setThinking:")).toEqual([]);
	});
});

describe("mailbox: every stop-ended answer of a turn is delivered", () => {
	const LONG = "✅ 완료 — 상세 보고\npersona.md 갱신, 브리핑 모니터 등록, wiki 토큰 확인.";
	const SHORT = "보고는 앞 답변에서 끝났어.";
	/** 2026-10-26 13:23 shape: a stop answer, a todo reminder continues the turn, a tool call, another stop answer. */
	const reminded = (first: string, last: string): FakeTurnMessage[] => [
		{ role: "assistant", text: first, stopReason: "stop" },
		{ role: "developer", text: "<system-reminder> You stopped with 1 incomplete todo item(s)" },
		{ role: "assistant", text: "todo를 정리할게.", stopReason: "toolUse" },
		{ role: "toolResult", text: "ok" },
		{ role: "assistant", text: last, stopReason: "stop" },
	];
	const reminderTurn = reminded(LONG, SHORT);

	/** One turn `text` on a child that plays `script`: the bodies delivered in the origin. */
	async function deliveredFor(script: readonly FakeTurnMessage[], text = "x"): Promise<string[]> {
		driverOptions = { script: () => script };
		await routeSettled(text);
		return delivered();
	}

	test("a reminder-continued turn delivers both answers in order in one delivery", async () => {
		expect(await deliveredFor(reminderTurn, "report")).toEqual([`${LONG}\n\n${SHORT}`]);
	});

	test("an answer repeated right after itself is delivered once", async () => {
		const bodies = await deliveredFor([
			{ role: "assistant", text: "same", stopReason: "stop" },
			{ role: "developer", text: "<system-reminder>" },
			{ role: "assistant", text: " same ", stopReason: "stop" },
		]);
		expect(bodies).toEqual([" same "]);
	});

	/** 2026-10-26 17:02 pay-linux shape: a 1497-char report, a todo reminder, then the same report re-written at 1507. */
	const REPORT = Array.from(
		{ length: 30 },
		(_, i) => `${i + 1}. pay-linux 배포 단계 ${i + 1} 확인: crontab·세션·적립 로그 정상, 경로 /home/dev/pay-linux.`,
	).join("\n");

	test("a report nearly re-written after a reminder is delivered once, as the later wording", async () => {
		const first = REPORT.slice(0, 1497);
		const second = `${first.slice(0, 700)} (재확인: OK)${first.slice(700)}`;
		expect([first.length, second.length]).toEqual([1497, 1507]);
		expect(await deliveredFor(reminded(first, second), "deploy")).toEqual([second]);
	});

	test("two different reports of similar shape are both delivered", async () => {
		const other = Array.from(
			{ length: 30 },
			(_, i) => `${i + 1}) wiki 토큰 점검 ${30 - i}: mcp.json 헤더·Bearer 응답 코드 기록, 재로그인 주기 메모.`,
		).join("\n");
		const bodies = await deliveredFor([
			{ role: "assistant", text: REPORT, stopReason: "stop" },
			{ role: "developer", text: "<system-reminder>" },
			{ role: "assistant", text: other, stopReason: "stop" },
		]);
		expect(bodies).toEqual([`${REPORT}\n\n${other}`]);
	});

	test("a single stop answer is delivered as before", async () => {
		const bodies = await deliveredFor([{ role: "assistant", text: "only answer", stopReason: "stop" }]);
		expect(bodies).toEqual(["only answer"]);
	});

	test("text between tool calls (toolUse) is not delivered", async () => {
		const bodies = await deliveredFor([
			{ role: "assistant", text: "파일을 볼게.", stopReason: "toolUse" },
			{ role: "toolResult", text: "contents" },
			{ role: "assistant", text: "done", stopReason: "stop" },
		]);
		expect(bodies).toEqual(["done"]);
	});

	test("a monitor origin answers with the last text only", async () => {
		driverOptions = { script: () => reminderTurn };
		const answered = recordedAnswers();
		const origin = briefMonitorOrigin();
		await router.route(msg("go", { originKey: origin }));
		await router.mailbox(origin).sweepIdle();
		expect(answered).toEqual([[SHORT]]);
	});

	test("r26 F4: a monitor origin whose last text is blank answers (응답 없음), not whitespace", async () => {
		driverOptions = { script: () => [{ role: "assistant", text: " \n ", stopReason: "stop" }] };
		const answered = recordedAnswers();
		const origin = briefMonitorOrigin();
		await router.route(msg("go", { originKey: origin }));
		await router.mailbox(origin).sweepIdle();
		expect(answered).toEqual([[NO_ANSWER]]);
	});

	test("an unreadable turn-start cursor (unknown_since) falls back to the last text and warns", async () => {
		driverOptions = { script: () => reminderTurn, holdTurns: true };
		const mailbox = router.mailbox(ORIGIN);
		await router.route(msg("report"));
		const driver = drivers[0] as SteerFailingDriver;
		driver.failEntriesSince = true;
		await untilFinal(mailbox, driver, () => driver.release());
		expect(delivered()).toEqual([SHORT]);
		expect(logLines.some((line) => line.includes("level=warn event=answer_entries_failed"))).toBe(true);
	});
});

describe("mailbox: finished answers and wait notes reach the thread before the turn ends", () => {
	const FIRST = "분석 결과: wap 데몬은 CDP 9222 게이트 중계기로 붙고, 세션 쿠키는 매 실행마다 새로 받는다.";
	const NOTE = "⏳ 코드 지도는 아직 생성 중이에요. OCI에서 브라우저는 절반만 됩니다(헤드리스만).";
	const LAST = "지도 완료: 파일 412개, 진입점 3곳.";
	/** 2026-11-08 wap shape: stop answer, rule-guards continuation, status note next to `wait`, final stop answer. */
	const waitTurn: FakeTurnMessage[] = [
		{ role: "assistant", text: FIRST, stopReason: "stop" },
		{ role: "developer", text: "<system-reminder> session-stop-continuation" },
		{ role: "assistant", text: NOTE, stopReason: "toolUse", toolCalls: ["wait"] },
		{ role: "toolResult", text: "map done" },
		{ role: "assistant", text: LAST, stopReason: "stop" },
	];
	const rows = () => store.listDeliveries({ originKey: ORIGIN }).map((d) => [d.opRef, d.body]);

	async function heldTurn(script: readonly FakeTurnMessage[], text = "wap 분석") {
		driverOptions = { script: () => script, messageEvents: true, holdTurns: true };
		const mailbox = router.mailbox(ORIGIN);
		const message = msg(text);
		await router.route(message);
		const driver = drivers[0] as SteerFailingDriver;
		await driver.untilScripted();
		const opRef = store.getInbound(message.platformMessageId)?.opRef ?? "";
		const finish = () => untilFinal(mailbox, driver, () => driver.release());
		return { message, opRef, finish };
	}

	/** A stop answer `early`, a reminder, the wait note beside `wait`, then the final stop answer `final`. */
	const noted = (early: string, final: string): FakeTurnMessage[] => [
		{ role: "assistant", text: early, stopReason: "stop" },
		{ role: "developer", text: "<system-reminder>" },
		{ role: "assistant", text: NOTE, stopReason: "toolUse", toolCalls: ["wait"] },
		{ role: "toolResult", text: "ok" },
		{ role: "assistant", text: final, stopReason: "stop" },
	];
	/** The delivery rows of a turn that sent `early` and the wait note early and closed with `last`. */
	const notedRows = (opRef: string, early: string, last: string) => [
		[`${opRef}:interim:0`, early],
		[`${opRef}:interim:1`, NOTE],
		[opRef, last],
	];

	test("AC-1: the first stop answer and the wait note are recorded as :interim:0/:1 while the row stays dispatched", async () => {
		const { message, opRef } = await heldTurn(waitTurn);
		expect(rows()).toEqual([
			[`${opRef}:interim:0`, FIRST],
			[`${opRef}:interim:1`, NOTE],
		]);
		expect(store.getInbound(message.platformMessageId)?.state).toBe("dispatched");
	});

	test("AC-2: the turn end sends only the last stop answer under the turn op ref; every row is answered", async () => {
		const { message, opRef, finish } = await heldTurn(waitTurn);
		await finish();
		expect(rows()).toEqual(notedRows(opRef, FIRST, LAST));
		expect(store.getInbound(message.platformMessageId)?.state).toBe("answered");
	});

	test("AC-2: an already sent answer re-written (identical up to whitespace) is left out of the turn end body", async () => {
		const rewritten = `${FIRST.replace(/ /g, "  ")}  `;
		const { opRef, finish } = await heldTurn([
			...noted(FIRST, `\n${FIRST}\n`),
			{ role: "developer", text: "<system-reminder>" },
			{ role: "assistant", text: rewritten, stopReason: "stop" },
			{ role: "developer", text: "<system-reminder>" },
			{ role: "assistant", text: LAST, stopReason: "stop" },
		]);
		// The re-written copies never go out a second time, early or at the turn end.
		await finish();
		expect(rows()).toEqual(notedRows(opRef, FIRST, LAST));
	});

	test("AC-2: a turn whose answers all went out early closes with the closing mark, not (응답 없음)", async () => {
		const { message, opRef, finish } = await heldTurn(noted(FIRST, `${FIRST}\n`));
		await finish();
		expect(rows()).toEqual(notedRows(opRef, FIRST, INTERIM_CLOSING));
		expect(INTERIM_CLOSING).not.toBe(NO_ANSWER);
		expect(store.getInbound(message.platformMessageId)?.state).toBe("answered");
	});

	test("AC-2: a turn whose child dies still delivers its held last answer before the failure notice", async () => {
		const { opRef } = await heldTurn(waitTurn);
		const driver = drivers[0] as SteerFailingDriver;
		driver.crash(137);
		await router.mailbox(ORIGIN).sweepIdle(); // runs behind the exit handler on the actor's chain
		expect(rows()).toEqual([
			[`${opRef}:interim:0`, FIRST],
			[`${opRef}:interim:1`, NOTE],
			[`${opRef}:interim:2`, LAST],
			[opRef, expect.stringContaining("[turn failed] omp_exited code=137")],
		]);
	});

	const CHANGED_FINALS: Array<[string, string, string]> = [
		[
			"success to failure",
			"배포가 성공했습니다. 단계 12개 모두 확인했고 오류는 없습니다.",
			"배포가 실패했습니다. 단계 12개 모두 확인했고 오류는 없습니다.",
		],
		[
			"a changed number",
			"백업 파일은 총 120개이고 모두 정상입니다. 점검은 끝났습니다 확인 완료.",
			"백업 파일은 총 129개이고 모두 정상입니다. 점검은 끝났습니다 확인 완료.",
		],
		[
			"a flipped negation",
			"이 변경은 운영 서버에 영향이 있습니다. 배포 전에 반드시 확인하세요 부탁해요.",
			"이 변경은 운영 서버에 영향이 없습니다. 배포 전에 반드시 확인하세요 부탁해요.",
		],
		[
			"a sign",
			"잔액 변동은 +120원입니다. 정산 내역을 모두 확인했고 이상 없습니다 완료.",
			"잔액 변동은 -120원입니다. 정산 내역을 모두 확인했고 이상 없습니다 완료.",
		],
		[
			"a decimal point",
			"응답 시간은 평균 1.20초입니다. 측정은 열 번 반복했고 편차는 작았습니다 확인.",
			"응답 시간은 평균 120초입니다. 측정은 열 번 반복했고 편차는 작았습니다 확인.",
		],
		[
			"a thousands separator",
			"처리한 건수는 1,000건입니다. 중복 건은 제외했고 모두 검증을 마쳤습니다 완료.",
			"처리한 건수는 1.000건입니다. 중복 건은 제외했고 모두 검증을 마쳤습니다 완료.",
		],
		[
			"a word boundary",
			"파일 이름은 build out 입니다. 경로를 확인했고 권한도 모두 정상입니다 끝.",
			"파일 이름은 buildout 입니다. 경로를 확인했고 권한도 모두 정상입니다 끝.",
		],
		[
			"identifier case",
			"환경 변수 JABBU_Token 을 설정했습니다. 재시작 후 반영되는 것도 확인했습니다 완료.",
			"환경 변수 JABBU_TOKEN 을 설정했습니다. 재시작 후 반영되는 것도 확인했습니다 완료.",
		],
	];
	for (const [label, early, changed] of CHANGED_FINALS) {
		test(`a final that differs from an early answer by ${label} is delivered, not swallowed`, async () => {
			const { opRef, finish } = await heldTurn(noted(early, changed));
			await finish();
			expect(rows()).toEqual(notedRows(opRef, early, changed));
		});
	}

	test("AC-2: a turn without interim deliveries and without an answer still sends (응답 없음)", async () => {
		const { opRef, finish } = await heldTurn([
			{ role: "assistant", text: "", stopReason: "toolUse", toolCalls: ["bash"] },
			{ role: "toolResult", text: "ok" },
			{ role: "assistant", text: "", stopReason: "stop" },
		]);
		await finish();
		expect(rows()).toEqual([[opRef, NO_ANSWER]]);
	});

	test("an early answer with a secret-shaped token is not sent again at the turn end (stored bodies are masked)", async () => {
		const keyed = `키는 xoxb-TEST-0-${"0".repeat(30)} 입니다.`;
		const { opRef, finish } = await heldTurn(noted(keyed, keyed));
		await finish();
		expect(rows()).toEqual(notedRows(opRef, redact(keyed), INTERIM_CLOSING));
	});

	test("a turn without answer text still quotes (응답 없음) in a steered thread's pointer", async () => {
		const { finish } = await heldTurn([{ role: "assistant", text: "", stopReason: "stop" }]);
		await router.route(msg("이것도", { threadRef: `${DM_ID}:700000000000000009` }));
		await finish();
		const notices = store.listDeliveries({ originKey: ORIGIN }).filter((d) => d.opRef.includes(":steer:"));
		expect(notices.map((d) => d.body.split("\n")[1])).toEqual([`> ${NO_ANSWER}`]);
	});

	test("a leaked tool call as the answer reaches the steered thread's pointer as the notice, not the original", async () => {
		const leak = 'bash{"command":"ls -la","i":"확인"}';
		const { finish } = await heldTurn([{ role: "assistant", text: leak, stopReason: "stop" }]);
		await router.route(msg("이것도", { threadRef: `${DM_ID}:700000000000000009` }));
		await finish();
		const notices = store.listDeliveries({ originKey: ORIGIN }).filter((d) => d.opRef.includes(":steer:"));
		expect(notices.map((d) => d.body.split("\n")[1])).toEqual([`> ${TOOLCALL_LEAK_NOTICE}`]);
	});

	test("AC-4: toolUse text without wait and a wait note under 20 characters make no interim delivery", async () => {
		const shortNote = "⏳ 기다리는 중이에요.";
		expect(Array.from(shortNote).length).toBeLessThan(20);
		const { opRef, finish } = await heldTurn([
			{
				role: "assistant",
				text: "로그 파일을 열어서 원인 후보를 좁혀 볼게요. 먼저 최근 실패부터.",
				stopReason: "toolUse",
				toolCalls: ["read"],
			},
			{ role: "toolResult", text: "contents" },
			{ role: "assistant", text: shortNote, stopReason: "toolUse", toolCalls: ["wait"] },
			{ role: "toolResult", text: "done" },
			{ role: "assistant", text: LAST, stopReason: "stop" },
		]);
		expect(rows()).toEqual([]);
		await finish();
		expect(rows()).toEqual([[opRef, LAST]]);
	});

	test("the summary written beside an `ask` call goes out before the choice, not lost at the turn end", async () => {
		// 2026-11-18: a review summary with a peer mention sat in the same message as `ask` and never reached Discord.
		const summary = "리뷰가 끝났습니다. 판정표 35건, 스펙 3개. <@1234567890123456789> 스펙 검토를 부탁합니다.";
		const { opRef, finish } = await heldTurn([
			{ role: "assistant", text: summary, stopReason: "toolUse", toolCalls: ["ask"] },
			{ role: "toolResult", text: '{"choice":"1"}' },
			{ role: "assistant", text: LAST, stopReason: "stop" },
		]);
		expect(rows()).toEqual([[`${opRef}:interim:0`, summary]]);
		await finish();
		expect(rows()).toEqual([
			[`${opRef}:interim:0`, summary],
			[opRef, LAST],
		]);
	});

	test("AC-4: a monitor turn makes no interim delivery and answers with its last text", async () => {
		driverOptions = { script: () => waitTurn, messageEvents: true, holdTurns: true };
		const origin = briefMonitorOrigin();
		const answered = recordedAnswers();
		await router.route(msg("go", { originKey: origin }));
		const driver = drivers[0] as SteerFailingDriver;
		await driver.untilScripted();
		expect(store.listDeliveries().filter((d) => d.opRef.includes(":interim:"))).toEqual([]);
		await untilFinal(router.mailbox(origin), driver, () => driver.release());
		expect(answered).toEqual([[LAST]]);
		expect(store.listDeliveries().filter((d) => d.opRef.includes(":interim:"))).toEqual([]);
	});

	test("AC-5: a `✅ 완료` answer that went out early is copied to the log channel exactly once at the turn end", async () => {
		await router.close();
		store.close();
		store = openStore({
			path: join(dir, "log.db"),
			clock,
			redact,
			logChannel: { discord: "678901234567890123" }, // gitleaks:allow (fake snowflake)
		});
		router = buildRouter();
		const report = "✅ 완료 — wap 분석\n게이트 중계기 확인, 세션 쿠키 갱신 경로 정리.";
		const { opRef, finish } = await heldTurn([
			{ role: "assistant", text: report, stopReason: "stop" },
			{ role: "developer", text: "<system-reminder>" },
			{ role: "assistant", text: NOTE, stopReason: "toolUse", toolCalls: ["wait"] },
			{ role: "toolResult", text: "ok" },
			{ role: "assistant", text: LAST, stopReason: "stop" },
		]);
		const copies = () => store.listDeliveries().filter((d) => d.opRef.endsWith(":log-copy"));
		expect(copies()).toEqual([]);
		await finish();
		expect(copies().map((d) => [d.opRef, d.body.split("\n").slice(1).join("\n")])).toEqual([
			[`${opRef}:log-copy`, `${report}\n\n${LAST}`],
		]);
	});

	test("AC-5: a row steered in from another thread gets its pointer notice once, at the turn end", async () => {
		const { opRef, finish } = await heldTurn(waitTurn);
		await router.route(msg("이것도", { threadRef: `${DM_ID}:700000000000000009` }));
		const notices = () => store.listDeliveries({ originKey: ORIGIN }).filter((d) => d.opRef.includes(":steer:"));
		expect(notices()).toEqual([]);
		await finish();
		expect(notices().map((d) => [d.opRef, d.threadRef])).toEqual([[`${opRef}:steer:0`, `${DM_ID}:700000000000000009`]]);
		expect(notices()[0]?.body).toContain(FIRST.slice(0, 20));
	});
});

describe("mailbox: an owner steer written before the turn's answer reached the owner gets a note", () => {
	const ANSWER = "네, 다 확인했습니다. safe-care-web은 배포 대기 중이고 남은 일은 없습니다.";
	const steers = (driver: FakeOmpDriver) => driver.calls.filter((c) => c.startsWith("steer:"));

	test("AC-1: a steer while the stop answer is still pending starts with the note; the inbound row keeps the text", async () => {
		driverOptions = {
			script: () => [{ role: "assistant", text: ANSWER, stopReason: "stop" }],
			messageEvents: true,
			holdTurns: true,
		};
		await router.route(msg("상태 확인해"));
		const driver = drivers[0] as SteerFailingDriver;
		await driver.untilScripted();
		const asked = msg("어디갔어 쑥");
		await router.route(asked);
		const [steered] = steers(driver);
		expect(steered?.startsWith(`steer:${turnHead(ORIGIN)}${STEER_BEFORE_ANSWER_SEEN_NOTE}\n`)).toBe(true);
		expect(steered?.endsWith("\n어디갔어 쑥")).toBe(true);
		expect(store.getInbound(asked.platformMessageId)?.textRef).toBe("어디갔어 쑥");
		expect(store.getInbound(asked.platformMessageId)?.state).toBe("dispatched");
	});

	test("AC-2: a row written before the interim answer went out gets the note; one written 1s after it does not", async () => {
		driverOptions = { holdTurns: true };
		const mailbox = router.mailbox(ORIGIN);
		await router.route(msg("상태 확인해"));
		const driver = drivers[0] as SteerFailingDriver;
		// Written (recorded) first, dispatched only after the interim answer was delivered.
		const early = msg("어디갔어 쑥");
		store.recordInbound({ originKey: ORIGIN, platformMessageId: early.platformMessageId, textRef: early.text });
		clock.advance(500);
		const message = { role: "assistant", content: [{ type: "text", text: ANSWER }], stopReason: "stop" };
		driver.emitTestEvent({ type: "message_end", message });
		driver.emitTestEvent({ type: "message_start", message: { role: "developer" } });
		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual([ANSWER]);
		await mailbox.resumePending();
		expect(steers(driver)).toEqual([
			`steer:${turnHead(ORIGIN)}${STEER_BEFORE_ANSWER_SEEN_NOTE}\n\n${STEER_ANSWER_NOTE}\n\n[현재 요청]\n어디갔어 쑥`,
		]);
		clock.advance(1000);
		await router.route(msg("취소해"));
		expect(steers(driver).at(-1)).toBe(S("취소해"));
	});

	test("AC-2: a turn without an answer steers the text with the answer note only", async () => {
		driverOptions = { holdTurns: true };
		await router.route(msg("상태 확인해"));
		const driver = drivers[0] as SteerFailingDriver;
		const message = { role: "assistant", content: [{ type: "toolCall", name: "bash" }], stopReason: "toolUse" };
		driver.emitTestEvent({ type: "message_end", message });
		driver.emitTestEvent({ type: "tool_execution_start", toolCallId: "c0", toolName: "bash" });
		await router.route(msg("어디갔어 쑥"));
		expect(steers(driver)).toEqual([S("어디갔어 쑥")]);
	});

	test("a steered slash command carries no answer note, so omp still reads it as a command", async () => {
		driverOptions = { holdTurns: true };
		await router.route(msg("상태 확인해"));
		await router.route(msg("/skill:demo 해줘"));
		expect(steers(drivers[0] as SteerFailingDriver)).toEqual(["steer:/skill:demo 해줘"]);
	});

	test("AC-2: the note tells the model to handle a new question, instruction or command", () => {
		expect(STEER_BEFORE_ANSWER_SEEN_NOTE).toContain("질문·지시·명령");
		expect(STEER_BEFORE_ANSWER_SEEN_NOTE).toContain("그대로 처리");
	});
});

describe("mailbox: steered messages from another thread get a pointer notice", () => {
	const LEAD = `${DM_ID}:700000000000000001`;
	const OTHER = `${DM_ID}:700000000000000002`;
	const notices = () =>
		store
			.listDeliveries({ originKey: ORIGIN })
			.filter((d) => d.threadRef !== LEAD)
			.map((d) => ({ thread: d.threadRef, body: d.body }));

	async function steeredTurn(end: (driver: SteerFailingDriver) => void): Promise<void> {
		driverOptions = { holdTurns: true, respond: () => "첫 줄 요약\n둘째 줄" };
		const mailbox = router.mailbox(ORIGIN);
		await router.route(msg("lead", { threadRef: LEAD }));
		await router.route(msg("also this", { threadRef: OTHER }));
		await router.route(msg("and this", { threadRef: OTHER }));
		await router.route(msg("same thread", { threadRef: LEAD }));
		const driver = drivers[0] as SteerFailingDriver;
		await untilFinal(mailbox, driver, () => end(driver));
	}

	test("an answer posts exactly one notice per other thread, with the first line and a link", async () => {
		await steeredTurn((driver) => driver.release());
		expect(notices()).toEqual([
			{
				thread: OTHER,
				body: `↪ 이 요청은 진행 중이던 작업에 합쳐져서 답을 다른 스레드에 올렸어\n> 첫 줄 요약{{thread-link:${DM_ID}:700000000000000001}}`,
			},
		]);
		expect(store.listDeliveries({ originKey: ORIGIN }).filter((d) => d.threadRef === LEAD)).toHaveLength(1);
		// A replayed answer (recovery, retry) finds the rows already answered and notifies nothing again.
		const opRef = store.listDeliveries({ originKey: ORIGIN }).find((d) => d.threadRef === LEAD)?.opRef ?? "missing";
		store.recordAnswer({ originKey: ORIGIN, opRef, threadRef: LEAD, parts: ["첫 줄 요약\n둘째 줄"] });
		expect(notices()).toHaveLength(1);
	});

	test("a failed turn posts the same pointer with the failure line", async () => {
		await steeredTurn((driver) => driver.abort());
		const [notice, ...rest] = notices();
		expect(rest).toEqual([]);
		expect(notice?.thread).toBe(OTHER);
		expect(
			notice?.body.startsWith("↪ 이 요청은 진행 중이던 작업에 합쳐져서 답을 다른 스레드에 올렸어\n> [turn failed]"),
		).toBe(true);
		expect(notice?.body.endsWith(`{{thread-link:${DM_ID}:700000000000000001}}`)).toBe(true);
	});

	test("steered messages of the turn's own thread get no notice", async () => {
		driverOptions = { holdTurns: true };
		const mailbox = router.mailbox(ORIGIN);
		await router.route(msg("lead", { threadRef: LEAD }));
		await router.route(msg("more", { threadRef: LEAD }));
		const driver = drivers[0] as SteerFailingDriver;
		await untilFinal(mailbox, driver, () => driver.release());
		expect(notices()).toEqual([]);
	});

	test("steered messages of a Discord channel-body origin (inlineReplyChannels) get no pointer notice", async () => {
		const CH_ID = "300000000000000001";
		const CH_ORIGIN = `discord/ch/${CH_ID}`;
		const CH_LEAD = `${CH_ID}:700000000000000001`;
		const CH_OTHER = `${CH_ID}:700000000000000002`;
		driverOptions = { holdTurns: true, respond: () => "통합 답변" };
		const mailbox = router.mailbox(CH_ORIGIN);
		const lead = msg("lead", { originKey: CH_ORIGIN, threadRef: CH_LEAD });
		const other = msg("also this", { originKey: CH_ORIGIN, threadRef: CH_OTHER });
		await router.route(lead);
		await router.route(other);
		const driver = drivers[0] as SteerFailingDriver;
		expect(driver.calls).toContain(S("also this", CH_ORIGIN));
		const opRef = store.getInbound(lead.platformMessageId)?.opRef ?? "missing";
		await untilFinal(mailbox, driver, () => driver.release());
		expect(store.listDeliveries({ originKey: CH_ORIGIN }).map((d) => [d.threadRef, d.body])).toEqual([
			[CH_LEAD, "통합 답변"],
		]);
		expect(store.getInbound(lead.platformMessageId)?.state).toBe("answered");
		expect(store.getInbound(other.platformMessageId)?.state).toBe("answered");
		expect(store.threadsOfOp(CH_ORIGIN, opRef)).toEqual([CH_LEAD, CH_OTHER]);
	});

	test("a failed turn on a Discord channel-body origin (inlineReplyChannels) also posts no pointer notice", async () => {
		const CH_ID = "300000000000000001";
		const CH_ORIGIN = `discord/ch/${CH_ID}`;
		const CH_LEAD = `${CH_ID}:700000000000000001`;
		const CH_OTHER = `${CH_ID}:700000000000000002`;
		driverOptions = { holdTurns: true };
		const mailbox = router.mailbox(CH_ORIGIN);
		const lead = msg("lead", { originKey: CH_ORIGIN, threadRef: CH_LEAD });
		const other = msg("also this", { originKey: CH_ORIGIN, threadRef: CH_OTHER });
		await router.route(lead);
		await router.route(other);
		const driver = drivers[0] as SteerFailingDriver;
		expect(driver.calls).toContain(S("also this", CH_ORIGIN));
		await untilFinal(mailbox, driver, () => driver.abort());
		const deliveries = store.listDeliveries({ originKey: CH_ORIGIN });
		expect(deliveries).toHaveLength(1);
		expect(deliveries[0]?.threadRef).toBe(CH_LEAD);
		expect(deliveries[0]?.body.startsWith("[turn failed]")).toBe(true);
		expect(store.getInbound(lead.platformMessageId)?.state).toBe("failed_notified");
		expect(store.getInbound(other.platformMessageId)?.state).toBe("failed_notified");
	});
});

describe("mailbox: idle stop per origin kind", () => {
	const monitorId = () =>
		store.monitors.addMonitor({
			name: "retro",
			trigger: { kind: "cron", schedule: "0 23 * * *", timezone: "UTC" },
			instruction: "x",
			overlap: "queue",
			enabled: true,
		}).id;

	/** Runs one finished turn on `origin`, then reports whether the child is stopped `afterMs` later. */
	async function stoppedAfter(origin: string, afterMs: number): Promise<boolean> {
		await router.route(msg("work", { originKey: origin }));
		const mailbox = router.mailbox(origin);
		await mailbox.sweepIdle(); // behind the final: the turn has settled
		expect(mailbox.state.driverRunning).toBe(true);
		clock.advance(afterMs);
		await mailbox.sweepIdle();
		return !mailbox.state.driverRunning;
	}

	test("a monitor origin's child stops 2 minutes after its work, not before", async () => {
		const origin = monitorOrigin(monitorId());
		expect(await stoppedAfter(origin, MONITOR_IDLE_STOP_MS - 1)).toBe(false);
		clock.advance(1);
		expect(await router.mailbox(origin).sweepIdle()).toBe(true);
	});

	test("a monitor run arriving within the 2 minutes reuses the child", async () => {
		const origin = monitorOrigin(monitorId());
		expect(await stoppedAfter(origin, MONITOR_IDLE_STOP_MS - 1)).toBe(false);
		await router.route(msg("next run", { originKey: origin }));
		clock.advance(MONITOR_IDLE_STOP_MS - 1);
		expect(await router.mailbox(origin).sweepIdle()).toBe(false);
		expect(drivers).toHaveLength(1);
	});

	test("chat and lane origins keep the 30-minute idle stop", async () => {
		expect(await stoppedAfter(ORIGIN, IDLE_STOP_MS - 1)).toBe(false);
		clock.advance(1);
		expect(await router.mailbox(ORIGIN).sweepIdle()).toBe(true);
		const lane = laneOriginKey("work");
		expect(await stoppedAfter(lane, IDLE_STOP_MS - 1)).toBe(false);
		clock.advance(1);
		expect(await router.mailbox(lane).sweepIdle()).toBe(true);
	});

	test("work omp starts on its own after the turn (a sub-agent's result woke it) restarts the idle time", async () => {
		const lane = laneOriginKey("work");
		expect(await stoppedAfter(lane, IDLE_STOP_MS - 1)).toBe(false);
		drivers[0]?.emitTestEvent({ type: "tool_execution_end", toolCallId: "late-1", toolName: "bash" });
		clock.advance(IDLE_STOP_MS - 1);
		expect(await router.mailbox(lane).sweepIdle()).toBe(false);
		clock.advance(1);
		expect(await router.mailbox(lane).sweepIdle()).toBe(true);
	});

	test("a child whose question card or host tool still waits is not idle, however long ago its turn ended", async () => {
		let openCards = 1;
		await router.close();
		router = buildRouter({
			dialogs: { open: () => openCards, answer: async () => false, ambiguous: () => undefined },
		});
		const lane = laneOriginKey("work");
		const mailbox = router.mailbox(lane);
		expect(await stoppedAfter(lane, IDLE_STOP_MS)).toBe(false);
		openCards = 0;
		const approval = Promise.withResolvers<void>();
		const tool = mailbox.trackHostTool(() => approval.promise);
		expect(await mailbox.sweepIdle()).toBe(false);
		approval.resolve();
		await tool;
		expect(await mailbox.sweepIdle()).toBe(true);
	});
});

/** Reports `reported` as the session file it opened, like an omp child that bound some other session. */
class ReportingDriver extends FakeOmpDriver {
	readonly #reported: string | undefined;

	constructor(options: FakeOmpDriverOptions, reported: string | undefined) {
		super(options);
		this.#reported = reported;
	}

	override async state(): Promise<OmpState> {
		const state = await super.state();
		return this.#reported === undefined ? state : { ...state, sessionFile: this.#reported };
	}
}

describe("mailbox: session resume check", () => {
	const RESUME_ORIGIN = "discord/dm/200000000000000010";
	let mismatches: SessionMismatchInfo[];
	let opened: ReportingDriver[];

	/** A mailbox built directly (no router) whose children report `reported(sessionDir)` as their session file. */
	function resumeMailbox(reported: (sessionDir: string) => string | undefined): OriginMailbox {
		return directMailbox(RESUME_ORIGIN, {
			driverFactory: (_origin, sessionDir) => {
				const driver = new ReportingDriver({ sessionDir, store: sessionStore }, reported(sessionDir));
				opened.push(driver);
				return driver;
			},
			onSessionMismatch: (info) => mismatches.push(info),
		});
	}

	/** A saved session of the origin's epoch 1: what the next open is expected to resume. */
	function savedSession(): string {
		const sessionDir = sessionDirFor(join(dir, "sessions"), RESUME_ORIGIN, 1);
		mkdirSync(sessionDir, { recursive: true });
		const file = join(sessionDir, "2026-11-03T00-00-00-000Z_aaaa0000.jsonl");
		writeFileSync(file, `${JSON.stringify({ type: "session", version: 1, id: "aaaa0000", cwd: dir })}\n`);
		return file;
	}

	const mismatchLogs = () => logLines.filter((line) => line.includes("event=session_resume_mismatch"));

	beforeEach(() => {
		mismatches = [];
		opened = [];
	});

	/** Runs one turn meant to resume `expected` on a child that opened `actual`: one warn line and one notice. */
	async function mismatchedTurn(mailbox: OriginMailbox, expected: string, actual: string): Promise<void> {
		const first = msg("이어서", { originKey: RESUME_ORIGIN });
		await mailbox.enqueue(first);
		await mailbox.sweepIdle();
		expect(mismatchLogs()).toHaveLength(1);
		expect(mismatchLogs()[0]).toContain("level=warn");
		expect(mismatches).toEqual([{ originKey: RESUME_ORIGIN, threadRef: first.threadRef, expected, actual }]);
		// The turn still ran in the opened session.
		expect(store.getInbound(first.platformMessageId)?.state).toBe("answered");
	}

	/** A child that opens a fresh session (no file on disk) and reports `reported`, until `switchSession` succeeds. */
	class ResumeHealDriver extends FakeOmpDriver {
		reported: string | undefined;
		mode: "ok" | "cancelled" | "throw" = "ok";
		readonly switched: string[] = [];

		constructor(options: FakeOmpDriverOptions, reported: string | undefined) {
			super(options);
			this.reported = reported;
		}

		override async openSession(): Promise<OmpOpenResult> {
			this.calls.push("openSession");
			return { resumed: false, sessionId: "fresh-session" };
		}

		override async state(): Promise<OmpState> {
			const state = await super.state();
			return this.reported === undefined ? state : { ...state, sessionFile: this.reported };
		}

		override async switchSession(sessionFile: string): Promise<{ cancelled: boolean }> {
			this.switched.push(sessionFile);
			if (this.mode === "throw") {
				this.calls.push(`switchSession:${sessionFile}`);
				throw new OmpDriverError("rpc_error", "switch_session failed");
			}
			if (this.mode === "cancelled") {
				this.calls.push(`switchSession:${sessionFile}`);
				return { cancelled: true };
			}
			const result = await super.switchSession(sessionFile);
			this.reported = sessionFile;
			return result;
		}
	}

	/** Calls `openOriginSession` directly for a fresh session reporting `actual` (~under the expected dir). */
	async function runOpen(
		actual: string,
		opts: {
			expected?: string | undefined;
			leaseFree?: boolean;
			mode?: ResumeHealDriver["mode"];
			pinned?: string;
			originKey?: string;
		} = {},
	) {
		const expected = "expected" in opts ? opts.expected : savedSession();
		const sessionDir = expected === undefined ? join(dir, "empty-session-dir") : dirname(expected);
		const originKey = opts.originKey ?? RESUME_ORIGIN;
		mkdirSync(sessionDir, { recursive: true });
		store.ensureOrigin(originKey, sessionDir);
		if (opts.pinned !== undefined) store.pinSessionFile(originKey, opts.pinned);
		const driver = new ResumeHealDriver({ sessionDir: join(dir, "driver"), store: sessionStore }, actual);
		if (opts.mode !== undefined) driver.mode = opts.mode;
		await driver.start();
		try {
			const origin = store.getOrigin(originKey);
			if (origin === undefined) throw new Error(`missing origin ${originKey}`);
			const check = await openOriginSession(
				driver,
				origin,
				expected,
				opts.leaseFree === undefined ? {} : { leaseFree: opts.leaseFree },
			);
			return { check, driver, expected };
		} finally {
			await driver.stop();
		}
	}

	test("a child that opened another file than the one to resume: one warn line and one notice per epoch", async () => {
		const expected = savedSession();
		const other = join(dir, "elsewhere", "2026-11-03T01-00-00-000Z_bbbb0000.jsonl");
		const mailbox = resumeMailbox(() => other);
		await mismatchedTurn(mailbox, expected, other);
		expect(mismatchLogs().every((line) => line.includes("heal=skipped_lease"))).toBe(true);

		// Same (origin, epoch) opened again after an idle stop: logged again, never noticed twice.
		clock.advance(IDLE_STOP_MS);
		expect(await mailbox.sweepIdle()).toBe(true);
		await mailbox.enqueue(msg("또", { originKey: RESUME_ORIGIN }));
		expect(opened).toHaveLength(2);
		expect(mismatchLogs()).toHaveLength(2);
		expect(mismatches).toHaveLength(1);
	});

	test("AC-2: a fresh unpersisted mismatch switches back to the expected session once when the lease is free", async () => {
		const expected = savedSession();
		const actual = join(dirname(expected), "2026-12-16T00-00-00-000Z_fresh000.jsonl");
		const { check, driver } = await runOpen(actual, { expected, leaseFree: true });
		expect(check).toEqual({ mismatch: false, expected, actual: expected, healed: true, skipped: actual });
		expect(driver.switched).toEqual([expected]);
	});

	test("AC-2 mailbox: a healed open logs session_resume_healed and no mismatch notice", async () => {
		const expected = savedSession();
		const actual = join(dirname(expected), "2026-12-16T00-00-00-000Z_fresh000.jsonl");
		const leaseCalls: Array<[string, string]> = [];
		const drivers: ResumeHealDriver[] = [];
		const mailbox = directMailbox(RESUME_ORIGIN, {
			driverFactory: (_origin, sessionDir) => {
				const driver = new ResumeHealDriver({ sessionDir, store: sessionStore }, actual);
				drivers.push(driver);
				return driver;
			},
			checkSessionLease: async (originKey, sessionFile) => {
				leaseCalls.push([originKey, sessionFile]);
				return { status: "free" };
			},
			onSessionMismatch: (info) => mismatches.push(info),
		});
		const row = msg("안녕", { originKey: RESUME_ORIGIN });
		await mailbox.enqueue(row);
		await mailbox.sweepIdle();
		expect(store.getInbound(row.platformMessageId)?.state).toBe("answered");
		expect(leaseCalls).toEqual([[RESUME_ORIGIN, expected]]);
		expect(drivers[0]?.switched).toEqual([expected]);
		expect(mismatchLogs()).toEqual([]);
		expect(mismatches).toEqual([]);
		const healed = logLines.filter((line) => line.includes("event=session_resume_healed"));
		expect(healed).toHaveLength(1);
		expect(healed[0]).toContain("level=info");
		expect(healed[0]).toContain(expected);
		expect(healed[0]).toContain(actual);
	});

	for (const mode of ["cancelled", "throw"] as const) {
		test(`AC-3: a ${mode} switch_session keeps the mismatch and returns heal failed without throwing`, async () => {
			const expected = savedSession();
			const actual = join(dirname(expected), "2026-12-16T00-00-00-000Z_fresh000.jsonl");
			const { check, driver } = await runOpen(actual, { expected, leaseFree: true, mode });
			expect(check).toEqual({ mismatch: true, expected, actual, healed: false, heal: "failed" });
			expect(driver.switched).toEqual([expected]);
		});
	}

	test("AC-3 mailbox: a failed heal logs session_resume_mismatch with heal=failed", async () => {
		const expected = savedSession();
		const actual = join(dirname(expected), "2026-12-16T00-00-00-000Z_fresh000.jsonl");
		const drivers: ResumeHealDriver[] = [];
		const mailbox = directMailbox(RESUME_ORIGIN, {
			driverFactory: (_origin, sessionDir) => {
				const driver = new ResumeHealDriver({ sessionDir, store: sessionStore }, actual);
				driver.mode = "cancelled";
				drivers.push(driver);
				return driver;
			},
			checkSessionLease: async () => ({ status: "free" }),
			onSessionMismatch: (info) => mismatches.push(info),
		});
		const row = msg("안녕", { originKey: RESUME_ORIGIN });
		await mailbox.enqueue(row);
		await mailbox.sweepIdle();
		expect(store.getInbound(row.platformMessageId)?.state).toBe("answered");
		expect(drivers[0]?.switched).toEqual([expected]);
		expect(mismatchLogs()).toHaveLength(1);
		expect(mismatchLogs()[0]).toContain("level=warn");
		expect(mismatchLogs()[0]).toContain("heal=failed");
		expect(logLines.some((line) => line.includes("event=session_resume_healed"))).toBe(false);
		expect(mismatches).toEqual([{ originKey: RESUME_ORIGIN, threadRef: row.threadRef, expected, actual }]);
	});

	test("AC-4: pinned origin, missing expected session, existing actual file, and non-free lease do not switch", async () => {
		// Pinned origin: only the existing switchSession(pin) call runs, never a heal switch to `expected`.
		const pinnedExpected = savedSession();
		const pin = join(dirname(pinnedExpected), "2026-11-03T02-00-00-000Z_cccc0000.jsonl");
		const actual = join(dirname(pinnedExpected), "2026-12-16T00-00-00-000Z_fresh000.jsonl");
		const pinned = await runOpen(actual, {
			expected: pinnedExpected,
			leaseFree: true,
			pinned: pin,
			originKey: "discord/dm/200000000000000015",
		});
		expect(pinned.check).toMatchObject({ mismatch: true, expected: pinnedExpected, actual: pin });
		expect(pinned.driver.switched).toEqual([pin]);

		// Missing expected session (empty epoch dir): no verdict, no switch.
		const empty = await runOpen(join(dir, "empty-session-dir", "fresh000.jsonl"), {
			expected: undefined,
			leaseFree: true,
		});
		expect(empty.check).toMatchObject({ mismatch: false, expected: undefined });
		expect(empty.driver.switched).toEqual([]);

		// Actual is an existing file on disk: never switch to expected.
		const existingExpected = savedSession();
		const existingActual = join(dirname(existingExpected), "2026-11-03T03-00-00-000Z_dddd0000.jsonl");
		writeFileSync(existingActual, `${JSON.stringify({ type: "session", version: 3, id: "dddd0000", cwd: dir })}\n`);
		const existing = await runOpen(existingActual, { expected: existingExpected, leaseFree: true });
		expect(existing.check).toEqual({
			mismatch: true,
			expected: existingExpected,
			actual: existingActual,
			heal: "existing_file",
		});
		expect(existing.driver.switched).toEqual([]);

		// Lease not verified as free (absent or false): keep the mismatch and skip the switch.
		for (const leaseFree of [undefined, false] as const) {
			const leaseExpected = savedSession();
			const leaseActual = join(dirname(leaseExpected), "2026-12-16T00-00-00-000Z_fresh000.jsonl");
			const unverified = await runOpen(leaseActual, { expected: leaseExpected, leaseFree });
			expect(unverified.check).toEqual({
				mismatch: true,
				expected: leaseExpected,
				actual: leaseActual,
				heal: "skipped_lease",
			});
			expect(unverified.driver.switched).toEqual([]);
		}
	});

	/** Runs one turn on a fresh mailbox and returns its child's calls; nothing about the resume may be signalled. */
	async function quietTurn(reported: (sessionDir: string) => string | undefined): Promise<string[]> {
		const mailbox = resumeMailbox(reported);
		const row = msg("안녕", { originKey: RESUME_ORIGIN });
		await mailbox.enqueue(row);
		await mailbox.sweepIdle();
		expect(store.getInbound(row.platformMessageId)?.state).toBe("answered");
		expect(mismatchLogs()).toEqual([]);
		expect(mismatches).toEqual([]);
		return opened[0]?.calls ?? [];
	}

	test("the child opened the file to resume: no line, no notice, the turn runs as before", async () => {
		const expected = savedSession();
		expect(await quietTurn(() => expected)).toEqual(["openSession", P("안녕", RESUME_ORIGIN)]);
	});

	test("an empty epoch dir (nothing to resume): no line, no notice, the turn runs as before", async () => {
		const elsewhere = join(dir, "x.jsonl");
		expect(await quietTurn(() => elsewhere)).toEqual(["openSession", P("안녕", RESUME_ORIGIN)]);
	});

	test("a child that does not report its session file: no line, no notice, the turn runs as before", async () => {
		savedSession();
		expect(await quietTurn(() => undefined)).toEqual(["openSession", P("안녕", RESUME_ORIGIN)]);
	});

	test("a child that reports the resumed file's conversation id: no line, no notice (r46 F4)", async () => {
		const expected = savedSession();
		expect(await quietTurn(() => parseAgySessionStem(expected))).toEqual(["openSession", P("안녕", RESUME_ORIGIN)]);
	});

	test("an unpinned child that reports an unrelated conversation id: no line, no notice (r46 F4)", async () => {
		// An unpinned driver rebinds its pointer by design; the stale omp file was never a session it was asked
		// to open, so a bare id is never a mismatch without a pin.
		savedSession();
		expect(await quietTurn(() => "fake-87654321")).toEqual(["openSession", P("안녕", RESUME_ORIGIN)]);
	});

	test("a pinned resume whose child reports a different conversation id: one warn line and one notice (r46 F4)", async () => {
		const expected = savedSession();
		const mailbox = resumeMailbox(() => "fake-87654321");
		store.ensureOrigin(RESUME_ORIGIN, sessionDirFor(join(dir, "sessions"), RESUME_ORIGIN, 1));
		store.pinSessionFile(RESUME_ORIGIN, expected);
		await mismatchedTurn(mailbox, expected, "fake-87654321");
	});
});

/** Can deliver an event or a final at a moment the test picks; `abortGate` holds `abort()` until the test lets it return. */
class LoopDriver extends ListeningDriver {
	readonly #finals = new Set<(final: OmpFinal) => void>();
	readonly abortEntered = Promise.withResolvers<void>();
	abortGate: PromiseWithResolvers<void> | undefined;

	override onFinal(listener: (final: OmpFinal) => void): () => void {
		this.#finals.add(listener);
		const off = super.onFinal(listener);
		return () => {
			this.#finals.delete(listener);
			off();
		};
	}

	/** Test control: the child reports `final` now, through every subscriber. */
	emitFinal(final: OmpFinal): void {
		for (const listener of this.#finals) listener(final);
	}

	override async abort(): Promise<void> {
		if (this.abortGate === undefined) return super.abort();
		this.calls.push("abort");
		this.abortEntered.resolve();
		await this.abortGate.promise;
	}
}

describe("mailbox: tool repeat loop (stuck-loop)", () => {
	const LOOP_ORIGIN = "discord/dm/200000000000000011";
	let opened: LoopDriver[];

	/** `bun test` failing the same way: the i-th identical start/end pair. */
	const start = (i: number): OmpEvent => ({
		type: "tool_execution_start",
		toolCallId: `loop-${i}`,
		toolName: "bash",
		args: { command: "bun test" },
	});
	const end = (i: number): OmpEvent => ({
		type: "tool_execution_end",
		toolCallId: `loop-${i}`,
		toolName: "bash",
		result: { content: [{ type: "text", text: "1 fail" }], details: { durationMs: i } },
		isError: true,
	});
	const pairs = (n: number): OmpEvent[] => Array.from({ length: n }, (_, k) => [start(k + 1), end(k + 1)]).flat();

	/** Enqueues `text` on a fresh mailbox whose `Driver` child runs `options`: the mailbox, the row and the child. */
	async function loopTurn(options: FakeOmpDriverOptions, text = "테스트 고쳐", Driver = LoopDriver) {
		const mailbox = directMailbox(LOOP_ORIGIN, {
			driverFactory: (_origin, sessionDir) => {
				const driver = new Driver({ ...options, sessionDir, store: sessionStore });
				opened.push(driver);
				return driver;
			},
		});
		const row = msg(text, { originKey: LOOP_ORIGIN });
		await mailbox.enqueue(row);
		return { mailbox, row, driver: opened[0] as LoopDriver };
	}

	const loopBodies = () => store.listDeliveries({ originKey: LOOP_ORIGIN }).map((d) => d.body);

	/** `row`'s turn was steered `steers` times, then aborted as a stuck loop of `count` `toolName` calls: its one body. */
	function expectStuckLoop(row: InboundRecord, driver: LoopDriver, steers: number, toolName: string, count: number) {
		expect(driver.calls.filter((c) => c.startsWith("steer:"))).toHaveLength(steers);
		expect(driver.calls).toContain("abort");
		const cancels = logLines.filter((line) => line.includes("stuck_loop_cancel"));
		expect(cancels).toHaveLength(1);
		expect(cancels[0]).toContain(`tool=${toolName}`);
		expect(cancels[0]).toContain(`count=${count}`);
		expect(store.getInbound(row.platformMessageId)?.state).toBe("failed_notified");
		const raw = new Database(join(dir, "jabbu.db"), { readonly: true });
		try {
			expect(
				raw.query("SELECT fail_reason AS reason FROM inbound WHERE platform_message_id = ?").get(row.platformMessageId),
			).toEqual({ reason: "stuck_loop" });
		} finally {
			raw.close();
		}
		const bodies = loopBodies();
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).toStartWith("[turn failed] stuck-loop: ");
		return bodies[0];
	}

	beforeEach(() => {
		opened = [];
	});

	test("the same call six times: one steer at the 3rd, then abort and a stuck-loop failure at the 6th", async () => {
		const { mailbox, row, driver } = await loopTurn({ holdTurns: true, events: pairs(6) });
		await untilFinal(mailbox, driver, () => {});
		expectStuckLoop(row, driver, 1, "bash", 6);
	});

	test("a turn that finishes on its own right after the 3rd repeat is not steered: the final arrived before the queued steer ran", async () => {
		const { mailbox, row, driver } = await loopTurn({ events: pairs(3) });
		await untilFinal(mailbox, driver, () => {});
		// Steering an idle child would start a phantom run whose final is never tracked.
		expect(driver.calls.filter((c) => c.startsWith("steer:"))).toHaveLength(0);
		expect(store.getInbound(row.platformMessageId)?.state).toBe("answered");
		expect(loopBodies()).toEqual([`ECHO ${turn("테스트 고쳐", LOOP_ORIGIN)}`]);
	});

	test("a normal final that lands before the loop abort settles the turn once, as answered", async () => {
		const { mailbox, row, driver } = await loopTurn({ events: [...pairs(5), start(6)] });
		// The 6th end arrives right behind the final: the mailbox has queued the final's settlement first.
		await untilFinal(mailbox, driver, () => {
			driver.onFinal(() => driver.emitEvent(end(6)));
		});
		expect(driver.calls).not.toContain("abort");
		expect(logLines.some((line) => line.includes("stuck_loop_cancel"))).toBe(false);
		expect(store.getInbound(row.platformMessageId)?.state).toBe("answered");
		expect(loopBodies()).toEqual([`ECHO ${turn("테스트 고쳐", LOOP_ORIGIN)}`]);
	});

	test("a completed final that lands while the abort is awaited settles the turn as answered, not as stuck-loop", async () => {
		const { mailbox, row, driver } = await loopTurn({ holdTurns: true, events: pairs(6) });
		driver.abortGate = Promise.withResolvers<void>();
		await within(driver.abortEntered.promise, 2000, "the stuck-loop abort to start");
		const opRef = store.getInbound(row.platformMessageId)?.opRef ?? "missing";
		driver.emitFinal({ opRef, status: "completed", text: "정상 완료 답" });
		driver.abortGate.resolve();
		await mailbox.sweepIdle();
		expect(store.getInbound(row.platformMessageId)?.state).toBe("answered");
		const bodies = loopBodies();
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).toContain("정상 완료 답");
		expect(bodies.some((body) => body.includes("stuck-loop"))).toBe(false);
	});

	test("a final that already arrived before the queued stuck abort runs skips stuck_loop_cancel and abort", async () => {
		const { mailbox, row, driver } = await loopTurn({ holdTurns: true, events: [...pairs(5), start(6)] });
		const sixth = Promise.withResolvers<void>();
		driver.onEvent((event) => {
			if (event.type === "tool_execution_start" && event.toolCallId === "loop-6") sixth.resolve();
		});
		await within(sixth.promise, 2000, "the 6th repeated call to start");
		// The 6th end queues the stuck abort; the final then lands synchronously, before that queued abort runs.
		driver.emitEvent(end(6));
		const opRef = store.getInbound(row.platformMessageId)?.opRef ?? "missing";
		driver.emitFinal({ opRef, status: "completed", text: "정상 완료 답" });
		await mailbox.sweepIdle();
		expect(driver.calls).not.toContain("abort");
		expect(logLines.some((line) => line.includes("stuck_loop_cancel"))).toBe(false);
		expect(store.getInbound(row.platformMessageId)?.state).toBe("answered");
	});

	test("qa50b K-2: an abort that throws stops the child before the turn is settled as failed", async () => {
		const stopped = Promise.withResolvers<void>();
		class AbortFailingDriver extends LoopDriver {
			override async abort(): Promise<void> {
				this.calls.push("abort");
				throw new Error("abort rpc timed out");
			}
			override async stop(): Promise<void> {
				stopped.resolve();
				await super.stop();
			}
		}
		const { mailbox, row } = await loopTurn({ holdTurns: true, events: pairs(6) }, "테스트 고쳐", AbortFailingDriver);
		expect(
			await within(
				stopped.promise.then(() => "stopped"),
				2000,
				"the child to stop",
			),
		).toBe("stopped");
		await mailbox.sweepIdle();
		expect(store.getInbound(row.platformMessageId)?.state).toBe("failed_notified");
	});

	test("steer message carries redacted argument and result summaries", async () => {
		const steered = Promise.withResolvers<string>();
		class SteerSignalDriver extends LoopDriver {
			override async steer(text: string): Promise<void> {
				await super.steer(text);
				steered.resolve(text);
			}
		}
		const secretCalls = Array.from({ length: 3 }, (_, k): OmpEvent[] => [
			{
				type: "tool_execution_start",
				toolCallId: `sec-${k}`,
				toolName: "fetch",
				args: { url: "https://api.example.com", token: "ghp_1234567890abcdefghij" },
			},
			{
				type: "tool_execution_end",
				toolCallId: `sec-${k}`,
				toolName: "fetch",
				result: { content: [{ type: "text", text: "error\nAuthorization: Bearer top-secret-bearer-token" }] },
				isError: true,
			},
		]).flat();
		const { mailbox, row, driver } = await loopTurn(
			{ holdTurns: true, events: secretCalls },
			"호출 확인",
			SteerSignalDriver,
		);
		const steerText = await steered.promise;
		expect(steerText).toContain("- 인자: ");
		expect(steerText).toContain('"token":"[REDACTED]"');
		expect(steerText).toContain("- 결과: error Authorization: [REDACTED]");
		expect(steerText).not.toContain("ghp_1234567890abcdefghij");
		expect(steerText).not.toContain("top-secret-bearer-token");
		await untilFinal(mailbox, driver, () => driver.release());
		expect(store.getInbound(row.platformMessageId)?.state).toBe("answered");
	});

	test("files read again after an auto-compaction that compacted are no loop; a skipped one changes nothing", async () => {
		const reads = (round: string): OmpEvent[] =>
			["a.ts", "b.ts", "c.ts", "d.ts"].flatMap((path) => [
				{ type: "tool_execution_start", toolCallId: `${round}-${path}`, toolName: "read", args: { path } },
				{
					type: "tool_execution_end",
					toolCallId: `${round}-${path}`,
					toolName: "read",
					result: { content: [{ type: "text", text: `same-${path}` }] },
				},
			]);
		const compacted: OmpEvent = { type: "auto_compaction_end", aborted: false, result: { tokensBefore: 210_000 } };
		const skipped: OmpEvent = { type: "auto_compaction_end", aborted: false, skipped: true };
		const fifth = reads("5").slice(0, 2);
		const events = [
			...reads("1"),
			compacted,
			...reads("2"),
			compacted,
			...reads("3"),
			skipped,
			...reads("4"),
			...fifth,
		];
		const { mailbox, row, driver } = await loopTurn({ holdTurns: true, events }, "압축 뒤 다시 읽기");
		await untilFinal(mailbox, driver, () => driver.release());
		expect(store.getInbound(row.platformMessageId)?.state).toBe("answered");
		// Only the third read since the last real compaction is a repeat.
		expect(logLines.filter((line) => line.includes("stuck_loop"))).toHaveLength(1);
		expect(logLines.some((line) => line.includes("stuck_loop_steer"))).toBe(true);
	});

	test("aborts on 4th distinct repeated loop after 3 steers and logs steeredCount", async () => {
		const fourLoops = [
			{ toolName: "read", args: { path: "a.ts" }, text: "same-a" },
			{ toolName: "read", args: { path: "b.ts" }, text: "same-b" },
			{ toolName: "bash", args: { command: "pwd" }, text: "same-c" },
			{ toolName: "grep", args: { pattern: "needle" }, text: "same-d" },
		].flatMap(({ toolName, args, text }, group) =>
			Array.from({ length: 3 }, (_, i): OmpEvent[] => [
				{ type: "tool_execution_start", toolCallId: `cap-${group}-${i}`, toolName, args },
				{
					type: "tool_execution_end",
					toolCallId: `cap-${group}-${i}`,
					toolName,
					result: { content: [{ type: "text", text }] },
				},
			]).flat(),
		);
		const { mailbox, row, driver } = await loopTurn({ holdTurns: true, events: fourLoops }, "반복 중단");
		await untilFinal(mailbox, driver, () => {});
		expect(expectStuckLoop(row, driver, 3, "grep", 3)).toContain("(턴당 반복 경고 3회 초과)");
		expect(logLines.some((line) => line.includes("stuck_loop_cancel") && line.includes("steeredCount=3"))).toBe(true);
	});
});

describe("mailbox: an owner message answers the origin's one open omp dialog", () => {
	const DIALOG_ORIGIN = "discord/dm/200000000000000007";
	let answers: string[];
	let ambiguous: Array<{ originKey: string; threadRef: string }>;
	let open: number;
	/** False: the open card closes before reading the message (a click got there first). */
	let reads: boolean;
	let opened: FakeOmpDriver[];

	/** Enqueues the lead turn on a fresh dialog mailbox: the mailbox, the lead row and its held child. */
	async function leadTurn(extra: Partial<MailboxDeps> = {}) {
		const mailbox = directMailbox(DIALOG_ORIGIN, {
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ holdTurns: true, sessionDir, store: sessionStore });
				opened.push(driver);
				return driver;
			},
			dialogs: {
				open: (originKey) => (originKey === DIALOG_ORIGIN ? open : 0),
				answer: async (originKey, text) => {
					if (originKey !== DIALOG_ORIGIN || open !== 1) return false;
					open = 0;
					if (!reads) return false;
					answers.push(text);
					return true;
				},
				ambiguous: (info) => ambiguous.push(info),
			},
			...extra,
		});
		const lead = msg("배포 준비해", { originKey: DIALOG_ORIGIN });
		await mailbox.enqueue(lead);
		return { mailbox, lead, driver: opened[0] as FakeOmpDriver };
	}

	beforeEach(() => {
		answers = [];
		ambiguous = [];
		open = 0;
		reads = true;
		opened = [];
	});

	/** The owner's reply answered the open dialog: not steered, dispatched inside the lead's turn. */
	function expectAnsweredByReply(driver: FakeOmpDriver, lead: InboundRecord, reply: InboundRecord): void {
		expect(answers).toEqual(["B로 가자"]);
		expect(driver.calls.filter((c) => c.startsWith("steer:"))).toEqual([]);
		const row = store.getInbound(reply.platformMessageId);
		expect(row?.state).toBe("dispatched");
		expect(row?.opRef).toBe(store.getInbound(lead.platformMessageId)?.opRef ?? "missing");
	}

	test("one open dialog: the message becomes its answer, is not steered, and is answered with the turn", async () => {
		const { mailbox, lead, driver } = await leadTurn();
		open = 1;
		const reply = msg("B로 가자", { originKey: DIALOG_ORIGIN, threadRef: lead.threadRef });
		await mailbox.enqueue(reply);
		expectAnsweredByReply(driver, lead, reply);
		await untilFinal(mailbox, driver, () => driver.release());
		expect(store.getInbound(reply.platformMessageId)?.state).toBe("answered");
	});

	test("the daemon's path (recordInbound, then resumePending) answers the one open dialog instead of steering", async () => {
		const { mailbox, lead, driver } = await leadTurn();
		open = 1;
		const reply = msg("B로 가자", { originKey: DIALOG_ORIGIN, threadRef: lead.threadRef });
		store.recordInbound({
			originKey: DIALOG_ORIGIN,
			platformMessageId: reply.platformMessageId,
			textRef: reply.text,
			threadRef: reply.threadRef,
		});
		await mailbox.resumePending();
		expectAnsweredByReply(driver, lead, reply);
	});

	test("a message the closing card never read is steered into the turn, not dropped", async () => {
		const { mailbox, lead, driver } = await leadTurn();
		open = 1;
		reads = false;
		const reply = msg("그리고 테스트도", { originKey: DIALOG_ORIGIN, threadRef: lead.threadRef });
		await mailbox.enqueue(reply);
		expect(answers).toEqual([]);
		expect(driver.calls.filter((c) => c.startsWith("steer:"))).toEqual([S("그리고 테스트도", DIALOG_ORIGIN)]);
		expect(store.getInbound(reply.platformMessageId)?.state).toBe("dispatched");
		expect(logLines.some((line) => line.includes("dialog_reply_unconsumed"))).toBe(true);
	});

	test("two open dialogs: the message is not consumed, the owner is told once, and it is steered as before", async () => {
		const { mailbox, lead, driver } = await leadTurn();
		open = 2;
		await mailbox.enqueue(msg("B로 가자", { originKey: DIALOG_ORIGIN, threadRef: lead.threadRef }));
		expect(answers).toEqual([]);
		expect(ambiguous).toEqual([{ originKey: DIALOG_ORIGIN, threadRef: lead.threadRef }]);
		expect(driver.calls.filter((c) => c.startsWith("steer:"))).toEqual([S("B로 가자", DIALOG_ORIGIN)]);
	});

	test("an injected message never answers the open dialog: the card stays open and it takes the normal path", async () => {
		const { mailbox, lead, driver } = await leadTurn();
		open = 1;
		const injected = msg("B로 가자", { originKey: DIALOG_ORIGIN, threadRef: lead.threadRef, injected: true });
		await mailbox.enqueue(injected);
		expect(answers).toEqual([]);
		expect(open).toBe(1);
		expect(store.getInbound(injected.platformMessageId)?.injected).toBe(true);
		expect(driver.calls.filter((c) => c.startsWith("steer:"))).toEqual([S("B로 가자", DIALOG_ORIGIN)]);
		// The owner's own message still answers the card that stayed open.
		const reply = msg("A로 가자", { originKey: DIALOG_ORIGIN, threadRef: lead.threadRef });
		await mailbox.enqueue(reply);
		expect(answers).toEqual(["A로 가자"]);
		expect(store.getInbound(reply.platformMessageId)?.injected).toBe(false);
	});

	test("the daemon's path: an injected row recorded, then resumePending, leaves the dialog open", async () => {
		const { mailbox, lead, driver } = await leadTurn();
		open = 1;
		store.recordInbound({
			originKey: DIALOG_ORIGIN,
			platformMessageId: "inject-1",
			textRef: "B로 가자",
			threadRef: lead.threadRef,
			injected: true,
		});
		await mailbox.resumePending();
		expect(answers).toEqual([]);
		expect(open).toBe(1);
		expect(driver.calls.filter((c) => c.startsWith("steer:"))).toEqual([S("B로 가자", DIALOG_ORIGIN)]);
	});

	test("a command is never taken as a dialog answer", async () => {
		const { mailbox, lead } = await leadTurn();
		open = 1;
		await mailbox.enqueue(msg("/status-jabbu", { originKey: DIALOG_ORIGIN, threadRef: lead.threadRef }));
		expect(answers).toEqual([]);
	});

	test("the owner cancelling the open dialog (`취소`) ends omp's aborted turn as answered: one stop line, no failure", async () => {
		const { mailbox, lead, driver } = await leadTurn();
		open = 1;
		const reply = msg("취소", { originKey: DIALOG_ORIGIN, threadRef: lead.threadRef });
		await mailbox.enqueue(reply);
		expect(answers).toEqual(["취소"]);
		await untilFinal(mailbox, driver, () => void driver.abort());
		const states = [lead, reply].map((row) => store.getInbound(row.platformMessageId)?.state);
		expect(states).toEqual(["answered", "answered"]);
		expect(store.listDeliveries({ originKey: DIALOG_ORIGIN }).map((d) => d.body)).toEqual([DIALOG_CANCELLED_LINE]);
	});

	test("an aborted turn whose dialog got an ordinary answer is still a failure", async () => {
		const { mailbox, lead, driver } = await leadTurn();
		open = 1;
		const reply = msg("B로 가자", { originKey: DIALOG_ORIGIN, threadRef: lead.threadRef });
		await mailbox.enqueue(reply);
		await untilFinal(mailbox, driver, () => void driver.abort());
		const states = [lead, reply].map((row) => store.getInbound(row.platformMessageId)?.state);
		expect(states).toEqual(["failed_notified", "failed_notified"]);
	});

	test("a cancelled turn aborted with an error (cost cap) is still a failure", async () => {
		const { mailbox, lead, driver } = await leadTurn({ costCap: () => ({ turnUsd: 1 }) });
		open = 1;
		const reply = msg("취소", { originKey: DIALOG_ORIGIN, threadRef: lead.threadRef });
		await mailbox.enqueue(reply);
		expect(answers).toEqual(["취소"]);
		const usage: OmpEvent = {
			type: "message_end",
			message: { role: "assistant", content: [], usage: { input: 10, output: 1, cost: { total: 3.2 } } },
		};
		await untilFinal(mailbox, driver, () => driver.emitTestEvent(usage));
		const states = [lead, reply].map((row) => store.getInbound(row.platformMessageId)?.state);
		expect(states).toEqual(["failed_notified", "failed_notified"]);
		expect(store.listDeliveries({ originKey: DIALOG_ORIGIN }).map((d) => d.body)).not.toContain(DIALOG_CANCELLED_LINE);
	});

	test("a `취소` reply the closing card never consumed leaves the aborted turn a failure", async () => {
		const { mailbox, lead, driver } = await leadTurn();
		open = 1;
		reads = false;
		const reply = msg("취소", { originKey: DIALOG_ORIGIN, threadRef: lead.threadRef });
		await mailbox.enqueue(reply);
		expect(answers).toEqual([]);
		expect(logLines.some((line) => line.includes("dialog_reply_unconsumed"))).toBe(true);
		await untilFinal(mailbox, driver, () => void driver.abort());
		const states = [lead, reply].map((row) => store.getInbound(row.platformMessageId)?.state);
		expect(states).toEqual(["failed_notified", "failed_notified"]);
		expect(store.listDeliveries({ originKey: DIALOG_ORIGIN }).map((d) => d.body)).not.toContain(DIALOG_CANCELLED_LINE);
	});

	test("a cancelled turn does not raise the consecutive failure count: the next failure is the first", async () => {
		const seen: TurnFailureEscalation[] = [];
		const { mailbox, lead, driver } = await leadTurn({
			escalateAfter: 1,
			onEscalate: (info) => seen.push(info),
		});
		open = 1;
		const reply = msg("취소", { originKey: DIALOG_ORIGIN, threadRef: lead.threadRef });
		await mailbox.enqueue(reply);
		await untilFinal(mailbox, driver, () => void driver.abort());
		expect(store.getInbound(lead.platformMessageId)?.state).toBe("answered");
		expect(seen).toEqual([]);
		const next = msg("다시 해 봐", { originKey: DIALOG_ORIGIN, threadRef: lead.threadRef });
		await mailbox.enqueue(next);
		await untilFinal(mailbox, driver, () => void driver.abort());
		expect(store.getInbound(next.platformMessageId)?.state).toBe("failed_notified");
		expect(seen.map((info) => info.failures)).toEqual([1]);
	});
});

describe("inbound.injected migration", () => {
	const injectedColumn = (path: string) => {
		const db = new Database(path, { readonly: true });
		try {
			return (db.query("PRAGMA table_info(inbound)").all() as Array<{ name: string; dflt_value: string | null }>).find(
				(column) => column.name === "injected",
			);
		} finally {
			db.close();
		}
	};
	const rawInjected = (path: string, id: string) => {
		const db = new Database(path, { readonly: true });
		try {
			return (db.query("SELECT injected FROM inbound WHERE platform_message_id = ?").get(id) as { injected: number })
				.injected;
		} finally {
			db.close();
		}
	};

	test("a current-shaped ledger without the column gets it added, its rows at 0", () => {
		const path = join(dir, "no-injected.db");
		const before = openBotStore(path, clock);
		before.ensureOrigin(ORIGIN, "sess/e1");
		before.recordInbound({ originKey: ORIGIN, platformMessageId: "old-1", textRef: "old", threadRef: "old-1" });
		before.close();
		const raw = new Database(path);
		raw.run("ALTER TABLE inbound DROP COLUMN injected");
		raw.close();
		expect(injectedColumn(path)).toBeUndefined();
		const migrated = openBotStore(path, clock);
		extras.push(migrated);
		expect(injectedColumn(path)?.dflt_value).toBe("0");
		expect(rawInjected(path, "old-1")).toBe(0);
		expect(migrated.getInbound("old-1")?.injected).toBe(false);
		migrated.recordInbound({ originKey: ORIGIN, platformMessageId: "new-1", textRef: "new", injected: true });
		expect(migrated.getInbound("new-1")?.injected).toBe(true);
	});

	test("a pre-uncertain ledger (rebuilt on open) keeps the added column, its rows at 0", () => {
		const path = join(dir, "pre-uncertain.db");
		const old = new Database(path, { create: true, strict: true });
		old.run(`
			CREATE TABLE origins (origin_key TEXT PRIMARY KEY, epoch INTEGER NOT NULL, session_dir TEXT NOT NULL, updated_at INTEGER NOT NULL);
			CREATE TABLE inbound (
				inbound_id INTEGER PRIMARY KEY AUTOINCREMENT,
				platform_message_id TEXT NOT NULL UNIQUE,
				origin_key TEXT NOT NULL REFERENCES origins(origin_key),
				epoch INTEGER NOT NULL,
				text_ref TEXT NOT NULL,
				state TEXT NOT NULL DEFAULT 'pending',
				created_at INTEGER NOT NULL,
				dispatched_at INTEGER,
				op_ref TEXT,
				entry_cursor TEXT
			);
			INSERT INTO origins VALUES ('${ORIGIN}', 1, 'sess/e1', 1);
			INSERT INTO inbound (platform_message_id, origin_key, epoch, text_ref, created_at) VALUES ('old-1', '${ORIGIN}', 1, 'old', 1);
		`);
		old.close();
		const migrated = openBotStore(path, clock);
		extras.push(migrated);
		expect(injectedColumn(path)).toBeDefined();
		expect(rawInjected(path, "old-1")).toBe(0);
		expect(migrated.getInbound("old-1")?.injected).toBe(false);
	});
});

describe("mailbox + real ApprovalBroker: a message outside a select's options", () => {
	const ORIGIN_KEY = "discord/dm/200000000000000008";
	const OTHER = "Other (type your own)";
	let opened: FakeOmpDriver[];
	let broker: ApprovalBroker;
	let posts: string[];
	let requested: Array<() => void>;
	let requests: number;

	/** Enqueues the lead turn on a fresh mailbox backed by the real broker, then omp asks a select of `options`. */
	async function selectTurn(options: string[]) {
		const mailbox = directMailbox(ORIGIN_KEY, {
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ holdTurns: true, sessionDir, store: sessionStore });
				opened.push(driver);
				return driver;
			},
			onTurnSettled: (info) => broker.dropInput(info.originKey, "turn_ended"),
			dialogs: {
				open: (originKey) => broker.openDialogs(originKey),
				answer: (originKey, text) => broker.answerDialog(originKey, text),
				ambiguous: () => undefined,
			},
		});
		const lead = msg("배포 준비해", { originKey: ORIGIN_KEY });
		await mailbox.enqueue(lead);
		const driver = opened[0] as FakeOmpDriver;
		const select = ask(mailbox, { method: "select", id: "s1", title: "방식", options });
		await cardOpen(1);
		return { mailbox, lead, driver, select };
	}

	/** The fake driver's side: omp's dialog answerer, backed by the real broker. */
	function ask(mailbox: OriginMailbox, request: OmpDialogRequest, signal = new AbortController().signal) {
		const origin = {
			originKey: ORIGIN_KEY,
			channel: "200000000000000008",
			threadTs: "700000000000000001",
			opRef: mailbox.turnOpRef,
		};
		return answerDialog(broker, origin, request, signal);
	}

	/** Resolves once the n-th choice card is registered (the broker logs it right after). */
	function cardOpen(n: number): Promise<void> {
		if (requests >= n) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		requested.push(() => requests >= n && resolve());
		return promise;
	}

	beforeEach(() => {
		opened = [];
		posts = [];
		requested = [];
		requests = 0;
		const port: ChannelPort = {
			platform: "discord",
			post: async (target, msg) => {
				posts.push(msg.text);
				return {
					platform: "discord",
					conversationId: target.conversationId,
					messageId: String(800_000_000_000_000_000n + BigInt(posts.length)),
				};
			},
			edit: async () => undefined,
			react: async () => undefined,
			uploadFile: async () => ({ fileId: "F1" }),
			permalink: async () => undefined,
			mentionUser: (userId) => `<@${userId}>`,
		};
		broker = new ApprovalBroker({
			timezone: "Asia/Seoul",
			channels: registryOf(port),
			ownerUserId: "100000000000000001",
			log: createLogger({
				sink: (line) => {
					if (!line.includes("choice_requested")) return;
					requests += 1;
					for (const check of requested) check();
				},
				clock,
				redact,
			}),
			store,
			clock,
		});
	});

	test("with an Other row: dispatched with the turn's opRef; the driver gets the Other row, then the text as input", async () => {
		const { mailbox, lead, driver, select } = await selectTurn(["a", "b", "c", "d", OTHER]);
		const reply = msg("먼저 분석부터 보여줘", { originKey: ORIGIN_KEY, threadRef: lead.threadRef });
		await mailbox.enqueue(reply);
		expect(await select).toEqual({ value: OTHER });
		const row = store.getInbound(reply.platformMessageId);
		expect(row?.state).toBe("dispatched");
		expect(row?.opRef).toBe(store.getInbound(lead.platformMessageId)?.opRef ?? "missing");
		expect(driver.calls.filter((c) => c.startsWith("steer:"))).toEqual([]);
		// omp's next request is the input behind the Other row: answered without a card.
		expect(await ask(mailbox, { method: "input", id: "i1", title: "방식" })).toEqual({ value: "먼저 분석부터 보여줘" });
		expect(posts).toHaveLength(1);
		await untilFinal(mailbox, driver, () => driver.release());
	});

	test("a text held behind the Other row is dropped when its turn settles: the next turn's input opens a card", async () => {
		const { mailbox, lead, driver, select } = await selectTurn(["a", OTHER]);
		await mailbox.enqueue(msg("보류될 글", { originKey: ORIGIN_KEY, threadRef: lead.threadRef }));
		expect(await select).toEqual({ value: OTHER });
		await untilFinal(mailbox, driver, () => driver.release());
		const next = msg("다음 일", { originKey: ORIGIN_KEY });
		await mailbox.enqueue(next);
		const input = ask(mailbox, { method: "input", id: "i1", title: "방식" });
		await cardOpen(2);
		expect(broker.openDialogs(ORIGIN_KEY)).toBe(1);
		expect(await broker.answerDialog(ORIGIN_KEY, "직접 쓴 글")).toBe(true);
		expect(await input).toEqual({ value: "직접 쓴 글" });
		await untilFinal(mailbox, opened.at(-1) as FakeOmpDriver, () => (opened.at(-1) as FakeOmpDriver).release());
	});

	test("without an Other row: the message is steered, the card stays open and a number still answers", async () => {
		const { mailbox, lead, driver, select } = await selectTurn(["a", "b", "c"]);
		const reply = msg("먼저 분석부터 보여줘", { originKey: ORIGIN_KEY, threadRef: lead.threadRef });
		await mailbox.enqueue(reply);
		expect(driver.calls.filter((c) => c.startsWith("steer:"))).toEqual([S("먼저 분석부터 보여줘", ORIGIN_KEY)]);
		expect(broker.openDialogs(ORIGIN_KEY)).toBe(1);
		expect(await broker.answerDialog(ORIGIN_KEY, "2")).toBe(true);
		expect(await select).toEqual({ value: "b" });
		await untilFinal(mailbox, driver, () => driver.release());
	});
});

describe("mailbox: a child started before a peer bot wrote in its conversation", () => {
	test("is kept; the notice leads the first prompted turn after the taint, survives a failed prompt, then is gone", async () => {
		await routeSettled("first");
		const driver = drivers[0] as SteerFailingDriver;
		store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: "peer-1",
			textRef: "peer",
			threadRef: "peer-1",
			peerUserId: "100000000000000077",
		});

		// Both queued turns (the peer's and the owner's) fail at the prompt: no notice reached the child yet.
		driver.stale = true;
		await router.route(msg("second"));
		expect(logLines.filter((line) => line.includes("event=dispatch_failed"))).toHaveLength(2);
		driver.stale = false;

		const notice = peerTouchedTurnNotice(ORIGIN);
		const prompts = () => driver.calls.filter((c) => c.startsWith("prompt:")).map((c) => c.slice("prompt:".length));
		await routeSettled("third");
		const [, told] = prompts();
		expect(told?.startsWith(`${turnHead(ORIGIN)}${notice}\n\n`)).toBe(true);
		expect(isTurnPromptFor(told ?? "", "third")).toBe(true);

		await routeSettled("fourth");
		expect(prompts()).toEqual([turn("first"), told ?? "", turn("fourth")]);
		expect(drivers).toHaveLength(1);
	});

	test("a child without host tools (agy) is kept and gets no notice", async () => {
		hostTools = false;
		router = buildRouter();
		const mailbox = router.mailbox(ORIGIN);
		await routeSettled("first");
		store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: "peer-1",
			textRef: "peer",
			threadRef: "peer-1",
			peerUserId: "100000000000000077",
		});
		await mailbox.resumePending();
		await mailbox.sweepIdle();
		await routeSettled("second");
		const prompts = (drivers[0]?.calls ?? []).filter((c) => c.startsWith("prompt:"));
		expect(prompts).toEqual([P("first"), P("peer"), P("second")]);
		expect(drivers).toHaveLength(1);
	});
});

describe("mailbox: a peer bot's failed turn answers that bot", () => {
	const PEER = "100000000000000077";
	const BOT = "500000000000000000";
	const notice = `<@${BOT}> <@${PEER}> 응답 실패(Cloud Code Assist stream ended) — 시간을 두고 다시 요청하거나 오너에게 알려 주세요`;
	let seq = 0;

	/** A peer bot's row as the root of the next fresh thread. */
	const peerRow = (text: string) => recordPeerRoot(`7000000000000009${String(++seq).padStart(2, "0")}`, text);
	/** The one-line failure notice that mentions the peer, then this bot. */
	const failedNotice = (reason: string) =>
		`<@${PEER}> <@${BOT}> 응답 실패(${reason}) — 시간을 두고 다시 요청하거나 오너에게 알려 주세요`;

	beforeEach(() => {
		threadBot = { id: BOT };
		router = buildRouter();
	});

	test("AC-10: a failed turn: one line naming the peer, then this bot; reason redacted and cut to 80", async () => {
		driverOptions = { holdTurns: true };
		const { origin, threadRef } = peerRow(`<@${BOT}> 이 계획 검토해 줘`);
		const mailbox = router.mailbox(origin);
		await mailbox.resumePending();
		const driver = drivers.at(-1) as SteerFailingDriver;
		const reason = `stream ended token=xoxb-TEST-0abc\n${"긴 사유 ".repeat(40)}`;
		await untilFinal(mailbox, driver, () => driver.failTurn(reason));
		const [body, ...rest] = threadBodies(threadRef);
		expect(rest).toEqual([]);
		expect(body).toStartWith(`<@${PEER}> <@${BOT}> 응답 실패(stream ended token=[REDACTED] 긴 사유`);
		expect(body).toEndWith("…) — 시간을 두고 다시 요청하거나 오너에게 알려 주세요");
		expect(body).not.toContain("[turn failed]");
		expect(body).not.toContain("\n");
		expect(body).not.toContain("xoxb-TEST");
		const shown = body?.slice(body.indexOf("응답 실패(") + "응답 실패(".length, body.lastIndexOf(") — ")) ?? "";
		expect([...shown]).toHaveLength(80);
	});

	test("AC-10: omp exiting mid-turn and a dispatch that cannot start answer the peer the same way", async () => {
		driverOptions = { holdTurns: true };
		const exited = peerRow(`<@${BOT}> 하나`);
		const mailbox = router.mailbox(exited.origin);
		await mailbox.resumePending();
		(drivers.at(-1) as SteerFailingDriver).crash(137);
		await mailbox.sweepIdle();
		expect(threadBodies(exited.threadRef)).toEqual([failedNotice("omp_exited code=137")]);

		driverOptions = { startError: new OmpDriverError("omp_executable_missing", "no omp") };
		const refused = peerRow(`<@${BOT}> 둘`);
		await router.mailbox(refused.origin).resumePending();
		expect(threadBodies(refused.threadRef)).toEqual([failedNotice("omp_executable_missing")]);
	});

	test("AC-10: before the bot id is known the notice names the peer alone", async () => {
		threadBot = { id: undefined };
		driverOptions = { startError: new OmpDriverError("omp_executable_missing", "no omp") };
		const { origin, threadRef } = peerRow(`<@${BOT}> 셋`);
		await router.mailbox(origin).resumePending();
		expect(threadBodies(threadRef)).toEqual([
			`<@${PEER}> 응답 실패(omp_executable_missing) — 시간을 두고 다시 요청하거나 오너에게 알려 주세요`,
		]);
	});

	test("AC-12: a peer turn opened by a failure notice fails without a mention; a text with only one half still mentions", async () => {
		driverOptions = { startError: new OmpDriverError("omp_executable_missing", "no omp") };
		const looped = peerRow(notice);
		await router.mailbox(looped.origin).resumePending();
		expect(threadBodies(looped.threadRef)).toEqual(["[turn failed] omp_executable_missing — 다시 보내 주세요"]);

		for (const half of [`<@${BOT}> 응답 실패(어제 건) 다시 볼래?`, `<@${BOT}> 이건 직접 검토해 주세요`]) {
			const { origin, threadRef } = peerRow(half);
			await router.mailbox(origin).resumePending();
			expect(threadBodies(threadRef)).toEqual([failedNotice("omp_executable_missing")]);
		}
	});

	test("AC-11: the owner's failed turn keeps the plain notice even with a thread source", async () => {
		driverOptions = { startError: new OmpDriverError("omp_executable_missing", "no omp") };
		await router.route(msg("owner ask"));
		expect(delivered()).toEqual(["[turn failed] omp_executable_missing — 다시 보내 주세요"]);
	});
});

describe("mailbox: prompt cache monitor", () => {
	const MIN = 60_000;
	const MODEL = "claude-opus-5-5";
	/** omp's `message_end` of an assistant call with its usage (cache write priced like Opus: $6.25 per million). */
	const usageEvent = (cacheRead: number, cacheWrite: number): OmpEvent => ({
		type: "message_end",
		message: {
			role: "assistant",
			content: [],
			provider: "anthropic",
			model: MODEL,
			usage: { input: 3, output: 5, cacheRead, cacheWrite, cost: { cacheWrite: cacheWrite * 6.25e-6 } },
		},
	});
	let events: OmpEvent[];
	const cacheMissLogs = () => logLines.filter((line) => line.includes("event=cache_miss"));
	const monitorId = () =>
		store.monitors.addMonitor({
			name: "retro",
			trigger: { kind: "cron", schedule: "0 23 * * *", timezone: "UTC" },
			instruction: "x",
			overlap: "queue",
			enabled: true,
		}).id;

	beforeEach(() => {
		events = [];
		driverOptions = { holdTurns: true, events };
	});

	/** One finished turn on `origin`: its usage events and its final have been handled. */
	async function turn(text: string, origin = ORIGIN): Promise<InboundRecord> {
		const record = msg(text, { originKey: origin });
		await router.route(record);
		const driver = drivers.at(-1);
		if (driver === undefined) throw new Error("no driver");
		await untilFinal(router.mailbox(origin), driver, () => driver.release());
		return record;
	}

	/** Stops the origin's child by the idle sweep, so the next turn starts a new one. */
	async function restartChild(origin = ORIGIN, idleMs = IDLE_STOP_MS): Promise<void> {
		clock.advance(idleMs);
		expect(await router.mailbox(origin).sweepIdle()).toBe(true);
	}

	/** A saved session of `origin` epoch 1 whose last entry is an assistant message (with `usage`, if given) at `at`. */
	function seedSession(origin: string, at: number, usage?: { cacheRead: number; cacheWrite: number }): void {
		const sessionDir = sessionDirFor(join(dir, "sessions"), origin, 1);
		sessionStore.open(sessionDir);
		const session = sessionStore.sessions.get(sessionDir);
		if (session === undefined) throw new Error("no session");
		session.entries.push({
			id: "e3",
			parentId: "e2",
			type: "message",
			timestamp: new Date(at).toISOString(),
			message: {
				role: "assistant",
				content: [{ type: "text", text: "이전 답" }],
				stopReason: "stop",
				...(usage === undefined
					? {}
					: {
							provider: "anthropic",
							model: MODEL,
							usage: { input: 3, output: 5, ...usage, cost: { cacheWrite: usage.cacheWrite * 6.25e-6 } },
						}),
			},
		});
		session.nextId = 4;
	}

	test("AC-2: a restarted child's big miss logs reason=child_restart once and calls onCacheMiss once; a second within 24h does not", async () => {
		events.push(usageEvent(300_000, 30_000));
		await turn("one");
		expect(cacheMissLogs()).toHaveLength(0);
		await restartChild();
		events.splice(0, events.length, usageEvent(28_000, 302_000));
		const second = await turn("two");
		expect(cacheMissLogs().filter((line) => line.includes("reason=child_restart"))).toHaveLength(1);
		expect(cacheMisses).toHaveLength(1);
		expect(cacheMisses[0]).toMatchObject({
			originKey: ORIGIN,
			threadRef: second.threadRef,
			reason: "child_restart",
			missedTokens: 302_000,
			cacheWrite: 302_000,
			model: MODEL,
		});
		await restartChild();
		await turn("three");
		expect(cacheMissLogs().filter((line) => line.includes("reason=child_restart"))).toHaveLength(2);
		expect(cacheMisses).toHaveLength(1);
	});

	test("an interrupted call's all-zero usage is no miss, and the restart it follows still names the next real one", async () => {
		const interrupted: OmpEvent = {
			type: "message_end",
			message: {
				role: "assistant",
				content: [],
				stopReason: "aborted",
				provider: "anthropic",
				model: MODEL,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { cacheWrite: 0 } },
			},
		};
		events.push(usageEvent(300_000, 30_000), interrupted);
		await turn("one");
		expect(cacheMissLogs()).toHaveLength(0);
		expect(cacheMisses).toHaveLength(0);
		await restartChild();
		events.splice(0, events.length, interrupted, usageEvent(28_000, 302_000));
		await turn("two");
		expect(cacheMissLogs().map((line) => /reason=(\S+)/.exec(line)?.[1])).toEqual(["child_restart"]);
		expect(cacheMisses.map((miss) => miss.reason)).toEqual(["child_restart"]);
	});

	test("AC-2: a monitor origin logs its miss but never calls onCacheMiss", async () => {
		const origin = monitorOrigin(monitorId());
		events.push(usageEvent(300_000, 30_000));
		await turn("run", origin);
		await restartChild(origin, MONITOR_IDLE_STOP_MS);
		events.splice(0, events.length, usageEvent(28_000, 302_000));
		await turn("run again", origin);
		expect(cacheMissLogs().filter((line) => line.includes("reason=child_restart"))).toHaveLength(1);
		expect(cacheMisses).toHaveLength(0);
	});

	test("unexplained miss with zero cacheWrite logs but does not call onCacheMiss; positive cacheWrite still notifies", async () => {
		events.push({
			type: "message_end",
			message: {
				role: "assistant",
				content: [],
				provider: "gimso2xproxy",
				model: "deepseek-v4.1-flash",
				usage: { input: 3_000, output: 100, cacheRead: 190_000, cacheWrite: 0, cost: { cacheWrite: 0 } },
			},
		});
		await turn("ds-1");
		events.splice(0, events.length, {
			type: "message_end",
			message: {
				role: "assistant",
				content: [],
				provider: "gimso2xproxy",
				model: "deepseek-v4.1-flash",
				usage: { input: 169_000, output: 100, cacheRead: 32_000, cacheWrite: 0, cost: { cacheWrite: 0 } },
			},
		});
		await turn("ds-2");
		expect(cacheMissLogs().filter((line) => line.includes("reason=unexplained"))).toHaveLength(1);
		expect(cacheMisses).toHaveLength(0);

		// Contrast: an anthropic unexplained miss with cacheWrite > 0 still notifies.
		const paidOrigin = "discord/ch/300000000000000009";
		events.splice(0, events.length, usageEvent(160_000, 2_000));
		await turn("paid-1", paidOrigin);
		events.splice(0, events.length, usageEvent(0, 162_000));
		await turn("paid-2", paidOrigin);
		expect(cacheMisses).toHaveLength(1);
		expect(cacheMisses[0]).toMatchObject({ originKey: paidOrigin, reason: "unexplained", cacheWrite: 162_000 });
	});

	test("AC-2b: a new mailbox seeds its baseline from the session's last assistant usage", async () => {
		seedSession(ORIGIN, clock.now() - 10 * MIN, { cacheRead: 300_000, cacheWrite: 30_000 });
		events.push(usageEvent(28_000, 302_000));
		await turn("after the daemon restart");
		expect(cacheMissLogs().filter((line) => line.includes("reason=child_restart"))).toHaveLength(1);
		expect(cacheMisses.map((miss) => [miss.reason, miss.missedTokens])).toEqual([["child_restart", 302_000]]);
	});

	test("AC-2b: a session without assistant usage seeds nothing: the first call is no miss", async () => {
		seedSession(ORIGIN, clock.now() - 10 * MIN);
		events.push(usageEvent(28_000, 302_000));
		await turn("first");
		expect(cacheMissLogs()).toHaveLength(0);
		expect(cacheMisses).toHaveLength(0);
	});

	test("a /new-jabbu session is judged on its own prefix, not the old session's", async () => {
		events.push(usageEvent(300_000, 30_000));
		await turn("one");
		await router.route(msg("/new-jabbu"));
		events.splice(0, events.length, usageEvent(0, 25_000));
		await turn("fresh");
		expect(cacheMissLogs()).toHaveLength(0);
		expect(cacheMisses).toHaveLength(0);
	});

	test("AC-3: a 250k conversation idle for 2 hours warns its new turn's thread once per baseline", async () => {
		seedSession(ORIGIN, clock.now() - 120 * MIN, { cacheRead: 240_000, cacheWrite: 10_000 });
		const first = await turn("돌아왔어");
		expect(coldCaches).toHaveLength(1);
		expect(coldCaches[0]).toMatchObject({
			originKey: ORIGIN,
			threadRef: first.threadRef,
			prefixTokens: 250_000,
			idleMs: 120 * MIN,
		});
		expect(coldCaches[0]?.estimatedCost).toBeCloseTo(250_000 * 6.25e-6, 9);
		await turn("하나 더");
		expect(coldCaches).toHaveLength(1);
	});

	test("AC-3: a 150k conversation idle for 2 hours is not warned", async () => {
		seedSession(ORIGIN, clock.now() - 120 * MIN, { cacheRead: 140_000, cacheWrite: 10_000 });
		await turn("돌아왔어");
		expect(coldCaches).toHaveLength(0);
	});

	test("AC-3: a monitor origin is never warned", async () => {
		const origin = monitorOrigin(monitorId());
		seedSession(origin, clock.now() - 120 * MIN, { cacheRead: 240_000, cacheWrite: 10_000 });
		await turn("run", origin);
		expect(coldCaches).toHaveLength(0);
	});
});

describe("session file heal picks the record omp restores (role fallback)", () => {
	const record = (id: string, model: string, role?: string) =>
		JSON.stringify({
			type: "model_change",
			id,
			timestamp: "2026-11-10T00:00:01.000Z",
			model,
			...(role ? { role } : {}),
		});
	const message = (id: string) =>
		JSON.stringify({
			type: "message",
			id,
			timestamp: "2026-11-10T00:01:00.000Z",
			message: { role: "user", content: [] },
		});
	/** omp's restore candidate: after a `role: "fallback"` last record, the last record whose role is none or default. */
	const restoreTarget = (file: string): string | undefined => {
		const changes = readFileSync(file, "utf8")
			.split("\n")
			.filter((line) => line !== "")
			.map((line) => JSON.parse(line) as { type?: string; model?: string; role?: string })
			.filter((entry) => entry.type === "model_change");
		const last = changes.at(-1);
		if (last?.role !== "fallback") return last?.model;
		return changes.findLast((entry) => (entry.role ?? "default") === "default")?.model;
	};
	const temps: string[] = [];
	afterEach(() => {
		for (const temp of temps.splice(0)) rmSync(temp, { recursive: true, force: true });
	});
	const sessionFile = (lines: string[]): string => {
		const temp = mkdtempSync(join(tmpdir(), "jabbu-heal-"));
		temps.push(temp);
		const file = join(temp, "s.jsonl");
		writeFileSync(file, `${lines.join("\n")}\n`);
		return file;
	};

	test("E-5: a role fallback last record -> the last role-less/default record is healed; a second heal is undefined", () => {
		const file = sessionFile([
			JSON.stringify({ type: "session", version: 1, id: "s1", timestamp: "2026-11-10T00:00:00.000Z", cwd: "/w" }),
			record("e1", "dead/primary"),
			message("e2"),
			record("e3", "dead/fallback", "fallback"),
		]);
		const backups = join(file, "..", "backups");
		expect(healSessionModelFile(file, "live/new", backups)).toEqual({ file, from: "dead/primary", to: "live/new" });
		expect(restoreTarget(file)).toBe("live/new");
		expect(readFileSync(file, "utf8")).toContain('"model":"dead/fallback"');
		expect(healSessionModelFile(file, "live/new", backups)).toBeUndefined();
		expect(readdirSync(backups)).toHaveLength(1);
	});

	test("E-5: a single role-less record is healed as before", () => {
		const file = sessionFile([record("e1", "dead/primary")]);
		expect(healSessionModelFile(file, "live/new", join(file, "..", "backups"))?.from).toBe("dead/primary");
		expect(restoreTarget(file)).toBe("live/new");
	});
});

describe("mailbox: lane todos and turn-end report", () => {
	const LANE = laneOriginKey("plant-lane");
	const PHASES: TodoPhase[] = [{ name: "마무리", tasks: [{ content: "변경 모두 커밋", status: "pending" }] }];
	let settled: TurnSettledInfo[];
	let opened: FakeOmpDriver[];
	let openDialogs: number;

	function laneMailbox(options: FakeOmpDriverOptions = {}, extra: Partial<MailboxDeps> = {}): OriginMailbox {
		return directMailbox(LANE, {
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({ holdTurns: true, sessionDir, store: sessionStore, ...options });
				opened.push(driver);
				return driver;
			},
			initialTodos: () => PHASES,
			onTurnSettled: (info) => settled.push(info),
			dialogs: { open: () => openDialogs, answer: async () => false, ambiguous: () => undefined },
			...extra,
		});
	}

	/** Enqueues `첫 턴` on a fresh lane mailbox: the mailbox, its row and the child it opened. */
	async function laneTurn(options: FakeOmpDriverOptions = {}, extra: Partial<MailboxDeps> = {}) {
		const mailbox = laneMailbox(options, extra);
		const first = msg("첫 턴", { originKey: LANE });
		await mailbox.enqueue(first);
		return { mailbox, first, driver: opened[0] as FakeOmpDriver };
	}

	beforeEach(() => {
		settled = [];
		opened = [];
		openDialogs = 0;
	});

	test("AC-1: a fresh session gets set_todos once, right before its first prompt; the next turn gets none", async () => {
		const { mailbox, first, driver } = await laneTurn();
		expect(driver.calls).toEqual(["openSession", "setTodos", "prompt:첫 턴"]);
		expect(driver.todos).toEqual([PHASES]);
		await untilFinal(mailbox, driver, () => driver.release());
		await mailbox.enqueue(msg("둘째 턴", { originKey: LANE, threadRef: first.threadRef }));
		expect(driver.calls.filter((call) => call === "setTodos")).toHaveLength(1);
	});

	test("AC-1: a continued session (its session file exists) gets no set_todos", async () => {
		const sessionDir = sessionDirFor(join(dir, "sessions"), LANE, 1);
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(join(sessionDir, "2026-11-13T00-00-00-000Z_0000aaaa.jsonl"), "");
		await laneMailbox().enqueue(msg("이어서", { originKey: LANE }));
		expect(opened[0]?.calls).not.toContain("setTodos");
		expect(opened[0]?.calls.some((call) => call.startsWith("prompt:"))).toBe(true);
	});

	test("a refused first prompt discards its row: only the refusal hook speaks, and a drain cut finds nothing dispatched", async () => {
		const reasons: string[] = [];
		const { first } = await laneTurn(
			{},
			{
				launchRefusal: () => Promise.resolve("출발 게이트 거절"),
				onLaunchRefused: async (reason) => {
					reasons.push(reason);
				},
			},
		);
		expect(reasons).toEqual(["출발 게이트 거절"]);
		expect(opened[0]?.calls.some((call) => call.startsWith("prompt:"))).toBe(false);
		expect(store.getInbound(first.platformMessageId)).toMatchObject({
			state: "discarded",
			opRef: `refused:${first.platformMessageId}`,
		});
		// What `drainCut` reads: no dispatched row is left for the restart record.
		expect(store.listInbound({ state: "dispatched" })).toEqual([]);
		expect(COMMAND_OP_REF.test(`refused:${first.platformMessageId}`)).toBe(true);
		expect(store.listDeliveries()).toEqual([]);
	});

	test("a refused first prompt discards follow-up pending rows in the same drain snapshot and stops the drain loop", async () => {
		const reasons: string[] = [];
		const mailbox = laneMailbox(
			{},
			{
				launchRefusal: () => Promise.resolve("출발 게이트 거절"),
				onLaunchRefused: async (reason) => {
					reasons.push(reason);
				},
			},
		);
		const first = msg("첫 턴", { originKey: LANE });
		const second = msg("후속 오너 메시지", { originKey: LANE, threadRef: first.threadRef });
		const statusCmd = msg("!status", { originKey: LANE, threadRef: first.threadRef });
		store.ensureOrigin(LANE, sessionDirFor(join(dir, "sessions"), LANE, 1));
		store.recordInbound({
			originKey: LANE,
			platformMessageId: first.platformMessageId,
			textRef: first.text,
			threadRef: first.threadRef,
		});
		store.recordInbound({
			originKey: LANE,
			platformMessageId: second.platformMessageId,
			textRef: second.text,
			threadRef: second.threadRef,
		});
		store.recordInbound({
			originKey: LANE,
			platformMessageId: statusCmd.platformMessageId,
			textRef: statusCmd.text,
			threadRef: statusCmd.threadRef,
		});
		await mailbox.resumePending();
		expect(reasons).toEqual(["출발 게이트 거절"]);
		expect(opened).toHaveLength(1);
		expect(opened[0]?.calls.some((call) => call.startsWith("prompt:"))).toBe(false);
		const notified = `queue:launch_refused:${second.platformMessageId}`;
		for (const [row, opRef] of [
			[first, `refused:${first.platformMessageId}`],
			[second, notified],
			[statusCmd, notified],
		] as const) {
			expect(store.getInbound(row.platformMessageId)).toMatchObject({ state: "discarded", opRef });
		}
		expect(store.listInbound({ originKey: LANE, state: "pending" })).toEqual([]);
		expect(store.listInbound({ state: "dispatched" })).toEqual([]);
		expect(store.listDeliveries().map((d) => d.opRef)).toEqual([notified]);
		expect(logLines.some((line) => line.includes("launch_refused_pending_discarded"))).toBe(true);
	});

	test("a refused first prompt discards follow-up rows queued while launchRefusal or onLaunchRefused awaits", async () => {
		const refusalGate = Promise.withResolvers<string>();
		const hookEntered = Promise.withResolvers<void>();
		const hookGate = Promise.withResolvers<void>();
		const reasons: string[] = [];
		const mailbox = laneMailbox(
			{},
			{
				launchRefusal: () => refusalGate.promise,
				onLaunchRefused: async (reason) => {
					reasons.push(reason);
					hookEntered.resolve();
					await hookGate.promise;
				},
			},
		);
		const first = msg("첫 턴", { originKey: LANE });
		const duringRefusal = msg("거절 대기 중 메시지", { originKey: LANE, threadRef: first.threadRef });
		const duringHook = msg("훅 대기 중 메시지", { originKey: LANE, threadRef: first.threadRef });
		const firstDrain = mailbox.enqueue(first);
		await Promise.resolve();
		// Record into store as the daemon does while the actor chain awaits launchRefusal.
		store.recordInbound({
			originKey: LANE,
			platformMessageId: duringRefusal.platformMessageId,
			textRef: duringRefusal.text,
			threadRef: duringRefusal.threadRef,
		});
		const secondResume = mailbox.resumePending();
		refusalGate.resolve("출발 게이트 거절");
		await hookEntered.promise;
		store.recordInbound({
			originKey: LANE,
			platformMessageId: duringHook.platformMessageId,
			textRef: duringHook.text,
			threadRef: duringHook.threadRef,
		});
		const thirdResume = mailbox.resumePending();
		hookGate.resolve();
		await Promise.all([firstDrain, secondResume, thirdResume]);
		expect(reasons).toEqual(["출발 게이트 거절"]);
		expect(opened).toHaveLength(1);
		expect(opened[0]?.calls.some((call) => call.startsWith("prompt:"))).toBe(false);
		const notified = `queue:launch_refused:${duringRefusal.platformMessageId}`;
		for (const [row, opRef] of [
			[first, `refused:${first.platformMessageId}`],
			[duringRefusal, notified],
			[duringHook, notified],
		] as const) {
			expect(store.getInbound(row.platformMessageId)).toMatchObject({ state: "discarded", opRef });
		}
		expect(store.listInbound({ originKey: LANE, state: "pending" })).toEqual([]);
		expect(store.listDeliveries().map((d) => d.opRef)).toEqual([notified]);
	});

	test("AC-4: a refused set_todos is logged and the turn goes on", async () => {
		await laneTurn({ setTodosError: new OmpDriverError("rpc_error", "no set_todos") });
		expect(opened[0]?.calls).toEqual(["openSession", "setTodos", "prompt:첫 턴"]);
		expect(logLines.some((line) => line.includes("lane_set_todos_failed"))).toBe(true);
	});

	test("AC-2/AC-3: every turn end reports its error (none when completed), final text and open dialogs", async () => {
		const { mailbox, first, driver } = await laneTurn({ respond: () => "끝났나요?" });
		openDialogs = 1;
		await untilFinal(mailbox, driver, () => driver.release());
		expect(settled).toHaveLength(1);
		expect(settled[0]).toMatchObject({ originKey: LANE, text: "끝났나요?", openDialogs: 1 });
		expect(settled[0]?.opRef).toBeTruthy();
		expect(settled[0]?.error).toBeUndefined();

		openDialogs = 0;
		await mailbox.enqueue(msg("둘째 턴", { originKey: LANE, threadRef: first.threadRef }));
		await untilFinal(mailbox, driver, () => void driver.abort());
		expect(settled[1]).toMatchObject({ originKey: LANE, text: "", openDialogs: 0, error: "aborted" });
		expect(settled[1]?.opRef).toBeTruthy();

		await mailbox.enqueue(msg("셋째 턴", { originKey: LANE, threadRef: first.threadRef }));
		await mailbox.pauseTurn();
		expect(settled[2]?.error).toBe("lane_paused");
	});

	test("pauseTurn on a child whose abort throws stops the child instead of reusing it", async () => {
		const { mailbox, first, driver } = await laneTurn();
		driver.abort = async () => {
			driver.calls.push("abort-rejected");
			throw new OmpDriverError("rpc_error", "abort timed out");
		};
		await mailbox.pauseTurn();
		expect(settled[0]).toMatchObject({ originKey: LANE, text: "", openDialogs: 0, error: "lane_paused" });
		expect(settled[0]?.opRef).toBeTruthy();
		expect(mailbox.state.driverRunning).toBe(false);
		// The next message opens a fresh driver instead of prompting the wedged one.
		await mailbox.enqueue(msg("다음 턴", { originKey: LANE, threadRef: first.threadRef }));
		expect(opened).toHaveLength(2);
		expect(opened[1]?.calls.some((call) => call.startsWith("prompt:다음 턴"))).toBe(true);
	});

	test("pauseTurn on a child whose stop throws resolves as unconfirmed instead of rejecting", async () => {
		const { mailbox, driver } = await laneTurn();
		driver.stop = async () => {
			throw new Error("kill refused");
		};
		// The abort itself succeeded and the turn settled as lane_paused; only the child did not go down,
		// so the pause resolves unconfirmed (the lane manager reports that) instead of rejecting.
		await expect(mailbox.pauseTurn()).resolves.toEqual({ busy: false, settled: false });
		expect(settled[0]).toMatchObject({ originKey: LANE, text: "", openDialogs: 0, error: "lane_paused" });
		expect(settled[0]?.opRef).toBeTruthy();
	});
});

describe("mailbox: !restart runs without a driver or a turn", () => {
	const TEAMS = "teams/dm/t0123456789abcdef";

	const deliveriesOf = (threadRef: string) => store.listDeliveries({}).filter((d) => d.threadRef === threadRef);

	test("AC-2: the provider gets the conversation and thread once; its line is the one restart: answer", async () => {
		const record = msg("!restart", { threadRef: `${DM_ID}:700000000000000101` });
		await router.route(record);
		expect(drivers).toHaveLength(0);
		expect(restartCalls).toEqual([[ORIGIN, `${DM_ID}:700000000000000101`]]);
		const answers = deliveriesOf(`${DM_ID}:700000000000000101`);
		expect(answers.map((d) => [d.opRef, d.body])).toEqual([
			[`restart:${record.platformMessageId}`, "🔄 재시작을 접수했습니다(apply-x)."],
		]);
		expect(store.getInbound(record.platformMessageId)?.state).not.toBe("pending");
	});

	test("AC-2: a running turn is neither steered nor aborted by !restart", async () => {
		driverOptions = { holdTurns: true };
		await router.route(msg("hello", { threadRef: `${DM_ID}:700000000000000102` }));
		await router.route(msg("!restart", { threadRef: `${DM_ID}:700000000000000103` }));
		const calls = drivers[0]?.calls ?? [];
		expect(calls.filter((c) => c.startsWith("steer:") || c === "abort")).toEqual([]);
		expect(restartCalls).toEqual([[ORIGIN, `${DM_ID}:700000000000000103`]]);
		expect(router.mailbox(ORIGIN).state.busy).toBe(true);
	});

	test("AC-2: a peer bot's fenced !restart is never run as the command", async () => {
		const { origin, threadRef } = recordPeerRoot("700000000000000901", "!restart");
		await router.mailbox(origin).resumePending();
		expect(restartCalls).toEqual([]);
		expect(deliveriesOf(threadRef).some((d) => d.opRef.startsWith("restart:"))).toBe(false);
	});

	test("AC-2: a removed platform's (Teams) conversation and a monitor origin are refused; the provider is never called", async () => {
		const teams = msg("!restart", { originKey: TEAMS, threadRef: "t0123456789abcdef:act1" });
		await router.route(teams);
		const monitor = msg("!restart", { originKey: "monitor/self-retro", threadRef: `${CH_ID}:-` });
		await router.route(monitor);
		expect(restartCalls).toEqual([]);
		expect(deliveriesOf("t0123456789abcdef:act1").map((d) => d.body)).toEqual([RESTART_REFUSED_TEXT]);
		// A monitor origin's answers go to its event ledger, not to a delivery: the row is settled, nothing launched.
		expect(store.getInbound(monitor.platformMessageId)?.state).toBe("answered");
	});

	test("AC-3: a past slack row's !restart is refused without throwing; the provider is never called", async () => {
		const past = msg("!restart", { originKey: "slack/dm/D1", threadRef: "D1:100.9" });
		await router.route(past);
		expect(restartCalls).toEqual([]);
		expect(deliveriesOf("D1:100.9").map((d) => d.body)).toEqual([RESTART_REFUSED_TEXT]);
		expect(store.getInbound(past.platformMessageId)?.state).toBe("answered");
	});

	test("AC-3c: during a drain !restart is answered at once and never left pending for the next process", async () => {
		router.draining = true;
		const typed = msg("!restart", { threadRef: `${DM_ID}:700000000000000104` });
		await router.route(typed);
		// A row already pending when the drain began (recorded, its dispatch queued behind the flip) is settled too.
		store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: "late",
			textRef: "!restart",
			threadRef: `${DM_ID}:700000000000000105`,
		});
		await router.mailbox(ORIGIN).resumePending();
		expect(deliveriesOf(`${DM_ID}:700000000000000104`).map((d) => d.body)).toEqual([RESTART_DRAINING_TEXT]);
		expect(deliveriesOf(`${DM_ID}:700000000000000105`).map((d) => d.body)).toEqual([RESTART_DRAINING_TEXT]);
		expect(store.listInbound({ originKey: ORIGIN, state: "pending" })).toEqual([]);
		router.draining = false;
		await router.mailbox(ORIGIN).resumePending();
		expect(restartCalls).toEqual([]);
		expect(drivers).toHaveLength(0);
	});

	test("AC-A1: during a drain !status is answered at once (typed and already pending); other commands stay pending", async () => {
		router.draining = true;
		const typed = msg("!status", { threadRef: `${DM_ID}:700000000000000111` });
		await router.route(typed);
		const held = msg("!queue", { threadRef: `${DM_ID}:700000000000000112` });
		await router.route(held);
		store.recordInbound({
			originKey: ORIGIN,
			platformMessageId: "late-status",
			textRef: "!status",
			threadRef: `${DM_ID}:700000000000000113`,
		});
		await router.mailbox(ORIGIN).resumePending();
		expect(statusCalls).toEqual([ORIGIN, ORIGIN]);
		expect(deliveriesOf(`${DM_ID}:700000000000000111`).map((d) => d.body)).toEqual(["status: ok"]);
		expect(deliveriesOf(`${DM_ID}:700000000000000113`).map((d) => d.body)).toEqual(["status: ok"]);
		expect(store.getInbound(held.platformMessageId)?.state).toBe("pending");
		expect(deliveriesOf(`${DM_ID}:700000000000000112`)).toEqual([]);
	});

	test("AC-A1: a !status answered in the thread of the running turn is a side op; elsewhere it finishes normally", async () => {
		driverOptions = { holdTurns: true };
		const work = msg("work", { threadRef: `${DM_ID}:700000000000000121` });
		await router.route(work);
		router.draining = true;
		const same = msg("!status", { threadRef: work.threadRef });
		const other = msg("!status", { threadRef: `${DM_ID}:700000000000000122` });
		await router.route(same);
		await router.route(other);
		expect(deliveriesOf(work.threadRef).map((d) => d.opRef)).toEqual([`status:${same.platformMessageId}:side`]);
		expect(deliveriesOf(`${DM_ID}:700000000000000122`).map((d) => d.opRef)).toEqual([
			`status:${other.platformMessageId}`,
		]);
		expect(isSideOpRef(`status:${same.platformMessageId}:side`)).toBe(true);
		expect(isSideOpRef(`status:${other.platformMessageId}`)).toBe(false);
		router.draining = false;
	});
});

describe("mailbox: a failed usage_daily write never holds up the answer or the queue", () => {
	const turnUsage = () => ({ calls: 1, input: 10, cacheRead: 0, output: 5, rotated: false });
	for (const source of ["session transcript", "agy final usage"] as const) {
		test(`${source}: the turn's answer is recorded and the next queued row starts`, async () => {
			driverOptions =
				source === "agy final usage"
					? { holdTurns: true, turnUsage }
					: { holdTurns: true, sessionFile: join(dir, "missing-session.jsonl") };
			// A steer the child refuses leaves the second row pending: it is the queue's next turn.
			failLeafIds = 1;
			store.addDailyUsage = () => {
				throw new Error("disk full");
			};
			const mailbox = router.mailbox(ORIGIN);
			const a = msg("first");
			const b = msg("second");
			await router.route(a);
			await router.route(b);
			const driver = drivers[0] as SteerFailingDriver;
			expect(store.getInbound(b.platformMessageId)?.state).toBe("pending");
			await untilFinal(mailbox, driver, () => driver.release());
			expect(store.getInbound(a.platformMessageId)?.state).toBe("answered");
			expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual([`ECHO ${turn("first")}`]);
			expect(driver.calls.filter((c) => c.startsWith("prompt:"))).toEqual([P("first"), P("second")]);
			expect(logLines.some((line) => line.includes("usage_daily_failed") && line.includes("disk full"))).toBe(true);
		});
	}
});

describe("mailbox: compaction and between-turn model_usage ledger (compaction-cost-ledger)", () => {
	class TranscriptDriver extends SteerFailingDriver {
		sessionFile: string;
		failState = false;
		onRespond?: (file: string, prompt: string) => void;
		onCompact?: (file: string) => void;

		constructor(
			options: FakeOmpDriverOptions,
			sessionDir: string,
			hooks: {
				fileForDir: (dir: string) => string;
				onRespond?: (file: string, prompt: string) => void;
				onCompact?: (file: string) => void;
			},
		) {
			super(options);
			this.sessionFile = hooks.fileForDir(sessionDir);
			this.onRespond = hooks.onRespond;
			this.onCompact = hooks.onCompact;
		}

		override async state(): Promise<OmpState> {
			if (this.failState) throw new OmpDriverError("rpc_error", "state failed");
			return { ...(await super.state()), sessionFile: this.sessionFile };
		}

		override async switchSession(sessionFile: string): Promise<{ cancelled: boolean }> {
			this.sessionFile = sessionFile;
			return super.switchSession(sessionFile);
		}

		override async leafId(): Promise<string | null> {
			if (!existsSync(this.sessionFile)) return null;
			let last: string | null = null;
			for (const line of readFileSync(this.sessionFile, "utf8").split("\n")) {
				if (line.trim() === "") continue;
				try {
					const rec = JSON.parse(line) as { type?: unknown; id?: unknown };
					if (rec.type !== "session" && typeof rec.id === "string" && rec.id !== "") last = rec.id;
				} catch {
					// ignore malformed line
				}
			}
			return last;
		}

		override async compact(instructions?: string): Promise<{ tokensBefore: number; summary: string }> {
			const res = await super.compact(instructions);
			this.onCompact?.(this.sessionFile);
			return res;
		}
	}

	const jsonl = (records: readonly Record<string, unknown>[]): string =>
		`${records.map((r) => JSON.stringify(r)).join("\n")}\n`;

	function appendRecords(file: string, records: readonly Record<string, unknown>[]): void {
		mkdirSync(dirname(file), { recursive: true });
		appendFileSync(file, jsonl(records));
	}

	function seedSessionFile(file: string, sessionId = "s1"): void {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			jsonl([
				{ type: "session", version: 3, id: sessionId, timestamp: new Date(clock.now()).toISOString() },
				{ id: "e1", type: "model_change", timestamp: new Date(clock.now()).toISOString() },
				{ id: "e2", type: "thinking_level_change", timestamp: new Date(clock.now()).toISOString() },
			]),
		);
	}

	function turnRecords(nextId: () => string, cost: number): Record<string, unknown>[] {
		clock.advance(1_000);
		const ts = new Date(clock.now()).toISOString();
		return [
			{ id: nextId(), type: "message", timestamp: ts, message: { role: "user" } },
			{
				id: nextId(),
				type: "message",
				timestamp: ts,
				message: { role: "assistant", usage: { cost: { total: cost } } },
			},
		];
	}

	function modelUsage(
		cost: number,
		opts: { id?: string; purpose?: string; timestamp?: string } = {},
	): Record<string, unknown> {
		return {
			...(opts.id === undefined ? {} : { id: opts.id }),
			type: "model_usage",
			...(opts.purpose === undefined ? {} : { purpose: opts.purpose }),
			timestamp: opts.timestamp ?? new Date(clock.now()).toISOString(),
			usage: { cost: { total: cost } },
		};
	}

	/** The last entry id written to the session files (seeded files end at e2). */
	let seq: number;
	const nextId = () => `e${++seq}`;
	beforeEach(() => {
		seq = 2;
	});

	/** A router whose children read and write real session files (closed by `afterEach`), its `ORIGIN` mailbox and today. */
	function makeTranscriptRouter(hooks: {
		fileForDir?: (sessionDir: string) => string;
		onRespond?: (file: string, prompt: string) => void;
		onCompact?: (file: string) => void;
		holdTurns?: boolean;
	}) {
		const created: TranscriptDriver[] = [];
		const fileForDir = hooks.fileForDir ?? ((sessionDir: string) => join(sessionDir, "session.jsonl"));
		const localRouter = new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: createLogger({ sink: (line) => logLines.push(line), clock, redact }),
			statusProvider: () => "status: ok",
			driverFactory: (_origin, sessionDir) => {
				let driverRef: TranscriptDriver | undefined;
				const driver = new TranscriptDriver(
					{
						holdTurns: hooks.holdTurns ?? false,
						sessionDir,
						store: sessionStore,
						respond: (prompt) => {
							if (driverRef) hooks.onRespond?.(driverRef.sessionFile, prompt);
							return `ECHO ${prompt}`;
						},
					},
					sessionDir,
					{ fileForDir, onRespond: hooks.onRespond, onCompact: hooks.onCompact },
				);
				driverRef = driver;
				created.push(driver);
				return driver;
			},
		});
		extras.push(localRouter);
		const day = localDay(clock.now(), "Asia/Seoul");
		const mailbox = localRouter.mailbox(ORIGIN);
		return {
			router: localRouter,
			created,
			mailbox,
			day,
			/** Routes an owner message and waits until the mailbox has handled it. */
			send: async (text: string) => {
				await localRouter.route(msg(text));
				await mailbox.sweepIdle();
			},
			/** Today's cost charged to `ORIGIN`, and its `charged:` cursor. */
			expectCharged: (cost: number, cursor: string) => {
				expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(cost, 6);
				expect(store.getCursor(`charged:${ORIGIN}`)).toBe(cursor);
			},
		};
	}

	test("AC-1: model_usage (compaction:soft, 0.5) appended after a turn is charged once on the next turn", async () => {
		const e1File = join(sessionDirFor(join(dir, "sessions"), ORIGIN, 1), "session.jsonl");
		seedSessionFile(e1File);
		const { day, send, expectCharged } = makeTranscriptRouter({
			onRespond: (file) => appendRecords(file, turnRecords(nextId, seq === 2 ? 1.0 : 0.25)),
		});
		await send("turn 1");
		expectCharged(1.0, `${e1File}\te4`);

		// Between turns: soft compaction writes a model_usage record directly to the session file.
		clock.advance(5_000);
		appendRecords(e1File, [modelUsage(0.5, { id: nextId(), purpose: "compaction:soft" })]);
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(1.0, 6);

		await send("turn 2");
		expectCharged(1.75, `${e1File}\te7`);

		await send("turn 3");
		expectCharged(2.0, `${e1File}\te9`);
	});

	test("AC-2: idle /compact immediately adds between-turn + compaction model_usage and is not charged again on the next turn", async () => {
		const e1File = join(sessionDirFor(join(dir, "sessions"), ORIGIN, 1), "session.jsonl");
		seedSessionFile(e1File);
		const { day, send, expectCharged } = makeTranscriptRouter({
			onRespond: (file) => appendRecords(file, turnRecords(nextId, seq === 2 ? 1.0 : 0.25)),
			onCompact: (file) => {
				clock.advance(1_000);
				appendRecords(file, [
					modelUsage(0.6, { id: nextId(), purpose: "compaction:remote" }),
					{ id: nextId(), type: "compaction", timestamp: new Date(clock.now()).toISOString() },
				]);
			},
		});
		await send("turn 1");
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(1.0, 6);

		clock.advance(5_000);
		appendRecords(e1File, [modelUsage(0.4, { id: nextId(), purpose: "compaction:soft" })]);

		await send("/compact-jabbu");
		expect(store.listDeliveries({ originKey: ORIGIN }).at(-1)?.body).toContain("압축했습니다");
		expectCharged(2.0, `${e1File}\te7`);

		await send("turn 2");
		expectCharged(2.25, `${e1File}\te9`);
	});

	test("AC-3: mismatched sessionFile or missing charged entryId falls back cleanly to turn.entryCursor without error", async () => {
		const e1File = join(sessionDirFor(join(dir, "sessions"), ORIGIN, 1), "session.jsonl");
		const { send, expectCharged } = makeTranscriptRouter({
			onRespond: (file) => appendRecords(file, turnRecords(nextId, 1.0)),
		});

		// Case 1: charged cursor points to a different sessionFile.
		seedSessionFile(e1File);
		store.setCursor(`charged:${ORIGIN}`, `${join(dir, "other-session.jsonl")}\tghost`);
		await send("turn with different file cursor");
		expectCharged(1.0, `${e1File}\te4`);

		// Case 2: charged cursor points to the same file, but its entryId is absent from disk.
		store.setCursor(`charged:${ORIGIN}`, `${e1File}\tmissing-entry-id`);
		await send("turn with missing entryId cursor");
		expectCharged(2.0, `${e1File}\te6`);
		expect(logLines.some((line) => line.includes("usage_daily_failed"))).toBe(false);
	});

	test("AC-4: turn.costUsd fallback deletes the cursor so the next turn does not recount; addDailyUsage failure leaves cursor unchanged", async () => {
		const e1File = join(sessionDirFor(join(dir, "sessions"), ORIGIN, 1), "session.jsonl");
		seedSessionFile(e1File);
		const {
			router: r,
			created,
			mailbox,
			day,
			send,
			expectCharged,
		} = makeTranscriptRouter({
			holdTurns: true,
			onRespond: (file) => appendRecords(file, turnRecords(nextId, seq === 2 ? 1.0 : seq === 4 ? 0.8 : 0.25)),
			onCompact: (file) => {
				clock.advance(1_000);
				appendRecords(file, [modelUsage(0.5, { id: nextId(), purpose: "compaction:soft" })]);
			},
		});

		// Turn 1 sets charged cursor to e4.
		await r.route(msg("turn 1"));
		const driver = created[0] as TranscriptDriver;
		await untilFinal(mailbox, driver, () => driver.release());
		expectCharged(1.0, `${e1File}\te4`);

		// Turn 2: driver.state() fails -> turn.costUsd (0.8) fallback charges 0.8 and deletes the cursor.
		await r.route(msg("turn 2"));
		driver.emitTestEvent({
			type: "message_end",
			message: { role: "assistant", content: [], usage: { input: 1, output: 1, cost: { total: 0.8 } } },
		});
		driver.failState = true;
		await untilFinal(mailbox, driver, () => driver.release());
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(1.8, 6);
		expect(store.getCursor(`charged:${ORIGIN}`)).toBeUndefined();

		// Turn 3: because the cursor was deleted, it starts at turn.entryCursor (e6) instead of e4 (no double-count of e6).
		driver.failState = false;
		await r.route(msg("turn 3"));
		await untilFinal(mailbox, driver, () => driver.release());
		expectCharged(2.05, `${e1File}\te8`);

		// addDailyUsage failure on a turn keeps cursor at e8.
		const realAddDailyUsage = store.addDailyUsage.bind(store);
		store.addDailyUsage = () => {
			throw new Error("disk full");
		};
		await r.route(msg("turn 4 failing ledger"));
		await untilFinal(mailbox, driver, () => driver.release());
		expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${e1File}\te8`);

		// addDailyUsage failure on /compact also keeps cursor at e8.
		await send("/compact-jabbu");
		expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${e1File}\te8`);

		// /compact window-read failure (driver.state() throws) keeps the cursor without breaking the
		// reply (r70 F1: nothing was read or charged, so the next charge retries the window from e8
		// instead of losing the spend behind it — turn 5 below picks up e9–e14, 1.5).
		store.addDailyUsage = realAddDailyUsage;
		driver.failState = true;
		await send("/compact-jabbu");
		expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${e1File}\te8`);
		expect(store.listDeliveries({ originKey: ORIGIN }).at(-1)?.body).toContain("압축했습니다");

		// Re-establish cursor, then trigger wedged !stop (failAbort): turn.costUsd fallback charges and deletes the cursor.
		driver.failState = false;
		await r.route(msg("turn 5"));
		await untilFinal(mailbox, driver, () => driver.release());
		expect(store.getCursor(`charged:${ORIGIN}`)).toBe(`${e1File}\te14`);
		await r.route(msg("turn 6 wedged"));
		driver.emitTestEvent({
			type: "message_end",
			message: { role: "assistant", content: [], usage: { input: 1, output: 1, cost: { total: 0.3 } } },
		});
		driver.failAbort = true;
		await send("!stop");
		expect(store.getCursor(`charged:${ORIGIN}`)).toBeUndefined();
		expect(store.dailyCost(day, ORIGIN)).toBeCloseTo(3.85, 6);
	});

	test("AC-5: first /compact after /new or /resume ignores the old session cursor, starts from pre-compact leafId, and skips earlier sub-agent records", async () => {
		const e1File = join(sessionDirFor(join(dir, "sessions"), ORIGIN, 1), "2026-11-19_11111111.jsonl");
		const e2File = join(sessionDirFor(join(dir, "sessions"), ORIGIN, 2), "2026-11-19_22222222.jsonl");
		const e3File = join(sessionDirFor(join(dir, "sessions"), ORIGIN, 3), "2026-11-19_33333333.jsonl");
		const { send, expectCharged } = makeTranscriptRouter({
			fileForDir: (sessionDir) => {
				if (sessionDir.endsWith("/e1")) return e1File;
				if (sessionDir.endsWith("/e2")) return e2File;
				return e3File;
			},
			onRespond: (file) => appendRecords(file, turnRecords(nextId, 1.0)),
			onCompact: (file) => {
				clock.advance(1_000);
				appendRecords(file, [
					modelUsage(0.5, { id: nextId(), purpose: "compaction:soft" }),
					{ id: nextId(), type: "compaction", timestamp: new Date(clock.now()).toISOString() },
				]);
			},
		});

		// Epoch 1 turn sets charged cursor to e1File\te4.
		seedSessionFile(e1File, "11111111-aaaa");
		await send("epoch 1 turn");
		expectCharged(1.0, `${e1File}\te4`);

		// Prepare epoch 2 session file (used after /new) with pre-compact assistant cost 5.0 and an earlier sub-agent cost 9.0.
		await send("/new-jabbu");
		const tsNow = new Date(clock.now()).toISOString();
		appendRecords(e2File, [
			{ type: "session", version: 3, id: "22222222-bbbb", timestamp: tsNow },
			{
				id: "n1",
				type: "message",
				timestamp: tsNow,
				message: { role: "assistant", usage: { cost: { total: 5.0 } } },
			},
			{ id: "n2", type: "thinking_level_change", timestamp: tsNow },
		]);
		const e2Sub = join(e2File.replace(/\.jsonl$/, ""), "sub-before.jsonl");
		appendRecords(e2Sub, [modelUsage(9.0, { timestamp: new Date(clock.now() - 10_000).toISOString() })]);

		clock.advance(5_000);
		await send("/compact-jabbu");
		// Only compaction's 0.5 is added (not n1's 5.0, not sub-before's 9.0).
		expectCharged(1.5, formatChargedCursor(e2File, "e6", undefined, [{ file: e2Sub, records: 1 }]));

		// Prepare epoch 3 saved session for /resume with existing cost 7.0 and an earlier sub-agent cost 8.0.
		const tsResume = new Date(clock.now()).toISOString();
		appendRecords(e3File, [
			{ type: "session", version: 3, id: "33333333-cccc", timestamp: tsResume },
			{
				id: "r1",
				type: "message",
				timestamp: tsResume,
				message: { role: "user", content: [{ type: "text", text: "saved session" }] },
			},
			{
				id: "r2",
				type: "message",
				timestamp: tsResume,
				message: { role: "assistant", usage: { cost: { total: 7.0 } } },
			},
		]);
		const e3Sub = join(e3File.replace(/\.jsonl$/, ""), "sub-old.jsonl");
		appendRecords(e3Sub, [modelUsage(8.0, { timestamp: new Date(clock.now() - 10_000).toISOString() })]);

		await send("/resume-jabbu 3333");
		expect(store.getOrigin(ORIGIN)?.sessionFile).toBe(e3File);

		clock.advance(5_000);
		await send("/compact-jabbu");
		// Only this compaction's 0.5 is added (not r2's 7.0, not sub-old's 8.0).
		expectCharged(2.0, formatChargedCursor(e3File, "e8", undefined, [{ file: e3Sub, records: 1 }]));
	});
});

describe("mailbox: turn failure kinds and turn_failed logs", () => {
	test("owner turn failures show kind-specific tails and log turn_failed with kind", async () => {
		const cases: Array<{ error: string; expectedKind: string; expectedTail: string }> = [
			{
				error: "429 Usage limit reached for 5 hour. Your limit will reset at 2026-11-20 12:15:02",
				expectedKind: "provider_limit",
				expectedTail: "공급자 한도입니다. 12:15 이후 여유가 회복된 뒤 다시 보내거나 `!model`로 모델을 바꾸세요",
			},
			{
				error: "Too Many Requests",
				expectedKind: "provider_limit",
				expectedTail: "공급자 한도입니다. 여유가 회복된 뒤 다시 보내거나 `!model`로 모델을 바꾸세요",
			},
			{
				error: "429 Rate limit reached for requests per min (RPM), retry in 20s",
				expectedKind: "provider_limit",
				expectedTail: "일시적 요청 속도 제한입니다. 20s 뒤 다시 보내 주세요",
			},
			{
				error: "prompt is too long: 215000 tokens > 200000 maximum",
				expectedKind: "context_overflow",
				expectedTail: "대화가 너무 길어 이어갈 수 없습니다. `!new`(또는 `!compact`) 뒤 다시 보내 주세요",
			},
			{
				error: "401 invalid api key",
				expectedKind: "auth",
				expectedTail: "봇 계정 인증 문제입니다. 다시 보내도 같습니다 — 오너가 로그인·키를 확인해야 합니다",
			},
			{
				error: "model_not_found: bad-model",
				expectedKind: "model_rejected",
				expectedTail: "설정한 모델을 공급자가 거부했습니다. `!model`로 다른 모델로 바꾼 뒤 다시 보내 주세요",
			},
			{
				error: "No tool output found for function call call_1",
				expectedKind: "tool_history_rejected",
				expectedTail: "세션의 도구 호출 기록이 어긋나 이어갈 수 없습니다. `!new`로 새 세션을 연 뒤 다시 보내 주세요",
			},
			{
				error: "socket hang up",
				expectedKind: "transient",
				expectedTail: "다시 보내 주세요",
			},
			{
				error: "unexpected failure",
				expectedKind: "unknown",
				expectedTail: "다시 보내 주세요",
			},
		];

		for (const [i, c] of cases.entries()) {
			const origin = `discord/dm/2000000000000090${i}`;
			const row = msg(`ask ${c.expectedKind}`, { originKey: origin, threadRef: `dm:2000000000000090${i}` });
			driverOptions = { holdTurns: true };
			const beforeLogs = logLines.length;
			const mailbox = router.mailbox(origin);
			await router.route(row);
			const driver = drivers.at(-1) as SteerFailingDriver;
			await untilFinal(mailbox, driver, () => driver.failTurn(c.error));

			const newDeliveries = store.listDeliveries({ originKey: origin });
			expect(newDeliveries.map((d) => d.body)).toEqual([`[turn failed] ${c.error} — ${c.expectedTail}`]);

			const turnFailedLogs = logLines.slice(beforeLogs).filter((line) => line.includes("event=turn_failed"));
			expect(turnFailedLogs).toHaveLength(1);
			expect(turnFailedLogs[0]).toContain(`kind=${c.expectedKind}`);
			expect(turnFailedLogs[0]).toContain(`origin=${origin}`);
		}
	});

	test("dispatch failure keeps code prefix, classifies from raw error, and logs redacted turn_failed with the full tail", async () => {
		const raw = `401 invalid api key token=xoxb-TEST-secret ${"x".repeat(350)}`;
		driverOptions = { startError: new OmpDriverError("rpc_error", raw) };
		await router.route(msg("hi"));

		const deliveries = store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body);
		expect(deliveries).toEqual([
			"[turn failed] rpc_error — 봇 계정 인증 문제입니다. 다시 보내도 같습니다 — 오너가 로그인·키를 확인해야 합니다",
		]);

		const logLine = logLines.find((line) => line.includes("event=turn_failed"));
		expect(logLine).toBeDefined();
		expect(logLine).toContain("kind=auth");
		expect(logLine).not.toContain("xoxb-TEST-secret");
		expect(logLine).toContain("[REDACTED]");
		const reasonMatch = /reason="([^"]*)"/.exec(logLine ?? "");
		expect(reasonMatch?.[1]).toContain("x".repeat(350));
		expect(reasonMatch?.[1]).not.toContain("[truncated");
	});

	test("dispatch failure with a long reason logs its head and tail with a truncation marker", async () => {
		const head = `HEAD ${"a".repeat(1200)}`;
		const tail = `${"b".repeat(1200)} TAIL`;
		const raw = `${head}${"m".repeat(1500)}${tail}`;
		driverOptions = { startError: new OmpDriverError("rpc_error", raw) };
		await router.route(msg("hi"));

		const logLine = logLines.find((line) => line.includes("event=turn_failed"));
		expect(logLine).toBeDefined();
		expect(logLine).toContain("kind=unknown");
		const reasonMatch = /reason="([^"]*)"/.exec(logLine ?? "");
		const reason = reasonMatch?.[1] ?? "";
		expect(reason.startsWith(`HEAD ${"a".repeat(995)}`)).toBe(true);
		expect(reason.endsWith(`${"b".repeat(995)} TAIL`)).toBe(true);
		expect(reason).toContain(`[truncated ${raw.length - 2000} chars]`);
	});

	test("omp exit keeps omp_exited code prefix, classifies from stderr tail, and logs turn_failed", async () => {
		driverOptions = { holdTurns: true };
		const mailbox = router.mailbox(ORIGIN);
		await router.route(msg("crash test"));
		const driver = drivers.at(-1) as SteerFailingDriver;
		driver.crashWith(1, "429 Usage limit reached for 5 hour. Your limit will reset at 2026-11-20 12:15:02");
		await mailbox.sweepIdle();

		expect(store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body)).toEqual([
			"[turn failed] omp_exited code=1 — 공급자 한도입니다. 12:15 이후 여유가 회복된 뒤 다시 보내거나 `!model`로 모델을 바꾸세요",
		]);
		const logLine = logLines.find((line) => line.includes("event=turn_failed"));
		expect(logLine).toBeDefined();
		expect(logLine).toContain("kind=provider_limit");
		expect(logLine).toContain("omp_exited code=1");
	});

	test("silent omp exit logs signal/uptime/stdoutLast/session, classifies omp_silent_exit, and keeps the path out of the owner notice", async () => {
		const sessionFile = join(dir, "silent", "session.jsonl");
		driverOptions = { holdTurns: true, sessionFile };
		const mailbox = router.mailbox(ORIGIN);
		await router.route(msg("crash test"));
		const driver = drivers.at(-1) as SteerFailingDriver;
		driver.crashWith(1, "", { signal: null, uptimeMs: 42_000, stdoutLast: '{"type":"agent_end"}' });
		await mailbox.sweepIdle();

		const exitLine = logLines.find((line) => line.includes("event=omp_exit"));
		expect(exitLine).toBeDefined();
		expect(exitLine).toContain("signal=null");
		expect(exitLine).toContain("uptimeMs=42000");
		expect(exitLine).toContain("stdoutLast=");
		expect(exitLine).toContain("agent_end");
		expect(exitLine).toContain(sessionFile);

		const failedLine = logLines.find((line) => line.includes("event=turn_failed"));
		expect(failedLine).toBeDefined();
		expect(failedLine).toContain("kind=omp_silent_exit");
		const reason = /reason="([^"]*)"/.exec(failedLine ?? "")?.[1] ?? "";
		expect(reason).toContain("no stderr");
		expect(reason.endsWith(": ")).toBe(false);

		const bodies = store.listDeliveries({ originKey: ORIGIN }).map((d) => d.body);
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).toStartWith("[turn failed] omp_exited code=1");
		expect(bodies[0]).not.toContain(sessionFile);
		expect(bodies[0]).not.toContain(dir);
		expect(bodies[0]).not.toContain("/home/");
		expect(bodies[0]).not.toContain(tmpdir());
	});

	test("omp exit with long stderr logs its head and tail with a truncation marker", async () => {
		driverOptions = { holdTurns: true };
		const mailbox = router.mailbox(ORIGIN);
		await router.route(msg("crash test"));
		const driver = drivers.at(-1) as SteerFailingDriver;
		const stderr = `ERR-HEAD ${"c".repeat(1200)}${"d".repeat(1500)}${"e".repeat(1200)} ERR-TAIL`;
		driver.crashWith(1, stderr);
		await mailbox.sweepIdle();

		const exitLine = logLines.find((line) => line.includes("event=omp_exit"));
		expect(exitLine).toBeDefined();
		expect(exitLine).toContain("ERR-HEAD");
		expect(exitLine).toContain("ERR-TAIL");
		expect(exitLine).toContain(`[truncated ${stderr.length - 2000} chars]`);
		const failedLine = logLines.find((line) => line.includes("event=turn_failed"));
		expect(failedLine).toBeDefined();
		expect(failedLine).toContain("omp_exited code=1");
		expect(failedLine).toContain("ERR-TAIL");
		expect(failedLine).toContain(`[truncated ${`omp_exited code=1: ${stderr}`.length - 2000} chars]`);
	});

	test("peer failure mention stays unchanged even for provider_limit/auth/context_overflow", async () => {
		const PEER = "100000000000000077";
		const BOT = "500000000000000000";
		threadBot = { id: BOT };
		router = buildRouter();
		driverOptions = { holdTurns: true };
		const { origin, threadRef } = recordPeerRoot("700000000000000999", `<@${BOT}> 확인해 줘`);
		const mailbox = router.mailbox(origin);
		await mailbox.resumePending();
		const driver = drivers.at(-1) as SteerFailingDriver;
		await untilFinal(mailbox, driver, () => driver.failTurn("429 Too Many Requests"));

		expect(threadBodies(threadRef)).toEqual([
			`<@${PEER}> <@${BOT}> 응답 실패(429 Too Many Requests) — 시간을 두고 다시 요청하거나 오너에게 알려 주세요`,
		]);

		const logLine = logLines.find((line) => line.includes("event=turn_failed"));
		expect(logLine).toContain("kind=provider_limit");
	});

	test("a token straddling the head/tail cut leaves no fragment in the turn_failures_escalated line", async () => {
		escalateAfter = 1;
		threadBot = { id: "500000000000000000" };
		router = buildRouter();
		driverOptions = { holdTurns: true };
		const { origin } = recordPeerRoot("700000000000000998", "<@500000000000000000> 확인해 줘");
		const mailbox = router.mailbox(origin);
		await mailbox.resumePending();
		const driver = drivers.at(-1) as SteerFailingDriver;
		// Fake Discord-shaped token, assembled so no scanner reads it as real. It starts at char 976, so its first
		// segment sits in the 1000-char head and the rest is cut away: cut-then-redact would leave the segment.
		const token = `${"T".repeat(24)}.${"T".repeat(6)}.${"T".repeat(27)}`;
		await untilFinal(mailbox, driver, () =>
			driver.failTurn(`stream broke ${"z".repeat(962)} ${token} ${"z".repeat(1200)}`),
		);
		const line = logLines.find((entry) => entry.includes("event=turn_failures_escalated"));
		expect(line).toBeDefined();
		expect(line).not.toContain("T".repeat(10));
		expect(line).toContain("[REDACTED]");
	});
});

describe("mailbox: idle keep resident", () => {
	const SAME = { dev: 1, ino: 2, size: 3, mtimeMs: 4 };
	let percent: number | null | "unknown" | "throws";
	let spawnIdentity: typeof SAME;
	let kept: Mailbox;
	type Mailbox = ReturnType<OriginRouter["mailbox"]>;

	class ContextDriver extends FakeOmpDriver {
		override async state(): Promise<OmpState> {
			if (percent === "throws") throw new Error("state timeout");
			const base = await super.state();
			return percent === "unknown" ? base : { ...base, context: { tokens: null, window: 1000, percent } };
		}
	}

	function residentRouter(): OriginRouter {
		return new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions-resident"),
			idleKeep: { keepResident: true, ompIdentity: () => spawnIdentity },
			log: createLogger({ sink: (line) => logLines.push(line), clock, redact }),
			statusProvider: () => "status: ok",
			driverFactory: (_origin, sessionDir) => new ContextDriver({ sessionDir, store: sessionStore }),
		});
	}

	const stopReasons = () =>
		logLines.filter((line) => line.includes("event=idle_stop")).map((line) => /reason=(\w+)/.exec(line)?.[1]);

	beforeEach(async () => {
		percent = "unknown";
		spawnIdentity = SAME;
		await router.close();
		router = residentRouter();
		await router.route(msg("work"));
		kept = router.mailbox(ORIGIN);
		await kept.sweepIdle({ ompIdentity: SAME }); // behind the final: the turn has settled
	});

	test("rested 31 minutes at 30% with an unchanged executable and no pressure: stays", async () => {
		percent = 30;
		clock.advance(31 * 60_000);
		expect(await kept.sweepIdle({ ompIdentity: SAME })).toBe(false);
		expect(kept.state.driverRunning).toBe(true);
		expect(stopReasons()).toEqual([]);
	});

	test("60% context use stops it with reason=context", async () => {
		percent = 60;
		clock.advance(31 * 60_000);
		expect(await kept.sweepIdle({ ompIdentity: SAME })).toBe(true);
		expect(stopReasons()).toEqual(["context"]);
	});

	test("unknown context use (absent, null percent, failing state) stays; the failure warns once per stretch", async () => {
		clock.advance(31 * 60_000);
		for (const unknown of ["unknown", null] as const) {
			percent = unknown;
			expect(await kept.sweepIdle({ ompIdentity: SAME })).toBe(false);
		}
		await router.route(msg("again"));
		await kept.sweepIdle({ ompIdentity: SAME });
		clock.advance(31 * 60_000);
		percent = "throws";
		expect(await kept.sweepIdle({ ompIdentity: SAME })).toBe(false);
		expect(await kept.sweepIdle({ ompIdentity: SAME })).toBe(false);
		expect(kept.state.driverRunning).toBe(true);
		expect(logLines.filter((line) => line.includes("event=idle_state_failed"))).toHaveLength(1);
	});

	test("the first read of a stretch is reused while the origin stays quiet", async () => {
		percent = 30;
		clock.advance(31 * 60_000);
		await kept.sweepIdle({ ompIdentity: SAME });
		percent = 90; // a re-read would stop it
		expect(await kept.sweepIdle({ ompIdentity: SAME })).toBe(false);
	});

	test("an executable that changed since spawn stops only a due, turn-free child with reason=omp_changed", async () => {
		const swapped = { ...SAME, mtimeMs: 5 };
		clock.advance(IDLE_STOP_MS - 1); // not yet due
		expect(await kept.sweepIdle({ ompIdentity: swapped })).toBe(false);
		clock.advance(1);
		expect(await kept.sweepIdle({ ompIdentity: swapped })).toBe(true);
		expect(stopReasons()).toEqual(["omp_changed"]);
	});

	test("an unreadable current executable never counts as a change", async () => {
		clock.advance(31 * 60_000);
		expect(await kept.sweepIdle({ ompIdentity: undefined })).toBe(false);
		expect(await kept.sweepIdle()).toBe(false);
	});

	test("a child with a turn in flight is left alone even when the executable changed", async () => {
		await router.close();
		driverOptions = { holdTurns: true };
		router = residentRouter();
		await router.route(msg("long"));
		const busy = router.mailbox(ORIGIN);
		clock.advance(60 * 60_000);
		expect(busy.state.busy).toBe(true);
		expect(await busy.sweepIdle({ ompIdentity: { ...SAME, ino: 9 } })).toBe(false);
		expect(busy.idleCandidate()).toBeUndefined();
	});
});

describe("mailbox: injected [자동 후속] waits for idle instead of steering", () => {
	test("an injected [자동 후속] row waits for the running turn to finish and runs as the next turn without blocking an owner steer", async () => {
		driverOptions = { holdTurns: true };
		const mailbox = router.mailbox(ORIGIN);
		const first = msg("long opus turn");
		await router.route(first);
		const driver = drivers[0] as SteerFailingDriver;

		const auto = msg("[자동 후속] 릴리스 PR 머지 완료", { injected: true });
		await router.route(auto);
		expect(driver.calls).toEqual(["openSession", P("long opus turn")]);
		expect(store.getInbound(auto.platformMessageId)?.state).toBe("pending");

		// An owner message behind the waiting auto-followup still steers the running turn.
		const ownerSteer = msg("중간에 하나만 확인");
		await router.route(ownerSteer);
		expect(driver.calls).toEqual(["openSession", P("long opus turn"), S("중간에 하나만 확인")]);
		expect(store.getInbound(auto.platformMessageId)?.state).toBe("pending");

		// Once the running turn finishes, the waiting auto-followup opens the next turn.
		await untilFinal(mailbox, driver, () => driver.release());
		expect(driver.calls).toEqual([
			"openSession",
			P("long opus turn"),
			S("중간에 하나만 확인"),
			P("[자동 후속] 릴리스 PR 머지 완료"),
		]);
		await untilFinal(mailbox, driver, () => driver.release());
		expect(store.getInbound(auto.platformMessageId)?.state).toBe("answered");
	});

	test("a non-injected owner message starting with [자동 후속 still steers a running turn", async () => {
		driverOptions = { holdTurns: true };
		await router.route(msg("working"));
		const driver = drivers[0] as SteerFailingDriver;

		await router.route(msg("[자동 후속] 오너가 직접 보낸 글"));
		expect(driver.calls).toEqual(["openSession", P("working"), S("[자동 후속] 오너가 직접 보낸 글")]);
		driver.release();
		await router.mailbox(ORIGIN).sweepIdle();
	});

	test("a fatal RPC settlement or broken-stream final recycles the driver before draining the next queued row", async () => {
		driverOptions = { holdTurns: true };
		const mailbox = router.mailbox(ORIGIN);
		await router.route(msg("first"));
		const firstDriver = drivers[0] as SteerFailingDriver;

		const queued = msg("[자동 후속] 다음 턴", { injected: true });
		await router.route(queued);
		expect(store.getInbound(queued.platformMessageId)?.state).toBe("pending");

		await untilFinal(mailbox, firstDriver, () => {
			firstDriver.failTurn("get_last_assistant_text failed: invalid get_last_assistant_text response");
			void firstDriver.stop();
			firstDriver.crashWith(null, "", { expected: true });
		});
		// Wait for the serialized #onExit -> #drain to spawn the fresh second driver.
		for (let i = 0; i < 20 && drivers.length < 2; i++) await Promise.resolve();
		expect(drivers).toHaveLength(2);
		const secondDriver = drivers[1] as SteerFailingDriver;
		expect(secondDriver.calls).toEqual(["openSession", P("[자동 후속] 다음 턴")]);
		await untilFinal(mailbox, secondDriver, () => secondDriver.release());
		expect(store.getInbound(queued.platformMessageId)?.state).toBe("answered");
	});
});
