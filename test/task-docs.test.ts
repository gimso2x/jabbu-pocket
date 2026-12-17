import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { OWNER_NAME_PATTERN } from "../src/dispatch/omp";
import { type CommitCheck, checkTask, summarizeJudgement, type TaskJudgement } from "../src/tasks/checker";
import {
	acceptanceItems,
	agentNameOf,
	criterionLine,
	formatTaskId,
	type NewTaskSpec,
	parseOutcome,
	parseProgress,
	parseSpec,
	parseTaskSpecInput,
	redactCriterion,
	renderContext,
	renderOutcome,
	renderProgress,
	renderSpec,
	worktreePathOf,
} from "../src/tasks/docs";
import type { TaskRow } from "../src/tasks/ledger";
import { formatWorkingSilentNotice } from "../src/tasks/notify";
import {
	assertCheckPlacement,
	CHECK_TIMEOUT_MS,
	checkSignalsOf,
	parseChecks,
	parseSignal,
	runSignal,
	SignalSyntaxError,
} from "../src/tasks/signals";
import { TaskSpecError } from "../src/tasks/spec-error";
import { localDay, localIso } from "../src/time";

describe("task-docs", () => {
	const spec: NewTaskSpec = {
		title: "로그 정리",
		risk: "L2",
		goal: "로그 회전을 넣는다",
		scope: ["src/log.ts"],
		exclusions: ["배포"],
		acceptance: ["회전 테스트가 통과한다", "README에   설명이\n있다"],
		repo: "/home/u/repo",
		background: "배경 한 줄",
	};
	const meta = {
		taskId: "T-20261026-01",
		hostLabel: "wsl",
		repo: spec.repo,
		worktree: worktreePathOf(spec.repo, "T-20261026-01"),
		branch: "task/T-20261026-01",
		agent: agentNameOf("T-20261026-01"),
		threadLink: "C1:1.2",
		registeredAt: Date.parse("2026-10-26T06:04:05Z"),
		timezone: "Asia/Seoul",
	};
	const snapshot = acceptanceItems(spec.acceptance);

	describe("ids and time", () => {
		test("KST day and id/agent shapes", () => {
			expect(localDay(Date.parse("2026-10-25T16:00:00Z"), "Asia/Seoul")).toBe("20261026");
			expect(localIso(Date.parse("2026-10-26T06:04:05Z"), "Asia/Seoul")).toBe("2026-10-26T15:04:05+09:00");
			expect(formatTaskId("20261026", 3)).toBe("T-20261026-03");
			expect(OWNER_NAME_PATTERN.test(agentNameOf("T-20261026-03"))).toBe(true);
		});
	});

	describe("taskSpec input", () => {
		const NEW = { title: "t", risk: "L2", goal: "g", acceptance: ["a"], repo: "/r" };

		test("tierConfidence is a 0..1 number on a new spec; anything else, or on a resume, is refused", () => {
			for (const bad of [1.5, -0.1, "x", "0.5", Number.NaN, null]) {
				expect(() => parseTaskSpecInput({ ...NEW, tierConfidence: bad })).toThrow(TaskSpecError);
			}
			expect(() => parseTaskSpecInput({ id: "T-20261026-01", tierConfidence: 0.5 })).toThrow(TaskSpecError);
			const ok = parseTaskSpecInput({ ...NEW, tierConfidence: 0.88 });
			expect(ok.kind === "new" && ok.spec.tierConfidence).toBe(0.88);
			const none = parseTaskSpecInput(NEW);
			expect(none.kind === "new" && "tierConfidence" in none.spec).toBe(false);
		});

		test("resume takes only an id", () => {
			expect(parseTaskSpecInput({ id: "T-20261026-01" })).toEqual({ kind: "resume", id: "T-20261026-01" });
			expect(() => parseTaskSpecInput({ id: "T-20261026-01", title: "x" })).toThrow(TaskSpecError);
			expect(() => parseTaskSpecInput({ id: "nope" })).toThrow(TaskSpecError);
		});

		test("a new spec refuses unknown keys, naming the key (typo'd optional / name)", () => {
			for (const bad of [
				{ ...NEW, name: "T-20261026-01" },
				{ ...NEW, backgroud: "배경" },
				{ ...NEW, assumptons: "가정" },
			]) {
				expect(() => parseTaskSpecInput(bad)).toThrow(TaskSpecError);
				expect(() => parseTaskSpecInput(bad)).toThrow(/알 수 없는 키/);
			}
			expect(parseTaskSpecInput({ ...NEW, branch: "task/x", base: "main" }).kind).toBe("new");
		});

		test("new spec is validated and normalized to one-line fields", () => {
			const parsed = parseTaskSpecInput({ ...spec, repo: "/home/u/repo/" });
			expect(parsed.kind).toBe("new");
			if (parsed.kind === "new") {
				expect(parsed.spec.acceptance[1]).toBe("README에 설명이 있다");
				expect(parsed.spec.repo).toBe("/home/u/repo");
			}
		});

		test.each([
			["risk", { ...spec, risk: "L9" }],
			["acceptance empty", { ...spec, acceptance: [] }],
			["relative repo", { ...spec, repo: "repo" }],
			["shell in repo", { ...spec, repo: "/a/b;rm -rf /" }],
			["dotdot repo", { ...spec, repo: "/a/../b" }],
			["blank goal", { ...spec, goal: "  " }],
			["slash-only repo (qa-i #58)", { ...spec, repo: "//" }],
		])("rejects %s", (_name, raw) => {
			expect(() => parseTaskSpecInput(raw)).toThrow(TaskSpecError);
		});

		test("a criterion that is only its AC-n: prefix is refused; one with text keeps the text (qa-l #38)", () => {
			for (const bare of ["AC-1:", "  AC-2)  "]) {
				expect(() => parseTaskSpecInput({ ...spec, acceptance: ["확인", bare] })).toThrow(
					new TaskSpecError("taskSpec.acceptance는 비어 있지 않은 문자열 배열이어야 합니다"),
				);
			}
			const parsed = parseTaskSpecInput({ ...spec, acceptance: ["AC-1: 확인"] });
			expect(parsed.kind === "new" ? acceptanceItems(parsed.spec.acceptance) : []).toEqual([
				{ id: "AC-1", text: "확인" },
			]);
		});
	});

	describe("secret masking at the document boundaries", () => {
		// Fake token shapes only, built at run time.
		const XOX = ["xoxb", "TEST", "0", "docs"].join("-");
		const GH = `ghp_${"T".repeat(36)}`;

		test("AC-5: a spec without secrets parses exactly as written (check block included)", () => {
			const acceptance = ['회전 테스트가 통과한다 [check: command ["bun","test"]]', "README에 설명이 있다"];
			const parsed = parseTaskSpecInput({ ...spec, acceptance, assumptions: "가정 한 줄" });
			expect(parsed).toEqual({ kind: "new", spec: { ...spec, acceptance, assumptions: "가정 한 줄" } });
		});

		test("B-5: two spaces inside a check argv survive registration, the snapshot and the spec.md round trip", () => {
			const block = '[check: command ["bun", "test",  "-t", "a  b"]]';
			const criterion = `회전   테스트가\n통과한다 ${block}`;
			const parsed = parseTaskSpecInput({ ...spec, acceptance: [criterion] });
			if (parsed.kind !== "new") throw new Error("expected a new spec");
			expect(parsed.spec.acceptance).toEqual([`회전 테스트가 통과한다 ${block}`]);
			const items = acceptanceItems(parsed.spec.acceptance);
			expect(items[0]?.text).toBe(`회전 테스트가 통과한다 ${block}`);
			const back = parseSpec(renderSpec(meta, parsed.spec, items));
			expect(back.acceptance[0]?.text).toBe(`회전 테스트가 통과한다 ${block}`);
			expect(parseChecks(back.acceptance[0]?.text ?? "")).toEqual([
				expect.objectContaining({ argv: ["bun", "test", "-t", "a  b"] }),
			]);
		});

		test("AC-2b: PROGRESS prose fields and the outcome summary are masked as they are read", () => {
			const progress = parseProgress(
				[
					"---",
					"task: T-20261026-01",
					"status: blocked",
					"updated: 2026-10-26T15:04:05+09:00",
					`current: S2 ${XOX}`,
					`next: ${GH} 기다린다`,
					`restated: 과제 ${XOX} / S2 / 테스트`,
					`blocked_reason: 토큰 ${GH} 만료`,
					`question: ${XOX}를 바꿀까요?`,
					`recommend: ${GH} 회전`,
					`impact: ${XOX} 무효`,
					"---",
					"# 단계",
					"- [ ] S2: 구현 | 완료 조건: 테스트 | 증거:",
				].join("\n"),
			);
			expect(progress).toMatchObject({
				status: "blocked",
				current: "S2 [REDACTED]",
				next: "[REDACTED] 기다린다",
				restated: "과제 [REDACTED] / S2 / 테스트",
				blockedReason: "토큰 [REDACTED] 만료",
				question: "[REDACTED]를 바꿀까요?",
				recommend: "[REDACTED] 회전",
				impact: "[REDACTED] 무효",
			});
			const outcome = parseOutcome(`## 요약\n- 토큰 ${GH} 회전 완료\n## AC-1\n- commit: abc1234 feat\n`);
			expect(outcome.summary).toEqual(["토큰 [REDACTED] 회전 완료"]);
			expect(outcome.sections.get("AC-1")?.commits).toEqual(["abc1234 feat"]);
		});
	});

	describe("multi-line secrets", () => {
		const pem = (tag: string): string =>
			["-----BEGIN " + "PRIVATE KEY-----", `${tag}AAAA`, `${tag}BBBB`, "-----END " + "PRIVATE KEY-----"].join("\n");

		test("a PEM block inside `## 요약` is masked across its lines", () => {
			const { summary } = parseOutcome(`## 요약\n- 키 확인\n${pem("SUMMARYKEY")}\n- 끝\n## AC-1\n`);
			const text = summary.join("\n");
			expect(text).not.toContain("SUMMARYKEY");
			expect(text).toContain("키 확인");
			expect(text).toContain("끝");
		});

		test("a PEM block in the screen tail of a card is masked across its lines", () => {
			const row = { title: "t", taskId: "T-1", agent: "a" } as unknown as TaskRow;
			const card = formatWorkingSilentNotice(row, 20, { ok: true, output: `before\n${pem("SCREENKEY")}\nafter\n` });
			expect(card).not.toContain("SCREENKEY");
			expect(card).toContain("after");
		});
	});

	describe("document round trip", () => {
		test("spec renders and parses back to the same acceptance list, unchecked", () => {
			const parsed = parseSpec(renderSpec(meta, spec, snapshot));
			expect(parsed.task).toBe(meta.taskId);
			expect(parsed.malformed).toEqual([]);
			expect(parsed.acceptance).toEqual(snapshot.map((item) => ({ ...item, checked: false })));
		});

		test("falsePasses become a `# 이렇게 통과하면 실패` section before the criteria; absent or empty, no section", () => {
			const input = { title: "t", risk: "L2", goal: "g", acceptance: ["a"], repo: "/r" };
			const given = parseTaskSpecInput({ ...input, falsePasses: ["테스트를  빼고\n통과"] });
			if (given.kind !== "new") throw new Error("expected a new spec");
			expect(given.spec.falsePasses).toEqual(["테스트를 빼고 통과"]);
			const text = renderSpec(meta, given.spec, acceptanceItems(given.spec.acceptance));
			expect(text).toContain("# 이렇게 통과하면 실패\n- 테스트를 빼고 통과\n# 수락기준");
			expect(parseSpec(text).acceptance).toEqual([{ id: "AC-1", text: "a", checked: false }]);
			expect(parseSpec(text).malformed).toEqual([]);
			for (const raw of [input, { ...input, falsePasses: [] }]) {
				const parsed = parseTaskSpecInput(raw);
				if (parsed.kind !== "new") throw new Error("expected a new spec");
				expect(parsed.spec.falsePasses).toBeUndefined();
				expect(renderSpec(meta, parsed.spec, snapshot)).not.toContain("통과하면 실패");
			}
			expect(() => parseTaskSpecInput({ ...input, falsePasses: [""] })).toThrow(TaskSpecError);
		});

		test("context carries the original request and metadata", () => {
			const text = renderContext(meta, spec, "원문 그대로\n두 줄");
			expect(text).toContain("## 요청 원문\n원문 그대로\n두 줄");
			expect(text).toContain("위험등급: L2");
			expect(text).toContain("branch task/T-20261026-01");
		});

		test("the original request is capped at 8000 units without leaving half an emoji at the cut", () => {
			const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
			const split = renderContext(meta, spec, `${"a".repeat(7_999)}😀 끝`);
			expect(lone.test(split)).toBe(false);
			expect(split).toContain(`## 요청 원문\n${"a".repeat(7_999)}\n## 배경`);
			const whole = renderContext(meta, spec, `${"a".repeat(7_998)}😀 끝`);
			expect(whole).toContain(`${"a".repeat(7_998)}😀\n## 배경`);
		});

		test("PROGRESS starts working with one placeholder step; steps and fields parse", () => {
			const initial = parseProgress(renderProgress(meta.taskId, meta.registeredAt, "Asia/Seoul"));
			expect(initial).toMatchObject({ task: meta.taskId, status: "working", current: "S1", blockedReason: "" });
			expect(initial.steps).toHaveLength(1);
			const parsed = parseProgress(
				[
					"---",
					"task: T-20261026-01",
					"status: blocked",
					"updated: 2026-10-26T15:04:05+09:00",
					"current: S2",
					"next: 기다린다",
					"blocked_reason: 토큰 없음",
					"---",
					"# 단계",
					"- [x] S1: 설계 | 완료 조건: 문서 | 증거: commit abc1234",
					"- [ ] S2: 구현 | 완료 조건: 테스트 | 증거:",
				].join("\n"),
			);
			expect(parsed.status).toBe("blocked");
			expect(parsed.blockedReason).toBe("토큰 없음");
			expect(parsed.steps.map((step) => [step.id, step.done, step.evidence])).toEqual([
				["S1", true, "commit abc1234"],
				["S2", false, ""],
			]);
			expect(parsed.steps[0]?.condition).toBe("문서");
		});

		test("PROGRESS carries an empty `restated:` key; a file without the key reads it as empty", () => {
			const rendered = renderProgress(meta.taskId, meta.registeredAt, "Asia/Seoul");
			expect(rendered.split("\n")).toContain("restated:");
			expect(parseProgress(rendered).restated).toBe("");
			const legacy = "---\ntask: T-20261026-01\nstatus: working\ncurrent: S1\nnext: 잇는다\n---\n# 단계\n";
			expect(parseProgress(legacy).restated).toBe("");
			const written = legacy.replace("next: 잇는다", "next: 잇는다\nrestated: 로그 회전 / S2 구현 / bun test 통과");
			expect(parseProgress(written).restated).toBe("로그 회전 / S2 구현 / bun test 통과");
		});

		test("PROGRESS ends with an empty `# 결정` section; decision lines there are not read as steps", () => {
			const rendered = renderProgress(meta.taskId, meta.registeredAt, meta.timezone);
			expect(rendered.trimEnd().split("\n").at(-1)).toBe("# 결정");
			const decided = `${rendered}- 파일 잠금 / 큐 / 의존성 없음\n`;
			expect(parseProgress(decided).steps).toEqual(parseProgress(rendered).steps);
			expect(parseProgress(decided).steps).toHaveLength(1);
		});

		test("PROGRESS carries an empty `needs_owner:` key before blocked_reason; yes/true in any case is true", () => {
			const rendered = renderProgress(meta.taskId, meta.registeredAt, "Asia/Seoul").split("\n");
			expect(rendered).toContain("needs_owner:");
			expect(rendered.slice(rendered.indexOf("needs_owner:")).slice(0, 3)).toEqual([
				"needs_owner:",
				"fallback_ok:",
				"blocked_reason:",
			]);
			const legacy = "---\ntask: T-20261026-01\nstatus: blocked\ncurrent: S1\nnext: 잇는다\n---\n# 단계\n";
			const withValue = (value: string) => legacy.replace("next: 잇는다", `next: 잇는다\nneeds_owner:${value}`);
			for (const value of [" yes", " YES", " true", " True"])
				expect(parseProgress(withValue(value)).needsOwner).toBe(true);
			for (const value of ["", " no", " 네", " 1"]) expect(parseProgress(withValue(value)).needsOwner).toBe(false);
			expect(parseProgress(legacy).needsOwner).toBe(false);
			expect(parseProgress(rendered.join("\n")).needsOwner).toBe(false);
		});

		test("outcome sections collect commit/test/file evidence per AC", () => {
			const parsed = parseOutcome(
				"# T Outcome 증거\n## AC-1\n- commit: abc1234 feat\n- test: bun test → 5 pass\n## AC-2\n- file: README.md\n",
			);
			expect(parsed.sections.get("AC-1")).toEqual({
				commits: ["abc1234 feat"],
				tests: ["bun test → 5 pass"],
				files: [],
			});
			expect(parsed.sections.get("AC-2")?.files).toEqual(["README.md"]);
			expect(parseOutcome(renderOutcome(meta.taskId))).toEqual({ sections: new Map(), summary: [] });
		});

		test("the 요약 section is the summary wherever it sits, and never leaks into or out of AC evidence", () => {
			const acs = "## AC-1\n- commit: abc1234 feat\n- test: bun test → 5 pass\n## AC-2\n- file: README.md\n";
			const summary = "## 요약\n- 로그가 회전합니다.\n\n• bun test 5 pass\n* 남은 위험 없음\n- commit: def5678 x\n";
			const alone = parseOutcome(`# T Outcome 증거\n${acs}`);
			const before = parseOutcome(`# T Outcome 증거\n${summary}${acs}`);
			const after = parseOutcome(`# T Outcome 증거\n${acs}${summary}`);
			const lines = ["로그가 회전합니다.", "bun test 5 pass", "남은 위험 없음", "commit: def5678 x"];
			expect(before.summary).toEqual(lines);
			expect(after.summary).toEqual(lines);
			expect(alone.summary).toEqual([]);
			expect(before.sections).toEqual(alone.sections);
			expect(after.sections).toEqual(alone.sections);
			// A later top-level heading ends the summary.
			expect(parseOutcome("## 요약\n하나\n# 메모\n둘\n").summary).toEqual(["하나"]);
		});
	});

	describe("checkTask table", () => {
		const checked = (ac: string[]): string =>
			renderSpec(meta, spec, snapshot).replace(/- \[ \] (AC-\d+)/g, (line, id: string) =>
				ac.includes(id) ? `- [x] ${id}` : line,
			);
		const progress = (status = "working", extra = ""): string =>
			`---\ntask: ${meta.taskId}\nstatus: ${status}\nupdated: 2026-10-26T15:04:05+09:00\ncurrent: S1\nnext: x\nblocked_reason: ${extra}\n---\n# 단계\n- [x] S1: a | 완료 조건: b | 증거: commit abc1234\n`;
		const outcome = "## AC-1\n- commit: abc1234 feat\n## AC-2\n- test: bun test → 5 pass\n";
		const commitCheck = async (hash: string): Promise<CommitCheck> => (hash === "abc1234" ? "ok" : "missing");
		const base = { snapshot, spec: checked(["AC-1", "AC-2"]), progress: progress(), outcome, commitCheck };

		test("everything in order is reached", async () => {
			const result = await checkTask(base);
			expect(result).toMatchObject({
				reached: true,
				acChecked: 2,
				acTotal: 2,
				stepsDone: 1,
				stepsTotal: 1,
				status: "working",
				problems: [],
			});
			expect(result.evidence["AC-1"]).toEqual(["commit abc1234 feat"]);
			expect(summarizeJudgement(result, "working")).toBe("AC 2/2 · 단계 1/1 · working · 2026-10-26T15:04:05+09:00");
		});

		test("the summary is carried but never judged: missing, empty or written, reached and problems stay the same", async () => {
			const verdict = ({ reached, problems, reachKey }: TaskJudgement) => ({
				reached,
				problems,
				reachKey,
			});
			const none = await checkTask(base);
			const empty = await checkTask({ ...base, outcome: `${renderOutcome(meta.taskId)}${outcome}` });
			const written = await checkTask({ ...base, outcome: `## 요약\n- 하나\n- 둘\n${outcome}` });
			expect(none.summary).toEqual([]);
			expect(empty.summary).toEqual([]);
			expect(written.summary).toEqual(["하나", "둘"]);
			expect(verdict(empty)).toEqual(verdict(none));
			expect(verdict(written)).toEqual(verdict(none));
			expect(none.reached).toBe(true);
			const notReached = { ...base, spec: checked(["AC-1"]) };
			expect(verdict(await checkTask({ ...notReached, outcome: `## 요약\n- 하나\n${outcome}` }))).toEqual(
				verdict(await checkTask(notReached)),
			);
			expect((await checkTask({ ...base, outcome: undefined })).summary).toEqual([]);
		});

		test("the judgement carries PROGRESS `restated` as written, outside the reach key", async () => {
			const plain = await checkTask(base);
			const restated = await checkTask({ ...base, progress: `restated: 과제 / S2 / 완료 조건\n${progress()}` });
			expect(plain.restated).toBe("");
			expect(restated.restated).toBe("");
			const front = progress().replace("---\n", "---\nrestated: 과제 / S2 / 완료 조건\n");
			const written = await checkTask({ ...base, progress: front });
			expect(written.restated).toBe("과제 / S2 / 완료 조건");
			expect(written.reachKey).toBe(plain.reachKey);
		});

		test("the reach key ignores a clock-only PROGRESS `updated` rewrite", async () => {
			const plain = await checkTask(base);
			const later = await checkTask({
				...base,
				progress: progress().replace("2026-10-26T15:04:05+09:00", "2026-10-26T15:35:00+09:00"),
			});
			expect(later.updatedAt).toBe("2026-10-26T15:35:00+09:00");
			expect(later.reachKey).toBe(plain.reachKey);
		});

		test("the judgement carries PROGRESS `needs_owner`", async () => {
			expect((await checkTask(base)).needsOwner).toBe(false);
			const owner = progress("blocked").replace("---\n#", "needs_owner: yes\n---\n#");
			const judged = await checkTask({ ...base, progress: owner });
			expect(judged).toMatchObject({ blocked: true, needsOwner: true });
		});

		test("the reach key changes when evidence changes", async () => {
			const first = await checkTask(base);
			const second = await checkTask({ ...base, outcome: `${outcome}- file: x\n` });
			expect(second.reachKey).not.toBe(first.reachKey);
		});

		test.each([
			["missing checkbox", { spec: checked(["AC-1"]) }, "AC-2: spec.md 체크박스"],
			["missing outcome section", { outcome: "## AC-1\n- commit: abc1234 feat\n" }, "AC-2: outcome.md에 절이 없습니다"],
			[
				"section without commit/test",
				{ outcome: "## AC-1\n- commit: abc1234 feat\n## AC-2\n- file: x\n" },
				"AC-2: commit 또는 test 증거가 없습니다",
			],
			[
				"test without result",
				{ outcome: "## AC-1\n- commit: abc1234 feat\n## AC-2\n- test: bun test\n" },
				"AC-2: test 증거는",
			],
			[
				"commit that does not exist",
				{ outcome: "## AC-1\n- commit: deadbee feat\n## AC-2\n- test: a → b\n" },
				"deadbee가 워크트리 저장소에 없습니다",
			],
			[
				"commit that is not the task's own",
				{ commitCheck: async (): Promise<CommitCheck> => "not_on_branch" },
				"commit abc1234는 task 브랜치(기준점 base_sha 이후)의 새 커밋이 아닙니다",
			],
			[
				"task without a base_sha",
				{ commitCheck: async (): Promise<CommitCheck> => "no_base" },
				"task 기준점(base_sha)이 없어 commit abc1234를 확인할 수 없습니다",
			],
			["bad hash", { outcome: "## AC-1\n- commit: HEAD\n## AC-2\n- test: a → b\n" }, "해시 형식이 아닙니다"],
			["blocked", { progress: progress("blocked", "토큰 없음") }, "blocked"],
			["no outcome file", { outcome: undefined }, "outcome.md를 읽을 수 없습니다"],
			["no progress file", { progress: undefined }, "PROGRESS.md를 읽을 수 없습니다"],
		] as const)("%s → not reached", async (_name, override, problem) => {
			const result = await checkTask({ ...base, ...override });
			expect(result.reached).toBe(false);
			expect(result.problems.join("\n")).toContain(problem);
		});

		test("an edited, dropped, reworded or added criterion is a spec change", async () => {
			const original = checked(["AC-1", "AC-2"]);
			for (const edited of [
				original.replace("회전 테스트가 통과한다", "회전 테스트가 있다"),
				original.replace(/- \[x\] AC-2: .*\n/, ""),
				original.replace("AC-1", "AC-9"),
				`${original}- [x] AC-3: 새 기준\n`,
				original.replace("# 수락기준", "# 수락기준\n- 메모"),
			]) {
				const result = await checkTask({ ...base, spec: edited });
				expect(result.specChanged).toBe(true);
				expect(result.reached).toBe(false);
			}
			expect((await checkTask(base)).specChanged).toBe(false);
		});

		test("self-declared review/done in PROGRESS and prose never make a task reached", async () => {
			const result = await checkTask({
				...base,
				spec: checked([]),
				outcome: "완료했습니다",
				progress: `${progress("done")}\n완료\n`,
			});
			expect(result.reached).toBe(false);
			expect(result.status).toBe("done");
			// ... and a self-declared status does not block a genuinely complete one either.
			expect((await checkTask({ ...base, progress: progress("review") })).reached).toBe(true);
		});
	});

	describe("task documents (qa-l low B)", () => {
		// qa-l #79: `updated` goes to the model, the CLI and the dashboard like the other prose fields: masked as read.
		test("PROGRESS updated is masked like the other fields", () => {
			const token = ["xoxb", "TEST", "0", "docs"].join("-");
			const progress = parseProgress(
				["---", "task: T-20261026-01", "status: working", `updated: ${token}`, "---", "# 단계"].join("\n"),
			);
			expect(progress.updated).not.toContain(token);
			expect(progress.updated).toContain("[REDACTED]");
		});

		// qa-l #85: a JSON string ending in an escaped backslash (`"a\\"`) closes its quote, so the quotes pair up.
		test("a criterion whose JSON argument ends in a backslash passes the quote parity guard", () => {
			const text = String.raw`인자에 백슬래시가 있다 [check: command ["grep","[check:","a\\"]]`;
			expect(() => assertCheckPlacement(text)).not.toThrow();
			expect(() => assertCheckPlacement('[check: command ["a"]] "x [check: y]')).toThrow(/짝이 맞지 않아/);
		});
	});

	describe("task documents (qa-ai n=11)", () => {
		// qa-ai #11: the block start came from rescanning every `[check:` suffix (O(n²)); one scan finds it now.
		// These 2000 quoted candidates cost ~760ms on the old loop and ~5ms here, so the budget below is a real guard.
		test("quoted [check: candidates inside one block stay within the time budget", () => {
			const quoted = Array.from({ length: 2_000 }, () => '"x [check: y"').join(",");
			const text = `[check: command ["echo", ${quoted}]]`;
			const t0 = performance.now();
			const line = criterionLine(text);
			expect(performance.now() - t0).toBeLessThan(200);
			// A candidate quoted inside the block closes inside it, so the whole sentence stays the block.
			expect(line).toBe(text);
			// An unterminated run of opens is prose too, and stays linear.
			const repeated = "[check: ".repeat(10_000);
			expect(criterionLine(repeated)).toBe(repeated.trim());
			expect(criterionLine(`${repeated}] tail`)).toBe(`${repeated}] tail`.trim());
		});

		// A `[check:` quoted inside the block closes inside it, so it is never the block start; the split is unchanged.
		test("a quoted [check: inside the block does not move the split", () => {
			const cases = [
				["say [check: file a] [check: file b]", "say [check: file a] [check: file b]"],
				['[check: command ["grep","[check:"]]', '[check: command ["grep","[check:"]]'],
				['[check: file a] [check: command ["grep","[check:"]]', '[check: file a] [check: command ["grep","[check:"]]'],
				["  say  [check: file a]\n", "say [check: file a]"],
			] as const;
			for (const [text, expected] of cases) expect(criterionLine(text)).toBe(expected);
		});
	});
});

