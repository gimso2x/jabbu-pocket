import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PresetConfig } from "../src/config";
import { isRefusalFallbackReason } from "../src/core/mailbox-fallback";
import { healSessionFileFor, sameModelBase } from "../src/core/mailbox-model-hold";
import { STEER_ANSWER_NOTE } from "../src/core/mailbox-notices";
import { recordPresetFailure } from "../src/core/mailbox-session-guard";
import { applyOriginSettings } from "../src/core/mailbox-settings";
import { parseFallbackSelector } from "../src/core/model-id";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import { laneOriginKey, monitorOrigin, TASK_ORIGIN_PREFIX } from "../src/core/origin-prefixes";
import { presetCursorKey } from "../src/core/presets";
import type { InboundRecord } from "../src/core/types";
import { createLogger, type Logger } from "../src/log";
import { OmpDriverError, type OmpOpenResult, type OmpState } from "../src/omp/driver";
import type { SessionLeaseCheck } from "../src/omp/session-lease";
import { redact } from "../src/redact";
import { injectTargetLine } from "../src/safety/inject-target";
import type { Store } from "../src/store/db";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";
import { useTempDirs } from "./helpers/tracked-temp-dir";

describe("mailbox-fallback", () => {
	const tempDir = useTempDirs();

	const ORIGIN = "discord/dm/200000000000000001";

	/** The driver call of a new turn / a steer: the request under the Discord target line. */
	const promptCall = (text: string): string => `prompt:${injectTargetLine(ORIGIN, text)}\n\n[현재 요청]\n${text}`;
	const steerCall = (text: string): string =>
		`steer:${injectTargetLine(ORIGIN, text)}\n\n${STEER_ANSWER_NOTE}\n\n[현재 요청]\n${text}`;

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
			expect(parseFallbackSelector("glm/glm-5.4:HIGH")).toEqual({ model: "glm/glm-5.4", thinking: "high" });
			expect(parseFallbackSelector("openrouter/deepseek/r1:free")).toEqual({ model: "openrouter/deepseek/r1:free" });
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
				"Request failed: upstream reply had only an unparseable tool_call block (tool_call body 1538 bytes: invalid character '%' after object key:value pair at offset 979; raw 20999 bytes)",
				"Request failed: upstream error: upstream reply had only an unparseable tool_call block (tool_call body 2103 bytes: invalid character 'h' at offset 1588; raw 119149 bytes)",
			]) {
				expect(isRefusalFallbackReason(reason)).toBe(true);
			}
			for (const reason of [
				"Request failed: 429 rate_limit_error",
				"Request failed: 502 Bad Gateway",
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

		async function firstTurn(router: OriginRouter): Promise<FallbackTestDriver> {
			await router.route(msg("turn 1"));
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			return driver;
		}

		async function withRouter(fn: (router: OriginRouter, driver: FallbackTestDriver) => Promise<void>): Promise<void> {
			const router = makeRouter();
			try {
				await fn(router, await firstTurn(router));
			} finally {
				await router.close();
			}
		}

		function settle(router: OriginRouter, driver: FallbackTestDriver): Promise<void> {
			return untilFinal(router, ORIGIN, driver, () => driver.release());
		}

		function fallbackEvent(
			driver: FallbackTestDriver,
			reason: string,
			over: { from?: string; to?: string; role?: string } = {},
		): void {
			driver.emitTestEvent({
				type: "retry_fallback_applied",
				from: "anthropic/claude-opus-5-5:medium",
				to: "glm/glm-5.4:high",
				role: "default",
				reason,
				...over,
			});
		}

		beforeEach(() => {
			dir = tempDir("jabbu-fallback-");
			store = openBotStore(join(dir, "jabbu.db"), clock);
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
		});

		test("restores pre-refusal model and thinking before next turn only once", async () => {
			await withRouter(async (router, driver) => {
				fallbackEvent(driver, "Request failed: Refusal (cyber): Cyber safeguards flagged this message.", {
					role: "anthropic/claude-opus-5-5",
				});
				await settle(router, driver);

				await router.route(msg("turn 2"));
				await settle(router, driver);

				await router.route(msg("turn 3"));
				await settle(router, driver);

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
			});
		});

		test("restores defaultThinking when from has no suffix, and the conversation's own thinking wins", async () => {
			defaultThinking = "high";
			await withRouter(async (router, driver) => {
				fallbackEvent(driver, "Request failed: Refusal (no details provided)", {
					from: "anthropic/claude-opus-5-5",
					to: "glm/glm-5.4",
				});
				await settle(router, driver);

				await router.route(msg("turn 2"));
				await settle(router, driver);

				// Second refusal, then a thinking level of the conversation's own between turns: that one must win.
				await router.route(msg("turn 3"));
				fallbackEvent(driver, "Request failed: Content flagged by safety filters", {
					from: "anthropic/claude-opus-5-5:high",
				});
				await settle(router, driver);

				store.setOriginSettings(ORIGIN, { thinking: "low" });
				await router.route(msg("turn 4"));
				await settle(router, driver);

				expect(driver.calls).toEqual([
					"openSession",
					"setThinking:high",
					promptCall("turn 1"),
					"setModel:anthropic/claude-opus-5-5",
					"setThinking:high",
					promptCall("turn 2"),
					promptCall("turn 3"),
					"setModel:anthropic/claude-opus-5-5",
					"setThinking:low",
					promptCall("turn 4"),
				]);
			});
		});

		test("multi-hop refusal keeps original model from first hop", async () => {
			await withRouter(async (router, driver) => {
				fallbackEvent(driver, "Request failed: Refusal (cyber)");
				fallbackEvent(driver, "Request failed: Refusal (cyber)", {
					from: "glm/glm-5.4:high",
					to: "hyeon/deepseek-v4.1-flash",
				});
				await settle(router, driver);

				await router.route(msg("turn 2"));
				await settle(router, driver);

				expect(driver.calls).toEqual([
					"openSession",
					promptCall("turn 1"),
					"setModel:anthropic/claude-opus-5-5",
					"setThinking:medium",
					promptCall("turn 2"),
				]);
			});
		});

		test("does not restore on non-refusal fallbacks or non-session roles", async () => {
			await withRouter(async (router, driver) => {
				fallbackEvent(driver, "Request failed: 429 rate_limit_error");
				fallbackEvent(driver, "Request failed: 529 overloaded_error");
				fallbackEvent(driver, "Request failed: 503 Service Unavailable");
				fallbackEvent(driver, "Request failed: 402 Payment Required");
				fallbackEvent(driver, "Advisor request failed: Refusal (cyber)", {
					from: "anthropic/claude-opus-5-5:high",
					role: "advisor",
				});
				fallbackEvent(driver, "Request failed: Refusal", {
					from: "fireworks/kimi",
					to: "fireworks/kimi-std",
					role: "fireworks-fast",
				});
				await settle(router, driver);

				await router.route(msg("turn 2"));
				await settle(router, driver);

				expect(driver.calls).toEqual(["openSession", promptCall("turn 1"), promptCall("turn 2")]);
			});
		});

		test("explicit !model between turns cancels pending refusal restore", async () => {
			await withRouter(async (router, driver) => {
				fallbackEvent(driver, "Request failed: Refusal (cyber)");
				await settle(router, driver);

				await router.route(msg("!model hyeon/deepseek-v4.1-flash"));
				await router.route(msg("turn 2"));
				await settle(router, driver);

				expect(driver.calls).toEqual([
					"openSession",
					promptCall("turn 1"),
					"setModel:hyeon/deepseek-v4.1-flash",
					promptCall("turn 2"),
				]);
			});
		});

		test("setModel failure warns and retries next turn; setThinking failure warns without blocking restore", async () => {
			failSetModels = 1;
			failSetThinkings = 1;
			await withRouter(async (router, driver) => {
				fallbackEvent(driver, "Request failed: Refusal (cyber)");
				await settle(router, driver);

				// Turn 2: setModel fails, turn still proceeds, pending stays armed.
				await router.route(msg("turn 2"));
				await settle(router, driver);

				// Turn 3: setModel succeeds, setThinking fails once (warns), turn proceeds.
				await router.route(msg("turn 3"));
				await settle(router, driver);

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
			});
		});

		test("steering a running turn after refusal fallback does not restore mid-turn", async () => {
			await withRouter(async (router, driver) => {
				fallbackEvent(driver, "Request failed: Refusal (cyber)");
				await router.route(msg("steer 1"));
				expect(driver.calls).toEqual(["openSession", promptCall("turn 1"), steerCall("steer 1")]);

				await settle(router, driver);
				await router.route(msg("turn 2"));
				await settle(router, driver);

				expect(driver.calls).toEqual([
					"openSession",
					promptCall("turn 1"),
					steerCall("steer 1"),
					"setModel:anthropic/claude-opus-5-5",
					"setThinking:medium",
					promptCall("turn 2"),
				]);
			});
		});

		test("preserves @vendor upstream route and :auto thinking across refusal restore", async () => {
			defaultModel = "openrouter/qwen/qwen3:free@deepinfra";
			driverOptions = {
				models: ["openrouter/qwen/qwen3:free@deepinfra", "glm/glm-5.4"],
				thinkingLevels: ["off", "low", "medium", "high", "auto"],
			};
			await withRouter(async (router, driver) => {
				fallbackEvent(driver, "Request failed: Refusal (cyber)", { from: "openrouter/qwen/qwen3:free@deepinfra:auto" });
				await settle(router, driver);

				await router.route(msg("turn 2"));
				await settle(router, driver);

				expect(driver.calls).toEqual([
					"openSession",
					promptCall("turn 1"),
					"setModel:openrouter/qwen/qwen3:free@deepinfra",
					"setThinking:auto",
					promptCall("turn 2"),
				]);
			});
		});
	});
});

