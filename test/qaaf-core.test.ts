import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	normalizeInbound,
	originKeyForMessage,
	parseThreadRef,
	TOP_LEVEL_TS,
	threadRefOf,
} from "../src/core/normalize";
import { chatOriginKey, parseChatOrigin } from "../src/core/origin-key";
import { AgyOmpDriver } from "../src/omp/agy-driver";
import type { OmpFinal } from "../src/omp/driver";
import { MAX_RPC_FRAME_BYTES, RpcProtocolError, readLines } from "../src/omp/rpc-stream";
import { checkOmpRuntime, checkOmpRuntimeSync } from "../src/omp/runtime-check";
import { isTransientSpawnError } from "../src/omp/runtime-problem";
import { healSessionModelFile } from "../src/omp/session-heal";
import { parseBranchBase } from "../src/tasks/base-ref";
import { TaskSpecError } from "../src/tasks/spec-error";
import { BOT, OWNER } from "./helpers/bot-home";

const CH = "300000000000000001";
const TS = "1800000000000100";
const inbound = {
	userId: OWNER,
	botUserId: BOT,
	ownerUserId: OWNER,
	text: "요약해 줘",
	quoted: [] as string[],
	channel: CH,
	ts: TS,
	platform: "discord" as const,
};

describe("chat origin keys", () => {
	test("an id outside the platform grammar is refused: its key would never parse back, or read as another origin", () => {
		// `1/t/2` as a conversation id used to build `discord/ch/1/t/2`, the key of channel 1's thread 2.
		expect(() => chatOriginKey({ platform: "discord", kind: "ch", conversationId: "1/t/2" })).toThrow();
		expect(() => chatOriginKey({ platform: "discord", kind: "ch", conversationId: CH, threadId: "t/2" })).toThrow();
		expect(() => chatOriginKey({ platform: "web", kind: "dm", conversationId: "123" })).toThrow();
		expect(() => originKeyForMessage(CH, "channel", "1/t/2", undefined, "질문", "discord")).toThrow();
		expect(() => normalizeInbound({ ...inbound, channel: "1/t/2", channelType: "channel" })).toThrow();
	});

	test("an id inside the grammar still builds the key that parses back", () => {
		const ref = { platform: "discord" as const, kind: "ch" as const, conversationId: CH, threadId: "1001" };
		const key = chatOriginKey(ref);
		expect(key).toBe(`discord/ch/${CH}/t/1001`);
		expect(parseChatOrigin(key)).toEqual(ref);
	});
});

describe("thread refs", () => {
	test("a channel holding ':' is refused: the ref would read back as another channel and thread ts", () => {
		// `C:1` with `123` used to build `C:1:123`, which reads back as channel `C` with thread ts `1:123`.
		expect(() => threadRefOf("C:1", "123")).toThrow();
		expect(() => threadRefOf("", "123")).toThrow();
		expect(() => threadRefOf(CH, "")).toThrow();
	});

	test("a thread ts holding ':' and the top-level marker read back unchanged", () => {
		expect(parseThreadRef(threadRefOf(CH, "2:3"))).toEqual({ channel: CH, threadTs: "2:3" });
		const top = threadRefOf(CH, TOP_LEVEL_TS);
		expect(top).toBe(`${CH}:-`);
		expect(parseThreadRef(top)).toEqual({ channel: CH, threadTs: TOP_LEVEL_TS });
	});

	test("an empty threadTs is a root for the thread ref too, as it already is for the origin key", () => {
		const r = normalizeInbound({ ...inbound, channelType: "channel", threadTs: "" });
		expect(r.accept && r.inbound).toMatchObject({
			originKey: `discord/ch/${CH}/t/${TS}`,
			threadRef: `${CH}:${TS}`,
		});
	});
});

/** Temp homes of this file's children and files; removed together when the last test is done. */
const tempDirs: string[] = [];
afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (prefix: string): string => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};

