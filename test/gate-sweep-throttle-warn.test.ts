// GateSweep warns about an unroutable owner at most once per throttle window (r55 operator F2): before the
// fix `ownerTarget` ran before the 5-minute throttle, so a fresh home (no owner home yet) logged
// `owner_notice_unroutable` on every 15 s sweep — ~5,760 lines a day — instead of once per window.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { GateSweep } from "../src/daemon/daemon-sweeps";
import type { DaemonOptions } from "../src/daemon/daemon-types";
import { createLogger } from "../src/log";
import { redact } from "../src/redact";
import { Store } from "../src/store/db";

describe("GateSweep owner warn throttle", () => {
	let home: string;
	let mono: number;
	let store: Store;
	let logs: string[];
	let config: Record<string, unknown>;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-gate-throttle-warn-"));
		mono = 1_000;
		logs = [];
		// No alert channel and no owner home: every sweep finds the owner unroutable.
		config = { homeDir: home, channels: {} };
		store = new Store({ path: ":memory:", clock: { now: () => Date.now() }, timezone: "UTC", redact });
	});

	afterEach(() => {
		store.close();
		rmSync(home, { recursive: true, force: true });
	});

	function boot(): GateSweep {
		const clock = { now: () => Date.now() };
		const options = {
			config: config as unknown as JabbuConfig,
			monoNow: () => mono,
		} as unknown as DaemonOptions;
		const ctx = {
			options,
			clock,
			clockFormat: new Intl.DateTimeFormat("en-US", { timeZone: "UTC" }),
			log: createLogger({ sink: (line) => logs.push(line), clock, redact }),
			channels: {},
			adapters: new Map(),
			frozen: () => undefined,
			store,
			router: undefined,
			lanes: undefined,
			broker: undefined,
			wikiNotes: undefined,
			taskGates: undefined,
			lander: undefined,
			checkRunner: undefined,
			remoteCheckRunner: undefined,
			taskSweeper: undefined,
			requestIdleSweep: () => {},
		} as unknown as DaemonContext;
		return new GateSweep(ctx);
	}

	test("three sweeps inside one throttle window warn about the unroutable owner once", async () => {
		const sweep = boot();
		for (let i = 0; i < 3; i += 1) {
			await sweep.sweep();
			mono += 15_000;
		}
		expect(logs.filter((line) => line.includes("event=owner_notice_unroutable"))).toHaveLength(1);
	});

	test("the warning fires again once the throttle window passes", async () => {
		const sweep = boot();
		await sweep.sweep();
		mono += 15_000;
		await sweep.sweep();
		expect(logs.filter((line) => line.includes("event=owner_notice_unroutable"))).toHaveLength(1);
		mono += 5 * 60_000;
		await sweep.sweep();
		expect(logs.filter((line) => line.includes("event=owner_notice_unroutable"))).toHaveLength(2);
	});
});
