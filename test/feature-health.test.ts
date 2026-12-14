import { beforeEach, describe, expect, test } from "bun:test";
import { SocketConnectionState } from "../src/channel/socket-base";
import { ADAPTER_DOWN_ALERT_MS, AdapterDownAlert } from "../src/daemon/adapter-down-alert";
import type { AdapterLoss } from "../src/daemon/adapter-loss";
import type { DaemonContext } from "../src/daemon/daemon-context";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { FeatureHealth } from "../src/daemon/feature-health";
import { createLogger } from "../src/log";
import {
	FunctionalReadiness,
	READINESS_FAILURE_THRESHOLD,
	READINESS_WINDOW_MS,
	type ReadinessReport,
} from "../src/ops/functional-readiness";
import type { StatusReport } from "../src/ops/status";
import { redact } from "../src/redact";

describe("feature-health", () => {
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
});

describe("adapter-down-alert", () => {
	const T0 = 3_000_000;

	describe("AdapterDownAlert", () => {
		test("stays silent for reconnects shorter than the threshold", () => {
			const alert = new AdapterDownAlert();
			expect(alert.beats({ state: "down", since: T0 }, T0 + ADAPTER_DOWN_ALERT_MS - 1)).toBeUndefined();
			expect(alert.beats({ state: "up", since: T0 }, T0 + ADAPTER_DOWN_ALERT_MS - 1)).toBeUndefined();
			expect(alert.beats({ state: "up", since: T0 }, T0 + 600_000)).toBeUndefined();
		});

		test("announces the outage once at the boundary, naming minutes and the stamp state", () => {
			const alert = new AdapterDownAlert();
			const down = alert.beats({ state: "down", since: T0 }, T0 + ADAPTER_DOWN_ALERT_MS);
			expect(down?.kind).toBe("down");
			expect(down?.text).toContain("5분째");
			expect(down?.text).toContain("(down)");
			alert.settle("down", true);
			expect(alert.beats({ state: "down", since: T0 }, T0 + ADAPTER_DOWN_ALERT_MS + 60_000)).toBeUndefined();
			const connecting = new AdapterDownAlert();
			expect(connecting.beats({ state: "connecting", since: T0 }, T0 + ADAPTER_DOWN_ALERT_MS)?.text).toContain(
				"(connecting)",
			);
		});

		test("a failed post leaves the same line owed so delivery retries", () => {
			const alert = new AdapterDownAlert();
			const owed = alert.beats({ state: "down", since: T0 }, T0 + ADAPTER_DOWN_ALERT_MS);
			alert.settle("down", false);
			expect(alert.beats({ state: "down", since: T0 }, T0 + ADAPTER_DOWN_ALERT_MS)).toEqual(owed);
		});

		test("the recovery line counts from the outage, not the up stamp, and is sent only after a down line went out", () => {
			const alert = new AdapterDownAlert();
			alert.beats({ state: "down", since: T0 }, T0 + ADAPTER_DOWN_ALERT_MS);
			alert.settle("down", true);
			// up stamp since 30s after the flip must NOT shorten the count; now - downSince = 420_000ms = 7분
			const recovered = alert.beats(
				{ state: "up", since: T0 + ADAPTER_DOWN_ALERT_MS + 90_000 },
				T0 + ADAPTER_DOWN_ALERT_MS + 120_000,
			);
			expect(recovered?.kind).toBe("recovered");
			expect(recovered?.text).toContain("7분");
			expect(recovered?.text).not.toContain("1분");
			alert.settle("recovered", true);
			expect(alert.beats({ state: "up", since: T0 }, T0 + 700_000)).toBeUndefined();
		});

		test("a recovery without an announced outage says nothing", () => {
			const alert = new AdapterDownAlert();
			expect(alert.beats({ state: "up", since: T0 }, T0)).toBeUndefined();
			expect(alert.beats({ state: "down", since: T0 }, T0 + 60_000)).toBeUndefined();
			expect(alert.beats({ state: "up", since: T0 }, T0 + 70_000)).toBeUndefined();
		});

		test("a fresh outage re-alerts after a delivered recovery", () => {
			const alert = new AdapterDownAlert();
			alert.beats({ state: "down", since: T0 }, T0 + ADAPTER_DOWN_ALERT_MS);
			alert.settle("down", true);
			alert.beats({ state: "up", since: T0 + 390_000 }, T0 + 420_000);
			alert.settle("recovered", true);
			const again = alert.beats({ state: "down", since: T0 + 540_000 }, T0 + 840_000);
			expect(again?.kind).toBe("down");
			expect(again?.text).toContain("5분째");
		});
	});
});

