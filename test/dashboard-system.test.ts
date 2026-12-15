import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { callDaemon } from "../src/daemon/ipc";
import { renderItemDetail } from "../src/dashboard/detail";
import { renderDashboardPage, SCRIPT } from "../src/dashboard/html";
import { renderDashboardMain } from "../src/dashboard/main-view";
import { closeReadDbs } from "../src/dashboard/read-db";
import { startDashboardServer } from "../src/dashboard/server";
import {
	buildSnapshot,
	type DashboardConfig,
	type DashboardSnapshot,
	type SnapshotDeps,
} from "../src/dashboard/snapshot";
import { assembleSnapshotDeps } from "../src/dashboard/snapshot-assembly";
import { createSnapshotCache } from "../src/dashboard/snapshot-cache";
import { STYLE } from "../src/dashboard/style";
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
import {
	BACKUP_MAX_AGE_MS,
	type Gate,
	type GatesOptions,
	LANE_STUCK_MS,
	TURNS_FAILING_THRESHOLD,
	TURNS_FAILING_WINDOW_MS,
} from "../src/ops/gates";
import { OFFSITE_STAMP_FILE } from "../src/ops/offsite";
import type { StatusReport } from "../src/ops/status";
import { openStore } from "../src/store/db";
import { makeHome, type TestHome } from "./helpers/bot-home";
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
				stubSnapshotDeps({
					homeDir: home,
					config,
					now: () => NOW,
					run: fake.run,
					...extra,
				});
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
			expect(renderDashboardMain(snapshot, undefined, NOW, { view: "system" })).not.toContain("limits-pop");
			expect(fake.calls).toHaveLength(0);
		});
	});

	describe("AC-1: html strip", () => {
		async function snapshotWith(answers: Record<string, Partial<RunProcessResult>>) {
			const fake = fakeRun(answers);
			return buildSnapshot(
				stubSnapshotDeps({
					homeDir: home,
					config: { dashboard: { port: 7331, usageLimits: CONFIG } },
					now: () => NOW,
					run: fake.run,
					usageLimits: true,
				}),
			);
		}
		// The top bar's limit chips and their panel: everything from the pop to the header's end.
		const strip = (html: string) => /<div class="limits-pop">[\s\S]*?(?=<div class="top-tools">)/.exec(html)?.[0] ?? "";
		const chipOf = (html: string, name: string) =>
			new RegExp(
				`<span class="limit-chip[^"]*" data-source="${name}">[\\s\\S]*?</span>(?=<span class="limit-chip|</button>)`,
			).exec(html)?.[0] ?? "";
		const rowsOf = (html: string) => [...html.matchAll(/<div class="limit-row[^"]*"[\s\S]*?<\/div>/g)].map((m) => m[0]);
		const rowOf = (html: string, name: string) => rowsOf(html).find((r) => r.includes(`>${name}<`)) ?? "";

		test("the chips sit in every view's top bar; 15% warns, 3% is danger, a failed source shows its reason", async () => {
			const snapshot = await snapshotWith({
				anthropic: { stdout: anthropic },
				zai: { code: 1, stderr: "zai login required" },
				agy: { stdout: AGY.replace("65%", "15%").replace("28%", "3%") },
			});
			for (const view of ["inbox", "turns", "system"]) {
				const main = renderDashboardMain(snapshot, undefined, NOW, { view });
				expect(main, view).toMatch(/<header class="topbar">[\s\S]*<div class="limits-pop">[\s\S]*<\/header>/);
				expect(main, view).not.toMatch(/<main [^>]*>[\s\S]*limit-tile/);
			}
			const html = strip(renderDashboardMain(snapshot, undefined, NOW, { view: "system" }));
			expect(rowOf(html, "5시간")).toMatch(/is-ok/);
			expect(rowOf(html, "Gemini 주간")).toMatch(/is-warn[\s\S]*15%/);
			expect(rowOf(html, "Gemini 5시간")).toMatch(/is-danger[\s\S]*3%/);
			expect(rowOf(html, "Claude·GPT 주간")).toContain("91%");
			expect(html).toMatch(/limit-tile is-danger" data-source="Antigravity"/);
			expect(html).toContain('title="1h46m 뒤 초기화"');
			expect(html).toContain(">4d6h<");
			expect(html).toMatch(/limit-tile is-failed" data-source="GLM"[\s\S]*?zai login required/);
			// Each share sits in a roll cell (`data-roll`) whose text is the number.
			const shares = (chip: string): string => chip.replace(/<span class="roll-n"[^>]*>(\d+)<\/span>/g, "$1");
			expect(shares(chipOf(html, "Antigravity"))).toMatch(
				/limit-chip is-danger[\s\S]*<small>5시간<\/small>3<small>주간<\/small>15/,
			);
			expect(shares(chipOf(html, "Claude"))).toMatch(
				/limit-chip is-ok[\s\S]*<small>5시간<\/small>93<small>주간<\/small>31/,
			);
			expect(chipOf(html, "GLM")).toMatch(/limit-chip is-muted[\s\S]*GLM \?/);
			// The narrow-bar summary: one dot per source in source order plus the lowest source name and share.
			expect(shares(html)).toContain(
				'<span class="limit-sum limit-chip is-danger"><i class="dot is-ok" aria-hidden="true"></i><i class="dot is-muted" aria-hidden="true"></i><i class="dot is-danger" aria-hidden="true"></i>AG 3%</span></button>',
			);
			expect(html).not.toContain(EMAIL);
			expect(renderDashboardMain(snapshot, undefined, NOW, { view: "system" })).not.toContain('data-card="usage"');
		});

		test("Claude rows: five-hour first, the Fable weekly window grouped by its parenthesis; other windows left out", async () => {
			const snapshot = await snapshotWith(healthy);
			const html = strip(renderDashboardMain(snapshot, undefined, NOW, { view: "inbox" }));
			const claude =
				/<div class="limit-tile[^"]*" data-source="Claude"[\s\S]*?(?=<div class="limit-tile|$)/.exec(html)?.[0] ?? "";
			expect([...claude.matchAll(/class="limit-name">([^<]+)</g)].map((m) => m[1])).toEqual([
				"5시간",
				"주간",
				"Fable 주간",
			]);
			const glm =
				/<div class="limit-tile[^"]*" data-source="GLM"[\s\S]*?(?=<div class="limit-tile|$)/.exec(html)?.[0] ?? "";
			expect([...glm.matchAll(/class="limit-name">([^<]+)</g)].map((m) => m[1])).toEqual(["5시간", "주간"]);
		});

		test("an account label shows beside its source name only", async () => {
			const snapshot = await snapshotWith(healthy);
			if (snapshot.usageLimits?.ok !== true) throw new Error("no usage section");
			const sources = snapshot.usageLimits.sources.map((s) =>
				s.name === "Antigravity" ? { ...s, account: "setall" } : s,
			);
			const html = strip(
				renderDashboardMain({ ...snapshot, usageLimits: { ...snapshot.usageLimits, sources } }, undefined, NOW, {
					view: "system",
				}),
			);
			expect(html).toMatch(
				/data-source="Antigravity"><div class="limit-head">[\s\S]*?<b>Antigravity<\/b><span class="limit-acct">setall<\/span><\/div>/,
			);
			expect(html.match(/limit-acct/g)).toHaveLength(1);
		});

		test("an unreadable section is one muted chip and one failed tile", async () => {
			const snapshot = await snapshotWith(healthy);
			const html = strip(
				renderDashboardMain({ ...snapshot, usageLimits: { ok: false, error: "boom" } }, undefined, NOW, {
					view: "inbox",
				}),
			);
			expect(html).toContain("읽지 못했어요: boom");
			expect(html).toContain('<span class="limit-chip is-muted">');
		});

		test("the page script re-renders the same strip without an exception", async () => {
			const snapshot = await snapshotWith({
				anthropic: { stdout: anthropic },
				zai: { code: 1 },
				agy: { stdout: AGY.replace("28%", "3%") },
			});
			const server = renderDashboardMain(snapshot, undefined, NOW, { view: "system" });
			const script = SCRIPT;
			const client = new Function("document", "setInterval", `${script}\nreturn renderDashboardMain;`)(
				{ getElementById: () => ({}) },
				() => 0,
			) as typeof renderDashboardMain;
			expect(() => client(snapshot, undefined, NOW, { view: "system" })).not.toThrow();
			expect(strip(server)).not.toBe("");
			// Trend lines are removed; popover uses explicit toggle state and hover/focus-within is desktop-only.
			expect(strip(server)).not.toContain("limit-trend");
			expect(strip(server)).toContain('aria-expanded="false"');
			expect(STYLE).toContain(".limits-pop.is-open .limits-panel");
			expect(STYLE).toContain("@media (hover: hover) and (min-width: 641px)");
			expect(strip(client(snapshot, undefined, NOW, { view: "system" }))).toBe(strip(server));
		});

		test("multi-account popover shows all accounts while keeping active account on the chip and matches client script", async () => {
			const snapshot = await snapshotWith(healthy);
			if (snapshot.usageLimits?.ok !== true) throw new Error("no usage section");
			const mkRows = (fivePct: number, fiveMs: number, weekPct: number, weekMs: number) => [
				{
					label: "Gemini Models",
					window: "5h" as const,
					windowLabel: "Five Hour",
					remainingPct: fivePct,
					resetsAt: fiveMs,
				},
				{
					label: "Gemini Models",
					window: "weekly" as const,
					windowLabel: "Weekly",
					remainingPct: weekPct,
					resetsAt: weekMs,
				},
				{ label: "Claude and GPT models", window: "5h" as const, windowLabel: "Five Hour", remainingPct: 100 },
			];
			const multiSources = snapshot.usageLimits.sources.map((s) =>
				s.name !== "Antigravity"
					? s
					: {
							...s,
							account: "camelwise",
							rows: mkRows(1, NOW + 3_600_000, 75, NOW + 3 * 86_400_000),
							accounts: [
								{ name: "sgkim", ok: true as const, rows: mkRows(80, NOW + 7_200_000, 50, NOW + 2 * 86_400_000) },
								{
									name: "camelwise",
									active: true,
									ok: true as const,
									rows: mkRows(1, NOW + 3_600_000, 75, NOW + 3 * 86_400_000),
								},
								{ name: "woodcode278", ok: true as const, rows: mkRows(15, NOW + 1_800_000, 90, NOW + 4 * 86_400_000) },
								{ name: "ssukcode", ok: false as const, error: "종료 코드 1" },
							],
						},
			);
			const multiSnap = { ...snapshot, usageLimits: { ...snapshot.usageLimits, sources: multiSources } };
			const server = renderDashboardMain(multiSnap, undefined, NOW, { view: "system" });
			const html = strip(server);
			const shares = (chip: string): string => chip.replace(/<span class="roll-n"[^>]*>(\d+)<\/span>/g, "$1");
			expect(shares(chipOf(html, "Antigravity"))).toMatch(
				/limit-chip is-danger[\s\S]*<small>5시간<\/small>1<small>주간<\/small>75/,
			);
			expect(html).toContain('<span class="limit-acct">camelwise · 4계정</span>');
			expect(html).toContain('data-account="camelwise"');
			expect(html).toMatch(
				/limit-acct-row is-danger is-active" data-account="camelwise"[\s\S]*?1%[\s\S]*?75%[\s\S]*?1h0m/,
			);
			expect(html).toMatch(/limit-acct-row is-warn" data-account="woodcode278"[\s\S]*?15%[\s\S]*?90%[\s\S]*?30m/);
			expect(html).toMatch(/limit-acct-row is-failed" data-account="ssukcode"[\s\S]*?종료 코드 1/);
			expect(STYLE).toContain(".limit-accts");
			expect(STYLE).toContain(".limit-acct-row.is-active");
			const client = new Function("document", "setInterval", `${SCRIPT}\nreturn renderDashboardMain;`)(
				{ getElementById: () => ({}) },
				() => 0,
			) as typeof renderDashboardMain;
			expect(strip(client(multiSnap, undefined, NOW, { view: "system" }))).toBe(html);

			// When the active account itself fails, the chip shows ? and the tile still lists the other accounts.
			const failedActiveSources = multiSources.map((s) =>
				s.name !== "Antigravity"
					? s
					: {
							name: "Antigravity",
							account: "camelwise",
							ok: false as const,
							error: "20초 안에 끝나지 않음",
							accounts: [
								{ name: "sgkim", ok: true as const, rows: mkRows(80, NOW + 7_200_000, 50, NOW + 2 * 86_400_000) },
								{ name: "camelwise", active: true, ok: false as const, error: "20초 안에 끝나지 않음" },
							],
						},
			);
			const failedActiveSnap = { ...snapshot, usageLimits: { ...snapshot.usageLimits, sources: failedActiveSources } };
			const failedServer = strip(renderDashboardMain(failedActiveSnap, undefined, NOW, { view: "system" }));
			expect(chipOf(failedServer, "Antigravity")).toContain("Antigravity ?");
			expect(failedServer).toContain("20초 안에 끝나지 않음");
			expect(failedServer).toContain('data-account="sgkim"');
			expect(strip(client(failedActiveSnap, undefined, NOW, { view: "system" }))).toBe(failedServer);
		});

		test("disabled 5h row shows 0% and falls back to weekly reset time across SSR and client script", async () => {
			const snapshot = await snapshotWith(healthy);
			if (snapshot.usageLimits?.ok !== true) throw new Error("no usage section");
			const disabledRows = [
				{ label: "Gemini Models", window: "5h" as const, windowLabel: "Five Hour", remainingPct: 0 },
				{
					label: "Gemini Models",
					window: "weekly" as const,
					windowLabel: "Weekly",
					remainingPct: 0,
					resetsAt: NOW + 5 * 86_400_000,
				},
				{ label: "Claude and GPT models", window: "5h" as const, windowLabel: "Five Hour", remainingPct: 100 },
			];
			const okRows = [
				{
					label: "Gemini Models",
					window: "5h" as const,
					windowLabel: "Five Hour",
					remainingPct: 80,
					resetsAt: NOW + 3_600_000,
				},
				{
					label: "Gemini Models",
					window: "weekly" as const,
					windowLabel: "Weekly",
					remainingPct: 90,
					resetsAt: NOW + 6 * 86_400_000,
				},
			];
			const sources = snapshot.usageLimits.sources.map((s) =>
				s.name !== "Antigravity"
					? s
					: {
							...s,
							account: "ssukcode",
							rows: okRows,
							accounts: [
								{ name: "sgkim", ok: true as const, rows: disabledRows },
								{
									name: "sgkim-blocked",
									ok: true as const,
									blockedUntil: NOW + 5 * 86_400_000,
									rows: disabledRows,
								},
								{ name: "ssukcode", active: true, ok: true as const, rows: okRows },
							],
						},
			);
			const snap = { ...snapshot, usageLimits: { ...snapshot.usageLimits, sources } };
			const server = renderDashboardMain(snap, undefined, NOW, { view: "system" });
			const html = strip(server);
			expect(html).toMatch(
				/limit-acct-row is-danger" data-account="sgkim"[\s\S]*?<b class="limit-pct is-danger">0%<\/b><b class="limit-pct is-danger">0%<\/b><span class="limit-reset">5d0h<\/span>/,
			);
			expect(html).toMatch(
				/limit-acct-row is-danger" data-account="sgkim-blocked"[\s\S]*?<b class="limit-pct is-danger">0%<\/b><b class="limit-pct is-danger">0%<\/b><span class="limit-reset">차단 5d0h<\/span>/,
			);
			const client = new Function("document", "setInterval", `${SCRIPT}\nreturn renderDashboardMain;`)(
				{ getElementById: () => ({}) },
				() => 0,
			) as typeof renderDashboardMain;
			expect(strip(client(snap, undefined, NOW, { view: "system" }))).toBe(html);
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
					const tok = JSON.parse(
						readFileSync(join(fakeHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8"),
					) as { id_token_email: string };
					if (tok.id_token_email.includes("one")) return { code: 0, stdout: agyOut(77, 69), timedOut: false };
					if (tok.id_token_email.includes("two")) return { code: 0, stdout: agyOut(1, 75), timedOut: false };
					if (tok.id_token_email.includes("three")) return { code: 0, stdout: agyOut(100, 100), timedOut: false };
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
				const tok = JSON.parse(
					readFileSync(join(opts.env?.HOME ?? "", ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8"),
				) as { id_token_email: string };
				if (tok.id_token_email.startsWith("one")) return { code: 1, stdout: "", stderr: "boom", timedOut: false };
				if (tok.id_token_email.startsWith("two")) return { code: 0, stdout: agyOut(45, 80), timedOut: false };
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
				const tok = JSON.parse(
					readFileSync(join(opts.env?.HOME ?? "", ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8"),
				) as { id_token_email: string };
				if (tok.id_token_email.startsWith("two")) return { code: 0, stdout: "", timedOut: true };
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

	/** Alert rows: a closed-gate record with a hash signature, an open-gate record, a chat-turn record, a resolved one. */
	function seedAlerts(): void {
		openStore({ timezone: "Asia/Seoul", path: dbPath, clock: { now: () => NOW }, redact: (text) => text }).close();
		const db = new Database(dbPath, { strict: true });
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

	function deps(overrides: Partial<SnapshotDeps> = {}): SnapshotDeps {
		return {
			homeDir: home.dir,
			repoDir: "/srv/jabbu",
			timezone: "Asia/Seoul",
			config: { ompExecutable: home.config.ompExecutable },
			now: clock.now,
			callDaemon: async () => ({ ok: true, status: STATUS }),
			run: gitOnly,
			ompVersion: async () => "omp-stub 0.0.0",
			hostOps: () => {
				throw new Error("no task hosts in this test");
			},
			collectGates: () => gatesWith("lanes_stuck"),
			...overrides,
		};
	}

	const alertOf = (snapshot: DashboardSnapshot, scope: string) => {
		if (!snapshot.alerts.ok) throw new Error(snapshot.alerts.error);
		const found = snapshot.alerts.items.find((item) => item.scope === scope);
		if (found === undefined) throw new Error(`no alert ${scope}`);
		return found;
	};

	/** The alerts nav entry's count chip class. */
	const navChip = (html: string, view: string): string =>
		new RegExp(`data-view="${view}"[^>]*><span>[^<]*</span><span class="(nav-count[^"]*)"`).exec(html)?.[1] ?? "";

	/** The markup of one system card. */
	const sysCard = (html: string, id: string): string => {
		const start = html.indexOf(`data-card="${id}"`);
		if (start < 0) throw new Error(`no card ${id}`);
		return html.slice(start, html.indexOf("</section>", start));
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
				"tasks",
				"lanes",
				"herdr",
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

		test("AC-6: collectGates throwing is only gates ok:false; /api/snapshot is 200 and gate cards say 상태 모름", async () => {
			const build = () =>
				buildSnapshot(
					deps({
						collectGates: () => {
							throw new Error("gates exploded xoxb-TEST-0");
						},
					}),
				);
			const server = startDashboardServer({ port: 0, hostname: "127.0.0.1", snapshot: build });
			try {
				const response = await fetch(`http://127.0.0.1:${server.port}/api/snapshot`);
				expect(response.status).toBe(200);
				const body = (await response.json()) as DashboardSnapshot;
				expect(body.gates).toEqual({ ok: false, error: "gates exploded [REDACTED]" });
				expect([body.daemon.ok, body.alerts.ok, body.backup.ok, body.turns.ok]).toEqual([true, true, true, true]);
				expect(alertOf(body, "gate:turns_failing").gateState).toBe("unknown");
				const html = renderDashboardMain(body, undefined, NOW, { view: "alerts" });
				expect(html).toContain("상태 모름");
				expect(html).not.toContain("지금 열림");
			} finally {
				server.stop(true);
			}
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
			expect(renderDashboardMain(snapshot, undefined, NOW, { view: "system" })).toContain("응답 없음");
			const down = await buildSnapshot(deps({ callDaemon: async () => Promise.reject(new Error("no daemon")) }));
			if (!down.daemon.ok) throw new Error(`daemon section failed: ${down.daemon.error}`);
			expect(down.daemon.noAnswer).toBeUndefined();
			expect(renderDashboardMain(down, undefined, NOW, { view: "system" })).toContain("꺼짐 · DB에서 읽음");
			const bad = await buildSnapshot(deps({ callDaemon: async () => ({ ok: false, error: "boom" }) }));
			if (!bad.daemon.ok) throw new Error(`daemon section failed: ${bad.daemon.error}`);
			expect(bad.daemon.running).toBe(false);
			expect(bad.daemon.noAnswer).toBeUndefined();
			expect(bad.daemon.badAnswer).toBe(true);
			expect(renderDashboardMain(bad, undefined, NOW, { view: "system" })).toContain("응답 오류");
		});
	});

	describe("dashboard alerts & system screens", () => {
		test("AC-3: the hash is only in the detail panel; gate cards are titled from the gate constants", async () => {
			const snapshot = await buildSnapshot(deps());
			const main = renderDashboardMain(snapshot, undefined, NOW, { view: "alerts" });
			expect(main).not.toContain(SIG);
			expect(main).toContain(`최근 ${TURNS_FAILING_WINDOW_MS / HOUR}시간 턴 실패가 ${TURNS_FAILING_THRESHOLD}회 이상`);
			expect(main).toContain(`레인이 ${LANE_STUCK_MS / HOUR}시간 넘게 멈춤`);
			expect(main).toContain("대화 턴 연속 실패 · discord/dm/200000000000000001");
			expect(main).toContain("<code>turn_failed</code>");
			const id = String(alertOf(snapshot, "gate:turns_failing").incidentId);
			const detail = renderItemDetail(snapshot, "alerts", id);
			expect(detail).toContain(SIG);
			expect(detail).toContain(`data-copy="${SIG}"`);
			expect(detail).toContain("gate:turns_failing");
			expect(detail).toContain(`>${id}<`);
			expect(detail).toContain("recent=0 [REDACTED]");
			// The page the server sends for a selected alert carries the hash only inside the detail panel.
			const page = renderDashboardPage(snapshot, { view: "alerts", item: id });
			const panel = page.indexOf('id="detail-head"');
			expect(page.indexOf(SIG)).toBeGreaterThan(panel);
		});

		test("AC-4: open gates first with 지금 열림; closed ones read as records; zero open shows the notice, grey chip", async () => {
			const snapshot = await buildSnapshot(deps());
			const main = renderDashboardMain(snapshot, undefined, NOW, { view: "alerts" });
			const lanes = main.indexOf("레인이");
			const turns = main.indexOf("최근 1시간");
			expect(lanes).toBeGreaterThan(0);
			expect(turns).toBeGreaterThan(lanes);
			expect(main.slice(main.lastIndexOf('<a class="row', lanes), lanes)).toContain("지금 열림");
			expect(main.slice(main.lastIndexOf('<a class="row', turns), turns)).toContain("지금은 닫힘 · 기록만 남음");
			expect(main).not.toContain("지금 열린 알림은 없습니다");
			expect(navChip(main, "alerts")).toBe("nav-count is-warn");

			const quiet = await buildSnapshot(deps({ collectGates: () => gatesWith() }));
			const calm = renderDashboardMain(quiet, undefined, NOW, { view: "alerts" });
			expect(calm).toContain("지금 열린 알림은 없어요. 아래는 아직 정리되지 않은 기록이에요");
			expect(calm).not.toContain("지금 열림");
			// No open alert: the badge carries no number (the records stay in the list).
			expect(navChip(calm, "alerts")).toBe("");
		});

		test("AC-2: the alerts tab badge counts open alerts only: no number for one closed record, 1 for one open", async () => {
			const quiet = await buildSnapshot(deps({ collectGates: () => gatesWith() }));
			if (!quiet.alerts.ok) throw new Error(quiet.alerts.error);
			const record = quiet.alerts.items.find((alert) => alert.gateState === "closed");
			if (record === undefined) throw new Error("no closed alert record");
			const badgeOf = (gateState: "open" | "closed"): string => {
				const html = renderDashboardMain(
					{ ...quiet, alerts: { ok: true, items: [{ ...record, gateState }] } },
					undefined,
					NOW,
					{ view: "alerts" },
				);
				return (
					/data-view="alerts"[^>]*><span>[^<]*<\/span>(<span class="nav-count[^"]*">[^<]*<\/span>)?/.exec(html)?.[1] ??
					""
				);
			};
			expect(badgeOf("closed")).toBe("");
			expect(badgeOf("open")).toBe('<span class="nav-count is-warn">1</span>');
			// The closed record stays in the tab's list.
			const calm = renderDashboardMain({ ...quiet, alerts: { ok: true, items: [record] } }, undefined, NOW, {
				view: "alerts",
			});
			expect(calm).toContain("지금은 닫힘 · 기록만 남음");
		});

		test("AC-5: six system cards, sixteen gate lines (real collectGates), backup past its age is a warning", async () => {
			stamp(STAMP_FILE, BACKUP_MAX_AGE_MS + HOUR);
			stamp(OFFSITE_STAMP_FILE, HOUR);
			const offsite = { offsite: { ssh: "backup-host", remoteDir: "/b" } };
			const { collectGates: _real, ...realGates } = deps();
			const snapshot = await buildSnapshot({
				...realGates,
				config: { ompExecutable: home.config.ompExecutable, ...offsite },
			});
			const html = renderDashboardMain(snapshot, undefined, NOW, { view: "system" });
			const cards = [...html.matchAll(/class="sys-card[^"]*" data-card="([a-z]+)"/g)].map((match) => match[1]);
			expect(cards).toEqual(["daemon", "sweep", "ledger", "backup", "gates", "monitors"]);
			expect(html.match(/class="gate-row/g)).toHaveLength(16);
			const backup = sysCard(html, "backup");
			expect(backup).toContain("주의");
			expect(backup).toContain("is-warning");
			// backup_age is open, so its line is first in the gate card.
			expect(sysCard(html, "gates").indexOf('data-gate="backup_age" data-state="open"')).toBeGreaterThan(0);

			stamp(STAMP_FILE, HOUR);
			const fresh = renderDashboardMain(await buildSnapshot(deps()), undefined, NOW, { view: "system" });
			expect(sysCard(fresh, "backup")).toContain("정상");
			expect(sysCard(fresh, "backup")).not.toContain("is-warning");
		});

		test("the shipped client renderer draws the alerts and system views the same as the server", async () => {
			stamp(STAMP_FILE, HOUR);
			const snapshot = await buildSnapshot(deps());
			const script = SCRIPT;
			const fakeDocument = { getElementById: () => ({}) };
			const client = new Function(
				"document",
				"setInterval",
				`${script}\nreturn { renderDashboardMain, renderItemDetail };`,
			)(fakeDocument, () => 0) as {
				renderDashboardMain: typeof renderDashboardMain;
				renderItemDetail: typeof renderItemDetail;
			};
			for (const view of ["alerts", "system"]) {
				expect(client.renderDashboardMain(snapshot, undefined, NOW, { view })).toBe(
					renderDashboardMain(snapshot, undefined, NOW, { view }),
				);
			}
			const id = String(alertOf(snapshot, "gate:turns_failing").incidentId);
			expect(client.renderItemDetail(snapshot, "alerts", id)).toBe(renderItemDetail(snapshot, "alerts", id));
		});
	});
});
