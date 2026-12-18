import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROTATION_CONTEXT_HEADER } from "../src/core/mailbox-thread-context";
import { OriginRouter, openBotStore } from "../src/core/origin";
import type { InboundRecord } from "../src/core/types";
import { fallbackSystemPrompt, fallbackSystemPromptArgs } from "../src/daemon/agy-runtime";
import { createBotDriverFactory } from "../src/daemon/bot-driver";
import type { CreateOriginDriverInput } from "../src/daemon/runtime-types";
import { createLogger } from "../src/log";
import type { AgyAccountEntry, AgyAccountPool } from "../src/omp/agy-account-pool";
import { AgyOmpDriver } from "../src/omp/agy-driver";
import { AgyFallbackDriver } from "../src/omp/agy-fallback-driver";
import { AGY_FALLBACK_FOOTER_HEAD } from "../src/omp/agy-fallback-parts";
import { allAccountsExhaustedError } from "../src/omp/agy-quota";
import { keepTail, readTail } from "../src/omp/agy-stderr-tail";
import { OmpDriverError, type OmpFinal, type OmpOpenResult } from "../src/omp/driver";
import { redact } from "../src/redact";
import { spawnSystemPrompt } from "../src/safety/prompt";
import type { Store } from "../src/store/db";
import { makeHome } from "./helpers/bot-home";
import { FakeClock } from "./helpers/fake-clock";
import { FakeOmpDriver, type FakeOmpDriverOptions, FakeSessionStore } from "./helpers/fake-driver";

const ORIGIN = "discord/dm/200000000000000001";
const MODEL = "example/model";
const FOOTER = `${AGY_FALLBACK_FOOTER_HEAD} ${MODEL}으로 답함`;
const ROTATION = `${ROTATION_CONTEXT_HEADER}\n- 이전 질문: TEST-earlier question`;
const FALLBACK_BODY = "FALLBACK-BODY";
const NEXT_MESSAGE_NOTE = "다음 메시지부터";

/**
 * The inner agy driver: while `blocked`, start/openSession/prompt throw the all-exhausted error like the real driver
 * (`start()` marks itself started before the binding step throws). `midTurn429` ends the next turn with the last
 * account's 429 instead of answering, and `promptError` makes prompt fail with any other error.
 */
class FakeAgy extends FakeOmpDriver {
	blocked = false;
	midTurn429 = false;
	promptError: OmpDriverError | undefined;
	readonly #accounts: AgyAccountPool;
	readonly #clock: FakeClock;
	readonly #listeners = new Set<(final: OmpFinal) => void>();
	#turns = 0;

	constructor(options: FakeOmpDriverOptions, accounts: AgyAccountPool, clock: FakeClock) {
		super(options);
		this.#accounts = accounts;
		this.#clock = clock;
	}

	#exhausted(): OmpDriverError {
		return allAccountsExhaustedError(this.#accounts, this.#clock.now());
	}

	override async start(): Promise<void> {
		await super.start();
		if (this.blocked) throw this.#exhausted();
	}

	override async openSession(): Promise<OmpOpenResult> {
		if (this.blocked) throw this.#exhausted();
		return super.openSession();
	}

	override async prompt(text: string): Promise<string> {
		if (this.promptError !== undefined) throw this.promptError;
		if (this.blocked) throw this.#exhausted();
		if (!this.midTurn429) return super.prompt(text);
		this.calls.push(`prompt:${text}`);
		this.blocked = true;
		this.#turns += 1;
		const opRef = `agy_429_${this.#turns}`;
		// Never settle before `prompt()` has resolved: the final goes out on a later macrotask (same hop the fake
		// driver uses; there is no event to await because agy itself is simulated).
		setTimeout(() => {
			for (const listener of [...this.#listeners]) {
				listener({ opRef, status: "error", text: "", error: "agy rate limited (429): 모든 계정 한도 소진 (TEST)" });
			}
		}, 0);
		return opRef;
	}

	override onFinal(listener: (final: OmpFinal) => void): () => void {
		this.#listeners.add(listener);
		const off = super.onFinal(listener);
		return () => {
			this.#listeners.delete(listener);
			off();
		};
	}
}

/** The fallback child: counts `stop()` calls and can hold or fail `start()` / `prompt()`. */
class FakeFallback extends FakeOmpDriver {
	stops = 0;
	promptError: OmpDriverError | undefined;
	startGate: Promise<void> | undefined;
	readonly startEntered = Promise.withResolvers<void>();

