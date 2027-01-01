import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { quotaCommand } from "../src/cli/quota";
import { ConfigError, type JabbuConfig, loadConfig } from "../src/config";
import { OriginRouter, openBotStore, sessionDirFor } from "../src/core/origin";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonQuotaGate } from "../src/daemon/daemon-quota";
import { LIVE_FIELDS } from "../src/daemon/reload";
import { DiscordChannel } from "../src/discord/channel";
import { LaneManager } from "../src/lanes/manager";
import { LaneInputError } from "../src/lanes/manager-constants";
import { resolveWorkerTier } from "../src/lanes/worker-tier";
import { skipExhaustedWorkerTier } from "../src/lanes/worker-tier-quota";
import { createLogger } from "../src/log";
import type { LaneModelTiers } from "../src/model-tiers";
import { AgyAccountPool } from "../src/omp/agy-account-pool";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { parseUsageResponse, type UsageLimit, type UsageReport, type UsageResponse } from "../src/omp/usage-json";
import {
	clearQuotaLift,
	evaluateUsageResponse,
	FALLBACK_QUOTA_RELEASE_MS,
	formatHoldRefusal,
	type ProviderHold,
	ProviderQuotaGate,
	providerOfModel,
	quotaGatePath,
	quotaLiftPath,
	readQuotaGateSnapshot,
	readQuotaLifts,
	usedPercentOfLimit,
	writeQuotaLift,
} from "../src/ops/quota-gate";
import {
	evaluatePace,
	formatPaceWarning,
	isNewWindow,
	type PaceOptions,
	parsePaceTold,
	QUOTA_PACE_CURSOR,
	runsOutInMs,
	withTold,
} from "../src/ops/quota-pace";
import { providerHeadroomStatus, QUOTA_RECOVERY_CURSOR, QuotaRecoveryTracker } from "../src/ops/quota-recovery";
import { redact } from "../src/redact";
import { IDLE_HOST_LOAD } from "../src/turn/host-resources";
import { CHANNEL, makeHome, OWNER, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { registryOf } from "./helpers/channels";
import { runCliCapture } from "./helpers/daemon-process";
import { ROOMY_STATFS } from "./helpers/disk";
import { FakeOmpDriver, FakeSessionStore } from "./helpers/fake-driver";
import { makeRepo } from "./helpers/git-fixtures";
import { removeRepoAndWorktrees } from "./helpers/lane-harness";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

/** A lift lock wait on a virtual clock (from now, so a fresh lock stays fresh): each pause advances it. */
function virtualLockWait() {
	let now = Date.now();
	const wait = {
		pauses: [] as number[],
		waited: 0,
		now: () => now,
		sleep: (ms: number) => {
			wait.pauses.push(ms);
			wait.waited += ms;
			now += ms;
		},
	};
	return wait;
}

describe("quota-gate", () => {
	const BASE_NOW = Date.parse("2026-11-26T06:00:00Z");

	let home: TestHome;
	let repos: string[];
	let tempDirs: string[];

	beforeEach(() => {
		home = makeHome("jabbu-quota-");
		repos = [];
		tempDirs = [];
	});

	afterEach(() => {
		home.remove();
		for (const repo of repos) removeRepoAndWorktrees(repo);
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	});

	function writeHomeConfig(patch: Record<string, unknown>): void {
		const current = JSON.parse(readFileSync(home.config.configPath, "utf8")) as Record<string, unknown>;
		writeFileSync(home.config.configPath, JSON.stringify({ ...current, ...patch }), { mode: 0o600 });
	}

	function usagePayload(...reports: UsageReport[]): UsageResponse {
		return { generatedAt: BASE_NOW, reports };
	}

	/** A one-limit report: `provider`'s percent limit `label` at `usedFraction`, in a 5h window resetting at `resetsAt` when given. */
	function report(provider: string, label: string, usedFraction: number, resetsAt?: number): UsageReport {
		const limit: UsageLimit = { label, amount: { unit: "percent", usedFraction } };
		if (resetsAt !== undefined) limit.window = { id: "5h", label: "5h", resetsAt };
		return { provider, limits: [limit] };
	}

	/** An `omp usage --json` runner answering `payload()`, built at each poll so it sees the test's current values. */
	const usageRunner =
		(payload: () => UsageResponse): ProcessRunner =>
		async () => ({ code: 0, timedOut: false, stdout: JSON.stringify(payload()) });

	/** Holds a previous run saved at `now`: anthropic held another hour and, with `lapsedZai`, a zai hold already released. */
	function savedHolds(now: number, lapsedZai: boolean): ProviderHold[] {
		const anthropic = { provider: "anthropic", label: "5시간", usedPct: 97, releaseAt: now + 3_600_000 };
		const zai = { provider: "zai", label: "주간", usedPct: 96, releaseAt: now - 1_000 };
		return [{ provider: "anthropic", causes: [anthropic] }, ...(lapsedZai ? [{ provider: "zai", causes: [zai] }] : [])];
	}

	/**
	 * A context for `DaemonQuotaGate` whose `config()` and `now()` are read live, so a test reloads config or moves time by
	 * changing what they return. Log lines land on `logs`; `extra` adds fields such as the store or the adapters.
	 */
	function daemonQuotaOf(
		config: () => JabbuConfig,
		now: () => number,
		runner?: ProcessRunner,
		logs: string[] = [],
		extra: Record<string, unknown> = {},
	): DaemonQuotaGate {
		const ctx = quotaCtx(config, now, logs, extra);
		return runner === undefined ? new DaemonQuotaGate(ctx) : new DaemonQuotaGate(ctx, runner);
	}

	function quotaCtx(
		config: () => JabbuConfig,
		now: () => number,
		logs: string[] = [],
		extra: Record<string, unknown> = {},
	): DaemonContext {
		const clock = { now };
		return {
			get options() {
				return { config: config() };
			},
			clock,
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			...extra,
		} as unknown as DaemonContext;
	}

	describe("providerOfModel and usedPercentOfLimit", () => {
		test("extracts normalized provider prefix and ignores models without a slash", () => {
			expect(providerOfModel("anthropic/claude-opus-5-5:high")).toBe("anthropic");
			expect(providerOfModel("  ZAI/glm-5.4:low  ")).toBe("zai");
			expect(providerOfModel("openai-codex/gpt-5")).toBe("openai-codex");
			expect(providerOfModel("claude-opus-5-5")).toBeUndefined();
			expect(providerOfModel("agy:gemini-pro")).toBeUndefined();
			expect(providerOfModel("/claude")).toBeUndefined();
			expect(providerOfModel("   ")).toBeUndefined();
			expect(providerOfModel(undefined)).toBeUndefined();
		});

		test("computes used percentage across all supported usage shapes", () => {
			expect(usedPercentOfLimit({ label: "5h", amount: { unit: "percent", usedFraction: 0.96 } })).toBeCloseTo(96);
			expect(usedPercentOfLimit({ label: "5h", amount: { unit: "percent", remainingFraction: 0.03 } })).toBeCloseTo(97);
			expect(usedPercentOfLimit({ label: "tokens", amount: { unit: "tokens", used: 950, limit: 1000 } })).toBeCloseTo(
				95,
			);
			expect(
				usedPercentOfLimit({ label: "tokens", amount: { unit: "tokens", remaining: 10, limit: 200 } }),
			).toBeCloseTo(95);
			expect(usedPercentOfLimit({ label: "pct", amount: { unit: "percent", used: 92 } })).toBeCloseTo(92);
			expect(usedPercentOfLimit({ label: "pct", amount: { unit: "percent", remaining: 4 } })).toBeCloseTo(96);
			expect(
				usedPercentOfLimit({ label: "5h", status: "exhausted", amount: { unit: "percent", usedFraction: 0.5 } }),
			).toBe(100);
			expect(usedPercentOfLimit({ label: "bad", amount: { unit: "unknown" } })).toBeUndefined();
		});
	});

	describe("ProviderQuotaGate isolation, auto-release, and manual lifts", () => {
		test("holds only the provider at or above holdPct and keeps other providers open", () => {
			const gate = new ProviderQuotaGate();
			const resetAt = BASE_NOW + 3_600_000;
			const response = usagePayload(report("anthropic", "Claude 5h", 0.96, resetAt), {
				provider: "zai",
				limits: [
					{ label: "ZAI 1w", amount: { unit: "percent", usedFraction: 0.4 }, window: { id: "1w", label: "1w" } },
				],
			});
			const { opened, cleared } = gate.updateFromUsage(response, { holdPct: 95 }, BASE_NOW);
			expect(cleared).toEqual([]);
			expect(opened.map((entry) => entry.provider)).toEqual(["anthropic"]);

			expect(gate.checkModel("anthropic/claude-opus-5-5:high", BASE_NOW)).toBeDefined();
			expect(gate.checkModel("zai/glm-5.4", BASE_NOW)).toBeUndefined();
			expect(gate.checkModel("openai-codex/gpt-5", BASE_NOW)).toBeUndefined();
			expect(gate.checkModel("bare-model", BASE_NOW)).toBeUndefined();
		});

		test("restore seeds holds from a snapshot and drops expired causes", () => {
			const gate = new ProviderQuotaGate();
			gate.restore({ updatedAt: BASE_NOW - 60_000, held: savedHolds(BASE_NOW, true) }, BASE_NOW);
			expect(gate.hasHolds).toBe(true);
			expect(gate.checkModel("anthropic/claude-opus-5-5", BASE_NOW)?.provider).toBe("anthropic");
			expect(gate.checkModel("zai/glm-5.4", BASE_NOW)).toBeUndefined();
			expect(gate.snapshot(BASE_NOW).held.map((entry) => entry.provider)).toEqual(["anthropic"]);
			// Restoring again replaces stale holds instead of merging them.
			gate.restore({ updatedAt: BASE_NOW, held: [] }, BASE_NOW);
			expect(gate.hasHolds).toBe(false);
		});

		test("auto-releases on recovery, reset timestamp expiry even across poll failures, and 5h fallback", () => {
			const gate = new ProviderQuotaGate();
			const resetAt = BASE_NOW + 30 * 60_000;

			// 1. Recovery when a new usage report drops below threshold.
			gate.updateFromUsage(usagePayload(report("anthropic", "5h", 0.98, resetAt)), { holdPct: 95 }, BASE_NOW);
			const recovered = gate.updateFromUsage(
				usagePayload(report("anthropic", "5h", 0.2, resetAt)),
				{ holdPct: 95 },
				BASE_NOW + 60_000,
			);
			expect(recovered.cleared).toEqual(["anthropic"]);
			expect(gate.checkModel("anthropic/claude-opus-5-5", BASE_NOW + 60_000)).toBeUndefined();

			// 2. Poll failure never creates a hold (fail-open), and reset expiry still clears existing holds.
			gate.updateFromUsage(usagePayload(report("anthropic", "5h", 0.99, resetAt)), { holdPct: 95 }, BASE_NOW);
			expect(gate.notePollError("omp usage exited 1", BASE_NOW + 10_000)).toEqual([]);
			expect(gate.checkModel("anthropic/claude-opus-5-5", BASE_NOW + 10_000)).toBeDefined();
			expect(gate.notePollError("omp usage exited 1", resetAt)).toEqual(["anthropic"]);
			expect(gate.checkModel("anthropic/claude-opus-5-5", resetAt)).toBeUndefined();

			// 3. Fallback 5h release when resetsAt is omitted.
			gate.updateFromUsage(usagePayload(report("zai", "5h", 0.96)), { holdPct: 95 }, BASE_NOW);
			expect(gate.checkModel("zai/glm-5.4", BASE_NOW + FALLBACK_QUOTA_RELEASE_MS - 1)).toBeDefined();
			expect(gate.checkModel("zai/glm-5.4", BASE_NOW + FALLBACK_QUOTA_RELEASE_MS)).toBeUndefined();

			// 4. Filter by configured providers and ignore already-elapsed reset windows.
			const filtered = evaluateUsageResponse(
				usagePayload(report("anthropic", "5h", 0.99, BASE_NOW - 1), report("zai", "1w", 0.99)),
				{ holdPct: 95, providers: ["anthropic"] },
				BASE_NOW,
			);
			expect(filtered.size).toBe(0);
		});

		test("tracks, snapshots, restores, clears, and formats resetCredits without blocking or losing old snapshots", () => {
			const expiry = BASE_NOW + 2 * 86_400_000;
			const resetAt = BASE_NOW + 3_600_000;
			const gate = new ProviderQuotaGate();
			const withCredits: UsageReport = {
				...report("anthropic", "5h", 0.98, resetAt),
				resetCredits: { availableCount: 2, redeemableCount: 1, soonestExpiryAt: expiry },
			};
			const { opened } = gate.updateFromUsage(usagePayload(withCredits), { holdPct: 95 }, BASE_NOW);
			expect(opened[0]?.resetCredits).toEqual({ availableCount: 2, redeemableCount: 1, soonestExpiryAt: expiry });

			const snap = gate.snapshot(BASE_NOW, "hold");
			expect(snap.resetCredits).toEqual({
				anthropic: { availableCount: 2, redeemableCount: 1, soonestExpiryAt: expiry },
			});
			expect(snap.held[0]?.resetCredits).toEqual({ availableCount: 2, redeemableCount: 1, soonestExpiryAt: expiry });

			const restored = new ProviderQuotaGate();
			restored.restore(snap, BASE_NOW);
			const hold = restored.checkModel("anthropic/claude-opus-5-5", BASE_NOW);
			expect(hold?.resetCredits).toEqual({ availableCount: 2, redeemableCount: 1, soonestExpiryAt: expiry });
			expect(formatHoldRefusal(hold as ProviderHold, "Asia/Seoul")).toContain("저장된 리셋 1/2개 사용 가능");
			expect(formatHoldRefusal(hold as ProviderHold, "Asia/Seoul")).toContain("만료");

			expect(
				formatHoldRefusal(
					{
						provider: "anthropic",
						causes: [{ provider: "anthropic", label: "5시간", usedPct: 98, releaseAt: resetAt }],
						resetCredits: { availableCount: 2, redeemableCount: 0 },
					},
					"Asia/Seoul",
				),
			).toContain("저장된 리셋 2개(현재 사용 불가)");
			expect(
				formatHoldRefusal(
					{
						provider: "anthropic",
						causes: [{ provider: "anthropic", label: "5시간", usedPct: 98, releaseAt: resetAt }],
					},
					"Asia/Seoul",
				),
			).not.toContain("저장된 리셋");

			// A later report without resetCredits clears the cached inventory.
			restored.updateFromUsage(
				usagePayload(report("anthropic", "5h", 0.98, resetAt)),
				{ holdPct: 95 },
				BASE_NOW + 1000,
			);
			expect(restored.snapshot(BASE_NOW + 1000).resetCredits).toBeUndefined();
			expect(restored.checkModel("anthropic/claude-opus-5-5", BASE_NOW + 1000)?.resetCredits).toBeUndefined();
		});

		test("supports provider-specific and wildcard manual lifts with expiry and clear", () => {
			const gate = new ProviderQuotaGate();
			gate.updateFromUsage(
				usagePayload(report("anthropic", "5h", 0.98), report("zai", "5h", 0.98)),
				{ holdPct: 95 },
				BASE_NOW,
			);

			writeQuotaLift(home.dir, { provider: "anthropic", untilMs: BASE_NOW + 60_000, now: BASE_NOW });
			let lifts = readQuotaLifts(home.dir, BASE_NOW);
			expect(gate.checkModel("anthropic/claude-opus-5-5", BASE_NOW, lifts)).toBeUndefined();
			expect(gate.checkModel("zai/glm-5.4", BASE_NOW, lifts)).toBeDefined();

			// Expired lift is ignored.
			lifts = readQuotaLifts(home.dir, BASE_NOW + 60_000);
			expect(gate.checkModel("anthropic/claude-opus-5-5", BASE_NOW + 60_000, lifts)).toBeDefined();

			// Wildcard lift overrides every provider until cleared.
			writeQuotaLift(home.dir, { provider: "*", untilMs: BASE_NOW + 120_000, now: BASE_NOW });
			lifts = readQuotaLifts(home.dir, BASE_NOW + 10_000);
			expect(gate.checkModel("zai/glm-5.4", BASE_NOW + 10_000, lifts)).toBeUndefined();
			expect(clearQuotaLift(home.dir, "*")).toBe(1);
			lifts = readQuotaLifts(home.dir, BASE_NOW + 10_000);
			expect(gate.checkModel("zai/glm-5.4", BASE_NOW + 10_000, lifts)).toBeDefined();
		});

		test("clearing all lifts counts only the lifts in the file, never a phantom one", () => {
			// No file at all: nothing cleared.
			expect(clearQuotaLift(home.dir)).toBe(0);
			// A file that exists but holds no lifts (empty or torn): still 0, and the file goes away.
			writeFileSync(join(home.dir, "quota-lift.json"), JSON.stringify({ lifts: {} }));
			expect(clearQuotaLift(home.dir)).toBe(0);
			expect(existsSync(join(home.dir, "quota-lift.json"))).toBe(false);
			writeFileSync(join(home.dir, "quota-lift.json"), "not json{");
			expect(clearQuotaLift(home.dir)).toBe(0);
			// Two real lifts: both counted.
			writeQuotaLift(home.dir, { provider: "anthropic", untilMs: BASE_NOW + 60_000, now: BASE_NOW });
			writeQuotaLift(home.dir, { provider: "zai", untilMs: BASE_NOW + 60_000, now: BASE_NOW });
			expect(clearQuotaLift(home.dir)).toBe(2);
		});

		test("a lift write waits out a held lift lock, then throws without touching the file", () => {
			writeQuotaLift(home.dir, { provider: "anthropic", untilMs: BASE_NOW + 60_000, now: BASE_NOW });
			const before = readFileSync(join(home.dir, "quota-lift.json"), "utf8");
			// A foreign process holds the lock right now (fresh mtime: not a stale leftover).
			writeFileSync(`${quotaLiftPath(home.dir)}.lock`, "foreign-process:1:token");
			const wait = virtualLockWait();
			expect(() =>
				writeQuotaLift(home.dir, { provider: "zai", untilMs: BASE_NOW + 60_000, now: BASE_NOW, lockWait: wait }),
			).toThrow(/locked by another process/);
			// The default bound (2 s) waited out in 10 ms tries, on a virtual clock.
			expect(wait.waited).toBe(2_000);
			expect(new Set(wait.pauses)).toEqual(new Set([10]));
			expect(readFileSync(join(home.dir, "quota-lift.json"), "utf8")).toBe(before);
			expect(readQuotaLifts(home.dir, BASE_NOW).has("zai")).toBe(false);
		});

		test("a lift clear waits out a held lift lock, then throws without touching the file", () => {
			writeQuotaLift(home.dir, { provider: "anthropic", untilMs: BASE_NOW + 60_000, now: BASE_NOW });
			const before = readFileSync(join(home.dir, "quota-lift.json"), "utf8");
			writeFileSync(`${quotaLiftPath(home.dir)}.lock`, "foreign-process:1:token");
			const wait = virtualLockWait();
			expect(() => clearQuotaLift(home.dir, "anthropic", wait)).toThrow(/locked by another process/);
			expect(wait.waited).toBe(2_000);
			expect(new Set(wait.pauses)).toEqual(new Set([10]));
			expect(readFileSync(join(home.dir, "quota-lift.json"), "utf8")).toBe(before);
			expect(readQuotaLifts(home.dir, BASE_NOW).has("anthropic")).toBe(true);
		});

		test("a stale lift lock is stolen: a write succeeds and removes the leftover lock", () => {
			writeQuotaLift(home.dir, { provider: "anthropic", untilMs: BASE_NOW + 60_000, now: BASE_NOW });
			const lockPath = `${quotaLiftPath(home.dir)}.lock`;
			writeFileSync(lockPath, "crashed-process:1:token");
			const old = new Date(Date.now() - 60_000);
			utimesSync(lockPath, old, old);
			writeQuotaLift(home.dir, { provider: "zai", untilMs: BASE_NOW + 60_000, now: BASE_NOW });
			expect(readQuotaLifts(home.dir, BASE_NOW).has("zai")).toBe(true);
			expect(existsSync(lockPath)).toBe(false);
		});

		test("a lift cleared while another process holds the lock stays cleared (two processes)", async () => {
			writeQuotaLift(home.dir, { provider: "anthropic", untilMs: BASE_NOW + 3_600_000, now: BASE_NOW });
			const raceDir = trackedTempDir(tempDirs, "jabbu-lift-race-");
			const src = join(import.meta.dir, "..", "src");
			// The daemon side: reads the lifts under the lock, works 200ms, then writes back its stale copy
			// plus its own lift — the exact interleaving that used to resurrect a cleared lift.
			const daemonScript = join(raceDir, "daemon-sim.ts");
			writeFileSync(
				daemonScript,
				[
					`import { readQuotaLifts, quotaLiftPath } from "${src}/ops/quota-gate.ts";`,
					`import { withFileLock } from "${src}/ops/file-lock.ts";`,
					`import { writeFileAtomic, PRIVATE_DURABLE } from "${src}/atomic-write.ts";`,
					`import { writeFileSync } from "node:fs";`,
					`import { join } from "node:path";`,
					`const [homeDir, raceDir, nowRaw] = process.argv.slice(2);`,
					`const now = Number(nowRaw);`,
					`withFileLock(\`\${quotaLiftPath(homeDir)}.lock\`, () => {`,
					`  writeFileSync(join(raceDir, "ready"), "ready");`,
					`  const lifts = readQuotaLifts(homeDir, now);`,
					`  Bun.sleepSync(200);`,
					`  lifts.set("zai", { provider: "zai", untilMs: now + 60_000, setAt: now });`,
					`  writeFileAtomic(quotaLiftPath(homeDir), \`\${JSON.stringify({ lifts: Object.fromEntries(lifts) }, null, "\\t")}\\n\`, PRIVATE_DURABLE);`,
					`});`,
					``,
				].join("\n"),
			);
			// The CLI side: waits until the daemon holds the lock, then clears the anthropic lift.
			const cliScript = join(raceDir, "cli-sim.ts");
			writeFileSync(
				cliScript,
				[
					`import { clearQuotaLift } from "${src}/ops/quota-gate.ts";`,
					`import { existsSync } from "node:fs";`,
					`import { join } from "node:path";`,
					`const [homeDir, raceDir] = process.argv.slice(2);`,
					`const ready = join(raceDir, "ready");`,
					`const startedAt = Date.now();`,
					`while (!existsSync(ready)) {`,
					`  if (Date.now() - startedAt > 5_000) throw new Error("daemon never became ready");`,
					`  Bun.sleepSync(5);`,
					`}`,
					`const cleared = clearQuotaLift(homeDir, "anthropic");`,
					`if (cleared !== 1) throw new Error(\`expected to clear 1 lift, cleared \${cleared}\`);`,
					``,
				].join("\n"),
			);
			const daemon = Bun.spawn([process.execPath, daemonScript, home.dir, raceDir, String(BASE_NOW)], {
				stdout: "pipe",
				stderr: "pipe",
			});
			const cli = Bun.spawn([process.execPath, cliScript, home.dir, raceDir], { stdout: "pipe", stderr: "pipe" });
			const [daemonCode, cliCode] = await Promise.all([daemon.exited, cli.exited]);
			if (daemonCode !== 0) throw new Error(`daemon sim failed: ${await new Response(daemon.stderr).text()}`);
			if (cliCode !== 0) throw new Error(`cli sim failed: ${await new Response(cli.stderr).text()}`);
			// The clear waited for the lock and applied to the fresh state: anthropic stays cleared, zai survives.
			expect([...readQuotaLifts(home.dir, BASE_NOW).keys()].sort()).toEqual(["zai"]);
		});

		test("keeps multi-account providers open while any account remains below holdPct", () => {
			const gate = new ProviderQuotaGate();
			const resetAt = BASE_NOW + 3_600_000;
			const partial = usagePayload(
				report("anthropic", "Claude 5h", 0.99, resetAt),
				report("anthropic", "Claude 5h", 0.2, resetAt),
			);
			const first = gate.updateFromUsage(partial, { holdPct: 95 }, BASE_NOW);
			expect(first.opened).toEqual([]);
			expect(gate.checkModel("anthropic/claude-opus-5-5:high", BASE_NOW)).toBeUndefined();

			const allExhausted = usagePayload(
				report("anthropic", "Claude 5h", 0.96, resetAt),
				report("anthropic", "Claude 5h", 0.98, resetAt),
			);
			const second = gate.updateFromUsage(allExhausted, { holdPct: 95 }, BASE_NOW + 60_000);
			expect(second.opened.map((entry) => entry.provider)).toEqual(["anthropic"]);
			expect(gate.checkModel("anthropic/claude-opus-5-5:high", BASE_NOW + 60_000)).toBeDefined();
		});

		test("an empty-limits report does not clear a hold; a report with limits does", () => {
			const gate = new ProviderQuotaGate();
			const resetAt = BASE_NOW + 3_600_000;
			const exhausted = usagePayload(report("anthropic", "Claude 5h", 0.98, resetAt));
			expect(gate.updateFromUsage(exhausted, { holdPct: 95 }, BASE_NOW).opened).toHaveLength(1);
			expect(gate.checkModel("anthropic/claude-opus-5-5:high", BASE_NOW)).toBeDefined();

			// A report with no limits is an absence of data, not evidence of headroom: the hold stays.
			const noLimits = usagePayload({ provider: "anthropic", limits: [] });
			const kept = gate.updateFromUsage(noLimits, { holdPct: 95 }, BASE_NOW + 60_000);
			expect(kept.opened).toEqual([]);
			expect(kept.cleared).toEqual([]);
			expect(gate.checkModel("anthropic/claude-opus-5-5:high", BASE_NOW + 60_000)).toBeDefined();

			// A report carrying a healthy limit clears it.
			const healthy = usagePayload(report("anthropic", "Claude 5h", 0.2, resetAt));
			const cleared = gate.updateFromUsage(healthy, { holdPct: 95 }, BASE_NOW + 120_000);
			expect(cleared.cleared).toEqual(["anthropic"]);
			expect(gate.checkModel("anthropic/claude-opus-5-5:high", BASE_NOW + 120_000)).toBeUndefined();
		});
	});

	describe("config validation and live reload", () => {
		test("validates quotaGate fields and registers quotaGate as a LIVE_FIELD", () => {
			expect(LIVE_FIELDS).toContain("quotaGate");
			expect(loadConfig(home.dir).quotaGate).toBeUndefined();

			writeHomeConfig({
				quotaGate: { holdPct: 90, pollMinutes: 3, providers: ["Anthropic", "zai", "anthropic"], mode: "warn" },
			});
			expect(loadConfig(home.dir).quotaGate).toEqual({
				holdPct: 90,
				pollMinutes: 3,
				providers: ["anthropic", "zai"],
				mode: "warn",
			});

			writeHomeConfig({ quotaGate: { mode: "hold" } });
			expect(loadConfig(home.dir).quotaGate).toEqual({ mode: "hold" });

			for (const [field, bad] of [
				["quotaGate", 95],
				["quotaGate.extra", { holdPct: 95, extra: 1 }],
				["quotaGate.holdPct", { holdPct: 0 }],
				["quotaGate.holdPct", { holdPct: 101 }],
				["quotaGate.pollMinutes", { pollMinutes: 0 }],
				["quotaGate.pollMinutes", { pollMinutes: 61 }],
				["quotaGate.providers", { providers: [] }],
				["quotaGate.providers", { providers: ["-bad"] }],
				["quotaGate.mode", { mode: "invalid" }],
			] as const) {
				writeHomeConfig({ quotaGate: bad });
				let caught: unknown;
				try {
					loadConfig(home.dir);
				} catch (error) {
					caught = error;
				}
				expect(caught).toBeInstanceOf(ConfigError);
				expect((caught as ConfigError).code).toBe("config_invalid");
				expect((caught as ConfigError).message).toContain(`field=${field}`);
			}
		});
	});

	describe("LaneManager integration", () => {
		test("LaneManager refuses held provider starts, allows other providers, force, and reuseOpen", async () => {
			const repo = makeRepo(repos);
			const now = BASE_NOW;
			const clock = { now: () => now };
			const store = openBotStore(join(home.dir, "jabbu.db"), clock);
			const transport = new WaitingDiscordTransport();
			transport.setChannel({ id: CHANNEL, type: 0, guildId: "400000000000000001" });
			const sessions = new FakeSessionStore();
			const sessionsRoot = join(home.dir, "sessions");
			const log = createLogger({ sink: () => {}, clock, redact });
			let held = false;

			let manager!: LaneManager;
			const router = new OriginRouter({
				timezone: "Asia/Seoul",
				store,
				clock,
				log,
				sessionsRoot,
				statusProvider: () => "",
				driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ sessionDir, store: sessions, holdTurns: true }),
			});
			manager = new LaneManager({
				timezone: "Asia/Seoul",
				store,
				channels: registryOf(new DiscordChannel(transport, { ownerUserId: OWNER })),
				clock,
				log,
				sessionsRoot,
				route: (record) => router.route(record),
				stopWhenIdle: (origin) => router.mailbox(origin).stopWhenIdle(),
				pauseTurn: (origin) => router.mailbox(origin).pauseTurn(),
				resumePending: (origin) => router.mailbox(origin).resumePending(),
				sessionDirFor: (origin) => sessionDirFor(sessionsRoot, origin, 1),
				session: router.sessionOps(),
				hostLoad: IDLE_HOST_LOAD,
				statfs: ROOMY_STATFS,
				laneModels: () => ({
					high: "anthropic/claude-opus-5-5:high",
					middle: "anthropic/claude-opus-5-5",
					low: "zai/glm-5.4",
				}),
				quotaRefusal: (model) =>
					held && providerOfModel(model) === "anthropic"
						? "프로바이더 쿼터 보류(anthropic: 5시간 96% 사용)"
						: undefined,
				// The harness models an owner-confirmed force: the forced start passes its card.
				requestApproval: async () => "approved",
			});

			const work = {
				title: "existing work",
				cwd: repo,
				channel: CHANNEL,
				parentOrigin: "discord/ch/300000000000000001",
				risk: "L3",
			} as const;
			try {
				// Open a lane before hold, then verify reuseOpen still returns it after hold activates.
				const existing = await manager.start(work);
				held = true;

				const reused = await manager.start({ ...work, reuseOpen: true });
				expect(reused.reused).toBe(true);
				expect(reused.name).toBe(existing.name);

				const refused = await manager
					.start({ title: "blocked high lane", cwd: repo, channel: CHANNEL, risk: "L3" })
					.catch((error: unknown) => error);
				expect(refused).toBeInstanceOf(LaneInputError);
				expect((refused as Error).message).toContain("프로바이더 쿼터 보류(anthropic:");

				const otherProvider = await manager.start({
					title: "allowed low lane",
					cwd: repo,
					channel: CHANNEL,
					risk: "L1",
				});
				expect(otherProvider.meta.workerModel).toBe("zai/glm-5.4");

				// L2's default (middle) provider is held: the default tier moves to the free one, and says why.
				const fellBack = await manager.start({ title: "fallback tier lane", cwd: repo, channel: CHANNEL, risk: "L2" });
				expect(fellBack.meta.workerModel).toBe("zai/glm-5.4");
				expect(fellBack.meta.tier).toBe("low");
				expect(fellBack.meta.tierReason).toContain("(middle → low, 공급자 소진 우회)");
				expect(fellBack.startNote).toContain("middle 티어 모델의 공급자가 소진되어 low 티어로 시작합니다");

				const forced = await manager.start({ ...work, title: "forced high lane", force: true });
				expect(forced.meta.workerModel).toBe("anthropic/claude-opus-5-5:high");
			} finally {
				await manager.stop();
				store.close();
			}
		});
	});

	describe("DaemonQuotaGate and CLI quota command", () => {
		test("DaemonQuotaGate polls usage, respects manual lifts, and clears when live config removes quotaGate", async () => {
			let now = BASE_NOW;
			const logs: string[] = [];
			let currentConfig: JabbuConfig = { ...home.config, quotaGate: { holdPct: 95, pollMinutes: 5 } };
			let usedFraction = 0.97;
			const daemonQuota = daemonQuotaOf(
				() => currentConfig,
				() => now,
				usageRunner(() => usagePayload(report("anthropic", "Claude 5h", usedFraction, now + 3_600_000))),
				logs,
			);
			await daemonQuota.pollNow();

			expect(daemonQuota.refusalFor("anthropic/claude-opus-5-5")).toContain("프로바이더 쿼터 보류(anthropic:");
			expect(daemonQuota.refusalFor("zai/glm-5.4")).toBeUndefined();
			expect(logs.some((line) => line.includes("quota_gate_opened"))).toBe(true);
			expect(readQuotaGateSnapshot(home.dir, now).held.map((entry) => entry.provider)).toEqual(["anthropic"]);

			// Manual lift hides refusal after cache window.
			writeQuotaLift(home.dir, { provider: "anthropic", untilMs: now + 600_000, now });
			now += 3_000;
			expect(daemonQuota.refusalFor("anthropic/claude-opus-5-5")).toBeUndefined();

			// Removing lift re-exposes hold, then lower usage clears it.
			clearQuotaLift(home.dir, "anthropic");
			now += 3_000;
			expect(daemonQuota.refusalFor("anthropic/claude-opus-5-5")).toContain("프로바이더 쿼터 보류");

			usedFraction = 0.35;
			await daemonQuota.pollNow();
			expect(daemonQuota.refusalFor("anthropic/claude-opus-5-5")).toBeUndefined();
			expect(logs.some((line) => line.includes("quota_gate_cleared"))).toBe(true);

			// Re-hold then disable via live reload: maybePoll clears holds immediately.
			usedFraction = 0.99;
			await daemonQuota.pollNow();
			expect(daemonQuota.refusalFor("anthropic/claude-opus-5-5")).toBeDefined();
			currentConfig = { ...home.config };
			daemonQuota.maybePoll();
			expect(daemonQuota.refusalFor("anthropic/claude-opus-5-5")).toBeUndefined();
			expect(readQuotaGateSnapshot(home.dir, now).held).toEqual([]);
		});

		test("a quota-hold thread notice whose post fails is retried on the next quota error for the same hold", async () => {
			const now = BASE_NOW;
			const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => now });
			try {
				const originKey = "discord/dm/200000000000000001";
				store.ensureOrigin(originKey, "sess/e1");
				store.recordInbound({ originKey, platformMessageId: "m1", textRef: "job", threadRef: `${CHANNEL}:-` });
				const posts: string[] = [];
				let fails = 1;
				const adapter = {
					platform: "discord",
					postNotice: async (): Promise<boolean> => {
						if (fails > 0) {
							fails--;
							return false;
						}
						posts.push("held");
						return true;
					},
				};
				const daemonQuota = daemonQuotaOf(
					() => home.config,
					() => now,
					undefined,
					[],
					{
						store,
						adapters: new Map([["discord", adapter]]),
					},
				);
				const info = {
					originKey,
					threadRef: `${CHANNEL}:-`,
					model: "anthropic/claude-opus-5-5",
					reason: "[1310][Weekly/Monthly Limit Exhausted]",
				};
				// The notice is fire-and-forget behind a promise: let each attempt settle before the next error.
				const settle = async () => {
					for (let i = 0; i < 20; i++) await Promise.resolve();
				};
				daemonQuota.noteQuotaError(info);
				await settle();
				expect(posts).toHaveLength(0); // the first post failed: the notice is not consumed
				daemonQuota.noteQuotaError(info);
				await settle();
				expect(posts).toHaveLength(1); // the next error for the same hold retries it
				daemonQuota.noteQuotaError(info);
				await settle();
				expect(posts).toHaveLength(1); // told once: no duplicate
			} finally {
				store.close();
			}
		});

		test("DaemonQuotaGate.maybePoll re-polls immediately when quotaGate config changes before pollMinutes", async () => {
			const now = BASE_NOW;
			let currentConfig: JabbuConfig = { ...home.config, quotaGate: { holdPct: 95, pollMinutes: 10 } };
			const ctx = quotaCtx(
				() => currentConfig,
				() => now,
			);

			let calls = 0;
			let resolveNext: (() => void) | undefined;
			const waitNextPoll = (): Promise<void> =>
				new Promise((resolve) => {
					resolveNext = resolve;
				});

			const runner: ProcessRunner = async () => {
				calls += 1;
				resolveNext?.();
				resolveNext = undefined;
				return { code: 0, timedOut: false, stdout: JSON.stringify(usagePayload(report("anthropic", "5h", 0.92))) };
			};

			const daemonQuota = new DaemonQuotaGate(ctx, runner);
			const p1 = waitNextPoll();
			daemonQuota.maybePoll();
			await p1;
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(calls).toBe(1);
			expect(daemonQuota.refusalFor("anthropic/claude-opus-5-5")).toBeUndefined();

			// Same pollMinutes window, same config: maybePoll does not trigger a second poll.
			daemonQuota.maybePoll();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(calls).toBe(1);

			// Live reload lowers holdPct: maybePoll triggers an immediate re-poll without waiting 10m.
			currentConfig = { ...home.config, quotaGate: { holdPct: 90, pollMinutes: 10 } };
			const p2 = waitNextPoll();
			daemonQuota.maybePoll();
			await p2;
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(calls).toBe(2);
			expect(daemonQuota.refusalFor("anthropic/claude-opus-5-5")).toContain("프로바이더 쿼터 보류(anthropic:");
		});

		test("quota CLI handles status --json, lift, clear, and invalid arguments", async () => {
			const tmp = trackedTempDir(tempDirs, "jabbu-quota-cli-");
			const liveNow = Date.now();
			writeFileSync(quotaGatePath(tmp), JSON.stringify({ updatedAt: liveNow, held: savedHolds(liveNow, false) }), {
				mode: 0o600,
			});

			expect(quotaCommand(["lift", "anthropic", "--minutes", "30"], tmp, () => liveNow)).toBe(0);
			expect(readQuotaLifts(tmp, liveNow).get("anthropic")?.untilMs).toBe(liveNow + 30 * 60_000);

			const statusRes = await runCliCapture(tmp, ["quota", "status", "--json"]);
			expect(statusRes.code).toBe(0);
			const parsed = JSON.parse(statusRes.stdout) as {
				held: Array<{ provider: string }>;
				lifts: Array<{ provider: string }>;
			};
			expect(parsed.held.map((entry) => entry.provider)).toEqual(["anthropic"]);
			expect(parsed.lifts.some((lift) => lift.provider === "anthropic")).toBe(true);

			const expiry = liveNow + 86_400_000;
			writeFileSync(
				quotaGatePath(tmp),
				JSON.stringify({
					updatedAt: liveNow,
					held: savedHolds(liveNow, false),
					resetCredits: { anthropic: { availableCount: 2, redeemableCount: 1, soonestExpiryAt: expiry } },
				}),
				{ mode: 0o600 },
			);
			const textRes = await runCliCapture(tmp, ["quota", "status"]);
			expect(textRes.code).toBe(0);
			expect(textRes.stdout).toContain(
				`reset_credits provider=anthropic available=2 redeemable=1 soonest_expiry=${new Date(expiry).toISOString()}\n`,
			);
			const jsonRes = await runCliCapture(tmp, ["quota", "status", "--json"]);
			expect(jsonRes.code).toBe(0);
			expect(JSON.parse(jsonRes.stdout).resetCredits).toEqual({
				anthropic: { availableCount: 2, redeemableCount: 1, soonestExpiryAt: expiry },
			});

			const clearRes = await runCliCapture(tmp, ["quota", "clear", "anthropic"]);
			expect(clearRes.code).toBe(0);
			expect(clearRes.stdout).toContain("quota_cleared provider=anthropic count=1");
			expect(readQuotaLifts(tmp, liveNow).size).toBe(0);

			const badVerb = await runCliCapture(tmp, ["quota", "unknown"]);
			expect(badVerb.code).toBe(2);

			const badMinutes = await runCliCapture(tmp, ["quota", "lift", "anthropic", "--minutes", "0"]);
			expect(badMinutes.code).toBe(2);
		});

		test("quota lift also unblocks the accounts of an agy bot, read by a pool that is already open", async () => {
			const liveNow = Date.now();
			const configPath = join(home.dir, "config.json");
			const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
			writeFileSync(
				configPath,
				JSON.stringify({ ...config, agent: "agy", agyAccounts: { dir: join(home.dir, "agy") } }),
			);
			const statePath = join(home.dir, "agy-quota-state.json");
			const daemonPool = new AgyAccountPool({ config: () => undefined, statePath, now: () => liveNow });
			for (const name of ["Acct1", "acct2", "acct3"]) daemonPool.markExhausted(name, liveNow + 3_600_000);

			const one = await runCliCapture(home.dir, ["quota", "lift", "Acct1"]);
			expect(one.code).toBe(0);
			expect(one.stdout).toContain("agy_unblocked accounts=Acct1\n");
			expect(["Acct1", "acct2", "acct3"].map((name) => daemonPool.isBlocked(name))).toEqual([false, true, true]);

			const all = await runCliCapture(home.dir, ["quota", "lift"]);
			expect(all.stdout).toContain("agy_unblocked accounts=acct2,acct3\n");
			expect(["acct2", "acct3"].map((name) => daemonPool.isBlocked(name))).toEqual([false, false]);
			expect((await runCliCapture(home.dir, ["quota", "lift"])).stdout).toContain("agy_unblocked accounts=none\n");
		});

		test("quota status lists runtime holds restored from the store cursor", async () => {
			const tmp = trackedTempDir(tempDirs, "jabbu-quota-runtime-");
			const liveNow = Date.now();
			const tracker = new QuotaRecoveryTracker();
			tracker.recordQuotaError({
				provider: "anthropic",
				originKey: "discord/dm/1",
				reason: "429",
				resetAt: liveNow + 3_600_000,
				now: liveNow,
			});
			// A hold whose safety window already elapsed is not blocking anymore, so status omits it.
			tracker.recordQuotaError({
				provider: "zai",
				originKey: "discord/dm/2",
				reason: "429",
				now: liveNow - 6 * 3_600_000,
			});
			const db = new Database(join(tmp, "jabbu.db"));
			db.exec(
				"CREATE TABLE slack_cursors (cursor_key TEXT PRIMARY KEY, last_ts TEXT NOT NULL, updated_at INTEGER NOT NULL)",
			);
			db.query("INSERT INTO slack_cursors (cursor_key, last_ts, updated_at) VALUES (?, ?, ?)").run(
				QUOTA_RECOVERY_CURSOR,
				tracker.serialize(),
				liveNow,
			);
			db.close();

			const statusJson = await runCliCapture(tmp, ["quota", "status", "--json"]);
			expect(statusJson.code).toBe(0);
			const parsed = JSON.parse(statusJson.stdout) as {
				runtimeHolds: Array<{ provider: string; origins: string[]; resetAt?: number }>;
			};
			expect(parsed.runtimeHolds.map((hold) => hold.provider)).toEqual(["anthropic"]);
			expect(parsed.runtimeHolds[0]?.origins).toEqual(["discord/dm/1"]);
			expect(parsed.runtimeHolds[0]?.resetAt).toBe(liveNow + 3_600_000);

			const statusPlain = await runCliCapture(tmp, ["quota", "status"]);
			expect(statusPlain.code).toBe(0);
			expect(statusPlain.stdout).toContain("runtime_held=1");
			expect(statusPlain.stdout).toContain("runtime_hold provider=anthropic origins=1");
		});

		test("DaemonQuotaGate restores provider holds from the saved snapshot before the first poll", async () => {
			const now = BASE_NOW;
			const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => now });
			try {
				// Snapshot persisted by the previous run: anthropic still held, zai already expired.
				const snapshot = { updatedAt: now - 60_000, held: savedHolds(now, true) };
				writeFileSync(quotaGatePath(home.dir), JSON.stringify(snapshot), { mode: 0o600 });
				const currentConfig: JabbuConfig = { ...home.config, quotaGate: { holdPct: 95, pollMinutes: 60 } };
				let polls = 0;
				const runner: ProcessRunner = async () => {
					polls += 1;
					throw new Error("must not poll yet");
				};
				const daemonQuota = daemonQuotaOf(
					() => currentConfig,
					() => now,
					runner,
					[],
					{ store },
				);
				// No poll has run: the refusal comes from the restored snapshot alone.
				expect(daemonQuota.refusalFor("anthropic/claude-opus-5-5")).toContain("프로바이더 쿼터 보류(anthropic:");
				expect(daemonQuota.refusalFor("zai/glm-5.4")).toBeUndefined();
				expect(polls).toBe(0);
			} finally {
				store.close();
			}
		});

		test("DaemonQuotaGate fails closed on a corrupt quota snapshot until lifted or refreshed", async () => {
			const now = BASE_NOW;
			const store = openBotStore(join(home.dir, "jabbu.db"), { now: () => now });
			try {
				writeFileSync(quotaGatePath(home.dir), "{not json", { mode: 0o600 });
				const currentConfig: JabbuConfig = { ...home.config, quotaGate: { holdPct: 95, pollMinutes: 60 } };
				const daemonQuota = daemonQuotaOf(
					() => currentConfig,
					() => now,
					usageRunner(() => usagePayload(report("anthropic", "Claude 5h", 0.2, now + 3_600_000))),
					[],
					{ store },
				);
				expect(daemonQuota.refusalFor("anthropic/claude-opus-5-5")).toContain("상태 파일 손상");
				await daemonQuota.pollNow();
				expect(daemonQuota.refusalFor("anthropic/claude-opus-5-5")).toBeUndefined();
			} finally {
				store.close();
			}
		});

		test("quotaGate mode=warn records snapshot and logs without blocking starts, and switches live to hold", async () => {
			const now = BASE_NOW;
			const logs: string[] = [];
			let currentConfig: JabbuConfig = { ...home.config, quotaGate: { holdPct: 95, pollMinutes: 5, mode: "warn" } };
			const daemonQuota = daemonQuotaOf(
				() => currentConfig,
				() => now,
				usageRunner(() => usagePayload(report("anthropic", "Claude 5h", 0.98, now + 3_600_000))),
				logs,
			);
			await daemonQuota.pollNow();

			expect(daemonQuota.refusalFor("anthropic/claude-opus-5-5")).toBeUndefined();
			expect(logs.some((line) => line.includes("quota_gate_opened") && line.includes("mode=warn"))).toBe(true);
			const snap = readQuotaGateSnapshot(home.dir, now);
			expect(snap.mode).toBe("warn");
			expect(snap.held.map((entry) => entry.provider)).toEqual(["anthropic"]);

			const statusJson = await runCliCapture(home.dir, ["quota", "status", "--json"]);
			expect(statusJson.code).toBe(0);
			expect((JSON.parse(statusJson.stdout) as { mode?: string }).mode).toBe("warn");

			const statusPlain = await runCliCapture(home.dir, ["quota", "status"]);
			expect(statusPlain.code).toBe(0);
			expect(statusPlain.stdout).toContain("mode=warn");

			currentConfig = { ...home.config, quotaGate: { holdPct: 95, pollMinutes: 5, mode: "hold" } };
			expect(daemonQuota.refusalFor("anthropic/claude-opus-5-5")).toContain("프로바이더 쿼터 보류(anthropic:");
		});

		/** `quota status` at `now`, as printed. */
		function quotaStatusAt(now: number): string {
			const printed: string[] = [];
			const write = spyOn(process.stdout, "write").mockImplementation((chunk) => {
				printed.push(String(chunk));
				return true;
			});
			try {
				quotaCommand(["status"], home.dir, () => now);
			} finally {
				write.mockRestore();
			}
			return printed.join("");
		}

		const HOUR = 3_600_000;
		test.each([
			["61 minutes old", BASE_NOW - 61 * 60_000, 61],
			["61 minutes 59 seconds old: whole minutes only", BASE_NOW - 61 * 60_000 - 59_000, 61],
			["exactly 60 minutes old", BASE_NOW - HOUR, undefined],
			["from the future (the clock went back)", BASE_NOW + 2 * HOUR, undefined],
			["never read", null, undefined],
		])("limits %s: the refusal and quota status say so only past an hour", (_name, updatedAt, stale) => {
			const snapshot = { updatedAt, held: savedHolds(BASE_NOW, false) };
			writeFileSync(quotaGatePath(home.dir), JSON.stringify(snapshot), { mode: 0o600 });
			const config: JabbuConfig = { ...home.config, quotaGate: { holdPct: 95, pollMinutes: 60 } };
			const refusal = daemonQuotaOf(
				() => config,
				() => BASE_NOW,
			).refusalFor("anthropic/claude-opus-5-5");
			const plain = formatHoldRefusal(snapshot.held[0] as ProviderHold, config.timezone);
			expect(refusal).toBe(stale === undefined ? plain : `${plain} · ⚠️ 한도 정보 ${stale}분 전 것`);

			const updated = updatedAt === null ? "never" : new Date(updatedAt).toISOString();
			const head = `quota_status held=1 runtime_held=0 lifts=0 updated=${updated}`;
			expect(quotaStatusAt(BASE_NOW).split("\n")[0]).toBe(stale === undefined ? head : `${head} stale_min=${stale}`);
		});

		test("a warn-mode home whose polls fail shows the age of its limits after the error", () => {
			const snapshot = { updatedAt: BASE_NOW - 61 * 60_000, mode: "warn", lastError: "omp usage failed", held: [] };
			writeFileSync(quotaGatePath(home.dir), JSON.stringify(snapshot), { mode: 0o600 });
			expect(quotaStatusAt(BASE_NOW)).toEndWith(' mode=warn last_error="omp usage failed" stale_min=61\n');
		});
	});
});

