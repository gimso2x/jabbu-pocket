// 관찰지 증류 루틴(수집·검사·스냅샷·교정 장부·절차·레지스트리 연결)의 단위·회귀 테스트.
// 장부는 고정 epoch 인라인 DDL로 만들고 읽기 전용 독자를 부르기 전에 닫는다. 대기·실시간 시계는 쓰지 않는다.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	correctionAdd,
	correctionsDir,
	ledgerReport,
	ledgerValidate,
	ruleAdd,
} from "../src/routines/correction-ledger";
import {
	checkOwnerNotes,
	OWNER_SECTIONS,
	ownerNotesPath,
	ownerSnapshotPath,
	snapshotOwnerNotes,
} from "../src/routines/owner-check";
import { collectOwnerDigest } from "../src/routines/owner-digest";
import { ownerDistillProcedure } from "../src/routines/procedures/owner-distill";
import { ROUTINES, routineContext } from "../src/routines/registry";

const NOW = Date.parse("2026-12-13T00:00:00Z"); // Asia/Seoul 기준 2026-12-13 09:00
const TZ = "Asia/Seoul";
const HOUR = 3_600_000;
const RULES_HEADER = "id\ttext\tsource";

const INBOUND_DDL = `CREATE TABLE inbound (inbound_id INTEGER PRIMARY KEY AUTOINCREMENT, platform_message_id TEXT NOT NULL UNIQUE, origin_key TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 1, text_ref TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'answered', created_at INTEGER NOT NULL, op_ref TEXT, thread_ref TEXT, peer_user_id TEXT)`;
const DELIVERIES_DDL = `CREATE TABLE deliveries (delivery_id INTEGER PRIMARY KEY AUTOINCREMENT, origin_key TEXT NOT NULL, op_ref TEXT NOT NULL, part INTEGER NOT NULL, thread_ref TEXT NOT NULL DEFAULT '', body TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'confirmed', attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT 0)`;

let homeDir = "";
let workspaceDir = "";

beforeEach(() => {
	homeDir = mkdtempSync(join(tmpdir(), "jabbu-routine-owner-"));
	workspaceDir = join(homeDir, "workspace");
	mkdirSync(workspaceDir, { recursive: true });
});

afterEach(() => {
	rmSync(homeDir, { recursive: true, force: true });
});

interface SeedRow {
	origin?: string;
	at?: number;
	text: string;
	opRef?: string;
	thread?: string;
	peer?: string | null;
	parts?: readonly string[];
}

/** 인라인 DDL로 `jabbu.db`를 만들고 행을 넣은 뒤 닫는다(독자는 읽기 전용으로 연다). 넣은 inbound id를 돌려준다. */
function seedInbound(rows: readonly SeedRow[]): number[] {
	const db = new Database(join(homeDir, "jabbu.db"), { strict: true });
	db.run(INBOUND_DDL);
	db.run(DELIVERIES_DDL);
	const inbound = db.query(
		"INSERT INTO inbound (platform_message_id, origin_key, text_ref, created_at, op_ref, thread_ref, peer_user_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
	);
	const delivery = db.query(
		"INSERT INTO deliveries (origin_key, op_ref, part, thread_ref, body) VALUES (?, ?, ?, ?, ?)",
	);
	const ids: number[] = [];
	rows.forEach((row, index) => {
		const origin = row.origin ?? "discord/dm/1";
		const { lastInsertRowid } = inbound.run(
			`msg-${index}`,
			origin,
			row.text,
			row.at ?? NOW,
			row.opRef ?? null,
			row.thread ?? null,
			row.peer ?? null,
		);
		ids.push(Number(lastInsertRowid));
		(row.parts ?? []).forEach((body, part) => {
			delivery.run(origin, row.opRef ?? "", part + 1, row.thread ?? "", body);
		});
	});
	db.close();
	return ids;
}

