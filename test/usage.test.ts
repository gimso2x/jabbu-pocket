import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { mergeResetCredits, parseResetCredits } from "../src/omp/usage-json";
import { clampPct, collectAgyAccounts, parseAgy, resetAgyUsageCache } from "../src/ops/usage-limits-agy";
import { allSessionFiles, conversationSessionFiles, summarizeSessionFiles, type UsageTotals } from "../src/turn/usage";

describe("usage", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-usage-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	const usage = (input: number, output: number, cacheRead: number, cacheWrite: number, cost: number) => ({
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, total: cost },
	});

	function writeJsonl(path: string, lines: Array<unknown | string>): string {
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n"));
		return path;
	}

	const ZERO: UsageTotals = {
		calls: 0,
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		costTotal: 0,
		files: 0,
		badLines: 0,
	};

	describe("summarizeSessionFiles", () => {
		test("(1)(2) sums assistant message usage and model_usage records, counts broken lines, ignores the rest", async () => {
			const file = writeJsonl(join(dir, "a.jsonl"), [
				{ type: "session", id: "s1" },
				{ type: "message", message: { role: "user", content: "hi", usage: usage(999, 999, 999, 999, 9) } },
				{ type: "message", message: { role: "assistant", content: [], usage: usage(100, 10, 1000, 50, 0.5) } },
				{ type: "message", message: { role: "assistant", content: [] } },
				"{ broken json",
				"",
				{ type: "message", message: { role: "assistant", content: [], usage: usage(200, 20, 0, 0, 0.25) } },
				{ type: "model_usage", model: "x/y", usage: usage(816, 39, 0, 0, 0) },
				{ type: "model_usage" },
				{ type: "custom", usage: usage(5, 5, 5, 5, 5) },
			]);
			expect(await summarizeSessionFiles([file])).toEqual({
				calls: 3,
				input: 1116,
				output: 69,
				cacheRead: 1000,
				cacheWrite: 50,
				costTotal: 0.75,
				files: 1,
				badLines: 1,
			});
		});

		test("(4) no files, a missing path and an empty file all give zero without throwing", async () => {
			expect(await summarizeSessionFiles([])).toEqual(ZERO);
			const empty = join(dir, "empty.jsonl");
			writeFileSync(empty, "");
			expect(await summarizeSessionFiles([join(dir, "nope.jsonl"), empty])).toEqual({ ...ZERO, files: 1 });
		});
	});

	describe("session file discovery", () => {
		test("a conversation is every epoch of its origin directory, sub-agent transcripts included", () => {
			const origin = join(dir, "sessions", encodeURIComponent("discord/dm/200000000000000001"));
			const a = writeJsonl(join(origin, "e1", "2026-11-01_a.jsonl"), []);
			const b = writeJsonl(join(origin, "e2", "2026-11-02_b.jsonl"), []);
			const nested = writeJsonl(join(origin, "e2", "2026-11-02_b", "Scout.jsonl"), []);
			writeJsonl(join(origin, "notes", "x.jsonl"), []);
			const other = writeJsonl(
				join(dir, "sessions", encodeURIComponent("discord/dm/200000000000000002"), "e1", "c.jsonl"),
				[],
			);
			expect(conversationSessionFiles(origin).sort()).toEqual([a, b, nested].sort());
			expect(allSessionFiles(join(dir, "sessions")).length).toBe(5);
			expect(allSessionFiles(join(dir, "sessions"))).toContain(other);
			expect(conversationSessionFiles(join(dir, "sessions", "missing"))).toEqual([]);
			expect(allSessionFiles(join(dir, "missing"))).toEqual([]);
		});
	});

	describe("parseResetCredits", () => {
		test("parses resetCredits counts and soonest still-banked expiry without leaking PII or text", () => {
			const early = "2026-12-25T07:59:00.000Z";
			const later = "2027-03-09T07:59:00.000Z";
			const parsed = [
				{
					availableCount: 2,
					redeemableCount: 1,
					nextCreditId: "secret-credit-id",
					reason: "owner@example.test",
					credits: [
						{
							id: "c1",
							title: "Private Reset",
							status: "redeemed",
							remainingCount: 0,
							expiresAt: "2026-12-24T00:00:00.000Z",
						},
						{
							id: "c2",
							title: "Expired",
							status: "expired",
							remainingCount: 1,
							expiresAt: "2026-12-24T01:00:00.000Z",
						},
						{
							id: "c3",
							title: "Zero",
							status: "available",
							remainingCount: 0,
							expiresAt: "2026-12-24T02:00:00.000Z",
						},
						{ id: "c4", title: "Later", status: "unavailable", remainingCount: 1, expiresAt: later },
						{ id: "c5", title: "Soonest", status: "available", remainingCount: 1, expiresAt: early },
					],
				},
				{ availableCount: 0, redeemableCount: 0 },
			].map(parseResetCredits);
			expect(parsed[0]).toEqual({
				availableCount: 2,
				redeemableCount: 1,
				soonestExpiryAt: Date.parse(early),
			});
			expect(parsed[1]).toBeUndefined();
			expect(JSON.stringify(parsed)).not.toMatch(/secret-credit-id|owner@example\.test|Private Reset|Soonest/);
		});

		test("clamps redeemableCount, falls back to soonestExpiry, ignores malformed resetCredits, and merges multi-account counts", () => {
			expect(parseResetCredits({ availableCount: 2, soonestExpiry: "2026-12-26T00:00:00Z" })).toEqual({
				availableCount: 2,
				redeemableCount: 2,
				soonestExpiryAt: Date.parse("2026-12-26T00:00:00Z"),
			});
			expect(parseResetCredits({ availableCount: 2, redeemableCount: 5 })).toEqual({
				availableCount: 2,
				redeemableCount: 2,
			});
			expect(parseResetCredits({ availableCount: 2, redeemableCount: -1 })).toEqual({
				availableCount: 2,
				redeemableCount: 0,
			});
			expect(parseResetCredits("bad")).toBeUndefined();
			expect(parseResetCredits({ availableCount: 0 })).toBeUndefined();
			expect(parseResetCredits({ availableCount: Number.NaN })).toBeUndefined();
			expect(
				mergeResetCredits([
					{ availableCount: 1, redeemableCount: 0, soonestExpiryAt: 200 },
					{ availableCount: 2, redeemableCount: 1, soonestExpiryAt: 100 },
				]),
			).toEqual({ availableCount: 3, redeemableCount: 1, soonestExpiryAt: 100 });
			expect(mergeResetCredits([])).toBeUndefined();
		});
	});
});

