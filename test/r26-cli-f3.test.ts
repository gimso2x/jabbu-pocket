import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { openBotStore } from "../src/core/origin";
import { startIpcServer } from "../src/daemon/ipc";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runMain } from "./helpers/daemon-process";

let home: TestHome;
beforeEach(() => {
	home = makeHome("jabbu-r26-f3-");
	openBotStore(join(home.dir, "jabbu.db"), { now: () => Date.now() }, "Asia/Seoul").close();
});
afterEach(() => home.remove());

/** A well-formed daemon status report, shaped like `isStatusReport` requires. */
const GOOD_STATUS = {
	ok: true,
	status: {
		ompVersion: "omp/9.9.9-fake",
		timezone: "Asia/Seoul",
		daemonRunning: true,
		origins: [],
		ledger: { pending: 0, inflight: 0, confirmed: 0, ambiguous: 0, expired: 0 },
		inbound: { pending: 0, dispatched: 0, answered: 0, failed_notified: 0, discarded: 0, uncertain: 0 },
		monitors: { count: 0, next: null },
		openGates: [],
	},
};

describe("r26 F3: status with a malformed daemon answer", () => {
	test("a daemon answering garbage is named on stderr instead of silently reported as stopped", async () => {
		const server = startIpcServer(join(home.dir, "jabbu.sock"), async () => ({ ok: true, status: { bogus: 1 } }));
		try {
			const run = await runMain(home.dir, ["status"]);
			expect(run.code, run.stderr).toBe(0);
			expect(run.stderr).toContain("malformed");
			// The database fallback still prints, and it says the daemon is stopped.
			expect(run.stdout).toContain("데몬 중지");
		} finally {
			server.stop();
		}
	});

	test("no daemon at all stays silent about malformed answers", async () => {
		const run = await runMain(home.dir, ["status"]);
		expect(run.code, run.stderr).toBe(0);
		expect(run.stderr).not.toContain("malformed");
		expect(run.stdout).toContain("데몬 중지");
	});

	test("a well-formed daemon answer is used as-is, with no malformed warning", async () => {
		const server = startIpcServer(join(home.dir, "jabbu.sock"), async () => GOOD_STATUS);
		try {
			const run = await runMain(home.dir, ["status"]);
			expect(run.code, run.stderr).toBe(0);
			expect(run.stderr).not.toContain("malformed");
			expect(run.stdout).toContain("omp/9.9.9-fake");
			expect(run.stdout).toContain("실행 중");
		} finally {
			server.stop();
		}
	});
});