const DEFAULT_BULLETS: Record<string, string> = {
	선호·말투: "- (12-13) 짧게 답한다",
	"지금 관심사": "- (12-13) 루틴 작업",
	"결정 기록": "- (12-13) 결정 하나",
	"피할 것": "- (12-13) 승인 요청",
	"관찰 갱신 기록": "- (12-13) 갱신",
};

/** 다섯 절을 갖춘 관찰지 본문. `overrides`의 절은 그 본문으로, `order`는 절 순서를 바꾼다. */
function ownerMarkdown(
	overrides: Partial<Record<string, string>> = {},
	order: readonly string[] = OWNER_SECTIONS,
): string {
	const lines = ["# 오너 관찰지", ""];
	for (const name of order) {
		lines.push(`## ${name}`);
		const body = overrides[name] ?? DEFAULT_BULLETS[name] ?? "";
		if (body !== "") lines.push(body);
		lines.push("");
	}
	return lines.join("\n");
}

function writeOwner(text: string): void {
	writeFileSync(ownerNotesPath(workspaceDir), text);
}

const rulesPath = (): string => join(correctionsDir(workspaceDir), "rules.tsv");

function writeRules(rows: readonly [string, string, string][]): void {
	mkdirSync(correctionsDir(workspaceDir), { recursive: true });
	const lines = [RULES_HEADER, ...rows.map((row) => row.join("\t"))];
	writeFileSync(rulesPath(), `${lines.join("\n")}\n`);
}

function writeLedger(entries: readonly Record<string, unknown>[]): void {
	const path = join(correctionsDir(workspaceDir), "ledger.jsonl");
	mkdirSync(correctionsDir(workspaceDir), { recursive: true });
	writeFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
}

const ledgerOptions = () => ({ homeDir, workspaceDir, now: NOW, timezone: TZ });

describe("collectOwnerDigest", () => {
	test("오너 inbound와 답변을 part 순서로 모으고 피어·루틴·오래된 행은 뺀다", () => {
		seedInbound([
			{ at: NOW, origin: "discord/dm/1", text: "첫 발화", opRef: "op-1", parts: ["첫 답", "둘째 답"] },
			{ at: NOW, text: "피어 발화", peer: "999000111" },
			{ at: NOW, origin: "jabbu/routine/x", text: "루틴 발화" },
			{ at: NOW - 25 * HOUR, text: "오래된 발화" },
		]);

		const result = collectOwnerDigest({ homeDir, now: NOW, timezone: TZ });

		expect(result).toMatchObject({ ok: true, inboundCount: 1, truncated: false });
		const expected = [
			"최근 24시간 오너 발화 1건",
			"[12-13 09:00] discord/dm/1",
			"  오너: 첫 발화",
			"  답: 첫 답 둘째 답",
		].join("\n");
		expect(result.text).toBe(expected);
		for (const dropped of ["피어 발화", "루틴 발화", "오래된 발화"]) expect(result.text).not.toContain(dropped);
	});

	test("--after-id는 그 이하 id를 건너뛰고 머리줄에 시작 지점을 적는다", () => {
		const ids = seedInbound([
			{ at: NOW, text: "첫 발화", opRef: "op-1", parts: ["첫 답"] },
			{ at: NOW, text: "둘째 발화" },
		]);

		const result = collectOwnerDigest({ homeDir, now: NOW, timezone: TZ, afterId: ids[0] });

		const expected = [
			"최근 24시간 오너 발화 1건 (after-id 1)",
			"[12-13 09:00] discord/dm/1",
			"  오너: 둘째 발화",
			"  답: (없음)",
		].join("\n");
		expect(result.text).toBe(expected);
	});

	test("답변 본문은 300자에서 자르고 …를 붙인다", () => {
		seedInbound([{ at: NOW, text: "발화", opRef: "op-1", parts: ["가".repeat(400)] }]);
		const result = collectOwnerDigest({ homeDir, now: NOW, timezone: TZ });
		expect(result.text).toContain(`답: ${"가".repeat(300)}…`);
		expect(result.text).not.toContain("가".repeat(301));
	});

	test("글자·바이트 상한을 넘으면 다음 항목부터 자르고 이어보기 id를 돌려준다", () => {
		const ids = seedInbound([
			{ at: NOW, text: "가".repeat(30) },
			{ at: NOW, text: "나".repeat(5) },
		]);

		const byChars = collectOwnerDigest({ homeDir, now: NOW, timezone: TZ, maxOwnerChars: 20 });
		expect(byChars).toMatchObject({ ok: true, truncated: true, inboundCount: 1, nextAfterId: ids[0], ownerChars: 20 });
		expect(byChars.text).toContain(`오너: ${"가".repeat(20)}\n`);
		expect(byChars.text).not.toContain(`오너: ${"가".repeat(21)}`);
		expect(byChars.text).not.toContain("나");
		const footer = `이어보기: jabbu-pocket routine collect ownerDistill --after-id ${ids[0]}`;
		expect(byChars.text.endsWith(footer)).toBe(true);

		const byBytes = collectOwnerDigest({ homeDir, now: NOW, timezone: TZ, maxBytes: 100 });
		expect(byBytes).toMatchObject({ truncated: true, inboundCount: 1, nextAfterId: ids[0] });
		expect(byBytes.text).not.toContain("나");
	});

	test("비밀 모양은 [REDACTED]로 가리고 장부가 없으면 실패로 답한다", () => {
		seedInbound([{ at: NOW, text: "봇 토큰 xoxb-TEST-0 와 sk-TESTKEY0123456789" }]);
		const masked = collectOwnerDigest({ homeDir, now: NOW, timezone: TZ });
		expect(masked.text).toContain("[REDACTED]");
		expect(masked.text).not.toContain("xoxb-TEST-0");
		expect(masked.text).not.toContain("sk-TESTKEY0123456789");

		rmSync(join(homeDir, "jabbu.db"));
		const missing = collectOwnerDigest({ homeDir, now: NOW, timezone: TZ });
		expect(missing.ok).toBe(false);
		expect(missing.text).toContain("jabbu.db 없음");
	});
});