describe("usage-limits-agy", () => {
	const ARGV = ["agy", "-p", "/usage"];

	/** One account dir per test, removed afterwards. */
	const dirs: string[] = [];
	function accountsDir(order: string, tokens: Record<string, string>): string {
		const dir = mkdtempSync(join(tmpdir(), "agy-usage-test-"));
		dirs.push(dir);
		writeFileSync(join(dir, "order"), order);
		for (const [name, body] of Object.entries(tokens)) writeFileSync(join(dir, `${name}.token`), body);
		return dir;
	}
	beforeEach(() => {
		resetAgyUsageCache();
	});
	afterEach(() => {
		while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
	});

	/** A runner that answers from a table keyed by the token file it finds under its isolated HOME. */
	function runnerByToken(
		table: Record<string, { code: number; stdout: string; stderr?: string; timedOut?: boolean }>,
	): {
		run: ProcessRunner;
		homes: string[];
	} {
		const homes: string[] = [];
		const run: ProcessRunner = async (_cmd, opts) => {
			const home = opts?.env?.HOME ?? "";
			homes.push(home);
			const token = existsSync(join(home, ".gemini/antigravity-cli/antigravity-oauth-token"))
				? String(Bun.file(join(home, ".gemini/antigravity-cli/antigravity-oauth-token")).size)
				: "";
			const found = table[token];
			if (found === undefined) return { code: 1, stdout: "", stderr: `no token ${token}`, timedOut: false };
			return { code: found.code, stdout: found.stdout, stderr: found.stderr, timedOut: found.timedOut ?? false };
		};
		return { run, homes };
	}

	describe("parseAgy", () => {
		test("four-field lines become rows: 5h/weekly/other windows, reset times kept when parseable", () => {
			const rows = parseAgy(
				"gemini\tFive hour limit\t42%\t2026-11-26T20:00:00Z\n" +
					"gemini\tWeekly limit\t87.6%\tnot-a-date\n" +
					"claude\tSonnet quota\t0%\t\n",
			);
			expect(Array.isArray(rows)).toBe(true);
			if (typeof rows === "string") throw new Error(rows);
			expect(rows).toHaveLength(3);
			expect(rows[0]).toMatchObject({
				label: "gemini",
				window: "5h",
				remainingPct: 42,
				resetsAt: Date.parse("2026-11-26T20:00:00Z"),
			});
			expect(rows[1]).toMatchObject({ window: "weekly", remainingPct: 88 });
			expect(rows[1]?.resetsAt).toBeUndefined();
			expect(rows[2]).toMatchObject({ window: "other", remainingPct: 0 });
			expect(rows[2]?.resetsAt).toBeUndefined();
		});

		test("blank lines are skipped and CRLF endings are tolerated", () => {
			const rows = parseAgy("\r\n\ngemini\tFive hour limit\t10%\t\r\n\n");
			expect(Array.isArray(rows) && rows).toHaveLength(1);
		});

		test("a short or long line fails the whole source with its 1-based line number", () => {
			expect(parseAgy("gemini\tFive hour limit\t10%\tx\nbroken\tline")).toBe("2번째 줄 칸 수");
			expect(parseAgy("gemini\tFive hour limit\t10%\tx\tsurplus\tfield")).toBe("1번째 줄 칸 수");
			expect(parseAgy("gemini\tFive hour limit\t많음\tx")).toBe("1번째 줄 남은 %");
		});

		test("empty output is its own mismatch", () => {
			expect(parseAgy("\n  \n")).toBe("빈 출력");
		});

		test("clampPct bounds the percentage to 0..100 and 999% clamps to 100", () => {
			expect(clampPct(-5)).toBe(0);
			expect(clampPct(105)).toBe(100);
			const rows = parseAgy("g\tFive hour limit\t999%\tx");
			expect(Array.isArray(rows) && rows[0]?.remainingPct).toBe(100);
		});

		test("disabled remaining field parses as 0% with no reset time while other words still fail", () => {
			const rows = parseAgy(
				"Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-08T07:14:42Z\n" +
					"Gemini Models\tFive Hour Limit Remaining\tdisabled\t\n" +
					"Claude and GPT models\tWeekly Limit Remaining\t50%\t2026-12-07T02:20:07Z\n" +
					"Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z\n",
			);
			expect(Array.isArray(rows)).toBe(true);
			if (typeof rows === "string") throw new Error(rows);
			expect(rows).toHaveLength(4);
			expect(rows[0]).toMatchObject({
				label: "Gemini Models",
				window: "weekly",
				remainingPct: 0,
				resetsAt: Date.parse("2026-12-08T07:14:42Z"),
			});
			expect(rows[1]).toMatchObject({ label: "Gemini Models", window: "5h", remainingPct: 0 });
			expect(rows[1]?.resetsAt).toBeUndefined();
			// Case-insensitive disabled is accepted, while other non-percentage strings remain mismatches.
			const upper = parseAgy("Gemini Models\tFive Hour Limit Remaining\tDisabled\t");
			expect(Array.isArray(upper) && upper[0]?.remainingPct).toBe(0);
			expect(parseAgy("Gemini Models\tFive Hour Limit Remaining\tdisabled%\t")).toBe("1번째 줄 남은 %");
			expect(parseAgy("Gemini Models\tFive Hour Limit Remaining\tenabled\t")).toBe("1번째 줄 남은 %");
		});
	});

	describe("collectAgyAccounts", () => {
		test("no order file (or no valid names) means no agy section at all", async () => {
			const dir = mkdtempSync(join(tmpdir(), "agy-usage-test-"));
			dirs.push(dir);
			expect(
				await collectAgyAccounts(ARGV, dir, undefined, async () => ({ code: 0, stdout: "", timedOut: false })),
			).toBeUndefined();
			const onlyBad = accountsDir("# comment\n../evil\na/b\nok-but-no-token\n", {});
			expect(
				await collectAgyAccounts(ARGV, onlyBad, undefined, async () => ({ code: 0, stdout: "", timedOut: false })),
			).toBeUndefined();
		});

		test("names failing ACCOUNT_NAME or lacking a token file are skipped; duplicates collapse", async () => {
			const dir = accountsDir("alpha\nalpha\n../evil\nbeta extra words\nmissing\n", {
				alpha: "A".repeat(12),
				beta: "B".repeat(12),
			});
			const { run, homes } = runnerByToken({ "12": { code: 0, stdout: "g\tFive hour limit\t50%\tx" } });
			const result = await collectAgyAccounts(ARGV, dir, "alpha", run);
			expect(result?.accounts.map((a) => a.name)).toEqual(["alpha", "beta"]);
			expect(result?.account).toBe("alpha");
			// Both ran, each with its own isolated HOME that no longer exists after cleanup.
			expect(homes).toHaveLength(2);
			expect(new Set(homes).size).toBe(2);
			for (const home of homes) expect(existsSync(home)).toBe(false);
		});

		test("an account whose run times out is an error row, the others still answer", async () => {
			const dir = accountsDir("slow\nfast\n", { slow: "S".repeat(12), fast: "F".repeat(12) });
			const byContent: ProcessRunner = async (_cmd, opts) => {
				const home = opts?.env?.HOME ?? "";
				const token = await Bun.file(join(home, ".gemini/antigravity-cli/antigravity-oauth-token")).text();
				if (token.startsWith("S")) return { code: 0, stdout: "", timedOut: true };
				return { code: 0, stdout: "g\tWeekly limit\t70%\tx", timedOut: false };
			};
			const result = await collectAgyAccounts(ARGV, dir, undefined, byContent);
			const slow = result?.accounts.find((a) => a.name === "slow");
			const fast = result?.accounts.find((a) => a.name === "fast");
			expect(slow?.ok).toBe(false);
			if (slow !== undefined && !slow.ok) expect(slow.error).toContain("30초");
			expect(fast).toMatchObject({ ok: true, rows: [{ window: "weekly", remainingPct: 70 }] });
		});

		test("a nonzero exit reports the last stderr line; garbage output is a shape mismatch", async () => {
			const dir = accountsDir("broken\nweird\n", { broken: "K".repeat(12), weird: "W".repeat(12) });
			const run: ProcessRunner = async (_cmd, opts) => {
				const home = opts?.env?.HOME ?? "";
				const token = await Bun.file(join(home, ".gemini/antigravity-cli/antigravity-oauth-token")).text();
				if (token.startsWith("K"))
					return { code: 3, stdout: "", stderr: "noise\nquota endpoint down", timedOut: false };
				return { code: 0, stdout: "this is not the usage table", timedOut: false };
			};
			const result = await collectAgyAccounts(ARGV, dir, undefined, run);
			const broken = result?.accounts.find((a) => a.name === "broken");
			const weird = result?.accounts.find((a) => a.name === "weird");
			if (broken !== undefined && !broken.ok) expect(broken.error).toBe("종료 코드 3: quota endpoint down");
			if (weird !== undefined && !weird.ok) expect(weird.error).toContain("응답 형식 오류");
		});

		test("the order file's current marker falls back to the current file when no active name is passed", async () => {
			const dir = accountsDir("one\ntwo\n", { one: "1".repeat(12), two: "2".repeat(12) });
			writeFileSync(join(dir, "current"), "two\n");
			const run: ProcessRunner = async () => ({ code: 0, stdout: "g\tFive hour limit\t5%\tx", timedOut: false });
			const result = await collectAgyAccounts(ARGV, dir, undefined, run);
			expect(result?.account).toBe("two");
			expect(result?.accounts.find((a) => a.name === "two")?.active).toBe(true);
			expect(result?.accounts.find((a) => a.name === "one")?.active).toBeUndefined();
		});

		test("at most 4 accounts run at once; results stay in order", async () => {
			const names = Array.from({ length: 10 }, (_, i) => `acct${i}`);
			const dir = accountsDir(`${names.join("\n")}\n`, Object.fromEntries(names.map((name) => [name, "T".repeat(12)])));
			let inFlight = 0;
			let maxInFlight = 0;
			const run: ProcessRunner = async () => {
				inFlight += 1;
				maxInFlight = Math.max(maxInFlight, inFlight);
				// sleep-ok: 0 ms macrotask yield so concurrent runs overlap, not a fixed delay
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
				inFlight -= 1;
				return { code: 0, stdout: "g\tFive hour limit\t50%\tx", timedOut: false };
			};
			const result = await collectAgyAccounts(ARGV, dir, undefined, run);
			expect(result?.accounts.map((a) => a.name)).toEqual(names);
			expect(result?.accounts.every((a) => a.ok)).toBe(true);
			expect(maxInFlight).toBeLessThanOrEqual(4);
			expect(maxInFlight).toBeGreaterThan(1);
		});

		test("the order file is read up to 32 accounts; further names are skipped", async () => {
			const names = Array.from({ length: 40 }, (_, i) => `acct${i}`);
			const dir = accountsDir(`${names.join("\n")}\n`, Object.fromEntries(names.map((name) => [name, "T".repeat(12)])));
			let calls = 0;
			const run: ProcessRunner = async () => {
				calls += 1;
				return { code: 0, stdout: "g\tFive hour limit\t50%\tx", timedOut: false };
			};
			const result = await collectAgyAccounts(ARGV, dir, undefined, run);
			expect(result?.accounts).toHaveLength(32);
			expect(calls).toBe(32);
		});

		test("concurrent calls with different active names share one agy run and get their own active flag", async () => {
			const root = mkdtempSync(join(tmpdir(), "agy-usage-sf-"));
			dirs.push(root);
			const dir = accountsDir("alpha\nbeta\n", { alpha: "A".repeat(12), beta: "B".repeat(12) });
			let started = 0;
			const gate = Promise.withResolvers<void>();
			const run: ProcessRunner = async () => {
				started += 1;
				await gate.promise;
				return { code: 0, stdout: "g\tFive hour limit\t50%\tx", timedOut: false };
			};
			const options = { geminiDir: join(root, "gemini"), appDataPrefix: "antigravity-cli-acct-" };
			const first = collectAgyAccounts(ARGV, dir, "alpha", run, options);
			const second = collectAgyAccounts(ARGV, dir, "beta", run, options);
			gate.resolve();
			const [a, b] = await Promise.all([first, second]);
			expect(started).toBe(2);
			expect(a?.account).toBe("alpha");
			expect(b?.account).toBe("beta");
			expect(a?.accounts.filter((e) => e.active).map((e) => e.name)).toEqual(["alpha"]);
			expect(b?.accounts.filter((e) => e.active).map((e) => e.name)).toEqual(["beta"]);
		});

		test("opt-in stale last-good serves transient all-account failures within 24h and rejects expired or fresh-only", async () => {
			const dir = accountsDir("one\ntwo\n", { one: "1".repeat(12), two: "2".repeat(12) });
			let now = 1_000_000;
			const options = { allowStaleOnFailure: true, now: () => now };
			const goodRun: ProcessRunner = async () => ({ code: 0, stdout: "g\tFive hour limit\t70%\tx", timedOut: false });
			const good = await collectAgyAccounts(ARGV, dir, "one", goodRun, options);
			expect(good?.stale).toBeUndefined();
			expect(good?.accounts.every((a) => a.ok)).toBe(true);
			const transient: ProcessRunner = async () => ({
				code: 1,
				stdout: "",
				stderr: "quota endpoint down",
				timedOut: false,
			});
			now += 60_000;
			const stale = await collectAgyAccounts(ARGV, dir, "two", transient, options);
			expect(stale?.stale).toBe(true);
			expect(stale?.account).toBe("two");
			expect(stale?.accounts.find((a) => a.name === "two")?.active).toBe(true);
			expect(stale?.accounts.find((a) => a.name === "one")?.active).toBeUndefined();
			expect(stale?.accounts.every((a) => a.ok && a.rows[0]?.remainingPct === 70)).toBe(true);
			const fresh = await collectAgyAccounts(ARGV, dir, "two", transient, { ...options, allowStaleOnFailure: false });
			expect(fresh?.stale).toBeUndefined();
			expect(fresh?.accounts.every((a) => !a.ok)).toBe(true);
			const expired: ProcessRunner = async () => ({
				code: 1,
				stdout: "",
				stderr: "401 Unauthorized",
				timedOut: false,
			});
			const expiredResult = await collectAgyAccounts(ARGV, dir, "one", expired, options);
			expect(expiredResult?.stale).toBeUndefined();
			expect(expiredResult?.accounts.every((a) => !a.ok)).toBe(true);
			now += 24 * 60 * 60_000;
			const tooOld = await collectAgyAccounts(ARGV, dir, "one", transient, options);
			expect(tooOld?.stale).toBeUndefined();
		});

		test("prefers newer isolated app-data-dir token with matching email and ignores mismatched email", async () => {
			const root = mkdtempSync(join(tmpdir(), "agy-usage-iso-"));
			dirs.push(root);
			const accDir = accountsDir("alpha\nbeta\n", {
				alpha: JSON.stringify({ id_token_email: "a@example.com", tag: "slot-a" }),
				beta: JSON.stringify({ id_token_email: "b@example.com", tag: "slot-b" }),
			});
			utimesSync(join(accDir, "alpha.token"), 1000, 1000);
			utimesSync(join(accDir, "beta.token"), 1000, 1000);
			const geminiDir = join(root, "gemini");
			const isoA = join(geminiDir, "antigravity-cli-acct-alpha", "antigravity-oauth-token");
			const isoB = join(geminiDir, "antigravity-cli-acct-beta", "antigravity-oauth-token");
			mkdirSync(join(geminiDir, "antigravity-cli-acct-alpha"), { recursive: true });
			mkdirSync(join(geminiDir, "antigravity-cli-acct-beta"), { recursive: true });
			writeFileSync(isoA, JSON.stringify({ id_token_email: "a@example.com", tag: "iso-fresh-a" }));
			writeFileSync(isoB, JSON.stringify({ id_token_email: "wrong@example.com", tag: "iso-wrong-b" }));
			utimesSync(isoA, 2000, 2000);
			utimesSync(isoB, 2000, 2000);

			const seen: Record<string, string> = {};
			const run: ProcessRunner = async (_cmd, opts) => {
				const home = opts?.env?.HOME ?? "";
				const parsed = JSON.parse(
					await Bun.file(join(home, ".gemini/antigravity-cli/antigravity-oauth-token")).text(),
				) as { id_token_email: string; tag: string };
				seen[parsed.id_token_email] = parsed.tag;
				return { code: 0, stdout: "g\tFive hour limit\t80%\tx", timedOut: false };
			};
			const result = await collectAgyAccounts(ARGV, accDir, undefined, run, { geminiDir });
			expect(result?.accounts.every((a) => a.ok)).toBe(true);
			expect(seen).toEqual({ "a@example.com": "iso-fresh-a", "b@example.com": "slot-b" });
		});
	});
});
