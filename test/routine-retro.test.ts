import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createLogger } from "../src/log";
import { byteLength, redact } from "../src/redact";
import {
	appendEvent,
	buildCandidateNote,
	type CandidateGate,
	type CandidateRunDeps,
	type CandidatesSettings,
	DEFAULT_CANDIDATES,
	dueCandidates,
	foldCandidates,
	runCandidateProposals,
} from "../src/review/candidates";
import {
	compactLedger,
	type LedgerEvent,
	MAX_LEDGER_BYTES,
	normalizeCandidateKey,
	parseLedger,
} from "../src/review/ledger";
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
import { checkSelfRetro, collectSelfRetro, reflectionPath } from "../src/routines/self-retro-collect";

// 관찰지 증류 루틴(수집·검사·스냅샷·교정 장부·절차·레지스트리 연결)의 단위·회귀 테스트.
// 장부는 고정 epoch 인라인 DDL로 만들고 읽기 전용 독자를 부르기 전에 닫는다. 대기·실시간 시계는 쓰지 않는다.
describe("routine-owner-distill", () => {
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
			expect(byChars).toMatchObject({
				ok: true,
				truncated: true,
				inboundCount: 1,
				nextAfterId: ids[0],
				ownerChars: 20,
			});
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

			const missingRule = correctionAdd(ledgerOptions(), {
				inboundId: ownerId ?? 0,
				rule: "r-missing",
				miss: "놓쳤다",
			});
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
});