const H = 3_600_000;
const WEEK = 168 * H;
/** 2026-12-15 06:00 KST: the fixed absolute reset the observed Claude 7-day window had. */
const RESET = Date.parse("2026-12-14T21:00:00Z");
const START = RESET - WEEK;

describe("runsOutInMs", () => {
	test("5h window, 3h elapsed at 70%: 3h × 30/70", () => {
		expect(runsOutInMs(70, 5 * H, 2 * H)).toBeCloseTo((3 * H * 30) / 70);
	});
	test("the reset comes first, or equal: no estimate", () => {
		expect(runsOutInMs(50, 5 * H, 1 * H)).toBeUndefined();
		expect(runsOutInMs(50, 4 * H, 2 * H)).toBeUndefined(); // exactly equal: no warning
	});
	test("a fifth of the window is too early, a quarter is enough", () => {
		expect(runsOutInMs(90, 5 * H, 4 * H)).toBeUndefined();
		expect(runsOutInMs(90, 4 * H, 3 * H)).toBeCloseTo((H * 10) / 90);
	});
	test("out-of-range and non-finite inputs", () => {
		expect(runsOutInMs(0, 5 * H, 2 * H)).toBeUndefined();
		expect(runsOutInMs(100, 5 * H, 2 * H)).toBeUndefined();
		expect(runsOutInMs(130, 5 * H, 2 * H)).toBeUndefined();
		expect(runsOutInMs(70, 5 * H, 0)).toBeUndefined();
		expect(runsOutInMs(70, 5 * H, -H)).toBeUndefined();
		expect(runsOutInMs(70, 5 * H, 6 * H)).toBeUndefined(); // negative elapsed
		expect(runsOutInMs(70, 0, 2 * H)).toBeUndefined();
		expect(runsOutInMs(Number.NaN, 5 * H, 2 * H)).toBeUndefined();
		expect(runsOutInMs(70, Number.POSITIVE_INFINITY, 2 * H)).toBeUndefined();
		expect(runsOutInMs(70, 5 * H, Number.NaN)).toBeUndefined();
	});
});