describe("functional-readiness", () => {
	const T0 = 1_000_000;

	describe("FunctionalReadiness", () => {
		test("stays healthy below the threshold and degrades on the third failure in the window", () => {
			const readiness = new FunctionalReadiness();
			readiness.recordFailure("delivery_sweep", "database is locked", T0);
			readiness.recordFailure("delivery_sweep", "database is locked", T0 + 60_000);
			expect(readiness.report(T0 + 120_000)).toBeUndefined();
			readiness.recordFailure("delivery_sweep", "disk I/O error", T0 + 120_000);
			const report = readiness.report(T0 + 120_001);
			expect(report?.windowMs).toBe(READINESS_WINDOW_MS);
			expect(report?.features).toHaveLength(1);
			expect(report?.features[0]).toEqual({
				feature: "delivery_sweep",
				failures: READINESS_FAILURE_THRESHOLD,
				firstAt: T0,
				lastAt: T0 + 120_000,
				lastCause: "disk I/O error",
			});
		});

		test("heals on its own once the window drains past the boundary", () => {
			const readiness = new FunctionalReadiness();
			for (let i = 0; i < READINESS_FAILURE_THRESHOLD; i++) readiness.recordFailure("pending_sweep", "locked", T0 + i);
			expect(readiness.degraded("pending_sweep", T0 + READINESS_WINDOW_MS - 1)).toBe(true);
			expect(readiness.degraded("pending_sweep", T0 + READINESS_WINDOW_MS)).toBe(false);
			expect(readiness.report(T0 + READINESS_WINDOW_MS)).toBeUndefined();
		});

		test("a failure that left the window stops counting toward the verdict", () => {
			const readiness = new FunctionalReadiness();
			readiness.recordFailure("sweep_stalls", "old", T0);
			readiness.recordFailure("sweep_stalls", "old", T0 + READINESS_WINDOW_MS + 1);
			readiness.recordFailure("sweep_stalls", "old", T0 + READINESS_WINDOW_MS + 2);
			expect(readiness.degraded("sweep_stalls", T0 + READINESS_WINDOW_MS + 2)).toBe(false);
			readiness.recordFailure("sweep_stalls", "new", T0 + READINESS_WINDOW_MS + 3);
			expect(readiness.report(T0 + READINESS_WINDOW_MS + 3)?.features[0]?.failures).toBe(3);
			expect(readiness.report(T0 + READINESS_WINDOW_MS + 3)?.features[0]?.lastCause).toBe("new");
		});

		test("features are judged independently and reported sorted", () => {
			const readiness = new FunctionalReadiness();
			for (let i = 0; i < 3; i++) readiness.recordFailure("quota_poll", "429", T0 + i);
			readiness.recordFailure("pump", "no adapter", T0);
			expect(readiness.report(T0 + 1)?.features.map((feature) => feature.feature)).toEqual(["quota_poll"]);
			readiness.recordFailure("quota_poll", "429", T0 + 1);
			readiness.recordFailure("quota_poll", "429", T0 + 1);
			expect(readiness.report(T0 + 1)?.features.find((feature) => feature.feature === "quota_poll")?.failures).toBe(5);
		});
	});
});

describe("SocketConnectionState", () => {
	test("starts down since construction", () => {
		expect(new SocketConnectionState(100).snapshot()).toEqual({ state: "down", since: 100 });
	});

	test("hello (connected) goes up", () => {
		const s = new SocketConnectionState(100);
		s.on("connected", 200);
		expect(s.snapshot()).toEqual({ state: "up", since: 200 });
	});

	test("error events never change state or since, up or down", () => {
		const s = new SocketConnectionState(100);
		s.on("error", 150);
		expect(s.snapshot()).toEqual({ state: "down", since: 100 });
		s.on("connected", 200);
		s.on("error", 300);
		expect(s.snapshot()).toEqual({ state: "up", since: 200 });
	});

	test("reconnecting goes down on the up->down edge only; repeated reconnecting keeps since", () => {
		const s = new SocketConnectionState(100);
		s.on("connected", 200);
		s.on("reconnecting", 300);
		expect(s.snapshot()).toEqual({ state: "down", since: 300 });
		s.on("reconnecting", 400);
		s.on("error", 450);
		s.on("reconnecting", 500);
		expect(s.snapshot()).toEqual({ state: "down", since: 300 });
		s.on("connected", 600);
		expect(s.snapshot()).toEqual({ state: "up", since: 600 });
	});

	test("reconnecting before the first hello keeps the construction time", () => {
		const s = new SocketConnectionState(100);
		s.on("reconnecting", 900);
		expect(s.snapshot()).toEqual({ state: "down", since: 100 });
	});
});