// 자체회고 루틴(자료 수집·회고 검사·후보 장부 연계·레지스트리 연결)의 단위·회귀 테스트.
// 장부는 고정 epoch 인라인 DDL로 만들고 읽기 전용 수집기를 부르기 전에 닫는다. 대기·실시간 시계는 쓰지 않는다.
describe("routine-self-retro", () => {
	const NOW = Date.parse("2026-12-13T00:00:00Z"); // Asia/Seoul 기준 2026-12-13 09:00
	const TZ = "Asia/Seoul";
	const HOUR = 3_600_000;
	const DATE = "2026-12-13";
	const KEY = "daemon-log-burst";
	const COMPLAINT = "다시 해 주세요 같은 오류가 또 났습니다";

	let homeDir = "";
	let workspaceDir = "";

	beforeEach(() => {
		homeDir = mkdtempSync(join(tmpdir(), "jabbu-self-retro-"));
		workspaceDir = join(homeDir, "workspace");
		mkdirSync(workspaceDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(homeDir, { recursive: true, force: true });
	});

	const collect = (extra: { hours?: number; maxBytes?: number; repos?: readonly string[] } = {}) =>
		collectSelfRetro({ homeDir, workspaceDir, now: NOW, timezone: TZ, ...extra });
	const check = () => checkSelfRetro({ workspaceDir, now: NOW, timezone: TZ });

	function writeLogs(lines: readonly string[]): void {
		const path = join(homeDir, "logs", "jabbu.log");
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${lines.join("\n")}\n`);
	}

	function writeFileUnderHome(rel: string, text: string): void {
		const path = join(homeDir, rel);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	}

	function writeWorkspaceFile(rel: string, text: string): void {
		const path = join(workspaceDir, rel);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	}

	/** 창 안/밖을 섞은 여섯 줄: 재시작 2·drain 1·stall 1·backfill 1. 창 밖 daemon_fatal은 세지 않는다. */
	const LOG_LINES = [
		`ts=2026-12-12T08:00:00.000Z level=info event=daemon_start x=1`,
		`ts=2026-12-12T08:10:00.000Z level=warn event=event_loop_blocked x=1`,
		`ts=2026-12-12T08:20:00.000Z level=info event=drain_cut x=1`,
		`ts=2026-12-12T08:30:00.000Z level=info event=backfill_message_retryable x=1`,
		`ts=2026-12-12T08:40:00.000Z level=info event=daemon_exit x=1`,
		`ts=2026-11-30T00:00:00.000Z level=error event=daemon_fatal x=1`,
	];

	const SCHEMA = [
		"CREATE TABLE inbound (inbound_id INTEGER PRIMARY KEY, state TEXT NOT NULL, created_at INTEGER NOT NULL)",
		"CREATE TABLE deliveries (delivery_id INTEGER PRIMARY KEY, state TEXT NOT NULL, redelivered INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)",
		"CREATE TABLE approvals (approval_id INTEGER PRIMARY KEY, status TEXT NOT NULL, created_at INTEGER NOT NULL)",
		"CREATE TABLE monitor_events (event_id INTEGER PRIMARY KEY, stage TEXT NOT NULL, created_at INTEGER NOT NULL)",
		"CREATE TABLE tasks (task_id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at INTEGER NOT NULL)",
		"CREATE TABLE task_transitions (task_id TEXT NOT NULL, from_status TEXT NOT NULL, to_status TEXT NOT NULL)",
	];

	/** 다섯 장부: 미응답·실패, 오류·재전송, 거부·대기, 실패·건너뜀, 첫 시도 통과 1/2. */
	function seedLedger(): void {
		const db = new Database(join(homeDir, "jabbu.db"), { strict: true });
		try {
			for (const ddl of SCHEMA) db.run(ddl);
			const at = NOW - 2 * HOUR;
			db.run("INSERT INTO inbound VALUES (1, 'pending', ?)", [at]);
			db.run("INSERT INTO inbound VALUES (2, 'failed_notified', ?)", [at]);
			db.run("INSERT INTO deliveries VALUES (1, 'failed_ambiguous', 0, ?)", [at]);
			db.run("INSERT INTO deliveries VALUES (2, 'confirmed', 1, ?)", [at]);
			db.run("INSERT INTO approvals VALUES (1, 'denied', ?)", [at]);
			db.run("INSERT INTO approvals VALUES (2, 'pending', ?)", [at]);
			db.run("INSERT INTO monitor_events VALUES (1, 'failed', ?)", [at]);
			db.run("INSERT INTO monitor_events VALUES (2, 'skipped', ?)", [at]);
			db.run("INSERT INTO tasks VALUES ('t-1', 'done', ?)", [at]);
			db.run("INSERT INTO tasks VALUES ('t-2', 'done', ?)", [at]);
			// t-2만 blocked→working을 거쳤다: 첫 시도 통과는 t-1 하나.
			db.run("INSERT INTO task_transitions VALUES ('t-2', 'blocked', 'working')");
		} finally {
			db.close();
		}
	}

	function message(ts: string, body: Record<string, unknown>): string {
		return JSON.stringify({ timestamp: ts, type: "message", message: body });
	}

	const USAGE = { input: 1000, cacheRead: 200, cacheWrite: 1000, cost: { total: 0.5 } };
	/** assistant 두 건은 m1 <100k($1.00), 한 건은 cacheWrite 200k라 100-300k이며 aborted 1·불만 2·재전송 1. */
	const SESSION_LINES = [
		message("2026-12-12T01:00:00.000Z", { role: "user", content: COMPLAINT }),
		message("2026-12-12T01:01:00.000Z", { role: "assistant", model: "m1", usage: USAGE }),
		message("2026-12-12T01:02:00.000Z", { role: "user", content: COMPLAINT }),
		message("2026-12-12T01:03:00.000Z", { role: "assistant", model: "m1", stopReason: "aborted", usage: USAGE }),
		message("2026-12-12T01:04:00.000Z", {
			role: "assistant",
			model: "m1",
			usage: { input: 1000, cacheRead: 200, cacheWrite: 200_000, cost: { total: 0.25 } },
		}),
	];

	/** 같은 규칙 위반 세 건(창 안) + 규칙 한 줄: 14일 3회 재발 하나. */
	function seedCorrections(): void {
		writeWorkspaceFile("corrections/rules.tsv", "id\ttext\tsource\nr-answer-short\t답은 짧게\towner.md\n");
		const entry = (date: string): string =>
			JSON.stringify({
				inboundId: 1,
				date,
				rule: "r-answer-short",
				miss: "짧게 답하지 않았다",
				threadRef: null,
				quote: "발화",
			});
		writeWorkspaceFile(
			"corrections/ledger.jsonl",
			`${["2026-12-10", "2026-12-11", "2026-12-12"].map(entry).join("\n")}\n`,
		);
	}

	/** 판정일이 지난 `대기` 하나와 `반증` 하나. */
	function writeExperiments(): void {
		writeWorkspaceFile(
			"experiments.md",
			[
				"# 실험",
				"",
				"## E-20261201-01",
				"- 가설: 로그가 줄면 재시작이 준다",
				"- 판정일: 2026-12-05",
				"- 판정: 대기",
				"",
				"## E-20261201-02",
				"- 가설: 캐시 쓰기를 줄이면 비용이 준다",
				"- 판정일: 2026-12-20",
				"- 판정: 반증",
				"",
			].join("\n"),
		);
	}

	const GIT_ENV = {
		...process.env,
		GIT_AUTHOR_DATE: "2026-12-12T12:00:00Z",
		GIT_COMMITTER_DATE: "2026-12-12T12:00:00Z",
		GIT_AUTHOR_NAME: "t",
		GIT_AUTHOR_EMAIL: "t@t",
		GIT_COMMITTER_NAME: "t",
		GIT_COMMITTER_EMAIL: "t@t",
	};

	function gitIn(repo: string, args: readonly string[]): void {
		const result = Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe", env: GIT_ENV });
		if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
	}

	/** 창 안 커밋 두 건(제목 하나만 hotfix)을 가진 진짜 git 저장소. 커밋 시각은 고정한다. */
	function makeRepo(): string {
		const repo = join(homeDir, "repo");
		const init = Bun.spawnSync(["git", "init", repo], { stdout: "pipe", stderr: "pipe", env: GIT_ENV });
		if (init.exitCode !== 0) throw new Error(init.stderr.toString());
		for (const [file, subject] of [
			["a.txt", "첫 커밋"],
			["b.txt", "hotfix: 로그 폭주"],
		] as const) {
			writeFileSync(join(repo, file), subject);
			gitIn(repo, ["add", file]);
			gitIn(repo, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", subject]);
		}
		return repo;
	}

	describe("collectSelfRetro", () => {
		test("여섯 자료원을 모두 모아 절마다 실제 값을 적고 요약 결론을 낸다", () => {
			writeLogs(LOG_LINES);
			seedLedger();
			writeFileUnderHome("sessions/origin/e1/a.jsonl", `${SESSION_LINES.join("\n")}\n`);
			seedCorrections();
			writeExperiments();
			const repo = makeRepo();
			const missingRepo = join(homeDir, "no-such-repo");

			const result = collect({ repos: [repo, missingRepo] });

			expect(result).toMatchObject({ ok: true, truncated: false });
			expect(result.text).toContain(`최근 24시간 자체회고 자료 · ${DATE}`);

			expect(result.text).toContain("## 로그");
			expect(result.text).toContain("파일: logs/jabbu.log · 이벤트 5건 · warn 1 · error 0");
			expect(result.text).toContain("재시작 2 · drain 1 · stall 1 · backfill 1");
			expect(result.text).toContain("warn/error 상위: event_loop_blocked 1");

			expect(result.text).toContain("## 장부");
			expect(result.text).toContain("inbound 미응답 1 · 실패 1");
			expect(result.text).toContain("delivery 오류 1 · 재전송 1");
			expect(result.text).toContain("approval 거부 1 · 만료 0 · 답장 0 · 대기 1");
			expect(result.text).toContain("monitor 실패 1 · 건너뜀 1");
			expect(result.text).toContain("TASK 첫 시도 통과 1/2");
			expect(result.text).not.toContain("(없는 테이블:");

			expect(result.text).toContain("## 세션");
			expect(result.text).toContain("파일 1개 · aborted 1 · error 0 · 오너 재전송 1 · 불만 2 · cacheWrite≥150k 1");
			expect(result.text).toContain("모델×컨텍스트: m1 <100k 2회 $1.00 · m1 100-300k 1회 $0.25");

			expect(result.text).toContain("## 교정 재발");
			expect(result.text).toContain("r-answer-short");
			expect(result.alerts.recurringRules).toBe(1);

			expect(result.text).toContain("## 실험");
			expect(result.text).toContain("판정일 도래: E-20261201-01 (대기)");
			expect(result.alerts.refutedExperiments).toBe(1);

			expect(result.text).toContain("## 저장소");
			expect(result.text).toContain("repo: 커밋 2 · Revert/hotfix 1");
			expect(result.text).toContain("no-such-repo: 오류(exit 128)");

			expect(result.text).toContain("## 알림 판정");
			expect(result.text).toContain("결론: 요약");
			expect(result.alerts).toEqual({
				repeatedFailures: 0,
				recurringRules: 1,
				refutedExperiments: 1,
				complaints: 2,
				securityEvents: 0,
			});
		});

		test("자료원이 하나도 없어도 던지지 않고 없음 줄과 SILENT로 답한다", () => {
			const result = collect();

			expect(result.ok).toBe(true);
			for (const line of [
				"logs/jabbu.log 없음",
				"jabbu.db 없음",
				"sessions/ 없음",
				"experiments.md 없음",
				"저장소 미설정(repos)",
				"결론: SILENT",
			]) {
				expect(result.text).toContain(line);
			}
			expect(result.alerts).toEqual({
				repeatedFailures: 0,
				recurringRules: 0,
				refutedExperiments: 0,
				complaints: 0,
				securityEvents: 0,
			});
		});

		test("홈 디렉터리 자체가 없으면 ok false와 한 줄만 돌려준다", () => {
			const gone = join(homeDir, "gone");
			const result = collectSelfRetro({ homeDir: gone, workspaceDir, now: NOW, timezone: TZ });

			expect(result).toMatchObject({ ok: false, truncated: false });
			expect(result.text).toBe(`홈 디렉터리 없음: ${gone}`);
		});

		test("하위 에이전트 전사만 있으면 세션 절은 파일 0개로 답한다", () => {
			writeFileUnderHome(
				"sessions/origin/e1/sub/deep.jsonl",
				`${message("2026-12-12T01:00:00.000Z", { role: "assistant", model: "m1", usage: USAGE })}\n`,
			);

			const result = collect();

			expect(result.text).toContain("## 세션");
			expect(result.text).toContain("파일 0개");
			expect(result.text).toContain("모델×컨텍스트: 없음");
			expect(result.text).not.toContain("파일 1개");
		});

		test("로그에 남은 가짜 비밀 토큰은 마스킹되고 로그 절은 정상으로 나온다", () => {
			writeLogs(["ts=2026-12-12T08:00:00.000Z level=warn event=webhook_xoxb-TEST-0_rejected x=1"]);

			const result = collect();

			expect(result.text).not.toContain("xoxb-TEST-0");
			expect(result.text).toContain("[REDACTED]");
			expect(result.text).toContain("파일: logs/jabbu.log · 이벤트 1건 · warn 1 · error 0");
		});

		test("상한을 넘으면 잘림 표지를 붙이고 상한 바이트 안에 맞춘다", () => {
			writeLogs(
				Array.from({ length: 40 }, (_, i) => `ts=2026-12-12T0${i % 9}:00:00.000Z level=info event=tick_${i} x=${i}`),
			);

			const result = collect({ maxBytes: 400 });

			expect(result.truncated).toBe(true);
			expect(byteLength(result.text)).toBeLessThanOrEqual(400);
			expect(result.text).toContain("(잘림: 상한 400바이트)");
		});

		test("잘림 안내 줄조차 안 들어가는 상한이면 안내 없이 상한 안에서 자른다", () => {
			writeLogs(
				Array.from({ length: 40 }, (_, i) => `ts=2026-12-12T0${i % 9}:00:00.000Z level=info event=tick_${i} x=${i}`),
			);

			const result = collect({ maxBytes: 20 });

			expect(result.truncated).toBe(true);
			expect(byteLength(result.text)).toBeLessThanOrEqual(20);
		});
	});

	/** 오늘 회고 파일 경로에 본문을 쓴다. */
	function writeReflection(text: string): string {
		const path = reflectionPath(workspaceDir, NOW, TZ);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
		return path;
	}

	describe("checkSelfRetro", () => {
		test("회고 파일이 없으면 missing_reflection", () => {
			expect(reflectionPath(workspaceDir, NOW, TZ)).toBe(join(workspaceDir, "reflections", `${DATE}.md`));
			expect(check()).toEqual({ ok: false, text: "SELF_PROBLEM missing_reflection" });
		});

		test("빈 회고 파일은 empty_reflection", () => {
			writeReflection("");
			expect(check()).toEqual({ ok: false, text: "SELF_PROBLEM empty_reflection" });
		});

		test("비밀 모양이 남으면 secret_shape", () => {
			writeReflection(`## 잘한 것\n- xoxb-TEST-0 를 지웠다\n`);
			expect(check()).toEqual({ ok: false, text: "SELF_PROBLEM secret_shape" });
		});

		test("candidates.jsonl의 깨진 줄은 줄 번호와 함께 candidates_bad_line", () => {
			writeReflection("# 회고\n- 정상\n");
			writeWorkspaceFile("candidates.jsonl", "{not json\n");
			expect(check()).toEqual({ ok: false, text: "SELF_PROBLEM candidates_bad_line:1" });
		});

		test("깨진 줄이 여럿이면 줄마다 candidates_bad_line을 낸다", () => {
			writeReflection("# 회고\n- 정상\n");
			writeWorkspaceFile("candidates.jsonl", "{not json\n\n{still not json\n");
			expect(check()).toEqual({
				ok: false,
				text: "SELF_PROBLEM candidates_bad_line:1\nSELF_PROBLEM candidates_bad_line:3",
			});
		});

		test("올바른 seen 줄만 있으면 SELF_OK", () => {
			writeReflection("# 회고\n- 정상\n");
			const ledgerPath = join(workspaceDir, "candidates.jsonl");
			appendEvent(ledgerPath, {
				v: 1,
				ts: "2026-12-12T00:00:00.000Z",
				key: KEY,
				event: "seen",
				day: "2026-12-12",
				kind: "fix",
				evidence: `reflections/${DATE}.md`,
				summary: "로그 폭주",
			});

			expect(check()).toEqual({ ok: true, text: "SELF_OK" });
		});
	});

	describe("후보 장부 연계", () => {
		test("같은 key의 seen 3일은 접으면 distinctDays 3이고 승인 카드가 그 key를 올린다", async () => {
			const ledgerPath = join(workspaceDir, "candidates.jsonl");
			const days = ["2026-12-10", "2026-12-11", "2026-12-12"];
			for (const day of days) {
				appendEvent(ledgerPath, {
					v: 1,
					ts: `${day}T00:00:00.000Z`,
					key: KEY,
					event: "seen",
					day,
					kind: "fix",
					evidence: `reflections/${day}.md`,
					summary: "로그 폭주",
				});
			}

			const folded = foldCandidates(parseLedger(readFileSync(ledgerPath, "utf8")), NOW, { windowDays: 14 });
			expect(folded).toHaveLength(1);
			expect(folded[0]?.distinctDays).toBe(3);

			const raised = await runCandidateProposals(
				{
					ledgerPath,
					experimentsPath: join(workspaceDir, "experiments.md"),
					settings: DEFAULT_CANDIDATES,
					timezone: TZ,
					now: () => NOW,
					requestApproval: async () => "timeout",
					log: createLogger({ sink: () => {}, clock: { now: () => NOW }, redact }),
				},
				{ frozen: false, draining: false, openCards: 0 },
			);
			expect(raised).toEqual([KEY]);
		});
	});

	describe("레지스트리·절차", () => {
		test("selfRetro는 구현으로 표시되고 collect·check·verify 단계가 내장 수집기·검사기를 부른다", () => {
			expect(ROUTINES.selfRetro.implemented).toBe(true);
			const ctx = routineContext("selfRetro", { homeDir, workspaceDir, timezone: TZ, now: NOW });

			const collected = ROUTINES.selfRetro.stage("collect", ctx);
			expect(collected.ok).toBe(true);
			expect(collected.text).toContain("## 로그");
			expect(collected.text).toContain("logs/jabbu.log 없음");

			expect(ROUTINES.selfRetro.stage("check", ctx).text).toBe("SELF_PROBLEM missing_reflection");
			expect(ROUTINES.selfRetro.stage("verify", ctx).ok).toBe(false);
		});

		test("--json은 상한·알림까지 한 줄 JSON으로 돌려준다", () => {
			const ctx = routineContext("selfRetro", {
				homeDir,
				workspaceDir,
				timezone: TZ,
				now: NOW,
				args: ["--json"],
			});

			const collected = ROUTINES.selfRetro.stage("collect", ctx);
			const parsed = JSON.parse(collected.text) as {
				ok: boolean;
				hours: number;
				truncated: boolean;
				text: string;
				alerts: Record<string, number>;
			};

			expect(parsed.ok).toBe(true);
			expect(parsed.hours).toBe(24);
			expect(parsed.truncated).toBe(false);
			expect(parsed.text).toContain("## 로그");
			expect(Object.keys(parsed.alerts).sort()).toEqual([
				"complaints",
				"recurringRules",
				"refutedExperiments",
				"repeatedFailures",
				"securityEvents",
			]);
		});

		test("절차문은 후보 장부·게이트·무음 표지를 실제 경로로 채운다", () => {
			const ctx = routineContext("selfRetro", { homeDir, workspaceDir, timezone: TZ, now: NOW });

			const prompt = ROUTINES.selfRetro.procedure(ctx);

			expect(prompt).toContain(homeDir);
			expect(prompt).toContain(workspaceDir);
			expect(prompt).toContain("candidates.jsonl");
			expect(prompt).toContain("routine check selfRetro");
			expect(prompt).toContain("[SILENT]");
		});
	});
});