describe("isNewWindow", () => {
	test("missing or broken memory is a new window", () => {
		expect(isNewWindow(undefined, RESET, WEEK)).toBe(true);
		expect(isNewWindow("x", RESET, WEEK)).toBe(true);
		expect(isNewWindow([], RESET, WEEK)).toBe(true);
		expect(isNewWindow(["x", null], RESET, WEEK)).toBe(true);
	});
	test("a minute of jitter is the same window; half a window or more is a new one", () => {
		expect(isNewWindow([RESET + 60_000], RESET, WEEK)).toBe(false);
		expect(isNewWindow([RESET + WEEK / 2], RESET, WEEK)).toBe(true);
		expect(isNewWindow([RESET - WEEK], RESET, WEEK)).toBe(true);
		expect(isNewWindow([RESET - WEEK, RESET], RESET, WEEK)).toBe(false);
	});
});

/** One report of `provider` with one limit whose window ends at `resetsAt` and lasts `durationMs`. */
function usage(
	entries: Array<{
		provider?: string;
		label?: string;
		pct: number;
		resetsAt?: number | null;
		durationMs?: number | null;
		id?: string;
	}>,
): UsageResponse {
	return {
		reports: entries.map((e) => ({
			provider: e.provider ?? "anthropic",
			limits: [
				{
					label: e.label ?? "Claude 7 Day",
					amount: { unit: "percent", usedFraction: e.pct / 100 },
					window: {
						id: e.id ?? "7d",
						label: "7 Day",
						...(e.resetsAt === null ? {} : { resetsAt: e.resetsAt ?? RESET }),
						...(e.durationMs === null ? {} : { durationMs: e.durationMs ?? WEEK }),
					},
				},
			],
		})),
	};
}

