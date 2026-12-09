import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OriginMailbox } from "../src/core/mailbox";
import { openBotStore, sessionDirFor } from "../src/core/origin";
import { buildUnreportedTurnNotice, lastTurnUtterance } from "../src/lanes/turn-utterance";
import { createLogger } from "../src/log";
import { interimOf, turnAnswerParts } from "../src/omp/answers";
import type { OmpEntry } from "../src/omp/driver";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { TOOLCALL_LEAK_NOTICE as NOTICE, stripToolCallMarkup, type ToolcallLeakKind } from "../src/omp/tool-markup";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";

// Bodies the gateway model wrote as chat text (the DB originals of ttungi deliveries 613, 614, 620; 614's elided middle filled in).
const D613 =
	'{"command":"ls -la ~/.omp/agent/extensions/; ls ~/scripts ~/tools | head -40","i":"확장 링크·스크립트","__parseError":"test"}</｜tool▁call▁end｜>';
const D614 =
	'{"command":"cd ~/.omp/agent && sqlite3 skill-descriptions.db .schema","i":"스킬 DB 스키마"}</｜tool▁call▁end｜>';
const D620 =
	'bash{"command":"ls -la /tmp/hygsand/home/.omp/agent/managed-skills/ 2>&1 | head -20","i":"이동 상태 정밀 확인"}';

const leakKinds = (text: string): ToolcallLeakKind[] => {
	const kinds: ToolcallLeakKind[] = [];
	stripToolCallMarkup(text, ({ kind }) => kinds.push(kind));
	return kinds;
};

const assistant = (text: string): OmpEntry => ({
	id: "e",
	type: "message",
	message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
});
const stopMessage = (text: string) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] });

