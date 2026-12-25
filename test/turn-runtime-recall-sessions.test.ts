import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { coldResumeContextBlock } from "../src/core/mailbox-cold-resume";
import { resolveSessionContextBlock } from "../src/core/mailbox-handoff";
import { ROTATION_CONTEXT_HEADER, rotationContextBlock } from "../src/core/mailbox-thread-context";
import { buildRecallBlock, RECALL_HEADER } from "../src/core/recall";
import { describeSessionHead, listSavedSessions } from "../src/core/sessions";
import { clearSecretIndex, indexSecretValue, REDACTED } from "../src/redact";
import type { RecallCandidate } from "../src/store/db-rows";
import { ColdResumeHarness, MIN, MODEL, ORIGIN, usageEvent } from "./helpers/cold-resume-harness";

const SECRET = "TEST0fake0value0TEST0fake0value0";
const SECRET_HEAD = SECRET.slice(0, 8);

afterEach(() => {
	clearSecretIndex();
});

const candidate = (text: string, extra: Partial<RecallCandidate> = {}): RecallCandidate =>
	({ kind: "inbound", text, threadRef: "111:222", createdAt: Date.UTC(2026, 0, 2, 3, 4), ...extra }) as RecallCandidate;

const recall = (row: RecallCandidate): string =>
	buildRecallBlock({
		text: "저번에 알려준 접속 암호 뭐였지",
		candidates: () => [row],
		freshSession: false,
		channel: "111",
		timezone: "Asia/Seoul",
	}).block ?? "";

describe("recall block read-time masking", () => {
	test("a value indexed as a secret after its row was stored is masked in the recall line", () => {
		const row = candidate(`저번에 알려준 접속 암호는 ${SECRET} 이었어`);
		indexSecretValue(SECRET);
		const block = recall(row);
		expect(block).not.toContain(SECRET_HEAD);
		expect(block).toContain(REDACTED);
	});

	test("a secret straddling the byte cut leaves no prefix behind", () => {
		indexSecretValue(SECRET);
		// The 280-byte item ceiling falls inside the value.
		const block = recall(candidate(`접속 암호 ${"a".repeat(245)} ${SECRET} 끝`));
		expect(block).not.toContain(SECRET_HEAD);
	});

	test("a secret in the thread ref is masked before the ref is cut", () => {
		indexSecretValue(SECRET);
		const block = recall(candidate("접속 암호 메모", { threadRef: `111:${"r".repeat(40)} ${SECRET}` }));
		expect(block).not.toContain(SECRET_HEAD);
	});

	test("ordinary text comes out unchanged", () => {
		indexSecretValue(SECRET);
		expect(recall(candidate("접속 암호는 금고에 있어"))).toBe(
			`${RECALL_HEADER}\n- 2026-01-02 12:04 오너 (스레드 111:222): 접속 암호는 금고에 있어`,
		);
	});
});

describe("replayed exchanges read-time masking", () => {
	const exchange = { question: `암호 ${SECRET} 저장해`, answer: `${SECRET} 저장함`, askedAt: 1_000, answeredAt: 2_000 };
	const store = {
		listOriginExchanges: () => [exchange],
		getOrigin: () => ({ epoch: 2, sessionFile: null }),
		getCursor: (key: string): string | undefined =>
			key.startsWith("handoff:")
				? JSON.stringify({ previousEpoch: 1, targetEpoch: 2, note: `메모 ${SECRET}` })
				: undefined,
		getThreadRootInbound: () => ({ createdAt: 500, textRef: `시작 ${SECRET}` }),
		listThreadForeignDeliveries: () => [{ createdAt: 600, body: `답 ${SECRET}` }],
	};
	const deps = { store, originKey: "discord/ch/111/222" } as never;
	const row = { epoch: 2, platformMessageId: "m" } as never;

	test("cold-resume, rotation and handoff blocks mask a secret indexed after the rows were stored", () => {
		indexSecretValue(SECRET);
		const blocks = [
			coldResumeContextBlock(deps, row, { previousEpoch: 1, previousFile: undefined }),
			rotationContextBlock(store as never, "discord/ch/111/222", row),
			resolveSessionContextBlock(deps, row, { coldResume: undefined, rotated: false, fresh: false }),
		];
		for (const block of blocks) {
			expect(block).toContain(REDACTED);
			expect(block).not.toContain(SECRET_HEAD);
		}
	});
});