const NOW = START + 76 * H;
const opts = (patch: Partial<PaceOptions> = {}): PaceOptions => ({ now: NOW, holdPct: 95, first: false, ...patch });

describe("evaluatePace", () => {
	test("the observed Claude 7-day window warns", () => {
		const { warnings } = evaluatePace(usage([{ pct: 61 }]), {}, opts());
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.key).toBe("anthropic:7d:Claude 7 Day");
		expect(warnings[0]?.runsOutInMs).toBeCloseTo((76 * H * 39) / 61);
	});
	test("holdPct and above, unlisted providers, missing durationMs or resetsAt are skipped", () => {
		expect(evaluatePace(usage([{ pct: 95 }]), {}, opts()).warnings).toHaveLength(0);
		expect(evaluatePace(usage([{ pct: 61 }]), {}, opts({ providers: ["zai"] })).warnings).toHaveLength(0);
		expect(evaluatePace(usage([{ pct: 61 }]), {}, opts({ providers: ["Anthropic"] })).warnings).toHaveLength(1);
		expect(evaluatePace(usage([{ pct: 61, durationMs: null }]), {}, opts()).warnings).toHaveLength(0);
		expect(evaluatePace(usage([{ pct: 61, resetsAt: null }]), {}, opts()).warnings).toHaveLength(0);
	});
	test("the first poll warns nothing and remembers only windows already past the condition", () => {
		const response = usage([{ pct: 61 }, { provider: "zai", label: "Weekly", pct: 5 }]);
		const first = evaluatePace(response, {}, opts({ first: true }));
		expect(first.warnings).toHaveLength(0);
		expect(first.told).toEqual({ "anthropic:7d:Claude 7 Day": [RESET] });
		// the unremembered window warns once it speeds up
		const faster = usage([{ pct: 61 }, { provider: "zai", label: "Weekly", pct: 60 }]);
		const next = evaluatePace(faster, first.told, opts());
		expect(next.warnings.map((w) => w.key)).toEqual(["zai:7d:Weekly"]);
	});
	test("one warning per window, and a new window warns again", () => {
		const response = usage([{ pct: 61 }]);
		const one = evaluatePace(response, {}, opts());
		const told = withTold(one.told, one.warnings);
		expect(evaluatePace(response, told, opts({ now: NOW + 60_000 })).warnings).toHaveLength(0);
		const shifted = usage([{ pct: 61, resetsAt: RESET + 60_000 }]);
		const same = evaluatePace(shifted, told, opts());
		expect(same.warnings).toHaveLength(0);
		expect(same.told).toEqual(told); // the jitter is not stacked
		const nextReset = RESET + WEEK;
		const next = evaluatePace(
			usage([{ pct: 61, resetsAt: nextReset }]),
			told,
			opts({ now: nextReset - WEEK + 76 * H }),
		);
		expect(next.warnings).toHaveLength(1);
	});
	test("a key missing from one response stays until its remembered reset passes", () => {
		const told = { "anthropic:7d:Claude 7 Day": [RESET] };
		expect(evaluatePace(usage([]), told, opts()).told).toEqual(told);
		expect(evaluatePace(usage([]), told, opts({ now: RESET + 1 })).told).toEqual({});
	});
	test("two reports of one provider with different windows share a key and stay quiet when reordered", () => {
		const a = { pct: 61 };
		const b = { pct: 90, resetsAt: NOW + 20 * H, durationMs: 100 * H };
		const both = evaluatePace(usage([a, b]), {}, opts());
		expect(both.warnings).toHaveLength(2);
		const told = withTold(both.told, both.warnings);
		expect(Object.keys(told)).toEqual(["anthropic:7d:Claude 7 Day"]);
		expect(told["anthropic:7d:Claude 7 Day"]).toHaveLength(2);
		expect(evaluatePace(usage([b, a]), told, opts()).warnings).toHaveLength(0);
	});
	test("two limits that run out give two warnings", () => {
		const response = usage([{ pct: 61 }, { provider: "zai", label: "Weekly", pct: 70 }]);
		expect(evaluatePace(response, {}, opts()).warnings).toHaveLength(2);
	});
});

