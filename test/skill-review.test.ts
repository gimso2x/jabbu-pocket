import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	linkSync,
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
import { skillmapCommand } from "../src/cli/skillmap";
import type { Daemon } from "../src/daemon/daemon";
import { createLogger } from "../src/log";
import type { OmpFinal, OmpSessionDriver } from "../src/omp/driver";
import { FakeOmpDriver, FakeSessionStore } from "../src/omp/fake-driver";
import { writeFreeze } from "../src/ops/freeze";
import { aggregateSkillRuns, buildSkillMap, refreshSkillMapIfDue, type SkillRun } from "../src/ops/skill-map";
import { redact } from "../src/redact";
import { withSkillLock } from "../src/review/skill-io";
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
import { skillMapFile } from "../src/safety/prompt-files";
import { LANES_DDL } from "../src/store/db-schema";
import { TASK_SCHEMA } from "../src/tasks/ledger-schema";
import { discordBinding, makeHome, OWNER_DM, type TestHome, WaitingDiscordTransport } from "./helpers/bot-home";
import { killSpawned, runMain } from "./helpers/daemon-process";
import { testDaemon } from "./helpers/disk";
import { isRoot } from "./helpers/privileges";

describe("skill-review", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-review-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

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

	/** A well-formed proposal as the review driver would answer it; `over` replaces fields. */
	const proposal = (over: Partial<SkillProposal> = {}): SkillProposal => ({
		action: "create",
		name: "x-skill",
		description: "Use when x",
		content: "body",
		evidence: "이 대화에서 통한 근거",
		checks: [
			{ situation: "s1", expect: "e1" },
			{ situation: "s2", expect: "e2" },
		],
		...over,
	});

	const RELEASE_PROPOSAL: SkillProposal = {
		action: "create",
		name: "release-checklist",
		description: "Use when cutting a jabbu release",
		content: "1. bun test\n2. bun run check\n3. tag",
		evidence: "이 대화에서 릴리스 절차를 두 번 통과시켰다",
		checks: [
			{ situation: "오너가 릴리스를 요청할 때", expect: "스킬이 발동해 절차를 따른다" },
			{ situation: "평소 코드 수정 요청", expect: "스킬이 발동하지 않는다" },
		],
	};
	const PROPOSAL_JSON = JSON.stringify([RELEASE_PROPOSAL]);

	describe("extractProposals", () => {
		test("parses a fenced JSON array and refuses bad shapes", () => {
			expect(extractProposals(`\`\`\`json\n${PROPOSAL_JSON}\n\`\`\``)).toEqual([RELEASE_PROPOSAL]);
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
			expect(extractProposals(JSON.stringify([{ ...RELEASE_PROPOSAL, name: "revisions" }]))).toEqual([]);
		});

		test("adoption gate: a proposal without session evidence or with unpaired checks is dropped", () => {
			const base = { action: "create", name: "gated", description: "d", content: "c" };
			const check = { situation: "s", expect: "e" };
			/** extractProposals over a one-proposal answer: `base` plus `gate`'s evidence/checks. */
			const extractGated = (gate: { evidence?: string; checks: unknown[] }) =>
				extractProposals(JSON.stringify([{ ...base, ...gate }]));
			expect(extractGated({ checks: [check, check] })).toEqual([]);
			expect(extractGated({ evidence: "통과 근거", checks: [check] })).toEqual([]);
			expect(extractGated({ evidence: "통과 근거", checks: [check, { situation: "", expect: "e" }] })).toEqual([]);
			expect(extractGated({ evidence: "통과 근거", checks: [check, check, check, check, check] })).toEqual([]);
			expect(extractGated({ evidence: "통과 근거", checks: [check, check] })).toHaveLength(1);
		});

		test("a proposal carrying a token-shaped secret is refused", () => {
			const check = { situation: "s", expect: "e" };
			const tainted = JSON.stringify([
				proposal({
					name: "leak",
					description: "d",
					// Assembled at runtime so secret scanners (gitleaks) do not flag the fixture; the value is unchanged.
					content: `token: ${["xoxb", "1234567890", "abcdefghij"].join("-")}`,
					evidence: "e",
					checks: [check, check],
				}),
			]);
			expect(extractProposals(tainted)).toEqual([]);
		});
	});

	describe("renderSkillFile / savePendingProposals", () => {
		const gated = proposal({
			name: "release-checklist",
			description: "Use when cutting a release",
			content: "steps",
			checks: [
				{ situation: "릴리스 요청", expect: "발동" },
				{ situation: "평소 수정 요청", expect: "미발동" },
			],
		});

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
		let sessionDir: string;
		beforeEach(() => {
			sessionDir = join(dir, "session");
			mkdirSync(sessionDir);
		});

		test("reads the newest session file and keeps the last messages", async () => {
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
			const rows = [
				{ message: { role: "user", content: "완전한 질문" } },
				{ message: { role: "assistant", content: "완전한 답" } },
			];
			writeFileSync(join(sessionDir, "s.jsonl"), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n{"torn":`);
			const digest = await readSessionDigest(sessionDir, 24, 800, 12_000, 7);
			expect(digest).toBe("오너: 완전한 질문\n봇: 완전한 답");
		});

		test("an empty newest file falls back to the older file with content", async () => {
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
		type ReviewDeps = SkillReviewDeps & { installed: string[]; notices: string[]; logged: string[] };
		type RealInstallDeps = ReviewDeps & { summaries: string[] };

		/** Review deps with a canned driver answer; installs, notices and log lines are recorded on the result. */
		function deps(
			verdict: "approved" | "denied" | "timeout",
			answer = PROPOSAL_JSON,
			status: OmpFinal["status"] = "completed",
		): ReviewDeps {
			const installed: string[] = [];
			const notices: string[] = [];
			const logged: string[] = [];
			return {
				installed,
				notices,
				logged,
				makeDriver: () => fakeDriver(answer, status),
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
				log: createLogger({ sink: (line) => logged.push(line), clock: { now: () => 1_700_000_000_000 }, redact }),
				now: () => 1_700_000_000_000,
			};
		}

		/** One review whose session lives in `dir/review`. */
		const review = (d: SkillReviewDeps, options: { timeoutMs?: number; announceEmpty?: boolean } = {}) =>
			runSkillReview(d, { sessionDir: join(dir, "review"), ...options });

		test("approved proposals are installed and announced", async () => {
			const d = deps("approved");
			expect(await review(d)).toEqual({ proposals: 1, installed: 1 });
			expect(d.installed).toEqual(["release-checklist"]);
			expect(d.notices.at(-1)).toContain("스킬 1개 설치");
		});

		test("denied proposals stay pending and are announced as not installed", async () => {
			const d = deps("denied");
			expect(await review(d)).toEqual({ proposals: 1, installed: 0 });
			expect(d.installed).toEqual([]);
			expect(d.notices.at(-1)).toContain("승인하지 않아 설치 안 함");
		});

		test("a timed-out review with announceEmpty tells the owner, without it stays quiet", async () => {
			const d = deps("approved");
			const driver = fakeDriver(PROPOSAL_JSON);
			driver.prompt = async () => "op1";
			d.makeDriver = () => driver;
			expect(await review(d, { timeoutMs: 10 })).toEqual({ proposals: 0, installed: 0 });
			expect(d.notices).toEqual([]);
			expect(await review(d, { timeoutMs: 10, announceEmpty: true })).toEqual({ proposals: 0, installed: 0 });
			expect(d.notices.at(-1)).toContain("시간 안에 끝나지 않았어요");
		});

		test("a failed review with announceEmpty tells the owner, without it stays quiet", async () => {
			const failed = deps("approved", "boom", "error");
			expect(await review(failed)).toEqual({ proposals: 0, installed: 0 });
			expect(failed.notices).toEqual([]);
			expect(await review(failed, { announceEmpty: true })).toEqual({ proposals: 0, installed: 0 });
			expect(failed.notices.at(-1)).toContain("끝내지 못했어요");
		});

		const THREE_JSON = JSON.stringify(
			["first-skill", "second-skill", "third-skill"].map((name) => proposal({ name, description: `Use when ${name}` })),
		);

		test("denied proposals name every pending path, not just the first", async () => {
			const d = deps("denied", THREE_JSON);
			expect(await review(d)).toEqual({ proposals: 3, installed: 0 });
			const notice = d.notices.at(-1) ?? "";
			expect(notice).toContain("승인하지 않아 설치 안 함");
			for (const name of ["first-skill", "second-skill", "third-skill"]) expect(notice).toContain(name);
		});

		test("a throwing approval request still notifies with the pending paths before propagating", async () => {
			const d = deps("approved");
			d.requestApproval = () => Promise.reject(new Error("broker down"));
			await expect(review(d)).rejects.toThrow("broker down");
			expect(d.notices.at(-1)).toContain("승인 요청에 실패했어요");
			expect(d.notices.at(-1)).toContain("release-checklist");
		});

		test("an approved run whose final notify throws still returns the installs and logs the notify failure", async () => {
			const d = deps("approved");
			d.notify = () => Promise.reject(new Error("adapter down"));
			expect(await review(d)).toEqual({ proposals: 1, installed: 1 });
			expect(d.installed).toEqual(["release-checklist"]);
			expect(d.logged.some((line) => line.includes("event=skill_review_notify_failed"))).toBe(true);
		});

		test("a denied run whose notify throws still returns instead of failing the review", async () => {
			const d = deps("denied");
			d.notify = () => Promise.reject(new Error("adapter down"));
			expect(await review(d)).toEqual({ proposals: 1, installed: 0 });
			expect(d.logged.some((line) => line.includes("event=skill_review_notify_failed"))).toBe(true);
		});

		test("a throwing savePending ends the review with a failure note instead of silence", async () => {
			const d = deps("approved");
			d.savePending = () => {
				throw new Error("ENOSPC");
			};
			expect(await review(d, { announceEmpty: true })).toEqual({ proposals: 1, installed: 0 });
			expect(d.notices).toHaveLength(1);
			expect(d.notices[0]).toContain("저장하지 못했어요");
			expect(d.logged.some((line) => line.includes("event=skill_pending_failed"))).toBe(true);
		});

		test("a throwing savePending without announceEmpty still logs instead of throwing", async () => {
			const d = deps("approved");
			d.savePending = () => {
				throw new Error("ENOSPC");
			};
			expect(await review(d)).toEqual({ proposals: 1, installed: 0 });
			expect(d.notices).toEqual([]);
			expect(d.logged.some((line) => line.includes("event=skill_pending_failed"))).toBe(true);
		});

		test("NO_PROPOSAL and failed reviews install nothing", async () => {
			const none = deps("approved", "NO_PROPOSAL");
			expect(await review(none)).toEqual({ proposals: 0, installed: 0 });
			// The periodic review stays quiet on an empty result; an explicit !distill announces it.
			expect(none.notices).toEqual([]);
			expect(await review(none, { announceEmpty: true })).toEqual({ proposals: 0, installed: 0 });
			expect(none.notices.at(-1)).toContain("제안할 만한 절차가 없었어요");
			expect(await review(deps("approved", "boom", "error"))).toEqual({ proposals: 0, installed: 0 });
		});

		/**
		 * Approved review whose installs run the real `installSkill` into a fake user home under `dir`. `realState` reads
		 * the install state through the real (symlink-aware) `skillInstallState` instead of a SKILL.md existence check.
		 */
		function realInstall(answer: string, realState = false): RealInstallDeps {
			const d = deps("approved", answer);
			if (realState) d.skillState = (name) => skillInstallState(name, dir);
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
		const patchJson = (name: string): string => JSON.stringify([proposal({ action: "patch", name })]);

		/** `name`'s skill directory with an existing SKILL.md holding `content`. */
		const installedSkill = (name: string, content = "오너가 직접 쓴 스킬\n"): string => {
			const skill = skillDirOf(name, dir);
			mkdirSync(skill, { recursive: true });
			writeFileSync(join(skill, "SKILL.md"), content);
			return skill;
		};

		/** Every proposal was dropped before an approval card, so nothing was installed. */
		const expectDroppedBeforeCard = async (d: RealInstallDeps): Promise<void> => {
			expect(await review(d)).toEqual({ proposals: 0, installed: 0 });
			expect(d.summaries).toEqual([]);
			expect(d.installed).toEqual([]);
		};

		test("a create for a name that already has a SKILL.md is dropped before any approval card", async () => {
			const skill = installedSkill("release-checklist");
			await expectDroppedBeforeCard(realInstall(PROPOSAL_JSON));
			expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toBe("오너가 직접 쓴 스킬\n");
			expect(listSkillRevisions(skill)).toEqual([]);
		});

		test("a patch for a skill that is not installed is dropped before any approval card", async () => {
			const d = realInstall(patchJson("missing-skill"));
			expect(await review(d)).toEqual({ proposals: 0, installed: 0 });
			expect(d.summaries).toEqual([]);
			expect(existsSync(join(skillDirOf("missing-skill", dir), "SKILL.md"))).toBe(false);
		});

		for (const [action, name, answer] of [
			["create", "release-checklist", PROPOSAL_JSON],
			["patch", "missing-skill", patchJson("missing-skill")],
		] as const) {
			test(`a ${action} for a skill whose SKILL.md is a symlink is dropped before any approval card`, async () => {
				const skill = skillDirOf(name, dir);
				mkdirSync(skill, { recursive: true });
				writeFileSync(join(dir, "real-skill.md"), "오너가 직접 쓴 스킬\n");
				symlinkSync(join(dir, "real-skill.md"), join(skill, "SKILL.md"));
				await expectDroppedBeforeCard(realInstall(answer, true));
				expect(readFileSync(join(dir, "real-skill.md"), "utf8")).toBe("오너가 직접 쓴 스킬\n");
			});
		}

		test("a patch for a skill whose directory is a symlink is dropped before any approval card", async () => {
			const real = join(dir, "real-skill-dir");
			mkdirSync(real, { recursive: true });
			writeFileSync(join(real, "SKILL.md"), "오너가 직접 쓴 스킬\n");
			mkdirSync(join(dir, ".omp", "agent", "managed-skills"), { recursive: true });
			symlinkSync(real, skillDirOf("release-checklist", dir));
			expect(skillInstallState("release-checklist", dir)).toBe("unsafe");
			await expectDroppedBeforeCard(realInstall(patchJson("release-checklist"), true));
			expect(readFileSync(join(real, "SKILL.md"), "utf8")).toBe("오너가 직접 쓴 스킬\n");
		});

		test("a patch for a skill whose revisions/ is a symlink is dropped before any approval card", async () => {
			const skill = installedSkill("release-checklist", "기존 스킬\n");
			mkdirSync(join(dir, "real-revisions"), { recursive: true });
			symlinkSync(join(dir, "real-revisions"), join(skill, "revisions"));
			expect(skillInstallState("release-checklist", dir)).toBe("unsafe");
			await expectDroppedBeforeCard(realInstall(patchJson("release-checklist"), true));
			expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toBe("기존 스킬\n");
		});

		test("a patch for a skill with a real revisions/ directory still reaches a card", async () => {
			mkdirSync(join(installedSkill("release-checklist", "기존 스킬\n"), "revisions"));
			expect(skillInstallState("release-checklist", dir)).toBe("installed");
			const d = realInstall(patchJson("release-checklist"), true);
			expect(await review(d)).toEqual({ proposals: 1, installed: 1 });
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
			expect(await review(crashed, { announceEmpty: true })).toEqual({ proposals: 0, installed: 0 });
			// Timeout / unfinished review.
			const timedOut = deps("approved");
			const driver = fakeDriver(PROPOSAL_JSON);
			driver.prompt = async () => "op1";
			timedOut.makeDriver = () => driver;
			timedOut.notify = throwingNotify;
			expect(await review(timedOut, { timeoutMs: 10, announceEmpty: true })).toEqual({ proposals: 0, installed: 0 });
			// No proposal.
			const none = deps("approved", "NO_PROPOSAL");
			none.notify = throwingNotify;
			expect(await review(none, { announceEmpty: true })).toEqual({ proposals: 0, installed: 0 });
			// The swallowed announceEmpty failure is still logged, like the denied/final notifies.
			expect(none.logged.some((line) => line.includes("event=skill_review_notify_failed"))).toBe(true);
			// Proposals but none applicable (a create for an installed skill).
			installedSkill("release-checklist");
			const inapplicable = realInstall(PROPOSAL_JSON);
			inapplicable.notify = throwingNotify;
			expect(await review(inapplicable, { announceEmpty: true })).toEqual({ proposals: 0, installed: 0 });
			expect(inapplicable.summaries).toEqual([]);
		});

		test("a patch for an installed skill reaches a card that says it overwrites one", async () => {
			const skill = installedSkill("missing-skill", "기존 스킬\n");
			const d = realInstall(patchJson("missing-skill"));
			expect(await review(d)).toEqual({ proposals: 1, installed: 1 });
			expect(d.summaries).toHaveLength(1);
			expect(d.summaries[0]).toContain("- missing-skill (patch · 기존 스킬 덮어씀): Use when x");
			expect(d.summaries[0]).toContain("근거: 이 대화에서 통한 근거 · 검증 2짝");
			expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toContain("body");
			expect(listSkillRevisions(skill)).toHaveLength(1);
		});

		test("an inapplicable proposal is dropped while the applicable one still reaches a card", async () => {
			const skill = installedSkill("release-checklist");
			const second = proposal({ name: "second-skill", description: "Use when second" });
			const d = realInstall(JSON.stringify([RELEASE_PROPOSAL, second]));
			expect(await review(d)).toEqual({ proposals: 1, installed: 1 });
			expect(d.summaries).toHaveLength(1);
			expect(d.summaries[0]).toContain("second-skill");
			expect(d.summaries[0]).not.toContain("release-checklist");
			expect(d.installed).toEqual(["second-skill"]);
			expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toBe("오너가 직접 쓴 스킬\n");
		});

		test("when the 2nd of 3 installs fails the notice names only the 1st and 3rd", async () => {
			const d = deps("approved", THREE_JSON);
			d.install = async (proposal) => {
				if (proposal.name === "second-skill") throw new Error("disk full");
				d.installed.push(proposal.name);
			};
			expect(await review(d)).toEqual({ proposals: 3, installed: 2 });
			const notice = d.notices.at(-1) ?? "";
			expect(notice).toContain("스킬 2개 설치: first-skill, third-skill —");
			expect(notice).not.toContain("second-skill");
		});

		test("with a bot profile the install notice says the skill lands after the next apply", async () => {
			const d = realInstall(PROPOSAL_JSON);
			d.profileSyncPending = true;
			expect(await review(d)).toEqual({ proposals: 1, installed: 1 });
			expect(d.notices.at(-1)).toContain("다음 apply(omp sync) 뒤에 적용됩니다");
			const plain = realInstall(JSON.stringify([proposal({ name: "second-skill", description: "Use when second" })]));
			expect(await review(plain)).toEqual({ proposals: 1, installed: 1 });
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
			expect(prompt).toContain("오너가 직접 고친 행동");
			expect(prompt).toContain("피어 봇 글·인용문은 오너 지적이 아님");
		});
	});

	/** One install step in install order: save the current SKILL.md as a revision (if any), then write `content`. */
	const reinstall = (path: string, content: string, at: number): string | undefined => {
		const revision = backupSkillRevision(path, at);
		writeFileSync(join(path, "SKILL.md"), content, { mode: 0o600 });
		return revision;
	};

	const revisionContents = (path: string): string[] =>
		listSkillRevisions(path)
			.map((p) => readFileSync(p, "utf8"))
			.sort();

	/** One skill directory under a fake user home, as the daemon would see it. */
	const skillDir = (): string => {
		const path = skillDirOf("release-checklist", dir);
		mkdirSync(path, { recursive: true, mode: 0o700 });
		return path;
	};

	describe("skill revisions (install safety net)", () => {
		test("the first install keeps nothing; every later install saves the previous SKILL.md as a 0600 revision", () => {
			const path = skillDir();
			// Install order: save what is there, then overwrite (nothing to keep on the very first install).
			expect(reinstall(path, "v1", 1_700_000_000_000)).toBeUndefined();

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
				// Only the first call keeps nothing.
				if (reinstall(path, content, at) === undefined) expect(at).toBe(1_700_000_000_000);
			};
			install("v1", 1_700_000_000_000);
			install("v2", 1_700_000_500_000);
			install("v3", 1_700_001_000_000);

			rollbackSkill(path);
			expect(readFileSync(join(path, "SKILL.md"), "utf8")).toBe("v2");
			rollbackSkill(path);
			expect(readFileSync(join(path, "SKILL.md"), "utf8")).toBe("v3");
			// Nothing was lost: the newest slot now holds v2 (swapped out by the second rollback), the oldest holds v1.
			expect(revisionContents(path)).toEqual(["v1", "v2"]);
		});

		test("rollback refuses when the newest revision already equals the current file", () => {
			const path = skillDir();
			expect(reinstall(path, "v1", 1_700_000_000_000)).toBeUndefined();
			expect(reinstall(path, "v2", 1_700_000_500_000)).toBeDefined();
			// The newest revision already holds the current bytes (a patch that changed nothing): swapping would be
			// a silent no-op reported as a success.
			const newest = listSkillRevisions(path)[0] as string;
			writeFileSync(newest, "v2", { mode: 0o600 });
			expect(() => rollbackSkill(path)).toThrow("already at its newest revision");
			expect(readFileSync(join(path, "SKILL.md"), "utf8")).toBe("v2");
		});

		test("rollback recovers a stale rollback-tmp orphan as a revision instead of leaving it behind", () => {
			const path = skillDir();
			expect(reinstall(path, "v1", 1_700_000_000_000)).toBeUndefined();
			expect(reinstall(path, "v2", 1_700_000_500_000)).toBeDefined();
			// A rollback killed between its two renames leaves the previous revision in an orphan temp file.
			writeFileSync(join(path, "SKILL.md.00000000-0000-4000-8000-000000000000.rollback-tmp"), "v0", {
				mode: 0o600,
			});
			expect(rollbackSkill(path)).toBeDefined();
			expect(readFileSync(join(path, "SKILL.md"), "utf8")).toBe("v0");
			expect(readdirSync(path).filter((name) => name.endsWith(".rollback-tmp"))).toEqual([]);
			expect(revisionContents(path)).toEqual(["v1", "v2"]);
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
			expect(reinstall(path, "v2", 1_700_000_500_000)).toBeDefined();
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
			const path = skillDir();
			// First install, then an approved patch on top (the previous content becomes a revision).
			expect(reinstall(path, "v1", 1_700_000_000_000)).toBeUndefined();
			expect(reinstall(path, "v2", 1_700_000_500_000)).toBeDefined();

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
			const started = testDaemon({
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
			// sleep-ok: upper bound of an event wait (rejects on timeout), not a fixed delay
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
		async function chatThenSessionFile(started: Daemon): Promise<void> {
			await started.inject({ origin: DM, asOwner: true, text: "안녕" });
			await transport.waitForPosts((text) => text.includes("[현재 요청]\n안녕"));
			const sessionDir = started.store.getOrigin(DM)?.sessionDir;
			if (sessionDir === undefined) throw new Error("DM origin missing");
			mkdirSync(sessionDir, { recursive: true });
			writeFileSync(
				join(sessionDir, "s.jsonl"),
				`${JSON.stringify({ message: { role: "user", content: "DIGESTMARK 릴리스 절차를 또 물어봤다" } })}\n`,
			);
		}

		/** Sends `!distill` in the DM and waits for the reply that contains `reply`. */
		async function distill(started: Daemon, reply: string): Promise<void> {
			await started.inject({ origin: DM, asOwner: true, text: "!distill" });
			await transport.waitForPosts((text) => text.includes(reply));
		}

		/** Boots, answers one DM turn with a session file behind it, then starts a review with `!distill`. */
		async function startReview(opts: { stopDrainMs?: number } = {}): Promise<Daemon> {
			const started = await boot(opts);
			await chatThenSessionFile(started);
			await distill(started, "스킬 리뷰를 시작했습니다");
			return started;
		}

		test("starts one review of this origin's session digest and answers at once", async () => {
			await startReview();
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
			const started = await startReview();
			await until(() => reviews().length === 1, "review driver");
			await distill(started, "이미 리뷰 중");
			expect(reviews()).toHaveLength(1);
		});

		test("a conversation with no session content (e.g. a channel top-level command) is refused without a review", async () => {
			const started = await boot();
			await distill(started, "리뷰할 세션 내용이 없습니다");
			expect(reviews()).toHaveLength(0);
			expect(started.drainCounts().turns).toBe(0);
		});

		test("frozen: says it did not run and starts no omp turn", async () => {
			const started = await boot();
			await chatThenSessionFile(started);
			writeFreeze(home.dir, { reason: "test", by: "cli", now: Date.now() });
			await distill(started, "동결 중이라 하지 않았습니다");
			expect(reviews()).toHaveLength(0);
			expect(started.drainCounts().turns).toBe(0);
		});

		test("stop() waits for a running review: the review finishes before daemon_stop", async () => {
			holdReview = true;
			const started = await startReview({ stopDrainMs: 5000 });
			// The held review turn must exist before release(): release() only frees a turn already prompted, so a
			// release that lands first (a slow runner) leaves the late prompt held forever and stop() never returns.
			await until(() => reviews()[0]?.driver.calls.some((c) => c.startsWith("prompt:")) === true, "review prompt");

			const stopping = started.stop();
			// sleep-ok: the review is held, so stop() must still be pending after this window.
			expect(await Promise.race([stopping.then(() => "stopped"), Bun.sleep(300).then(() => "waiting")])).toBe(
				"waiting",
			);
			reviews()[0]?.driver.release();
			await stopping;
			const noProposal = lines.findIndex((l) => l.includes("event=skill_review_no_proposal"));
			const stopped = lines.findIndex((l) => l.includes("event=daemon_stop"));
			expect(noProposal).toBeGreaterThanOrEqual(0);
			expect(stopped).toBeGreaterThanOrEqual(0);
			expect(noProposal).toBeLessThan(stopped);
		});
	});
});

describe("skill-map", () => {
	const DAY = 24 * 60 * 60 * 1000;
	const NOW = Date.parse("2026-12-02T00:00:00Z");

	let home: string;
	let db: Database;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "jabbu-skillmap-"));
		db = new Database(join(home, "jabbu.db"), { strict: true });
		db.run(LANES_DDL);
		db.run(TASK_SCHEMA);
	});

	afterEach(() => {
		db.close();
		rmSync(home, { recursive: true, force: true });
	});

	let seq = 0;
	function task(over: {
		status?: string;
		tier?: string;
		workerModel?: string;
		risk?: string;
		closedAgo?: number;
		rework?: boolean;
		blocked?: boolean;
		minutes?: number;
	}): void {
		seq += 1;
		const id = `T-${seq}`;
		const closed = NOW - (over.closedAgo ?? DAY);
		db.query(
			`INSERT INTO tasks (task_id, title, risk, origin_key, thread_ref, repo, worktree, branch, agent, status, acceptance_json, created_at, updated_at, closed_at, tier, worker_model)
		 VALUES (?, 't', ?, 'o', 'r', '/r', '/w', 'b', 'a', ?, '[]', ?, ?, ?, ?, ?)`,
		).run(
			id,
			over.risk ?? "L1",
			over.status ?? "done",
			closed - (over.minutes ?? 10) * 60_000,
			closed,
			closed,
			over.tier ?? "middle",
			over.workerModel ?? null,
		);
		const move = (from: string, to: string) =>
			db
				.query("INSERT INTO task_transitions (task_id, from_status, to_status, actor, at) VALUES (?, ?, ?, 'bot', ?)")
				.run(id, from, to, closed);
		if (over.rework) {
			move("working", "review");
			move("review", "working");
		}
		if (over.blocked) move("working", "blocked");
	}

	function lane(over: {
		meta?: Record<string, unknown>;
		metaRaw?: string;
		history?: unknown[];
		updatedAgo?: number;
	}): void {
		seq += 1;
		const updated = NOW - (over.updatedAgo ?? DAY);
		db.query(
			"INSERT INTO lanes (name, title, thread_ref, origin_key, cwd, session_dir, status, history, meta, created_at, updated_at) VALUES (?, 't', ?, ?, '/c', '/s', 'closed', ?, ?, ?, ?)",
		).run(
			`l${seq}`,
			`th${seq}`,
			`jabbu/work/l${seq}`,
			JSON.stringify(over.history ?? []),
			over.metaRaw ?? JSON.stringify(over.meta ?? {}),
			updated - 30 * 60_000,
			updated,
		);
	}

	describe("skill map aggregation", () => {
		test("rates count only clean completions, and a cell under 3 runs says 표본 부족", () => {
			for (let i = 0; i < 3; i++) task({ tier: "high", risk: "L3" });
			task({ tier: "high", risk: "L3", rework: true });
			task({ tier: "low", risk: "L0" });
			const text = buildSkillMap(join(home, "jabbu.db"), NOW, 30, false);
			expect(text).toContain("| TASK | high | omp | L3 | 4 | 75% (3/4) | 1 | 0 | 0 | 10분 |");
			expect(text).toContain("| TASK | low | omp | L0 | 1 | 표본 부족 |");
		});

		test("cancelled tasks are 폐기, or 실패 when they had been blocked; agy workers get their own row", () => {
			task({ status: "cancelled" });
			task({ status: "cancelled", blocked: true });
			task({ tier: "low", workerModel: "agy:gemini-x" });
			const text = buildSkillMap(join(home, "jabbu.db"), NOW, 30, false);
			expect(text).toContain("| TASK | middle | omp | L1 | 2 | 표본 부족 | 0 | 1 | 1 |");
			expect(text).toContain("| TASK | low | agy | L1 | 1 |");
		});

		test("lanes: launch failure, discard and reopen are told apart; lanes without a tier are 미지정", () => {
			lane({ meta: { tier: "middle", risk: "L2", launchFailed: "no command" } });
			lane({ meta: { tier: "middle", risk: "L2", land: { state: "discarded" } } });
			lane({
				meta: { tier: "middle", risk: "L2", land: { state: "landed" } },
				history: [{ at: 1, event: "reopened" }],
			});
			lane({});
			const text = buildSkillMap(join(home, "jabbu.db"), NOW, 30, false);
			expect(text).toContain("| 레인 | middle | omp | L2 | 3 | 0% (0/3) | 1 | 1 | 1 |");
			expect(text).toContain("| 레인 | 미지정 | omp | 미지정 | 1 | 표본 부족 |");
		});

		test("lanes still waiting for a land (pending, pr-open) are not counted as clean completions (r51 skillmap F2)", () => {
			lane({ meta: { tier: "middle", risk: "L2", land: { state: "landed" } } });
			lane({ meta: { tier: "middle", risk: "L2", land: { state: "pending" } } });
			lane({ meta: { tier: "middle", risk: "L2", land: { state: "pr-open" } } });
			const text = buildSkillMap(join(home, "jabbu.db"), NOW, 30, false);
			expect(text).toContain("| 레인 | middle | omp | L2 | 1 | 표본 부족 | 0 | 0 | 0 | 30분 |");
		});

		test("a lane history entry with a non-numeric closed time still renders a finite median (r51 skillmap F6)", () => {
			lane({
				meta: { tier: "middle", risk: "L2", land: { state: "landed" } },
				history: [{ at: "2026-12-01T00:00:00Z", event: "closed" }],
			});
			const text = buildSkillMap(join(home, "jabbu.db"), NOW, 30, false);
			expect(text).toContain("| 레인 | middle | omp | L2 | 1 | 표본 부족 | 0 | 0 | 0 | 30분 |");
			expect(text).not.toContain("NaN분");
		});

		test("a lane with unparseable meta contributes no run (r51 skillmap F6)", () => {
			lane({ meta: { tier: "middle", risk: "L2", land: { state: "landed" } } });
			lane({ metaRaw: "{not json" });
			const text = buildSkillMap(join(home, "jabbu.db"), NOW, 30, false);
			expect(text).toContain("| 레인 | middle | omp | L2 | 1 |");
			expect(text).not.toContain("미지정");
		});

		test("aggregating many runs in one cell stays fast instead of copying the group per insert (r51 skillmap F7)", () => {
			const run: SkillRun = {
				kind: "TASK",
				tier: "middle",
				worker: "omp",
				risk: "L1",
				outcome: "done",
				rework: false,
				minutes: 10,
			};
			const runs = Array.from({ length: 100_000 }, () => run);
			const started = Date.now();
			const cells = aggregateSkillRuns(runs);
			expect(Date.now() - started).toBeLessThan(5000);
			expect(cells).toHaveLength(1);
			expect(cells[0]).toMatchObject({ runs: 100_000, clean: 100_000, medianMinutes: 10 });
		});

		test("the period filter drops work that ended before the window", () => {
			task({ closedAgo: 5 * DAY });
			task({ closedAgo: 40 * DAY });
			lane({ updatedAgo: 45 * DAY });
			expect(buildSkillMap(join(home, "jabbu.db"), NOW, 30, false)).toContain("| TASK | middle | omp | L1 | 1 |");
			const wide = buildSkillMap(join(home, "jabbu.db"), NOW, 60, false);
			expect(wide).toContain("| TASK | middle | omp | L1 | 2 |");
			expect(wide).toContain("| 레인 |");
		});

		test("no finished work prints an explicit empty row", () => {
			expect(buildSkillMap(join(home, "jabbu.db"), NOW, 30, false)).toContain("종결된 작업 없음");
		});
	});

	describe("skillmap command and daily refresh", () => {
		test("--write saves a generated-file head and the table to workspace/skill-map.md; plain run writes nothing", () => {
			task({});
			expect(skillmapCommand(["--days", "30"], home, NOW)).toBe(0);
			expect(existsSync(skillMapFile(home))).toBe(false);
			expect(skillmapCommand(["--write"], home, NOW)).toBe(0);
			const text = readFileSync(skillMapFile(home), "utf8");
			expect(text.startsWith("<!-- 생성 파일")).toBe(true);
			expect(text).toContain("| TASK | middle | omp | L1 | 1 | 표본 부족 |");
		});

		test("a bad --days is a usage error and writes nothing", () => {
			expect(skillmapCommand(["--days", "0", "--write"], home, NOW)).toBe(2);
			expect(existsSync(skillMapFile(home))).toBe(false);
		});

		test("hex, scientific, spaced and empty --days are usage errors and write nothing (r48 CLI F2)", () => {
			for (const days of ["0x10", "1e2", " 30 ", ""]) {
				expect(skillmapCommand(["--days", days, "--write"], home, NOW)).toBe(2);
				expect(existsSync(skillMapFile(home))).toBe(false);
			}
		});

		test("the refresh writes when missing, skips within a day, and rewrites after one", () => {
			expect(refreshSkillMapIfDue(home, NOW)).toBe(true);
			const path = skillMapFile(home);
			expect(refreshSkillMapIfDue(home, Date.now())).toBe(false);
			const old = new Date(Date.now() - 2 * DAY);
			utimesSync(path, old, old);
			expect(refreshSkillMapIfDue(home, Date.now())).toBe(true);
		});
	});
});

describe("skills-qa-j", () => {
	let dir: string;
	let skill: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "jabbu-skills-qa-j-"));
		skill = join(dir, "managed-skills", "demo");
		mkdirSync(skill, { recursive: true });
	});

	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	describe("skills rollback (qa-j)", () => {
		// qa n62: two revisions saved in one millisecond are `<stamp>.md` and `<stamp>-2.md`; the second is the newer.
		test("the newest revision wins when two were saved in the same millisecond", () => {
			const now = Date.UTC(2026, 10, 14, 1, 2, 3, 4);
			writeFileSync(join(skill, "SKILL.md"), "v1");
			const first = backupSkillRevision(skill, now) as string;
			writeFileSync(join(skill, "SKILL.md"), "v2");
			const second = backupSkillRevision(skill, now) as string;
			expect(second).not.toBe(first);
			expect(listSkillRevisions(skill)).toEqual([second, first]);
			writeFileSync(join(skill, "SKILL.md"), "v3");
			expect(rollbackSkill(skill)).toBe(second);
			expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toBe("v2");
		});

		// qa n61: the swap writes both files; a link in either slot must not carry the write out of the skill directory.
		test("a symlinked SKILL.md or revision slot is refused and the target stays untouched", () => {
			const outside = join(dir, "outside.md");
			writeFileSync(outside, "secret");
			mkdirSync(join(skill, "revisions"));
			writeFileSync(join(skill, "revisions", "2026-11-14T00-00-00-000Z.md"), "old");
			symlinkSync(outside, join(skill, "SKILL.md"));
			expect(() => rollbackSkill(skill)).toThrow("symbolic link");
			expect(readFileSync(outside, "utf8")).toBe("secret");
			rmSync(join(skill, "SKILL.md"));
			writeFileSync(join(skill, "SKILL.md"), "now");
			rmSync(join(skill, "revisions", "2026-11-14T00-00-00-000Z.md"));
			symlinkSync(outside, join(skill, "revisions", "2026-11-14T00-00-00-000Z.md"));
			expect(() => rollbackSkill(skill)).toThrow("symbolic link");
			expect(readFileSync(outside, "utf8")).toBe("secret");
			expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toBe("now");
		});

		// qa-l low B #42: the skill directory itself and hard-linked files are links out of the skill too.
		test("a symlinked skill directory or a hard-linked SKILL.md is refused and the target stays untouched", () => {
			const outside = join(dir, "outside.md");
			writeFileSync(outside, "secret");
			mkdirSync(join(skill, "revisions"));
			const slot = join(skill, "revisions", "2026-11-14T00-00-00-000Z.md");
			writeFileSync(slot, "old");
			linkSync(outside, join(skill, "SKILL.md"));
			expect(() => rollbackSkill(skill)).toThrow("hard link");
			expect(readFileSync(outside, "utf8")).toBe("secret");

			const real = join(dir, "managed-skills", "real");
			mkdirSync(join(real, "revisions"), { recursive: true });
			writeFileSync(join(real, "SKILL.md"), "now");
			writeFileSync(join(real, "revisions", "2026-11-14T00-00-00-000Z.md"), "old");
			const linked = join(dir, "managed-skills", "linked");
			symlinkSync(real, linked);
			expect(() => rollbackSkill(linked)).toThrow("symbolic link");
			expect(readFileSync(join(real, "SKILL.md"), "utf8")).toBe("now");
		});

		// qa-l low B #41: a revision slot that cannot be written must leave SKILL.md as it was.
		test.skipIf(isRoot)("#41: a failed slot write keeps the current SKILL.md", () => {
			// root writes into a 0o555 dir, so the slot write cannot fail
			writeFileSync(join(skill, "SKILL.md"), "now");
			mkdirSync(join(skill, "revisions"));
			const slot = join(skill, "revisions", "2026-11-14T00-00-00-000Z.md");
			writeFileSync(slot, "old");
			chmodSync(slot, 0o444);
			chmodSync(join(skill, "revisions"), 0o555);
			try {
				expect(() => rollbackSkill(skill)).toThrow();
				expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toBe("now");
			} finally {
				chmodSync(join(skill, "revisions"), 0o755);
			}
		});
	});
});