describe("checkOwnerNotes", () => {
	function problemsOf(text: string, options: { maxBytes?: number } = {}): string[] {
		writeOwner(text);
		return checkOwnerNotes({ workspaceDir, now: NOW, timezone: TZ, ...options }).problems;
	}

	test("형식이 맞으면 OWNER_OK", () => {
		writeOwner(ownerMarkdown());
		const result = checkOwnerNotes({ workspaceDir, now: NOW, timezone: TZ });
		expect(result).toEqual({ ok: true, problems: [], text: "OWNER_OK" });
	});

	test("owner.md가 없으면 missing", () => {
		const result = checkOwnerNotes({ workspaceDir, now: NOW, timezone: TZ });
		expect(result.ok).toBe(false);
		expect(result.text.startsWith("OWNER_PROBLEM missing:")).toBe(true);
	});

	test("빠진 절은 section_missing", () => {
		const order = OWNER_SECTIONS.filter((name) => name !== "피할 것");
		expect(problemsOf(ownerMarkdown({}, order))).toContain("section_missing: 피할 것");
	});

	test("절 순서가 뒤바뀌면 section_order", () => {
		const order = [OWNER_SECTIONS[1] ?? "", OWNER_SECTIONS[0] ?? "", ...OWNER_SECTIONS.slice(2)];
		const problems = problemsOf(ownerMarkdown({}, order));
		expect(problems.some((problem) => problem.startsWith("section_order:"))).toBe(true);
	});

	test("꼴이 틀린 줄은 bullet_format", () => {
		const problems = problemsOf(ownerMarkdown({ 선호·말투: "- 잘못된 줄" }));
		expect(problems.some((problem) => problem.startsWith("bullet_format:"))).toBe(true);
	});

	test("15일 지난 관심사 항목은 interest_stale", () => {
		const stale = problemsOf(ownerMarkdown({ "지금 관심사": "- (11-28) 오래된 관심" }));
		expect(stale).toContain("interest_stale: 11-28");
	});

	test("결정 13개는 decisions_over", () => {
		const decisions = Array.from({ length: 13 }, (_, i) => `- (12-13) 결정 ${i}`).join("\n");
		expect(problemsOf(ownerMarkdown({ "결정 기록": decisions }))).toContain("decisions_over: 13 > 12");
	});

	test("관찰 갱신 기록 8줄은 history_over", () => {
		const history = Array.from({ length: 8 }, (_, i) => `- (12-13) 갱신 ${i}`).join("\n");
		expect(problemsOf(ownerMarkdown({ "관찰 갱신 기록": history }))).toContain("history_over: 8 > 7");
	});

	test("바이트 상한을 넘으면 size_over", () => {
		expect(problemsOf(ownerMarkdown(), { maxBytes: 16 }).some((p) => p.startsWith("size_over:"))).toBe(true);
	});

	test("가짜 비밀 토큰은 secret으로 줄 번호와 함께 알린다", () => {
		const problems = problemsOf(ownerMarkdown({ "피할 것": "- (12-13) xoxb-TEST-0" }));
		expect(problems.some((problem) => problem.startsWith("secret: "))).toBe(true);
	});

	test("이메일은 email로 줄 번호와 함께 알린다", () => {
		const problems = problemsOf(ownerMarkdown({ "피할 것": "- (12-13) a@b.co" }));
		expect(problems.some((problem) => problem.startsWith("email: "))).toBe(true);
	});

	test("오늘 스냅샷의 결정 사실이 사라지면 decision_fact_lost, 보관본에 있으면 문제 없다", () => {
		mkdirSync(join(workspaceDir, "owner-history"), { recursive: true });
		writeFileSync(join(workspaceDir, "owner-history", "2026-12-13.md"), "## 결정 기록\n- (12-13) keep_token 유지\n");
		writeOwner(ownerMarkdown({ "결정 기록": "- (12-13) 다른 결정" }));

		const lost = checkOwnerNotes({ workspaceDir, now: NOW, timezone: TZ });
		expect(lost.ok).toBe(false);
		expect(lost.problems).toContain("decision_fact_lost: keep_token");

		writeFileSync(join(workspaceDir, "owner-decisions-archive.md"), "## 결정 기록\n- (12-13) keep_token 유지\n");
		const archived = checkOwnerNotes({ workspaceDir, now: NOW, timezone: TZ });
		expect(archived).toEqual({ ok: true, problems: [], text: "OWNER_OK" });
	});

	test("한글 결정 사실이 사라져도 decision_fact_lost로 잡는다", () => {
		mkdirSync(join(workspaceDir, "owner-history"), { recursive: true });
		writeFileSync(
			join(workspaceDir, "owner-history", "2026-12-13.md"),
			"## 결정 기록\n- (12-13) 배포는 금요일에만 한다\n",
		);
		writeOwner(ownerMarkdown({ "결정 기록": "- (12-13) 배포는 수요일에만 한다" }));

		const lost = checkOwnerNotes({ workspaceDir, now: NOW, timezone: TZ });
		expect(lost.problems).toContain("decision_fact_lost: 금요일에만");
	});
});