describe("parsePaceTold and formatPaceWarning", () => {
	test("absent or broken cursor text is the first poll", () => {
		expect(parsePaceTold(undefined)).toBeUndefined();
		expect(parsePaceTold("{broken")).toBeUndefined();
		expect(parsePaceTold("[1]")).toBeUndefined();
		expect(parsePaceTold('{"a":[1,"x"],"b":3}')).toEqual({ a: [1] });
	});
	test("the observed window reads as the owner-facing line", () => {
		const [warning] = evaluatePace(usage([{ pct: 61 }]), {}, opts()).warnings;
		const line = formatPaceWarning(warning as NonNullable<typeof warning>, "Asia/Seoul");
		expect(line.startsWith("🔋 Claude 주간 61% 사용")).toBe(true);
		expect(line).toContain("소진");
		expect(line).toContain("초기화");
		expect(line).toContain("12. 15.");
		expect(line).toContain("(3일 20시간 뒤)");
	});
});

describe("readOmpUsage JSON", () => {
	test("window.durationMs is read from a real response shape", () => {
		const parsed = parseUsageResponse({
			reports: [
				{
					provider: "anthropic",
					limits: [
						{
							label: "Claude 7 Day",
							amount: { unit: "percent", usedFraction: 0.61 },
							window: { id: "7d", label: "7 Day", resetsAt: RESET, durationMs: WEEK },
						},
					],
				},
			],
		});
		expect(parsed?.reports[0]?.limits[0]?.window?.durationMs).toBe(WEEK);
	});
});

