import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { callDaemon } from "../src/daemon/ipc";
import { closeReadDbs } from "../src/dashboard/read-db";
import {
	buildSnapshot,
	type DashboardConfig,
	type DashboardSnapshot,
	type SnapshotDeps,
} from "../src/dashboard/snapshot";
import { assembleSnapshotDeps } from "../src/dashboard/snapshot-assembly";
import { createSnapshotCache } from "../src/dashboard/snapshot-cache";
import {
	clearUsageLimitsCache,
	parseAgy,
	parseOmp,
	readUsageLimits,
	USAGE_LIMITS_TTL_MS,
	type UsageLimitsConfig,
} from "../src/dashboard/usage-limits";
import { IpcNoResponse } from "../src/ipc-errors";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { STAMP_FILE } from "../src/ops/backup";
import type { Gate, GatesOptions } from "../src/ops/gates";
import { OFFSITE_STAMP_FILE } from "../src/ops/offsite";
import type { StatusReport } from "../src/ops/status";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { openSeeded } from "./helpers/dashboard-db";
import { useDashboardServers } from "./helpers/dashboard-server";
import { stubSnapshotDeps } from "./helpers/dashboard-snapshot";
import { emptyStatus } from "./helpers/status-report";
import { useTempDirs } from "./helpers/tracked-temp-dir";

afterEach(closeReadDbs);