	override async start(): Promise<void> {
		this.startEntered.resolve();
		if (this.startGate !== undefined) await this.startGate;
		// Like a real child: a `stop()` that arrives while the start is in flight kills it, so the start never completes.
		if (this.stops > 0) throw new OmpDriverError("not_started", "stopped while starting");
		return super.start();
	}

	override async prompt(text: string): Promise<string> {
		if (this.promptError !== undefined) throw this.promptError;
		return super.prompt(text);
	}

	override async stop(): Promise<void> {
		this.stops += 1;
		return super.stop();
	}
}

function count(text: string, part: string): number {
	return text.split(part).length - 1;
}

describe("AgyFallbackDriver through a real Mailbox", () => {
	let dir: string;
	let clock: FakeClock;
	let store: Store;
	let router: OriginRouter;
	let lines: string[];
	let answers: string[][];
	let failures: string[];
	let settleWaiters: Array<() => void>;
	let agy: FakeAgy;
	let wrapper: AgyFallbackDriver;
	let fallbacks: FakeFallback[];
	let fallbackOptions: FakeOmpDriverOptions;
	let configureFallback: (fallback: FakeFallback) => void;
	let startBlocked: boolean;
	let agyPromptError: OmpDriverError | undefined;
	let agyMidTurn429: boolean;
	let seq = 0;

	const accounts = {
		selectAvailable: (): AgyAccountEntry | null =>
			agy.blocked ? null : { name: "TEST-acct", tier: "primary", appDataDir: "TEST-acct-dir" },
		soonestReset: () => ({ name: "TEST-acct", until: clock.t + 3_600_000 }),
	};

	function msg(text: string): InboundRecord {
		const id = `m${++seq}`;
		return { platformMessageId: id, originKey: ORIGIN, ownerVerified: true, text, threadRef: id };
	}

	/** Resolves when the mailbox next records an answer or a turn failure. */
	function settled(): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		settleWaiters.push(resolve);
		return promise;
	}

	function signalSettled(): void {
		const waiters = settleWaiters;
		settleWaiters = [];
		for (const resolve of waiters) resolve();
	}

	/** Routes one message and waits until its turn was recorded and the mailbox is idle again. */
	async function turn(text: string): Promise<void> {
		const done = settled();
		await router.route(msg(text));
		await done;
		await router.mailbox(ORIGIN).sweepIdle();
	}

	function logged(event: string): string[] {
		return lines.filter((line) => line.includes(`event=${event} `) || line.endsWith(`event=${event}`));
	}

	/**
	 * Everything the Mailbox keeps about a failed turn: a final error's reason is in the notice, while a rejected
	 * `prompt()` reaches the owner as its error code only and keeps the message in the `dispatch_failed` log line.
	 */
	function failureEvidence(): string {
		return [...failures, ...logged("dispatch_failed"), ...logged("turn_failed")].join("\n");
	}

	function fallbackPrompts(): string[] {
		return fallbacks.flatMap((fallback) => fallback.calls.filter((call) => call.startsWith("prompt:")));
	}

	function allAnswersText(): string {
		return answers.map((parts) => parts.join("\n")).join("\n=====\n");
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-agy-fallback-"));
		clock = new FakeClock();
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		lines = [];
		answers = [];
		failures = [];
		settleWaiters = [];
		fallbacks = [];
		fallbackOptions = { respond: () => FALLBACK_BODY };
		configureFallback = () => undefined;
		startBlocked = false;
		agyPromptError = undefined;
		agyMidTurn429 = false;
		const recordAnswer = store.recordAnswer.bind(store);
		store.recordAnswer = (input) => {
			answers.push([...input.parts]);
			const result = recordAnswer(input);
			signalSettled();
			return result;
		};
		const recordTurnFailure = store.recordTurnFailure.bind(store);
		store.recordTurnFailure = (input) => {
			failures.push(input.notice);
			const result = recordTurnFailure(input);
			signalSettled();
			return result;
		};
		const log = createLogger({ sink: (line) => lines.push(line), clock, redact });
		const agyStore = new FakeSessionStore();
		const fallbackStore = new FakeSessionStore();
		router = new OriginRouter({
			store,
			clock,
			timezone: "Asia/Seoul",
			log,
			sessionsRoot: join(dir, "sessions"),
			statusProvider: async () => "ok",
			driverFactory: (originKey, sessionDir) => {
				agy = new FakeAgy(
					{ sessionDir, store: agyStore, respond: (prompt) => `AGY-ANSWER to ${prompt.length}` },
					accounts as unknown as AgyAccountPool,
					clock,
				);
				agy.blocked = startBlocked;
				agy.promptError = agyPromptError;
				agy.midTurn429 = agyMidTurn429;
				wrapper = new AgyFallbackDriver({
					agy,
					createFallback: () => {
						const fallback = new FakeFallback({ ...fallbackOptions, sessionDir, store: fallbackStore });
						configureFallback(fallback);
						fallbacks.push(fallback);
						return fallback;
					},
					fallbackModel: MODEL,
					accounts,
					now: () => clock.now(),
					rotationContext: () => ROTATION,
					log,
					originKey,
				});
				return wrapper;
			},
		});
	});