describe("DaemonQuotaGate pace notice", () => {
	let home: TestHome;
	let now: number;
	let pct: number;
	let posts: string[];
	let postResults: Array<boolean | "throw">;
	let logs: string[];
	let store: ReturnType<typeof openBotStore>;
	const runner: ProcessRunner = async () => ({ code: 0, timedOut: false, stdout: JSON.stringify(usage([{ pct }])) });
	const adapter = {
		platform: "discord",
		postNotice: async (_channel: string, text: string): Promise<boolean> => {
			const result = postResults.shift() ?? true;
			if (result === "throw") throw new Error("post boom");
			if (result) posts.push(text);
			return result;
		},
	};
	const config = (): JabbuConfig =>
		({
			...home.config,
			quotaGate: { mode: "warn" },
			channels: { discord: { ...home.config.channels.discord, alertChannelId: "alert-channel" } },
		}) as JabbuConfig;
	const gate = (): DaemonQuotaGate => {
		const clock = { now: () => now };
		const ctx = {
			get options() {
				return { config: config() };
			},
			clock,
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			store,
			adapters: new Map([["discord", adapter]]),
		} as unknown as DaemonContext;
		return new DaemonQuotaGate(ctx, runner);
	};

	beforeEach(() => {
		home = makeHome("jabbu-pace-");
		now = START + 10 * H;
		pct = 20;
		posts = [];
		postResults = [];
		logs = [];
		store = openBotStore(join(home.dir, "jabbu.db"), { now: () => now });
	});
	afterEach(() => {
		store.close();
		home.remove();
		rmSync(join(home.dir, "jabbu.db"), { force: true });
	});

	test("first poll is quiet, the next fast poll posts once, later and restarted polls do not", async () => {
		await gate().pollNow();
		expect(posts).toHaveLength(0);
		expect(store.getCursor(QUOTA_PACE_CURSOR)).toBe("{}");
		now = START + 76 * H;
		pct = 61;
		const first = gate();
		await first.pollNow();
		expect(posts).toHaveLength(1);
		expect(posts[0]).toContain("🔋 Claude 주간 61% 사용");
		await first.pollNow();
		expect(posts).toHaveLength(1);
		await gate().pollNow(); // same ledger, new daemon
		expect(posts).toHaveLength(1);
	});

	test("a failed post is retried on the next poll and stops after it lands", async () => {
		await gate().pollNow();
		now = START + 76 * H;
		pct = 61;
		postResults = [false, true];
		const g = gate();
		await g.pollNow();
		expect(posts).toHaveLength(0);
		expect(store.getCursor(QUOTA_PACE_CURSOR)).toBe("{}");
		expect(logs.some((line) => line.includes("quota_pace_notice_failed"))).toBe(true);
		await g.pollNow();
		expect(posts).toHaveLength(1);
		await g.pollNow();
		expect(posts).toHaveLength(1);
	});

	test("a throwing post neither sets lastError nor logs quota_gate_poll_failed", async () => {
		await gate().pollNow();
		now = START + 76 * H;
		pct = 61;
		postResults = ["throw"];
		await gate().pollNow();
		expect(posts).toHaveLength(0);
		expect(readQuotaGateSnapshot(home.dir, now).lastError).toBeUndefined();
		expect(logs.some((line) => line.includes("quota_gate_poll_failed"))).toBe(false);
	});
});

