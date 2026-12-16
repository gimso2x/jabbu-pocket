import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { monitorOrigin } from "../src/core/origin-prefixes";
import { openMonitorLedger } from "../src/monitors/ledger";
import { parseMonitorSpec } from "../src/monitors/spec";
import { redact } from "../src/redact";
import { openStore } from "../src/store/db";
import { makeHome, OWNER_DM, type TestHome } from "./helpers/bot-home";
import { killSpawned, runCliCapture } from "./helpers/daemon-process";
import { useTempDirs } from "./helpers/tracked-temp-dir";

const tempDir = useTempDirs();

const DM_ORIGIN = `discord/dm/${OWNER_DM}`;

let dir: string;
let ctx: { scriptsRoot: string; workspaceDir: string; defaultTimezone: string };

beforeEach(() => {
	dir = tempDir("jabbu-monitors-qa-j-");
	mkdirSync(join(dir, "scripts"));
	mkdirSync(join(dir, "workspace"));
	ctx = { scriptsRoot: join(dir, "scripts"), workspaceDir: join(dir, "workspace"), defaultTimezone: "Asia/Seoul" };
});

afterEach(() => {
	killSpawned();
});

function scriptSpec(name: string, command: string[]) {
	for (const arg of command) {
		if (arg.startsWith(ctx.scriptsRoot)) {
			writeFileSync(arg, "#!/bin/sh\nexit 1\n");
			chmodSync(arg, 0o755);
		}
	}
	return parseMonitorSpec({ name, trigger: { kind: "script", command, intervalMs: 60_000 }, instruction: "i" }, ctx);
}

describe("monitors test wake gate (qa-j)", () => {
	let home: TestHome;
	beforeEach(() => {
		home = makeHome("jabbu-monitors-qa-j-cli-");
		mkdirSync(join(home.dir, "scripts"));
	});
	afterEach(() => home.remove());

	// qa n65: the scheduler drops a check whose last stdout line is {"wakeAgent": false}; a manual fire must too.
	test("a script whose last line is the wake gate does not create an event", async () => {
		const script = join(home.dir, "scripts", "gate.sh");
		writeFileSync(script, "#!/bin/sh\necho quiet\necho '{\"wakeAgent\": false}'\n");
		chmodSync(script, 0o755);
		const added = await runCliCapture(home.dir, [
			"monitors",
			"add",
			"--json",
			JSON.stringify({
				name: "gate",
				trigger: { kind: "script", command: [script], intervalMs: 60_000 },
				instruction: "i",
			}),
		]);
		expect(added.code).toBe(0);
		const fired = await runCliCapture(home.dir, ["monitors", "test", "gate"]);
		expect(fired.code).toBe(0);
		expect(JSON.parse(fired.stdout)).toEqual({ fired: false, suppressed: "wake_gate" });
		const l = openMonitorLedger(join(home.dir, "jabbu.db"));
		expect(l.listEvents()).toHaveLength(0);
		l.close();
	});
});

describe("owner notice incidents (qa-j)", () => {
	// qa n69: with no owner destination the incident must not be consumed; the next failure after one exists alerts.
	test("a failure with nowhere to send it does not use up the incident", () => {
		let t = 1_700_000_000_000;
		const store = openStore({ timezone: "Asia/Seoul", path: join(dir, "store.db"), clock: { now: () => t }, redact });
		const mon = store.monitors.addMonitor(scriptSpec("m", [join(dir, "scripts", "t.sh")]));
		const failOnce = () => {
			t += 60_000;
			const { eventId } = store.monitors.admitManual(mon.id, "x");
			store.monitors.markDispatched(eventId, `monitor:${mon.id}:${eventId}:1`);
			return store.failMonitorEvent(eventId, "[turn failed] boom", { retry: false });
		};
		expect(store.ownerHome()).toBeUndefined();
		expect(failOnce()).toBeUndefined();
		store.ensureOrigin(DM_ORIGIN, "sess/e1");
		store.recordInbound({
			originKey: DM_ORIGIN,
			platformMessageId: `${OWNER_DM}:1`,
			textRef: "hi",
			threadRef: `${OWNER_DM}:1`,
		});
		expect(store.ownerHome()).toBeDefined();
		expect(failOnce()?.body).toContain("failed_no_retry");
	});

	test("a check-error streak with nowhere to send it alerts once a destination exists", () => {
		let t = 1_700_000_000_000;
		const store = openStore({ timezone: "Asia/Seoul", path: join(dir, "store2.db"), clock: { now: () => t }, redact });
		const mon = store.monitors.addMonitor(scriptSpec("m2", [join(dir, "scripts", "t2.sh")]));
		const fail = () => {
			t += 60_000;
			store.monitors.recordCheckError(mon.id, "spawn EACCES");
		};
		for (let i = 0; i < 3; i++) fail();
		store.ensureOrigin(DM_ORIGIN, "sess/e1");
		store.recordInbound({
			originKey: DM_ORIGIN,
			platformMessageId: `${OWNER_DM}:1`,
			textRef: "hi",
			threadRef: `${OWNER_DM}:1`,
		});
		for (let i = 0; i < 3; i++) fail();
		const raw = new Database(join(dir, "store2.db"), { readonly: true });
		const rows = raw.query("SELECT body FROM deliveries").all() as Array<{ body: string }>;
		raw.close();
		expect(rows.map((r) => r.body).join("\n")).toContain("점검이");
	});

	// r28 F3: an expired terminal-failure notice must not consume the incident; the next failure alerts again.
	test("an expired monitor notice re-arms the incident: the next terminal failure alerts again", () => {
		let t = 1_700_000_000_000;
		const store = openStore({ timezone: "Asia/Seoul", path: join(dir, "store3.db"), clock: { now: () => t }, redact });
		const mon = store.monitors.addMonitor(scriptSpec("m3", [join(dir, "scripts", "t3.sh")]));
		store.ensureOrigin(DM_ORIGIN, "sess/e1");
		store.recordInbound({
			originKey: DM_ORIGIN,
			platformMessageId: `${OWNER_DM}:1`,
			textRef: "hi",
			threadRef: `${OWNER_DM}:1`,
		});
		const failOnce = () => {
			t += 60_000;
			const { eventId } = store.monitors.admitManual(mon.id, "x");
			store.monitors.markDispatched(eventId, `monitor:${mon.id}:${eventId}:1`);
			return store.failMonitorEvent(eventId, "[turn failed] boom", { retry: false });
		};
		const notices = () => store.listDeliveries({ originKey: monitorOrigin(mon.id) });
		const first = failOnce();
		if (first === undefined) throw new Error("no first notice");
		expect(first.body).toContain("failed_no_retry");
		expect(notices()).toHaveLength(1);
		// Five definitive failures expire the notice undelivered (the backoff between attempts is a minute at most).
		for (let i = 0; i < 5; i++) {
			t += 60_000;
			expect(store.claimDue().map((r) => r.deliveryId)).toContain(first.deliveryId);
			expect(store.failDelivery(first.deliveryId, "down").state).toBe(i === 4 ? "expired" : "pending");
		}
		expect(notices()[0]?.state).toBe("expired");
		// The incident was re-armed by the expiry: the next terminal failure of the same monitor and error alerts again.
		const second = failOnce();
		if (second === undefined) throw new Error("no second notice");
		expect(second.body).toContain("failed_no_retry");
		expect(notices()).toHaveLength(2);
	});
});