describe("mailbox-model-hold", () => {
	const tempDir = useTempDirs();

	const ORIGIN = "discord/dm/200000000000000001";
	const PRESET_CHANNEL = "discord/ch/300000000000000001";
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
			JSON.stringify({
				type: "session",
				version: 1,
				id: "5eed0000",
				timestamp: "2026-10-26T00:00:00.000Z",
				cwd: "/tmp",
			}),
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
		let presets: Record<string, PresetConfig> | undefined;
		let restoreListed: readonly string[] | undefined;
		let sessionBackupsRoot: string | undefined;
		let routers: OriginRouter[];
		let seq = 0;

		const clock = new FakeClock();

		/** A router over the test's store, closed in `afterEach`. */
		function makeRouter(): OriginRouter {
			const router = new OriginRouter({
				store,
				clock,
				timezone: "Asia/Seoul",
				log,
				sessionsRoot: join(dir, "sessions"),
				statusProvider: async () => "ok",
				...(defaultModel === undefined ? {} : { defaultModel }),
				...(presets === undefined ? {} : { presets: () => presets }),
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
			routers.push(router);
			return router;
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
		/** Every reply delivered in `threadRef`, as one text. */
		const replyText = (threadRef: string): string =>
			deliveriesOf(threadRef)
				.map((d) => d.body)
				.join("\n");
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

		/** A new router that routes `row` as its first message, and the child that message opened. */
		async function firstTurn(row: InboundRecord): Promise<{ router: OriginRouter; driver: HoldTestDriver }> {
			const router = makeRouter();
			await router.route(row);
			const driver = drivers[0];
			if (!driver) throw new Error("missing driver");
			return { router, driver };
		}

		/** Pinned GLM, the pin's application abandoned, the child runs OPUS: the first message is held. */
		async function heldFirstMessage(text = "hello") {
			pinAbandoned(ORIGIN, GLM);
			const row = msg(text);
			return { ...(await firstTurn(row)), row };
		}

		/** Default model OPUS, and "turn 1" falls back on a refusal: a restore of OPUS is pending for the next turn. */
		async function refusedFirstTurn() {
			defaultModel = OPUS;
			const turn = await firstTurn(msg("turn 1"));
			fallbackEvent(turn.driver, { reason: "Request failed: Refusal (cyber): Cyber safeguards flagged this message." });
			return turn;
		}

		/** "turn 2" restores OPUS before it goes out, and nothing warns. */
		async function expectTurnTwoRestores(router: OriginRouter, driver: HoldTestDriver): Promise<void> {
			await router.route(msg("turn 2"));
			expect(driver.calls).toContain(`setModel:${OPUS}`);
			expect(promptCalls(driver)).toEqual([promptCall("turn 1"), promptCall("turn 2")]);
			expect(warnings).toEqual([]);
			await settle(router, driver);
		}

		/** "turn 1" ends on `fallback` and both restores fail: "turn 2" still goes out, "turn 3" meets the given-up restore. */
		async function abandonedRestore(fallback: Parameters<typeof fallbackEvent>[1]) {
			const { router, driver } = await firstTurn(msg("turn 1"));
			driver.failSetModels = 2;
			fallbackEvent(driver, fallback);
			await settle(router, driver);

			// Restore attempt 1 fails; the refusal fallback still explains the model, so the turn goes out.
			await router.route(msg("turn 2"));
			expect(promptCalls(driver)).toEqual([promptCall("turn 1"), promptCall("turn 2")]);
			expect(holdWarnings()).toEqual([]);
			await settle(router, driver);

			// Attempt 2 fails and is given up.
			const third = msg("turn 3");
			await router.route(third);
			expect(lines.some((line) => line.includes("event=refusal_fallback_restore_abandoned"))).toBe(true);
			return { router, driver, third };
		}

		beforeEach(() => {
			dir = tempDir("jabbu-model-hold-");
			store = openBotStore(join(dir, "jabbu.db"), clock);
			sessionStore = new FakeSessionStore();
			drivers = [];
			warnings = [];
			lines = [];
			log = createLogger({ sink: (line) => lines.push(line), clock, redact });
			driverOptions = {};
			defaultModel = undefined;
			presets = undefined;
			restoreListed = undefined;
			sessionBackupsRoot = undefined;
			routers = [];
		});

		afterEach(async () => {
			for (const router of routers) await router.close();
			store.close();
		});

		test("1. pinned model whose apply was abandoned holds the message: pending, no prompt, one warning, ⏸ in !queue", async () => {
			const { router, driver, row } = await heldFirstMessage();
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
			const body = replyText(queue.threadRef);
			expect(body.split("\n").some((line) => line.startsWith("⏸"))).toBe(true);
			expect(store.getInbound(row.platformMessageId)?.state).toBe("pending");
			expect(promptCalls(driver)).toEqual([]);
			expect(warnings).toHaveLength(1);
		});

		test("2. accepting the running model with !model <active> releases the hold and sends the waiting message in the same sweep", async () => {
			const { router, driver, row } = await heldFirstMessage();
			expect(store.getCursor(holdCursor)).toBeDefined();

			await router.route(msg(`!model ${OPUS}`));
			expect(promptCalls(driver)).toEqual([promptCall("hello")]);
			expect(store.getInbound(row.platformMessageId)?.state).not.toBe("pending");
			expect(store.getCursor(holdCursor)).toBeUndefined();
			expect(holdWarnings()).toHaveLength(1);
			await settle(router, driver);
		});

		test("3. restoring the pinned model with !model <expected> releases the hold and sends the waiting message", async () => {
			const { router, driver, row } = await heldFirstMessage();

			await router.route(msg(`!model ${GLM}`));
			expect(driver.calls).toContain(`setModel:${GLM}`);
			expect(promptCalls(driver)).toEqual([promptCall("hello")]);
			expect(store.getInbound(row.platformMessageId)?.state).not.toBe("pending");
			expect(store.getCursor(holdCursor)).toBeUndefined();
			await settle(router, driver);
		});

		test("13. !model <pinned> releases the hold even when driver.state() cannot be read: the choice is judged from what setModel applied, not from a re-read", async () => {
			const { router, driver, row } = await heldFirstMessage();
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
		});

		test("4a. in one drain [message A, !model <pinned>, message B]: the command releases the hold and A goes out before B", async () => {
			const { router, driver } = await heldFirstMessage("message A");
			// Two more rows land while the first is still held; one drain then sees A, the command and B as pending.
			for (const [id, textRef] of [
				["cmd-model", `!model ${GLM}`],
				["msg-b", "message B"],
			] as const)
				store.recordInbound({ originKey: ORIGIN, platformMessageId: id, textRef, threadRef: id });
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
		});

		test("4b. a bare !model (the lookup) does not release the hold", async () => {
			const { router, driver, row } = await heldFirstMessage();
			const lookup = msg("!model");
			await router.route(lookup);
			expect(deliveriesOf(lookup.threadRef).length).toBeGreaterThan(0);
			expect(store.getInbound(row.platformMessageId)?.state).toBe("pending");
			expect(promptCalls(driver)).toEqual([]);
			expect(store.getCursor(holdCursor)).toBe(`${GLM}|${OPUS}`);
		});

		test("4c. after the hold is released the next message on the same driver is not held again", async () => {
			const { router, driver } = await heldFirstMessage();
			await router.route(msg(`!model ${GLM}`));
			await settle(router, driver);

			const next = msg("next one");
			await router.route(next);
			expect(promptCalls(driver)).toEqual([promptCall("hello"), promptCall("next one")]);
			expect(store.getInbound(next.platformMessageId)?.state).not.toBe("pending");
			expect(holdWarnings()).toHaveLength(1);
			expect(drivers).toHaveLength(1);
			await settle(router, driver);
		});

		test("5. the hold warning goes out once: more held messages and a router built over the same store add none", async () => {
			const { router: first } = await heldFirstMessage();
			for (const text of ["again 1", "again 2", "again 3"]) await first.route(msg(text));
			expect(warnings).toHaveLength(1);
			expect(store.listInbound({ originKey: ORIGIN, state: "pending" })).toHaveLength(4);

			// A killed process never detaches its child, so the first router stays as it is: a new one reads the same store.
			await makeRouter().route(msg("after restart"));
			expect(drivers).toHaveLength(2);
			expect(promptCalls(drivers[1] as HoldTestDriver)).toEqual([]);
			expect(store.listInbound({ originKey: ORIGIN, state: "pending" })).toHaveLength(5);
			expect(warnings).toHaveLength(1);
		});

		test("6. a configured fallback during a turn only notifies: the turn completes, the next message goes out, no repeat", async () => {
			defaultModel = OPUS;
			const { router, driver } = await firstTurn(msg("turn 1"));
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
		});

		test("a long provider fallback reason does not split an emoji in the notice", async () => {
			defaultModel = OPUS;
			const { router, driver } = await firstTurn(msg("turn 1"));
			const prefix = "Request failed: 429 ";
			const detail = prefix + "가".repeat(119 - prefix.length);
			fallbackEvent(driver, { reason: `${detail}🙂 재시도` });
			await settle(router, driver);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]?.text).toContain(`(사유: ${detail}…).`);
		});

		test("7a. a refusal fallback that is restored before the next turn neither holds nor warns", async () => {
			const { router, driver } = await refusedFirstTurn();
			await settle(router, driver);
			await expectTurnTwoRestores(router, driver);
		});

		test("7b. a pinned model whose refusal-fallback restore was abandoned holds the next message", async () => {
			pin(ORIGIN, OPUS);
			const { driver, third } = await abandonedRestore({ reason: "Request failed: Refusal (cyber)" });
			// The fallback model stays with nothing explaining it.
			expect(promptCalls(driver)).toHaveLength(2);
			expect(store.getInbound(third.platformMessageId)?.state).toBe("pending");
			expect(holdWarnings()).toHaveLength(1);
			expect(holdWarnings()[0]?.text).toContain(OPUS);
			expect(holdWarnings()[0]?.text).toContain(GLM);
		});

		test("7c. a routed fallback model matching the pin does not hold after its restore is abandoned", async () => {
			pin(ORIGIN, "openai/gpt-5");
			driverOptions = { models: ["openai/gpt-5", "openai/gpt-5@openrouter", GLM] };
			const { router, driver, third } = await abandonedRestore({
				from: "openai/gpt-5:medium",
				to: "openai/gpt-5@openrouter",
				reason: "Request failed: Refusal (cyber)",
			});
			// The child still runs the pinned model via its route, so no hold.
			expect(promptCalls(driver)).toHaveLength(3);
			expect(store.getInbound(third.platformMessageId)?.state).not.toBe("pending");
			expect(holdWarnings()).toEqual([]);
			await settle(router, driver);
		});

		test("14a. a bare !model listing keeps the pending refusal-fallback restore: the next turn still restores", async () => {
			const { router, driver } = await refusedFirstTurn();
			await settle(router, driver);

			await router.route(msg("!model")); // listing only: no choice took effect
			await expectTurnTwoRestores(router, driver);
		});

		test("14b. an unpickable !model arg keeps the pending refusal-fallback restore: the next turn still restores", async () => {
			const { router, driver } = await refusedFirstTurn();
			await settle(router, driver);

			const bad = msg("!model zzz-no-such-model");
			await router.route(bad);
			expect(replyText(bad.threadRef)).toContain("모델을 하나로 고를 수 없습니다");
			expect(driver.calls.filter((c) => c.startsWith("setModel:"))).toEqual([]);
			await expectTurnTwoRestores(router, driver);
		});

		test("14c. a queued !model during a turn applies after settle and supersedes the pending refusal-fallback restore", async () => {
			const { router, driver } = await refusedFirstTurn();
			const busy = msg(`!model ${GLM}`);
			await router.route(busy);
			expect(replyText(busy.threadRef)).toContain("작업이 끝나면");
			expect(driver.calls.filter((c) => c.startsWith("setModel:"))).toEqual([]);
			await settle(router, driver);

			expect(driver.calls.filter((c) => c.startsWith("setModel:"))).toEqual([`setModel:${GLM}`]);
			await router.route(msg("turn 2"));
			expect(driver.calls.filter((c) => c.startsWith("setModel:"))).toEqual([`setModel:${GLM}`]);
			expect(promptCalls(driver)).toEqual([promptCall("turn 1"), promptCall("turn 2")]);
			expect(warnings).toEqual([]);
			await settle(router, driver);
		});

		test("8. with only a default model (no pin) a different running model is switched to the default before the turn", async () => {
			defaultModel = OPUS;
			driverOptions = { restoredModel: GLM };
			const first = msg("turn 1");
			const { router, driver } = await firstTurn(first);
			expect(driver.calls.indexOf(`setModel:${OPUS}`)).toBeLessThan(driver.calls.indexOf(promptCall("turn 1")));
			expect(promptCalls(driver)).toEqual([promptCall("turn 1")]);
			expect(store.getInbound(first.platformMessageId)?.state).not.toBe("pending");
			expect(warnings).toEqual([]);
			expect(holdWarnings()).toEqual([]);

			await settle(router, driver);
			await router.route(msg("turn 2"));
			expect(promptCalls(driver)).toHaveLength(2);
			expect(driver.calls.filter((call) => call === `setModel:${OPUS}`)).toHaveLength(1);
			expect(warnings).toEqual([]);
			await settle(router, driver);
		});

		/** A thread whose channel chose the `neon` preset (GLM) over the config default OPUS. */
		function channelPresetThread(): string {
			defaultModel = OPUS;
			presets = { neon: { model: GLM } };
			store.setCursor(presetCursorKey(PRESET_CHANNEL), "neon");
			return `${PRESET_CHANNEL}/t/300000000000000002`;
		}

		test("8b. a thread running its channel preset's model is not told about the config default", async () => {
			const thread = channelPresetThread();
			driverOptions = { restoredModel: GLM };
			const { router, driver } = await firstTurn(msg("turn 1", { originKey: thread }));
			expect(promptCalls(driver)).toEqual([promptCall("turn 1", thread)]);
			expect(warnings).toEqual([]);
			expect(lines.some((line) => line.includes("event=model_mismatch"))).toBe(false);
			await settle(router, driver, thread);
		});

		test("8c. a thread running the config default under a channel preset is switched to the preset's model before the turn", async () => {
			const thread = channelPresetThread();
			driverOptions = { restoredModel: OPUS };
			const first = msg("turn 1", { originKey: thread });
			const { router, driver } = await firstTurn(first);
			expect(driver.calls.indexOf(`setModel:${GLM}`)).toBeLessThan(driver.calls.indexOf(promptCall("turn 1", thread)));
			expect(promptCalls(driver)).toEqual([promptCall("turn 1", thread)]);
			expect(store.getInbound(first.platformMessageId)?.state).not.toBe("pending");
			expect(warnings).toEqual([]);
			expect(lines.some((line) => line.includes("event=model_mismatch"))).toBe(false);
			await settle(router, driver, thread);
		});

		for (const [label, originKey] of [
			["lane", laneOriginKey("l-model-hold")],
			["[TASK] worker", `${TASK_ORIGIN_PREFIX}worker-model-hold`],
		] as const) {
			test(`9. a ${label} origin is never held: the message goes out and its own thread gets one warning`, async () => {
				pinAbandoned(originKey, GLM);
				const row = msg("do the work", { originKey });
				const { router, driver } = await firstTurn(row);
				expect(promptCalls(driver)).toHaveLength(1);
				expect(promptCalls(driver)[0]).toContain("do the work");
				expect(store.getInbound(row.platformMessageId)?.state).not.toBe("pending");
				expect(warnings).toHaveLength(1);
				expect(warnings[0]?.originKey).toBe(originKey);
				expect(warnings[0]?.threadRef).toBe(row.threadRef);
				expect(warnings[0]?.text).toContain(GLM);
				expect(warnings[0]?.text).toContain(OPUS);
				await settle(router, driver, originKey);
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
			const row = msg("fire", { originKey });
			const { router, driver } = await firstTurn(row);
			expect(promptCalls(driver)).toHaveLength(1);
			expect(promptCalls(driver)[0]).toContain("fire");
			expect(store.getInbound(row.platformMessageId)?.state).not.toBe("pending");
			expect(holdWarnings()).toEqual([]);
			// Not held, but told: the pinned model omp could not apply is named in one model warning on the fire's thread.
			expect(warnings).toEqual([expect.objectContaining({ originKey, threadRef: row.threadRef, kind: "model" })]);
			expect(warnings[0]?.text).toContain(GLM);
			await settle(router, driver, originKey);
		});

		test.each([
			[
				"10a. no expected model at all: no hold, no warning, and the turn start reads no extra state",
				undefined,
				undefined,
			],
			["10b. an agy/ default model: no hold, no warning, no extra state read", "agy/gemini-3-pro", undefined],
			["10c. an agy/ model pinned with !model: no hold, no warning", undefined, "agy/gemini-3-pro"],
		])("%s", async (_name, defaultTo, abandonedPin) => {
			defaultModel = defaultTo;
			if (abandonedPin !== undefined) pinAbandoned(ORIGIN, abandonedPin);
			const { router, driver } = await firstTurn(msg("hello"));
			expect(promptCalls(driver)).toEqual([promptCall("hello")]);
			expect(warnings).toEqual([]);
			expect(store.getCursor(holdCursor)).toBeUndefined();
			expectStateReadOnlyWhileOpening(driver);
			await settle(router, driver);
		});

		test("12. a healed session file warns once with from and to, and the same message restarts its turn", async () => {
			defaultModel = "zai/glm-5.3";
			driverOptions = { models: ["zai/glm-5.3"] };
			restoreListed = ["zai/glm-5.3"];
			sessionBackupsRoot = join(dir, "session-backups");
			const file = writeSavedSession(sessionDirFor(join(dir, "sessions"), ORIGIN, 1), OPUS);
			const router = makeRouter();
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
		});
	});

	describe("healSessionFileFor", () => {
		let dir: string;
		let store: Store;
		let lines: string[];
		let log: Logger;
		let file: string;
		const clock = new FakeClock();

		const savedSessionText = (model: string): string =>
			`${[
				'{"type":"session","version":1,"id":"5eed0000","timestamp":"2026-10-26T00:00:00.000Z","cwd":"/tmp"}',
				'{"type":"message","id":"e1","parentId":null,"timestamp":"2026-10-27T08:00:00.000Z","message":{"role":"user","content":[{"type":"text","text":"이전 턴"}]}}',
				JSON.stringify({
					type: "model_change",
					id: "e2",
					parentId: "e1",
					timestamp: "2026-10-27T09:00:00.000Z",
					model,
					role: "default",
				}),
			].join("\n")}\n`;

		const filesInBackups = (): string[] => {
			const root = join(dir, "session-backups");
			return existsSync(root) ? readdirSync(root, { recursive: true }).map(String) : [];
		};

		const healWith = (lease: (originKey: string, sessionFile: string) => Promise<SessionLeaseCheck>) =>
			healSessionFileFor({
				store,
				log,
				originKey: ORIGIN,
				sessionBackupsRoot: join(dir, "session-backups"),
				checkSessionLease: lease,
			});

		beforeEach(() => {
			dir = tempDir("jabbu-heal-lease-");
			store = openBotStore(join(dir, "jabbu.db"), clock);
			lines = [];
			log = createLogger({ sink: (line) => lines.push(line), clock, redact });
			const sessionDir = sessionDirFor(join(dir, "sessions"), ORIGIN, 1);
			store.ensureOrigin(ORIGIN, sessionDir);
			store.setOriginSettings(ORIGIN, { model: GLM });
			mkdirSync(sessionDir, { recursive: true });
			file = join(sessionDir, "2026-10-27T09-00-00-000Z_5eed0000.jsonl");
			writeFileSync(file, savedSessionText(OPUS));
		});

		afterEach(() => store.close());

		test.each([
			["held", "omp_session_held"],
			["unknown", "session_header_unreadable"],
			["timed_out", "timeout"],
		] as const)("a %s lease leaves the session and backups untouched and warns", async (status, detail) => {
			const before = readFileSync(file, "utf8");
			const healed = await healWith(async () => ({ status, detail }));
			expect(healed).toBeUndefined();
			expect(readFileSync(file, "utf8")).toBe(before);
			expect(filesInBackups()).toEqual([]);
			expect(lines.some((line) => line.includes("model_file_healed"))).toBe(false);
			const skipped = lines.find((line) => line.includes("event=model_file_heal_skipped_lease"));
			expect(skipped).toBeDefined();
			expect(skipped).toContain(`status=${status}`);
			expect(skipped).toContain(`detail=${detail}`);
		});

		test("a throwing lease check fails closed as unknown and warns with the error", async () => {
			const before = readFileSync(file, "utf8");
			const healed = await healWith(async () => {
				throw new Error("lease probe failed");
			});
			expect(healed).toBeUndefined();
			expect(readFileSync(file, "utf8")).toBe(before);
			expect(filesInBackups()).toEqual([]);
			const skipped = lines.find((line) => line.includes("event=model_file_heal_skipped_lease"));
			expect(skipped).toBeDefined();
			expect(skipped).toContain("status=unknown");
			expect(skipped).toContain("lease probe failed");
		});

		test.each([undefined, "unsupported_subcommand"] as const)(
			"a free lease (detail: %s) heals the removed model and keeps a backup",
			async (detail) => {
				const healed = await healWith(async () =>
					detail === undefined ? { status: "free" } : { status: "free", detail },
				);
				expect(healed).toEqual({ file, from: OPUS, to: GLM });
				expect(readFileSync(file, "utf8")).toContain(`"model":"${GLM}"`);
				expect(filesInBackups().some((name) => name.endsWith(".jsonl"))).toBe(true);
				expect(lines.some((line) => line.includes("event=model_file_healed"))).toBe(true);
				expect(lines.some((line) => line.includes("model_file_heal_skipped_lease"))).toBe(false);
			},
		);
	});
});