describe("snapshotOwnerNotes", () => {
	test("첫 호출만 만들고 두 번째는 내용을 그대로 둔다", () => {
		writeOwner(ownerMarkdown());
		const expectedPath = ownerSnapshotPath(workspaceDir, NOW, TZ);
		expect(expectedPath).toBe(join(workspaceDir, "owner-history", "2026-12-13.md"));

		const first = snapshotOwnerNotes({ workspaceDir, now: NOW, timezone: TZ });
		expect(first).toMatchObject({ ok: true, created: true, path: expectedPath });
		expect(readFileSync(expectedPath, "utf8")).toBe(ownerMarkdown());

		const second = snapshotOwnerNotes({ workspaceDir, now: NOW, timezone: TZ });
		expect(second).toMatchObject({ ok: true, created: false });
		expect(readFileSync(expectedPath, "utf8")).toBe(ownerMarkdown());
	});
});

describe("교정 장부", () => {
	const RULE = { id: "r-answer-short", text: "답은 짧게", source: "owner.md" };

	test("rule-add는 헤더와 행을 쓰고 같은 id·잘못된 source는 거절한다", () => {
		expect(ruleAdd(ledgerOptions(), RULE).ok).toBe(true);
		expect(readFileSync(rulesPath(), "utf8")).toBe(`${RULES_HEADER}\nr-answer-short\t답은 짧게\towner.md\n`);

		const duplicate = ruleAdd(ledgerOptions(), RULE);
		expect(duplicate.ok).toBe(false);
		expect(duplicate.messages.join("\n")).toContain("중복");

		const badSource = ruleAdd(ledgerOptions(), { id: "r-other", text: "다른 규칙", source: "nope" });
		expect(badSource.ok).toBe(false);
		expect(badSource.messages.join("\n")).toContain("source");
	});

	test("correction-add는 피어봇·없는 inbound·없는 규칙을 거절하고 성공하면 한 줄을 덧붙인다", () => {
		writeRules([["r-answer-short", "답은 짧게", "owner.md"]]);
		const [ownerId, peerId] = seedInbound([
			{ at: NOW, text: "첫 발화입니다", thread: "thread-1" },
			{ at: NOW, text: "피어 발화", peer: "999000111" },
		]);

		const peer = correctionAdd(ledgerOptions(), { inboundId: peerId ?? 0, rule: RULE.id, miss: "놓쳤다" });
		expect(peer.ok).toBe(false);
		expect(peer.messages.join("\n")).toContain("피어봇");

		const missingInbound = correctionAdd(ledgerOptions(), { inboundId: 999, rule: RULE.id, miss: "놓쳤다" });
		expect(missingInbound.ok).toBe(false);
		expect(missingInbound.messages.join("\n")).toContain("inbound 없음: 999");

		const missingRule = correctionAdd(ledgerOptions(), { inboundId: ownerId ?? 0, rule: "r-missing", miss: "놓쳤다" });
		expect(missingRule.ok).toBe(false);
		expect(missingRule.messages.join("\n")).toContain("규칙 없음: r-missing");

		const added = correctionAdd(ledgerOptions(), {
			inboundId: ownerId ?? 0,
			rule: RULE.id,
			miss: "짧게 답하지 않았다",
		});
		expect(added.ok).toBe(true);
		const lines = readFileSync(`${correctionsDir(workspaceDir)}/ledger.jsonl`, "utf8")
			.trim()
			.split("\n");
		expect(lines).toHaveLength(1);
		const entry = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
		expect(Object.keys(entry)).toEqual(["inboundId", "date", "rule", "miss", "threadRef", "quote"]);
		expect(entry).toEqual({
			inboundId: ownerId,
			date: "2026-12-13",
			rule: "r-answer-short",
			miss: "짧게 답하지 않았다",
			threadRef: "thread-1",
			quote: "첫 발화입니다",
		});

		const duplicate = correctionAdd(ledgerOptions(), { inboundId: ownerId ?? 0, rule: RULE.id, miss: "또 놓쳤다" });
		expect(duplicate.ok).toBe(false);
		expect(duplicate.messages.join("\n")).toContain("이미 기록된 inbound");
	});

	test("validate는 정상 쌍을 통과시키고 헤더가 깨진 rules.tsv를 잡는다", () => {
		writeRules([["r-answer-short", "답은 짧게", "owner.md"]]);
		const base = { threadRef: null, quote: "발화" };
		writeLedger([{ ...base, inboundId: 1, date: "2026-12-13", rule: "r-answer-short", miss: "짧게 답하지 않았다" }]);
		const healthy = ledgerValidate(ledgerOptions());
		expect(healthy.ok).toBe(true);
		expect(healthy.messages.join("\n")).toContain("장부 정상");

		writeFileSync(rulesPath(), "bad\theader\n");
		const broken = ledgerValidate(ledgerOptions());
		expect(broken.ok).toBe(false);
		expect(broken.messages.join("\n")).toContain("헤더가 아니다");
	});

	test("report는 창 안 기록만 세고 json은 파싱 가능한 요약을 돌려준다", () => {
		writeRules([
			["r-answer-short", "답은 짧게", "owner.md"],
			["r-ask-first", "묻고 답한다", "soul"],
		]);
		const base = { threadRef: null, quote: "발화" };
		writeLedger([
			{ ...base, inboundId: 1, date: "2026-12-12", rule: "r-answer-short", miss: "a" },
			{ ...base, inboundId: 2, date: "2026-12-11", rule: "r-answer-short", miss: "b" },
			{ ...base, inboundId: 3, date: "2026-12-10", rule: "r-ask-first", miss: "c" },
			{ ...base, inboundId: 4, date: "2026-11-20", rule: "r-answer-short", miss: "창 밖" },
		]);

		const text = ledgerReport(ledgerOptions(), { days: 14, min: 1 });
		expect(text.ok).toBe(true);
		expect(text.messages[0]).toBe("최근 14일 규칙 위반 3건");

		const json = ledgerReport(ledgerOptions(), { days: 14, min: 1, json: true });
		expect(json.ok).toBe(true);
		const summary = JSON.parse(json.messages[0] ?? "") as Record<string, unknown>;
		expect(summary).toEqual({
			days: 14,
			min: 1,
			rules: [
				{ id: "r-answer-short", text: "답은 짧게", count: 2, lastDate: "2026-12-12" },
				{ id: "r-ask-first", text: "묻고 답한다", count: 1, lastDate: "2026-12-10" },
			],
		});
	});
});

