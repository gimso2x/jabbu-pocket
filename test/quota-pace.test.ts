import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { openBotStore } from "../src/core/origin";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonQuotaGate } from "../src/daemon/daemon-quota";
import { createLogger } from "../src/log";
import type { ProcessRunner } from "../src/omp/process-runner-types";
import { parseUsageResponse, type UsageResponse } from "../src/omp/usage-json";
import { readQuotaGateSnapshot } from "../src/ops/quota-gate";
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
import { redact } from "../src/redact";
import { makeHome, type TestHome } from "./helpers/bot-home";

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
	const runner: ProcessRunner = async () => ({
		code: 0,
		timedOut: false,
		stdout: JSON.stringify(usage([{ pct }])),
	});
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
		store = openBotStore(join(home.dir, "jabbu.db"), { now: () => now }, "Asia/Seoul");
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