describe("agy driver stop()", () => {
	/** A driver on the fake agy child (`test/helpers/fake-agy.ts`), in a temp home of its own. */
	function makeDriver(): AgyOmpDriver {
		const root = tempDir("jabbu-agy-stop-");
		const executable = join(root, "bin", "agy");
		mkdirSync(join(root, "bin"));
		writeFileSync(
			executable,
			`#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "helpers", "fake-agy.ts")}" "$@"\n`,
		);
		chmodSync(executable, 0o755);
		const logFile = join(root, "fake-agy.log");
		writeFileSync(logFile, "");
		return new AgyOmpDriver({
			agyExecutable: executable,
			cwd: join(root, "ws"),
			sessionDir: join(root, "sessions"),
			env: { FAKE_AGY_LOG: logFile },
			baseEnv: { HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin" },
			startupTimeoutMs: 10_000,
		});
	}

	test("a running turn gets its final first, then the child is ended", async () => {
		const driver = makeDriver();
		const finals: OmpFinal[] = [];
		driver.onFinal((final) => finals.push(final));
		await driver.start();
		await driver.openSession();
		// "@hold" keeps the prompt open until session/cancel: the turn is running when stop() comes.
		const opRef = await driver.prompt("@hold");
		await driver.stop();
		expect(finals).toEqual([{ opRef, status: "aborted", text: "", error: "driver stopped" }]);
		expect(driver.pid).toBeUndefined();
	});

	test("a queued steer dropped by stop() is on that final once", async () => {
		const driver = makeDriver();
		const finals: OmpFinal[] = [];
		driver.onFinal((final) => finals.push(final));
		await driver.start();
		await driver.openSession();
		const opRef = await driver.prompt("@hold");
		await driver.steer("more");
		await driver.stop();
		expect(finals).toEqual([
			{ opRef, status: "aborted", text: "", error: "driver stopped (steer 1건 미전달)", droppedSteers: 1 },
		]);
	});
});

describe("omp runtime check", () => {
	test("a spawn failure is remembered: the next check returns the same verdict instead of spawning again", async () => {
		// A directory passes the identity check (realpath, X_OK, stat) but cannot be run.
		const dir = tempDir("jabbu-runtime-check-");
		const first = await checkOmpRuntime(dir);
		expect(first?.code).toBe("omp_executable_missing");
		expect(first?.detail).toMatch(/^error=EACCES /);
		expect(await checkOmpRuntime(dir)).toBe(first);
		const sync = checkOmpRuntimeSync(dir);
		expect(sync).toBe(first);
	});

	test("only an errno that may clear by itself is not a verdict to remember", () => {
		const spawnError = (code: string) => Object.assign(new Error("spawn failed"), { code });
		for (const code of ["EAGAIN", "EMFILE", "ENFILE", "ENOMEM"])
			expect(isTransientSpawnError(spawnError(code))).toBe(true);
		for (const code of ["ENOENT", "EACCES", "E2BIG"]) expect(isTransientSpawnError(spawnError(code))).toBe(false);
		expect(isTransientSpawnError(new Error("spawn failed"))).toBe(false);
	});
});

describe("session model heal", () => {
	test("a line re-serialized as a whole keeps its CRLF ending", () => {
		const dir = tempDir("jabbu-heal-");
		const file = join(dir, "s.jsonl");
		const untouched = `{"type":"model_change","model":"dead/m","note":"dead/m"}`;
		// The needle `"model":"dead/m"` occurs twice in the target line, so the heal re-serializes the whole record.
		const target = `{"type":"model_change","model":"dead/m","meta":{"model":"dead/m"}}`;
		writeFileSync(file, `${untouched}\r\n${target}\r\n`);
		expect(healSessionModelFile(file, "live/m", join(dir, "backup"))).toEqual({
			file,
			from: "dead/m",
			to: "live/m",
		});
		const healed = readFileSync(file, "utf8").split("\n");
		// Two lines and the empty text after the final `\n`.
		expect(healed).toHaveLength(3);
		expect(healed[0]).toBe(`${untouched}\r`);
		expect(JSON.parse(healed[1] ?? "")).toEqual({ type: "model_change", model: "live/m", meta: { model: "dead/m" } });
		expect(healed[1]?.endsWith("\r")).toBe(true);
	});
});

describe("RPC stream lines", () => {
	test("a line whose newline has not arrived past the frame cap is refused without claiming there is none", async () => {
		// 17 × 64 KiB of one line; the newline would come in a later chunk that never arrives.
		const chunk = new TextEncoder().encode("x".repeat(65_536));
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (let i = 0; i < 17; i++) controller.enqueue(chunk);
			},
		});
		const lines: string[] = [];
		let error: unknown;
		try {
			for await (const line of readLines(stream)) lines.push(line);
		} catch (caught) {
			error = caught;
		}
		expect(lines).toEqual([]);
		expect(error).toBeInstanceOf(RpcProtocolError);
		expect((error as Error).message).toBe(`line over ${MAX_RPC_FRAME_BYTES} bytes with no newline so far`);
	});
});

describe("task branch and base", () => {
	test("a branch or base shaped like a secret is refused at registration", () => {
		expect(() => parseBranchBase({ branch: "feat/xoxb-TEST-0" })).toThrow(TaskSpecError);
		expect(() => parseBranchBase({ branch: "task/T-1", base: "sk-TEST-0000000000000000" })).toThrow(/taskSpec\.base/);
		// Plain refs are trimmed and kept as given.
		expect(parseBranchBase({ branch: " task/T-1 ", base: " main " })).toEqual({ branch: "task/T-1", base: "main" });
		expect(parseBranchBase({})).toEqual({});
	});
});