/** 모든 티어가 설정된 기본값. */
const MODELS: LaneModelTiers = { high: "p-high/h1", middle: "p-mid/m1", low: "p-low/l1" };

/** 주어진 모델들의 프로바이더가 보류 중이라는 `quotaRefusal`(모델 없음 = omp 기본 모델). */
function heldModels(...models: (string | undefined)[]): (model: string | undefined) => string | undefined {
	return (model) => (models.includes(model) ? `프로바이더 쿼터 보류(${model ?? "omp 기본"})` : undefined);
}

describe("skipExhaustedWorkerTier", () => {
	test("기본 low 모델이 보류면 middle로 올려 시작하고 근거를 남긴다", () => {
		const worker = resolveWorkerTier("L1", {}, MODELS);
		expect(worker.tier).toBe("low");

		const skipped = skipExhaustedWorkerTier(worker, {
			risk: "L1",
			explicit: false,
			models: MODELS,
			refusal: heldModels("p-low/l1"),
		});

		expect(skipped.tier).toBe("middle");
		expect(skipped.model).toBe("p-mid/m1");
		expect(skipped.tierReason).toContain("(low → middle, 공급자 소진 우회)");
		expect(skipped.note).toContain("middle 티어로 시작합니다");
		expect(skipped.note).toContain("프로바이더 쿼터 보류(p-low/l1)");
	});

	test("middle·high도 보류면 마지막 low로 내려가고, low까지 보류면 원래 티어를 그대로 둔다", () => {
		const worker = resolveWorkerTier("L2", {}, MODELS);
		expect(worker.tier).toBe("middle");

		const toLow = skipExhaustedWorkerTier(worker, {
			risk: "L2",
			explicit: false,
			models: MODELS,
			refusal: heldModels("p-mid/m1", "p-high/h1"),
		});
		expect(toLow.tier).toBe("low");
		expect(toLow.model).toBe("p-low/l1");

		const allHeld = skipExhaustedWorkerTier(worker, {
			risk: "L2",
			explicit: false,
			models: MODELS,
			refusal: heldModels("p-mid/m1", "p-high/h1", "p-low/l1"),
		});
		expect(allHeld).toBe(worker);
	});

	test("기본 모델(설정 티어 없음)이 보류면 설정된 대체 티어로 옮긴다", () => {
		const worker = resolveWorkerTier("L1", {}, undefined);
		expect(worker.model).toBeNull();

		const skipped = skipExhaustedWorkerTier(worker, {
			risk: "L1",
			explicit: false,
			models: MODELS,
			refusal: heldModels(undefined),
		});

		expect(skipped.tier).toBe("middle");
		expect(skipped.model).toBe("p-mid/m1");
	});

	test("L3 이상은 high 고정이라 low·middle로 내리지 않는다", () => {
		const worker = resolveWorkerTier("L3", {}, MODELS);
		expect(worker.tier).toBe("high");

		const skipped = skipExhaustedWorkerTier(worker, {
			risk: "L3",
			explicit: false,
			models: MODELS,
			refusal: heldModels("p-high/h1"),
		});

		expect(skipped).toBe(worker);
	});

	test("호출자가 명시한 티어는 보류 중이어도 그대로 둔다", () => {
		const worker = resolveWorkerTier("L1", { tier: "middle", tierReason: "요청" }, MODELS);

		const skipped = skipExhaustedWorkerTier(worker, {
			risk: "L1",
			explicit: true,
			models: MODELS,
			refusal: heldModels("p-mid/m1"),
		});

		expect(skipped).toBe(worker);
		expect(skipped.tier).toBe("middle");
	});

	test("보류된 모델이 없거나 대체 티어가 설정돼 있지 않으면 그대로 둔다", () => {
		const worker = resolveWorkerTier("L1", {}, MODELS);
		const free = skipExhaustedWorkerTier(worker, {
			risk: "L1",
			explicit: false,
			models: MODELS,
			refusal: heldModels("p-high/h1"),
		});
		expect(free).toBe(worker);

		const onlyLow = skipExhaustedWorkerTier(worker, {
			risk: "L1",
			explicit: false,
			models: { low: "p-low/l1" },
			refusal: heldModels("p-low/l1"),
		});
		expect(onlyLow).toBe(worker);

		const noCheck = skipExhaustedWorkerTier(worker, {
			risk: "L1",
			explicit: false,
			models: MODELS,
			refusal: undefined,
		});
		expect(noCheck).toBe(worker);
	});
});

