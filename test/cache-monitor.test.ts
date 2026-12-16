import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OriginMailbox } from "../src/core/mailbox";
import type { ColdCacheInfo } from "../src/core/mailbox-types";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import type { InboundRecord } from "../src/core/types";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { childRestartCause, recordSpawnPrompt, spawnSnapshot } from "../src/turn/cache-miss-cause";
import {
	type CacheBaseline,
	type CacheCall,
	CacheMonitor,
	cacheCallOf,
	classifyCacheEconomics,
	classifyCacheMiss,
	formatCacheEconomicsNotice,
	formatCacheMissNotice,
	formatColdCacheNotice,
	isColdCache,
	shouldRotateOnColdResume,
} from "../src/turn/cache-monitor";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";

const MIN = 60_000;
const T0 = Date.parse("2026-11-10T03:00:00Z");
const MODEL = "claude-opus-5-5";

const baseline = (over: Partial<CacheBaseline> = {}): CacheBaseline => ({
	at: T0,
	provider: "anthropic",
	model: MODEL,
	prefix: 330_000,
	...over,
});

const call = (over: Partial<CacheCall> = {}): CacheCall => ({
	at: T0 + 10 * MIN,
	provider: "anthropic",
	model: MODEL,
	input: 12,
	cacheRead: 330_000,
	cacheWrite: 1_000,
	costCacheWrite: 0,
	...over,
});

const NO_FLAGS = { childRestarted: false, compacted: false };
const RESTARTED = { childRestarted: true, compacted: false };

describe("classifyCacheMiss", () => {
	test("same model, 10 minutes later, reading the whole previous prefix: no miss", () => {
		expect(classifyCacheMiss(baseline(), call(), NO_FLAGS)).toBeUndefined();
	});

	test("a restarted child that reads 28k of a 330k prefix: child_restart, 302k missed", () => {
		const miss = classifyCacheMiss(baseline(), call({ cacheRead: 28_000, cacheWrite: 302_000 }), RESTARTED);
		expect(miss).toMatchObject({
			reason: "child_restart",
			missedTokens: 302_000,
			cacheWrite: 302_000,
			prefixTokens: 330_000,
			gapMs: 10 * MIN,
		});
	});

	test("another model: model_switch, even after a restart", () => {
		const miss = classifyCacheMiss(baseline(), call({ model: "claude-haiku-5-5", cacheRead: 0 }), RESTARTED);
		expect(miss?.reason).toBe("model_switch");
		expect(classifyCacheMiss(baseline(), call({ provider: "openai", cacheRead: 0 }), NO_FLAGS)?.reason).toBe(
			"model_switch",
		);
	});

	test("anthropic 61 minutes later: expired, before child_restart", () => {
		const late = call({ at: T0 + 61 * MIN, cacheRead: 28_000 });
		expect(classifyCacheMiss(baseline(), late, RESTARTED)?.reason).toBe("expired");
		expect(classifyCacheMiss(baseline(), late, NO_FLAGS)?.reason).toBe("expired");
	});

	test("a provider with an unknown TTL is never expired", () => {
		const late = call({ at: T0 + 300 * MIN, provider: "zai", cacheRead: 28_000, cacheWrite: 302_000 });
		expect(classifyCacheMiss(baseline({ provider: "zai" }), late, NO_FLAGS)?.reason).toBe("unexplained");
	});

	test("the same restart conditions without the flag: unexplained", () => {
		const miss = classifyCacheMiss(baseline(), call({ cacheRead: 28_000, cacheWrite: 302_000 }), NO_FLAGS);
		expect(miss?.reason).toBe("unexplained");
		expect(miss?.missedTokens).toBe(302_000);
	});

	test("a compaction outranks expiry and restart", () => {
		const late = call({ at: T0 + 61 * MIN, cacheRead: 28_000 });
		expect(classifyCacheMiss(baseline(), late, { childRestarted: true, compacted: true })?.reason).toBe("compaction");
	});

	test("a prompt 20k+ shorter than the baseline prefix is a compaction even without the flag, also after a restart", () => {
		// Live record 12-08: 199,944 prefix, then the call after a mid-turn compaction read 34,654 and wrote 44,064.
		const after = call({ input: 4, cacheRead: 34_654, cacheWrite: 44_064 });
		expect(classifyCacheMiss(baseline({ prefix: 199_944 }), after, NO_FLAGS)?.reason).toBe("compaction");
		expect(classifyCacheMiss(baseline({ prefix: 199_944 }), after, RESTARTED)?.reason).toBe("compaction");
		// A provider without cache writes (glm): 77k sent uncached against a 199k prefix.
		const glm = { provider: "zai", model: "glm-5.4" };
		const uncached = call({ ...glm, input: 77_479, cacheRead: 448, cacheWrite: 0 });
		expect(classifyCacheMiss(baseline({ ...glm, prefix: 199_040 }), uncached, NO_FLAGS)?.reason).toBe("compaction");
	});

	test("a prompt about as long as the prefix is no compaction; expiry outranks a shrink", () => {
		// Live record 12-09: a restart that rewrote the same 96.5k (12,705 read + 83,811 written).
		const rewritten = call({ input: 4, cacheRead: 12_705, cacheWrite: 83_811 });
		expect(classifyCacheMiss(baseline({ prefix: 96_504 }), rewritten, RESTARTED)?.reason).toBe("child_restart");
		const lateAndShort = call({ at: T0 + 61 * MIN, cacheRead: 30_000, cacheWrite: 50_000 });
		expect(classifyCacheMiss(baseline(), lateAndShort, NO_FLAGS)?.reason).toBe("expired");
	});

	test("a 15k previous prefix is never a miss", () => {
		expect(classifyCacheMiss(baseline({ prefix: 15_000 }), call({ cacheRead: 0 }), RESTARTED)).toBeUndefined();
	});

	test("a small shortfall is no miss", () => {
		expect(classifyCacheMiss(baseline(), call({ cacheRead: 315_000 }), RESTARTED)).toBeUndefined();
	});

	test("no baseline: no miss", () => {
		expect(classifyCacheMiss(undefined, call({ cacheRead: 0 }), RESTARTED)).toBeUndefined();
	});
});