describe("saved session preview masking", () => {
	const headOf = (request: string): string =>
		`${JSON.stringify({ type: "session", id: "sid-1234" })}\n${JSON.stringify({ type: "message", message: { role: "user", content: request } })}\n`;

	test("a secret crossing the 60-character cut leaves no prefix in the preview", () => {
		indexSecretValue(SECRET);
		const { preview } = describeSessionHead(headOf(`${"a".repeat(45)} ${SECRET} tail`));
		expect(preview).not.toContain(SECRET_HEAD);
		expect(preview.startsWith(`${"a".repeat(45)} [`)).toBe(true);
	});

	test("an ordinary long request is cut at 60 characters", () => {
		expect(describeSessionHead(headOf("b".repeat(100))).preview).toBe(`${"b".repeat(60)}…`);
	});
});

describe("saved session listing with a broken entry", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-sessions-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	test("a symlink loop as an epoch entry is skipped and the other epochs are listed", () => {
		const origin = join(dir, "origin");
		mkdirSync(join(origin, "e1"), { recursive: true });
		writeFileSync(join(origin, "e1", "a.jsonl"), `${JSON.stringify({ type: "session", id: "good0000" })}\n`);
		symlinkSync(join(origin, "e2"), join(origin, "e2"));
		expect(listSavedSessions(origin).map((session) => session.id)).toEqual(["good0000"]);
	});

	test("an origin path that exists but cannot be listed is an error, not an empty list", () => {
		const origin = join(dir, "not-a-directory");
		writeFileSync(origin, "");
		expect(() => listSavedSessions(origin)).toThrow("ENOTDIR");
		expect(listSavedSessions(join(dir, "missing"))).toEqual([]);
	});
});

describe("cold-resume rotation after /resume-jabbu", () => {
	let h: ColdResumeHarness;

	beforeEach(() => {
		h = new ColdResumeHarness({ tokens: 100_000 });
	});

	afterEach(async () => {
		await h.close();
	});

	const lastPrompt = (): string =>
		h.drivers
			.flatMap((driver) => driver.calls)
			.filter((call) => call.startsWith("prompt:"))
			.at(-1) ?? "";

	/** A saved omp session of epoch 1 whose last assistant call left a large, by now cold, cache. */
	function writeSessionFile(): void {
		const file = join(h.sessionDir(ORIGIN, 1), "2026-01-01T00-00-00-000Z_cafe0001.jsonl");
		mkdirSync(dirname(file), { recursive: true });
		const at = new Date(h.clock.now()).toISOString();
		const usage = { input: 3, output: 5, cacheRead: 200_000, cacheWrite: 1_000 };
		const records = [
			{ type: "session", id: "cafe0001" },
			{
				type: "message",
				timestamp: at,
				message: { role: "assistant", content: [], provider: "anthropic", model: MODEL, usage },
			},
		];
		writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
	}

	test("a rotation after the resumed session's first turn re-feeds its own exchange", async () => {
		await h.turn("예전 작업 질문");
		writeSessionFile();
		await h.router.route({
			platformMessageId: "new-1",
			originKey: ORIGIN,
			ownerVerified: true,
			text: "!new",
			threadRef: "new-1",
		});
		// A turn in the resumed session calls the model, as omp reports it: that is what ends the pick.
		h.events = [usageEvent(200_000, 1_000)];
		await h.router.route({
			platformMessageId: "resume-1",
			originKey: ORIGIN,
			ownerVerified: true,
			text: "/resume-jabbu cafe0001",
			threadRef: "resume-1",
		});
		h.clock.advance(61 * MIN);
		await h.turn("이어서 해줘");
		// The owner picked this session: its first turn runs there however cold it is.
		expect(h.logs("epoch_new").some((line) => line.includes("reason=cold_resume"))).toBe(false);
		h.clock.advance(61 * MIN);
		await h.turn("하나 더 해줘");
		expect(h.logs("epoch_new").some((line) => line.includes("reason=cold_resume"))).toBe(true);
		expect(lastPrompt()).toContain(ROTATION_CONTEXT_HEADER);
		expect(lastPrompt()).toContain("예전 작업 질문");
	});

	test("without a resume the block holds the previous epoch's exchanges only", () => {
		const epochs: number[] = [];
		const store = {
			listOriginExchanges: (_origin: string, epoch: number) => {
				epochs.push(epoch);
				return [{ question: "질문", answer: "답", askedAt: 1_000, answeredAt: 2_000 }];
			},
		};
		const block = coldResumeContextBlock({ store, originKey: "discord/ch/111" } as never, { epoch: 3 } as never, {
			previousEpoch: 2,
			previousFile: "/sessions/o/e2/s.jsonl",
		});
		expect(epochs).toEqual([2]);
		expect(block).toBe(
			`${ROTATION_CONTEXT_HEADER}\n- 받은 질문(1970-01-01T00:00:01.000Z): 질문\n- 이 세션이 올린 답(1970-01-01T00:00:02.000Z): 답`,
		);
	});
});
