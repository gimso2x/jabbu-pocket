// `/usage-jabbu` on a remote lane: the conversation totals come from the host's remote session dir, and the overall
// totals add each dispatch host's lane sessions; an unreachable host is unverified, never $0.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { botUsageProvider, readBotUsageSummary } from "../src/daemon/bot-driver";
import type { ProcessRunner } from "../src/dispatch/omp";
import { realProcessRunner } from "../src/dispatch/omp";
import type { LaneRow } from "../src/lanes/status";
import type { Store } from "../src/store/db";

const ORIGIN = "jabbu/work/remote-lane";
const SESSION_DIR = `${encodeURIComponent(ORIGIN)}/e1`;

let home: string;
let sessionsRoot: string;
let remoteRoot: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "bot-usage-remote-"));
	sessionsRoot = join(home, "sessions");
	remoteRoot = mkdtempSync(join(tmpdir(), "bot-usage-remote-host-"));
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
	rmSync(remoteRoot, { recursive: true, force: true });
});

const rec = (cost: number, calls = 1) =>
	`${JSON.stringify({
		type: "message",
		message: { role: "assistant", usage: { cost: { total: cost }, input: 100 * calls, output: 50 } },
	})}\n`;

/** The fake ssh: the stdin program runs with the local `python3 -`, ignoring the ssh target. */
const fakeSsh: ProcessRunner = async (_cmd, opts) =>
	realProcessRunner(["python3", "-"], { stdin: opts.stdin, stdoutCap: opts.stdoutCap, timeoutMs: 30_000 });

function config(hosts?: Record<string, { ssh: string; runtime: string; laneSessionRoot?: string }>): JabbuConfig {
	return {
		agent: "omp",
		ompExecutable: "omp-missing",
		timezone: "Asia/Seoul",
		homeDir: home,
		...(hosts === undefined ? {} : { dispatchHosts: hosts }),
	} as unknown as JabbuConfig;
}

function writeLocal(cost: number): string {
	const dir = join(sessionsRoot, encodeURIComponent(ORIGIN), "e1");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "s.jsonl"), rec(cost));
	return join(dir, "s.jsonl");
}

function writeRemote(cost: number): string {
	const dir = join(remoteRoot, ORIGIN, "e1");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "s.jsonl"), rec(cost));
	return join(dir, "s.jsonl");
}

describe("readBotUsageSummary with a remote lane (r63 remote-primitives F3)", () => {
	test("a remote lane's conversation comes from the host, overall adds the host's sessions", async () => {
		writeLocal(0.5);
		writeRemote(1.5);
		const summary = await readBotUsageSummary(
			config({ node2: { ssh: "node2", runtime: "ssh-omp", laneSessionRoot: remoteRoot } }),
			join(sessionsRoot, SESSION_DIR),
			sessionsRoot,
			{
				lane: { sshTarget: "node2", remoteSessionDir: join(remoteRoot, ORIGIN, "e1") },
				hosts: [{ sshTarget: "node2", laneSessionRoot: remoteRoot }],
				run: fakeSsh,
			},
		);
		const [conversation, overall] = summary.split("\n");
		expect(conversation).toContain("모델 호출 1회");
		expect(conversation).toContain("비용 $1.50");
		expect(overall).toContain("모델 호출 2회");
		expect(overall).toContain("비용 $2.00");
		expect(summary).not.toContain("확인할 수 없습니다");
	});

	test("a local origin still reads locally, with no remote hosts to add", async () => {
		writeLocal(0.5);
		const summary = await readBotUsageSummary(config(), join(sessionsRoot, SESSION_DIR), sessionsRoot);
		const [conversation, overall] = summary.split("\n");
		expect(conversation).toContain("비용 $0.50");
		expect(overall).toContain("비용 $0.50");
		expect(summary).not.toContain("확인할 수 없습니다");
	});

	test("an unreachable host is unverified, never $0", async () => {
		writeLocal(0.5);
		writeRemote(1.5);
		const summary = await readBotUsageSummary(
			config({ node2: { ssh: "node2", runtime: "ssh-omp", laneSessionRoot: remoteRoot } }),
			join(sessionsRoot, SESSION_DIR),
			sessionsRoot,
			{
				lane: { sshTarget: "node2", remoteSessionDir: join(remoteRoot, ORIGIN, "e1") },
				hosts: [{ sshTarget: "node2", laneSessionRoot: remoteRoot }],
				run: async () => {
					throw new Error("ssh: connect to host node2: no route");
				},
			},
		);
		const [conversation, overall] = summary.split("\n");
		expect(conversation).toBe("이 대화: 원격 비용을 확인할 수 없습니다");
		expect(overall).toContain("비용 $0.50");
		expect(overall).toContain("다음 호스트의 비용은 확인할 수 없습니다: node2");
	});
});

describe("botUsageProvider (r63 remote-primitives F3)", () => {
	test("a remote lane origin resolves its host target from the live store", async () => {
		writeLocal(0.5);
		writeRemote(1.5);
		const lane = {
			name: "L-20270115-01",
			originKey: ORIGIN,
			meta: {
				startedAt: 0,
				lastProgressAt: 0,
				steerSeq: 0,
				host: "node2",
				remoteSessionDir: join(remoteRoot, ORIGIN, "e1"),
			},
		} as unknown as LaneRow;
		const store = {
			getOrigin: () => ({ sessionDir: join(sessionsRoot, SESSION_DIR) }),
			getLaneByOrigin: () => lane,
		} as unknown as Pick<Store, "getOrigin" | "getLaneByOrigin">;
		const provider = botUsageProvider(
			() => config({ node2: { ssh: "node2", runtime: "ssh-omp", laneSessionRoot: remoteRoot } }),
			store,
			sessionsRoot,
			fakeSsh,
		);
		const summary = await provider(ORIGIN);
		expect(summary.split("\n")[0]).toContain("비용 $1.50");
		expect(summary.split("\n")[1]).toContain("비용 $2.00");
	});
});
