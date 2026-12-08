import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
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
import { join } from "node:path";
import { sameModelBase } from "../src/core/mailbox-model-hold";
import { recordPresetFailure } from "../src/core/mailbox-session-guard";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import type { InboundRecord } from "../src/core/types";
import { laneOriginKey, taskOriginKey } from "../src/lanes/status";
import { createLogger, type Logger } from "../src/log";
import { monitorOrigin } from "../src/monitors/ledger";
import { OmpDriverError, type OmpOpenResult, type OmpState } from "../src/omp/driver";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { injectTargetLine } from "../src/safety/inject-target";
import type { Store } from "../src/store/db";

const ORIGIN = "discord/dm/200000000000000001";
const OPUS = "anthropic/claude-opus-5-5";
const GLM = "glm/glm-5.4";
const HYEON = "hyeon/deepseek-v4.1-flash";
const MODELS = [OPUS, GLM, HYEON];

/** The driver call of a new turn: the request under the Discord target line. */
const promptCall = (text: string, originKey = ORIGIN): string =>
	`prompt:${injectTargetLine(originKey, text)}\n\n[현재 요청]\n${text}`;

interface TurnWarning {
	originKey: string;
	threadRef: string;
	text: string;
}

class FakeClock {
	t = 1_000_000;
	now(): number {
		return this.t;
	}
}

class HoldTestDriver extends FakeOmpDriver {
	failSetModels = 0;
	/** Reject `state()` like a wedged child whose `get_state` RPC times out. */
	failState = false;
	/** The call-site frames of every `state()` read so far (where the mailbox asked), and how many were made before the first prompt. */
	stateReaders: string[] = [];
	stateReadsAtFirstPrompt: number | undefined;

	override async setModel(model: string): Promise<string> {
		if (this.failSetModels > 0) {
			this.failSetModels -= 1;
			this.calls.push(`setModel-failed:${model}`);
			throw new OmpDriverError("rpc_error", `setModel failed for ${model}`);
		}
		return super.setModel(model);
	}

	override async state(): Promise<OmpState> {
		this.stateReaders.push(new Error().stack?.split("\n").slice(2, 6).join(" | ") ?? "");
		if (this.failState) throw new OmpDriverError("request_timeout", "get_state timed out");
		return super.state();
	}

	override async prompt(text: string): Promise<string> {
		this.stateReadsAtFirstPrompt ??= this.stateReaders.length;
		return super.prompt(text);
	}
}

/** Like real omp: resuming a session whose last `model_change` names a model the registry no longer lists throws. */
class RestoreGateDriver extends HoldTestDriver {
	readonly #sessionDir: string;
	readonly #listed: readonly string[];

	constructor(options: FakeOmpDriverOptions, sessionDir: string, listed: readonly string[]) {
		super(options);
		this.#sessionDir = sessionDir;
		this.#listed = listed;
	}

