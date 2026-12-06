import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { followupCommand, notifyCommand } from "../src/cli/notify";
import { IpcNotListening, startIpcServer } from "../src/daemon/ipc";
import { makeHome, type TestHome } from "./helpers/bot-home";
import { runCliCapture } from "./helpers/daemon-process";

const ORIGIN = "discord/ch/111111111111111111"; // gitleaks:allow (fake snowflake)
const THREAD = "222222222222222222"; // gitleaks:allow (fake snowflake)

let home: TestHome;
let requests: Record<string, unknown>[];
let answer: unknown;
let server: ReturnType<typeof startIpcServer>;

beforeEach(() => {
	home = makeHome("jabbu-notify-cli-");
	requests = [];
	answer = { ok: true, opRef: "notify:abc123", id: 7, nonce: "n", threadRef: "t" };
	server = startIpcServer(join(home.dir, "jabbu.sock"), async (request) => {
		requests.push(request as Record<string, unknown>);
		return answer;
	});
});

afterEach(async () => {
	await server.stop();
	home.remove();
});

describe("notify", () => {
	test("sends the IPC notify op and prints the opRef", async () => {
		const run = await runCliCapture(home.dir, [
			"notify",
			"--origin",
			ORIGIN,
			"--thread",
			THREAD,
			"--text",
			"[진행] 2/5 테스트 통과",
			"--stamp",
			"20261207-120000",
		]);
		expect(run).toEqual({ code: 0, stdout: "notify:abc123\n", stderr: "" });
		expect(requests).toEqual([
			{ op: "notify", origin: ORIGIN, thread: THREAD, text: "[진행] 2/5 테스트 통과", stamp: "20261207-120000" },
		]);
	});

	test.each(["2026-12-07", "20261207120000", "abc", ""])(
		"a --stamp of %p is refused before anything is sent",
		async (stamp) => {
			const run = await runCliCapture(home.dir, ["notify", "--origin", ORIGIN, "--text", "x", "--stamp", stamp]);
			expect(run.code).toBe(2);
			expect(requests).toEqual([]);
		},
	);

	test("a missing or blank --text is a usage error", async () => {
		expect((await runCliCapture(home.dir, ["notify", "--origin", ORIGIN])).code).toBe(2);
		expect((await runCliCapture(home.dir, ["notify", "--origin", ORIGIN, "--text", "  "])).code).toBe(2);
		expect(requests).toEqual([]);
	});

	test("a daemon refusal is exit 1 with its reason on stderr", async () => {
		answer = { ok: false, error: "notify thread is not a message id: x" };
		const run = await runCliCapture(home.dir, ["notify", "--origin", ORIGIN, "--thread", "x", "--text", "t"]);
		expect(run.code).toBe(1);
		expect(run.stdout).toBe("");
		expect(run.stderr).toContain("notify thread is not a message id");
	});

	test("with no daemon it tries every 2 seconds for at most 3 minutes, then fails", async () => {
		let now = 1_000_000;
		const sleeps: number[] = [];
		let calls = 0;
		const code = await notifyCommand(["--origin", ORIGIN, "--text", "t"], home.dir, {
			call: async () => {
				calls += 1;
				throw new IpcNotListening("nothing listens");
			},
			sleep: async (ms) => {
				sleeps.push(ms);
				now += ms;
			},
			now: () => now,
		});
		expect(code).toBe(1);
		expect(new Set(sleeps)).toEqual(new Set([2_000]));
		expect(calls).toBe(sleeps.length + 1);
		expect(sleeps.length * 2_000).toBeLessThanOrEqual(180_000);
		expect(sleeps.length * 2_000).toBeGreaterThan(170_000);
	});
});

describe("followup", () => {
	test("arm sends the op with the ttl and prints the id", async () => {
		const run = await runCliCapture(home.dir, [
			"followup",
			"arm",
			"--origin",
			ORIGIN,
			"--thread",
			THREAD,
			"--label",
			"코드 지도",
			"--ttl-min",
			"90",
		]);
		expect(run).toEqual({ code: 0, stdout: "7\n", stderr: "" });
		expect(requests).toEqual([{ op: "followup_arm", origin: ORIGIN, thread: THREAD, label: "코드 지도", ttlMin: 90 }]);
	});

	test("arm refused by the daemon (a DM, no thread) exits 1", async () => {
		answer = { ok: false, error: "followup arm needs a server thread: a DM has none" };
		const run = await runCliCapture(home.dir, [
			"followup",
			"arm",
			"--origin",
			"discord/dm/123456789012345678",
			"--label",
			"x",
		]);
		expect(run.code).toBe(1);
		expect(run.stderr).toContain("a DM has none");
	});

	test("disarm sends the numeric id; arm and disarm reject malformed arguments", async () => {
		expect(await followupCommand(["disarm", "7"], home.dir)).toBe(0);
		expect(requests).toEqual([{ op: "followup_disarm", id: 7 }]);
		expect(await followupCommand(["disarm", "abc"], home.dir)).toBe(2);
		expect(await followupCommand(["disarm"], home.dir)).toBe(2);
		expect(await followupCommand(["arm", "--origin", ORIGIN, "--label", "x", "--ttl-min", "1.5"], home.dir)).toBe(2);
		expect(await followupCommand(["bogus"], home.dir)).toBe(2);
		expect(requests).toHaveLength(1);
	});
});

describe("inject --followup-id", () => {
	test("is sent as a number; a non-numeric id is a usage error", async () => {
		const run = await runCliCapture(home.dir, [
			"inject",
			"--origin",
			ORIGIN,
			"--thread",
			THREAD,
			"--as-owner",
			"--text",
			"[자동 후속] 끝",
			"--followup-id",
			"7",
		]);
		expect(run.code).toBe(0);
		expect(requests[0]).toMatchObject({ op: "inject", followupId: 7, thread: THREAD });
		const bad = await runCliCapture(home.dir, [
			"inject",
			"--origin",
			ORIGIN,
			"--as-owner",
			"--text",
			"x",
			"--followup-id",
			"x",
		]);
		expect(bad.code).toBe(2);
		expect(requests).toHaveLength(1);
	});
});