describe("CacheMonitor", () => {
	test("the restart flag covers the first call only; a zero-prefix call keeps the baseline", () => {
		const monitor = new CacheMonitor();
		expect(monitor.observe(call({ at: T0, cacheRead: 300_000, cacheWrite: 30_000 }))).toBeUndefined();
		expect(monitor.baseline).toMatchObject({ at: T0, prefix: 330_000 });
		monitor.markChildRestart();
		expect(monitor.observe(call({ cacheRead: 28_000, cacheWrite: 302_000 }))?.reason).toBe("child_restart");
		// The flag is down: the next miss of the same shape is unexplained.
		expect(monitor.observe(call({ at: T0 + 20 * MIN, cacheRead: 0, cacheWrite: 330_000 }))?.reason).toBe("unexplained");
		const kept = monitor.baseline;
		// A 12-token prompt against a 330k prefix is a rewritten history: compaction.
		expect(monitor.observe(call({ at: T0 + 30 * MIN, cacheRead: 0, cacheWrite: 0 }))?.reason).toBe("compaction");
		expect(monitor.baseline).toBe(kept);
	});

	test("switching to an uncached model logs model_switch once and clears the stale baseline", () => {
		const monitor = new CacheMonitor();
		expect(monitor.observe(call({ at: T0, cacheRead: 160_000, cacheWrite: 0 }))).toBeUndefined();
		const uncached = call({
			at: T0 + MIN,
			provider: "gimso2xproxy",
			model: "gemini-web/gemini-4-neon",
			input: 65_000,
			cacheRead: 0,
			cacheWrite: 0,
		});
		expect(monitor.observe(uncached)?.reason).toBe("model_switch");
		expect(monitor.baseline).toBeUndefined();
		expect(monitor.observe({ ...uncached, at: T0 + 2 * MIN })).toBeUndefined();
	});

	test("seed fills an empty baseline only", () => {
		const monitor = new CacheMonitor();
		monitor.seed(call({ at: T0, cacheRead: 300_000, cacheWrite: 30_000 }));
		expect(monitor.baseline?.prefix).toBe(330_000);
		monitor.seed(call({ at: T0 + MIN, cacheRead: 1, cacheWrite: 1 }));
		expect(monitor.baseline?.prefix).toBe(330_000);
	});

	test("the write price per token comes from the calls seen", () => {
		const monitor = new CacheMonitor();
		expect(monitor.writeCostPerToken).toBeUndefined();
		monitor.observe(call({ cacheWrite: 100_000, costCacheWrite: 0.625 }));
		expect(monitor.writeCostPerToken).toBeCloseTo(0.000_006_25, 12);
	});
});