describe("QuotaRecoveryTracker headerDerived reports", () => {
	const limitUnderHold = { label: "5h", amount: { unit: "fraction", usedFraction: 0.2 } };

	test("keeps provider holds on ratelimit-headers and headersUpdatedAt reports until a full usage report arrives", () => {
		const failedAt = 1_797_405_365_000;
		const now = failedAt + 60_000;
		const tracker = new QuotaRecoveryTracker();
		tracker.recordQuotaError({ provider: "anthropic", originKey: "discord/dm/1", reason: "429", now: failedAt });

		const headerOnly = parseUsageResponse({
			reports: [
				{
					provider: "anthropic",
					fetchedAt: now,
					limits: [limitUnderHold],
					metadata: { source: "ratelimit-headers" },
				},
			],
		});
		expect(headerOnly).toBeDefined();
		expect(tracker.evaluateUsageRecovery(headerOnly as UsageResponse, 95, now)).toEqual([]);
		expect(tracker.hasHolds).toBe(true);

		const merged = parseUsageResponse({
			reports: [
				{
					provider: "anthropic",
					fetchedAt: now,
					limits: [limitUnderHold],
					metadata: { endpoint: "https://example.invalid/usage", headersUpdatedAt: now },
				},
			],
		});
		expect(merged).toBeDefined();
		expect(tracker.evaluateUsageRecovery(merged as UsageResponse, 95, now)).toEqual([]);
		expect(tracker.hasHolds).toBe(true);

		const fullReport = parseUsageResponse({
			reports: [
				{
					provider: "anthropic",
					fetchedAt: now + 10_000,
					limits: [limitUnderHold],
					metadata: { endpoint: "https://example.invalid/usage" },
				},
			],
		});
		expect(fullReport).toBeDefined();
		expect(tracker.evaluateUsageRecovery(fullReport as UsageResponse, 95, now + 10_000)).toEqual([
			{ provider: "anthropic", origins: ["discord/dm/1"], reason: "headroom_recovered" },
		]);
		expect(tracker.hasHolds).toBe(false);
	});

	test("keeps a wildcard hold when any report is header-derived", () => {
		const failedAt = 1_797_405_365_000;
		const now = failedAt + 60_000;
		const tracker = new QuotaRecoveryTracker();
		tracker.recordQuotaError({ provider: "*", originKey: "discord/dm/1", reason: "429", now: failedAt });

		const mixed = parseUsageResponse({
			reports: [
				{
					provider: "anthropic",
					fetchedAt: now,
					limits: [limitUnderHold],
					metadata: { endpoint: "https://example.invalid/usage" },
				},
				{
					provider: "openai-codex",
					fetchedAt: now,
					limits: [limitUnderHold],
					metadata: { source: "ratelimit-headers" },
				},
			],
		});
		expect(mixed).toBeDefined();
		expect(tracker.evaluateUsageRecovery(mixed as UsageResponse, 95, now)).toEqual([]);
		expect(tracker.hasHolds).toBe(true);
	});
});

describe("Stencil media-only usage limits", () => {
	const NOW = Date.parse("2026-12-30T00:00:00Z");
	const HOUR_MS = 3_600_000;
	const DAY_MS = 86_400_000;

	const mediaLimit = {
		label: "omp pass media",
		amount: { unit: "percent", usedFraction: 1 },
		window: { id: "30d", label: "30 Day", durationMs: 30 * DAY_MS, resetsAt: NOW + 10 * DAY_MS },
		status: "exhausted",
		scope: { provider: "stencil", windowId: "30d", tier: "media" },
	};

	test("ignores exhausted media-tier limits in evaluateUsageResponse and does not let a media-only report mark healthy or clear holds", () => {
		const mixed = parseUsageResponse({
			reports: [
				{
					provider: "stencil",
					limits: [
						{
							label: "omp pass",
							amount: { unit: "percent", usedFraction: 0.1 },
							window: { id: "5h", label: "5 Hour", resetsAt: NOW + HOUR_MS },
						},
						{
							label: "omp pass",
							amount: { unit: "percent", usedFraction: 0.2 },
							window: { id: "7d", label: "Weekly", resetsAt: NOW + DAY_MS },
						},
						mediaLimit,
					],
				},
			],
		});
		expect(mixed).toBeDefined();
		expect(evaluateUsageResponse(mixed as UsageResponse, { holdPct: 95 }, NOW).size).toBe(0);

		const gate = new ProviderQuotaGate();
		gate.updateFromUsage(mixed as UsageResponse, { holdPct: 95 }, NOW);
		expect(gate.checkModel("stencil/claude-opus-5-6", NOW)).toBeUndefined();

		const chatExhausted = parseUsageResponse({
			reports: [
				{
					provider: "stencil",
					limits: [
						{
							label: "omp pass",
							amount: { unit: "percent", usedFraction: 0.99 },
							window: { id: "5h", label: "5 Hour", resetsAt: NOW + HOUR_MS },
						},
					],
				},
			],
		});
		gate.updateFromUsage(chatExhausted as UsageResponse, { holdPct: 95 }, NOW + 1000);
		expect(gate.checkModel("stencil/claude-opus-5-6", NOW + 1000)).toBeDefined();

		const mediaOnly = parseUsageResponse({
			reports: [{ provider: "stencil", limits: [mediaLimit] }],
		});
		expect(evaluateUsageResponse(mediaOnly as UsageResponse, { holdPct: 95 }, NOW + 2000).size).toBe(0);
		gate.updateFromUsage(mediaOnly as UsageResponse, { holdPct: 95 }, NOW + 2000);
		expect(gate.checkModel("stencil/claude-opus-5-6", NOW + 2000)).toBeDefined();
	});

	test("recovers chat holds when only media-tier limits are exhausted and stays exhausted on media-only reports", () => {
		const failedAt = NOW - 60_000;
		const tracker = new QuotaRecoveryTracker();
		tracker.recordQuotaError({ provider: "stencil", originKey: "discord/dm/1", reason: "429", now: failedAt });

		const mediaOnly = parseUsageResponse({
			reports: [{ provider: "stencil", fetchedAt: NOW, limits: [mediaLimit] }],
		});
		expect(providerHeadroomStatus(mediaOnly as UsageResponse, "stencil", 95, () => true)).toBe("exhausted");
		expect(tracker.evaluateUsageRecovery(mediaOnly as UsageResponse, 95, NOW)).toEqual([]);
		expect(tracker.hasHolds).toBe(true);

		const chatHealthy = parseUsageResponse({
			reports: [
				{
					provider: "stencil",
					fetchedAt: NOW + 10_000,
					limits: [
						{
							label: "omp pass",
							amount: { unit: "percent", usedFraction: 0.1 },
							window: { id: "5h", label: "5 Hour" },
						},
						{
							label: "omp pass",
							amount: { unit: "percent", usedFraction: 0.2 },
							window: { id: "7d", label: "Weekly" },
						},
						mediaLimit,
					],
				},
			],
		});
		expect(providerHeadroomStatus(chatHealthy as UsageResponse, "stencil", 95, () => true)).toBe("recovered");
		expect(tracker.evaluateUsageRecovery(chatHealthy as UsageResponse, 95, NOW + 10_000)).toEqual([
			{ provider: "stencil", origins: ["discord/dm/1"], reason: "headroom_recovered" },
		]);
		expect(tracker.hasHolds).toBe(false);
	});

	test("skips fast-burning media-tier limits in evaluatePace while still warning on chat limits", () => {
		const parsed = parseUsageResponse({
			reports: [
				{
					provider: "stencil",
					limits: [
						{
							label: "omp pass media",
							amount: { unit: "percent", usedFraction: 0.8 },
							window: { id: "30d", label: "30 Day", durationMs: 30 * DAY_MS, resetsAt: NOW + 20 * DAY_MS },
							scope: { provider: "stencil", windowId: "30d", tier: "media" },
						},
						{
							label: "omp pass",
							amount: { unit: "percent", usedFraction: 0.6 },
							window: { id: "5h", label: "5 Hour", durationMs: 5 * HOUR_MS, resetsAt: NOW + 3 * HOUR_MS },
						},
					],
				},
			],
		});
		const { warnings } = evaluatePace(parsed as UsageResponse, {}, { now: NOW, holdPct: 95, first: false });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]?.key).toBe("stencil:5h:omp pass");
	});
});
