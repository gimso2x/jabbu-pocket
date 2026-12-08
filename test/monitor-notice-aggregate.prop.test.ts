import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import type { PortableContext } from "../src/monitors/portable";
import { parseMonitorSpec } from "../src/monitors/spec";
import { redact } from "../src/redact";
import { MONITOR_CHECK_ERROR_OP_PREFIX, MONITOR_NOTICE_OP_PREFIX, openStore } from "../src/store/db";
import { incidentSignature } from "../src/store/incidents";
import { OWNER_DM } from "./helpers/bot-home";
import { assertProp } from "./helpers/prop";

const DM_ORIGIN = `discord/dm/${OWNER_DM}`;
// Two normalized errors per path: monitors assigned the same one must share exactly one notice.
const TERMINAL_ERRORS = ["[turn failed] boom", "[turn failed] crash"];
const CHECK_ERRORS = ["spawn EACCES", "spawn ENOENT"];

/** A fresh store with an owner home; the caller owns the temp dir until `close` runs. */
function setup() {
	const dir = mkdtempSync(join(tmpdir(), "jabbu-monitor-notice-aggregate-prop-"));
	mkdirSync(join(dir, "scripts"));
	mkdirSync(join(dir, "workspace"));
	const ctx: PortableContext = {
		scriptsRoot: join(dir, "scripts"),
		workspaceDir: join(dir, "workspace"),
		defaultTimezone: "Asia/Seoul",
	};
	let now = 1_700_000_000_000;
	const dbPath = join(dir, "jabbu.db");
	const store = openStore({ path: dbPath, clock: { now: () => now }, timezone: "Asia/Seoul", redact });
	const raw = new Database(dbPath, { readonly: true, strict: true });
	store.ensureOrigin(DM_ORIGIN, "sess/e1");
	store.recordInbound({
		originKey: DM_ORIGIN,
		platformMessageId: `${OWNER_DM}:1`,
		textRef: "hi",
		threadRef: `${OWNER_DM}:1`,
	});
	const close = () => {
		store.close();
		raw.close();
		rmSync(dir, { recursive: true, force: true });
	};
	const advance = () => {
		now += 60_000;
	};
	const addMonitor = (name: string) =>
		store.monitors.addMonitor(
			parseMonitorSpec({ name, trigger: { kind: "cron", schedule: "30 9 * * *" }, instruction: "check" }, ctx),
		);
	const incidents = (monitorId: string) =>
		raw
			.query("SELECT signature, status FROM monitor_incidents WHERE monitor_id = ? ORDER BY incident_id")
			.all(monitorId) as Array<{ signature: string; status: string }>;
	return { store, close, advance, addMonitor, incidents };
}

/** One notice per distinct error, naming exactly the monitors that failed on it, each with its own incident. */
function checkAggregation(
	notices: Array<{ body: string }>,
	monitors: Array<{ id: string; name: string }>,
	errors: readonly string[],
	errorOf: (i: number) => string,
	signatureOf: (monitorId: string, error: string) => string,
	incidents: (monitorId: string) => Array<{ signature: string; status: string }>,
): void {
	const distinct = [...new Set(monitors.map((_, i) => errorOf(i)))];
	expect(notices).toHaveLength(distinct.length);
	for (const error of distinct) {
		const named = monitors.filter((_, i) => errorOf(i) === error).map((m) => m.name);
		const notice = notices.find((n) => named.every((name) => n.body.includes(name)));
		if (notice === undefined) throw new Error(`no notice names ${named.join(", ")}`);
		expect(notice.body.split("\n")[0]).toBe(`⏰ ${named.join(", ")}`);
		if (named.length > 1) expect(notice.body).toContain(`영향받은 모니터 ${named.length}개`);
	}
	for (let i = 0; i < monitors.length; i++) {
		expect(incidents(monitors[i]?.id ?? "")).toEqual([
			{ signature: signatureOf(monitors[i]?.id ?? "", errorOf(i)), status: "alerted" },
		]);
	}
	expect(errors).toHaveLength(2);
}

describe("monitor notice aggregation (r61 F6, property)", () => {
	test("terminal failures coalesce into one notice per normalized error", () => {
		assertProp(
			fc.property(fc.array(fc.integer({ min: 0, max: 1 }), { minLength: 1, maxLength: 4 }), (errIndexes) => {
				const { store, close, advance, addMonitor, incidents } = setup();
				try {
					const monitors = errIndexes.map((_, i) => addMonitor(`m${i}`));
					for (let i = 0; i < monitors.length; i++) {
						advance();
						const event = store.monitors.admitManual(monitors[i]?.id ?? "", "p");
						store.monitors.markDispatched(event.eventId, `monitor:${monitors[i]?.id}:${event.eventId}:1`);
						store.failMonitorEvent(event.eventId, TERMINAL_ERRORS[errIndexes[i] ?? 0] ?? "", {
							retry: false,
						});
					}
					const notices = store.listDeliveries().filter((d) => d.opRef.startsWith(MONITOR_NOTICE_OP_PREFIX));
					checkAggregation(
						notices,
						monitors,
						TERMINAL_ERRORS,
						(i) => TERMINAL_ERRORS[errIndexes[i] ?? 0] ?? "",
						(monitorId, error) => incidentSignature(monitorId, error),
						incidents,
					);
				} finally {
					close();
				}
			}),
			10,
		);
	}, 15_000);

	test("check-error streaks coalesce into one notice per normalized error", () => {
		assertProp(
			fc.property(fc.array(fc.integer({ min: 0, max: 1 }), { minLength: 1, maxLength: 4 }), (errIndexes) => {
				const { store, close, advance, addMonitor, incidents } = setup();
				try {
					const monitors = errIndexes.map((_, i) => addMonitor(`m${i}`));
					for (let i = 0; i < monitors.length; i++) {
						for (let k = 0; k < 3; k++) {
							advance();
							store.monitors.recordCheckError(monitors[i]?.id ?? "", CHECK_ERRORS[errIndexes[i] ?? 0] ?? "");
						}
					}
					const notices = store.listDeliveries().filter((d) => d.opRef.startsWith(MONITOR_CHECK_ERROR_OP_PREFIX));
					checkAggregation(
						notices,
						monitors,
						CHECK_ERRORS,
						(i) => CHECK_ERRORS[errIndexes[i] ?? 0] ?? "",
						(monitorId, error) => incidentSignature(monitorId, `check_error: ${error}`),
						incidents,
					);
				} finally {
					close();
				}
			}),
			10,
		);
	}, 15_000);
});
