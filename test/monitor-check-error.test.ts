import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MonitorRow } from "../src/monitors/ledger";
import { maskCheckErrorMessage } from "../src/monitors/monitor-text";
import type { PortableContext } from "../src/monitors/portable";
import { parseMonitorSpec } from "../src/monitors/spec";
import { redact } from "../src/redact";
import { MONITOR_CHECK_ERROR_OP_PREFIX, MONITOR_NOTICE_OP_PREFIX, openStore } from "../src/store/db";
import type { DeliveryRow } from "../src/store/db-rows";
import { incidentSignature } from "../src/store/incidents";
import { OWNER_DM } from "./helpers/bot-home";

describe("monitor-notice-aggregate", () => {
	const DM_ORIGIN = `discord/dm/${OWNER_DM}`;
	const CHECK_ERROR = "spawn EACCES";
	const OTHER_CHECK_ERROR = "spawn ENOENT";
	const TERMINAL_ERROR = "[turn failed] boom";
	const OTHER_TERMINAL_ERROR = "[turn failed] crash";

	let dir: string;
	let ctx: PortableContext;
	const cleanups: Array<() => void> = [];

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-monitor-notice-aggregate-"));
		mkdirSync(join(dir, "scripts"));
		mkdirSync(join(dir, "workspace"));
		ctx = { scriptsRoot: join(dir, "scripts"), workspaceDir: join(dir, "workspace"), defaultTimezone: "Asia/Seoul" };
	});

	afterEach(() => {
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		rmSync(dir, { recursive: true, force: true });
	});

	/** A store with an owner home, raw incident reads, and helpers to drive both alert paths. */
	function setup(prefix: string) {
		let now = 1_700_000_000_000;
		const dbPath = join(dir, `${prefix}.db`);
		const store = openStore({ path: dbPath, clock: { now: () => now }, timezone: "Asia/Seoul", redact });
		cleanups.push(() => store.close());
		const raw = new Database(dbPath, { readonly: true, strict: true });
		cleanups.push(() => raw.close());
		store.ensureOrigin(DM_ORIGIN, "sess/e1");
		store.recordInbound({
			originKey: DM_ORIGIN,
			platformMessageId: `${OWNER_DM}:1`,
			textRef: "hi",
			threadRef: `${OWNER_DM}:1`,
		});
		const advance = (ms = 60_000) => {
			now += ms;
		};
		const addMonitor = (name: string): MonitorRow =>
			store.monitors.addMonitor(
				parseMonitorSpec({ name, trigger: { kind: "cron", schedule: "30 9 * * *" }, instruction: "check" }, ctx),
			);
		/** The monitor's incident rows, oldest first. */
		const incidents = (monitorId: string) =>
			raw
				.query("SELECT signature, status FROM monitor_incidents WHERE monitor_id = ? ORDER BY incident_id")
				.all(monitorId) as Array<{ signature: string; status: string }>;
		/** Every monitor notice in the store (check-error and terminal). */
		const allNotices = () =>
			store
				.listDeliveries()
				.filter(
					(d) => d.opRef.startsWith(MONITOR_NOTICE_OP_PREFIX) || d.opRef.startsWith(MONITOR_CHECK_ERROR_OP_PREFIX),
				);
		const checkErrorNotices = () =>
			store.listDeliveries().filter((d) => d.opRef.startsWith(MONITOR_CHECK_ERROR_OP_PREFIX));
		/** Three failed checks in a row: the owner is told once, at streak 3. */
		const alertCheckErrors = (mon: MonitorRow, error: string) => {
			for (let i = 0; i < 3; i++) {
				advance();
				store.monitors.recordCheckError(mon.id, error);
			}
		};
		/** A terminal run failure: the owner is told once (a failure incident and its notice). */
		const failTerminally = (mon: MonitorRow, error: string): DeliveryRow | undefined => {
			advance();
			const event = store.monitors.admitManual(mon.id, "p");
			store.monitors.markDispatched(event.eventId, `monitor:${mon.id}:${event.eventId}:1`);
			return store.failMonitorEvent(event.eventId, error, { retry: false });
		};
		/** Five definitive failures expire a notice undelivered: the owner never saw it. */
		const expire = (notice: DeliveryRow) => {
			for (let i = 0; i < 5; i++) {
				advance();
				store.claimDue();
				expect(store.failDelivery(notice.deliveryId, "down").state).toBe(i === 4 ? "expired" : "pending");
			}
		};
		return {
			store,
			advance,
			addMonitor,
			incidents,
			allNotices,
			checkErrorNotices,
			alertCheckErrors,
			failTerminally,
			expire,
		};
	}

	describe("monitor notice aggregation (r61 F6)", () => {
		test("check-error: two monitors failing on the same error share one notice naming both", () => {
			const { addMonitor, incidents, checkErrorNotices, alertCheckErrors } = setup("agg-check-same-");
			const alpha = addMonitor("alpha");
			const beta = addMonitor("beta");
			alertCheckErrors(alpha, CHECK_ERROR);
			alertCheckErrors(beta, CHECK_ERROR);
			const notices = checkErrorNotices();
			expect(notices).toHaveLength(1);
			expect(notices[0]?.body.split("\n")[0]).toBe("⏰ alpha, beta");
			expect(notices[0]?.body).toContain("영향받은 모니터 2개");
			expect(notices[0]?.body).toContain(`⚠️ 모니터 점검이 3번 연속 실패했습니다: ${CHECK_ERROR}`);
			// Per-monitor incident rows are preserved: each monitor counted its own alerted incident.
			expect(incidents(alpha.id)).toEqual([
				{ signature: incidentSignature(alpha.id, `check_error: ${CHECK_ERROR}`), status: "alerted" },
			]);
			expect(incidents(beta.id)).toEqual([
				{ signature: incidentSignature(beta.id, `check_error: ${CHECK_ERROR}`), status: "alerted" },
			]);
			// The folded monitor is named in the op ref, so an expiry re-arms it too.
			expect(notices[0]?.opRef).toContain(incidentSignature(beta.id, `check_error: ${CHECK_ERROR}`));
		});

		test("check-error: different errors stay separate", () => {
			const { addMonitor, checkErrorNotices, alertCheckErrors } = setup("agg-check-diff-");
			alertCheckErrors(addMonitor("alpha"), CHECK_ERROR);
			alertCheckErrors(addMonitor("beta"), OTHER_CHECK_ERROR);
			const notices = checkErrorNotices();
			expect(notices).toHaveLength(2);
			expect(notices.map((n) => n.body.split("\n")[0]).sort()).toEqual(["⏰ alpha", "⏰ beta"]);
			for (const notice of notices) expect(notice.body).not.toContain("영향받은 모니터");
		});

		test("terminal: two monitors failing on the same error share one notice naming both", () => {
			const { addMonitor, incidents, allNotices, failTerminally } = setup("agg-term-same-");
			const alpha = addMonitor("alpha");
			const beta = addMonitor("beta");
			const first = failTerminally(alpha, TERMINAL_ERROR);
			const second = failTerminally(beta, TERMINAL_ERROR);
			if (first === undefined || second === undefined) throw new Error("no notice");
			// The second alert folds into the first notice instead of posting its own.
			expect(second.deliveryId).toBe(first.deliveryId);
			const notices = allNotices();
			expect(notices).toHaveLength(1);
			expect(notices[0]?.body).toBe(
				"⏰ alpha, beta\n⚠️ 모니터 실행이 1번 실패해 재시도를 멈췄습니다 (failed_no_retry): boom · 영향받은 모니터 2개",
			);
			expect(incidents(alpha.id)).toEqual([
				{ signature: incidentSignature(alpha.id, TERMINAL_ERROR), status: "alerted" },
			]);
			expect(incidents(beta.id)).toEqual([
				{ signature: incidentSignature(beta.id, TERMINAL_ERROR), status: "alerted" },
			]);
		});

		test("terminal: different errors stay separate", () => {
			const { addMonitor, allNotices, failTerminally } = setup("agg-term-diff-");
			failTerminally(addMonitor("alpha"), TERMINAL_ERROR);
			failTerminally(addMonitor("beta"), OTHER_TERMINAL_ERROR);
			const notices = allNotices();
			expect(notices).toHaveLength(2);
			expect(notices.map((n) => n.body).sort()).toEqual([
				"⏰ alpha\n⚠️ 모니터 실행이 1번 실패해 재시도를 멈췄습니다 (failed_no_retry): boom",
				"⏰ beta\n⚠️ 모니터 실행이 1번 실패해 재시도를 멈췄습니다 (failed_no_retry): crash",
			]);
		});

		test("check-error: the same monitor alerting again after a good check gets its own notice", () => {
			const { store, addMonitor, checkErrorNotices, alertCheckErrors } = setup("agg-check-self-");
			const alpha = addMonitor("alpha");
			alertCheckErrors(alpha, CHECK_ERROR);
			// A good check ends the streak and resolves the incident; the next streak is a new episode.
			store.monitors.clearCheckError(alpha.id);
			alertCheckErrors(alpha, CHECK_ERROR);
			const notices = checkErrorNotices();
			expect(notices).toHaveLength(2);
			// The second episode does not fold into its own still-pending notice ("alpha, alpha").
			expect(notices.map((n) => n.body.split("\n")[0])).toEqual(["⏰ alpha", "⏰ alpha"]);
			for (const notice of notices) expect(notice.body).not.toContain("영향받은 모니터");
		});

		test("terminal: an alert past the aggregation window posts a fresh notice", () => {
			const { advance, addMonitor, allNotices, failTerminally } = setup("agg-term-window-");
			failTerminally(addMonitor("alpha"), TERMINAL_ERROR);
			advance(11 * 60_000);
			failTerminally(addMonitor("beta"), TERMINAL_ERROR);
			const notices = allNotices();
			expect(notices).toHaveLength(2);
			expect(notices.map((n) => n.body.split("\n")[0])).toEqual(["⏰ alpha", "⏰ beta"]);
			for (const notice of notices) expect(notice.body).not.toContain("영향받은 모니터");
		});

		test("terminal: expiring a folded notice re-arms every folded monitor", () => {
			const { addMonitor, incidents, allNotices, failTerminally, expire } = setup("agg-term-rearm-");
			const alpha = addMonitor("alpha");
			const beta = addMonitor("beta");
			failTerminally(alpha, TERMINAL_ERROR);
			failTerminally(beta, TERMINAL_ERROR);
			const folded = allNotices()[0];
			if (folded === undefined) throw new Error("no notice");
			expire(folded);
			expect(folded.state).toBe("pending");
			expect(allNotices()[0]?.state).toBe("expired");
			expect(incidents(alpha.id)).toEqual([
				{ signature: incidentSignature(alpha.id, TERMINAL_ERROR), status: "resolved" },
			]);
			expect(incidents(beta.id)).toEqual([
				{ signature: incidentSignature(beta.id, TERMINAL_ERROR), status: "resolved" },
			]);
			// Both monitors alert again on the next failure, and fold together again.
			failTerminally(alpha, TERMINAL_ERROR);
			failTerminally(beta, TERMINAL_ERROR);
			expect(allNotices()).toHaveLength(2);
			expect(allNotices()[1]?.body.split("\n")[0]).toBe("⏰ alpha, beta");
			// A resolved incident that comes back reopens in place: one alerted row each, count reset.
			expect(incidents(alpha.id)).toEqual([
				{ signature: incidentSignature(alpha.id, TERMINAL_ERROR), status: "alerted" },
			]);
			expect(incidents(beta.id)).toEqual([
				{ signature: incidentSignature(beta.id, TERMINAL_ERROR), status: "alerted" },
			]);
		});

		test("terminal: a single monitor's notice body is unchanged", () => {
			const { addMonitor, allNotices, failTerminally } = setup("agg-term-single-");
			const first = failTerminally(addMonitor("solo"), TERMINAL_ERROR);
			if (first === undefined) throw new Error("no notice");
			expect(allNotices()).toHaveLength(1);
			expect(first.body).toBe("⏰ solo\n⚠️ 모니터 실행이 1번 실패해 재시도를 멈췄습니다 (failed_no_retry): boom");
			// One event id and the aggregate key, no fold segments.
			expect(first.opRef.slice(MONITOR_NOTICE_OP_PREFIX.length).split(":")).toHaveLength(2);
		});
	});
});

describe("monitor display masking", () => {
	test("maskCheckErrorMessage keeps the first line only and masks local paths", () => {
		expect(
			maskCheckErrorMessage(
				"watch start failed: cannot be read: /home/private/dir and ~/secret/key\nsecond line ignored",
			),
		).toBe("watch start failed: cannot be read: <path> and <path>");
		expect(maskCheckErrorMessage("watch error: /a/b/c")).toBe("watch error: <path>");
		expect(maskCheckErrorMessage("spawn failed: EACCES")).toBe("spawn failed: EACCES");
	});

	test("maskCheckErrorMessage redacts secret shapes and clips to 120 characters", () => {
		expect(maskCheckErrorMessage("watch error: token=xoxb-TEST-0 at /home/x")).toBe(
			"watch error: token=[REDACTED] at <path>",
		);
		expect(maskCheckErrorMessage(`watch error: ${"x".repeat(150)}`)).toHaveLength(120);
	});
});
