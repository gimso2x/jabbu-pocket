/*
 * Tool arguments are shown as one JSON line in several places. Secrets are masked per string before serializing
 * (an escaped line break or quote hides a secret's edge), and a value under a credential name is masked too.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarizeEntry } from "../src/cli/session-lines";
import { LiveTurn } from "../src/core/live-turn";
import { createStuckDetector, STUCK_STEER_AT, type StuckHit } from "../src/core/stuck";
import { summarizeStuckArgs } from "../src/core/stuck-format";
import { readAgyConversation } from "../src/dashboard/agy-conversation";
import { conversationFromRecords } from "../src/dashboard/thread-conversation";
import { readTranscript } from "../src/dashboard/trace-transcript";

const dir = mkdtempSync(join(tmpdir(), "tool-args-redaction-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const AT = "2026-01-01T00:00:00.000Z";
let files = 0;

function jsonl(records: unknown[]): string {
	const file = join(dir, `${files++}.jsonl`);
	writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
	return file;
}

const assistant = (args: unknown) => ({
	type: "message",
	id: "a",
	timestamp: AT,
	message: { role: "assistant", content: [{ type: "toolCall", id: "t", name: "eval", arguments: args }] },
});

function summaryOfTurns(turns: ReadonlyArray<{ parts: ReadonlyArray<object> }>): string {
	for (const turn of turns) {
		for (const part of turn.parts) {
			if ("summary" in part && typeof part.summary === "string") return part.summary;
		}
	}
	throw new Error("no tool part");
}

/** The text each real entry point shows for one tool call with `args`. */
const SITES: Array<[string, (args: Record<string, unknown>) => string]> = [
	["web conversation", (args) => summaryOfTurns(conversationFromRecords([assistant(args)], true).turns)],
	[
		"agy conversation",
		(args) =>
			summaryOfTurns(
				readAgyConversation(
					jsonl([
						{ type: "PLANNER_RESPONSE", step_index: 1, created_at: AT, tool_calls: [{ name: "run", args }] },
					]),
				).turns,
			),
	],
	[
		"trace",
		(args) => {
			const from = Date.parse(AT) - 1000;
			const window = { from, to: from + 60_000, live: false, origin: from };
			const span = readTranscript(jsonl([assistant(args)]), window).spans.find((s) => s.kind === "tool");
			return span?.argsPreview ?? "";
		},
	],
	["lanes watch", (args) => summarizeEntry(assistant(args), "UTC").join("\n")],
	["repeat warning", (args) => summarizeStuckArgs(args) ?? ""],
	[
		"live view",
		(args) => {
			const live = new LiveTurn({ now: () => 0 }, "m1");
			live.feed({
				type: "message_update",
				message: { role: "assistant", content: [{ type: "toolCall", id: "t", name: "eval", arguments: args }] },
			});
			return live.view()?.toolCalls[0]?.summary ?? "";
		},
	],
];

// Fake values, assembled at run time.
const BODY = ["TEST", "0123456789abcdefghij"].join("");
const SK = ["sk", "ant", "api03", BODY].join("-");
const HF = ["hf", BODY].join("_");
const PW = ["Zx9kQ2", "mNp4vT"].join("");
const DIGITS = Number(["9182", "73645"].join(""));

const SECRETS: Array<[string, Record<string, unknown>, string]> = [
	["a key after a newline", { code: `x = 1\n${SK}` }, BODY],
	["a key after a tab", { code: `a\t${HF}` }, BODY],
	["a key after a quote and a newline", { code: `say("\n${HF}")` }, BODY],
	["export PASSWORD inside a string", { Script: `export PASSWORD="${PW}"` }, PW],
	["a PASSWORD value", { PASSWORD: PW }, PW],
	["a nested API_KEY value", { env: { API_KEY: PW } }, PW],
	["a password in an array of objects", { list: [{ password: PW }] }, PW],
	["an authorization value", { headers: { Authorization: `Bearer ${BODY}` } }, BODY],
	["a number under a secret name", { password: DIGITS }, String(DIGITS)],
	["an object under a secret name", { client_secret: { value: PW } }, PW],
	["a list under a secret name", { secret: [PW] }, PW],
	["a secret used as an object key", { seen: { [SK]: 1 } }, BODY],
];