describe("ownerDistillProcedure", () => {
	test("경로·창·게이트·무음 표지·금지 사항을 실제 값으로 채운다", () => {
		const prompt = ownerDistillProcedure({ homeDir, workspaceDir, timezone: TZ });
		expect(prompt).toContain(homeDir);
		expect(prompt).toContain(workspaceDir);
		expect(prompt).toContain("--after-id");
		expect(prompt).toContain("OWNER_OK");
		expect(prompt).toContain("[SILENT]");
		expect(prompt).toContain("## 결정 기록");
		expect(prompt).toContain("승인 요청");
		expect(prompt).toContain("외부 push");
		expect(prompt).toContain("데몬 재시작");
	});
});

describe("레지스트리 연결", () => {
	test("ownerDistill·selfRetro가 구현으로 표시된다", () => {
		expect([ROUTINES.ownerDistill.implemented, ROUTINES.selfRetro.implemented]).toEqual([true, true]);
	});

	test("collect·snapshot·check 단계가 내장 수집기·검사기를 부른다", () => {
		const ids = seedInbound([
			{ at: NOW, text: "첫 발화" },
			{ at: NOW, text: "둘째 발화" },
		]);
		const ctx = routineContext("ownerDistill", {
			homeDir,
			workspaceDir,
			timezone: TZ,
			now: NOW,
			args: ["--after-id", String(ids[0])],
		});

		const collected = ROUTINES.ownerDistill.stage("collect", ctx);
		expect(collected.ok).toBe(true);
		expect(collected.text).toContain("after-id");

		writeOwner(ownerMarkdown());
		const snapshot = ROUTINES.ownerDistill.stage("snapshot", ctx);
		expect(snapshot.ok).toBe(true);
		expect(existsSync(ownerSnapshotPath(workspaceDir, NOW, TZ))).toBe(true);

		expect(ROUTINES.ownerDistill.stage("check", ctx)).toEqual({ ok: true, text: "OWNER_OK" });

		mkdirSync(correctionsDir(workspaceDir), { recursive: true });
		writeFileSync(rulesPath(), "bad\theader\n");
		const broken = ROUTINES.ownerDistill.stage("check", ctx);
		expect(broken.ok).toBe(false);
		expect(broken.text).toContain("LEDGER_PROBLEM");
	});
});
