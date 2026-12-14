import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { openBotStore } from "../src/core/origin";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonQuotaGate } from "../src/daemon/daemon-quota";
import { pollAgyLoginExpired, shouldPollAgy } from "../src/daemon/daemon-quota-agy";
import type { UsageAccount } from "../src/dashboard/usage-limits-agy";
import { createLogger } from "../src/log";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import {
	AGY_LOGIN_EXPIRED_CURSOR,
	applyAgyLoginTransitions,
	classifyAgyLogin,
	evaluateAgyLoginExpired,
} from "../src/ops/agy-login-expired";
import { DEFAULT_QUOTA_POLL_MINUTES } from "../src/ops/quota-gate";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

const fail = (name: string, error: string): UsageAccount => ({ name, ok: false, error });
const healthy = (name: string): UsageAccount => ({ name, ok: true, rows: [] });

describe("classifyAgyLogin", () => {
	test("401·로그인 만료·계정 확인 문구는 expired", () => {
		for (const error of ["401 Unauthorized", "login expired", "계정 확인이 필요합니다", "종료 코드 1: 401"]) {
			expect(classifyAgyLogin(fail("a", error))).toBe("expired");
		}
	});

	test("403 소프트 스로틀(리셋 시간 있음)은 unknown", () => {
		expect(classifyAgyLogin(fail("a", "403 Forbidden resets in 15m"))).toBe("unknown");
	});

	test("WAF·타임아웃·빈 출력·5xx는 unknown", () => {
		for (const error of [
			"Cloudflare: Just a moment...",
			"30초 안에 끝나지 않음",
			"빈 출력",
			"HTTP 500 Internal Server Error",
		]) {
			expect(classifyAgyLogin(fail("a", error))).toBe("unknown");
		}
	});

	test("정상 조회는 healthy", () => {
		expect(classifyAgyLogin(healthy("a"))).toBe("healthy");
	});
});

describe("evaluateAgyLoginExpired", () => {
	test("미조회(undefined)는 undefined: 커서를 건드리지 않는다", () => {
		expect(evaluateAgyLoginExpired(undefined, undefined)).toBeUndefined();
		expect(evaluateAgyLoginExpired(["acct1"], undefined)).toBeUndefined();
	});

	test("첫 조회는 알림 없이 시드만 만든다", () => {
		const result = evaluateAgyLoginExpired(undefined, [fail("acct1", "401 Unauthorized")]);
		expect(result?.first).toBe(true);
		expect(result?.seed).toEqual(["acct1"]);
		expect(result?.newlyExpired).toEqual([]);
		expect(result?.recovered).toEqual([]);
	});

	test("새 만료는 한 번만: 이미 알린 계정은 다시 나오지 않는다", () => {
		const accounts = [fail("acct1", "401 Unauthorized")];
		expect(evaluateAgyLoginExpired([], accounts)?.newlyExpired).toEqual(["acct1"]);
		expect(evaluateAgyLoginExpired(["acct1"], accounts)?.newlyExpired).toEqual([]);
	});

	test("알린 계정이 정상 조회되면 복구", () => {
		expect(evaluateAgyLoginExpired(["acct1"], [healthy("acct1")])?.recovered).toEqual(["acct1"]);
	});

	test("expired -> unknown 은 아무 전이도 아니고, 이어서 healthy 면 복구", () => {
		const unknown = evaluateAgyLoginExpired(["acct1"], [fail("acct1", "30초 안에 끝나지 않음")]);
		expect(unknown?.newlyExpired).toEqual([]);
		expect(unknown?.recovered).toEqual([]);
		expect(unknown?.present).toContain("acct1");
		expect(evaluateAgyLoginExpired(["acct1"], [healthy("acct1")])?.recovered).toEqual(["acct1"]);
	});

	test("expired -> unknown -> expired 는 다시 알리지 않는다", () => {
		const told = ["acct1"];
		expect(evaluateAgyLoginExpired(told, [fail("acct1", "빈 출력")])?.newlyExpired).toEqual([]);
		expect(evaluateAgyLoginExpired(told, [fail("acct1", "401 Unauthorized")])?.newlyExpired).toEqual([]);
	});

	test("목록에서 사라진 이름은 present 에 없다", () => {
		const result = evaluateAgyLoginExpired(["a", "b"], [healthy("a")]);
		expect(result?.present).toEqual(["a"]);
	});
});