	#gate(): void {
		if (!existsSync(this.#sessionDir)) return;
		let newest: { file: string; mtimeMs: number } | undefined;
		for (const name of readdirSync(this.#sessionDir)) {
			if (!name.endsWith(".jsonl")) continue;
			const file = join(this.#sessionDir, name);
			const mtimeMs = statSync(file).mtimeMs;
			if (newest === undefined || mtimeMs > newest.mtimeMs) newest = { file, mtimeMs };
		}
		if (newest === undefined) return;
		const model = lastModelChangeOf(newest.file);
		if (model !== undefined && !this.#listed.includes(model)) {
			throw new OmpDriverError("rpc_error", `Could not restore model ${model}`);
		}
	}

	override async openSession(): Promise<OmpOpenResult> {
		this.#gate();
		return super.openSession();
	}
}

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

function writeSavedSession(sessionDir: string, model: string): string {
	mkdirSync(sessionDir, { recursive: true });
	const file = join(sessionDir, "2026-10-27T09-00-00-000Z_5eed0000.jsonl");
	const records = [
		JSON.stringify({ type: "session", version: 1, id: "5eed0000", timestamp: "2026-10-26T00:00:00.000Z", cwd: "/tmp" }),
		JSON.stringify({
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: "2026-10-27T08:00:00.000Z",
			message: { role: "user", content: [{ type: "text", text: "이전 턴" }] },
		}),
		JSON.stringify({
			type: "model_change",
			id: "e2",
			parentId: "e1",
			timestamp: "2026-10-27T09:00:00.000Z",
			model,
			role: "default",
		}),
	];
	writeFileSync(file, `${records.join("\n")}\n`);
	return file;
}

async function untilFinal(
	router: OriginRouter,
	originKey: string,
	driver: FakeOmpDriver,
	action: () => void,
): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const off = driver.onFinal(() => {
		off();
		resolve();
	});
	action();
	await promise;
	await router.mailbox(originKey).sweepIdle();
}

describe("sameModelBase", () => {
	test("11. ignores the :thinking suffix on either side but never the model id", () => {
		expect(sameModelBase("anthropic/claude-x", "anthropic/claude-x:high")).toBe(true);
		expect(sameModelBase("anthropic/claude-x:high", "anthropic/claude-x")).toBe(true);
		expect(sameModelBase("zai/glm-5.4:high", "zai/glm-5.4:low")).toBe(true);
		expect(sameModelBase("anthropic/claude-x", "anthropic/claude-y")).toBe(false);
		expect(sameModelBase("anthropic/claude-x", "zai/claude-x")).toBe(false);
	});

	test("11. an @vendor route only the expected side names is ignored; two different routes differ", () => {
		expect(sameModelBase("openai/gpt-5@openrouter", "openai/gpt-5")).toBe(true);
		expect(sameModelBase("openai/gpt-5@openrouter:high", "openai/gpt-5")).toBe(true);
		expect(sameModelBase("openai/gpt-5@openrouter", "openai/gpt-5@openrouter")).toBe(true);
		expect(sameModelBase("openai/gpt-5@openrouter", "openai/gpt-5@deepinfra")).toBe(false);
	});

	test("11. an @vendor route only the actual side names is ignored too; two different routes differ either way", () => {
		expect(sameModelBase("openai/gpt-5", "openai/gpt-5@openrouter")).toBe(true);
		expect(sameModelBase("openai/gpt-5", "openai/gpt-5@openrouter:high")).toBe(true);
		expect(sameModelBase("openai/gpt-5", "openai/gpt-5@deepinfra")).toBe(true);
		expect(sameModelBase("openai/gpt-5@openrouter", "openai/gpt-5@openrouter")).toBe(true);
		expect(sameModelBase("openai/gpt-5@openrouter", "openai/gpt-5@deepinfra")).toBe(false);
		expect(sameModelBase("openai/gpt-5@deepinfra", "openai/gpt-5@openrouter")).toBe(false);
		expect(sameModelBase("openai/gpt-4", "openai/gpt-5@openrouter")).toBe(false);
	});

	test("11. colons inside a model id split like parseFallbackSelector: only a thinking level is a suffix", () => {
		expect(sameModelBase("openrouter/deepseek/r1:free", "openrouter/deepseek/r1:free:high")).toBe(true);
		expect(sameModelBase("openrouter/deepseek/r1:free:high", "openrouter/deepseek/r1:free")).toBe(true);
		expect(sameModelBase("openrouter/deepseek/r1:free", "openrouter/deepseek/r1")).toBe(false);
		expect(sameModelBase("openrouter/qwen/qwen3:free@deepinfra", "openrouter/qwen/qwen3:free@deepinfra:auto")).toBe(
			true,
		);
		expect(sameModelBase("openrouter/qwen/qwen3:free@deepinfra:low", "openrouter/qwen/qwen3:free@deepinfra")).toBe(
			true,
		);
	});

	test("11. model ids are case-sensitive", () => {
		expect(sameModelBase("anthropic/Claude-x", "anthropic/claude-x")).toBe(false);
	});
});

describe("OriginMailbox model hold", () => {
	let dir: string;
	let store: Store;
	let sessionStore: FakeSessionStore;
	let drivers: HoldTestDriver[];
	let warnings: TurnWarning[];
	let lines: string[];
	let log: Logger;
	let driverOptions: FakeOmpDriverOptions;
	let defaultModel: string | undefined;
	let restoreListed: readonly string[] | undefined;
	let sessionBackupsRoot: string | undefined;
	let seq = 0;

	const clock = new FakeClock();

	function makeRouter(): OriginRouter {
		return new OriginRouter({
			store,
			clock,
			timezone: "Asia/Seoul",
			log,
			sessionsRoot: join(dir, "sessions"),
			statusProvider: async () => "ok",
			...(defaultModel === undefined ? {} : { defaultModel }),
			...(sessionBackupsRoot === undefined ? {} : { sessionBackupsRoot }),
			onTurnWarning: (info) => {
				warnings.push(info);
			},
			driverFactory: (originKey, sessionDir) => {
				const options: FakeOmpDriverOptions = {
					holdTurns: true,
					models: MODELS,
					...driverOptions,
					sessionDir: sessionDir || sessionDirFor(join(dir, "sessions"), originKey, 1),
					store: sessionStore,
				};
				const driver =
					restoreListed === undefined
						? new HoldTestDriver(options)
						: new RestoreGateDriver(options, options.sessionDir ?? "", restoreListed);
				drivers.push(driver);
				return driver;
			},
		});
	}

	function msg(text: string, extra: Partial<InboundRecord> = {}): InboundRecord {
		const id = `m${++seq}`;
		return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: id, ...extra };
	}

	/** The owner pinned `model` for `originKey` (as `!model` does) and the child applies it fine. */
	function pin(originKey: string, model: string): void {
		store.ensureOrigin(originKey, sessionDirFor(join(dir, "sessions"), originKey, 1));
		store.setOriginSettings(originKey, { model });
	}

	/** Pinned like `pin`, and applying it was already given up after 2 failures: the child keeps its recorded model. */
	function pinAbandoned(originKey: string, model: string): void {
		pin(originKey, model);
		for (let i = 0; i < 2; i += 1) {
			const error = new OmpDriverError("rpc_error", `Model not found: ${model}`);
			recordPresetFailure(store, originKey, "model", model, error, log);
		}
	}

	/** Every `state()` read before the first prompt came from opening the child: the turn-start check asked for none. */
	function expectStateReadOnlyWhileOpening(driver: HoldTestDriver): void {
		const beforePrompt = driver.stateReaders.slice(0, driver.stateReadsAtFirstPrompt);
		expect(beforePrompt.length).toBeGreaterThan(0);
		for (const reader of beforePrompt) expect(reader).toContain("#ensureDriver");
	}

	const holdCursor = `model_hold:${ORIGIN}`;
	const promptCalls = (driver: HoldTestDriver): string[] => driver.calls.filter((call) => call.startsWith("prompt:"));
	const deliveriesOf = (threadRef: string) => store.listDeliveries({}).filter((d) => d.threadRef === threadRef);
	const holdWarnings = (): TurnWarning[] => warnings.filter((w) => w.text.includes("!model"));
	const settle = (router: OriginRouter, driver: HoldTestDriver, originKey = ORIGIN): Promise<void> =>
		untilFinal(router, originKey, driver, () => driver.release());

	function fallbackEvent(
		driver: HoldTestDriver,
		over: { from?: string; to?: string; reason?: string; role?: string } = {},
	): void {
		driver.emitTestEvent({
			type: "retry_fallback_applied",
			from: `${OPUS}:medium`,
			to: `${GLM}:high`,
			role: "default",
			reason: "Request failed: 429 rate_limit_error",
			...over,
		});
	}

	/** Pinned GLM, the pin's application abandoned, the child runs OPUS: the first message is held. */
	async function heldFirstMessage(
		router: OriginRouter,
		text = "hello",
	): Promise<{ driver: HoldTestDriver; row: InboundRecord }> {
		pinAbandoned(ORIGIN, GLM);
		const row = msg(text);
		await router.route(row);
		const driver = drivers[0];
		if (!driver) throw new Error("missing driver");
		return { driver, row };
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-model-hold-"));
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		sessionStore = new FakeSessionStore();
		drivers = [];
		warnings = [];
		lines = [];
		log = createLogger({ sink: (line) => lines.push(line), clock, redact });
		driverOptions = {};
		defaultModel = undefined;
		restoreListed = undefined;
		sessionBackupsRoot = undefined;
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("1. pinned model whose apply was abandoned holds the message: pending, no prompt, one warning, ⏸ in !queue", async () => {
		const router = makeRouter();
		try {
			const { driver, row } = await heldFirstMessage(router);
			expect(store.getInbound(row.platformMessageId)?.state).toBe("pending");
			expect(promptCalls(driver)).toEqual([]);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]?.originKey).toBe(ORIGIN);
			expect(warnings[0]?.threadRef).toBe(row.threadRef);
			expect(warnings[0]?.text).toContain(GLM);
			expect(warnings[0]?.text).toContain(OPUS);
			expect(warnings[0]?.text).toContain("!model");
			expect(store.getCursor(holdCursor)).toBe(`${GLM}|${OPUS}`);

			const queue = msg("!queue");
			await router.route(queue);
			const body = deliveriesOf(queue.threadRef)
				.map((d) => d.body)
				.join("\n");
			expect(body.split("\n").some((line) => line.startsWith("⏸"))).toBe(true);
			expect(store.getInbound(row.platformMessageId)?.state).toBe("pending");
			expect(promptCalls(driver)).toEqual([]);
			expect(warnings).toHaveLength(1);
		} finally {
			await router.close();
		}
	});

	test("2. accepting the running model with !model <active> releases the hold and sends the waiting message in the same sweep", async () => {
		const router = makeRouter();
		try {
			const { driver, row } = await heldFirstMessage(router);
			expect(store.getCursor(holdCursor)).toBeDefined();

			await router.route(msg(`!model ${OPUS}`));
			expect(promptCalls(driver)).toEqual([promptCall("hello")]);
			expect(store.getInbound(row.platformMessageId)?.state).not.toBe("pending");
			expect(store.getCursor(holdCursor)).toBeUndefined();
			expect(holdWarnings()).toHaveLength(1);
			await settle(router, driver);
		} finally {
			await router.close();
		}
	});

	test("3. restoring the pinned model with !model <expected> releases the hold and sends the waiting message", async () => {
		const router = makeRouter();
		try {
			const { driver, row } = await heldFirstMessage(router);

			await router.route(msg(`!model ${GLM}`));
			expect(driver.calls).toContain(`setModel:${GLM}`);
			expect(promptCalls(driver)).toEqual([promptCall("hello")]);
			expect(store.getInbound(row.platformMessageId)?.state).not.toBe("pending");
			expect(store.getCursor(holdCursor)).toBeUndefined();
			await settle(router, driver);
		} finally {
			await router.close();
		}
	});

	test("13. !model <pinned> releases the hold even when driver.state() cannot be read: the choice is judged from what setModel applied, not from a re-read", async () => {
		const router = makeRouter();
		try {
			const { driver, row } = await heldFirstMessage(router);
			driver.failState = true; // the get_state RPC times out from here on
			const readsBefore = driver.stateReaders.length;

			await router.route(msg(`!model ${GLM}`));
			expect(driver.calls).toContain(`setModel:${GLM}`);
			expect(driver.stateReaders.length).toBe(readsBefore);
			expect(promptCalls(driver)).toEqual([promptCall("hello")]);
			expect(store.getInbound(row.platformMessageId)?.state).not.toBe("pending");
			expect(store.getCursor(holdCursor)).toBeUndefined();
			driver.failState = false;
			await settle(router, driver);
		} finally {
			await router.close();
		}
	});

	test("4a. in one drain [message A, !model <pinned>, message B]: the command releases the hold and A goes out before B", async () => {
		const router = makeRouter();
		try {
			const { driver } = await heldFirstMessage(router, "message A");
			// Two more rows land while the first is still held; one drain then sees A, the command and B as pending.
			store.recordInbound({
				originKey: ORIGIN,
				platformMessageId: "cmd-model",
				textRef: `!model ${GLM}`,
				threadRef: "cmd-model",
			});
			store.recordInbound({
				originKey: ORIGIN,
				platformMessageId: "msg-b",
				textRef: "message B",
				threadRef: "msg-b",
			});
			await router.mailbox(ORIGIN).resumePending();

			const at = (needle: string): number => driver.calls.findIndex((call) => call.includes(needle));
			const setModelAt = driver.calls.indexOf(`setModel:${GLM}`);
			const aAt = at("message A");
			const bAt = at("message B");
			expect(setModelAt).toBeGreaterThanOrEqual(0);
			expect(aAt).toBeGreaterThan(setModelAt);
			expect(bAt).toBeGreaterThan(aAt);
			expect(driver.calls.filter((call) => call.includes("message A"))).toHaveLength(1);
			expect(driver.calls.filter((call) => call.includes("message B"))).toHaveLength(1);
			expect(driver.calls[aAt]?.startsWith("prompt:")).toBe(true);
			expect(store.listInbound({ originKey: ORIGIN, state: "pending" })).toEqual([]);
		} finally {
			await router.close();
		}
	});

	test("4b. a bare !model (the lookup) does not release the hold", async () => {
		const router = makeRouter();
		try {
			const { driver, row } = await heldFirstMessage(router);
			const lookup = msg("!model");
			await router.route(lookup);
			expect(deliveriesOf(lookup.threadRef).length).toBeGreaterThan(0);
			expect(store.getInbound(row.platformMessageId)?.state).toBe("pending");
			expect(promptCalls(driver)).toEqual([]);
			expect(store.getCursor(holdCursor)).toBe(`${GLM}|${OPUS}`);
		} finally {
			await router.close();
		}
	});

	test("4c. after the hold is released the next message on the same driver is not held again", async () => {
		const router = makeRouter();
		try {
			const { driver } = await heldFirstMessage(router);
			await router.route(msg(`!model ${GLM}`));
			await settle(router, driver);

			const next = msg("next one");
			await router.route(next);
			expect(promptCalls(driver)).toEqual([promptCall("hello"), promptCall("next one")]);
			expect(store.getInbound(next.platformMessageId)?.state).not.toBe("pending");
			expect(holdWarnings()).toHaveLength(1);
			expect(drivers).toHaveLength(1);
			await settle(router, driver);
		} finally {
			await router.close();
		}
	});

	test("5. the hold warning goes out once: more held messages and a router built over the same store add none", async () => {
		const first = makeRouter();
		let second: OriginRouter | undefined;
		try {
			await heldFirstMessage(first);
			for (const text of ["again 1", "again 2", "again 3"]) await first.route(msg(text));
			expect(warnings).toHaveLength(1);
			expect(store.listInbound({ originKey: ORIGIN, state: "pending" })).toHaveLength(4);

			// A killed process never detaches its child, so the first router stays as it is: a new one reads the same store.
			second = makeRouter();
			await second.route(msg("after restart"));
			expect(drivers).toHaveLength(2);
			expect(promptCalls(drivers[1] as HoldTestDriver)).toEqual([]);
			expect(store.listInbound({ originKey: ORIGIN, state: "pending" })).toHaveLength(5);
			expect(warnings).toHaveLength(1);
		} finally {
			await first.close();
			await second?.close();
		}
	});

	test("6. a configured fallback during a turn only notifies: the turn completes, the next message goes out, no repeat", async () => {
		defaultModel = OPUS;
		const router = makeRouter();
		try {
			await router.route(msg("turn 1"));
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			fallbackEvent(driver);
			await settle(router, driver);

			await router.route(msg("turn 2"));
			expect(promptCalls(driver)).toEqual([promptCall("turn 1"), promptCall("turn 2")]);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]?.text).toContain(OPUS);
			expect(warnings[0]?.text).toContain(GLM);
			expect(holdWarnings()).toEqual([]);
			// The very same fallback reported again does not notify again.
			fallbackEvent(driver);
			await settle(router, driver);
			await router.route(msg("turn 3"));
			expect(promptCalls(driver)).toHaveLength(3);
			expect(warnings).toHaveLength(1);

			// omp goes back to the owner's model; the next turn sees no mismatch.
			fallbackEvent(driver, { from: `${GLM}:high`, to: OPUS });
			await settle(router, driver);
			await router.route(msg("turn 4"));
			expect(promptCalls(driver)).toHaveLength(4);
			expect(warnings).toHaveLength(1);

			// A different fallback after the return notifies anew.
			fallbackEvent(driver, { from: `${OPUS}:medium`, to: `${HYEON}:low` });
			await settle(router, driver);
			await router.route(msg("turn 5"));
			expect(promptCalls(driver)).toHaveLength(5);
			expect(warnings).toHaveLength(2);
			expect(warnings[1]?.text).toContain(HYEON);
			expect(holdWarnings()).toEqual([]);
			await settle(router, driver);
		} finally {
			await router.close();
		}
	});

	test("7a. a refusal fallback that is restored before the next turn neither holds nor warns", async () => {
		defaultModel = OPUS;
		const router = makeRouter();
		try {
			await router.route(msg("turn 1"));
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			fallbackEvent(driver, { reason: "Request failed: Refusal (cyber): Cyber safeguards flagged this message." });
			await settle(router, driver);

			await router.route(msg("turn 2"));
			expect(driver.calls).toContain(`setModel:${OPUS}`);
			expect(promptCalls(driver)).toEqual([promptCall("turn 1"), promptCall("turn 2")]);
			expect(warnings).toEqual([]);
			await settle(router, driver);
		} finally {
			await router.close();
		}
	});

	test("7b. a pinned model whose refusal-fallback restore was abandoned holds the next message", async () => {
		pin(ORIGIN, OPUS);
		const router = makeRouter();
		try {
			await router.route(msg("turn 1"));
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			driver.failSetModels = 2;
			fallbackEvent(driver, { reason: "Request failed: Refusal (cyber)" });
			await settle(router, driver);

			// Restore attempt 1 fails; the refusal fallback still explains the model, so the turn goes out.
			await router.route(msg("turn 2"));
			expect(promptCalls(driver)).toEqual([promptCall("turn 1"), promptCall("turn 2")]);
			expect(holdWarnings()).toEqual([]);
			await settle(router, driver);

			// Attempt 2 fails and is given up: the fallback model stays with nothing explaining it.
			const held = msg("turn 3");
			await router.route(held);
			expect(promptCalls(driver)).toHaveLength(2);
			expect(store.getInbound(held.platformMessageId)?.state).toBe("pending");
			expect(holdWarnings()).toHaveLength(1);
			expect(holdWarnings()[0]?.text).toContain(OPUS);
			expect(holdWarnings()[0]?.text).toContain(GLM);
			expect(lines.some((line) => line.includes("event=refusal_fallback_restore_abandoned"))).toBe(true);
		} finally {
			await router.close();
		}
	});

	test("7c. a routed fallback model matching the pin does not hold after its restore is abandoned", async () => {
		pin(ORIGIN, "openai/gpt-5");
		driverOptions = { models: ["openai/gpt-5", "openai/gpt-5@openrouter", GLM] };
		const router = makeRouter();
		try {
			await router.route(msg("turn 1"));
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			driver.failSetModels = 2;
			fallbackEvent(driver, {
				from: "openai/gpt-5:medium",
				to: "openai/gpt-5@openrouter",
				reason: "Request failed: Refusal (cyber)",
			});
			await settle(router, driver);

			// Restore attempt 1 fails; the refusal fallback still explains the model, so the turn goes out.
			await router.route(msg("turn 2"));
			expect(promptCalls(driver)).toEqual([promptCall("turn 1"), promptCall("turn 2")]);
			expect(holdWarnings()).toEqual([]);
			await settle(router, driver);

			// Attempt 2 fails and is given up — but the child still runs the pinned model via its route, so no hold.
			const third = msg("turn 3");
			await router.route(third);
			expect(promptCalls(driver)).toHaveLength(3);
			expect(store.getInbound(third.platformMessageId)?.state).not.toBe("pending");
			expect(holdWarnings()).toEqual([]);
			expect(lines.some((line) => line.includes("event=refusal_fallback_restore_abandoned"))).toBe(true);
			await settle(router, driver);
		} finally {
			await router.close();
		}
	});

	test("14a. a bare !model listing keeps the pending refusal-fallback restore: the next turn still restores", async () => {
		defaultModel = OPUS;
		const router = makeRouter();
		try {
			await router.route(msg("turn 1"));
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			fallbackEvent(driver, { reason: "Request failed: Refusal (cyber): Cyber safeguards flagged this message." });
			await settle(router, driver);

			await router.route(msg("!model")); // listing only: no choice took effect
			await router.route(msg("turn 2"));
			expect(driver.calls).toContain(`setModel:${OPUS}`);
			expect(promptCalls(driver)).toEqual([promptCall("turn 1"), promptCall("turn 2")]);
			expect(warnings).toEqual([]);
			await settle(router, driver);
		} finally {
			await router.close();
		}
	});

	test("14b. an unpickable !model arg keeps the pending refusal-fallback restore: the next turn still restores", async () => {
		defaultModel = OPUS;
		const router = makeRouter();
		try {
			await router.route(msg("turn 1"));
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			fallbackEvent(driver, { reason: "Request failed: Refusal (cyber): Cyber safeguards flagged this message." });
			await settle(router, driver);

			const bad = msg("!model zzz-no-such-model");
			await router.route(bad);
			expect(
				deliveriesOf(bad.threadRef)
					.map((d) => d.body)
					.join("\n"),
			).toContain("모델을 하나로 고를 수 없습니다");
			expect(driver.calls.filter((c) => c.startsWith("setModel:"))).toEqual([]);
			await router.route(msg("turn 2"));
			expect(driver.calls).toContain(`setModel:${OPUS}`);
			expect(promptCalls(driver)).toEqual([promptCall("turn 1"), promptCall("turn 2")]);
			expect(warnings).toEqual([]);
			await settle(router, driver);
		} finally {
			await router.close();
		}
	});

	test("14c. a busy-refused !model during a turn keeps the pending refusal-fallback restore", async () => {
		defaultModel = OPUS;
		const router = makeRouter();
		try {
			await router.route(msg("turn 1"));
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			fallbackEvent(driver, { reason: "Request failed: Refusal (cyber): Cyber safeguards flagged this message." });
			const busy = msg(`!model ${GLM}`);
			await router.route(busy);
			expect(
				deliveriesOf(busy.threadRef)
					.map((d) => d.body)
					.join("\n"),
			).toContain("작업 중에는 쓸 수 없습니다");
			expect(driver.calls.filter((c) => c.startsWith("setModel:"))).toEqual([]);
			await settle(router, driver);

			await router.route(msg("turn 2"));
			expect(driver.calls).toContain(`setModel:${OPUS}`);
			expect(promptCalls(driver)).toEqual([promptCall("turn 1"), promptCall("turn 2")]);
			expect(warnings).toEqual([]);
			await settle(router, driver);
		} finally {
			await router.close();
		}
	});

	test("8. with only a default model (no pin) a different running model passes with one warning, not a hold", async () => {
		defaultModel = OPUS;
		driverOptions = { restoredModel: GLM };
		const router = makeRouter();
		try {
			const first = msg("turn 1");
			await router.route(first);
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			expect(promptCalls(driver)).toEqual([promptCall("turn 1")]);
			expect(store.getInbound(first.platformMessageId)?.state).not.toBe("pending");
			expect(warnings).toHaveLength(1);
			expect(warnings[0]?.text).toContain(OPUS);
			expect(warnings[0]?.text).toContain(GLM);
			expect(holdWarnings()).toEqual([]);
			expect(store.getCursor(holdCursor)).toBeDefined();

			await settle(router, driver);
			await router.route(msg("turn 2"));
			expect(promptCalls(driver)).toHaveLength(2);
			expect(warnings).toHaveLength(1);
			await settle(router, driver);
		} finally {
			await router.close();
		}
	});

	for (const [label, originKey] of [
		["lane", laneOriginKey("l-model-hold")],
		["[TASK] worker", taskOriginKey("worker-model-hold")],
	] as const) {
		test(`9. a ${label} origin is never held: the message goes out and its own thread gets one warning`, async () => {
			pinAbandoned(originKey, GLM);
			const router = makeRouter();
			try {
				const row = msg("do the work", { originKey });
				await router.route(row);
				const driver = drivers[0];
				if (!driver) throw new Error("missing driver");
				expect(promptCalls(driver)).toHaveLength(1);
				expect(promptCalls(driver)[0]).toContain("do the work");
				expect(store.getInbound(row.platformMessageId)?.state).not.toBe("pending");
				expect(warnings).toHaveLength(1);
				expect(warnings[0]?.originKey).toBe(originKey);
				expect(warnings[0]?.threadRef).toBe(row.threadRef);
				expect(warnings[0]?.text).toContain(GLM);
				expect(warnings[0]?.text).toContain(OPUS);
				await settle(router, driver, originKey);
			} finally {
				await router.close();
			}
		});
	}

	test("9. a monitor origin is never held: the message goes out", async () => {
		const monitor = store.monitors.addMonitor({
			name: "brief",
			trigger: { kind: "cron", schedule: "0 9 * * *", timezone: "UTC" },
			instruction: "x",
			overlap: "queue",
			enabled: true,
			model: GLM,
		});
		const originKey = monitorOrigin(monitor.id);
		pinAbandoned(originKey, GLM);
		const router = makeRouter();
		try {
			const row = msg("fire", { originKey });
			await router.route(row);
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			expect(promptCalls(driver)).toHaveLength(1);
			expect(promptCalls(driver)[0]).toContain("fire");
			expect(store.getInbound(row.platformMessageId)?.state).not.toBe("pending");
			expect(holdWarnings()).toEqual([]);
			await settle(router, driver, originKey);
		} finally {
			await router.close();
		}
	});

	test("10a. no expected model at all: no hold, no warning, and the turn start reads no extra state", async () => {
		const router = makeRouter();
		try {
			await router.route(msg("hello"));
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			expect(promptCalls(driver)).toEqual([promptCall("hello")]);
			expect(warnings).toEqual([]);
			expect(store.getCursor(holdCursor)).toBeUndefined();
			expectStateReadOnlyWhileOpening(driver);
			await settle(router, driver);
		} finally {
			await router.close();
		}
	});

	test("10b. an agy/ default model: no hold, no warning, no extra state read", async () => {
		defaultModel = "agy/gemini-3-pro";
		const router = makeRouter();
		try {
			await router.route(msg("hello"));
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			expect(promptCalls(driver)).toEqual([promptCall("hello")]);
			expect(warnings).toEqual([]);
			expect(store.getCursor(holdCursor)).toBeUndefined();
			expectStateReadOnlyWhileOpening(driver);
			await settle(router, driver);
		} finally {
			await router.close();
		}
	});

	test("10c. an agy/ model pinned with !model: no hold, no warning", async () => {
		pinAbandoned(ORIGIN, "agy/gemini-3-pro");
		const router = makeRouter();
		try {
			await router.route(msg("hello"));
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			expect(promptCalls(driver)).toEqual([promptCall("hello")]);
			expect(warnings).toEqual([]);
			expect(store.getCursor(holdCursor)).toBeUndefined();
			expectStateReadOnlyWhileOpening(driver);
			await settle(router, driver);
		} finally {
			await router.close();
		}
	});

	test("12. a healed session file warns once with from and to, and the same message restarts its turn", async () => {
		defaultModel = "zai/glm-5.3";
		driverOptions = { models: ["zai/glm-5.3"] };
		restoreListed = ["zai/glm-5.3"];
		sessionBackupsRoot = join(dir, "session-backups");
		const file = writeSavedSession(sessionDirFor(join(dir, "sessions"), ORIGIN, 1), OPUS);
		const router = makeRouter();
		try {
			const row = msg("다시 가자");
			await router.route(row);
			expect(lastModelChangeOf(file)).toBe("zai/glm-5.3");
			expect(drivers).toHaveLength(2);
			const restarted = drivers[1];
			if (!restarted) throw new Error("missing retry driver");
			expect(promptCalls(restarted)).toEqual([promptCall("다시 가자")]);
			expect(store.getInbound(row.platformMessageId)?.state).not.toBe("pending");
			expect(lines.some((line) => line.includes("model_file_healed"))).toBe(true);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]?.threadRef).toBe(row.threadRef);
			expect(warnings[0]?.text).toContain(OPUS);
			expect(warnings[0]?.text).toContain("zai/glm-5.3");
			await settle(router, restarted);
		} finally {
			await router.close();
		}
	});
});