describe("cacheCallOf", () => {
	test("reads an omp assistant message", () => {
		const message = {
			role: "assistant",
			provider: "anthropic",
			model: MODEL,
			usage: { input: 3, output: 9, cacheRead: 28_312, cacheWrite: 302_000, cost: { cacheWrite: 1.8875 } },
		};
		expect(cacheCallOf(message, T0)).toEqual({
			at: T0,
			provider: "anthropic",
			model: MODEL,
			input: 3,
			cacheRead: 28_312,
			cacheWrite: 302_000,
			costCacheWrite: 1.8875,
		});
	});

	test("anything but an assistant message with usage is no call", () => {
		expect(cacheCallOf({ role: "user", usage: { cacheRead: 1 } }, T0)).toBeUndefined();
		expect(cacheCallOf({ role: "assistant" }, T0)).toBeUndefined();
		expect(cacheCallOf(undefined, T0)).toBeUndefined();
	});

	test("an aborted or failed message with every count at zero is no call; one non-zero count still is", () => {
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { cacheWrite: 0 } };
		for (const stopReason of ["aborted", "error"]) {
			expect(
				cacheCallOf({ role: "assistant", provider: "anthropic", model: MODEL, stopReason, usage: zero }, T0),
			).toBeUndefined();
		}
		const one = { role: "assistant", provider: "anthropic", model: MODEL, usage: { ...zero, input: 1 } };
		expect(cacheCallOf(one, T0)?.input).toBe(1);
	});

	test("an agy message sums a whole turn's model steps, so it is no call", () => {
		const message = {
			role: "assistant",
			provider: "agy",
			model: "gemini-pro-orchestrator-neon",
			usage: { input: 40_000, output: 2_000, cacheRead: 12_809_950, cacheWrite: 0 },
		};
		expect(cacheCallOf(message, T0)).toBeUndefined();
	});
});

describe("notices", () => {
	test("cache miss line names tokens, cost and reason", () => {
		expect(
			formatCacheMissNotice({
				reason: "child_restart",
				cacheWrite: 312_000,
				costCacheWrite: 2.51,
				missedTokens: 302_000,
			}),
		).toBe("⚠️ 프롬프트 캐시 재작성 312k 토큰(≈$2.51) — 원인 child_restart");
		expect(
			formatCacheMissNotice({ reason: "unexplained", cacheWrite: 312_000, costCacheWrite: 0, missedTokens: 302_000 }),
		).toBe("⚠️ 프롬프트 캐시 재작성 312k 토큰 — 원인 unexplained");
		expect(
			formatCacheMissNotice({ reason: "unexplained", cacheWrite: 0, costCacheWrite: 0, missedTokens: 302_000 }),
		).toBe("⚠️ 프롬프트 캐시 미스 302k 토큰 — 원인 unexplained");
	});

	test("cold cache line: context size, idle hours, estimated cost when known", () => {
		expect(formatColdCacheNotice({ prefixTokens: 312_000, idleMs: 3 * 60 * MIN + 5 * MIN, estimatedCost: 2.5 })).toBe(
			"ℹ️ 캐시가 식은 대화입니다(컨텍스트 312k, 마지막 호출 3시간 전). 이번 턴에 약 $2.50 재작성 — 새로 시작하려면 /new-jabbu",
		);
		expect(formatColdCacheNotice({ prefixTokens: 312_000, idleMs: 2 * 60 * MIN })).toBe(
			"ℹ️ 캐시가 식은 대화입니다(컨텍스트 312k, 마지막 호출 2시간 전). 새로 시작하려면 /new-jabbu",
		);
	});

	test("isColdCache: 200k+ prefix past the provider TTL", () => {
		expect(isColdCache(baseline({ prefix: 250_000 }), T0 + 120 * MIN)).toBe(true);
		expect(isColdCache(baseline({ prefix: 150_000 }), T0 + 120 * MIN)).toBe(false);
		expect(isColdCache(baseline({ prefix: 250_000 }), T0 + 30 * MIN)).toBe(false);
		expect(isColdCache(baseline({ prefix: 250_000, provider: "zai" }), T0 + 600 * MIN)).toBe(false);
	});
});

