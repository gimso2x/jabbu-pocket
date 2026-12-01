import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MonitorRow, monitorOrigin } from "../src/monitors/ledger";
import type { PortableContext } from "../src/monitors/portable";
import { parseMonitorSpec } from "../src/monitors/spec";
import { pruneSessionBackups } from "../src/ops/session-backups";
import { redact } from "../src/redact";
import { MONITOR_CHECK_ERROR_OP_PREFIX, openStore, type Store } from "../src/store/db";
import type { DeliveryRow } from "../src/store/db-rows";
import { incidentSignature } from "../src/store/incidents";
import { makeHome, OWNER_DM, type TestHome } from "./helpers/bot-home";

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function tempHome(prefix: string): TestHome {
	const h = makeHome(prefix);
	cleanups.push(h.remove);
	mkdirSync(join(h.dir, "scripts"), { recursive: true });
	return h;
}

function ctxOf(h: TestHome): PortableContext {
	return { scriptsRoot: join(h.dir, "scripts"), workspaceDir: h.config.workspaceDir, defaultTimezone: "Asia/Seoul" };
}

/** A monitor of the owner's ledger with an owner home (so notices are recorded), its incident rows read raw. */
function monitorOf(h: TestHome, store: Store): MonitorRow {
	const origin = `discord/dm/${OWNER_DM}`;
	store.ensureOrigin(origin, "sess/e1");
	store.recordInbound({
		originKey: origin,
		platformMessageId: `${OWNER_DM}:1`,
		textRef: "hi",
		threadRef: `${OWNER_DM}:1`,
	});
	return store.monitors.addMonitor(
		parseMonitorSpec({ name: "m", trigger: { kind: "cron", schedule: "30 9 * * *" }, instruction: "check" }, ctxOf(h)),
	);
}

/** Five definitive failures expire a notice undelivered: the owner never saw it. */
function expire(store: Store, advance: () => void, notice: DeliveryRow): void {
	for (let i = 0; i < 5; i++) {
		advance();
		store.claimDue();
		expect(store.failDelivery(notice.deliveryId, "down").state).toBe(i === 4 ? "expired" : "pending");
	}
}

describe("an expired monitor notice resolves only the incident it carried", () => {
	const setup = (prefix: string) => {
		const h = tempHome(prefix);
		let now = 1_700_000_000_000;
		const dbPath = join(h.dir, "jabbu.db");
		const store = openStore({ path: dbPath, clock: { now: () => now }, timezone: "Asia/Seoul", redact });
		cleanups.push(() => store.close());
		const mon = monitorOf(h, store);
		const raw = new Database(dbPath, { readonly: true, strict: true });
		cleanups.push(() => raw.close());
		const advance = () => {
			now += 60_000;
		};
		/** The monitor's incident rows, oldest first. */
		const incidents = () =>
			raw
				.query("SELECT signature, status FROM monitor_incidents WHERE monitor_id = ? ORDER BY incident_id")
				.all(mon.id) as Array<{
				signature: string;
				status: string;
			}>;
		const checkErrorNotices = () =>
			store
				.listDeliveries({ originKey: monitorOrigin(mon.id) })
				.filter((d) => d.opRef.startsWith(MONITOR_CHECK_ERROR_OP_PREFIX));
		/** Three failed checks in a row: the owner is told once (a check-error incident and its notice). */
		const alertCheckErrors = () => {
			for (let i = 0; i < 3; i++) {
				advance();
				store.monitors.recordCheckError(mon.id, "check boom");
			}
			return checkErrorNotices()[0];
		};
		/** A terminal run failure: the owner is told once (a failure incident and its notice). */
		const failTerminally = () => {
			advance();
			const event = store.monitors.admitManual(mon.id, "p");
			store.monitors.markDispatched(event.eventId, `monitor:${mon.id}:${event.eventId}:1`);
			return store.failMonitorEvent(event.eventId, "[turn failed] boom-term", { retry: false });
		};
		return { store, mon, advance, incidents, checkErrorNotices, alertCheckErrors, failTerminally };
	};

	test("the failure notice's expiry leaves the monitor's check-error incident open", () => {
		const { store, mon, advance, incidents, alertCheckErrors, failTerminally } = setup("qaaf-a1-term-");
		const checkNotice = alertCheckErrors();
		const failureNotice = failTerminally();
		if (checkNotice === undefined || failureNotice === undefined) throw new Error("no notice");
		expect(incidents().map((row) => row.status)).toEqual(["alerted", "alerted"]);

		expire(store, advance, failureNotice);

		expect(incidents()).toEqual([
			{ signature: incidentSignature(mon.id, "check_error: check boom"), status: "alerted" },
			{ signature: incidentSignature(mon.id, "[turn failed] boom-term"), status: "resolved" },
		]);
	});

	test("the check-error notice's expiry leaves the monitor's failure incident open and re-arms the streak", () => {
		const { store, mon, advance, incidents, checkErrorNotices, alertCheckErrors, failTerminally } =
			setup("qaaf-a1-check-");
		const checkNotice = alertCheckErrors();
		const failureNotice = failTerminally();
		if (checkNotice === undefined || failureNotice === undefined) throw new Error("no notice");
		expect(store.getDelivery(failureNotice.deliveryId)?.state).toBe("pending");

		expire(store, advance, checkNotice);

		expect(incidents().map((row) => row.status)).toEqual(["resolved", "alerted"]);
		expect(store.monitors.getMonitor(mon.id)?.checkErrorStreak).toBe(2);
		// The re-armed streak alerts again on the next error, as before.
		advance();
		store.monitors.recordCheckError(mon.id, "check boom");
		expect(checkErrorNotices()).toHaveLength(2);
	});

	test("the check-error notice names the error that alerted, not a later one of the same streak", () => {
		const { store, mon, advance, incidents, checkErrorNotices, alertCheckErrors } = setup("qaaf-a1-later-");
		const checkNotice = alertCheckErrors();
		if (checkNotice === undefined) throw new Error("no notice");
		// A fourth error of the same streak is quiet but becomes the monitor's stored last error.
		advance();
		store.monitors.recordCheckError(mon.id, "later failure");
		expect(store.monitors.getMonitor(mon.id)?.lastCheckError).toBe("later failure");
		expect(incidents()).toEqual([
			{ signature: incidentSignature(mon.id, "check_error: check boom"), status: "alerted" },
		]);

		expire(store, advance, checkNotice);

		expect(incidents()).toEqual([
			{ signature: incidentSignature(mon.id, "check_error: check boom"), status: "resolved" },
		]);
		advance();
		store.monitors.recordCheckError(mon.id, "check boom");
		expect(checkErrorNotices()).toHaveLength(2);
	});
});

