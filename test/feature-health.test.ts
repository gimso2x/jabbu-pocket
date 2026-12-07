import { beforeEach, describe, expect, test } from "bun:test";
import { ADAPTER_DOWN_ALERT_MS } from "../src/daemon/adapter-down-alert";
import type { AdapterLoss } from "../src/daemon/adapter-loss";
import type { DaemonContext } from "../src/daemon/daemon-context";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { FeatureHealth } from "../src/daemon/feature-health";
import type { StatusReport } from "../src/daemon/status";
import { createLogger } from "../src/log";
import {
	READINESS_FAILURE_THRESHOLD,
	READINESS_WINDOW_MS,
	type ReadinessReport,
} from "../src/ops/functional-readiness";
import { redact } from "../src/redact";

const T0 = 3_000_000;

let now: number;
let connection: { state: "up" | "down"; since: number };
let posted: boolean;
let notices: string[];
let attempts: number;
let detached: Map<string, AdapterLoss>;
let logs: string[];
let health: FeatureHealth;

function fakeDiscordAdapter() {
	return {
		connectionState: () => connection,
		postNotice: async (_channel: string, text: string) => {
			attempts += 1;
			if (posted) notices.push(text);
			return posted;
		},
	};
}

function fakeCtx(home: { platform: "discord"; conversationId: string } | undefined): DaemonContext {
	const clock = { now: () => now };
	return {
		options: { config: { homeDir: "/tmp/jabbu-feature-health-test", channels: {} } } as unknown as DaemonOptions,
		clock,
		log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
		channels: {},
		adapters: new Map([["discord", fakeDiscordAdapter()]]),
		store: { ownerHome: () => home },
	} as unknown as DaemonContext;
}

beforeEach(() => {
	now = T0;
	connection = { state: "up", since: T0 };
	posted = true;
	notices = [];
	attempts = 0;
	detached = new Map();
	logs = [];
	health = new FeatureHealth({
		ctx: () => fakeCtx({ platform: "discord", conversationId: "owner-dm" }),
		detached: () => detached,
	});
});

describe("FeatureHealth", () => {
	test("alerts the owner once after 5 minutes down and once more on recovery", async () => {
		connection = { state: "down", since: T0 };
		now = T0 + ADAPTER_DOWN_ALERT_MS;
		await health.sweep();
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("[ALERT] 어댑터 연결 5분째 끊김");
		await health.sweep();
		expect(notices).toHaveLength(1);
		connection = { state: "up", since: T0 + ADAPTER_DOWN_ALERT_MS + 90_000 };
		now = T0 + ADAPTER_DOWN_ALERT_MS + 120_000;
		await health.sweep();
		expect(notices).toHaveLength(2);
		expect(notices[1]).toContain("[복구] 어댑터 연결 7분 만에 복구됨");
		await health.sweep();
		expect(notices).toHaveLength(2);
	});

	test("stays silent for a reconnect shorter than the threshold", async () => {
		connection = { state: "down", since: T0 };
		now = T0 + ADAPTER_DOWN_ALERT_MS - 1;
		await health.sweep();
		expect(notices).toHaveLength(0);
	});

	test("retries a failed post until the adapter acknowledges it", async () => {
		connection = { state: "down", since: T0 };
		now = T0 + ADAPTER_DOWN_ALERT_MS;
		posted = false;
		await health.sweep();
		expect(attempts).toBe(1);
		await health.sweep();
		expect(attempts).toBe(2);
		posted = true;
		await health.sweep();
		expect(attempts).toBe(3);
		expect(notices).toHaveLength(1);
		await health.sweep();
		expect(attempts).toBe(3);
	});

	test("counts a line with no routable owner as delivered after logging it once", async () => {
		const homeless = new FeatureHealth({ ctx: () => fakeCtx(undefined), detached: () => new Map() });
		connection = { state: "down", since: T0 };
		now = T0 + ADAPTER_DOWN_ALERT_MS;
		await homeless.sweep();
		expect(logs.filter((line) => line.includes("adapter_down_notice_unroutable"))).toHaveLength(1);
		await homeless.sweep();
		expect(logs.filter((line) => line.includes("adapter_down_notice_unroutable"))).toHaveLength(1);
		expect(notices).toHaveLength(0);
	});

	test("degrades after three sweep-step failures in the window and heals as it drains", () => {
		const report = {} as StatusReport & { readiness?: ReadinessReport };
		health.recordFailure("delivery_sweep", "database is locked", T0);
		health.recordFailure("delivery_sweep", new Error("database is locked"), T0 + 60_000);
		health.attachReadiness(report, T0 + 120_000);
		expect(report.readiness).toBeUndefined();
		health.recordFailure("delivery_sweep", new Error("disk I/O error"), T0 + 120_000);
		health.attachReadiness(report, T0 + 120_000);
		expect(report.readiness?.windowMs).toBe(READINESS_WINDOW_MS);
		expect(report.readiness?.features[0]?.failures).toBe(READINESS_FAILURE_THRESHOLD);
		expect(report.readiness?.features[0]?.lastCause).toBe("disk I/O error");
		expect(health.readiness(T0 + READINESS_WINDOW_MS)).toBeUndefined();
	});
});