describe("classifyCacheEconomics", () => {
	test("no baseline: no alert", () => {
		expect(
			classifyCacheEconomics(undefined, call({ input: 10, cacheRead: 0, cacheWrite: 302_000, costCacheWrite: 2 })),
		).toBeUndefined();
	});

	test("a cold start with a known cause is normal", () => {
		const expensive = call({ input: 10, cacheRead: 0, cacheWrite: 302_000, costCacheWrite: 2 });
		for (const missReason of ["compaction", "model_switch", "expired"]) {
			expect(classifyCacheEconomics(baseline(), expensive, { missReason })).toBeUndefined();
		}
		expect(classifyCacheEconomics(baseline(), expensive, { missReason: "unexplained" })?.kind).toBe(
			"expensive_cache_miss",
		);
	});

	test("a costly cache write at a low hit rate is an expensive miss", () => {
		const alert = classifyCacheEconomics(
			baseline(),
			call({ input: 10, cacheRead: 1_000, cacheWrite: 30_000, costCacheWrite: 0.5 }),
		);
		expect(alert).toMatchObject({
			kind: "expensive_cache_miss",
			cacheWrite: 30_000,
			cacheRead: 1_000,
			costCacheWrite: 0.5,
		});
		expect(alert?.hitRate).toBeCloseTo(1_000 / 31_010, 6);
	});

	test("a large write read back less than written, below the price threshold, is a write spike", () => {
		const alert = classifyCacheEconomics(
			baseline(),
			call({ input: 10, cacheRead: 40_000, cacheWrite: 60_000, costCacheWrite: 0.01 }),
		);
		expect(alert).toMatchObject({
			kind: "cache_write_spike",
			cacheWrite: 60_000,
			cacheRead: 40_000,
			costCacheWrite: 0.01,
		});
		expect(alert?.hitRate).toBeCloseTo(40_000 / 100_010, 6);
	});

	test("a high hit rate or a small write raises nothing", () => {
		expect(
			classifyCacheEconomics(
				baseline(),
				call({ input: 10, cacheRead: 330_000, cacheWrite: 1_000, costCacheWrite: 0.2 }),
			),
		).toBeUndefined();
		expect(
			classifyCacheEconomics(baseline(), call({ input: 10, cacheRead: 0, cacheWrite: 10_000, costCacheWrite: 0.01 })),
		).toBeUndefined();
		// Large write but read back more than written: warm cache growing, not a spike.
		expect(
			classifyCacheEconomics(
				baseline(),
				call({ input: 10, cacheRead: 300_000, cacheWrite: 30_000, costCacheWrite: 0.01 }),
			),
		).toBeUndefined();
	});

	test("a NaN or empty prompt total raises nothing", () => {
		expect(
			classifyCacheEconomics(baseline(), call({ cacheRead: Number.NaN, cacheWrite: 50_000, costCacheWrite: 1 })),
		).toBeUndefined();
		expect(
			classifyCacheEconomics(baseline(), call({ input: 0, cacheRead: 0, cacheWrite: 0, costCacheWrite: 1 })),
		).toBeUndefined();
	});
});

