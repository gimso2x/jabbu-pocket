import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OriginMailbox } from "../src/core/mailbox";
import { sessionDirFor } from "../src/core/origin";
import { monitorOrigin } from "../src/core/origin-prefixes";
import { recoverDispatched } from "../src/daemon/recovery";
import { createLogger } from "../src/log";
import { NO_ANSWER } from "../src/omp/answers";
import { redact } from "../src/redact";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";
import { type MonitorRig, makeMonitorRig } from "./helpers/monitor-rig";
import { SendFaultDriver } from "./helpers/send-fault-driver";

// A monitor turn is only run again when it is certain the last one ran no tool: a send left `uncertain` needs a
// session record proving a tool-free failure, and an empty answer of a turn that used tools ends the event.
const T0 = Date.UTC(2026, 5, 1, 0, 0, 0);
const MINUTE = 60_000;
const SETTLED: readonly string[] = ["failed", "failed_no_retry", "delivered", "authored", "no_report"];

let rig: MonitorRig;
let boxes: Map<string, OriginMailbox>;
let sessions: FakeSessionStore;
let prompts: string[];

beforeEach(() => {
	rig = makeMonitorRig("jabbu-monitor-tool-rerun-", T0);
	rig.store.setOwnerHome({ platform: "discord", conversationId: "123456789012345678" }); // gitleaks:allow (fake snowflake)
	boxes = new Map();
	sessions = new FakeSessionStore();
	prompts = [];
});
afterEach(async () => {
	for (const box of boxes.values()) await box.close();
	await rig.cleanup();
});

const addMonitor = () =>
	rig.store.monitors.addMonitor({
		name: "deploy",
		trigger: { kind: "at", at: new Date(T0).toISOString() },
		instruction: "run deploy.sh once",
		overlap: "queue",
		enabled: true,
	});

const log = () => createLogger({ sink: (line) => rig.logLines.push(line), clock: rig.clock, redact });

/** A scheduler routed to real mailboxes whose drivers count the prompts they are sent. */
function schedule(
	makeDriver: (options: FakeOmpDriverOptions, sessionDir: string) => FakeOmpDriver,
	options: FakeOmpDriverOptions = {},
): void {
	const mailbox = (key: string): OriginMailbox => {
		let box = boxes.get(key);
		if (box === undefined) {
			box = new OriginMailbox({
				timezone: "Asia/Seoul",
				originKey: key,
				store: rig.store,
				clock: rig.clock,
				log: log(),
				statusProvider: () => "ok",
				sessionDirFor: (origin, epoch) => sessionDirFor(join(rig.dir, "sessions"), origin, epoch),
				driverFactory: (_origin, sessionDir) => {
					const driver = makeDriver({ ...options, sessionDir, store: sessions }, sessionDir);
					const prompt = driver.prompt.bind(driver);
					driver.prompt = (text) => {
						prompts.push(text);
						return prompt(text);
					};
					return driver;
				},
			});
			boxes.set(key, box);
		}
		return box;
	};
	rig.makeScheduler({ router: { mailbox, newEpochIfIdle: async () => false } });
}

/** Runs the first fire and then every retry the backoff would allow; `settled` waits for each turn's end. */
async function runAll(settled = false): Promise<void> {
	for (const minutes of [0, 11, 61, 241]) {
		rig.clock.advance(minutes * MINUTE);
		const due = rig.store.monitors.listEvents({}).every((event) => event.stage !== "failed_no_retry");
		const turn = settled && due ? nextSettle() : undefined;
		await rig.tick();
		await turn;
		await rig.tick();
	}
}

function nextSettle(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const off = rig.store.monitors.subscribe((event) => {
		if (!SETTLED.includes(event.stage)) return;
		off();
		resolve();
	});
	return promise;
}

const userEntry = (text: string) => ({
	id: "e3",
	parentId: "e2",
	type: "message",
	message: { role: "user", content: [{ type: "text", text }] },
});
const assistantEntry = (message: Record<string, unknown>) => ({
	id: "e4",
	parentId: "e3",
	type: "message",
	message: { role: "assistant", ...message },
});
const jsonl = (text: string, ...after: object[]) =>
	[{ id: "e2", parentId: null, type: "thinking_level_change" }, userEntry(text), ...after]
		.map((entry) => JSON.stringify(entry))
		.join("\n");

const RECORDS = {
	toolRan: (text: string) =>
		jsonl(
			text,
			assistantEntry({
				content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: {} }],
				stopReason: "toolUse",
			}),
		),
	unfinished: (text: string) => jsonl(text),
	unreadable: (text: string) => `${jsonl(text)}\n{"id":"e4","type":`,
	toolFree: (text: string) =>
		jsonl(text, assistantEntry({ content: [], stopReason: "error", errorMessage: "529 overloaded" })),
};

/** A send that reaches the child and times out, with the session record `record` writes (none: no file). */
function timedOutSend(record?: (text: string) => string): { write: (body: (text: string) => string) => void } {
	let sessionDir = "";
	let sent = "";
	let faulted = false;
	const write = (body: (text: string) => string): void => {
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(join(sessionDir, "2026-06-01.jsonl"), `${body(sent)}\n`);
	};
	class TimedOut extends SendFaultDriver {
		override async prompt(text: string): Promise<string> {
			if (!faulted) {
				faulted = true;
				sent = text;
				this.timeoutAfterDelivery = true;
				this.holding = true;
				if (record !== undefined) write(record);
			}
			return super.prompt(text);
		}
		holding = false;
	}
	schedule((options, dir) => {
		sessionDir ||= dir;
		// Only the timed-out turn is held: the retry answers on its own.
		return new TimedOut({ ...options, holdTurns: !faulted });
	});
	return { write };
}

