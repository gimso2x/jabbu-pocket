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
import { isProceduralInterim } from "../src/omp/interim-speech";
import { TOOLCALL_LEAK_NOTICE as NOTICE, stripToolCallMarkup, type ToolcallLeakKind } from "../src/omp/tool-markup";
import { redact } from "../src/redact";
import type { Store } from "../src/store/db";

describe("interim-speech", () => {
	/** `wait` 호출이 붙은 진행 중 메시지(`interimOf`의 `waitNote` 입력 모양). */
	const waitMessage = (text: string): unknown => ({
		role: "assistant",
		stopReason: "toolUse",
		content: [
			{ type: "text", text },
			{ type: "toolCall", name: "wait" },
		],
	});
	/** `ask` 호출이 붙은 진행 중 메시지. */
	const askMessage = (text: string): unknown => ({
		role: "assistant",
		stopReason: "toolUse",
		content: [
			{ type: "text", text },
			{ type: "toolCall", name: "ask" },
		],
	});

	describe("isProceduralInterim", () => {
		test("한국어 순수 절차 중계는 true", () => {
			expect(isProceduralInterim("채널이랑 직전 지시를 더 볼게요")).toBe(true);
			expect(isProceduralInterim("로그부터 확인하겠습니다")).toBe(true);
			expect(isProceduralInterim("설정 파일을 살펴보겠습니다")).toBe(true);
			expect(isProceduralInterim("최근 세션 로그를 조회 중입니다")).toBe(true);
			expect(isProceduralInterim("지금 채널 로그를 읽고 있어요")).toBe(true);
			expect(isProceduralInterim("이제 원인 후보를 볼까")).toBe(true);
			expect(isProceduralInterim("server.ts 파일을 다시 볼게요")).toBe(true);
		});

		test("영어 순수 절차 중계는 true", () => {
			expect(isProceduralInterim("Let me check the logs.")).toBe(true);
			expect(isProceduralInterim("I'll look into the config next.")).toBe(true);
			expect(isProceduralInterim("First, I'll read the driver code.")).toBe(true);
			expect(isProceduralInterim("Now checking the failing lane.")).toBe(true);
			expect(isProceduralInterim("I'm going to inspect the manager state.")).toBe(true);
		});

		test("빈 문자열과 공백만 있는 문자열은 true", () => {
			expect(isProceduralInterim("")).toBe(true);
			expect(isProceduralInterim("   \n\t ")).toBe(true);
		});

		test("발견·결과 보고는 false(그대로 통과)", () => {
			expect(isProceduralInterim("로그에 500이 3분마다 찍혀요")).toBe(false);
			expect(isProceduralInterim("로그에서 500 에러를 발견했습니다")).toBe(false);
			expect(isProceduralInterim("로그를 볼게요… 원인도 찾았습니다")).toBe(false);
			expect(isProceduralInterim("Found the cause: the token expired.")).toBe(false);
		});

		test("절차와 발견이 섞인 문장은 false", () => {
			expect(isProceduralInterim("로그를 봤더니 500이 있어서 원인을 다시 볼게요")).toBe(false);
			expect(isProceduralInterim("설정에 문제가 있는데 다시 확인해 볼게요")).toBe(false);
			expect(isProceduralInterim("쿼터가 곧 소진됩니다. 다음 턴에 다시 확인할게요")).toBe(false);
			expect(isProceduralInterim("로그를 볼게요. Found the cause: token expired.")).toBe(false);
		});

		test("질문과 평가 구문은 false", () => {
			expect(isProceduralInterim("몇 시 로그부터 볼까요?")).toBe(false);
			expect(isProceduralInterim("살펴보니 괜찮네요")).toBe(false);
			expect(isProceduralInterim("Looking good so far")).toBe(false);
			expect(isProceduralInterim("The config looks wrong. I'll check again.")).toBe(false);
			expect(isProceduralInterim("Was the deploy green? Checking.")).toBe(false);
			expect(isProceduralInterim("Let me know if you need anything else")).toBe(false);
			expect(isProceduralInterim("Next, the failing test is in driver.ts.")).toBe(false);
		});
	});

	describe("interimOf suppresses only procedural wait and ask notes", () => {
		test("wait에 붙은 순수 절차 중계는 억제된다", () => {
			const note = "채널 로그와 직전 지시를 조금 더 볼게요";
			expect(isProceduralInterim(note)).toBe(true);
			expect(interimOf(waitMessage(note))).toBeUndefined();
		});

		test("wait에 붙은 발견 보고는 그대로 waitNote로 간다", () => {
			const note = "로그에서 500 에러 3건을 발견했습니다. 원인 후보를 좁혀 갑니다.";
			expect(isProceduralInterim(note)).toBe(false);
			expect(interimOf(waitMessage(note))).toEqual({ kind: "waitNote", text: note });
		});

		test("ask에 붙은 실질 질문은 그대로 waitNote로 간다", () => {
			const note = "어느 쪽으로 진행할까요? A는 빠르고 B는 안전합니다.";
			expect(isProceduralInterim(note)).toBe(false);
			expect(interimOf(askMessage(note))).toEqual({ kind: "waitNote", text: note });
		});

		test("ask에 붙은 순수 절차 중계는 억제된다", () => {
			const note = "선택지 비교를 위해 최근 로그를 다시 볼게요";
			expect(isProceduralInterim(note)).toBe(true);
			expect(interimOf(askMessage(note))).toBeUndefined();
		});

		test("stop 최종 답변은 절차 중계처럼 보여도 answer로 통과한다", () => {
			expect(
				interimOf({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "살펴보겠습니다" }] }),
			).toEqual({ kind: "answer", text: "살펴보겠습니다" });
		});

		test("20자 미만 메모는 내용과 무관하게 억제된다(기존 규칙 유지)", () => {
			expect(interimOf(waitMessage("500 발견"))).toBeUndefined();
		});
	});
});