describe("formatCacheEconomicsNotice", () => {
	test("both kinds: label, tokens, hit rate and cost", () => {
		expect(
			formatCacheEconomicsNotice({
				kind: "expensive_cache_miss",
				cacheWrite: 302_000,
				cacheRead: 0,
				costCacheWrite: 2,
				hitRate: 0,
			}),
		).toBe("⚠️ 캐시 경제성 비싼 캐시 미스 — 쓰기 302k 토큰, 읽기 0k 토큰, 적중률 0%, ≈$2.00");
		expect(
			formatCacheEconomicsNotice({
				kind: "cache_write_spike",
				cacheWrite: 60_000,
				cacheRead: 40_000,
				costCacheWrite: 0,
				hitRate: 0.4,
			}),
		).toBe("⚠️ 캐시 경제성 캐시 쓰기 급증 — 쓰기 60k 토큰, 읽기 40k 토큰, 적중률 40%");
	});

	test("NaN, Infinity and negative figures are left out", () => {
		const line = formatCacheEconomicsNotice({
			kind: "cache_write_spike",
			cacheWrite: Number.NaN,
			cacheRead: Number.POSITIVE_INFINITY,
			costCacheWrite: -1,
			hitRate: Number.NEGATIVE_INFINITY,
		});
		expect(line).toBe("⚠️ 캐시 경제성 캐시 쓰기 급증");
		expect(line).not.toMatch(/NaN|Infinity/);
		const partial = formatCacheEconomicsNotice({
			kind: "expensive_cache_miss",
			cacheWrite: 50_000,
			cacheRead: -5,
			costCacheWrite: Number.NaN,
			hitRate: 0.1,
		});
		expect(partial).toBe("⚠️ 캐시 경제성 비싼 캐시 미스 — 쓰기 50k 토큰, 적중률 10%");
	});
});

describe("shouldRotateOnColdResume", () => {
	test("rotates only past the token threshold and the provider's cache TTL, and never for an unknown-TTL provider", () => {
		expect(shouldRotateOnColdResume(baseline({ prefix: 101_000 }), T0 + 61 * MIN, 100_000)).toBe(true);
		expect(shouldRotateOnColdResume(baseline({ prefix: 99_000 }), T0 + 61 * MIN, 100_000)).toBe(false);
		expect(shouldRotateOnColdResume(baseline({ prefix: 101_000 }), T0 + 59 * MIN, 100_000)).toBe(false);
		expect(shouldRotateOnColdResume(baseline({ prefix: 101_000, provider: "zai" }), T0 + 600 * MIN, 100_000)).toBe(
			false,
		);
	});
});