	afterEach(async () => {
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	describe("AC-2: all accounts blocked on a conversation turn", () => {
		test("the turn goes to the fallback through the Mailbox with the rotation context and one footer", async () => {
			await turn("first question");
			expect(allAnswersText()).toContain("AGY-ANSWER");
			expect(fallbacks).toHaveLength(0);

			agy.blocked = true;
			await turn("second question");

			expect(fallbacks).toHaveLength(1);
			const prompts = fallbackPrompts();
			expect(prompts).toHaveLength(1);
			expect(prompts[0]?.startsWith(`prompt:${ROTATION_CONTEXT_HEADER}`)).toBe(true);
			expect(prompts[0]).toContain("second question");
			expect(fallbacks[0]?.calls[0]).toBe("openSession");

			const delivered = (answers.at(-1) ?? []).join("\n");
			expect(count(delivered, FALLBACK_BODY)).toBe(1);
			expect(count(delivered, AGY_FALLBACK_FOOTER_HEAD)).toBe(1);
			expect(delivered).toContain(`${FALLBACK_BODY}\n\n${FOOTER}`);
			expect(logged("answer_entries_failed")).toEqual([]);
			expect(failures).toEqual([]);

			const used = logged("agy.fallback.used");
			expect(used).toHaveLength(1);
			expect(used[0]).toContain(`origin=${ORIGIN}`);
			expect(used[0]).toContain(`model=${MODEL}`);
			expect(used[0]).toContain("soonestReset=");
		});
	});

	describe("AC-3: cold start with every account already blocked", () => {
		test("start and openSession are swallowed and the first turn is answered by the fallback", async () => {
			startBlocked = true;
			await turn("cold question");

			expect(agy.calls.filter((call) => call.startsWith("prompt:"))).toEqual([]);
			expect(fallbackPrompts()).toHaveLength(1);
			expect(fallbackPrompts()[0]).toContain("cold question");
			const delivered = (answers.at(-1) ?? []).join("\n");
			expect(count(delivered, FALLBACK_BODY)).toBe(1);
			expect(count(delivered, AGY_FALLBACK_FOOTER_HEAD)).toBe(1);
			expect(logged("answer_entries_failed")).toEqual([]);
			expect(failures).toEqual([]);
			expect(logged("agy.fallback.used")).toHaveLength(1);
		});
	});

	describe("AC-4: no fallback unless the whole pool is exhausted", () => {
		test("a one-account 429 where agy continues stays on agy", async () => {
			// agy rotates to its next account itself: the pool still has one, so `blocked` stays false.
			await turn("rotating question");

			expect(fallbacks).toHaveLength(0);
			expect(agy.calls.filter((call) => call.startsWith("prompt:"))).toHaveLength(1);
			expect(allAnswersText()).toContain("AGY-ANSWER");
			expect(allAnswersText()).not.toContain(AGY_FALLBACK_FOOTER_HEAD);
			expect(logged("agy.fallback.used")).toEqual([]);
		});

		test("an unrelated agy error fails the turn and the fallback gets no prompt", async () => {
			agyPromptError = new OmpDriverError("rpc_error", "agy account pool unavailable: broken");
			const done = settled();
			await router.route(msg("question during outage"));
			await done;
			await router.mailbox(ORIGIN).sweepIdle();

			expect(fallbackPrompts()).toEqual([]);
			expect(failures).toHaveLength(1);
			expect(failureEvidence()).toContain("agy account pool unavailable");
			expect(answers).toEqual([]);
			expect(logged("agy.fallback.used")).toEqual([]);
		});

		test("the last account's 429 mid-turn fails that turn with a next-message hint and no fallback prompt", async () => {
			agyMidTurn429 = true;
			await turn("question hitting the limit");

			expect(fallbackPrompts()).toEqual([]);
			expect(failures).toHaveLength(1);
			const notice = failures[0] ?? "";
			const expectedEnd = `agy rate limited (429): 모든 계정 한도 소진 (TEST) ${NEXT_MESSAGE_NOTE} ${MODEL}로 답합니다`;
			expect(notice).toContain(expectedEnd);
			// The hint is the last part of the reason (what follows is the notice's own tail).
			expect(notice.indexOf(NEXT_MESSAGE_NOTE)).toBeGreaterThan(notice.indexOf("agy rate limited (429)"));
			expect(count(notice, NEXT_MESSAGE_NOTE)).toBe(1);
			expect(logged("agy.fallback.used")).toEqual([]);
		});
	});

	describe("AC-5: return to agy once an account frees up", () => {
		test("the next turn runs on agy with the rotation context, the idle fallback child is stopped silently", async () => {
			await turn("one");
			agy.blocked = true;
			await turn("two");
			expect(fallbacks).toHaveLength(1);
			expect(logged("agy.fallback.returned")).toEqual([]);

			agy.blocked = false;
			await turn("three");

			const agyPrompts = agy.calls.filter((call) => call.startsWith("prompt:"));
			expect(agyPrompts).toHaveLength(2);
			expect(agyPrompts[1]?.startsWith(`prompt:${ROTATION_CONTEXT_HEADER}`)).toBe(true);
			expect(agyPrompts[1]).toContain("three");
			expect(fallbackPrompts()).toHaveLength(1);
			expect(allAnswersText()).toContain("AGY-ANSWER");
			const third = (answers.at(-1) ?? []).join("\n");
			expect(third).not.toContain(AGY_FALLBACK_FOOTER_HEAD);

			const returned = logged("agy.fallback.returned");
			expect(returned).toHaveLength(1);
			expect(returned[0]).toContain(`origin=${ORIGIN}`);
			expect(fallbacks[0]?.stops).toBeGreaterThanOrEqual(1);
			expect(logged("answer_entries_failed")).toEqual([]);

			// The stopped fallback child's exit must not look like a crash of the Mailbox's driver, and the lane keeps working.
			await turn("four");
			expect(logged("omp_exit")).toEqual([]);
			expect(failures).toEqual([]);
			expect(answers).toHaveLength(4);
			expect((answers.at(-1) ?? []).join("\n")).toContain("AGY-ANSWER");
		});
	});

	describe("AC-6: fallback failures, abort and new session", () => {
		const failureCases: Array<{
			name: string;
			reason: string;
			options?: FakeOmpDriverOptions;
			promptError?: OmpDriverError;
		}> = [
			{
				name: "a rejecting fallback prompt",
				reason: "fallback prompt boom",
				promptError: new OmpDriverError("rpc_error", "fallback prompt boom"),
			},
			{
				name: "a rejecting fallback start",
				reason: "fallback start boom",
				options: { startError: new OmpDriverError("omp_executable_missing", "fallback start boom") },
			},
			{
				name: "an error final of the fallback turn",
				reason: "fallback respond boom",
				options: {
					respond: () => {
						throw new Error("fallback respond boom");
					},
				},
			},
		];

		for (const { name, reason, options, promptError } of failureCases) {
			test(`${name} fails the turn naming the exhaustion and the fallback's reason`, async () => {
				startBlocked = true;
				if (options !== undefined) fallbackOptions = options;
				configureFallback = (fallback) => {
					fallback.promptError = promptError;
				};
				await turn("question that cannot be answered");

				expect(failures).toHaveLength(1);
				expect(failures[0]).toContain("모든 계정 한도 소진");
				expect(failures[0]).toContain(reason);
				expect(answers).toEqual([]);
				const failed = logged("agy.fallback.failed");
				expect(failed).toHaveLength(1);
				expect(failed[0]).toContain(`origin=${ORIGIN}`);
				expect(failed[0]).toContain(`model=${MODEL}`);
				expect(failed[0]).toContain(reason);
			});
		}

		test("abort while the fallback is still starting ends the turn aborted and leaves no fallback child", async () => {
			startBlocked = true;
			const gate = Promise.withResolvers<void>();
			const createdFallback = Promise.withResolvers<FakeFallback>();
			configureFallback = (fallback) => {
				fallback.startGate = gate.promise;
				createdFallback.resolve(fallback);
			};
			const finals: OmpFinal[] = [];
			const gotFinal = Promise.withResolvers<void>();
			const done = settled();
			try {
				const routed = router.route(msg("question to abort"));
				const created = await createdFallback.promise;
				await created.startEntered.promise;
				const off = wrapper.onFinal((final) => {
					finals.push(final);
					gotFinal.resolve();
				});

				// The fallback's start() is blocked here; the abort must still end the turn and leave no child.
				const aborting = wrapper.abort();
				gate.resolve();
				await aborting;
				await routed; // prompt() resolved with an opRef: the final arrived after it
				await gotFinal.promise;
				off();
				await done;
				await router.mailbox(ORIGIN).sweepIdle();

				expect(finals).toHaveLength(1);
				expect(finals[0]?.status).toBe("aborted");
				expect(created.stops).toBeGreaterThanOrEqual(1);
				// No child left: a stopped fake driver refuses every call with `not_started`.
				await expect(created.state()).rejects.toMatchObject({ code: "not_started" });
				expect(created.calls.filter((call) => call.startsWith("prompt:"))).toEqual([]);
			} finally {
				gate.resolve();
			}
		});

		test("newSession discards the fallback session so the next fallback turn starts a fresh one", async () => {
			startBlocked = true;
			await turn("before reset");
			expect(fallbacks).toHaveLength(1);

			await wrapper.newSession();
			expect(agy.calls).toContain("newSession");

			await turn("after reset");
			const sessionCalls = fallbacks.flatMap((fallback) =>
				fallback.calls.filter((call) => call === "openSession" || call === "newSession"),
			);
			expect(sessionCalls[0]).toBe("openSession");
			expect(sessionCalls.at(-1)).toBe("newSession");
			expect(fallbackPrompts()).toHaveLength(2);
			expect(logged("answer_entries_failed")).toEqual([]);
			expect(failures).toEqual([]);
		});

		test("a successful newSession clears a stale pending replay so the next prompt does not start another session", async () => {
			await turn("first question");
			// The first `/new` lands while every account is blocked: swallowed, pending = "new". The throw
			// happens before the fake records the call, so attempts are counted at the patch.
			let failOnce = true;
			let attempts = 0;
			const realNewSession = agy.newSession.bind(agy);
			agy.newSession = async () => {
				attempts += 1;
				if (failOnce) {
					failOnce = false;
					throw allAccountsExhaustedError(accounts as unknown as AgyAccountPool, clock.now());
				}
				return realNewSession();
			};
			await wrapper.newSession();
			expect(attempts).toBe(1);
			expect(agy.calls.filter((call) => call === "newSession")).toHaveLength(0);

			// Accounts free up; the second `/new` succeeds and must clear the stale pending flag.
			await wrapper.newSession();
			expect(attempts).toBe(2);
			expect(agy.calls.filter((call) => call === "newSession")).toHaveLength(1);

			// The next prompt binds to the session the second `/new` created, not a replayed one.
			await turn("after reset");
			expect(attempts).toBe(2);
			expect(agy.calls.filter((call) => call === "newSession")).toHaveLength(1);
			expect(allAnswersText()).toContain("AGY-ANSWER");
			expect(failures).toEqual([]);
		});
	});

	describe("compactSide (r56 C-F5)", () => {
		test("reports the live side: agy, fallback while accounts are blocked, agy again", async () => {
			await turn("first question");
			expect(wrapper.compactSide()).toBe("agy");
			agy.blocked = true;
			await turn("second question");
			expect(fallbacks).toHaveLength(1);
			expect(wrapper.compactSide()).toBe("fallback");
			agy.blocked = false;
			await turn("third question");
			expect(wrapper.compactSide()).toBe("agy");
		});
	});
});

test("createBotDriverFactory wraps a conversation's agy driver only when agyAccounts.fallbackModel is set", () => {
	const h = makeHome("jabbu-fallback-factory-");
	try {
		const clock = { now: () => 1_000_000 };
		const factoryFor = (
			fallbackModel: string | undefined,
			registerHostMcp?: Parameters<typeof createBotDriverFactory>[0]["registerHostMcp"],
		) =>
			createBotDriverFactory({
				getConfig: () => ({
					...h.config,
					agent: "agy",
					agyExecutable: "/bin/true",
					agyAccounts: { dir: join(h.dir, "accounts"), ...(fallbackModel === undefined ? {} : { fallbackModel }) },
				}),
				secretsDir: join(h.dir, "secrets"),
				personaFiles: {
					persona: join(h.dir, "workspace", "persona.md"),
					soul: join(h.dir, "workspace", "soul.md"),
					owner: join(h.dir, "workspace", "owner.md"),
					secrets: { secretsDir: join(h.dir, "secrets"), configFile: h.config.configPath },
				},
				onPersonaError: () => {},
				clock,
				log: createLogger({ sink: () => {}, clock, redact }),
				ompModel: {},
				cwdFor: () => h.config.workspaceDir,
				peerTouched: () => false,
				floorsSurfaceFor: () => ({}),
				hostToolsFor: () => [],
				answerDialogsFor: () => undefined,
				rotationContextFor: () => null,
				botRpcEnv: () => ({ env: {} }),
				...(registerHostMcp === undefined ? {} : { registerHostMcp }),
			});
		expect(factoryFor(undefined)(ORIGIN, join(h.dir, "sessions", "a"))).toBeInstanceOf(AgyOmpDriver);
		expect(factoryFor(MODEL)(ORIGIN, join(h.dir, "sessions", "b"))).toBeInstanceOf(AgyFallbackDriver);
		// hasHostTools is true here; the fallback still gets its own tool-less prompt render (qa-ai n=49).
		const hostMcp: Parameters<typeof createBotDriverFactory>[0]["registerHostMcp"] = () => ({
			descriptor: { type: "http", name: "jabbu-host-tools", url: "http://127.0.0.1:1/mcp", headers: [] },
			revoke: () => {},
		});
		expect(factoryFor(MODEL, hostMcp)(ORIGIN, join(h.dir, "sessions", "c"))).toBeInstanceOf(AgyFallbackDriver);
	} finally {
		rmSync(h.dir, { recursive: true, force: true });
	}
});

describe("fallbackSystemPrompt (qa-ai n=49)", () => {
	const inputFor = (renderSystemPrompt?: (hostTools: boolean) => string): CreateOriginDriverInput =>
		({
			origin: ORIGIN,
			sessionDir: "/tmp/sessions/e1",
			systemPrompt: "PROMPT-WITH-TOOLS",
			unattended: false,
			...(renderSystemPrompt === undefined ? {} : { renderSystemPrompt }),
		}) as CreateOriginDriverInput;

	test("re-renders with hostTools:false and otherwise keeps the agy prompt", () => {
		const seen: boolean[] = [];
		const reRendered = fallbackSystemPrompt(
			inputFor((hostTools) => {
				seen.push(hostTools);
				return hostTools ? "TOOLS" : "NO-TOOLS";
			}),
		);
		expect(reRendered).toBe("NO-TOOLS");
		expect(seen).toEqual([false]);
		expect(fallbackSystemPrompt(inputFor())).toBe("PROMPT-WITH-TOOLS");
	});

	test("fallbackSystemPromptArgs: the re-rendered prompt becomes an owner-only file path in the fallback's session dir, not argv text", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-fallback-args-"));
		try {
			const big = `NO-TOOLS\n${"소울".repeat(50_000)}`;
			const args = fallbackSystemPromptArgs(
				join(dir, "omp-fallback"),
				inputFor(() => big),
			);
			expect(args).toEqual(["--append-system-prompt", join(dir, "omp-fallback", "system-prompt.md")]);
			expect(readFileSync(args[1] as string, "utf8")).toBe(big);
			expect(statSync(args[1] as string).mode & 0o777).toBe(0o600);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("hostTools:false drops every host tool line and adds the no-tools text", () => {
		const h = makeHome("jabbu-fallback-prompt-");
		try {
			const clock = { now: () => 1_000_000 };
			const render = (hostTools: boolean) =>
				spawnSystemPrompt({
					secretsDir: join(h.dir, "secrets"),
					originKey: ORIGIN,
					sessionDir: join(h.dir, "sessions", "e1"),
					hostTools,
					now: clock.now(),
					log: createLogger({ sink: () => {}, clock, redact }),
				});
			const withTools = render(true);
			const without = render(false);
			expect(withTools).toContain("jabbu_request_approval");
			expect(without).not.toContain("jabbu_request_approval");
		} finally {
			rmSync(h.dir, { recursive: true, force: true });
		}
	});
});

async function* chunks(...parts: number[][]): AsyncGenerator<Uint8Array> {
	for (const part of parts) yield Uint8Array.from(part);
}

const read = async (limit: number, ...parts: number[][]): Promise<string> => {
	const owner = { stderr: "" };
	await readTail(chunks(...parts), owner, limit);
	return owner.stderr;
};

const EMOJI = [0xf0, 0x9f, 0x98, 0x80]; // U+1F600, one surrogate pair

test("readTail decodes a character split across chunks whole", async () => {
	expect(await read(100, [0x41, 0xf0, 0x9f], [0x98, 0x80, 0x42])).toBe("A😀B");
	expect(await read(100, [0xf0], [0x9f], [0x98], [0x80])).toBe("😀");
});

test("readTail flushes an incomplete sequence at EOF to U+FFFD, like one-shot decoding", async () => {
	expect(await read(100, [0x41, 0xf0, 0x9f])).toBe("A\uFFFD");
	expect(await read(100, [0x41, 0xf0, 0x9f])).toBe(new TextDecoder().decode(Uint8Array.from([0x41, 0xf0, 0x9f])));
});

test("readTail with no output leaves stderr empty", async () => {
	expect(await read(100)).toBe("");
	expect(await read(100, [])).toBe("");
});

test("readTail's rolling window never starts on an orphaned low half, across appends", async () => {
	const owner = { stderr: "" };
	const seen: string[] = [];
	async function* feed(): AsyncGenerator<Uint8Array> {
		// 3 + pair + 7 units, limit 8: the third append cuts the window exactly between the pair's halves.
		for (const part of [new Array<number>(3).fill(0x42), EMOJI, new Array<number>(7).fill(0x42)]) {
			yield Uint8Array.from(part);
			await Promise.resolve();
			seen.push(owner.stderr);
		}
	}
	await readTail(feed(), owner, 8);
	expect(seen[1]).toBe("BBB😀");
	expect(owner.stderr).toBe("BBBBBBB");
	for (const tail of [...seen, owner.stderr]) expect(tail).not.toMatch(/^[\uDC00-\uDFFF]/);
});

test("keepTail keeps a whole pair when the cut lands before it and drops only the orphaned half when it lands inside", () => {
	expect(keepTail("AAA😀BB", 4)).toBe("😀BB");
	expect(keepTail("AAA😀BB", 3)).toBe("BB");
	expect(keepTail("AB", 5)).toBe("AB");
	expect(keepTail("", 5)).toBe("");
});
