import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runCli } from "../src/cli";
import { closeReadDbs } from "../src/dashboard/read-db";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { createStore } from "./helpers/dashboard-db";

afterEach(closeReadDbs);

const MAIN = join(resolve(import.meta.dir, ".."), "src", "main.ts");
const SNAPSHOT_KEYS = [
	"generatedAt",
	"timezone",
	"daemon",
	"turns",
	"lanes",
	"approvals",
	"autoChoices",
	"monitors",
	"alerts",
	"gates",
	"backup",
	"jobs",
	"heavyRun",
	"jabbuCli",
	"discordGuild",
	"costLedger", // the dashboard CLI only: `usageLimits` also turns the 7일 비용 card on
	"hostMetrics", // the dashboard CLI only: `usageLimits` also turns the 호스트 리소스 card on
];

let home: TestHome;
let proc: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;

beforeEach(() => {
	home = makeHome("jabbu-dash-cli-");
	createStore(join(home.dir, "jabbu.db"), Date.now());
});
afterEach(async () => {
	if (proc !== undefined) {
		proc.kill("SIGKILL");
		await proc.exited;
		proc = undefined;
	}
	home.remove();
});

/** A loopback port nothing listens on right now. */
function freePort(): number {
	const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
	const port = probe.port as number;
	probe.stop(true);
	return port;
}

function setDashboardConfig(dashboard: unknown, extra: Record<string, unknown> = {}): void {
	const path = join(home.dir, "config.json");
	writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), dashboard, ...extra }));
}

/** Starts `jabbu-pocket dashboard …` and resolves with its URL once it printed the listening line (bounded wait). */
async function startDashboard(args: string[]): Promise<string> {
	const child = Bun.spawn([process.execPath, MAIN, "dashboard", ...args], {
		env: { JABBU_HOME: home.dir, HOME: home.dir, PATH: process.env.PATH ?? "/usr/bin:/bin" },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	proc = child;
	const reader = child.stdout.getReader();
	const decoder = new TextDecoder();
	let text = "";
	// Not a sleep: the wait is for the listening line; this only bounds it (a hung child is killed → read ends).
	const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
	try {
		while (!text.includes("\n")) {
			const { value, done } = await reader.read();
			if (done) throw new Error(`dashboard exited before listening: ${await new Response(child.stderr).text()}`);
			text += decoder.decode(value);
		}
	} finally {
		clearTimeout(timer);
		reader.releaseLock();
	}
	const match = /^dashboard listening url=(\S+)\n/.exec(text);
	if (match === null) throw new Error(`unexpected first line: ${text}`);
	return match[1] as string;
}

/** SIGTERMs the dashboard started by `startDashboard`, expects a clean exit, and returns its stderr. */
async function stopDashboard(): Promise<string> {
	const child = proc as Bun.Subprocess<"ignore", "pipe", "pipe">;
	child.kill("SIGTERM");
	expect(await child.exited).toBe(0);
	proc = undefined;
	return await new Response(child.stderr).text();
}

describe("jabbu-pocket dashboard", () => {
	test("AC-1: --port <p> serves the JSON index at / and the snapshot JSON at /api/snapshot and /x/api/snapshot", async () => {
		const port = freePort();
		const url = await startDashboard(["--port", String(port)]);
		expect(url).toBe(`http://127.0.0.1:${port}/`);

		const index = await fetch(url);
		expect(index.status).toBe(200);
		expect(index.headers.get("content-type")).toStartWith("application/json");
		expect(await index.json()).toEqual({
			ok: true,
			mode: "api",
			endpoints: [
				"healthz",
				"api/snapshot",
				"api/turn/:id/trace",
				"api/job/trace",
				"api/thread/conversation",
				"api/thread/live",
				"api/thread/live/events",
				"api/monitor/detail",
				"api/diff",
				"tern/omp",
			],
		});

		for (const path of ["api/snapshot", "x/api/snapshot"]) {
			const response = await fetch(`${url}${path}`);
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toStartWith("application/json");
			const body = (await response.json()) as Record<string, unknown>;
			expect(Object.keys(body)).toEqual(SNAPSHOT_KEYS);
			expect(body.daemon).toMatchObject({ ok: true, running: false });
		}

		await stopDashboard();
	});

	test("config dashboard.port is used when no --port is given", async () => {
		const port = freePort();
		setDashboardConfig({ port });
		expect(await startDashboard([])).toBe(`http://127.0.0.1:${port}/`);
		expect(await (await fetch(`http://127.0.0.1:${port}/healthz`)).text()).toBe("ok");
	});

	test("each detail read writes one dashboard_request line and the index page none; snapshot polls one summary at stop; never the origin, id or card", async () => {
		const url = await startDashboard(["--port", String(freePort())]);
		for (const path of [
			"?view=turns&origin=discord/dm/200000000000000099&id=ISECRET2&card=CSECRET3",
			"?view=%0Aforged",
			"api/turn/7/trace",
			"api/thread/conversation?origin=discord/dm/200000000000000099",
			"api/monitor/detail?id=ISECRET2",
			"api/snapshot?view=flow",
			"api/snapshot?view=turns&hidden=1",
			"healthz",
		]) {
			await (await fetch(`${url}${path}`)).arrayBuffer();
		}
		const stderr = await stopDashboard();
		const lines = stderr.split("\n").filter((line) => line.startsWith("dashboard_request"));
		expect(lines.slice(0, -1)).toEqual([
			"dashboard_request kind=trace",
			"dashboard_request kind=conversation",
			"dashboard_request kind=monitor_detail",
		]);
		expect(lines.at(-1)).toMatch(/^dashboard_request_summary window_s=\d+ snapshot:flow=1 snapshot_hidden:turns=1$/);
		expect(stderr).not.toMatch(/SECRET|200000000000000099/);
	});

	test("the process wires api/diff: a lane the database does not know is 404 unknown_lane (not diff_disabled), and the use is logged", async () => {
		const url = await startDashboard(["--port", String(freePort())]);
		const response = await fetch(`${url}api/diff?lane=nope`);
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ error: "unknown_lane" });
		expect(await stopDashboard()).toContain("dashboard_request kind=diff");
	});

	test("AC-8: no port in flags or config exits 2; a non-loopback --bind exits 2", async () => {
		expect(await runCli(["dashboard"], { JABBU_HOME: home.dir })).toBe(2);
		expect(await runCli(["dashboard", "--port", "7331", "--bind", "0.0.0.0"], { JABBU_HOME: home.dir })).toBe(2);
		setDashboardConfig({ port: 7331, bind: "0.0.0.0" });
		// The config itself is refused (ConfigError → exit 1) before any port is opened.
		expect(await runCli(["dashboard"], { JABBU_HOME: home.dir })).toBe(1);
	});
});