describe("childRestartCause", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});
	const digestLine = (data: string): string =>
		`${JSON.stringify({ type: "custom", customType: "system-prompt-digest", data, id: "x" })}\n`;
	function session(): { dir: string; file: string } {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-cause-"));
		dirs.push(dir);
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "s.jsonl");
		writeFileSync(file, digestLine("aaa"));
		return { dir, file };
	}

	test("jabbu_prompt_changed compares this spawn's prompt hash with the previous spawn's, across a restart", () => {
		const { dir, file } = session();
		recordSpawnPrompt(dir, "prompt one");
		expect(childRestartCause(spawnSnapshot(dir, file)).jabbu_prompt_changed).toBe("unknown");
		recordSpawnPrompt(dir, "prompt one");
		expect(childRestartCause(spawnSnapshot(dir, file)).jabbu_prompt_changed).toBe("false");
		recordSpawnPrompt(dir, "prompt two");
		expect(childRestartCause(spawnSnapshot(dir, file)).jabbu_prompt_changed).toBe("true");
	});

	test("omp_digest_changed compares the digest omp wrote after the spawn with the last one before it", () => {
		const { dir, file } = session();
		const snapshot = spawnSnapshot(dir, file);
		expect(childRestartCause(snapshot).omp_digest_changed).toBe("unknown");
		appendFileSync(file, digestLine("aaa"));
		expect(childRestartCause(snapshot).omp_digest_changed).toBe("false");
		appendFileSync(file, digestLine("bbb"));
		expect(childRestartCause(snapshot).omp_digest_changed).toBe("true");
		expect(childRestartCause(spawnSnapshot(dir, undefined)).omp_digest_changed).toBe("unknown");
	});

	const CHUNK = 64 * 1024;

	test("finds the digest whose record straddles a 64 KiB chunk boundary, and not an older one", () => {
		const { dir, file } = session();
		const target = digestLine("target");
		const tail = `${"y".repeat(CHUNK - Math.floor(target.length / 2) - 1)}\n`;
		writeFileSync(file, `${digestLine("old")}${"x".repeat(1000)}\n${target}${tail}`);
		expect(spawnSnapshot(dir, file).lastDigest).toBe("target");
	});

	test("finds a digest in a single line longer than a chunk", () => {
		const { dir, file } = session();
		writeFileSync(file, `${digestLine("old")}${digestLine("deep").trimEnd()}${"é".repeat(2 * CHUNK)}\n`);
		expect(spawnSnapshot(dir, file).lastDigest).toBe("deep");
	});

	test("picks the rightmost digest when several share one chunk", () => {
		const { dir, file } = session();
		writeFileSync(file, `${"x".repeat(CHUNK * 2)}\n${digestLine("one")}${digestLine("two")}${digestLine("three")}`);
		const snapshot = spawnSnapshot(dir, file);
		expect(snapshot.lastDigest).toBe("three");
		appendFileSync(file, `${digestLine("four")}${digestLine("three")}`);
		expect(childRestartCause(snapshot).omp_digest_changed).toBe("false");
	});

	test("scans only the bytes appended after the spawn", () => {
		const { dir, file } = session();
		const snapshot = spawnSnapshot(dir, file);
		appendFileSync(file, `${"x".repeat(CHUNK * 2)}\n${digestLine("new")}`);
		expect(childRestartCause(snapshot).omp_digest_changed).toBe("true");
	});

	test("omp_digest_changed is unknown when the file shrank, was replaced, vanished or was never given", () => {
		const { dir, file } = session();
		const snapshot = spawnSnapshot(dir, file);
		appendFileSync(file, digestLine("bbb"));
		expect(childRestartCause(snapshot).omp_digest_changed).toBe("true");

		writeFileSync(file, "");
		expect(childRestartCause(snapshot).omp_digest_changed).toBe("unknown");

		writeFileSync(file, digestLine("aaa"));
		expect(childRestartCause(snapshot).omp_digest_changed).toBe("unknown");

		const grown = spawnSnapshot(dir, file);
		const moved = join(dir, "moved.jsonl");
		renameSync(file, moved);
		writeFileSync(file, `${digestLine("aaa")}${digestLine("ccc")}${digestLine("ddd")}`);
		expect(statSync(file).ino).not.toBe(grown.ino);
		expect(childRestartCause(grown).omp_digest_changed).toBe("unknown");

		rmSync(file);
		expect(childRestartCause(grown).omp_digest_changed).toBe("unknown");
		expect(spawnSnapshot(dir, join(dir, "missing.jsonl")).lastDigest).toBeUndefined();
		expect(childRestartCause(spawnSnapshot(dir, undefined)).omp_digest_changed).toBe("unknown");
	});
});