describe("tool-markup", () => {
	// Bodies a gateway handed back as text instead of structured tool calls (jabbu.db deliveries 5023, 5034, 5061).
	const FULLWIDTH_NO_END =
		'Check passes on the merged tree. Running the conflicted files\' tests.\n<｜tool▁calls__begin｜>bash{"command":"bun test test/reload.test.ts","i":"Testing conflicted files","timeout":900}';
	const STRAY_END_FIRST =
		'<|tool▁call▁end|><|tool▁call▁begin|>bash<|tool▁sep|>{"command":"ls doc/","i":"Locating owner rules doc"}\n\n<|tool▁call▁end|><|tool▁calls▁end|>';
	const TWO_CALLS =
		'<|tool▁call▁begin|>bash<|tool▁sep|>{"command":"git status","i":"Checking worktree"}\n\n<|tool▁call▁begin|>read<|tool▁sep|>{"path":"doc/plans/a.md","i":"Reading spec"}\n\n<|tool▁call▁end|>';
	const DSML =
		'먼저 상태를 봅니다.\n<｜DSML｜tool_calls>\n<｜DSML｜invoke name="bash">\n<｜DSML｜parameter name="command" string="true">git status</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>';

	describe("stripToolCallMarkup", () => {
		test("keeps the prose before a call that has no closing token and drops the rest", () => {
			expect(stripToolCallMarkup(FULLWIDTH_NO_END)).toBe(
				"Check passes on the merged tree. Running the conflicted files' tests.",
			);
		});

		test("a message that is only calls (stray closing token first, several calls) becomes empty", () => {
			expect(stripToolCallMarkup(STRAY_END_FIRST)).toBe("");
			expect(stripToolCallMarkup(TWO_CALLS)).toBe("");
		});

		test("DSML envelopes are cut the same way", () => {
			expect(stripToolCallMarkup(DSML)).toBe("먼저 상태를 봅니다.");
		});

		test("prose after the closing token stays", () => {
			const text = `앞 문장.\n<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>bash<｜tool▁sep｜>{}<｜tool▁call▁end｜><｜tool▁calls▁end｜>\n뒷 문장.`;
			expect(stripToolCallMarkup(text)).toBe("앞 문장.\n\n뒷 문장.");
		});

		test("a command+i JSON trailing prose on the same line is reported as mixed, never cut", () => {
			const kinds: string[] = [];
			const text = '결과: {"command":"bun test","i":1}';
			expect(stripToolCallMarkup(text, ({ kind }) => kinds.push(kind))).toBe(text);
			expect(kinds).toEqual(["mixed"]);
		});

		test("an orphan-cut body whose trailing JSON survives is reported as mixed", () => {
			const kinds: string[] = [];
			const text =
				'tool{"command":"x","i":1}<｜tool▁calls▁end｜> tool{"command":"y","i":2}<｜tool▁calls▁end｜> tail {"command":"z","i":3}';
			expect(stripToolCallMarkup(text, ({ kind }) => kinds.push(kind))).toBe('tail {"command":"z","i":3}');
			expect(kinds).toEqual(["mixed"]);
		});

		test("a trailing __parseError object is mixed, but plain JSON and command-alone are not leaks", () => {
			const kinds = (text: string): string[] => {
				const found: string[] = [];
				stripToolCallMarkup(text, ({ kind }) => found.push(kind));
				return found;
			};
			expect(kinds('결과: {"__parseError":"bad"}')).toEqual(["mixed"]);
			expect(kinds('결과: {"a": 1}')).toEqual([]);
			expect(kinds('결과: {"command":"ls"}')).toEqual([]);
		});

		test("text without tokens is returned unchanged, untrimmed, even when it talks about tool calls", () => {
			const text = "  `tool_calls` 필드와 <tool_call> 태그 설명입니다.\n";
			expect(stripToolCallMarkup(text)).toBe(text);
		});

		test("an orphan closing token cuts its argument JSON and keeps the prose before it", () => {
			expect(stripToolCallMarkup('앞말 {"command":"ls","i":"Locating"}</|tool▁call▁end|>')).toBe("앞말");
			expect(stripToolCallMarkup("앞말<|tool▁call▁end|>")).toBe("앞말");
			expect(stripToolCallMarkup("<|tool▁call▁end|>")).toBe("");
		});

		test("several orphan closing tokens in one body are cut from the right", () => {
			const both = '가{"command":"a","i":1}</|tool▁call▁end|>나{"command":"b","i":2}</|tool▁call▁end|>';
			expect(stripToolCallMarkup(both)).toBe("가나");
		});

		test("#53: many orphan closing tokens cost one pass, not one per brace", () => {
			const braces = "{".repeat(5_000);
			const nasty = braces + "</|tool▁call▁end|>".repeat(1_000);
			const t0 = performance.now();
			expect(stripToolCallMarkup(nasty)).toBe(braces);
			expect(performance.now() - t0).toBeLessThan(200);
		});
	});

	describe("answers drop leaked tool-call markup", () => {
		const assistant = (text: string): OmpEntry => ({
			id: "e",
			type: "message",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
		});

		test("turnAnswerParts keeps the prose and skips a markup-only message", () => {
			expect(turnAnswerParts([assistant(FULLWIDTH_NO_END), assistant(TWO_CALLS)])).toEqual([
				"Check passes on the merged tree. Running the conflicted files' tests.",
			]);
		});

		test("interimOf has no answer for a markup-only message", () => {
			expect(interimOf({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: TWO_CALLS }] })).toBe(
				undefined,
			);
		});
	});
});