describe("candidates", () => {
	const DAY = 86_400_000;
	const NOW = Date.parse("2026-11-12T00:00:00Z");
	const S = DEFAULT_CANDIDATES;

	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-cand-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	const iso = (ms: number): string => new Date(ms).toISOString();
	const dayOf = (ms: number): string => iso(ms).slice(0, 10);

	function seen(key: string, day: string, extra: Partial<LedgerEvent> = {}): LedgerEvent {
		return {
			v: 1,
			ts: `${day}T14:30:00Z`,
			key,
			event: "seen",
			day,
			kind: "fix",
			evidence: `reflections/${day}.md#문제1`,
			summary: `${key} 반복`,
			...extra,
		} as LedgerEvent;
	}

	/** `n` distinct recent days (yesterday backwards) of `key`. */
	function seenDays(key: string, n: number): LedgerEvent[] {
		return Array.from({ length: n }, (_, i) => seen(key, dayOf(NOW - (i + 1) * DAY)));
	}

	const fold = (events: LedgerEvent[], now = NOW, cfg: Partial<CandidatesSettings> = {}) =>
		foldCandidates(events, now, { ...S, ...cfg });
	const due = (events: LedgerEvent[], now = NOW, cfg: Partial<CandidatesSettings> = {}) =>
		dueCandidates(fold(events, now, cfg), { ...S, ...cfg }, now).map((c) => c.key);

	const silentLog = createLogger({ sink: () => {}, clock: { now: () => NOW }, redact });

	interface Harness {
		deps: CandidateRunDeps;
		cards: string[];
	}

	function harness(
		events: LedgerEvent[],
		settings: Partial<CandidatesSettings> = {},
		verdict?: (ledgerAtCard: string) => "approved" | "denied" | "timeout",
	): Harness {
		const ledgerPath = join(dir, "candidates.jsonl");
		writeFileSync(ledgerPath, events.map((e) => `${JSON.stringify(e)}\n`).join(""));
		const cards: string[] = [];
		const deps: CandidateRunDeps = {
			ledgerPath,
			experimentsPath: join(dir, "experiments.md"),
			settings: { ...S, ...settings },
			timezone: "Asia/Seoul",
			now: () => NOW,
			requestApproval: async (summary) => {
				cards.push(summary);
				return verdict === undefined ? "timeout" : verdict(readFileSync(ledgerPath, "utf8"));
			},
			log: silentLog,
		};
		return { deps, cards };
	}

	const OPEN: CandidateGate = { frozen: false, draining: false, openCards: 0 };
	const ledger = (h: Harness): LedgerEvent[] => parseLedger(readFileSync(h.deps.ledgerPath, "utf8"));

	describe("parse", () => {
		test("parse: empty file, broken lines and other versions are skipped without throwing", () => {
			expect(parseLedger("")).toEqual([]);
			const good = seen("backfill-dead-origin", "2026-11-11");
			const text = [
				"",
				"{not json",
				JSON.stringify({ ...good, v: 2 }),
				JSON.stringify({ ...good, key: "Not Kebab" }),
				JSON.stringify({ ...good, event: "exploded" }),
				JSON.stringify({ ...good, kind: "other" }),
				JSON.stringify({ ...good, day: "11/11" }),
				"[1,2]",
				"null",
				JSON.stringify(good),
				'{"v":1,"ts":"2026-11-12T00:00:00Z","key":"backfill-dead-origin","event":"rejected"}',
				"   ",
			].join("\n");
			expect(() => parseLedger(text)).not.toThrow();
			const events = parseLedger(text);
			expect(events.map((e) => e.event)).toEqual(["seen", "rejected"]);
			expect(events[0]).toEqual(good);
		});

		test("normalizeCandidateKey: strips one-off incident tokens and folds to one cause-class key", () => {
			expect(normalizeCandidateKey("backfill-dead-origin")).toBe("backfill-dead-origin");
			expect(normalizeCandidateKey("rate-limit-429")).toBe("rate-limit-429");
			expect(normalizeCandidateKey("backfill-dead-origin-2026-12-07")).toBe("backfill-dead-origin");
			expect(normalizeCandidateKey("backfill-dead-origin-20261207")).toBe("backfill-dead-origin");
			expect(normalizeCandidateKey("t-20261207-01-lane-land-blocked")).toBe("lane-land-blocked");
			expect(normalizeCandidateKey("lane-land-blocked-pr-1354")).toBe("lane-land-blocked");
			expect(normalizeCandidateKey("2026-12-07")).toBeUndefined();
			expect(normalizeCandidateKey("pr-1354")).toBeUndefined();
			expect(normalizeCandidateKey("Not Kebab")).toBeUndefined();
			const lines = [
				JSON.stringify(seen("lane-land-blocked-2026-11-09", "2026-11-09")),
				JSON.stringify(seen("t-20261110-01-lane-land-blocked", "2026-11-10")),
				JSON.stringify(seen("lane-land-blocked-pr-1354", "2026-11-11")),
				JSON.stringify(seen("2026-11-11", "2026-11-11")),
			].join("\n");
			const parsed = parseLedger(lines);
			expect(parsed.map((e) => e.key)).toEqual(["lane-land-blocked", "lane-land-blocked", "lane-land-blocked"]);
			expect(due(parsed)).toEqual(["lane-land-blocked"]);
		});
	});

	describe("distinct days", () => {
		test("distinct days: a future-dated seen day does not count toward minDays", () => {
			const future = [seen("a", "2026-11-10"), seen("a", "2026-11-11"), seen("a", "2026-12-28")];
			const [cand] = fold(future);
			expect(cand?.distinctDays).toBe(2);
			expect(cand?.days).toEqual(["2026-11-10", "2026-11-11"]);
			expect(due(future)).toEqual([]);
			// A day one day ahead (clock-skew allowance) still counts.
			const skewed = [seen("a", "2026-11-11"), seen("a", "2026-11-12"), seen("a", "2026-11-13")];
			expect(fold(skewed)[0]?.distinctDays).toBe(3);
			expect(due(skewed)).toEqual(["a"]);
		});

		test("distinct days: same day twice is 1, three days are 3, days outside windowDays are not counted", () => {
			const [cand] = fold([seen("a", "2026-11-11"), seen("a", "2026-11-11")]);
			expect(cand?.distinctDays).toBe(1);
			const [three] = fold(seenDays("a", 3));
			expect(three?.distinctDays).toBe(3);
			const old = [seen("a", dayOf(NOW - 20 * DAY)), seen("a", dayOf(NOW - 21 * DAY)), seen("a", dayOf(NOW - DAY))];
			const [windowed] = fold(old);
			expect(windowed?.distinctDays).toBe(1);
			expect(windowed?.days).toEqual([dayOf(NOW - DAY)]);
		});
	});

	describe("due", () => {
		const proposed = (key: string, at: number, via: "log" | "card" = "log"): LedgerEvent => ({
			v: 1,
			ts: iso(at),
			key,
			event: "proposed",
			via,
		});
		const rejected = (key: string, at: number): LedgerEvent => ({ v: 1, ts: iso(at), key, event: "rejected" });

		test("due: below minDays, approved, snoozed proposed/rejected and twice-rejected keys are left out", () => {
			expect(due(seenDays("a", 2))).toEqual([]);
			expect(due([...seenDays("a", 3)])).toEqual(["a"]);
			expect(
				due([...seenDays("a", 3), { v: 1, ts: iso(NOW - DAY), key: "a", event: "approved", experiment: "E-1" }]),
			).toEqual([]);
			expect(due([...seenDays("a", 3), proposed("a", NOW - 6 * DAY)])).toEqual([]);
			expect(due([...seenDays("a", 3), rejected("a", NOW - 6 * DAY)])).toEqual([]);
			const twice = [
				...seenDays("a", 3),
				rejected("a", NOW - 30 * DAY),
				proposed("a", NOW - 20 * DAY, "card"),
				rejected("a", NOW - 19 * DAY),
			];
			expect(due(twice)).toEqual([]);
		});

		test("due: snoozed-out proposed (after a log note or a timed-out card) and once-rejected come back", () => {
			expect(due([...seenDays("a", 3), proposed("a", NOW - 7 * DAY, "log")])).toEqual(["a"]);
			expect(due([...seenDays("a", 3), proposed("a", NOW - 8 * DAY, "card")])).toEqual(["a"]);
			expect(due([...seenDays("a", 3), rejected("a", NOW - 7 * DAY)])).toEqual(["a"]);
		});

		test("due: most days first, at most maxOpenCards", () => {
			const events = [...seenDays("three", 3), ...seenDays("five", 5), ...seenDays("four", 4)];
			expect(due(events)).toEqual(["five"]);
			expect(due(events, NOW, { maxOpenCards: 2 })).toEqual(["five", "four"]);
		});
	});

	describe("status sticks", () => {
		test("status sticks: a seen after approved leaves it approved", () => {
			const events: LedgerEvent[] = [
				...seenDays("a", 3),
				{ v: 1, ts: iso(NOW - DAY), key: "a", event: "approved", experiment: "E-20261111-01" },
				seen("a", dayOf(NOW)),
				{ v: 1, ts: iso(NOW), key: "a", event: "proposed", via: "log" },
			];
			const [cand] = fold(events, NOW + DAY);
			expect(cand?.status).toBe("approved");
			expect(due(events, NOW + 30 * DAY)).toEqual([]);
		});

		test("status sticks: a seen after rejected leaves it rejected", () => {
			const events: LedgerEvent[] = [
				...seenDays("a", 3),
				{ v: 1, ts: iso(NOW - DAY), key: "a", event: "rejected" },
				seen("a", dayOf(NOW)),
			];
			expect(fold(events, NOW + DAY)[0]?.status).toBe("rejected");
		});
	});

	describe("redact", () => {
		test("redact: token-shaped text in summary or evidence is masked in the note and the card", async () => {
			const token = ["xoxb", "TEST", "0"].join("-");
			const gh = `ghp_${"A".repeat(30)}`;
			const events = seenDays("leak", 3).map((e) => ({ ...e, summary: `토큰 ${token} 노출`, evidence: `log ${gh}` }));
			const [cand] = fold(events as LedgerEvent[]);
			if (cand === undefined) throw new Error("no candidate");
			const note = buildCandidateNote(cand);
			expect(note).not.toContain(token);
			expect(note).not.toContain(gh);
			expect(note).toContain("[개선 후보] leak fix 3일 반복");

			const cardRun = harness(events as LedgerEvent[], {}, () => "approved");
			await runCandidateProposals(cardRun.deps, OPEN);
			expect(cardRun.cards).toHaveLength(1);
			expect(cardRun.cards[0]).not.toContain(token);
			expect(cardRun.cards[0]).not.toContain(gh);
			const experiments = readFileSync(cardRun.deps.experimentsPath, "utf8");
			expect(experiments).not.toContain(token);
		});
	});

	describe("approval flow", () => {
		const PRIOR = "# 실험 장부\n\n## E-20261112-01 기존 항목\n- 판정: 효과\n";

		test("approval flow: approved writes approved and appends an experiment; prior bytes unchanged", async () => {
			const h = harness(seenDays("backfill-dead-origin", 3), {}, () => "approved");
			writeFileSync(h.deps.experimentsPath, PRIOR);
			expect(await runCandidateProposals(h.deps, OPEN)).toEqual(["backfill-dead-origin"]);
			const events = ledger(h).slice(3);
			expect(events.map((e) => e.event)).toEqual(["proposed", "approved"]);
			expect(events[0]).toMatchObject({ event: "proposed", via: "card" });
			const after = readFileSync(h.deps.experimentsPath);
			expect(after.subarray(0, Buffer.byteLength(PRIOR)).equals(Buffer.from(PRIOR))).toBe(true);
			const added = after.subarray(Buffer.byteLength(PRIOR)).toString("utf8");
			// NOW is 2026-11-12 09:00 KST: the id is that date's next free number, the verdict a week later.
			expect(added).toContain("## E-20261112-02 ");
			expect(added).toContain("- 판정: 대기");
			expect(added).toContain("- 판정일: 2026-11-19");
			expect(events[1]).toMatchObject({ event: "approved", experiment: "E-20261112-02" });
		});

		test("approval flow: an experiment append failure still records the approval and never rejects the pass", async () => {
			const h = harness([...seenDays("a", 3), ...seenDays("b", 3)], { maxOpenCards: 2 }, () => "approved");
			mkdirSync(h.deps.experimentsPath);
			expect(await runCandidateProposals(h.deps, OPEN)).toEqual(["a", "b"]);
			const approved = ledger(h).filter((e) => e.event === "approved");
			expect(approved).toHaveLength(2);
			expect(approved.map((e) => (e.event === "approved" ? e.experiment : ""))).toEqual(["unrecorded", "unrecorded"]);
			expect(fold(ledger(h)).map((c) => c.status)).toEqual(["approved", "approved"]);
		});

		test("approval flow: denied writes rejected only", async () => {
			const h = harness(seenDays("a", 3), {}, () => "denied");
			writeFileSync(h.deps.experimentsPath, PRIOR);
			await runCandidateProposals(h.deps, OPEN);
			expect(
				ledger(h)
					.slice(3)
					.map((e) => e.event),
			).toEqual(["proposed", "rejected"]);
			expect(readFileSync(h.deps.experimentsPath, "utf8")).toBe(PRIOR);
		});

		test("approval flow: a timeout leaves the ledger as it was when the card went out", async () => {
			let atCard = "";
			const h = harness(seenDays("a", 3), {}, (text) => {
				atCard = text;
				return "timeout";
			});
			await runCandidateProposals(h.deps, OPEN);
			expect(atCard).toContain('"event":"proposed"');
			expect(readFileSync(h.deps.ledgerPath, "utf8")).toBe(atCard);
			expect(existsSync(h.deps.experimentsPath)).toBe(false);
			expect(fold(ledger(h))[0]?.status).toBe("proposed");
		});

		test("approval flow: a card request that throws writes failed, so the candidate is due again at once", async () => {
			const h = harness(seenDays("a", 3), {}, () => {
				throw new Error("broker post failed");
			});
			expect(await runCandidateProposals(h.deps, OPEN)).toEqual(["a"]);
			expect(
				ledger(h)
					.slice(3)
					.map((e) => e.event),
			).toEqual(["proposed", "failed"]);
			expect(fold(ledger(h))[0]?.status).toBe("open");
			// No snooze: the owner never saw a card, so the next pass raises it again right away.
			expect(due(ledger(h))).toEqual(["a"]);
		});
		test("approval flow: a card-mode record failure shows no card, claims nothing and warns", async () => {
			const h = harness(seenDays("a", 3), {}, () => "approved");
			const captured: string[] = [];
			h.deps.log = createLogger({ sink: (line) => captured.push(line), clock: { now: () => NOW }, redact });
			h.deps.recordEvent = () => {
				throw new Error("ledger read-only");
			};
			expect(await runCandidateProposals(h.deps, OPEN)).toEqual([]);
			expect(h.cards).toEqual([]);
			expect(captured.some((line) => line.includes("event=candidate_record_failed"))).toBe(true);
			expect(ledger(h).map((e) => e.event)).toEqual(["seen", "seen", "seen"]);
		});

		test("approval flow: an approved-append failure is warned instead of silently losing the approval", async () => {
			const h = harness(seenDays("a", 3), {}, () => "approved");
			const captured: string[] = [];
			h.deps.log = createLogger({ sink: (line) => captured.push(line), clock: { now: () => NOW }, redact });
			h.deps.recordEvent = (path, event) => {
				if (event.event === "approved") throw new Error("disk full");
				appendEvent(path, event);
			};
			expect(await runCandidateProposals(h.deps, OPEN)).toEqual(["a"]);
			expect(h.cards).toHaveLength(1);
			expect(captured.some((line) => line.includes("event=candidate_record_failed"))).toBe(true);
			expect(ledger(h).map((e) => e.event)).toEqual(["seen", "seen", "seen", "proposed"]);
			expect(fold(ledger(h))[0]?.status).toBe("proposed");
		});
	});

	describe("gate", () => {
		const blocked: Array<[string, CandidateGate]> = [
			["frozen", { ...OPEN, frozen: true }],
			["draining", { ...OPEN, draining: true }],
			["card open", { ...OPEN, openCards: 1 }],
		];
		for (const [name, gate] of blocked) {
			test(`gate: ${name} raises nothing and leaves the ledger alone`, async () => {
				const h = harness(seenDays("a", 3), {}, () => "approved");
				const before = readFileSync(h.deps.ledgerPath, "utf8");
				expect(await runCandidateProposals(h.deps, gate)).toEqual([]);
				expect(h.cards).toEqual([]);
				expect(readFileSync(h.deps.ledgerPath, "utf8")).toBe(before);
			});
		}

		test("gate: a missing ledger raises nothing", async () => {
			const h = harness([]);
			rmSync(h.deps.ledgerPath);
			expect(await runCandidateProposals(h.deps, OPEN)).toEqual([]);
			expect(existsSync(h.deps.ledgerPath)).toBe(false);
		});
	});

	describe("ledger compaction", () => {
		const writeLedger = (events: LedgerEvent[], extra = ""): string => {
			const path = join(dir, "candidates.jsonl");
			writeFileSync(path, `${events.map((e) => JSON.stringify(e)).join("\n")}\n${extra}`);
			return path;
		};
		const proposed = (key: string, at: number, via: "log" | "card" = "log"): LedgerEvent => ({
			v: 1,
			ts: iso(at),
			key,
			event: "proposed",
			via,
		});
		const rejected = (key: string, at: number): LedgerEvent => ({ v: 1, ts: iso(at), key, event: "rejected" });

		test("compaction drops stale seen days and superseded proposals, keeps the fold identical", () => {
			const events: LedgerEvent[] = [
				...seenDays("live", 3),
				proposed("live", NOW - 20 * DAY),
				proposed("live", NOW - DAY),
				seen("ghost", dayOf(NOW - 32 * DAY)),
				seen("ghost", dayOf(NOW - 31 * DAY)),
				seen("ghost", dayOf(NOW - 30 * DAY)),
				...seenDays("done", 3),
				{ v: 1, ts: iso(NOW - DAY), key: "done", event: "approved", experiment: "E-20261111-01" },
				...seenDays("twice", 3),
				rejected("twice", NOW - 30 * DAY),
				proposed("twice", NOW - 20 * DAY, "card"),
				rejected("twice", NOW - 19 * DAY),
			];
			const path = writeLedger(events, "{not json\n\n");
			const before = parseLedger(readFileSync(path, "utf8"));
			const foldedBefore = fold(before);
			const dueBefore = due(before);
			const kept = compactLedger(path, NOW, S, silentLog);
			const afterText = readFileSync(path, "utf8");
			const after = parseLedger(afterText);
			expect(kept).toEqual(after);
			expect(fold(after)).toEqual(foldedBefore);
			expect(due(after)).toEqual(dueBefore);
			// Stale middle days are gone; the first and latest stale days stay (fold order anchor, and the fold reads
			// kind/summary from the latest).
			expect(afterText).toContain(dayOf(NOW - 32 * DAY));
			expect(afterText).not.toContain(dayOf(NOW - 31 * DAY));
			expect(afterText).toContain(dayOf(NOW - 30 * DAY));
			expect(afterText).not.toContain("{not json");
			expect(after.filter((e) => e.key === "live" && e.event === "proposed")).toHaveLength(1);
			expect(after.find((e) => e.key === "done" && e.event === "approved")).toBeDefined();
			expect(after.filter((e) => e.key === "twice" && e.event === "rejected")).toHaveLength(2);
			expect(fold(after).find((c) => c.key === "twice")?.rejections).toBe(2);
		});

		test("compaction keeps a proposed line after two rejections: the key stays due, not twice-rejected", () => {
			const events: LedgerEvent[] = [
				...seenDays("twice", 3),
				rejected("twice", NOW - 30 * DAY),
				rejected("twice", NOW - 25 * DAY),
				proposed("twice", NOW - 20 * DAY, "card"),
			];
			expect(due(events)).toEqual(["twice"]);
			const path = writeLedger(events);
			compactLedger(path, NOW, S, silentLog);
			const after = parseLedger(readFileSync(path, "utf8"));
			expect(fold(after)[0]?.status).toBe("proposed");
			expect(fold(after)[0]?.rejections).toBe(2);
			expect(due(after)).toEqual(["twice"]);
		});

		test("compaction keeps a failed line after a proposed line: the candidate stays open and due", () => {
			const events: LedgerEvent[] = [
				seen("ghost", dayOf(NOW - 42 * DAY)),
				seen("ghost", dayOf(NOW - 40 * DAY)),
				...seenDays("a", 3),
				proposed("a", NOW - DAY, "card"),
				{ v: 1, ts: iso(NOW - 30 * 60_000), key: "a", event: "failed" },
			];
			expect(fold(events).find((c) => c.key === "a")?.status).toBe("open");
			expect(due(events)).toEqual(["a"]);
			const path = writeLedger(events);
			compactLedger(path, NOW, S, silentLog);
			const after = parseLedger(readFileSync(path, "utf8"));
			// The stale ghost middle day proves a compaction really happened (a line was dropped and the file rewritten).
			expect(after.filter((e) => e.key === "ghost")).toHaveLength(2);
			expect(after.filter((e) => e.event === "failed")).toHaveLength(1);
			expect(fold(after)).toEqual(fold(events));
			expect(due(after)).toEqual(["a"]);
		});

		test("compaction skips the rename when the ledger grows mid-compaction, keeping the new line", () => {
			// A key's first line is always kept, so the stale middle day (−42) is the one a compaction would drop.
			const events: LedgerEvent[] = [
				seen("ghost", dayOf(NOW - 44 * DAY)),
				seen("ghost", dayOf(NOW - 42 * DAY)),
				seen("ghost", dayOf(NOW - 40 * DAY)),
				...seenDays("a", 3),
			];
			const path = writeLedger(events);
			const captured: string[] = [];
			const capturing = createLogger({ sink: (line) => captured.push(line), clock: { now: () => NOW }, redact });
			const kept = compactLedger(path, NOW, S, capturing, () => {
				appendEvent(path, seen("b", dayOf(NOW - DAY)));
			});
			const afterText = readFileSync(path, "utf8");
			// The append landed after the read: the file still holds the stale day (no compaction happened) and the new line.
			expect(afterText).toContain(dayOf(NOW - 42 * DAY));
			expect(afterText).toContain('"key":"b"');
			expect(captured.some((line) => line.includes("event=candidate_ledger_compact_skipped"))).toBe(true);
			expect(kept).toHaveLength(5);
		});

		test("compaction skips the rename when the ledger grows after the re-stat, keeping the new line", () => {
			// The append lands after the re-stat but before the rename (via the beforeCommit seam): the old window
			// inside writeFileAtomic would have lost the line silently, with no log at all.
			const events: LedgerEvent[] = [
				seen("ghost", dayOf(NOW - 44 * DAY)),
				seen("ghost", dayOf(NOW - 42 * DAY)),
				seen("ghost", dayOf(NOW - 40 * DAY)),
				...seenDays("a", 3),
			];
			const path = writeLedger(events);
			const captured: string[] = [];
			const capturing = createLogger({ sink: (line) => captured.push(line), clock: { now: () => NOW }, redact });
			const kept = compactLedger(path, NOW, S, capturing, undefined, () => {
				appendEvent(path, seen("b", dayOf(NOW - DAY)));
			});
			const afterText = readFileSync(path, "utf8");
			// The append landed after the re-stat: the file still holds the stale day (no compaction happened) and the new line.
			expect(afterText).toContain(dayOf(NOW - 42 * DAY));
			expect(afterText).toContain('"key":"b"');
			expect(captured.some((line) => line.includes("event=candidate_ledger_compact_skipped"))).toBe(true);
			expect(captured.some((line) => line.includes("event=candidate_ledger_compact_failed"))).toBe(false);
			expect(kept).toHaveLength(5);
		});

		test("compaction keeps a proposed line still within its snooze and a no-op pass leaves the file alone", () => {
			const snoozed = [...seenDays("snoozed", 3), proposed("snoozed", NOW - DAY)];
			expect(due(snoozed)).toEqual([]);
			const path = writeLedger(snoozed);
			compactLedger(path, NOW, S, silentLog);
			const afterText = readFileSync(path, "utf8");
			expect(afterText).toContain('"event":"proposed"');
			expect(due(parseLedger(afterText))).toEqual([]);

			const fresh = writeLedger(seenDays("fresh", 3));
			const freshBefore = readFileSync(fresh, "utf8");
			expect(compactLedger(fresh, NOW, S, silentLog)).toHaveLength(3);
			expect(readFileSync(fresh, "utf8")).toBe(freshBefore);
		});

		test("compaction keeps unknown fields on kept lines byte-identical", () => {
			const staleFirst = JSON.stringify(seen("ghost", dayOf(NOW - 41 * DAY)));
			const staleMid = JSON.stringify(seen("ghost", dayOf(NOW - 40 * DAY)));
			const staleLatest = JSON.stringify(seen("ghost", dayOf(NOW - 39 * DAY)));
			const live = JSON.stringify({ ...seen("live", dayOf(NOW - DAY)), note: "keep-me" });
			const path = join(dir, "candidates.jsonl");
			writeFileSync(path, `${staleFirst}\n${staleMid}\n${staleLatest}\n${live}\n`);
			compactLedger(path, NOW, S, silentLog);
			const afterText = readFileSync(path, "utf8");
			expect(afterText).not.toContain(dayOf(NOW - 40 * DAY));
			expect(afterText).toContain(dayOf(NOW - 41 * DAY));
			expect(afterText).toContain('"note":"keep-me"');
			expect(afterText).toContain(live);
		});

		test("a pass compacts a stale ledger and still raises the due candidate", async () => {
			const events: LedgerEvent[] = [
				seen("ghost", dayOf(NOW - 42 * DAY)),
				seen("ghost", dayOf(NOW - 41 * DAY)),
				seen("ghost", dayOf(NOW - 40 * DAY)),
				...seenDays("live", 3),
			];
			const h = harness(events, {}, () => "timeout");
			await runCandidateProposals(h.deps, OPEN);
			expect(h.cards).toHaveLength(1);
			expect(h.cards[0]).toContain("live");
			const afterText = readFileSync(h.deps.ledgerPath, "utf8");
			expect(afterText).toContain(dayOf(NOW - 42 * DAY));
			expect(afterText).not.toContain(dayOf(NOW - 41 * DAY));
			expect(afterText).toContain(dayOf(NOW - 40 * DAY));
		});

		test("compaction keeps each key's first line: an approved key does not vanish and the fold order holds", () => {
			// a: old seen, approved, in-window seen. Dropping the first (old) seen would put the kept approved first, the
			// fold's approved-guard would skip the in-window seen, and the key would vanish from the fold.
			const events: LedgerEvent[] = [
				seen("a", dayOf(NOW - 30 * DAY)),
				{ v: 1, ts: iso(NOW - 20 * DAY), key: "a", event: "approved", experiment: "E-1" },
				seen("a", dayOf(NOW - DAY)),
				// b's first line is old (dropped without the anchor) and c's only line sits before b's in-window one:
				// without the anchor the fold order flips to a, c, b (first occurrence decides).
				seen("b", dayOf(NOW - 30 * DAY)),
				seen("c", dayOf(NOW - DAY)),
				seen("b", dayOf(NOW - DAY)),
			];
			const path = writeLedger(events);
			const before = parseLedger(readFileSync(path, "utf8"));
			expect(fold(before).map((c) => c.key)).toEqual(["a", "b", "c"]);
			compactLedger(path, NOW, S, silentLog);
			const after = parseLedger(readFileSync(path, "utf8"));
			expect(fold(after)).toEqual(fold(before));
			expect(due(after)).toEqual(due(before));
			expect(after[0]).toMatchObject({ key: "a", event: "seen", day: dayOf(NOW - 30 * DAY) });
		});

		test("compaction keeps only the first approved: a second approved cannot pull a proposed past the fold's guard", () => {
			// Two approved lines for one key (a hand-edited or raced ledger): the fold stops at the first, so the second
			// approved and the proposed after it are dead lines and drop.
			const events: LedgerEvent[] = [
				...seenDays("a", 3),
				proposed("a", NOW - 20 * DAY),
				{ v: 1, ts: iso(NOW - 19 * DAY), key: "a", event: "approved", experiment: "E-1" },
				proposed("a", NOW - 18 * DAY),
				{ v: 1, ts: iso(NOW - 17 * DAY), key: "a", event: "approved", experiment: "E-2" },
			];
			const path = writeLedger(events);
			const before = parseLedger(readFileSync(path, "utf8"));
			compactLedger(path, NOW, S, silentLog);
			const after = parseLedger(readFileSync(path, "utf8"));
			expect(after.filter((e) => e.event === "approved")).toHaveLength(1);
			expect(after.filter((e) => e.event === "proposed")).toHaveLength(1);
			expect(fold(after)).toEqual(fold(before));
			expect(due(after)).toEqual(due(before));
		});

		test("a ledger over 1 MiB warns candidate_ledger_large", () => {
			const lines: string[] = [];
			let bytes = 0;
			for (let i = 0; bytes < MAX_LEDGER_BYTES + 1024; i++) {
				const line = JSON.stringify(seen(`k-${i}`, dayOf(NOW - DAY)));
				lines.push(line);
				bytes += Buffer.byteLength(line) + 1;
			}
			const path = join(dir, "candidates.jsonl");
			writeFileSync(path, `${lines.join("\n")}\n`);
			expect(Buffer.byteLength(readFileSync(path, "utf8"))).toBeGreaterThan(MAX_LEDGER_BYTES);
			const captured: string[] = [];
			const capturing = createLogger({ sink: (line) => captured.push(line), clock: { now: () => NOW }, redact });
			compactLedger(path, NOW, S, capturing);
			expect(captured.some((line) => line.includes("event=candidate_ledger_large"))).toBe(true);
		});
	});

	describe("real fixture", () => {
		test("real fixture: retros of 11-09..11-11 yield exactly backfill-dead-origin", () => {
			const text = readFileSync(join(import.meta.dir, "fixtures", "candidates-2026-11-09_11.jsonl"), "utf8");
			const events = parseLedger(text);
			expect(events).toHaveLength(text.trim().split("\n").length);
			const picked = dueCandidates(foldCandidates(events, NOW, S), S, NOW);
			expect(picked.map((c) => c.key)).toEqual(["backfill-dead-origin"]);
			expect(picked[0]?.distinctDays).toBe(3);
		});
	});

	describe("ledger append and config", () => {
		test("appendEvent keeps a line without its final newline separate", () => {
			const path = join(dir, "candidates.jsonl");
			writeFileSync(path, JSON.stringify(seen("a", "2026-11-10")));
			appendEvent(path, seen("a", "2026-11-11"));
			expect(parseLedger(readFileSync(path, "utf8"))).toHaveLength(2);
		});

		test("appendEvent adds no blank line when the ledger already ends with a newline", () => {
			const path = join(dir, "candidates.jsonl");
			writeFileSync(path, `${JSON.stringify(seen("a", "2026-11-10"))}\n`);
			appendEvent(path, seen("a", "2026-11-11"));
			expect(readFileSync(path, "utf8").split("\n")).toHaveLength(3);
			expect(parseLedger(readFileSync(path, "utf8"))).toHaveLength(2);
		});

		test("appendEvent on an empty ledger writes one line", () => {
			const path = join(dir, "candidates.jsonl");
			writeFileSync(path, "");
			appendEvent(path, seen("a", "2026-11-11"));
			expect(parseLedger(readFileSync(path, "utf8"))).toHaveLength(1);
		});

		test("appendEvent keeps a large ledger without its final newline separate", () => {
			const path = join(dir, "candidates.jsonl");
			const lines = Array.from({ length: 2000 }, (_, i) => JSON.stringify(seen(`k-${i}`, "2026-11-10")));
			writeFileSync(path, lines.join("\n"));
			appendEvent(path, seen("a", "2026-11-11"));
			expect(parseLedger(readFileSync(path, "utf8"))).toHaveLength(2001);
		});
	});
});