// T-20261116-04: the system view's "모델 한도" card from config
// `dashboard.usageLimits`, its parsers, failure isolation and the module-level 15-minute cache.
describe("dashboard-usage-limits", () => {
	const tempDir = useTempDirs();

	/** 2026-11-16 12:00 KST. */
	const NOW = Date.parse("2026-11-16T03:00:00Z");
	const EMAIL = "sg*@example.test";

	const limit = (id: string, label: string, window: string, used: number, resetsAt?: number) => ({
		id: `p:${id}`,
		label,
		scope: { provider: "p", windowId: window },
		window: { id: window, label: `${window} label`, ...(resetsAt === undefined ? {} : { resetsAt }) },
		amount: { used: used * 100, limit: 100, usedFraction: used, unit: "percent" },
		status: "ok",
	});
	const report = (provider: string, limits: unknown[]) => ({
		provider,
		limits,
		metadata: { accountId: "3f*", email: EMAIL, orgId: "25*" },
	});
	const ompJson = (...reports: unknown[]) => JSON.stringify({ generatedAt: NOW, reports });
	const anthropic = ompJson(
		report("anthropic", [
			limit("5h", "Claude 5 Hour", "5h", 0.07, NOW + 6_360_000),
			limit("7d", "Claude 7 Day", "7d", 0.69, NOW + 4 * 86_400_000 + 6 * 3_600_000),
			limit("7d:fable", "Claude 7 Day (Fable)", "7d", 0.28, NOW + 86_400_000),
		]),
	);
	// Window ids as `omp usage --json` printed them on 2026-11-16: Anthropic `5h`/`7d`, Zai `5h`/`1w`/`1mo`.
	const zai = ompJson(
		report("zai", [
			limit("5h", "GLM 5 Hour", "5h", 0.97),
			limit("weekly", "GLM Weekly", "1w", 0.85, NOW + 3_600_000),
			limit("mcp", "GLM MCP Monthly", "1mo", 0.1),
		]),
	);
	const AGY = [
		"Gemini Models\tWeekly Limit Remaining\t65%\t2026-11-20T23:00:32Z",
		"Gemini Models\tFive Hour Limit Remaining\t28%\t2026-11-16T03:16:53Z",
		"Claude and GPT models\tWeekly Limit Remaining\t91%\t2026-11-16T22:44:39Z",
		"Claude and GPT models\tFive Hour Limit Remaining\t100%\t2026-11-16T04:20:23Z",
		"Gemini 4 Argon\tGemini 4 Argon Weekly Limit\t97%\t2026-11-21T05:29:29Z",
		"",
	].join("\n");

	const CONFIG: UsageLimitsConfig = {
		omp: [
			["omp", "usage", "--json", "-r", "-p", "anthropic"],
			["omp", "usage", "--json", "-r", "-p", "zai"],
		],
		agy: ["agy", "-p", "/usage", "--print-timeout", "20s"],
	};

	function fakeRun(answers: Record<string, Partial<RunProcessResult>>) {
		const calls: string[][] = [];
		const run: ProcessRunner = async (cmd) => {
			const key = cmd[0] === "agy" ? "agy" : (cmd[cmd.indexOf("-p") + 1] ?? "");
			if (!(key in answers)) return { code: 1, stdout: "", timedOut: false };
			calls.push(cmd);
			return { code: 0, stdout: "", timedOut: false, ...answers[key] };
		};
		return { run, calls };
	}
	const healthy = { anthropic: { stdout: anthropic }, zai: { stdout: zai }, agy: { stdout: AGY } };

	let home: string;
	beforeEach(() => {
		home = tempDir("jabbu-usage-");
		chmodSync(home, 0o700);
		clearUsageLimitsCache();
	});
	describe("AC-1: omp parser", () => {
		test("rows by window, remaining percent and reset; no account key anywhere", () => {
			const rows = parseOmp(JSON.parse(anthropic));
			expect(rows).toEqual([
				{ label: "Claude 5 Hour", window: "5h", windowLabel: "5h label", remainingPct: 93, resetsAt: NOW + 6_360_000 },
				{
					label: "Claude 7 Day",
					window: "weekly",
					windowLabel: "7d label",
					remainingPct: 31,
					resetsAt: NOW + 4 * 86_400_000 + 6 * 3_600_000,
				},
				{
					label: "Claude 7 Day (Fable)",
					window: "weekly",
					windowLabel: "7d label",
					remainingPct: 72,
					resetsAt: NOW + 86_400_000,
				},
			]);
			expect(JSON.stringify(rows)).not.toMatch(/email|account|org|sg\*/i);
			const glm = parseOmp(JSON.parse(zai));
			if (typeof glm === "string") throw new Error(glm);
			expect(glm.map((r) => r.window)).toEqual(["5h", "weekly", "other"]);
		});

		test("a limit missing a field is a mismatch, as is a report-less document", () => {
			const broken = { reports: [{ provider: "zai", limits: [{ label: "x", window: { id: "5h" } }] }] };
			expect(typeof parseOmp(broken)).toBe("string");
			expect(typeof parseOmp({ reports: [] })).toBe("string");
			expect(typeof parseOmp([])).toBe("string");
		});

		test("a limit with a valid amount but no window parses as `other`, labelled as omp wrote it", () => {
			const doc = {
				reports: [
					{
						provider: "anthropic",
						limits: [
							{ label: "No-window cap", amount: { unit: "percent", usedFraction: 0.4 } },
							{ label: "5h cap", window: { id: "5h", label: "5h" }, amount: { unit: "percent", usedFraction: 0.1 } },
						],
					},
				],
			};
			const rows = parseOmp(doc);
			if (typeof rows === "string") throw new Error(rows);
			expect(rows).toEqual([
				{ label: "No-window cap", window: "other", windowLabel: "No-window cap", remainingPct: 60 },
				{ label: "5h cap", window: "5h", windowLabel: "5h", remainingPct: 90 },
			]);
			// A present window without an id is still a mismatch, as is a window-less limit without an amount.
			expect(
				typeof parseOmp({
					reports: [
						{
							provider: "anthropic",
							limits: [{ label: "x", window: {}, amount: { unit: "percent", usedFraction: 0.1 } }],
						},
					],
				}),
			).toBe("string");
			expect(typeof parseOmp({ reports: [{ provider: "anthropic", limits: [{ label: "x" }] }] })).toBe("string");
		});

		test("a limit without usedFraction still parses from used/limit, remaining, or percent shapes", () => {
			const doc = (amount: Record<string, unknown>) => ({
				reports: [{ provider: "anthropic", limits: [{ label: "x", window: { id: "5h", label: "5h" }, amount }] }],
			});
			const remaining = (amount: Record<string, unknown>): number => {
				const rows = parseOmp(doc(amount));
				if (typeof rows === "string") throw new Error(rows);
				return rows[0]?.remainingPct ?? -1;
			};
			expect(remaining({ unit: "tokens", used: 950, limit: 1000 })).toBe(5);
			expect(remaining({ unit: "tokens", remaining: 50, limit: 1000 })).toBe(5);
			expect(remaining({ unit: "percent", remainingFraction: 0.05 })).toBe(5);
			expect(remaining({ unit: "percent", used: 95 })).toBe(5);
			expect(remaining({ unit: "percent", remaining: 5 })).toBe(5);
			expect(typeof parseOmp(doc({ unit: "tokens" }))).toBe("string");
		});
	});

	describe("AC-1: agy parser", () => {
		test("the 2026-11-16 output: two 5h rows, three weekly rows, none other", () => {
			const rows = parseAgy(AGY);
			if (typeof rows === "string") throw new Error(rows);
			expect(rows.filter((r) => r.window === "5h")).toHaveLength(2);
			expect(rows.filter((r) => r.window === "weekly")).toHaveLength(3);
			expect(rows.filter((r) => r.window === "other")).toHaveLength(0);
			expect(rows.map((r) => r.remainingPct)).toEqual([65, 28, 91, 100, 97]);
			expect(rows[0]?.resetsAt).toBe(Date.parse("2026-11-20T23:00:32Z"));
		});

		test("one line with another column count or a non-numeric percent fails the source", () => {
			expect(typeof parseAgy(`${AGY}Gemini Models\tWeekly\t65%\n`)).toBe("string");
			expect(typeof parseAgy("A\tWeekly Limit\tmany\t2026-11-20T23:00:32Z\n")).toBe("string");
		});
	});

	describe("AC-1: source isolation and the 15-minute cache", () => {
		test("timeout, exit 1 and empty output each fail only their source", async () => {
			for (const bad of [{ timedOut: true }, { code: 1, stderr: "boom token xoxb-TEST-0\n" }, { stdout: "" }]) {
				clearUsageLimitsCache();
				const fake = fakeRun({ ...healthy, zai: bad });
				const section = await readUsageLimits(CONFIG, fake.run, () => NOW);
				if (!section.ok) throw new Error(section.error);
				expect(section.sources.map((s) => [s.name, s.ok])).toEqual([
					["Claude", true],
					["GLM", false],
					["Antigravity", true],
				]);
			}
		});

		test("exit 1 of `-p anthropic` is named Claude with the reason", async () => {
			const fake = fakeRun({ ...healthy, anthropic: { code: 1, stderr: "login required\n" } });
			const section = await readUsageLimits(CONFIG, fake.run, () => NOW);
			if (!section.ok) throw new Error(section.error);
			expect(section.sources[0]).toEqual({ name: "Claude", ok: false, error: "종료 코드 1: login required" });
		});

		test("carries sanitized resetCredits on omp sources and omits it when absent", async () => {
			const expiry = "2026-12-25T07:59:00.000Z";
			const withReset = ompJson({
				...report("anthropic", [limit("5h", "Claude 5 Hour", "5h", 0.07, NOW + 6_360_000)]),
				resetCredits: {
					availableCount: 2,
					redeemableCount: 1,
					credits: [
						{ id: "full", title: `secret ${EMAIL}`, status: "available", remainingCount: 1, expiresAt: expiry },
						{ id: "used", status: "redeemed", remainingCount: 0, expiresAt: "2026-12-20T00:00:00.000Z" },
					],
				},
			});
			const fake = fakeRun({ ...healthy, anthropic: { stdout: withReset } });
			const section = await readUsageLimits(CONFIG, fake.run, () => NOW);
			if (!section.ok) throw new Error(section.error);
			expect(section.sources[0]).toMatchObject({
				name: "Claude",
				ok: true,
				resetCredits: { availableCount: 2, redeemableCount: 1, soonestExpiryAt: Date.parse(expiry) },
			});
			expect(section.sources[1]?.ok === true && "resetCredits" in section.sources[1]).toBe(false);
			expect(JSON.stringify(section)).not.toMatch(/sg\*|secret|full|redeemed/i);
		});

		test("agyAccount labels only the Antigravity source; a failed account command reads 계정 확인 실패", async () => {
			const withAccount = { ...CONFIG, agyAccount: ["cat", "/accounts/current"] };
			const fake = fakeRun({ ...healthy, cat: { stdout: "\n setall \nsecond\n" } });
			const section = await readUsageLimits(withAccount, fake.run, () => NOW);
			if (!section.ok) throw new Error(section.error);
			expect(section.sources.map((s) => [s.name, s.account])).toEqual([
				["Claude", undefined],
				["GLM", undefined],
				["Antigravity", "setall"],
			]);

			clearUsageLimitsCache();
			const broken = await readUsageLimits(withAccount, fakeRun({ ...healthy, cat: { code: 1 } }).run, () => NOW);
			if (!broken.ok) throw new Error(broken.error);
			expect(broken.sources[2]?.account).toBe("계정 확인 실패");
		});

		test("a command without -p is named omp; an unknown provider keeps its own name", async () => {
			const run: ProcessRunner = async () => ({ code: 1, stdout: "", timedOut: false });
			const section = await readUsageLimits(
				{
					omp: [
						["omp", "usage"],
						["omp", "usage", "-p", "kimi"],
					],
				},
				run,
				() => NOW,
			);
			if (!section.ok) throw new Error(section.error);
			expect(section.sources.map((s) => s.name)).toEqual(["omp", "kimi"]);
		});

		test("the second call within 15 minutes runs nothing; after it, everything again", async () => {
			const fake = fakeRun(healthy);
			await readUsageLimits(CONFIG, fake.run, () => NOW);
			expect(fake.calls).toHaveLength(3);
			await readUsageLimits(CONFIG, fake.run, () => NOW + USAGE_LIMITS_TTL_MS - 1);
			expect(fake.calls).toHaveLength(3);
			await readUsageLimits(CONFIG, fake.run, () => NOW + USAGE_LIMITS_TTL_MS);
			expect(fake.calls).toHaveLength(6);
		});

		test("ten omp providers run at most 4 at once, in config order", async () => {
			clearUsageLimitsCache();
			const providers = Array.from({ length: 10 }, (_, i) => `prov${i}`);
			let inFlight = 0;
			let maxInFlight = 0;
			const run: ProcessRunner = async () => {
				inFlight += 1;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
				inFlight -= 1;
				return { code: 0, stdout: anthropic, timedOut: false };
			};
			const section = await readUsageLimits({ omp: providers.map((p) => ["omp", "usage", "-p", p]) }, run, () => NOW);
			if (!section.ok) throw new Error(section.error);
			expect(section.sources.map((s) => s.name)).toEqual(providers);
			expect(maxInFlight).toBeLessThanOrEqual(4);
			expect(maxInFlight).toBeGreaterThan(1);
		});

		test("a snapshot without deps.usageLimits never runs a limit command", async () => {
			const fake = fakeRun(healthy);
			const config: DashboardConfig = { dashboard: { port: 7331, usageLimits: CONFIG } };
			const base = (extra: Partial<SnapshotDeps>): SnapshotDeps =>
				stubSnapshotDeps({ homeDir: home, config, now: () => NOW, run: fake.run, ...extra });
			const off = await buildSnapshot(base({}));
			expect("usageLimits" in off).toBe(false);
			expect(fake.calls).toHaveLength(0);
			const on = await buildSnapshot(base({ usageLimits: true }));
			expect(on.usageLimits?.ok).toBe(true);
			expect(fake.calls).toHaveLength(3);
			// The daemon's assembly leaves it off; the dashboard CLI's turns it on.
			const assembled = (usageLimits?: boolean) =>
				assembleSnapshotDeps({
					homeDir: home,
					config: undefined,
					callDaemon,
					...(usageLimits === undefined ? {} : { usageLimits }),
				});
			expect(assembled().usageLimits).toBeUndefined();
			expect(assembled(true).usageLimits).toBe(true);
		});

		test("empty reports with disabledCredentials or accountsWithoutUsage yields auth reason instead of shape error", async () => {
			const cases: Array<{ payload: unknown; expected: string; reject?: RegExp }> = [
				{
					payload: {
						reports: [],
						disabledCredentials: [
							{
								provider: "anthropic",
								email: "user@example.test",
								accountId: "acc-1234",
								orgId: "org-99",
								orgName: "SecretOrg",
								cause: 'OAuthError: 400 {"error": "invalid_grant", "error_description": "Refresh token expired"}',
							},
						],
					},
					expected: "인증 만료 (재로그인 필요)",
					reject: /example\.test|acc-1234|org-99|SecretOrg/,
				},
				{
					payload: { reports: [], disabledCredentials: [{ cause: "revoked xoxb-TEST-0" }] },
					expected: "인증 비활성: revoked [REDACTED]",
					reject: /xoxb-TEST-0/,
				},
				{
					payload: { reports: [], disabledCredentials: [{ provider: "anthropic" }] },
					expected: "인증 비활성 (재로그인 필요)",
				},
				{
					payload: { reports: [], accountsWithoutUsage: [{ provider: "anthropic" }] },
					expected: "한도 정보 없음",
				},
				{
					payload: { reports: [], accountsWithoutUsage: [{ provider: "anthropic", usageAuthRejected: 401 }] },
					expected: "인증 거절 (401 · 재로그인 필요)",
				},
				{
					payload: { reports: [], accountsWithoutUsage: [{ provider: "anthropic", usageAuthRejected: 403 }] },
					expected: "인증 거절 (403 · 재로그인 필요)",
				},
				{
					payload: { reports: [] },
					expected: "응답 형식 오류: reports",
				},
			];
			for (const c of cases) {
				clearUsageLimitsCache();
				const fake = fakeRun({ ...healthy, anthropic: { stdout: JSON.stringify(c.payload) } });
				const section = await readUsageLimits(CONFIG, fake.run, () => NOW);
				if (!section.ok) throw new Error(section.error);
				const src = section.sources[0];
				expect(src).toEqual({ name: "Claude", ok: false, error: c.expected });
				if (c.reject !== undefined && !src?.ok) expect(src?.error).not.toMatch(c.reject);
			}
		});
	});

	describe("AC-1: config validation", () => {
		const load = (usageLimits: unknown) => {
			writeFileSync(
				join(home, "config.json"),
				JSON.stringify({
					schemaVersion: 1,
					channels: {
						discord: {
							ownerUserId: "100000000000000001",
							botTokenFile: "secrets/bot.token",
							applicationId: "600000000000000000",
						},
					},
					ompExecutable: "/usr/local/bin/omp",
					workspaceDir: "workspace",
					dashboard: { port: 7331, usageLimits },
				}),
			);
			return loadConfig(home, { checkTokens: false });
		};

		test("a valid block loads; unknown keys, empty argv and non-string items are config errors", () => {
			expect(load({ omp: [["omp", "usage"]], agy: ["agy", "-p", "/usage"] }).dashboard?.usageLimits?.agy).toEqual([
				"agy",
				"-p",
				"/usage",
			]);
			expect(load({ agy: ["agy"], agyAccount: ["cat", "/a"] }).dashboard?.usageLimits?.agyAccount).toEqual([
				"cat",
				"/a",
			]);
			expect(load({ agy: ["agy"], agyAccountsDir: "/accounts" }).dashboard?.usageLimits?.agyAccountsDir).toBe(
				"/accounts",
			);
			expect(
				load({ agy: ["agy"], agyAccountsDir: "~/.test-agy-accounts" }).dashboard?.usageLimits?.agyAccountsDir,
			).toBe(join(homedir(), ".test-agy-accounts"));
			for (const bad of [
				{ other: 1 },
				{ agy: [] },
				{ agyAccount: [] },
				{ agyAccount: [1] },
				{ agyAccountsDir: "" },
				{ agyAccountsDir: "relative/accounts" },
				{ agyAccountsDir: "~other/accounts" },
				{ agyAccountsDir: "/bad\u0000dir" },
				{ agyAccountsDir: 123 },
				{ omp: [[]] },
				{ omp: [["omp", 1]] },
				{ omp: ["omp"] },
				[],
				"x",
			]) {
				expect(() => load(bad), JSON.stringify(bad)).toThrow(/usageLimits/);
			}
		});

		test("absent usageLimits: no section, no card", async () => {
			const fake = fakeRun(healthy);
			const snapshot = await buildSnapshot(
				stubSnapshotDeps({
					homeDir: home,
					config: { dashboard: { port: 7331 } },
					now: () => NOW,
					run: fake.run,
					usageLimits: true,
				}),
			);
			expect(snapshot.usageLimits).toBeUndefined();
			expect(fake.calls).toHaveLength(0);
		});
	});

	describe("multi-account agy limits", () => {
		function setupAccountsDir(files: { order?: string; current?: string; tokens: Record<string, string> }): string {
			const dir = join(home, "agy-accounts");
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			if (files.order !== undefined) writeFileSync(join(dir, "order"), files.order);
			if (files.current !== undefined) writeFileSync(join(dir, "current"), files.current);
			for (const [name, email] of Object.entries(files.tokens)) {
				const tokPath = join(dir, `${name}.token`);
				writeFileSync(tokPath, JSON.stringify({ id_token_email: email, refresh_token: `TEST-tok-${name}` }));
				chmodSync(tokPath, 0o600);
			}
			return dir;
		}

		const agyOut = (fivePct: number, weekPct: number) =>
			[
				`Gemini Models\tWeekly Limit Remaining\t${weekPct}%\t2026-11-20T23:00:32Z`,
				`Gemini Models\tFive Hour Limit Remaining\t${fivePct}%\t2026-11-16T04:00:00Z`,
				"Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z",
				"Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z",
			].join("\n");

		/** The e-mail in the isolated HOME's agy token: which account a run is for. */
		const emailOf = (opts: { env?: Record<string, string | undefined> }): string =>
			(
				JSON.parse(
					readFileSync(join(opts.env?.HOME ?? "", ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8"),
				) as { id_token_email: string }
			).id_token_email;

		test("queries all order accounts in parallel with isolated temp HOME, cleans up, caches 15m, and redacts PII", async () => {
			const accountsDir = setupAccountsDir({
				order: "# primary\nacct1 agy/gemini\nacct2 agy/gemini\nmissing agy/gemini\nacct3 agy/hydrogen\n",
				current: "acct2\n",
				tokens: {
					acct1: "secret-one@example.test",
					acct2: "secret-two@example.test",
					acct3: "secret-three@example.test",
				},
			});
			const seenHomes: string[] = [];
			const calls: string[][] = [];
			const run: ProcessRunner = async (cmd, opts) => {
				calls.push(cmd);
				if (cmd[0] === "agy") {
					const fakeHome = opts.env?.HOME ?? "";
					seenHomes.push(fakeHome);
					const email = emailOf(opts);
					if (email.includes("one")) return { code: 0, stdout: agyOut(77, 69), timedOut: false };
					if (email.includes("two")) return { code: 0, stdout: agyOut(1, 75), timedOut: false };
					if (email.includes("three")) return { code: 0, stdout: agyOut(100, 100), timedOut: false };
				}
				const key = cmd[cmd.indexOf("-p") + 1] ?? "";
				if (key === "anthropic") return { code: 0, stdout: anthropic, timedOut: false };
				if (key === "zai") return { code: 0, stdout: zai, timedOut: false };
				return { code: 1, stdout: "", timedOut: false };
			};
			const cfg: UsageLimitsConfig = { ...CONFIG, agyAccountsDir: accountsDir };
			const section = await readUsageLimits(cfg, run, () => NOW);
			if (!section.ok) throw new Error(section.error);
			expect(seenHomes).toHaveLength(3);
			for (const dir of seenHomes) expect(existsSync(dir)).toBe(false);
			const agy = section.sources.find((s) => s.name === "Antigravity");
			expect(agy?.account).toBe("acct2");
			expect(agy?.ok).toBe(true);
			if (agy?.ok) expect(agy.rows.slice(0, 2).map((r) => r.remainingPct)).toEqual([75, 1]);
			expect(agy?.accounts?.map((a) => [a.name, a.ok, a.active])).toEqual([
				["acct1", true, undefined],
				["acct2", true, true],
				["acct3", true, undefined],
			]);
			expect(JSON.stringify(section)).not.toMatch(/secret-|TEST-tok-|example\.test/);
			expect(calls).toHaveLength(5);
			await readUsageLimits(cfg, run, () => NOW + USAGE_LIMITS_TTL_MS - 1);
			expect(calls).toHaveLength(5);
		});

		test("isolates per-account failure and handles active account failure while keeping other accounts", async () => {
			const accountsDir = setupAccountsDir({
				order: "acct1\nacct2\nacct3\n",
				current: "acct2\n",
				tokens: { acct1: "one@example.test", acct2: "two@example.test", acct3: "three@example.test" },
			});
			const runPartialFail: ProcessRunner = async (cmd, opts) => {
				if (cmd[0] !== "agy") return { code: 1, stdout: "", timedOut: false };
				const email = emailOf(opts);
				if (email.startsWith("one")) return { code: 1, stdout: "", stderr: "boom", timedOut: false };
				if (email.startsWith("two")) return { code: 0, stdout: agyOut(45, 80), timedOut: false };
				return { code: 0, stdout: agyOut(100, 100), timedOut: false };
			};
			const s1 = await readUsageLimits(
				{ agy: ["agy", "-p", "/usage"], agyAccountsDir: accountsDir },
				runPartialFail,
				() => NOW,
			);
			if (!s1.ok) throw new Error(s1.error);
			const agy1 = s1.sources[0];
			expect(agy1?.ok).toBe(true);
			expect(agy1?.accounts?.[0]).toEqual({ name: "acct1", ok: false, error: "종료 코드 1: boom" });
			expect(agy1?.accounts?.[1]?.ok).toBe(true);
			expect(agy1?.accounts?.[2]?.ok).toBe(true);

			clearUsageLimitsCache();
			const runActiveFail: ProcessRunner = async (cmd, opts) => {
				if (cmd[0] !== "agy") return { code: 1, stdout: "", timedOut: false };
				if (emailOf(opts).startsWith("two")) return { code: 0, stdout: "", timedOut: true };
				return { code: 0, stdout: agyOut(90, 90), timedOut: false };
			};
			const s2 = await readUsageLimits(
				{ agy: ["agy", "-p", "/usage"], agyAccountsDir: accountsDir },
				runActiveFail,
				() => NOW,
			);
			if (!s2.ok) throw new Error(s2.error);
			const agy2 = s2.sources[0];
			expect(agy2?.ok).toBe(false);
			expect(agy2?.account).toBe("acct2");
			expect(agy2?.accounts?.map((a) => [a.name, a.ok])).toEqual([
				["acct1", true],
				["acct2", false],
				["acct3", true],
			]);
		});

		test("falls back to single-account agy query when order is absent or has no valid token", async () => {
			const emptyDir = setupAccountsDir({ order: "# empty\nmissing\n", tokens: {} });
			const calls: Array<{ home?: string }> = [];
			const run: ProcessRunner = async (_cmd, opts) => {
				calls.push({ home: opts.env?.HOME });
				return { code: 0, stdout: agyOut(60, 70), timedOut: false };
			};
			const s1 = await readUsageLimits({ agy: ["agy", "-p", "/usage"], agyAccountsDir: emptyDir }, run, () => NOW);
			if (!s1.ok) throw new Error(s1.error);
			expect(s1.sources[0]?.ok).toBe(true);
			expect(s1.sources[0]?.accounts).toBeUndefined();
			expect(calls).toEqual([{ home: undefined }]);

			clearUsageLimitsCache();
			const s2 = await readUsageLimits(
				{ agy: ["agy", "-p", "/usage"], agyAccountsDir: join(home, "no-such-dir") },
				run,
				() => NOW,
			);
			if (!s2.ok) throw new Error(s2.error);
			expect(s2.sources[0]?.accounts).toBeUndefined();
			expect(calls).toHaveLength(2);
		});
	});
});

describe("dashboard-alerts", () => {
	const NOW = Date.parse("2026-11-04T03:00:00Z");
	const HOUR = 3_600_000;
	/** A signature hash like the one the owner saw as the card title. */
	const SIG = "f0a0d2da7c41e9b3";

	const GATE_NAMES = [
		"backup_age",
		"offsite_age",
		"sweep_stalled",
		"frozen",
		"omp_runtime",
		"inbound_starved",
		"origin_silent",
		"deliveries_overdue",
		"deliveries_ambiguous_stuck",
		"lanes_stuck",
		"monitors_failed",
		"monitors_stalled",
		"turns_failing",
	];

	/** Thirteen gates; the named ones are open, `turns_failing` carries a token in its detail. */
	const gatesWith = (...open: string[]): Gate[] =>
		GATE_NAMES.map((name) => ({
			name,
			state: open.includes(name) ? "open" : "closed",
			detail: name === "turns_failing" ? "recent=0 xoxb-TEST-0" : `${name}=detail`,
		}));

	const STATUS: StatusReport = emptyStatus({
		ompVersion: "omp 9.9.9",
		origins: [{ originKey: "discord/dm/200000000000000001", epoch: 1, ompPid: 42, busy: false }],
		ledger: { pending: 0, inflight: 0, confirmed: 5, ambiguous: 0, expired: 0 },
		inbound: { pending: 0, dispatched: 0, answered: 1, failed_notified: 0, discarded: 0, uncertain: 0 },
	});

	let home: TestHome;
	let dbPath: string;
	let clock: { t: number; now: () => number };
	const serve = useDashboardServers();

	/** Alert rows: a closed-gate record with a hash signature, an open-gate record, a chat-turn record, a resolved one. */
	function seedAlerts(): void {
		const db = openSeeded(dbPath, NOW);
		const add = (scope: string, signature: string, status: string, count: number, first: number, last: number) =>
			db.run(
				`INSERT INTO alert_incidents (scope, signature, status, count, first_at, last_at, alerted_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
				[scope, signature, status, count, first, last, first],
			);
		add("gate:turns_failing", SIG, "alerted", 12, NOW - 30 * HOUR, NOW - 20 * HOUR);
		add("gate:lanes_stuck", "open", "alerted", 2, NOW - 3 * HOUR, NOW - HOUR);
		add("turns:discord/dm/200000000000000001", "turn_failed", "alerted", 4, NOW - 2 * HOUR, NOW - 2 * HOUR);
		add("gate:frozen", "open", "resolved", 1, NOW - 50 * HOUR, NOW - 49 * HOUR);
		db.close();
	}

	function stamp(name: string, ageMs: number): void {
		const dir = join(home.dir, "backups");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, name), `ts=${new Date(NOW - ageMs).toISOString()} file=x.db\n`);
	}

	const gitOnly: ProcessRunner = async () => ({ code: 0, stdout: "abc1234\n", timedOut: false });

	const deps = (overrides: Partial<SnapshotDeps> = {}): SnapshotDeps =>
		stubSnapshotDeps({
			homeDir: home.dir,
			config: { ompExecutable: home.config.ompExecutable },
			now: clock.now,
			callDaemon: async () => ({ ok: true, status: STATUS }),
			run: gitOnly,
			collectGates: () => gatesWith("lanes_stuck"),
			...overrides,
		});

	const alertOf = (snapshot: DashboardSnapshot, scope: string) => {
		if (!snapshot.alerts.ok) throw new Error(snapshot.alerts.error);
		const found = snapshot.alerts.items.find((item) => item.scope === scope);
		if (found === undefined) throw new Error(`no alert ${scope}`);
		return found;
	};

	beforeEach(() => {
		home = makeHome("jabbu-dash-alerts-");
		dbPath = join(home.dir, "jabbu.db");
		clock = { t: NOW, now: () => clock.t };
		seedAlerts();
	});
	afterEach(() => home.remove());

	describe("dashboard alerts & system snapshot", () => {
		test("AC-1: gates and backup are added; old top-level keys and alert fields stay", async () => {
			stamp(STAMP_FILE, 2 * HOUR);
			const seen: GatesOptions[] = [];
			const snapshot = await buildSnapshot(
				deps({
					collectGates: (options) => {
						seen.push(options);
						return gatesWith("lanes_stuck");
					},
				}),
			);
			for (const key of [
				"generatedAt",
				"daemon",
				"turns",
				"lanes",
				"approvals",
				"monitors",
				"alerts",
				"gates",
				"backup",
			]) {
				expect(snapshot).toHaveProperty(key);
			}
			expect(seen).toEqual([
				{
					homeDir: home.dir,
					now: NOW,
					ompExecutable: home.config.ompExecutable,
					offsiteConfigured: false,
					discordConfigured: false,
					hostSessionCeiling: 8,
				},
			]);
			if (!snapshot.gates.ok) throw new Error(snapshot.gates.error);
			expect(snapshot.gates.items).toHaveLength(13);
			expect(snapshot.gates.items.find((gate) => gate.name === "turns_failing")).toEqual({
				name: "turns_failing",
				state: "closed",
				detail: "recent=0 [REDACTED]",
			});
			expect(snapshot.backup).toEqual({
				ok: true,
				local: { at: "2026-11-04T10:00:00+09:00", ageMs: 2 * HOUR },
				offsite: null,
			});
			expect(alertOf(snapshot, "gate:turns_failing")).toMatchObject({
				scope: "gate:turns_failing",
				signature: SIG,
				count: 12,
				lastAt: "2026-11-03T16:00:00+09:00",
				firstAt: "2026-11-03T06:00:00+09:00",
				status: "alerted",
			});
			expect(typeof alertOf(snapshot, "gate:turns_failing").incidentId).toBe("number");

			// A configured offsite without its stamp reads as missing; with a stamp it has an age.
			const offsite = { offsite: { ssh: "backup-host", remoteDir: "/b" } };
			const missing = await buildSnapshot(deps({ config: { ompExecutable: home.config.ompExecutable, ...offsite } }));
			expect(missing.backup.ok && missing.backup.offsite).toBeUndefined();
			stamp(OFFSITE_STAMP_FILE, 5 * HOUR);
			const present = await buildSnapshot(deps({ config: { ompExecutable: home.config.ompExecutable, ...offsite } }));
			expect(present.backup.ok && present.backup.offsite).toEqual({ at: "2026-11-04T07:00:00+09:00", ageMs: 5 * HOUR });
		});

		test("AC-2: gate: alert rows carry the gate's current state from the same snapshot", async () => {
			const snapshot = await buildSnapshot(deps());
			expect(alertOf(snapshot, "gate:turns_failing").gateState).toBe("closed");
			expect(alertOf(snapshot, "gate:lanes_stuck").gateState).toBe("open");
			expect(alertOf(snapshot, "turns:discord/dm/200000000000000001").gateState).toBeUndefined();
			if (!snapshot.alerts.ok) throw new Error(snapshot.alerts.error);
			expect(snapshot.alerts.items.map((item) => item.scope)).not.toContain("gate:frozen");

			const flipped = await buildSnapshot(deps({ collectGates: () => gatesWith("turns_failing") }));
			expect(alertOf(flipped, "gate:turns_failing").gateState).toBe("open");
			expect(alertOf(flipped, "gate:lanes_stuck").gateState).toBe("closed");
			// A gate the list does not carry (omp_runtime without an omp agent, offsite without config) is unknown.
			const partial = await buildSnapshot(
				deps({ collectGates: () => gatesWith().filter((gate) => gate.name !== "lanes_stuck") }),
			);
			expect(alertOf(partial, "gate:lanes_stuck").gateState).toBe("unknown");
		});

		test("AC-6: collectGates throwing is only gates ok:false; /api/snapshot is 200 and alert gate state is unknown", async () => {
			const build = () =>
				buildSnapshot(
					deps({
						collectGates: () => {
							throw new Error("gates exploded xoxb-TEST-0");
						},
					}),
				);
			const response = await fetch(`${serve({ snapshot: build }).base}/api/snapshot`);
			expect(response.status).toBe(200);
			const body = (await response.json()) as DashboardSnapshot;
			expect(body.gates).toEqual({ ok: false, error: "gates exploded [REDACTED]" });
			expect([body.daemon.ok, body.alerts.ok, body.backup.ok, body.turns.ok]).toEqual([true, true, true, true]);
			expect(alertOf(body, "gate:turns_failing").gateState).toBe("unknown");
		});

		test("AC-7: two requests inside the 10 s cache run collectGates once", async () => {
			let calls = 0;
			const d = deps({
				collectGates: () => {
					calls += 1;
					return gatesWith();
				},
			});
			const snapshot = createSnapshotCache(() => buildSnapshot(d), clock.now);
			await Promise.all([snapshot(), snapshot()]);
			clock.t += 9_999;
			await snapshot();
			expect(calls).toBe(1);
			clock.t += 1;
			await snapshot();
			expect(calls).toBe(2);
		});

		test("AC-8: a daemon that never answers is '응답 없음', not '꺼짐' (r36 F1)", async () => {
			const snapshot = await buildSnapshot(
				deps({
					callDaemon: async () => {
						throw new IpcNoResponse("ipc timeout after 10000ms");
					},
				}),
			);
			if (!snapshot.daemon.ok) throw new Error(`daemon section failed: ${snapshot.daemon.error}`);
			expect(snapshot.daemon.running).toBe(false);
			expect(snapshot.daemon.noAnswer).toBe(true);
			const down = await buildSnapshot(deps({ callDaemon: async () => Promise.reject(new Error("no daemon")) }));
			if (!down.daemon.ok) throw new Error(`daemon section failed: ${down.daemon.error}`);
			expect(down.daemon.noAnswer).toBeUndefined();
			const bad = await buildSnapshot(deps({ callDaemon: async () => ({ ok: false, error: "boom" }) }));
			if (!bad.daemon.ok) throw new Error(`daemon section failed: ${bad.daemon.error}`);
			expect(bad.daemon.running).toBe(false);
			expect(bad.daemon.noAnswer).toBeUndefined();
			expect(bad.daemon.badAnswer).toBe(true);
		});
	});
});