describe("applyAgyLoginTransitions", () => {
	test("목록에서 사라진 이름은 결과에서 빠진다", () => {
		expect(
			applyAgyLoginTransitions(["a", "b"], { addExpired: [], removeRecovered: [], presentAccounts: ["a"] }),
		).toEqual(["a"]);
	});

	test("성공한 만료만 더하고(정렬), 성공한 복구만 뺀다", () => {
		const base = { addExpired: ["new"], presentAccounts: ["old", "new"] };
		expect(applyAgyLoginTransitions(["old"], { ...base, removeRecovered: [] })).toEqual(["new", "old"]);
		expect(applyAgyLoginTransitions(["old"], { ...base, removeRecovered: ["old"] })).toEqual(["new"]);
	});
});

describe("pollAgyLoginExpired", () => {
	let home: TestHome;
	let now: number;
	let accDir: string;
	let dirs: string[];
	let posts: string[];
	let postResults: boolean[];
	let attempts: number;
	let logs: string[];
	let runs: number;
	let responses: Record<string, RunProcessResult>;
	let store: Store;
	let usageLimitsRun: ProcessRunner | undefined;

	const okOut = (): RunProcessResult => ({
		code: 0,
		timedOut: false,
		stdout: "grp\tFive hour limit\t80%\t2026-12-16T00:00:00Z\n",
	});
	const expiredOut = (): RunProcessResult => ({ code: 1, timedOut: false, stdout: "", stderr: "401 Unauthorized" });
	const timeoutOut = (): RunProcessResult => ({ code: 0, timedOut: true, stdout: "" });
	const emptyOut = (): RunProcessResult => ({ code: 0, timedOut: false, stdout: "" });

	// 임시 HOME 의 토큰 파일 내용(계정 토큰 복사본)으로 계정을 구분해 응답을 고른다.
	const run: ProcessRunner = async (_argv, opts) => {
		runs += 1;
		const tmpHome = opts.env?.HOME ?? "";
		const token = readFileSync(join(tmpHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8");
		const parsed: { fake: string } = JSON.parse(token); // writeAccounts 가 쓴 토큰 형식
		const name = parsed.fake.replace(/^tok-/, "");
		return responses[name] ?? emptyOut();
	};
	const adapter = {
		platform: "discord",
		postNotice: async (_channel: string, text: string): Promise<boolean> => {
			attempts += 1;
			const result = postResults.shift() ?? true;
			if (result) posts.push(text);
			return result;
		},
	};
	const config = (): JabbuConfig =>
		({
			...home.config,
			agent: "agy",
			agyAccounts: { dir: accDir },
			channels: { discord: { ...home.config.channels.discord, alertChannelId: "alert-channel" } },
		}) as JabbuConfig;
	const makeCtx = (): DaemonContext => {
		const clock = { now: () => now };
		return {
			get options() {
				return { config: config(), ...(usageLimitsRun === undefined ? {} : { usageLimitsRun }) };
			},
			clock,
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			store,
			adapters: new Map([["discord", adapter]]),
		} as unknown as DaemonContext;
	};
	const writeAccounts = (names: string[]): void => {
		writeFileSync(join(accDir, "order"), `${names.join("\n")}\n`);
		for (const name of names) writeFileSync(join(accDir, `${name}.token`), JSON.stringify({ fake: `tok-${name}` }));
	};
	const cursor = (): string | undefined => store.getCursor(AGY_LOGIN_EXPIRED_CURSOR);
	const cursorNames = (): unknown => JSON.parse(cursor() ?? "null");
	const poll = (): Promise<void> => pollAgyLoginExpired(makeCtx(), run);

	beforeEach(() => {
		home = makeHome("jabbu-agy-login-");
		now = 1_800_000_000_000;
		dirs = [];
		accDir = trackedTempDir(dirs, "jabbu-agy-accounts-");
		posts = [];
		postResults = [];
		attempts = 0;
		logs = [];
		runs = 0;
		responses = {};
		usageLimitsRun = undefined;
		store = openBotStore(join(home.dir, "jabbu.db"), { now: () => now }, "Asia/Seoul");
	});
	afterEach(() => {
		store.close();
		home.remove();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	test("첫 폴링은 무음 시드: 만료 목록만 커서에 쓰고 게시는 0건", async () => {
		writeAccounts(["acct1", "acct2"]);
		responses = { acct1: expiredOut(), acct2: okOut() };
		await poll();
		expect(cursorNames()).toEqual(["acct1"]);
		expect(posts).toEqual([]);
		expect(attempts).toBe(0);
	});

	test("새 만료는 1건 게시하고, 같은 상태로 다시 폴링해도 게시 0건", async () => {
		writeAccounts(["acct1"]);
		responses = { acct1: okOut() };
		await poll();
		expect(cursorNames()).toEqual([]);
		responses = { acct1: expiredOut() };
		await poll();
		expect(posts).toHaveLength(1);
		expect(posts[0]).toContain("🔑 agy 로그인 만료");
		expect(posts[0]).toContain("acct1");
		expect(cursorNames()).toEqual(["acct1"]);
		await poll();
		expect(posts).toHaveLength(1);
	});

	test("만료 후 ok 응답으로 바뀌면 복구 1건", async () => {
		writeAccounts(["acct1"]);
		responses = { acct1: expiredOut() };
		await poll();
		responses = { acct1: okOut() };
		await poll();
		expect(posts).toHaveLength(1);
		expect(posts[0]).toContain("✅ agy 로그인 복구");
		expect(cursorNames()).toEqual([]);
		await poll();
		expect(posts).toHaveLength(1);
	});

	test("order 파일이 없어 계정을 못 읽으면 게시 0건·커서 그대로", async () => {
		writeAccounts(["acct1"]);
		responses = { acct1: expiredOut() };
		await poll();
		const before = cursor();
		expect(before).toBeDefined();
		rmSync(join(accDir, "order"));
		await poll();
		expect(posts).toEqual([]);
		expect(cursor()).toBe(before);
	});

	test("빈 출력·타임아웃은 커서를 바꾸지 않고 게시도 없다", async () => {
		writeAccounts(["acct1"]);
		responses = { acct1: expiredOut() };
		await poll();
		const before = cursor();
		for (const response of [emptyOut(), timeoutOut()]) {
			responses = { acct1: response };
			await poll();
			expect(cursor()).toBe(before);
		}
		expect(posts).toEqual([]);
	});

	test("부분 전송 실패: 성공한 전이만 커서에 반영하고 실패한 전이는 다음 폴링에서 재시도", async () => {
		writeAccounts(["acct1", "acct2"]);
		responses = { acct1: okOut(), acct2: expiredOut() };
		await poll();
		expect(cursorNames()).toEqual(["acct2"]);
		// acct1 은 만료, acct2 는 복구: 첫 게시(실패)·둘째 게시(성공)
		responses = { acct1: expiredOut(), acct2: okOut() };
		postResults = [false, true];
		await poll();
		expect(attempts).toBe(2);
		expect(posts).toHaveLength(1);
		expect(posts[0]).toContain("acct2");
		expect(posts[0]).toContain("✅ agy 로그인 복구");
		expect(cursorNames()).toEqual([]);
		postResults = [];
		await poll();
		expect(attempts).toBe(3);
		expect(posts).toHaveLength(2);
		expect(posts[1]).toContain("🔑 agy 로그인 만료");
		expect(posts[1]).toContain("acct1");
		expect(cursorNames()).toEqual(["acct1"]);
	});

	test("quotaGate 없는 agy 데몬: usageLimitsRun 으로 돌고 idle() 이 끝까지 기다린다", async () => {
		writeAccounts(["acct1"]);
		responses = { acct1: expiredOut() };
		usageLimitsRun = run;
		const gate = new DaemonQuotaGate(makeCtx());
		gate.maybePoll();
		await gate.idle();
		expect(runs).toBeGreaterThan(0);
		expect(cursorNames()).toEqual(["acct1"]);
		const after = runs;
		// 주기가 안 지났으면 다시 돌지 않는다
		gate.maybePoll();
		await gate.idle();
		expect(runs).toBe(after);
		now += DEFAULT_QUOTA_POLL_MINUTES * 60_000;
		gate.maybePoll();
		await gate.idle();
		expect(runs).toBeGreaterThan(after);
	});
});

describe("shouldPollAgy", () => {
	const base = { agent: "agy", agyAccounts: { dir: "/tmp/agy-accounts" } };
	const poll = DEFAULT_QUOTA_POLL_MINUTES * 60_000;
	const now = 10 * poll;
	const cfg = (extra: Record<string, unknown> = {}): JabbuConfig => ({ ...base, ...extra }) as unknown as JabbuConfig;

	test("agy + agyAccounts + 주기 경과면 quotaGate 없이도 true", () => {
		expect(shouldPollAgy(cfg(), false, now, 0)).toBe(true);
		expect(shouldPollAgy(cfg(), false, now, now - poll)).toBe(true);
		expect(shouldPollAgy(cfg({ quotaGate: { mode: "warn" } }), false, now, 0)).toBe(true);
	});

	test("agent 가 omp·agyAccounts 없음·진행 중·주기 미경과면 false", () => {
		expect(shouldPollAgy(cfg({ agent: "omp" }), false, now, 0)).toBe(false);
		expect(shouldPollAgy(cfg({ agyAccounts: undefined }), false, now, 0)).toBe(false);
		expect(shouldPollAgy(cfg(), true, now, 0)).toBe(false);
		expect(shouldPollAgy(cfg(), false, now, now - poll + 1)).toBe(false);
	});
});