test("agy conversation masks a secret inside an already JSON-quoted value", () => {
	const agy = new Map(SITES).get("agy conversation");
	const shown = agy?.({ Script: JSON.stringify(`x = 1\n${SK}`) }) ?? "";
	expect(shown).toContain("[REDACTED]");
	expect(shown).not.toContain(BODY);
});

describe.each(SITES)("%s", (_site, show) => {
	test.each(SECRETS)("masks %s", (_case, args, secret) => {
		const shown = show(args);
		expect(shown).toContain("[REDACTED]");
		expect(shown).not.toContain(secret);
	});
});

const ORDINARY = {
	path: "src/a.ts",
	max_tokens: 100000000,
	keyword: "abcdefghij",
	list: [true, null],
	password: "short",
};
// Keys named like a credential only in part keep their values.
const NEAR_MISS = { token_count: 123456789, secrets: "abcdefghij", DB_PASSWORD_FILE: "/run/abcdefgh" };

const PLAIN_JSON = JSON.stringify(ORDINARY);
const PLAIN_SORTED = [
	'{"keyword":"abcdefghij","list":[true,null],',
	'"max_tokens":100000000,"password":"short","path":"src/a.ts"}',
].join("");
const PLAIN_TRACE = [
	"path: src/a.ts · max_tokens: 100000000 · keyword: abcdefghij",
	" · list: [true,null] · password: short",
].join("");

describe("arguments without secrets read as before", () => {
	const shown = new Map(SITES.map(([site, show]) => [site, show]));
	test.each([
		["web conversation", PLAIN_JSON],
		["agy conversation", PLAIN_JSON],
		["trace", PLAIN_TRACE],
		["lanes watch", `00:00:00 tool: eval ${PLAIN_JSON}`],
		["repeat warning", PLAIN_SORTED],
		["live view", PLAIN_JSON],
	])("%s", (site, expected) => {
		expect(shown.get(site)?.(ORDINARY)).toBe(expected);
	});

	test.each(SITES)("%s keeps values of near-miss names", (_site, show) => {
		const text = show(NEAR_MISS);
		expect(text).not.toContain("[REDACTED]");
		for (const value of Object.values(NEAR_MISS)) expect(text).toContain(String(value));
	});

	test("intent still wins over the arguments", () => {
		for (const [site, show] of SITES) {
			if (site === "trace" || site === "repeat warning" || site === "agy conversation") continue;
			expect(show({ i: "Reading a file", password: PW })).toContain("Reading a file");
		}
	});
});

describe("deep and cyclic arguments", () => {
	test("the repeat warning stops at its depth cap", () => {
		const cyclic: Record<string, unknown> = { password: PW };
		cyclic.self = cyclic;
		const shown = summarizeStuckArgs(cyclic) ?? "";
		expect(shown).toStartWith('{"password":"[REDACTED]","self":{');
		expect(shown).not.toContain(PW);
	});
});

describe("repeat detector", () => {
	function hits(argsOf: (call: number) => unknown): StuckHit[] {
		const detector = createStuckDetector();
		const out: StuckHit[] = [];
		for (let call = 0; call < STUCK_STEER_AT; call++) {
			const toolCallId = `c${call}`;
			detector.observe({ type: "tool_execution_start", toolCallId, toolName: "bash", args: argsOf(call) });
			const hit = detector.observe({ type: "tool_execution_end", toolCallId, toolName: "bash", result: "same" });
			if (hit !== null) out.push(hit);
		}
		return out;
	}

	test("equal secret arguments repeat, and only the shown summary is masked", () => {
		const [hit] = hits(() => ({ password: PW }));
		expect(hit?.action).toBe("steer");
		expect(hit?.argsSummary).toBe('{"password":"[REDACTED]"}');
	});

	test("arguments that differ only in a secret stay different", () => {
		expect(hits((call) => ({ password: `${PW}${call}` }))).toEqual([]);
	});
});
