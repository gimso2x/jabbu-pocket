// `/usage-jabbu`: the conversation and overall totals come from the local session files.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JabbuConfig } from "../src/config";
import { readBotUsageSummary } from "../src/daemon/bot-driver";

const ORIGIN = "jabbu/work/local-lane";
const SESSION_DIR = `${encodeURIComponent(ORIGIN)}/e1`;

let home: string;
let sessionsRoot: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "bot-usage-"));
	sessionsRoot = join(home, "sessions");
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

const rec = (cost: number, calls = 1) =>
	`${JSON.stringify({
		type: "message",
		message: { role: "assistant", usage: { cost: { total: cost }, input: 100 * calls, output: 50 } },
	})}\n`;

const config = (): JabbuConfig =>
	({ agent: "omp", ompExecutable: "omp-missing", timezone: "Asia/Seoul", homeDir: home }) as unknown as JabbuConfig;

describe("readBotUsageSummary", () => {
	test("a local origin reads its conversation and the overall total from local sessions", async () => {
		const dir = join(sessionsRoot, encodeURIComponent(ORIGIN), "e1");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "s.jsonl"), rec(0.5));
		const summary = await readBotUsageSummary(config(), join(sessionsRoot, SESSION_DIR), sessionsRoot);
		const [conversation, overall] = summary.split("\n");
		expect(conversation).toContain("비용 $0.50");
		expect(overall).toContain("비용 $0.50");
		expect(summary).not.toContain("확인할 수 없습니다");
	});
});