describe("a monitor turn left uncertain", () => {
	test.each([
		["ran a tool", RECORDS.toolRan],
		["left no session record", undefined],
		["left an unreadable session record", RECORDS.unreadable],
		["has not ended yet", RECORDS.unfinished],
	])("is not run again when it %s", async (_label, record) => {
		const monitor = addMonitor();
		timedOutSend(record);

		await runAll();

		expect(prompts).toHaveLength(1);
		const [event] = rig.store.monitors.listEvents({ monitorId: monitor.id });
		expect(event?.stage).toBe("failed_no_retry");
		expect(event?.error).toBe("[turn failed] send_interrupted");
		const notices = rig.store.listDeliveries({ originKey: monitorOrigin(monitor.id) }).map((d) => d.body);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("자동 재시도 생략");
	});

	test("is run again when the mailbox already closed it as a proven tool-free failure", async () => {
		addMonitor();
		timedOutSend(RECORDS.toolFree);

		await runAll(false);

		expect(prompts).toHaveLength(2);
	});

	test("is run again when the scheduler reads the tool-free proof before the mailbox sweeps the row", async () => {
		const monitor = addMonitor();
		const send = timedOutSend();
		await rig.tick();
		const inbound = () => rig.store.listInbound({ originKey: monitorOrigin(monitor.id) });
		expect(inbound().map((row) => row.state)).toEqual(["uncertain"]);
		send.write(RECORDS.toolFree);

		await rig.tick();
		expect(rig.store.monitors.listEvents({ monitorId: monitor.id })[0]?.stage).toBe("failed");
		rig.clock.advance(11 * MINUTE);
		await rig.tick();

		expect(prompts).toHaveLength(2);
	});

	test("a prompt discarded before it was sent is run again", async () => {
		const monitor = addMonitor();
		const origin = monitorOrigin(monitor.id);
		await rig.tick(); // the rig's router sends nothing: the row stays pending
		const [first] = rig.store.listInbound({ originKey: origin });
		rig.store.discard(first?.platformMessageId ?? "");

		await rig.tick();
		rig.clock.advance(11 * MINUTE);
		await rig.tick();

		expect(rig.store.listInbound({ originKey: origin }).map((row) => row.state)).toEqual(["discarded", "pending"]);
	});
});

describe("a monitor turn with an empty answer", () => {
	test("that used a tool is not run again and the owner is told", async () => {
		const monitor = addMonitor();
		schedule((options) => new FakeOmpDriver(options), {
			toolCalls: [{ name: "bash", args: { command: "deploy.sh" } }],
			respond: () => "",
		});

		await runAll(true);

		expect(prompts).toHaveLength(1);
		const [event] = rig.store.monitors.listEvents({ monitorId: monitor.id });
		expect(event?.stage).toBe("failed_no_retry");
		expect(event?.error).toBe("[turn failed] empty_answer");
		const notices = rig.store.listDeliveries({ originKey: monitorOrigin(monitor.id) }).map((d) => d.body);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("empty_answer");
	});

	test("that used no tool is retried", async () => {
		addMonitor();
		schedule((options) => new FakeOmpDriver(options), { respond: () => "" });

		await runAll(true);

		expect(prompts).toHaveLength(4);
	});

	test.each([
		["used a tool", true, "failed_no_retry"],
		["used no tool", false, "failed"],
	] as const)("recovered after a restart: a turn that %s ends as %s", async (_label, tool, stage) => {
		const monitor = addMonitor();
		const origin = monitorOrigin(monitor.id);
		await rig.tick(); // dispatched; the rig's router sends nothing
		const [row] = rig.store.listInbound({ originKey: origin });
		const sessionDir = rig.store.getOrigin(origin)?.sessionDir ?? "";
		sessions.open(sessionDir);
		const entries = sessions.sessions.get(sessionDir)?.entries;
		const say = (id: string, message: Record<string, unknown>) =>
			entries?.push({ id, parentId: entries.at(-1)?.id ?? null, type: "message", message });
		say("e3", { role: "user", content: [{ type: "text", text: row?.textRef }] });
		if (tool) {
			say("e4", {
				role: "assistant",
				content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: {} }],
				stopReason: "toolUse",
			});
			say("e5", { role: "toolResult", toolCallId: "tc1", content: [{ type: "text", text: "ok" }] });
		}
		say("e6", { role: "assistant", content: [{ type: "text", text: NO_ANSWER }], stopReason: "stop" });
		rig.store.markDispatched(row?.platformMessageId ?? "", { opRef: "op-1", entryCursor: "e2" });

		const result = await recoverDispatched({
			store: rig.store,
			driverFactory: (_origin, dir) => new FakeOmpDriver({ sessionDir: dir, store: sessions }),
			log: log(),
		});

		expect(result.answered).toBe(1);
		const [event] = rig.store.monitors.listEvents({ monitorId: monitor.id });
		expect(event?.stage).toBe(stage);
		expect(event?.error).toBe("[turn failed] empty_answer");
	});
});