describe("toolcall body leak: detection", () => {
	test("AC-1: the DB originals 613, 614 and 620 become the notice", () => {
		expect(stripToolCallMarkup(D613)).toBe(NOTICE);
		expect(stripToolCallMarkup(D614)).toBe(NOTICE);
		expect(stripToolCallMarkup(D620)).toBe(NOTICE);
		expect(leakKinds(D613)).toEqual(["orphan_end"]);
		expect(leakKinds(D620)).toEqual(["name_json"]);
		expect(leakKinds('{"command":"ls","i":"x"}')).toEqual(["command_i"]);
		expect(leakKinds('  {"__parseError":"bad"}\n')).toEqual(["parse_error"]);
	});

	test("AC-1: the final answer and the interim path send the notice, not the original", () => {
		for (const body of [D613, D614, D620]) {
			expect(turnAnswerParts([assistant(body)])).toEqual([NOTICE]);
			expect(interimOf(stopMessage(body))).toEqual({ kind: "answer", text: NOTICE });
		}
	});

	test("a closing token without an opening one also cuts the argument JSON from mixed text", () => {
		const out = stripToolCallMarkup(`먼저 확인합니다.\nbash{"command":"ls","i":"x"}</｜tool▁call▁end｜>\n끝.`);
		expect(out).toBe("먼저 확인합니다.\n\n끝.");
		expect(stripToolCallMarkup("앞 </｜tool▁call▁end｜> 뒤")).toBe("앞  뒤");
	});

	test("AC-2: command alone, fenced and inline-code JSON, and prose with a leak stay as they are", () => {
		const alone = '{"command":"ls -la"}';
		const fenced = '예시:\n```json\n{"command":"ls","i":"x"}\n```';
		const tilde = '~~~\n{"__parseError":"x"}\n~~~';
		const inline = '`{"command":"ls","i":"x"}`';
		for (const text of [alone, fenced, tilde, inline]) {
			expect(stripToolCallMarkup(text)).toBe(text);
			expect(leakKinds(text)).toEqual([]);
		}
		const mixed = '확인 결과: {"command":"ls","i":"x"}\n결과를 기다립니다.';
		expect(stripToolCallMarkup(mixed)).toBe(mixed);
		expect(leakKinds(mixed)).toEqual(["mixed"]);
		expect(turnAnswerParts([assistant(mixed)])).toEqual([mixed]);
	});

	test("a tool-call line of its own among prose is cut; a plain name{json} line stays", () => {
		const text = '확인해 보겠습니다.\nbash{"command":"ls","i":"x"}\n결과를 기다립니다.';
		expect(stripToolCallMarkup(text)).toBe("확인해 보겠습니다.\n결과를 기다립니다.");
		expect(leakKinds(text)).toEqual(["leak_line"]);
		expect(turnAnswerParts([assistant(text)])).toEqual(["확인해 보겠습니다.\n결과를 기다립니다."]);
		const evalLine = 'Let me check.\neval{"code":"print(1)","language":"js","title":"t"}';
		expect(stripToolCallMarkup(evalLine)).toBe("Let me check.");
		const plain = '설정 예시입니다.\nconfig{"a":1}';
		expect(stripToolCallMarkup(plain)).toBe(plain);
		expect(stripToolCallMarkup('bash{"command":"ls","i":"a"}\nread{"path":"x","i":"b"}')).toBe(NOTICE);
	});

	test("AC-2: plain braces and non-JSON after a name are not a leak", () => {
		for (const text of ["config{ 설명 }", '{"a":1}', "foo {}", "[1,2]", 'plain","note":"ok"}'])
			expect(stripToolCallMarkup(text)).toBe(text);
	});

	test("truncated JSON string tail from eval/bash becomes the notice", () => {
		const truncated =
			'(wt)/src/dashboard/approval-action-client.ts`);\\nprint(body);","language":"js","timeout":30,"title":"Print source"}';
		expect(stripToolCallMarkup(truncated)).toBe(NOTICE);
		expect(leakKinds(truncated)).toEqual(["truncated_json"]);
	});

	test("corrupted DeepSeek cend/newline token cuts a following leaked call while keeping leading prose", () => {
		const corrupted =
			'Behavior matches the original.<｜\n\n｜tool▁calls▁cend｜>\nbash{"command":"bun test","i":"Find duplicates"}';
		expect(stripToolCallMarkup(corrupted)).toBe("Behavior matches the original.");
		expect(stripToolCallMarkup("18 bytes는 얇습니다.<｜\n｜tool▁calls▁begin｜>\n")).toBe("18 bytes는 얇습니다.");
	});

	test("repeated-calls typo token cuts a following leaked call", () => {
		const text = 'Tests pass.<｜tool▁calls▁calls▁end｜>\nbash{"command":"bun test","i":"Run tests"}';
		expect(stripToolCallMarkup(text)).toBe("Tests pass.");
	});

	test("bare <｜tool▁call｜> / <｜tool▁calls｜> opener cuts the call after it", () => {
		const call = 'eval{"code":"const wt = 1;\\nprint(wt)","language":"js","timeout":120,"title":"Run tests"}';
		expect(stripToolCallMarkup(`<｜tool▁call｜>${call}`)).toBe("");
		expect(stripToolCallMarkup(`Checking now.<｜tool▁call｜>${call}`)).toBe("Checking now.");
		expect(stripToolCallMarkup(`Checking now.\n<｜tool▁calls｜>${call}`)).toBe("Checking now.");
	});

	test("token with a dropped leading pipe, and a token cut off at the end, are removed", () => {
		expect(stripToolCallMarkup("게이트 상태를 측정하겠습니다.<\n\ntool▁calls▁begin｜>")).toBe(
			"게이트 상태를 측정하겠습니다.",
		);
		expect(stripToolCallMarkup("스크립트를 확정합니다.<｜")).toBe("스크립트를 확정합니다.");
	});

	test("tool tokens named in prose without pipes stay", () => {
		const text = "DeepSeek은 tool_call 토큰과 <tool▁call> 같은 표식을 씁니다.";
		expect(stripToolCallMarkup(text)).toBe(text);
	});
});