describe("task-signals", () => {
	const spec = (acceptance: string[]) => ({
		title: "check",
		risk: "L2",
		goal: "g",
		acceptance,
		repo: "/r/repo",
	});

	/** The TaskSpecError message a registration with these criteria gets; `""` when it registers. */
	function refusal(acceptance: string[]): string {
		try {
			parseTaskSpecInput(spec(acceptance));
			return "";
		} catch (error) {
			if (!(error instanceof TaskSpecError)) throw error;
			return error.message;
		}
	}

	describe("AC-1: [check: …] at registration", () => {
		test("well-formed checks register with the criterion text unchanged", () => {
			const acceptance = [
				'bun test가 통과한다 [check: command ["bun","test"] stdout~" 0 fail"]',
				'버전이 올라간다 [check: file package.json json:.version="0.2.0"; command ["bun","x","tsc","--noEmit"]]',
				`산출물이 같다 [check: file "dist/a.js" sha256=${"0123456789".repeat(6)}abcd]`,
				"check 없는 기준",
				'`[check: command ["x"]]`처럼 문장 가운데 인용한 check는 문구일 뿐이다',
			];
			const parsed = parseTaskSpecInput(spec(acceptance));
			expect(parsed.kind === "new" && parsed.spec.acceptance).toEqual(acceptance);
		});

		test("malformed checks are refused with TaskSpecError", () => {
			expect(refusal(["bun test [check: command bun test]"])).toContain("command는 JSON argv 배열을 받습니다");
			expect(refusal(['테스트 [check: command ["bun","test"] stdout~"(unclosed"]'])).toContain("잘못된 정규식");
			expect(refusal(["밖 [check: file ../secrets.txt]"])).toContain("워크트리 안 파일의 상대경로");
			expect(refusal(["밖 [check: file /etc/passwd]"])).toContain("워크트리 안 파일의 상대경로");
			expect(refusal(["밖 [check: file a/../../b]"])).toContain("워크트리 안 파일의 상대경로");
			expect(refusal(['열림 [check: command ["bun", "test"]'])).toContain("닫히지 않았습니다");
			expect(refusal(["네트워크 [check: url https://example.com]"])).toContain("읽을 수 없는 신호");
			expect(refusal(['옵션 [check: command ["bun"] stdout="x"]'])).toContain('stdout은 ~"정규식"');
			expect(refusal(["해시 [check: file a.txt sha256=abc]"])).toContain("16진수 64자");
			expect(refusal(['빈 신호 [check: command ["x"];]'])).toContain("빈 신호");
			expect(refusal(["첫째", "둘째 [check: file ../x]"])).toStartWith("taskSpec.acceptance[1]의 check 형식 오류");
		});

		test("two blocks or text after the block are refused; the two-block refusal points to semicolons", () => {
			const two = refusal(['x [check: command ["bun","test"]] [check: command ["echo","ok"]]']);
			expect(two).toStartWith("taskSpec.acceptance[0]의 check 형식 오류");
			expect(two).toContain("하나만");
			expect(two).toContain("세미콜론(;)");
			const after = refusal(['테스트 통과 [check: command ["bun","test"]] (근거는 outcome.md)']);
			expect(after).toStartWith("taskSpec.acceptance[0]의 check 형식 오류");
			expect(after).toContain("맨 끝에 와야 합니다: (근거는 outcome.md)");
		});

		test("one trailing block registers, including a quoted `[check:` argument and a backticked quotation", () => {
			expect(refusal(['테스트 [check: command ["bun","test"]]'])).toBe("");
			expect(refusal(['문법 검사 [check: command ["grep","[check:","x"]]'])).toBe("");
			expect(refusal(['설명의 `[check:]` 인용과 ``[check: x] `y` ``는 문구다 [check: command ["bun","test"]]'])).toBe(
				"",
			);
		});

		test("judgement still reads the last block of an old two-block text without throwing", () => {
			expect(checkSignalsOf('x [check: command ["bun","test"]] [check: command ["echo","ok"]]')).toEqual([
				'command ["echo","ok"]',
			]);
		});
	});

	describe("signal grammar", () => {
		test("the trailing block splits on top-level semicolons only", () => {
			expect(checkSignalsOf('x [check: command ["a;b"] stdout~"c;d"; file a.json json:.k=[1,";"]]')).toEqual([
				'command ["a;b"] stdout~"c;d"',
				'file a.json json:.k=[1,";"]',
			]);
			expect(checkSignalsOf("문구만")).toEqual([]);
		});

		test("parsed shapes", () => {
			expect(parseSignal('command ["bun","test"] stdout~" 0 fail"')).toEqual({
				kind: "command",
				argv: ["bun", "test"],
				stdout: / 0 fail/,
			});
			expect(parseSignal('file pkg/a.json json:.list.0.name="x"')).toEqual({
				kind: "file",
				path: "pkg/a.json",
				json: { path: ["list", 0, "name"], value: "x" },
			});
			expect(() => parseSignal('command [] stdout~"x"')).toThrow(SignalSyntaxError);
		});

		test("a repeated option is rejected instead of silently dropping the earlier one (qa-i #59)", () => {
			expect(() => parseSignal("file data.json json:.a=1 json:.b=2")).toThrow(SignalSyntaxError);
			expect(() => parseSignal("file data.json json:.a=1 json:.a=2")).toThrow(SignalSyntaxError);
			expect(() => parseSignal('command ["echo"] stdout~"a" stdout~"b"')).toThrow(SignalSyntaxError);
		});

		test("a malformed signal that reached the sweep fails instead of throwing", async () => {
			const io = {
				runCheck: async () => {
					throw new Error("not run");
				},
				readBytes: async () => undefined,
			};
			expect(await runSignal("command bun test", io)).toMatchObject({
				ok: false,
				detail: expect.stringContaining("JSON"),
			});
		});

		test("a timed-out command is inconclusive with the 900 s limit, not its output", async () => {
			expect(CHECK_TIMEOUT_MS).toBe(900_000);
			const io = {
				runCheck: async () => ({ code: null, output: "partial", timedOut: true }),
				readBytes: async () => undefined,
			};
			expect(await runSignal('command ["sleep","999"]', io)).toEqual({
				signal: 'command ["sleep","999"]',
				ok: false,
				detail: "900초 안에 끝나지 않았습니다(확인 불가)",
				inconclusive: true,
			});
		});

		test("sha256 hashes the file's bytes: invalid UTF-8 with its exact hash passes, a wrong hash fails (qa-i #126)", async () => {
			const bytes = new Uint8Array([0x00, 0xff, 0xfe, 0x80, 0x41, 0x0a]);
			const sha = createHash("sha256").update(bytes).digest("hex");
			const io = {
				runCheck: async () => {
					throw new Error("not run");
				},
				readBytes: async (path: string) => (path === "bin.dat" ? bytes : undefined),
			};
			expect(await runSignal(`file bin.dat sha256=${sha}`, io)).toMatchObject({ ok: true });
			expect(await runSignal(`file bin.dat sha256=${"0".repeat(64)}`, io)).toMatchObject({
				ok: false,
				detail: expect.stringMatching(/^sha256 /),
			});
		});

		test("only a timeout is inconclusive: every other failure is a violation", async () => {
			const body = "hello\n";
			const commandIo = (code: number | null, output = "") => ({
				runCheck: async () => ({ code, output, timedOut: false }),
				readBytes: async () => undefined,
			});
			const fileIo = {
				runCheck: commandIo(0).runCheck,
				readBytes: async (path: string) => (path === "a.txt" ? Buffer.from(body) : undefined),
			};
			const violations = [
				await runSignal('command ["false"]', commandIo(1, "boom")),
				await runSignal('command ["./run.sh"]', commandIo(126, "permission denied")),
				await runSignal('command ["nope"]', commandIo(127, "not found")),
				await runSignal('command ["crash"]', commandIo(null, "killed")),
				await runSignal('command ["bun","test"] stdout~" 0 fail"', commandIo(0, "1 fail")),
				await runSignal("file missing.txt", fileIo),
				await runSignal(`file a.txt sha256=${"0".repeat(64)}`, fileIo),
				await runSignal("command bun test", commandIo(0)),
			];
			for (const check of violations) {
				expect(check.ok).toBe(false);
				expect(check.inconclusive).toBeUndefined();
				expect(check.detail).not.toContain("확인 불가");
			}
		});
	});
});

