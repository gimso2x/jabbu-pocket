import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { openBotStore } from "../src/core/origin";
import { buildStatus, readStatusFromDb } from "../src/daemon/status";
import { createLogger } from "../src/log";
import { buildMonitorTools } from "../src/monitors/tools";
import { redact } from "../src/redact";
import { makeHome, OWNER_DM, type TestHome } from "./helpers/bot-home";

/** 2026-10-19 06:00:00 UTC = 15:00 in Asia/Seoul. */
const NOW = Date.parse("2026-10-19T06:00:00Z");
const AT = { kind: "at", at: "2026-10-19T15:05:00+09:00" };
const log = createLogger({ sink: () => undefined, clock: { now: () => NOW }, redact });

let home: TestHome;
let store: ReturnType<typeof openBotStore>;

beforeEach(() => {
	home = makeHome("jabbu-r43-status-f1-");
	store = openBotStore(join(home.dir, "jabbu.db"), { now: () => NOW }, "Asia/Seoul");
});

afterEach(() => {
	store.close();
	home.remove();
});

function addMonitor(name: string, trigger: unknown): Promise<unknown> {
	const built = buildMonitorTools({
		timezone: "Asia/Seoul",
		originKey: `discord/dm/${OWNER_DM}`,
		ledger: store.monitors,
		scriptsRoot: home.dir,
		log,
	});
	const tool = built.find((candidate) => candidate.name === "jabbu_monitor_add");
	if (!tool) throw new Error("tool missing: jabbu_monitor_add");
	return tool.execute({ name, trigger, instruction: "x" }, { signal: new AbortController().signal });
}

/** Corrupts one stored column of the named monitor row, the way a crashed write or disk corruption would. */
function corruptRow(name: string, column: string, value: string): void {
	const db = new Database(join(home.dir, "jabbu.db"));
	try {
		db.query(`UPDATE monitors SET ${column} = ? WHERE name = ?`).run(value, name);
	} finally {
		db.close();
	}
}

function liveStatus() {
	return buildStatus(store, "omp/0.0.0-stub", "Asia/Seoul", () => ({ ompPid: null, busy: false }));
}

describe("r43 F1: one corrupt monitor row must not kill live !status", () => {
	test("a bad trigger_json row still counts, without next fire; the good row still schedules", async () => {
		await addMonitor("good", AT);
		await addMonitor("bad", AT);
		corruptRow("bad", "trigger_json", "garbage{");
		const report = liveStatus();
		expect(report.monitors).toEqual({ count: 2, next: { name: "good", at: "2026-10-19T06:05:00.000Z" } });
	});

	test("a bad procedure_files row still counts, without next fire", async () => {
		await addMonitor("good", AT);
		await addMonitor("bad", AT);
		corruptRow("bad", "procedure_files", "not-json[");
		expect(liveStatus().monitors).toEqual({ count: 2, next: { name: "good", at: "2026-10-19T06:05:00.000Z" } });
	});

	test("an unparsable cron schedule still counts, without next fire", async () => {
		await addMonitor("good", AT);
		await addMonitor("bad", AT);
		corruptRow("bad", "trigger_json", '{"kind":"cron","schedule":"61 * * * *","timezone":"UTC"}');
		expect(liveStatus().monitors).toEqual({ count: 2, next: { name: "good", at: "2026-10-19T06:05:00.000Z" } });
	});

	test("every row bad: the report still comes back with no next fire, matching the DB fallback", async () => {
		await addMonitor("bad", AT);
		corruptRow("bad", "trigger_json", "garbage{");
		expect(liveStatus().monitors).toEqual({ count: 1, next: null });
		expect(readStatusFromDb(join(home.dir, "jabbu.db"), "omp/0.0.0-stub", "Asia/Seoul").monitors).toEqual({
			count: 1,
			next: null,
		});
	});
});