describe("cache-seed", () => {
	class Clock {
		t = Date.now();
		now(): number {
			return this.t;
		}
	}

	const ORIGIN = "discord/ch/300000000000000001";
	const REF = "300000000000000001:400000000000000222";

	function msg(threadRef: string, platformMessageId: string, text: string): InboundRecord {
		return { platformMessageId, originKey: ORIGIN, ownerVerified: true, text, threadRef };
	}

	let dir: string;
	let clock: Clock;
	let store: Store;
	let router: OriginRouter;
	let drivers: FakeOmpDriver[];
	let coldCaches: ColdCacheInfo[];
	let logs: string[];
	const sessionStore = new FakeSessionStore();

	function buildRouter(): OriginRouter {
		return new OriginRouter({
			timezone: "Asia/Seoul",
			store,
			clock,
			sessionsRoot: join(dir, "sessions"),
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			statusProvider: () => "status: ok",
			onColdCache: (info) => coldCaches.push(info),
			driverFactory: (_origin, sessionDir) => {
				const driver = new FakeOmpDriver({
					sessionDir,
					store: sessionStore,
					holdTurns: true,
					turnUsage: () => ({ calls: 1, input: 1000, cacheRead: 0, output: 10, rotated: false }),
				});
				drivers.push(driver);
				return driver;
			},
		});
	}

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-cache-seed-"));
		clock = new Clock();
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		drivers = [];
		coldCaches = [];
		logs = [];
		router = buildRouter();
	});

	afterEach(async () => {
		await router.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	/** One held turn: route the record, then release the driver's turn and let the mailbox settle it. */
	async function turn(mailbox: OriginMailbox, driverIndex: number, route: () => Promise<void>): Promise<void> {
		await route();
		const driver = drivers[driverIndex];
		if (driver === undefined) throw new Error(`driver ${driverIndex} missing`);
		const { promise, resolve } = Promise.withResolvers<void>();
		const off = driver.onFinal(() => {
			off();
			resolve();
		});
		driver.release();
		await promise;
		await mailbox.sweepIdle();
	}

	/** The origin's epoch directory (in production omp creates it; the fake driver does not). */
	function epochDir(): string {
		const path = sessionDirFor(join(dir, "sessions"), ORIGIN, 1);
		mkdirSync(path, { recursive: true });
		return path;
	}

	describe("cache economics alert", () => {
		const usageMessage = (usage: { input: number; cacheRead: number; cacheWrite: number; cost: number }) => ({
			role: "assistant",
			provider: "anthropic",
			model: MODEL,
			usage: {
				input: usage.input,
				cacheRead: usage.cacheRead,
				cacheWrite: usage.cacheWrite,
				cost: { cacheWrite: usage.cost },
			},
		});

		test("an expensive miss after a baseline call is logged as cache_economics_alert", async () => {
			const mailbox = router.mailbox(ORIGIN);
			await turn(mailbox, 0, async () => {
				await router.route(msg(REF, "C1:111.222", "첫 질문"));
				drivers[0]?.emitTestEvent({
					type: "message_end",
					message: usageMessage({ input: 12, cacheRead: 300_000, cacheWrite: 5_000, cost: 0.03 }),
				});
			});
			expect(logs.filter((line) => line.includes("event=cache_economics_alert"))).toHaveLength(0);

			await turn(mailbox, 0, async () => {
				await router.route(msg(REF, "C1:111.333", "둘째 질문"));
				drivers[0]?.emitTestEvent({
					type: "message_end",
					message: usageMessage({ input: 10, cacheRead: 0, cacheWrite: 302_000, cost: 2 }),
				});
			});
			const alerts = logs.filter((line) => line.includes("event=cache_economics_alert"));
			expect(alerts).toHaveLength(1);
			const line = alerts[0] ?? "";
			expect(line).toContain(`origin=${ORIGIN}`);
			expect(line).toContain("kind=expensive_cache_miss");
			expect(line).toContain(`model=${MODEL}`);
			expect(line).toMatch(/hitRate=0(\s|$)/);
			expect(line).toContain("cacheWrite=302000");
			expect(line).toContain("cacheRead=0");
			expect(line).toContain("costCacheWrite=2");
		});
	});

	describe("cache seeding from the session file tail", () => {
		test("a restart seeds the baseline from the session file and warns about the cold cache", async () => {
			const mailbox = router.mailbox(ORIGIN);
			await turn(mailbox, 0, () => router.route(msg(REF, "C1:111.222", "첫 질문")));
			expect(coldCaches).toHaveLength(0);

			// A previous turn left a large cached prefix two hours ago; the fake driver's entries carry no usage,
			// so only the session file can seed the baseline.
			const then = clock.now() - 2 * 60 * 60_000;
			writeFileSync(
				join(epochDir(), "11111111-aaaa.jsonl"),
				[
					JSON.stringify({
						id: "e1",
						parentId: null,
						type: "model_change",
						timestamp: new Date(then - 60_000).toISOString(),
					}),
					JSON.stringify({
						id: "e2",
						parentId: "e1",
						type: "message",
						timestamp: new Date(then).toISOString(),
						message: {
							role: "assistant",
							content: [{ type: "text", text: "old answer" }],
							usage: { input: 1000, cacheRead: 300000, cacheWrite: 5000, cost: { cacheWrite: 0.5 } },
							provider: "anthropic",
							model: "claude-sonnet-4",
						},
					}),
				].join("\n"),
			);

			await router.close();
			router = buildRouter();
			const restarted = router.mailbox(ORIGIN);
			await turn(restarted, 1, () => router.route(msg(REF, "C1:111.333", "다시 질문")));
			expect(coldCaches).toHaveLength(1);
			expect(coldCaches[0]).toMatchObject({ originKey: ORIGIN, prefixTokens: 305000 });
			expect(coldCaches[0]?.idleMs).toBeGreaterThan(60 * 60_000);
		});
	});
});