describe("session backup pruning stays inside the backups root", () => {
	function backupsHome(prefix: string, linkOrigin: boolean): { home: string; outside: string; names: string[] } {
		const root = tempDir(prefix);
		const home = join(root, "home");
		const outside = join(root, "outside");
		mkdirSync(home);
		mkdirSync(outside);
		const backupsRoot = join(home, "session-backups");
		mkdirSync(backupsRoot);
		const origin = "discord%2Fdm%2F1";
		const names = Array.from({ length: 7 }, (_, i) => `2026112${i + 1}T000000000Z.jsonl`);
		for (const name of names) writeFileSync(join(outside, name), "{}\n");
		if (linkOrigin) symlinkSync(outside, join(backupsRoot, origin));
		else {
			mkdirSync(join(backupsRoot, origin));
			for (const name of names) writeFileSync(join(backupsRoot, origin, name), "{}\n");
		}
		return { home, outside, names };
	}

	test("an origin directory that links outside the home is skipped and keeps its files", () => {
		const { home, outside, names } = backupsHome("qaaf-a2-link-", true);

		expect(pruneSessionBackups(home)).toEqual([]);
		expect(readdirSync(outside).sort()).toEqual(names);
	});

	test("a plain origin directory still prunes past the newest five", () => {
		const { home, names } = backupsHome("qaaf-a2-plain-", false);

		expect(pruneSessionBackups(home)).toEqual(
			names.slice(0, 2).map((name) => join("session-backups", "discord%2Fdm%2F1", name)),
		);
		expect(readdirSync(join(home, "session-backups", "discord%2Fdm%2F1")).sort()).toEqual(names.slice(2));
	});

	test("a backups root that is itself a link still prunes the files that really live under it", () => {
		const { home, outside } = backupsHome("qaaf-a2-root-", false);
		const real = join(home, "session-backups");
		rmSync(real, { recursive: true });
		symlinkSync(outside, real);
		mkdirSync(join(outside, "discord%2Fdm%2F1"));
		const names = Array.from({ length: 7 }, (_, i) => `2026113${i}T000000000Z.jsonl`);
		for (const name of names) writeFileSync(join(outside, "discord%2Fdm%2F1", name), "{}\n");

		expect(pruneSessionBackups(home)).toEqual(
			names.slice(0, 2).map((name) => join("session-backups", "discord%2Fdm%2F1", name)),
		);
		expect(readdirSync(join(outside, "discord%2Fdm%2F1")).sort()).toEqual(names.slice(2));
	});
});