describe("mailbox-settings", () => {
	const tempDir = useTempDirs();

	const ORIGIN = "discord/dm/200000000000000001";

	describe("applyOriginSettings", () => {
		let dir: string;
		let store: Store;
		let lines: string[];
		const clock = { now: () => 1_000_000 };

		beforeEach(() => {
			dir = tempDir("jabbu-settings-");
			store = openBotStore(join(dir, "jabbu.db"), clock);
			lines = [];
		});
		afterEach(() => {
			store.close();
		});

		test("a persisted thinking the model does not offer only warns and keeps the previous level", async () => {
			store.ensureOrigin(ORIGIN, join(dir, "sessions"));
			const origin = store.setOriginSettings(ORIGIN, { thinking: "xhigh" });
			const driver = new FakeOmpDriver({ thinkingLevels: ["off", "low"] });
			await driver.start();
			try {
				const log = createLogger({ sink: (line) => lines.push(line), clock, redact });
				await applyOriginSettings({ driver, store, originKey: ORIGIN, origin, defaultModel: undefined, log });
				expect(lines.some((line) => line.includes("thinking_apply_failed"))).toBe(true);
				expect((await driver.state()).thinking).toBe("medium");
				expect(driver.calls).not.toContain("setThinking:xhigh");
			} finally {
				await driver.stop();
			}
		});
	});
});