// A truncated PEM (no END line): redact.ts only masks it while the line breaks are still there,
// so every taskSpec text field must be redacted before it is collapsed to one line.
describe("taskSpec truncated PEM masking", () => {
	const BODY = ["b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ", "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0123456"];
	const withPem = (prefix: string): string =>
		`${prefix}\n${["-----BEGIN OPENSSH PRIVATE KEY-----", ...BODY].join("\n")}`;
	const base = { title: "t", risk: "L2", goal: "g", acceptance: ["a"], repo: "/r" };

	const expectMasked = (text: string | undefined, prefix: string): void => {
		expect(text).toContain(prefix);
		expect(text).toContain("[REDACTED]");
		for (const leaked of ["BEGIN OPENSSH PRIVATE KEY", ...BODY]) expect(text).not.toContain(leaked);
	};

	test("masks a multiline truncated PEM in every new-spec text field, and keeps one-line fields on one line", () => {
		const parsed = parseTaskSpecInput({
			...base,
			title: withPem("제목"),
			goal: withPem("목표"),
			scope: [withPem("범위")],
			exclusions: [withPem("제외")],
			falsePasses: [withPem("거짓통과")],
			acceptance: [withPem("기준")],
			assumptions: withPem("가정"),
			background: withPem("배경"),
			tier: "high",
			tierReason: withPem("이유"),
		});
		expect(parsed.kind).toBe("new");
		if (parsed.kind !== "new") return;
		const { spec } = parsed;
		const oneLine: [string | undefined, string][] = [
			[spec.title, "제목"],
			[spec.goal, "목표"],
			[spec.scope[0], "범위"],
			[spec.exclusions[0], "제외"],
			[spec.falsePasses?.[0], "거짓통과"],
			[spec.acceptance[0], "기준"],
			[spec.assumptions, "가정"],
			[spec.tierReason, "이유"],
		];
		for (const [text, prefix] of oneLine) {
			expectMasked(text, prefix);
			expect(text).not.toContain("\n");
		}
		expectMasked(spec.background, "배경");
	});

	test("masks a multiline truncated PEM in a resume tierReason", () => {
		const parsed = parseTaskSpecInput({ id: "T-20261026-01", tier: "high", tierReason: withPem("이유") });
		expect(parsed.kind).toBe("resume");
		if (parsed.kind !== "resume") return;
		expectMasked(parsed.tierReason, "이유");
		expect(parsed.tierReason).not.toContain("\n");
	});

	test("plain multiline title and goal still collapse to single spaces", () => {
		const parsed = parseTaskSpecInput({ ...base, title: "첫째\n  둘째\n\n셋째", goal: "가\n\n나   다" });
		expect(parsed.kind === "new" && [parsed.spec.title, parsed.spec.goal]).toEqual(["첫째 둘째 셋째", "가 나 다"]);
	});
});

describe("redactCriterion [check:] home paths vs secrets (AC-2)", () => {
	const script = JSON.stringify(join(homedir(), "project", "scripts", "verify.sh"));
	const check = (...argv: string[]) => `검증이 통과한다 [check: command [${argv.join(",")}]]`;

	test("an absolute path under the home directory in argv passes unchanged", () => {
		const text = check('"bun"', '"run"', '"check"', '"--config"', script);
		expect(redactCriterion(text, 0)).toBe(text);
	});

	test("a secret-shaped token in the same check is refused", () => {
		const text = check('"bun"', '"run"', '"check"', script, '"sk-TEST-0123456789abcdefghijklmnop"');
		expect(() => redactCriterion(text, 0)).toThrow(/비밀값/);
	});
});