describe("toolcall body leak: lane notice and steer pointer", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-leak-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("AC-3: the last utterance and the unreported notice carry no leak original", () => {
		const sessionDir = join(dir, "sess");
		mkdirSync(sessionDir);
		writeFileSync(
			join(sessionDir, "s.jsonl"),
			`${JSON.stringify({ id: "e1", type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: D620 }] } })}\n`,
		);
		const utterance = lastTurnUtterance(sessionDir);
		expect(utterance).toBe(NOTICE);
		const notice = buildUnreportedTurnNotice({ title: "작업" }, utterance);
		expect(notice).not.toContain("ls -la");
		expect(notice).toContain(NOTICE);
	});
});

describe("toolcall body leak: mailbox", () => {
	const CHAT = "discord/dm/200000000000000015";
	const clock = { t: 100 * 86_400_000, now: () => clock.t };
	let dir: string;
	let store: Store;
	let raw: Database;
	let logLines: string[];
	let mailbox: OriginMailbox | undefined;
	let counter = 0;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-leak-mb-"));
		store = openBotStore(join(dir, "jabbu.db"), clock, "Asia/Seoul");
		raw = new Database(join(dir, "jabbu.db"));
		logLines = [];
	});
	afterEach(async () => {
		await mailbox?.close();
		mailbox = undefined;
		raw.close();
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});

	async function runTurn(reply: string): Promise<string[]> {
		const sessions = new FakeSessionStore();
		const done = Promise.withResolvers<void>();
		mailbox = new OriginMailbox({
			timezone: "Asia/Seoul",
			originKey: CHAT,
			store,
			clock,
			log: createLogger({
				sink: (line) => {
					logLines.push(line);
					if (line.includes("event=turn_completed")) done.resolve();
				},
				clock,
				redact,
			}),
			statusProvider: () => "status: ok",
			sessionDirFor: (key, epoch) => sessionDirFor(join(dir, "sessions"), key, epoch),
			driverFactory: (_origin, sessionDir) => new FakeOmpDriver({ respond: () => reply, sessionDir, store: sessions }),
		});
		const id = `leak${++counter}`;
		await mailbox.enqueue({ platformMessageId: id, originKey: CHAT, ownerVerified: true, text: "일해", threadRef: id });
		await done.promise;
		return (raw.query("SELECT body FROM deliveries ORDER BY rowid").all() as { body: string }[]).map((r) => r.body);
	}

	test("AC-1/AC-3/AC-4: a leaked body goes out as the notice once, with no answerEmpty text", async () => {
		const bodies = await runTurn(D613);
		expect(bodies).toEqual([NOTICE]);
		expect(bodies.join("\n")).not.toContain("(응답 없음)");
		expect(bodies.join("\n")).not.toContain("ls -la");
	});

	test("AC-4: toolcall_body_leak logs origin, thread, length, kind and at most 300 masked characters", async () => {
		const long = `bash{"command":"echo ${"a".repeat(400)} sk-ant-TESTSECRET0123456789abcdefghij","i":"x"}`;
		await runTurn(long);
		const line = logLines.find((l) => l.includes("event=toolcall_body_leak"));
		expect(line).toBeDefined();
		expect(line).toContain(`origin=${CHAT}`);
		expect(line).toContain("thread=");
		expect(line).toContain(`chars=${long.length}`);
		expect(line).toContain("kind=name_json");
		expect(line).not.toContain("TESTSECRET");
		expect(line).not.toContain("a".repeat(301));
	});

	test("AC-2: a mixed body goes out untouched and is only logged", async () => {
		const mixed = '살펴봅니다: {"command":"ls","i":"x"}\n끝.';
		const bodies = await runTurn(mixed);
		expect(bodies).toEqual([mixed]);
		expect(logLines.find((l) => l.includes("event=toolcall_body_leak"))).toContain("kind=mixed");
	});

	test("a tool-call line of its own is cut from the delivered body and logged", async () => {
		const bodies = await runTurn('살펴봅니다.\nbash{"command":"ls","i":"x"}\n끝.');
		expect(bodies).toEqual(["살펴봅니다.\n끝."]);
		expect(logLines.find((l) => l.includes("event=toolcall_body_leak"))).toContain("kind=leak_line");
	});
});
