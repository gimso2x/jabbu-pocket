import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRefusalFallbackReason, parseFallbackSelector } from "../src/core/mailbox-fallback";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import type { InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import { OmpDriverError } from "../src/omp/driver";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "../src/omp/fake-driver";
import { redact } from "../src/redact";
import { injectTargetLine } from "../src/safety/inject-target";
import type { Store } from "../src/store/db";

const ORIGIN = "discord/dm/200000000000000001";

/** The driver call of a new turn / a steer: the request under the Discord target line. */
const promptCall = (text: string): string => `prompt:${injectTargetLine(ORIGIN, text)}\n\n[현재 요청]\n${text}`;
const steerCall = (text: string): string => `steer:${injectTargetLine(ORIGIN, text)}\n\n[현재 요청]\n${text}`;

class FakeClock {
	t = 1_000_000;
	now(): number {
		return this.t;
	}
}

class FallbackTestDriver extends FakeOmpDriver {
	failSetModels = 0;
	failSetThinkings = 0;

	override async setModel(model: string): Promise<string> {
		if (this.failSetModels > 0) {
			this.failSetModels -= 1;
			this.calls.push(`setModel-failed:${model}`);
			throw new OmpDriverError("rpc_error", `setModel failed for ${model}`);
		}
		return super.setModel(model);
	}

	override async setThinking(level: string): Promise<void> {
		if (this.failSetThinkings > 0) {
			this.failSetThinkings -= 1;
			this.calls.push(`setThinking-failed:${level}`);
			throw new OmpDriverError("rpc_error", `setThinking failed for ${level}`);
		}
		return super.setThinking(level);
	}
}

async function untilFinal(
	router: OriginRouter,
	originKey: string,
	driver: FakeOmpDriver,
	action: () => void,
): Promise<void> {
	const seen = new Promise<void>((resolve) => {
		const off = driver.onFinal(() => {
			off();
			resolve();
		});
	});
	action();
	await seen;
	await router.mailbox(originKey).sweepIdle();
}

describe("parseFallbackSelector", () => {
	test("splits provider/id and thinking suffix while keeping colons inside model id", () => {
		expect(parseFallbackSelector("anthropic/claude-opus-5-5:medium")).toEqual({
			model: "anthropic/claude-opus-5-5",
			thinking: "medium",
		});
		expect(parseFallbackSelector("glm/glm-5.4:HIGH")).toEqual({
			model: "glm/glm-5.4",
			thinking: "high",
		});
		expect(parseFallbackSelector("openrouter/deepseek/r1:free")).toEqual({
			model: "openrouter/deepseek/r1:free",
		});
		expect(parseFallbackSelector("openrouter/deepseek/r1:free:high")).toEqual({
			model: "openrouter/deepseek/r1:free",
			thinking: "high",
		});
		expect(parseFallbackSelector("zai/a")).toEqual({ model: "zai/a" });
		expect(parseFallbackSelector("openai/gpt-5@openrouter")).toEqual({ model: "openai/gpt-5@openrouter" });
		expect(parseFallbackSelector("openai/gpt-5@openrouter:high")).toEqual({
			model: "openai/gpt-5@openrouter",
			thinking: "high",
		});
		expect(parseFallbackSelector("openai/gpt-5@openrouter:auto")).toEqual({
			model: "openai/gpt-5@openrouter",
			thinking: "auto",
		});
		expect(parseFallbackSelector("openrouter/qwen/qwen3:free@deepinfra:low")).toEqual({
			model: "openrouter/qwen/qwen3:free@deepinfra",
			thinking: "low",
		});
		expect(parseFallbackSelector("openrouter/qwen/qwen3:free@deepinfra")).toEqual({
			model: "openrouter/qwen/qwen3:free@deepinfra",
		});
		expect(parseFallbackSelector(undefined)).toBeUndefined();
		expect(parseFallbackSelector("")).toBeUndefined();
		expect(parseFallbackSelector("no-slash")).toBeUndefined();
		expect(parseFallbackSelector("zai/:medium")).toBeUndefined();
		expect(parseFallbackSelector("provider/id@")).toBeUndefined();
		expect(parseFallbackSelector("provider/@vendor")).toBeUndefined();
		expect(parseFallbackSelector("provider/id@a@b")).toBeUndefined();
		expect(parseFallbackSelector("provider/id@vendor:bogus")).toBeUndefined();
	});
});

describe("isRefusalFallbackReason", () => {
	test("matches classifier refusal and safety filter reasons while excluding limits and advisor role", () => {
		for (const reason of [
			"Request failed: Refusal (cyber): Cyber safeguards flagged this message.",
			"Request failed: Refusal (no details provided)",
			"Turn stopped: Refusal",
			"Refusal (reasoning_extraction): blocked",
			"Request failed: Content flagged by safety filters",
		]) {
			expect(isRefusalFallbackReason(reason)).toBe(true);
		}
		for (const reason of [
			"Request failed: 429 rate_limit_error",
			"Request failed: 529 overloaded_error",
			"Request failed: 503 Service Unavailable",
			"Request failed: 402 Payment Required",
			"Advisor request failed: Refusal (cyber)",
			undefined,
		]) {
			expect(isRefusalFallbackReason(reason)).toBe(false);
		}
	});
});

describe("OriginMailbox refusal fallback restore", () => {
	let dir: string;
	let store: Store;
	let sessionStore: FakeSessionStore;
	let drivers: FallbackTestDriver[];
	let lines: string[];
	let driverOptions: FakeOmpDriverOptions;
	let defaultModel: string | undefined;
	let defaultThinking: string | undefined;
	let failSetModels = 0;
	let failSetThinkings = 0;
	let seq = 0;

	const clock = new FakeClock();

	function makeRouter(): OriginRouter {
		return new OriginRouter({
			store,
			clock,
			timezone: "Asia/Seoul",
			log: createLogger({ sink: (line) => lines.push(line), clock, redact }),
			sessionsRoot: join(dir, "sessions"),
			statusProvider: async () => "ok",
			...(defaultModel === undefined ? {} : { defaultModel }),
			...(defaultThinking === undefined ? {} : { defaultThinking }),
			driverFactory: (originKey, sessionDir) => {
				const driver = new FallbackTestDriver({
					holdTurns: true,
					models: ["anthropic/claude-opus-5-5", "glm/glm-5.4", "hyeon/deepseek-v4.1-flash"],
					...driverOptions,
					sessionDir: sessionDir || sessionDirFor(join(dir, "sessions"), originKey, 1),
					store: sessionStore,
				});
				driver.failSetModels = failSetModels;
				driver.failSetThinkings = failSetThinkings;
				drivers.push(driver);
				return driver;
			},
		});
	}

	function msg(text: string): InboundRecord {
		const id = `m${++seq}`;
		return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: id };
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-fallback-"));
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		sessionStore = new FakeSessionStore();
		drivers = [];
		lines = [];
		driverOptions = {};
		defaultModel = "anthropic/claude-opus-5-5";
		defaultThinking = undefined;
		failSetModels = 0;
		failSetThinkings = 0;
	});

	afterEach(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test("restores pre-refusal model and thinking before next turn only once", async () => {
		const router = makeRouter();
		try {
			await router.route(msg("turn 1"));
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			driver.emitTestEvent({
				type: "retry_fallback_applied",
				from: "anthropic/claude-opus-5-5:medium",
				to: "glm/glm-5.4:high",
				role: "anthropic/claude-opus-5-5",
				reason: "Request failed: Refusal (cyber): Cyber safeguards flagged this message.",
			});
			await untilFinal(router, ORIGIN, driver, () => driver.release());

			await router.route(msg("turn 2"));
			await untilFinal(router, ORIGIN, driver, () => driver.release());

			await router.route(msg("turn 3"));
			await untilFinal(router, ORIGIN, driver, () => driver.release());

			expect(driver.calls).toEqual([
				"openSession",
				promptCall("turn 1"),
				"setModel:anthropic/claude-opus-5-5",
				"setThinking:medium",
				promptCall("turn 2"),
				promptCall("turn 3"),
			]);
			expect(
				lines.some(
					(line) =>
						line.includes("event=refusal_fallback_restored") &&
						line.includes("to=anthropic/claude-opus-5-5") &&
						line.includes("thinking=medium"),
				),
			).toBe(true);
		} finally {
			await router.close();
		}
	});

	test("restores defaultThinking when from has no suffix, and explicit /thinking wins", async () => {
		defaultThinking = "high";
		const router = makeRouter();
		try {
			await router.route(msg("turn 1"));
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			driver.emitTestEvent({
				type: "retry_fallback_applied",
				from: "anthropic/claude-opus-5-5",
				to: "glm/glm-5.4",
				role: "default",
				reason: "Request failed: Refusal (no details provided)",
			});
			await untilFinal(router, ORIGIN, driver, () => driver.release());

			await router.route(msg("turn 2"));
			await untilFinal(router, ORIGIN, driver, () => driver.release());

			// Second refusal followed by explicit !thinking low between turns: explicit thinking must win.
			await router.route(msg("turn 3"));
			driver.emitTestEvent({
				type: "retry_fallback_applied",
				from: "anthropic/claude-opus-5-5:high",
				to: "glm/glm-5.4:high",
				role: "default",
				reason: "Request failed: Content flagged by safety filters",
			});
			await untilFinal(router, ORIGIN, driver, () => driver.release());

			await router.route(msg("!thinking low"));
			await router.route(msg("turn 4"));
			await untilFinal(router, ORIGIN, driver, () => driver.release());

			expect(driver.calls).toEqual([
				"openSession",
				promptCall("turn 1"),
				"setModel:anthropic/claude-opus-5-5",
				"setThinking:high",
				promptCall("turn 2"),
				promptCall("turn 3"),
				"setThinking:low",
				"setModel:anthropic/claude-opus-5-5",
				"setThinking:low",
				promptCall("turn 4"),
			]);
		} finally {
			await router.close();
		}
	});

	test("multi-hop refusal keeps original model from first hop", async () => {
		const router = makeRouter();
		try {
			await router.route(msg("turn 1"));
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			driver.emitTestEvent({
				type: "retry_fallback_applied",
				from: "anthropic/claude-opus-5-5:medium",
				to: "glm/glm-5.4:high",
				role: "default",
				reason: "Request failed: Refusal (cyber)",
			});
			driver.emitTestEvent({
				type: "retry_fallback_applied",
				from: "glm/glm-5.4:high",
				to: "hyeon/deepseek-v4.1-flash",
				role: "default",
				reason: "Request failed: Refusal (cyber)",
			});
			await untilFinal(router, ORIGIN, driver, () => driver.release());

			await router.route(msg("turn 2"));
			await untilFinal(router, ORIGIN, driver, () => driver.release());

			expect(driver.calls).toEqual([
				"openSession",
				promptCall("turn 1"),
				"setModel:anthropic/claude-opus-5-5",
				"setThinking:medium",
				promptCall("turn 2"),
			]);
		} finally {
			await router.close();
		}
	});

	test("does not restore on non-refusal fallbacks or non-session roles", async () => {
		const router = makeRouter();
		try {
			await router.route(msg("turn 1"));
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			for (const event of [
				{
					type: "retry_fallback_applied",
					from: "anthropic/claude-opus-5-5:medium",
					to: "glm/glm-5.4:high",
					role: "default",
					reason: "Request failed: 429 rate_limit_error",
				},
				{
					type: "retry_fallback_applied",
					from: "anthropic/claude-opus-5-5:medium",
					to: "glm/glm-5.4:high",
					role: "default",
					reason: "Request failed: 529 overloaded_error",
				},
				{
					type: "retry_fallback_applied",
					from: "anthropic/claude-opus-5-5:medium",
					to: "glm/glm-5.4:high",
					role: "default",
					reason: "Request failed: 503 Service Unavailable",
				},
				{
					type: "retry_fallback_applied",
					from: "anthropic/claude-opus-5-5:medium",
					to: "glm/glm-5.4:high",
					role: "default",
					reason: "Request failed: 402 Payment Required",
				},
				{
					type: "retry_fallback_applied",
					from: "anthropic/claude-opus-5-5:high",
					to: "glm/glm-5.4:high",
					role: "advisor",
					reason: "Advisor request failed: Refusal (cyber)",
				},
				{
					type: "retry_fallback_applied",
					from: "fireworks/kimi",
					to: "fireworks/kimi-std",
					role: "fireworks-fast",
					reason: "Request failed: Refusal",
				},
			]) {
				driver.emitTestEvent(event);
			}
			await untilFinal(router, ORIGIN, driver, () => driver.release());

			await router.route(msg("turn 2"));
			await untilFinal(router, ORIGIN, driver, () => driver.release());

			expect(driver.calls).toEqual(["openSession", promptCall("turn 1"), promptCall("turn 2")]);
		} finally {
			await router.close();
		}
	});

	test("explicit !model between turns cancels pending refusal restore", async () => {
		const router = makeRouter();
		try {
			await router.route(msg("turn 1"));
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			driver.emitTestEvent({
				type: "retry_fallback_applied",
				from: "anthropic/claude-opus-5-5:medium",
				to: "glm/glm-5.4:high",
				role: "default",
				reason: "Request failed: Refusal (cyber)",
			});
			await untilFinal(router, ORIGIN, driver, () => driver.release());

			await router.route(msg("!model hyeon/deepseek-v4.1-flash"));
			await router.route(msg("turn 2"));
			await untilFinal(router, ORIGIN, driver, () => driver.release());

			expect(driver.calls).toEqual([
				"openSession",
				promptCall("turn 1"),
				"setModel:hyeon/deepseek-v4.1-flash",
				promptCall("turn 2"),
			]);
		} finally {
			await router.close();
		}
	});

	test("setModel failure warns and retries next turn; setThinking failure warns without blocking restore", async () => {
		failSetModels = 1;
		failSetThinkings = 1;
		const router = makeRouter();
		try {
			await router.route(msg("turn 1"));
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			driver.emitTestEvent({
				type: "retry_fallback_applied",
				from: "anthropic/claude-opus-5-5:medium",
				to: "glm/glm-5.4:high",
				role: "default",
				reason: "Request failed: Refusal (cyber)",
			});
			await untilFinal(router, ORIGIN, driver, () => driver.release());

			// Turn 2: setModel fails, turn still proceeds, pending stays armed.
			await router.route(msg("turn 2"));
			await untilFinal(router, ORIGIN, driver, () => driver.release());

			// Turn 3: setModel succeeds, setThinking fails once (warns), turn proceeds.
			await router.route(msg("turn 3"));
			await untilFinal(router, ORIGIN, driver, () => driver.release());

			expect(driver.calls).toEqual([
				"openSession",
				promptCall("turn 1"),
				"setModel-failed:anthropic/claude-opus-5-5",
				promptCall("turn 2"),
				"setModel:anthropic/claude-opus-5-5",
				"setThinking-failed:medium",
				promptCall("turn 3"),
			]);
			expect(lines.some((line) => line.includes("event=refusal_fallback_restore_failed"))).toBe(true);
			expect(lines.some((line) => line.includes("event=refusal_fallback_thinking_failed"))).toBe(true);
			expect(lines.some((line) => line.includes("event=refusal_fallback_restored"))).toBe(true);
		} finally {
			await router.close();
		}
	});

	test("steering a running turn after refusal fallback does not restore mid-turn", async () => {
		const router = makeRouter();
		try {
			await router.route(msg("turn 1"));
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			driver.emitTestEvent({
				type: "retry_fallback_applied",
				from: "anthropic/claude-opus-5-5:medium",
				to: "glm/glm-5.4:high",
				role: "default",
				reason: "Request failed: Refusal (cyber)",
			});
			await router.route(msg("steer 1"));
			expect(driver.calls).toEqual(["openSession", promptCall("turn 1"), steerCall("steer 1")]);

			await untilFinal(router, ORIGIN, driver, () => driver.release());
			await router.route(msg("turn 2"));
			await untilFinal(router, ORIGIN, driver, () => driver.release());

			expect(driver.calls).toEqual([
				"openSession",
				promptCall("turn 1"),
				steerCall("steer 1"),
				"setModel:anthropic/claude-opus-5-5",
				"setThinking:medium",
				promptCall("turn 2"),
			]);
		} finally {
			await router.close();
		}
	});

	test("preserves @vendor upstream route and :auto thinking across refusal restore", async () => {
		defaultModel = "openrouter/qwen/qwen3:free@deepinfra";
		driverOptions = {
			models: ["openrouter/qwen/qwen3:free@deepinfra", "glm/glm-5.4"],
			thinkingLevels: ["off", "low", "medium", "high", "auto"],
		};
		const router = makeRouter();
		try {
			await router.route(msg("turn 1"));
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			driver.emitTestEvent({
				type: "retry_fallback_applied",
				from: "openrouter/qwen/qwen3:free@deepinfra:auto",
				to: "glm/glm-5.4:high",
				role: "default",
				reason: "Request failed: Refusal (cyber)",
			});
			await untilFinal(router, ORIGIN, driver, () => driver.release());

			await router.route(msg("turn 2"));
			await untilFinal(router, ORIGIN, driver, () => driver.release());

			expect(driver.calls).toEqual([
				"openSession",
				promptCall("turn 1"),
				"setModel:openrouter/qwen/qwen3:free@deepinfra",
				"setThinking:auto",
				promptCall("turn 2"),
			]);
		} finally {
			await router.close();
		}
	});
});