describe("toolcall-body-leak", () => {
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
			const mixed = '확인해 보겠습니다.\nbash{"command":"ls","i":"x"}\n결과를 기다립니다.';
			expect(stripToolCallMarkup(mixed)).toBe(mixed);
			expect(leakKinds(mixed)).toEqual(["mixed"]);
			expect(turnAnswerParts([assistant(mixed)])).toEqual([mixed]);
		});

		test("AC-2: plain braces and non-JSON after a name are not a leak", () => {
			for (const text of ["config{ 설명 }", '{"a":1}', "foo {}", "[1,2]"]) expect(stripToolCallMarkup(text)).toBe(text);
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
				driverFactory: (_origin, sessionDir) =>
					new FakeOmpDriver({ respond: () => reply, sessionDir, store: sessions }),
			});
			const id = `leak${++counter}`;
			await mailbox.enqueue({
				platformMessageId: id,
				originKey: CHAT,
				ownerVerified: true,
				text: "일해",
				threadRef: id,
			});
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
			const mixed = '살펴봅니다.\nbash{"command":"ls","i":"x"}\n끝.';
			const bodies = await runTurn(mixed);
			expect(bodies).toEqual([mixed]);
			expect(logLines.find((l) => l.includes("event=toolcall_body_leak"))).toContain("kind=mixed");
		});
	});
});
