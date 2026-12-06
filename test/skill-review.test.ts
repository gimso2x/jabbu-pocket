import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon/daemon";
import { createLogger } from "../src/log";
import type { OmpFinal, OmpSessionDriver } from "../src/omp/driver";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { writeFreeze } from "../src/ops/freeze";
import { redact } from "../src/redact";
import { withSkillLock } from "../src/review/skill-io";
import { verifySkillLock, writeSkillLock } from "../src/review/skill-lock";
import {
	backupSkillRevision,
	buildSkillReviewPrompt,
	extractProposals,
	installSkill,
	listSkillRevisions,
	readSessionDigest,
	renderSkillFile,
	rollbackSkill,
	runSkillReview,
	SKILL_REVIEW_ORIGIN,
	type SkillProposal,
	type SkillReviewDeps,
	savePendingProposals,
	skillDirOf,
	skillInstallState,
} from "../src/review/skills";
import { injectTargetLine } from "../src/safety/inject-target";
import { discordBinding, makeHome, OWNER_DM, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { killSpawned, runMain } from "./helpers/daemon-process";
import { daemonTestOptions } from "./helpers/disk";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jabbu-review-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const log = () => createLogger({ sink: () => undefined, clock: { now: () => 0 }, redact });

/** Minimal driver: one canned answer through onFinal, nothing else. */
function fakeDriver(answer: string, status: OmpFinal["status"] = "completed"): OmpSessionDriver {
	const listeners = new Set<(final: OmpFinal) => void>();
	return {
		start: async () => undefined,
		prompt: async (text: string) => {
			expect(text).toContain("[스킬 리뷰]");
			queueMicrotask(() => {
				for (const listener of listeners) listener({ opRef: "op1", status, text: answer });
			});
			return "op1";
		},
		steer: async () => undefined,
		abort: async () => undefined,
		newSession: async () => ({ cancelled: false }),
		openSession: async () => ({ resumed: false, sessionId: "s" }),
		switchSession: async () => ({ cancelled: false }),
		availableModels: async () => [],
		setModel: async (model: string) => model,
		thinkingLevels: async () => [],
		setThinking: async () => undefined,
		compact: async () => ({ tokensBefore: 0, summary: "" }),
		state: async () => ({ sessionId: "s", idle: true, settled: true, queuedMessageCount: 0, messageCount: 0 }),
		leafId: async () => null,
		entriesSince: async () => ({ entries: [], leafId: null }),
		onFinal: (listener: (final: OmpFinal) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		onEvent: () => () => undefined,
		stop: async () => undefined,
		pid: undefined,
		exited: async () => ({ code: 0, expected: true, stderr: "" }),
	} as unknown as OmpSessionDriver;
}

const PROPOSAL_JSON = JSON.stringify([
	{
		action: "create",
		name: "release-checklist",
		description: "Use when cutting a jabbu release",
		content: "1. bun test\n2. bun run check\n3. tag",
		evidence: "이 대화에서 릴리스 절차를 두 번 통과시켰다",
		checks: [
			{ situation: "오너가 릴리스를 요청할 때", expect: "스킬이 발동해 절차를 따른다" },
			{ situation: "평소 코드 수정 요청", expect: "스킬이 발동하지 않는다" },
		],
	},
]);

describe("extractProposals", () => {
	test("parses a fenced JSON array and refuses bad shapes", () => {
		expect(extractProposals(`\`\`\`json\n${PROPOSAL_JSON}\n\`\`\``)).toEqual([
			{
				action: "create",
				name: "release-checklist",
				description: "Use when cutting a jabbu release",
				content: "1. bun test\n2. bun run check\n3. tag",
				evidence: "이 대화에서 릴리스 절차를 두 번 통과시켰다",
				checks: [
					{ situation: "오너가 릴리스를 요청할 때", expect: "스킬이 발동해 절차를 따른다" },
					{ situation: "평소 코드 수정 요청", expect: "스킬이 발동하지 않는다" },
				],
			},
		]);
		expect(extractProposals("NO_PROPOSAL")).toEqual([]);
		expect(extractProposals("nothing useful")).toEqual([]);
		expect(extractProposals('[{"name":"Bad Name","description":"d","content":"c"}]')).toEqual([]);
		expect(extractProposals('[{"name":"ok","description":"","content":"c"}]')).toEqual([]);
	});

	test("a first JSON candidate with no valid proposal does not shadow a later valid one", () => {
		const bad = JSON.stringify([{ action: "create", name: "leak", description: "d", content: "c" }]);
		expect(extractProposals(`${bad}\n${PROPOSAL_JSON}`).map((p) => p.name)).toEqual(["release-checklist"]);
		expect(extractProposals(`\`\`\`json\n${bad}\n${PROPOSAL_JSON}\n\`\`\``).map((p) => p.name)).toEqual([
			"release-checklist",
		]);
		// A wrapper object first, then a valid array: the wrapper is skipped, not unwrapped.
		expect(
			extractProposals(`${JSON.stringify({ proposals: [JSON.parse(bad)[0]] })}\n${PROPOSAL_JSON}`).map((p) => p.name),
		).toEqual(["release-checklist"]);
		expect(extractProposals(bad)).toEqual([]);
	});

	test("a skill named revisions is dropped: it would collide with the revisions directory", () => {
		const item = (JSON.parse(PROPOSAL_JSON) as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
		item.name = "revisions";
		expect(extractProposals(JSON.stringify([item]))).toEqual([]);
	});

	test("adoption gate: a proposal without session evidence or with unpaired checks is dropped", () => {
		const base = { action: "create", name: "gated", description: "d", content: "c" };
		const check = { situation: "s", expect: "e" };
		expect(extractProposals(JSON.stringify([{ ...base, checks: [check, check] }]))).toEqual([]);
		expect(extractProposals(JSON.stringify([{ ...base, evidence: "통과 근거", checks: [check] }]))).toEqual([]);
		expect(
			extractProposals(
				JSON.stringify([{ ...base, evidence: "통과 근거", checks: [check, { situation: "", expect: "e" }] }]),
			),
		).toEqual([]);
		expect(
			extractProposals(
				JSON.stringify([{ ...base, evidence: "통과 근거", checks: [check, check, check, check, check] }]),
			),
		).toEqual([]);
		expect(extractProposals(JSON.stringify([{ ...base, evidence: "통과 근거", checks: [check, check] }]))).toHaveLength(
			1,
		);
	});

	test("a proposal carrying a token-shaped secret is refused", () => {
		const tainted = JSON.stringify([
			// Assembled at runtime so secret scanners (gitleaks) do not flag the fixture; the value is unchanged.
			{
				action: "create",
				name: "leak",
				description: "d",
				content: `token: ${["xoxb", "1234567890", "abcdefghij"].join("-")}`,
				evidence: "e",
				checks: [
					{ situation: "s", expect: "e" },
					{ situation: "s", expect: "e" },
				],
			},
		]);
		expect(extractProposals(tainted)).toEqual([]);
	});
});

describe("renderSkillFile / savePendingProposals", () => {
	const gated: SkillProposal = {
		action: "create",
		name: "release-checklist",
		description: "Use when cutting a release",
		content: "steps",
		evidence: "이 대화에서 통한 근거",
		checks: [
			{ situation: "릴리스 요청", expect: "발동" },
			{ situation: "평소 수정 요청", expect: "미발동" },
		],
	};

	test("renders frontmatter, appends the adoption-check section and writes 0600 pending files", () => {
		const rendered = renderSkillFile(gated);
		expect(
			rendered.startsWith("---\nname: release-checklist\ndescription: Use when cutting a release\n---\n\nsteps\n"),
		).toBe(true);
		expect(rendered).toContain("## 채택 검증");
		expect(rendered).toContain("- 릴리스 요청 → 발동");
		expect(rendered).toContain("jabbu-pocket skills rollback release-checklist");
		expect(rendered).toContain("다른 경로(예: GLM 크론 모니터)");
		const paths = savePendingProposals(dir, [gated], 1_700_000_000_000);
		expect(paths).toHaveLength(1);
		expect(readdirSync(join(dir, "skills-pending"))).toHaveLength(1);
		expect(JSON.parse(readFileSync(paths[0] as string, "utf8"))).toMatchObject({ name: "release-checklist" });
	});

	test("a body that already carries the adoption-check heading is not given a second one", () => {
		const withSection = renderSkillFile({ ...gated, content: "steps\n\n## 채택 검증\n\n직접 쓴 절" });
		expect(withSection.match(/## 채택 검증/g)).toHaveLength(1);
	});

	test("a proposal whose name is already pending returns the existing path and writes no new file", () => {
		const first = savePendingProposals(dir, [gated], 1_700_000_000_000);
		expect(first).toHaveLength(1);
		expect(readdirSync(join(dir, "skills-pending"))).toHaveLength(1);
		// A second !distill proposes the same name (denied before, still uninstalled): no duplicate file.
		const again = savePendingProposals(dir, [{ ...gated, content: "새로 쓴 본문" }], 1_700_000_100_000);
		expect(again).toEqual(first);
		expect(readdirSync(join(dir, "skills-pending"))).toHaveLength(1);
		expect(JSON.parse(readFileSync(first[0] as string, "utf8"))).toMatchObject({ name: "release-checklist" });
		// Same path, but the file now holds the new proposal, not the first one's snapshot.
		expect(JSON.parse(readFileSync(first[0] as string, "utf8"))).toMatchObject({ content: "새로 쓴 본문" });
	});
});

describe("readSessionDigest", () => {
	test("reads the newest session file and keeps the last messages", async () => {
		const sessionDir = join(dir, "e1");
		mkdirSync(sessionDir, { recursive: true });
		const lines = [
			{ message: { role: "user", content: "첫 질문" } },
			{ message: { role: "assistant", content: [{ type: "text", text: "첫 답" }] } },
			{ message: { role: "user", content: "둘째 질문" } },
			{ message: { role: "assistant", content: "둘째 답" } },
		];
		writeFileSync(join(sessionDir, "s.jsonl"), lines.map((line) => JSON.stringify(line)).join("\n"));
		const digest = await readSessionDigest(sessionDir, 3);
		expect(digest).toContain("오너: 둘째 질문");
		expect(digest).toContain("봇: 둘째 답");
		expect(digest).not.toContain("첫 질문");
	});

	test("keeps the last messages of a session spanning several read chunks, in order", async () => {
		const sessionDir = join(dir, "e-large");
		mkdirSync(sessionDir, { recursive: true });
		const rows: string[] = [];
		for (let i = 0; i < 4_000; i += 1) {
			rows.push(JSON.stringify({ message: { role: i % 2 === 0 ? "user" : "assistant", content: `메시지 ${i}` } }));
		}
		writeFileSync(join(sessionDir, "s.jsonl"), rows.join("\n"));
		expect(statSync(join(sessionDir, "s.jsonl")).size).toBeGreaterThan(64 * 1024);
		const digest = await readSessionDigest(sessionDir, 3);
		expect(digest).toBe("봇: 메시지 3997\n오너: 메시지 3998\n봇: 메시지 3999");
	});

	test("reassembles lines and multi-byte characters cut by chunk boundaries", async () => {
		const sessionDir = join(dir, "e-boundary");
		mkdirSync(sessionDir, { recursive: true });
		const rows = [
			{ message: { role: "user", content: "😀".repeat(10) } },
			{ message: { role: "assistant", content: "한글 답변 😀 mix" } },
			{ message: { role: "user", content: "마지막 질문" } },
		];
		writeFileSync(join(sessionDir, "s.jsonl"), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
		for (const chunkSize of [1, 2, 3, 4, 5, 7, 64]) {
			const digest = await readSessionDigest(sessionDir, 24, 800, 12_000, chunkSize);
			expect(digest).toBe("오너: 😀😀😀😀😀😀😀😀😀😀\n봇: 한글 답변 😀 mix\n오너: 마지막 질문");
			expect(digest.isWellFormed()).toBe(true);
		}
	});

	test("skips a torn last line while reading backwards in chunks", async () => {
		const sessionDir = join(dir, "e-torn");
		mkdirSync(sessionDir, { recursive: true });
		const rows = [
			{ message: { role: "user", content: "완전한 질문" } },
			{ message: { role: "assistant", content: "완전한 답" } },
		];
		writeFileSync(join(sessionDir, "s.jsonl"), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n{"torn":`);
		const digest = await readSessionDigest(sessionDir, 24, 800, 12_000, 7);
		expect(digest).toBe("오너: 완전한 질문\n봇: 완전한 답");
	});

	test("an empty newest file falls back to the older file with content", async () => {
		const sessionDir = join(dir, "e-empty-newest");
		mkdirSync(sessionDir, { recursive: true });
		const oldPath = join(sessionDir, "old.jsonl");
		const newPath = join(sessionDir, "new.jsonl");
		writeFileSync(oldPath, `${JSON.stringify({ message: { role: "user", content: "이전 세션 질문" } })}\n`);
		writeFileSync(newPath, "");
		// The empty file is newer by mtime, so a newest-only pick would digest "".
		utimesSync(oldPath, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
		utimesSync(newPath, new Date(1_700_000_100_000), new Date(1_700_000_100_000));
		expect(await readSessionDigest(sessionDir, 24)).toBe("오너: 이전 세션 질문");
	});

	// The pick reuses `newestSessionFile`, so a FIFO (opening it would block the reader), an out-of-dir symlink
	// and an empty file are all skipped the way omp's own resume skips them; only the deterministic order is
	// pinned here — a FIFO is deliberately not constructed, since a regressed open would hang the test.
	test("an mtime tie is broken deterministically instead of by readdir order", async () => {
		const sessionDir = join(dir, "e-tie");
		mkdirSync(sessionDir, { recursive: true });
		const aPath = join(sessionDir, "a.jsonl");
		const bPath = join(sessionDir, "b.jsonl");
		writeFileSync(aPath, `${JSON.stringify({ message: { role: "user", content: "a의 질문" } })}\n`);
		writeFileSync(bPath, `${JSON.stringify({ message: { role: "user", content: "b의 질문" } })}\n`);
		const at = new Date(1_700_000_000_000);
		utimesSync(aPath, at, at);
		utimesSync(bPath, at, at);
		// Same mtime: the later-created file wins on creation time (then name), on every filesystem, so the
		// pick is the same on every run instead of following readdir order.
		const first = await readSessionDigest(sessionDir, 24);
		const second = await readSessionDigest(sessionDir, 24);
		expect(first).toBe("오너: b의 질문");
		expect(second).toBe(first);
	});
});

describe("runSkillReview", () => {
	function deps(
		verdict: "approved" | "denied" | "timeout",
		answer = PROPOSAL_JSON,
	): SkillReviewDeps & {
		installed: string[];
		notices: string[];
	} {
		const installed: string[] = [];
		const notices: string[] = [];
		return {
			installed,
			notices,
			makeDriver: () => fakeDriver(answer),
			readDigest: () => Promise.resolve("오너: 릴리스 절차를 자주 물어봄"),
			savePending: (proposals) => savePendingProposals(dir, proposals, 1_700_000_000_000),
			install: (proposal) => {
				installed.push(proposal.name);
				return Promise.resolve();
			},
			skillState: (name) => (existsSync(join(skillDirOf(name, dir), "SKILL.md")) ? "installed" : "absent"),
			requestApproval: () => Promise.resolve(verdict),
			notify: (text) => {
				notices.push(text);
				return Promise.resolve();
			},
			log: log(),
			now: () => 1_700_000_000_000,
		};
	}

	test("approved proposals are installed and announced", async () => {
		const d = deps("approved");
		const result = await runSkillReview(d, { sessionDir: join(dir, "review") });
		expect(result).toEqual({ proposals: 1, installed: 1 });
		expect(d.installed).toEqual(["release-checklist"]);
		expect(d.notices.at(-1)).toContain("스킬 1개 설치");
	});

	test("denied proposals stay pending and are announced as not installed", async () => {
		const d = deps("denied");
		const result = await runSkillReview(d, { sessionDir: join(dir, "review") });
		expect(result).toEqual({ proposals: 1, installed: 0 });
		expect(d.installed).toEqual([]);
		expect(d.notices.at(-1)).toContain("승인하지 않아 설치 안 함");
	});

	test("a timed-out review with announceEmpty tells the owner, without it stays quiet", async () => {
		const d = deps("approved");
		const driver = fakeDriver(PROPOSAL_JSON);
		driver.prompt = async () => "op1";
		d.makeDriver = () => driver;
		const options = { sessionDir: join(dir, "review"), timeoutMs: 10 };
		expect(await runSkillReview(d, options)).toEqual({ proposals: 0, installed: 0 });
		expect(d.notices).toEqual([]);
		expect(await runSkillReview(d, { ...options, announceEmpty: true })).toEqual({ proposals: 0, installed: 0 });
		expect(d.notices.at(-1)).toContain("시간 안에 끝나지 않았어요");
	});

	test("a failed review with announceEmpty tells the owner, without it stays quiet", async () => {
		const failed = deps("approved", "boom");
		failed.makeDriver = () => fakeDriver("boom", "error");
		expect(await runSkillReview(failed, { sessionDir: join(dir, "review") })).toEqual({
			proposals: 0,
			installed: 0,
		});
		expect(failed.notices).toEqual([]);
		expect(await runSkillReview(failed, { sessionDir: join(dir, "review"), announceEmpty: true })).toEqual({
			proposals: 0,
			installed: 0,
		});
		expect(failed.notices.at(-1)).toContain("끝내지 못했어요");
	});

	test("denied proposals name every pending path, not just the first", async () => {
		const three = JSON.stringify(
			["first-skill", "second-skill", "third-skill"].map((name) => ({
				action: "create",
				name,
				description: `Use when ${name}`,
				content: "body",
				evidence: "이 대화에서 통한 근거",
				checks: [
					{ situation: "s1", expect: "e1" },
					{ situation: "s2", expect: "e2" },
				],
			})),
		);
		const d = deps("denied", three);
		expect(await runSkillReview(d, { sessionDir: join(dir, "review") })).toEqual({ proposals: 3, installed: 0 });
		const notice = d.notices.at(-1) ?? "";
		expect(notice).toContain("승인하지 않아 설치 안 함");
		for (const name of ["first-skill", "second-skill", "third-skill"]) expect(notice).toContain(name);
	});

	test("a throwing approval request still notifies with the pending paths before propagating", async () => {
		const d = deps("approved");
		d.requestApproval = () => Promise.reject(new Error("broker down"));
		await expect(runSkillReview(d, { sessionDir: join(dir, "review") })).rejects.toThrow("broker down");
		expect(d.notices.at(-1)).toContain("승인 요청에 실패했어요");
		expect(d.notices.at(-1)).toContain("release-checklist");
	});

	test("an approved run whose final notify throws still returns the installs and logs the notify failure", async () => {
		const d = deps("approved");
		d.notify = () => Promise.reject(new Error("adapter down"));
		const captured: string[] = [];
		d.log = createLogger({ sink: (line) => captured.push(line), clock: { now: () => 1_700_000_000_000 }, redact });
		expect(await runSkillReview(d, { sessionDir: join(dir, "review") })).toEqual({ proposals: 1, installed: 1 });
		expect(d.installed).toEqual(["release-checklist"]);
		expect(captured.some((line) => line.includes("event=skill_review_notify_failed"))).toBe(true);
	});

	test("a denied run whose notify throws still returns instead of failing the review", async () => {
		const d = deps("denied");
		d.notify = () => Promise.reject(new Error("adapter down"));
		const captured: string[] = [];
		d.log = createLogger({ sink: (line) => captured.push(line), clock: { now: () => 1_700_000_000_000 }, redact });
		expect(await runSkillReview(d, { sessionDir: join(dir, "review") })).toEqual({ proposals: 1, installed: 0 });
		expect(captured.some((line) => line.includes("event=skill_review_notify_failed"))).toBe(true);
	});

	test("a throwing savePending ends the review with a failure note instead of silence", async () => {
		const d = deps("approved");
		d.savePending = () => {
			throw new Error("ENOSPC");
		};
		const captured: string[] = [];
		d.log = createLogger({ sink: (line) => captured.push(line), clock: { now: () => 1_700_000_000_000 }, redact });
		expect(await runSkillReview(d, { sessionDir: join(dir, "review"), announceEmpty: true })).toEqual({
			proposals: 1,
			installed: 0,
		});
		expect(d.notices).toHaveLength(1);
		expect(d.notices[0]).toContain("저장하지 못했어요");
		expect(captured.some((line) => line.includes("event=skill_pending_failed"))).toBe(true);
	});

	test("a throwing savePending without announceEmpty still logs instead of throwing", async () => {
		const d = deps("approved");
		d.savePending = () => {
			throw new Error("ENOSPC");
		};
		const captured: string[] = [];
		d.log = createLogger({ sink: (line) => captured.push(line), clock: { now: () => 1_700_000_000_000 }, redact });
		expect(await runSkillReview(d, { sessionDir: join(dir, "review") })).toEqual({ proposals: 1, installed: 0 });
		expect(d.notices).toEqual([]);
		expect(captured.some((line) => line.includes("event=skill_pending_failed"))).toBe(true);
	});

	test("NO_PROPOSAL and failed reviews install nothing", async () => {
		const none = deps("approved", "NO_PROPOSAL");
		expect(await runSkillReview(none, { sessionDir: join(dir, "review") })).toEqual({ proposals: 0, installed: 0 });
		// The periodic review stays quiet on an empty result; an explicit !distill announces it.
		expect(none.notices).toEqual([]);
		expect(await runSkillReview(none, { sessionDir: join(dir, "review"), announceEmpty: true })).toEqual({
			proposals: 0,
			installed: 0,
		});
		expect(none.notices.at(-1)).toContain("제안할 만한 절차가 없었어요");
		const failed = deps("approved", "boom");
		failed.makeDriver = () => fakeDriver("boom", "error");
		expect(await runSkillReview(failed, { sessionDir: join(dir, "review") })).toEqual({ proposals: 0, installed: 0 });
	});

	/** Approved review whose installs run the real `installSkill` into a fake user home under `dir`. */
	function realInstall(
		answer: string,
	): SkillReviewDeps & { installed: string[]; notices: string[]; summaries: string[] } {
		const d = deps("approved", answer);
		const summaries: string[] = [];
		d.install = async (proposal) => {
			d.installed.push(proposal.name);
			installSkill(skillDirOf(proposal.name, dir), proposal, 1_700_000_000_000);
		};
		d.requestApproval = (summary) => {
			summaries.push(summary);
			return Promise.resolve("approved");
		};
		return Object.assign(d, { summaries });
	}

	/** A patch proposal for `name`, as the review driver would answer it. */
	const patchJson = (name: string): string =>
		JSON.stringify([
			{
				action: "patch",
				name,
				description: "Use when x",
				content: "body",
				evidence: "이 대화에서 통한 근거",
				checks: [
					{ situation: "s1", expect: "e1" },
					{ situation: "s2", expect: "e2" },
				],
			},
		]);

	test("a create for a name that already has a SKILL.md is dropped before any approval card", async () => {
		const skill = skillDirOf("release-checklist", dir);
		mkdirSync(skill, { recursive: true });
		writeFileSync(join(skill, "SKILL.md"), "오너가 직접 쓴 스킬\n");
		const d = realInstall(PROPOSAL_JSON);
		expect(await runSkillReview(d, { sessionDir: join(dir, "review") })).toEqual({ proposals: 0, installed: 0 });
		expect(d.summaries).toEqual([]);
		expect(d.installed).toEqual([]);
		expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toBe("오너가 직접 쓴 스킬\n");
		expect(listSkillRevisions(skill)).toEqual([]);
	});

	test("a patch for a skill that is not installed is dropped before any approval card", async () => {
		const patch = JSON.stringify([
			{
				action: "patch",
				name: "missing-skill",
				description: "Use when x",
				content: "body",
				evidence: "이 대화에서 통한 근거",
				checks: [
					{ situation: "s1", expect: "e1" },
					{ situation: "s2", expect: "e2" },
				],
			},
		]);
		const d = realInstall(patch);
		expect(await runSkillReview(d, { sessionDir: join(dir, "review") })).toEqual({ proposals: 0, installed: 0 });
		expect(d.summaries).toEqual([]);
		expect(existsSync(join(skillDirOf("missing-skill", dir), "SKILL.md"))).toBe(false);
	});

	test("a create for a skill whose SKILL.md is a symlink is dropped before any approval card", async () => {
		const skill = skillDirOf("release-checklist", dir);
		mkdirSync(skill, { recursive: true });
		writeFileSync(join(dir, "real-skill.md"), "오너가 직접 쓴 스킬\n");
		symlinkSync(join(dir, "real-skill.md"), join(skill, "SKILL.md"));
		const d = realInstall(PROPOSAL_JSON);
		d.skillState = (name) => skillInstallState(name, dir);
		expect(await runSkillReview(d, { sessionDir: join(dir, "review") })).toEqual({ proposals: 0, installed: 0 });
		expect(d.summaries).toEqual([]);
		expect(d.installed).toEqual([]);
		expect(readFileSync(join(dir, "real-skill.md"), "utf8")).toBe("오너가 직접 쓴 스킬\n");
	});

	test("a patch for a skill whose SKILL.md is a symlink is dropped before any approval card", async () => {
		const skill = skillDirOf("missing-skill", dir);
		mkdirSync(skill, { recursive: true });
		writeFileSync(join(dir, "real-skill.md"), "오너가 직접 쓴 스킬\n");
		symlinkSync(join(dir, "real-skill.md"), join(skill, "SKILL.md"));
		const patch = JSON.stringify([
			{
				action: "patch",
				name: "missing-skill",
				description: "Use when x",
				content: "body",
				evidence: "이 대화에서 통한 근거",
				checks: [
					{ situation: "s1", expect: "e1" },
					{ situation: "s2", expect: "e2" },
				],
			},
		]);
		const d = realInstall(patch);
		d.skillState = (name) => skillInstallState(name, dir);
		expect(await runSkillReview(d, { sessionDir: join(dir, "review") })).toEqual({ proposals: 0, installed: 0 });
		expect(d.summaries).toEqual([]);
		expect(d.installed).toEqual([]);
		expect(readFileSync(join(dir, "real-skill.md"), "utf8")).toBe("오너가 직접 쓴 스킬\n");
	});

	test("a patch for a skill whose directory is a symlink is dropped before any approval card", async () => {
		const real = join(dir, "real-skill-dir");
		mkdirSync(real, { recursive: true });
		writeFileSync(join(real, "SKILL.md"), "오너가 직접 쓴 스킬\n");
		mkdirSync(join(dir, ".omp", "agent", "managed-skills"), { recursive: true });
		symlinkSync(real, skillDirOf("release-checklist", dir));
		expect(skillInstallState("release-checklist", dir)).toBe("unsafe");
		const d = realInstall(patchJson("release-checklist"));
		d.skillState = (name) => skillInstallState(name, dir);
		expect(await runSkillReview(d, { sessionDir: join(dir, "review") })).toEqual({ proposals: 0, installed: 0 });
		expect(d.summaries).toEqual([]);
		expect(d.installed).toEqual([]);
		expect(readFileSync(join(real, "SKILL.md"), "utf8")).toBe("오너가 직접 쓴 스킬\n");
	});

	test("a patch for a skill whose revisions/ is a symlink is dropped before any approval card", async () => {
		const skill = skillDirOf("release-checklist", dir);
		mkdirSync(skill, { recursive: true });
		writeFileSync(join(skill, "SKILL.md"), "기존 스킬\n");
		mkdirSync(join(dir, "real-revisions"), { recursive: true });
		symlinkSync(join(dir, "real-revisions"), join(skill, "revisions"));
		expect(skillInstallState("release-checklist", dir)).toBe("unsafe");
		const d = realInstall(patchJson("release-checklist"));
		d.skillState = (name) => skillInstallState(name, dir);
		expect(await runSkillReview(d, { sessionDir: join(dir, "review") })).toEqual({ proposals: 0, installed: 0 });
		expect(d.summaries).toEqual([]);
		expect(d.installed).toEqual([]);
		expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toBe("기존 스킬\n");
	});

	test("a patch for a skill with a real revisions/ directory still reaches a card", async () => {
		const skill = skillDirOf("release-checklist", dir);
		mkdirSync(join(skill, "revisions"), { recursive: true });
		writeFileSync(join(skill, "SKILL.md"), "기존 스킬\n");
		expect(skillInstallState("release-checklist", dir)).toBe("installed");
		const d = realInstall(patchJson("release-checklist"));
		d.skillState = (name) => skillInstallState(name, dir);
		expect(await runSkillReview(d, { sessionDir: join(dir, "review") })).toEqual({ proposals: 1, installed: 1 });
		expect(d.summaries).toHaveLength(1);
		expect(d.installed).toEqual(["release-checklist"]);
	});

	test("a throwing notify with announceEmpty still returns instead of failing the review", async () => {
		const throwingNotify = () => Promise.reject(new Error("adapter down"));
		// Driver error (the catch path): start throws before any final arrives.
		const crashed = deps("approved");
		crashed.makeDriver = () => {
			const driver = fakeDriver("boom", "error");
			driver.start = async () => {
				throw new Error("driver down");
			};
			return driver;
		};
		crashed.notify = throwingNotify;
		expect(await runSkillReview(crashed, { sessionDir: join(dir, "review"), announceEmpty: true })).toEqual({
			proposals: 0,
			installed: 0,
		});
		// Timeout / unfinished review.
		const timedOut = deps("approved");
		const driver = fakeDriver(PROPOSAL_JSON);
		driver.prompt = async () => "op1";
		timedOut.makeDriver = () => driver;
		timedOut.notify = throwingNotify;
		expect(
			await runSkillReview(timedOut, { sessionDir: join(dir, "review"), timeoutMs: 10, announceEmpty: true }),
		).toEqual({ proposals: 0, installed: 0 });
		// No proposal.
		const none = deps("approved", "NO_PROPOSAL");
		none.notify = throwingNotify;
		const captured: string[] = [];
		none.log = createLogger({ sink: (line) => captured.push(line), clock: { now: () => 1_700_000_000_000 }, redact });
		expect(await runSkillReview(none, { sessionDir: join(dir, "review"), announceEmpty: true })).toEqual({
			proposals: 0,
			installed: 0,
		});
		// The swallowed announceEmpty failure is still logged, like the denied/final notifies.
		expect(captured.some((line) => line.includes("event=skill_review_notify_failed"))).toBe(true);
		// Proposals but none applicable (a create for an installed skill).
		const skill = skillDirOf("release-checklist", dir);
		mkdirSync(skill, { recursive: true });
		writeFileSync(join(skill, "SKILL.md"), "오너가 직접 쓴 스킬\n");
		const inapplicable = realInstall(PROPOSAL_JSON);
		inapplicable.notify = throwingNotify;
		expect(await runSkillReview(inapplicable, { sessionDir: join(dir, "review"), announceEmpty: true })).toEqual({
			proposals: 0,
			installed: 0,
		});
		expect(inapplicable.summaries).toEqual([]);
	});

	test("a patch for an installed skill reaches a card that says it overwrites one", async () => {
		const skill = skillDirOf("missing-skill", dir);
		mkdirSync(skill, { recursive: true });
		writeFileSync(join(skill, "SKILL.md"), "기존 스킬\n");
		const patch = JSON.stringify([
			{
				action: "patch",
				name: "missing-skill",
				description: "Use when x",
				content: "body",
				evidence: "이 대화에서 통한 근거",
				checks: [
					{ situation: "s1", expect: "e1" },
					{ situation: "s2", expect: "e2" },
				],
			},
		]);
		const d = realInstall(patch);
		expect(await runSkillReview(d, { sessionDir: join(dir, "review") })).toEqual({ proposals: 1, installed: 1 });
		expect(d.summaries).toHaveLength(1);
		expect(d.summaries[0]).toContain("- missing-skill (patch · 기존 스킬 덮어씀): Use when x");
		expect(d.summaries[0]).toContain("근거: 이 대화에서 통한 근거 · 검증 2짝");
		expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toContain("body");
		expect(listSkillRevisions(skill)).toHaveLength(1);
	});

	test("an inapplicable proposal is dropped while the applicable one still reaches a card", async () => {
		const skill = skillDirOf("release-checklist", dir);
		mkdirSync(skill, { recursive: true });
		writeFileSync(join(skill, "SKILL.md"), "오너가 직접 쓴 스킬\n");
		const two = JSON.stringify([
			(JSON.parse(PROPOSAL_JSON) as Array<Record<string, unknown>>)[0],
			{
				action: "create",
				name: "second-skill",
				description: "Use when second",
				content: "body",
				evidence: "이 대화에서 통한 근거",
				checks: [
					{ situation: "s1", expect: "e1" },
					{ situation: "s2", expect: "e2" },
				],
			},
		]);
		const d = realInstall(two);
		expect(await runSkillReview(d, { sessionDir: join(dir, "review") })).toEqual({ proposals: 1, installed: 1 });
		expect(d.summaries).toHaveLength(1);
		expect(d.summaries[0]).toContain("second-skill");
		expect(d.summaries[0]).not.toContain("release-checklist");
		expect(d.installed).toEqual(["second-skill"]);
		expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toBe("오너가 직접 쓴 스킬\n");
	});

	test("when the 2nd of 3 installs fails the notice names only the 1st and 3rd", async () => {
		const three = JSON.stringify(
			["first-skill", "second-skill", "third-skill"].map((name) => ({
				action: "create",
				name,
				description: `Use when ${name}`,
				content: "body",
				evidence: "이 대화에서 통한 근거",
				checks: [
					{ situation: "s1", expect: "e1" },
					{ situation: "s2", expect: "e2" },
				],
			})),
		);
		const d = deps("approved", three);
		d.install = async (proposal) => {
			if (proposal.name === "second-skill") throw new Error("disk full");
			d.installed.push(proposal.name);
		};
		expect(await runSkillReview(d, { sessionDir: join(dir, "review") })).toEqual({ proposals: 3, installed: 2 });
		const notice = d.notices.at(-1) ?? "";
		expect(notice).toContain("스킬 2개 설치: first-skill, third-skill —");
		expect(notice).not.toContain("second-skill");
	});

	test("with a bot profile the install notice says the skill lands after the next apply", async () => {
		const d = realInstall(PROPOSAL_JSON);
		d.profileSyncPending = true;
		expect(await runSkillReview(d, { sessionDir: join(dir, "review") })).toEqual({ proposals: 1, installed: 1 });
		expect(d.notices.at(-1)).toContain("다음 apply(omp sync) 뒤에 적용됩니다");
		const plain = realInstall(
			JSON.stringify([
				{
					action: "create",
					name: "second-skill",
					description: "Use when second",
					content: "body",
					evidence: "이 대화에서 통한 근거",
					checks: [
						{ situation: "s1", expect: "e1" },
						{ situation: "s2", expect: "e2" },
					],
				},
			]),
		);
		expect(await runSkillReview(plain, { sessionDir: join(dir, "review") })).toEqual({
			proposals: 1,
			installed: 1,
		});
		expect(plain.notices.at(-1)).not.toContain("다음 apply");
	});

	test("the review prompt refuses one-off narratives, secrets and ungated proposals", () => {
		const prompt = buildSkillReviewPrompt("오너: 안녕");
		expect(prompt).toContain("일회성 작업 서사");
		expect(prompt).toContain("비밀값");
		expect(prompt).toContain("NO_PROPOSAL");
		expect(prompt).toContain("채택 게이트");
		expect(prompt).toContain('"evidence"');
		expect(prompt).toContain("발동하면 안 되는 상황");
	});
});

describe("skill revisions (install safety net)", () => {
	/** One skill directory under a fake user home, as the daemon would see it. */
	const skillDir = (): string => {
		const path = skillDirOf("release-checklist", dir);
		mkdirSync(path, { recursive: true, mode: 0o700 });
		return path;
	};

	test("the first install keeps nothing; every later install saves the previous SKILL.md as a 0600 revision", () => {
		const path = skillDir();
		// Install order: save what is there, then overwrite (nothing to keep on the very first install).
		expect(backupSkillRevision(path, 1_700_000_000_000)).toBeUndefined();
		writeFileSync(join(path, "SKILL.md"), "v1", { mode: 0o600 });

		const revision = backupSkillRevision(path, 1_700_000_500_000);
		expect(revision).toBeDefined();
		expect(readFileSync(revision as string, "utf8")).toBe("v1");
		expect(statSync(revision as string).mode & 0o777).toBe(0o600);
		writeFileSync(join(path, "SKILL.md"), "v2", { mode: 0o600 });
		expect(listSkillRevisions(path)).toHaveLength(1);
	});

	test("rollback swaps the current SKILL.md with the newest revision; rolling back again undoes it", () => {
		const path = skillDir();
		const install = (content: string, at: number): void => {
			const revision = backupSkillRevision(path, at);
			if (revision === undefined) expect(at).toBe(1_700_000_000_000); // only the first call keeps nothing
			writeFileSync(join(path, "SKILL.md"), content, { mode: 0o600 });
		};
		install("v1", 1_700_000_000_000);
		install("v2", 1_700_000_500_000);
		install("v3", 1_700_001_000_000);

		rollbackSkill(path);
		expect(readFileSync(join(path, "SKILL.md"), "utf8")).toBe("v2");
		rollbackSkill(path);
		expect(readFileSync(join(path, "SKILL.md"), "utf8")).toBe("v3");
		// Nothing was lost: the newest slot now holds v2 (swapped out by the second rollback), the oldest holds v1.
		expect(
			listSkillRevisions(path)
				.map((p) => readFileSync(p, "utf8"))
				.sort(),
		).toEqual(["v1", "v2"]);
	});

	test("rollback refuses when the newest revision already equals the current file", () => {
		const path = skillDir();
		expect(backupSkillRevision(path, 1_700_000_000_000)).toBeUndefined();
		writeFileSync(join(path, "SKILL.md"), "v1", { mode: 0o600 });
		expect(backupSkillRevision(path, 1_700_000_500_000)).toBeDefined();
		writeFileSync(join(path, "SKILL.md"), "v2", { mode: 0o600 });
		// The newest revision already holds the current bytes (a patch that changed nothing): swapping would be
		// a silent no-op reported as a success.
		const newest = listSkillRevisions(path)[0] as string;
		writeFileSync(newest, "v2", { mode: 0o600 });
		expect(() => rollbackSkill(path)).toThrow("already at its newest revision");
		expect(readFileSync(join(path, "SKILL.md"), "utf8")).toBe("v2");
	});

	test("rollback recovers a stale rollback-tmp orphan as a revision instead of leaving it to pollute verify", () => {
		const path = skillDir();
		expect(backupSkillRevision(path, 1_700_000_000_000)).toBeUndefined();
		writeFileSync(join(path, "SKILL.md"), "v1", { mode: 0o600 });
		expect(backupSkillRevision(path, 1_700_000_500_000)).toBeDefined();
		writeFileSync(join(path, "SKILL.md"), "v2", { mode: 0o600 });
		const lockPath = join(path, "lock.json");
		writeSkillLock(path, lockPath);
		// A rollback killed between its two renames leaves the previous revision in an orphan temp file.
		writeFileSync(join(path, "SKILL.md.00000000-0000-4000-8000-000000000000.rollback-tmp"), "v0", {
			mode: 0o600,
		});
		expect(rollbackSkill(path)).toBeDefined();
		expect(readFileSync(join(path, "SKILL.md"), "utf8")).toBe("v0");
		expect(readdirSync(path).filter((name) => name.endsWith(".rollback-tmp"))).toEqual([]);
		expect(
			listSkillRevisions(path)
				.map((p) => readFileSync(p, "utf8"))
				.sort(),
		).toEqual(["v1", "v2"]);
		expect(verifySkillLock(path, lockPath).added).toEqual([]);
	});

	test("install and rollback refuse while another writer holds the skill lock", () => {
		const path = skillDir();
		writeFileSync(join(path, "SKILL.md"), "v1", { mode: 0o600 });
		const patch: SkillProposal = {
			action: "patch",
			name: "release-checklist",
			description: "d",
			content: "v2",
			evidence: "e",
			checks: [],
		};
		expect(() => withSkillLock(path, () => installSkill(path, patch, 1_700_000_000_000))).toThrow("already_running");
		expect(readFileSync(join(path, "SKILL.md"), "utf8")).toBe("v1");
		expect(backupSkillRevision(path, 1_700_000_500_000)).toBeDefined();
		writeFileSync(join(path, "SKILL.md"), "v2", { mode: 0o600 });
		expect(() => withSkillLock(path, () => rollbackSkill(path))).toThrow("already_running");
		expect(readFileSync(join(path, "SKILL.md"), "utf8")).toBe("v2");
		// The lock is released after each call: a plain rollback works.
		rollbackSkill(path);
		expect(readFileSync(join(path, "SKILL.md"), "utf8")).toBe("v1");
	});

	test("installing a skill named revisions is refused", () => {
		const path = skillDirOf("revisions", dir);
		expect(() =>
			installSkill(
				path,
				{ action: "create", name: "revisions", description: "d", content: "c", evidence: "e", checks: [] },
				1_700_000_000_000,
			),
		).toThrow("reserved");
		expect(existsSync(join(path, "SKILL.md"))).toBe(false);
	});

	test("rollback refuses a skill without an install or without revisions", () => {
		expect(() => rollbackSkill(join(dir, "never-installed"))).toThrow("skill not installed");
		const path = skillDir();
		writeFileSync(join(path, "SKILL.md"), "only", { mode: 0o600 });
		expect(() => rollbackSkill(path)).toThrow("no saved revision");
	});
});

describe("jabbu-pocket skills rollback (CLI)", () => {
	afterEach(() => {
		killSpawned();
	});

	test("restores the previous revision; usage and unknown skills fail with the right exit codes", async () => {
		const path = skillDirOf("release-checklist", dir);
		mkdirSync(path, { recursive: true, mode: 0o700 });
		// First install, then an approved patch on top (the previous content becomes a revision).
		expect(backupSkillRevision(path, 1_700_000_000_000)).toBeUndefined();
		writeFileSync(join(path, "SKILL.md"), "v1", { mode: 0o600 });
		expect(backupSkillRevision(path, 1_700_000_500_000)).toBeDefined();
		writeFileSync(join(path, "SKILL.md"), "v2", { mode: 0o600 });

		const env = { JABBU_TEST_HOOKS: "1", JABBU_SKILLS_DIR: join(dir, ".omp", "agent", "managed-skills") };
		const run = await runMain(dir, ["skills", "rollback", "release-checklist"], env);
		expect(run.code, run.stderr).toBe(0);
		expect(run.stdout).toMatch(/^skill rollback name=release-checklist revision=\S+\.md\n$/);
		expect(readFileSync(join(path, "SKILL.md"), "utf8")).toBe("v1");

		const missing = await runMain(dir, ["skills", "rollback", "nope"], env);
		expect(missing.code).toBe(1);
		expect(missing.stderr).toContain("skill not installed");
		const usage = await runMain(dir, ["skills"], env);
		expect(usage.code).toBe(2);
		expect(usage.stderr).toContain("usage: jabbu-pocket skills rollback");
	}, 30_000);
});

describe("!distill (daemon)", () => {
	const DM = `discord/dm/${OWNER_DM}`;
	let home: TestHome;
	let daemon: Daemon | undefined;
	let transport: WaitingDiscordTransport;
	let lines: string[];
	let waiters: Array<() => void>;
	/** Every omp child the daemon started, with its origin and session dir. */
	let built: Array<{ origin: string; sessionDir: string; driver: FakeOmpDriver }>;
	let holdReview: boolean;

	async function boot(opts: { stopDrainMs?: number } = {}): Promise<Daemon> {
		const sessions = new FakeSessionStore();
		const clock = { now: () => Date.now() };
		const started = new Daemon({
			...daemonTestOptions(),
			config: home.config,
			channels: [discordBinding(transport)],
			clock,
			log: createLogger({
				sink: (line) => {
					lines.push(line);
					for (const wake of [...waiters]) wake();
				},
				clock,
				redact,
			}),
			ompVersion: "omp-test 0",
			bootId: "boot-distill",
			stopDrainMs: opts.stopDrainMs ?? 0,
			sweepMs: 3_600_000,
			gateSweepMs: 0,
			taskSweepMs: 0,
			driverFactory: (origin, sessionDir) => {
				const driver = new FakeOmpDriver({
					sessionDir,
					store: sessions,
					holdTurns: holdReview && origin === SKILL_REVIEW_ORIGIN,
				});
				built.push({ origin, sessionDir, driver });
				// A prompt reaching a driver wakes `until` like a log line does: the review turn logs nothing itself.
				driver.onEvent(() => {
					for (const wake of [...waiters]) wake();
				});
				return driver;
			},
		});
		daemon = started;
		await started.start();
		return started;
	}

	/** Resolves when `done()` holds after a log line or a driver event (bounded; never a sleep). */
	function until(done: () => boolean, what: string): Promise<void> {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const check = () => {
			if (!done()) return;
			clearTimeout(timer);
			waiters = waiters.filter((w) => w !== check);
			resolve();
		};
		const timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), 4_000);
		waiters.push(check);
		check();
		return promise;
	}

	const reviews = () => built.filter((b) => b.origin === SKILL_REVIEW_ORIGIN);

	beforeEach(() => {
		home = makeHome("jabbu-distill-");
		transport = new WaitingDiscordTransport();
		lines = [];
		waiters = [];
		built = [];
		holdReview = false;
		daemon = undefined;
	});

	afterEach(async () => {
		for (const b of built) b.driver.release();
		await daemon?.stop();
		home.remove();
	});

	/** One answered DM turn, then a session file in that origin's session dir for the digest to read. */
	async function chatThenSessionFile(started: Daemon): Promise<string> {
		await started.inject({ origin: DM, asOwner: true, text: "안녕" });
		await transport.waitForPosts((text) => text.includes("[현재 요청]\n안녕"));
		const sessionDir = started.store.getOrigin(DM)?.sessionDir;
		if (sessionDir === undefined) throw new Error("DM origin missing");
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(
			join(sessionDir, "s.jsonl"),
			`${JSON.stringify({ message: { role: "user", content: "DIGESTMARK 릴리스 절차를 또 물어봤다" } })}\n`,
		);
		return sessionDir;
	}

	test("starts one review of this origin's session digest and answers at once", async () => {
		const started = await boot();
		await chatThenSessionFile(started);
		await started.inject({ origin: DM, asOwner: true, text: "!distill" });
		await transport.waitForPosts((text) => text.includes("스킬 리뷰를 시작했습니다"));
		await until(() => lines.some((l) => l.includes("event=skill_review_no_proposal")), "review end");
		expect(reviews()).toHaveLength(1);
		expect(reviews()[0]?.sessionDir).toContain(encodeURIComponent(SKILL_REVIEW_ORIGIN));
		const prompt = reviews()[0]?.driver.calls.find((c) => c.startsWith("prompt:")) ?? "";
		expect(prompt).toContain("DIGESTMARK 릴리스 절차를 또 물어봤다");
		// No prompt of the command itself reached the DM's own omp child.
		const dmPrompts = built
			.filter((b) => b.origin === DM)
			.flatMap((b) => b.driver.calls.filter((c) => c.startsWith("prompt:")));
		expect(dmPrompts).toEqual([`prompt:${injectTargetLine(DM, "안녕")}\n\n[현재 요청]\n안녕`]);
	});

	test("while a review runs, a second !distill says it is already reviewing and starts nothing", async () => {
		holdReview = true;
		const started = await boot();
		await chatThenSessionFile(started);
		await started.inject({ origin: DM, asOwner: true, text: "!distill" });
		await transport.waitForPosts((text) => text.includes("스킬 리뷰를 시작했습니다"));
		await until(() => reviews().length === 1, "review driver");
		await started.inject({ origin: DM, asOwner: true, text: "!distill" });
		await transport.waitForPosts((text) => text.includes("이미 리뷰 중"));
		expect(reviews()).toHaveLength(1);
	});

	test("a conversation with no session content (e.g. a channel top-level command) is refused without a review", async () => {
		const started = await boot();
		await started.inject({ origin: DM, asOwner: true, text: "!distill" });
		await transport.waitForPosts((text) => text.includes("리뷰할 세션 내용이 없습니다"));
		expect(reviews()).toHaveLength(0);
		expect(started.drainCounts().turns).toBe(0);
	});

	test("frozen: says it did not run and starts no omp turn", async () => {
		const started = await boot();
		await chatThenSessionFile(started);
		writeFreeze(home.dir, { reason: "test", by: "cli", now: Date.now() });
		await started.inject({ origin: DM, asOwner: true, text: "!distill" });
		await transport.waitForPosts((text) => text.includes("동결 중이라 하지 않았습니다"));
		expect(reviews()).toHaveLength(0);
		expect(started.drainCounts().turns).toBe(0);
	});

	test("stop() waits for a running review: the review finishes before daemon_stop", async () => {
		holdReview = true;
		const started = await boot({ stopDrainMs: 5000 });
		await chatThenSessionFile(started);
		await started.inject({ origin: DM, asOwner: true, text: "!distill" });
		await transport.waitForPosts((text) => text.includes("스킬 리뷰를 시작했습니다"));
		// The held review turn must exist before release(): release() only frees a turn already prompted, so a
		// release that lands first (a slow runner) leaves the late prompt held forever and stop() never returns.
		await until(() => reviews()[0]?.driver.calls.some((c) => c.startsWith("prompt:")) === true, "review prompt");

		const stopping = started.stop();
		// sleep-ok: the review is held, so stop() must still be pending after this window.
		expect(await Promise.race([stopping.then(() => "stopped"), Bun.sleep(300).then(() => "waiting")])).toBe("waiting");
		reviews()[0]?.driver.release();
		await stopping;
		const noProposal = lines.findIndex((l) => l.includes("event=skill_review_no_proposal"));
		const stopped = lines.findIndex((l) => l.includes("event=daemon_stop"));
		expect(noProposal).toBeGreaterThanOrEqual(0);
		expect(stopped).toBeGreaterThanOrEqual(0);
		expect(noProposal).toBeLessThan(stopped);
	});
});
