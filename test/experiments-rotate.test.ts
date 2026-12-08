import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { DaemonExperimentsSweep, EXPERIMENTS_SWEEP_INTERVAL_MS } from "../src/daemon/daemon-experiments-sweep";
import { checkExperimentsArchiveSize, checkExperimentsSize } from "../src/daemon/doctor-experiments-check";
import {
	archivePathOf,
	EXPERIMENTS_CAP_BYTES,
	monthlyArchivePathOf,
	planRotation,
	rotateExperiments,
	splitExperiments,
} from "../src/review/experiments-rotate";
import { FakeClock } from "./helpers/fake-clock";

const TZ = "Asia/Seoul";
// 2026-12-07 12:00 KST.
const NOW = Date.UTC(2026, 11, 7, 3, 0, 0);
const HEAD = "# 실험 장부\n\n규칙: 오래된 항목은 보관 파일로 옮긴다.\n\n";
const ARCHIVE_HEAD = "# 실험 장부 보관(오래된 항목)\n";

/** One entry; `verdict` is the text after `- 판정: `, or undefined for no verdict line. `pad` fills the body. */
function entry(id: string, verdict: string | undefined, pad = 0): string {
	const lines = [`## E-${id} 제목 ${id}`, "- 가설: 본문", `- 판정일: 2026-01-01`];
	if (pad > 0) lines.push(`- 메모: ${"x".repeat(pad)}`);
	if (verdict !== undefined) lines.push(`- 판정: ${verdict}`);
	return `${lines.join("\n")}\n\n`;
}

let dir: string;
let path: string;
let archive: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "exp-rotate-"));
	path = join(dir, "experiments.md");
	archive = archivePathOf(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const rotate = (extra: Partial<Parameters<typeof rotateExperiments>[0]> = {}, capBytes = 400) =>
	rotateExperiments({ path, archivePath: archive, now: NOW, timeZone: TZ, capBytes, ...extra });

describe("splitExperiments", () => {
	test("keeps the head, finds ids and verdicts; a non-entry `## ` section stays inside the entry", () => {
		const text = `${HEAD}${entry("20261101-01", "효과(2026-11-20) 좋음")}## 기타 절\n본문\n\n${entry("20261102-01", "대기")}${entry("20261103-01", "이상한 표기")}${entry("20261104-01", undefined)}`;
		const { head, entries } = splitExperiments(text);
		expect(head).toBe(HEAD);
		expect(entries.map((e) => [e.id, e.verdict, e.settledOn])).toEqual([
			["20261101-01", "효과", "2026-11-20"],
			["20261102-01", "대기", "2026-11-02"],
			["20261103-01", "none", "2026-11-03"],
			["20261104-01", "none", "2026-11-04"],
		]);
		expect(entries[0]?.raw).toBe(`${entry("20261101-01", "효과(2026-11-20) 좋음")}## 기타 절\n본문\n\n`);
		expect(entries.reduce((sum, e) => sum + e.bytes, 0)).toBe(Buffer.byteLength(text) - Buffer.byteLength(HEAD));
	});

	test("a verdict word needs a boundary: 효과없음·대기중·미달성 parse as none", () => {
		const text = `${entry("20261001-01", "효과없음")}${entry("20261002-01", "대기중")}${entry("20261003-01", "미달성")}${entry("20261004-01", "효과 좋음")}`;
		const { entries } = splitExperiments(text);
		expect(entries.map((e) => [e.id, e.verdict])).toEqual([
			["20261001-01", "none"],
			["20261002-01", "none"],
			["20261003-01", "none"],
			["20261004-01", "효과"],
		]);
	});

	test("a verdict after a `## ` subsection still belongs to the entry", () => {
		const text = `## E-20261001-01 제목\n- 가설: 본문\n## 참고\n- 메모: 추가 설명\n- 판정: 효과(2026-10-05)\n\n`;
		const { entries } = splitExperiments(text);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({ verdict: "효과", settledOn: "2026-10-05" });
		expect(entries[0]?.raw).toBe(text);
	});

	test("a verdict-like line in the trailing ops log does not judge the unjudged last entry", () => {
		const text = `${HEAD}${entry("20261001-01", undefined)}## 방법\n- 메모: 본문\n\n## 운영 로그\n- 판정: 효과 2026-12-01\n`;
		const { entries } = splitExperiments(text);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({ verdict: "none", settledOn: "2026-10-01" });
		expect(entries[0]?.raw).toBe(entry("20261001-01", undefined));
	});

	test("an entry heading inside a fenced code block does not split the entry", () => {
		const text = `## E-20261001-01 제목\n- 가설: 본문\n\`\`\`md\n## E-20261201-99 가짜\n\`\`\`\n- 판정: 효과(2026-10-05)\n\n`;
		const { entries } = splitExperiments(text);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({ id: "20261001-01", verdict: "효과", settledOn: "2026-10-05" });
	});

	test("a settled verdict without a date falls back to the id date; `- 판정일` is not the verdict line", () => {
		const { entries } = splitExperiments(entry("20261105-01", "미달"));
		expect(entries[0]).toMatchObject({ verdict: "미달", settledOn: "2026-11-05" });
	});

	test("보류(종결) is parsed as settled and ages from its verdict date", () => {
		const { entries } = splitExperiments(entry("20261001-01", "보류(종결, 2026-10-12)"));
		expect(entries[0]).toMatchObject({ verdict: "보류(종결)", settledOn: "2026-10-12" });
	});
});

describe("rotateExperiments", () => {
	test("at or under the cap nothing is touched and no archive appears", () => {
		writeFileSync(path, `${HEAD}${entry("20261001-01", "효과(2026-10-02)")}`);
		const past = new Date(NOW - 10 * 86_400_000);
		utimesSync(path, past, past);
		const before = statSync(path);
		const result = rotate({}, EXPERIMENTS_CAP_BYTES);
		expect(result).toMatchObject({ status: "idle", moved: 0, overCap: false });
		expect(readFileSync(path, "utf8")).toBe(`${HEAD}${entry("20261001-01", "효과(2026-10-02)")}`);
		expect(statSync(path).mtimeMs).toBe(before.mtimeMs);
		expect(existsSync(archive)).toBe(false);
	});

	test("over the cap, old settled entries move verbatim; the head and newer entries stay byte for byte", () => {
		const old1 = entry("20261001-01", "효과(2026-10-05) 끝", 300);
		const old2 = entry("20261002-01", "반증(2026-10-06)", 10);
		const old3 = entry("20261003-01", "미달(2026-10-07)", 10);
		const recent = entry("20261130-01", "효과(2026-12-01)", 10);
		const original = `${HEAD}${old1}${recent}${old2}${old3}`;
		writeFileSync(path, original);
		const result = rotate();
		expect(result).toMatchObject({ status: "rotated", moved: 3 });
		expect(readFileSync(path, "utf8")).toBe(`${HEAD}${recent}`);
		expect(readFileSync(archive, "utf8")).toBe(`# 실험 장부 보관(오래된 항목)\n${old1}${old2}${old3}`);
		const ids = (text: string) => splitExperiments(text).entries.map((e) => e.id);
		expect([...ids(readFileSync(path, "utf8")), ...ids(readFileSync(archive, "utf8"))].sort()).toEqual(
			ids(original).sort(),
		);
		expect(readdirSync(dir).filter((f) => f.includes(".tmp-"))).toEqual([]);
	});

	test("an entry with a subsection rotates whole: no verdict line is left dangling in the ledger", () => {
		const body = `## E-20261001-01 제목\n- 가설: 본문\n- 메모: ${"x".repeat(300)}\n## 참고\n- 메모: 추가 설명\n- 판정: 효과(2026-10-05)\n\n`;
		writeFileSync(path, `${HEAD}${body}`);
		expect(rotate()).toMatchObject({ status: "rotated", moved: 1 });
		expect(readFileSync(path, "utf8")).toBe(HEAD);
		expect(readFileSync(archive, "utf8")).toBe(`# 실험 장부 보관(오래된 항목)\n${body}`);
	});

	test("old 대기·보류·none entries move with a ` (판정 없음)` mark on the heading only; recent ones stay", () => {
		const waiting = entry("20261001-01", "대기", 300);
		const hold = entry("20261002-01", "보류(2026-10-09)");
		const none = entry("20261003-01", undefined);
		const odd = entry("20261004-01", "모름");
		const recentWaiting = entry("20261120-01", "대기");
		writeFileSync(path, `${HEAD}${waiting}${hold}${none}${odd}${recentWaiting}`);
		rotate();
		const mark = (raw: string) => raw.replace("\n", " (판정 없음)\n");
		expect(readFileSync(archive, "utf8")).toBe(
			`# 실험 장부 보관(오래된 항목)\n${mark(waiting)}${mark(hold)}${mark(none)}${mark(odd)}`,
		);
		expect(readFileSync(path, "utf8")).toBe(`${HEAD}${recentWaiting}`);
	});

	test("exactly 30 days stays, 31 days moves (Seoul calendar day, not UTC)", () => {
		const day30 = entry("20261107-01", undefined, 300);
		const day31 = entry("20261106-01", undefined);
		writeFileSync(path, `${HEAD}${day31}${day30}`);
		// 2026-12-06T16:00Z is already 12-07 in Seoul but still 12-06 in UTC (where 11-06 would be only 30 days old).
		rotate({ now: Date.UTC(2026, 11, 6, 16, 0, 0) });
		expect(splitExperiments(readFileSync(path, "utf8")).entries.map((e) => e.id)).toEqual(["20261107-01"]);
		expect(splitExperiments(readFileSync(archive, "utf8")).entries.map((e) => e.id)).toEqual(["20261106-01"]);
	});

	test("a verdict line without a date ages from the id date", () => {
		writeFileSync(path, `${HEAD}${entry("20261001-01", "효과", 300)}${entry("20261201-01", "효과(2026-12-02)")}`);
		expect(rotate()).toMatchObject({ moved: 1 });
		expect(readFileSync(archive, "utf8")).toContain("## E-20261001-01");
	});

	test("still over the cap after moving: overCap, and nothing newer is moved", () => {
		const recent = entry("20261201-01", "효과(2026-12-02)", 600);
		const old = entry("20261001-01", "효과(2026-10-05)");
		writeFileSync(path, `${HEAD}${old}${recent}`);
		const result = rotate();
		expect(result).toMatchObject({ status: "rotated", moved: 1, overCap: true });
		expect(result.keptBytes).toBe(Buffer.byteLength(`${HEAD}${recent}`));
		const again = rotate();
		expect(again).toMatchObject({ status: "idle", moved: 0, overCap: true });
		expect(readFileSync(path, "utf8")).toBe(`${HEAD}${recent}`);
	});

	test("idempotent, and an id already archived (died between the two writes) is not duplicated", () => {
		const old1 = entry("20261001-01", "효과(2026-10-05)", 300);
		const old2 = entry("20261002-01", "대기");
		writeFileSync(path, `${HEAD}${old1}${old2}`);
		writeFileSync(archive, `# 실험 장부 보관(오래된 항목)\n${old2.replace("\n", " (판정 없음)\n")}`);
		expect(rotate()).toMatchObject({ status: "rotated", moved: 2 });
		const archived = splitExperiments(readFileSync(archive, "utf8")).entries.map((e) => e.id);
		expect(archived).toEqual(["20261002-01", "20261001-01"]);
		expect(readFileSync(path, "utf8")).toBe(HEAD);
		expect(rotate()).toMatchObject({ status: "idle", moved: 0 });
	});

	test("an owner edit after a conflicted run is not lost: the archived copy is replaced, not skipped", () => {
		const original = entry("20261001-01", "대기", 300);
		writeFileSync(path, `${HEAD}${original}`);
		expect(rotate({ beforeSwap: () => appendFileSync(path, "- 늦게 붙은 줄\n") }).status).toBe("conflict");
		const edited = original
			.replace("- 가설: 본문", "- 가설: 수정된 가설")
			.replace("- 판정: 대기", "- 판정: 효과(2026-10-05)");
		writeFileSync(path, `${HEAD}${edited}- 늦게 붙은 줄\n`);
		expect(rotate()).toMatchObject({ status: "rotated", moved: 1 });
		expect(readFileSync(archive, "utf8")).toContain("수정된 가설");
		expect(readFileSync(archive, "utf8")).not.toContain("가설: 본문");
		expect(readFileSync(path, "utf8")).not.toContain("수정된 가설");
	});

	test("duplicate ids: only the entry the plan selected moves, the newer twin stays", () => {
		const old = entry("20261001-01", "효과(2026-10-05)", 300);
		const recent = entry("20261001-01", "효과(2026-12-02)");
		writeFileSync(path, `${HEAD}${old}${recent}`);
		const plan = planRotation(readFileSync(path, "utf8"), NOW, TZ, { capBytes: 400 });
		expect(plan.moveIds).toEqual(["20261001-01"]);
		const result = rotate();
		expect(result).toMatchObject({ status: "rotated", moved: 1 });
		expect(result.keptBytes).toBe(plan.keptBytes);
		expect(readFileSync(path, "utf8")).toBe(`${HEAD}${recent}`);
		expect(splitExperiments(readFileSync(archive, "utf8")).entries).toHaveLength(1);
	});

	test("on `conflict` the result reports the actual current size, still over the cap", () => {
		const original = `${HEAD}${entry("20261001-01", "효과(2026-10-05)", 300)}`;
		writeFileSync(path, original);
		const appended = "- 늦게 붙은 줄\n";
		const result = rotate({ beforeSwap: () => appendFileSync(path, appended) });
		expect(result.status).toBe("conflict");
		expect(result.keptBytes).toBe(Buffer.byteLength(`${original}${appended}`));
		expect(result.overCap).toBe(true);
	});

	test("a same-size rewrite with the mtime forged back still aborts: the check compares content", () => {
		const original = `${HEAD}${entry("20261001-01", "효과(2026-10-05)", 300)}`;
		writeFileSync(path, original);
		const before = statSync(path);
		const rewritten = original.replace("본문", "내용");
		expect(Buffer.byteLength(rewritten)).toBe(Buffer.byteLength(original));
		const result = rotate({
			beforeSwap: () => {
				writeFileSync(path, rewritten);
				utimesSync(path, before.atime, before.mtime);
			},
		});
		expect(result.status).toBe("conflict");
		expect(readFileSync(path, "utf8")).toBe(rewritten);
	});

	test("a line appended between the check and the rename is restored onto the new ledger", () => {
		writeFileSync(path, `${HEAD}${entry("20261001-01", "효과(2026-10-05)", 300)}`);
		const appended = "- 늦게 붙은 줄\n";
		const result = rotate({ afterCheck: () => appendFileSync(path, appended) });
		expect(result).toMatchObject({ status: "rotated", moved: 1 });
		expect(readFileSync(path, "utf8")).toBe(`${HEAD}${appended}`);
		expect(readFileSync(archive, "utf8")).toContain("## E-20261001-01");
	});

	test("a rewrite between the check and the rename is not restored as a tail", () => {
		const original = `${HEAD}${entry("20261001-01", "효과(2026-10-05)", 300)}`;
		writeFileSync(path, original);
		let conflicts = 0;
		// Larger than the original, so the old code appends its bytes past `before.size` onto the new ledger.
		const rewritten = `${original.replace("본문", "고친 본문")}- 덧붙인 줄\n`;
		const result = rotate({
			afterCheck: () => writeFileSync(path, rewritten),
			onTailConflict: () => {
				conflicts += 1;
			},
		});
		expect(result).toMatchObject({ status: "rotated", moved: 1 });
		expect(conflicts).toBe(1);
		expect(readFileSync(path, "utf8")).toBe(HEAD);
		expect(readFileSync(archive, "utf8")).toContain("## E-20261001-01");
	});

	test("a line appended during the swap aborts it: ledger keeps the append, no temp file, `conflict`", () => {
		writeFileSync(path, `${HEAD}${entry("20261001-01", "효과(2026-10-05)", 300)}`);
		const appended = "- 늦게 붙은 줄\n";
		const result = rotate({ beforeSwap: () => appendFileSync(path, appended) });
		expect(result.status).toBe("conflict");
		expect(readFileSync(path, "utf8")).toBe(`${HEAD}${entry("20261001-01", "효과(2026-10-05)", 300)}${appended}`);
		expect(readdirSync(dir).filter((f) => f.includes(".tmp-"))).toEqual([]);
		// The next pass finishes it, without duplicating the archived entry.
		expect(rotate()).toMatchObject({ status: "rotated", moved: 1 });
		expect(splitExperiments(readFileSync(archive, "utf8")).entries).toHaveLength(1);
	});

	test("a missing ledger is idle", () => {
		expect(rotate()).toEqual({ status: "idle", moved: 0, keptBytes: 0, overCap: false });
	});

	test("archiveSettled + monthlyArchivePathOf splits settled entries by month even under the cap", () => {
		const sep = entry("20260915-01", "효과(2026-09-20)");
		const oct = entry("20261001-01", "보류(종결, 2026-10-10)");
		const waitingOld = entry("20261002-01", "대기");
		const recent = entry("20261201-01", "반증(2026-12-02)");
		writeFileSync(path, `${HEAD}${sep}${oct}${waitingOld}${recent}`);
		const res = rotate(
			{ archiveSettled: true, archivePathFor: (e) => monthlyArchivePathOf(dir, e.settledOn) },
			EXPERIMENTS_CAP_BYTES,
		);
		expect(res).toMatchObject({ status: "rotated", moved: 2, overCap: false });
		expect(readFileSync(path, "utf8")).toBe(`${HEAD}${waitingOld}${recent}`);
		expect(readFileSync(monthlyArchivePathOf(dir, "2026-09-20"), "utf8")).toBe(`# 실험 장부 보관(오래된 항목)\n${sep}`);
		expect(readFileSync(monthlyArchivePathOf(dir, "2026-10-10"), "utf8")).toBe(`# 실험 장부 보관(오래된 항목)\n${oct}`);
	});

	test("the non-experiment ops section survives rotation of the entries above it", () => {
		const old = entry("20261001-01", "효과(2026-10-05)");
		const ops = "## 운영 변경 기록\n- 2026-10-02 스킬 신설 `example` — 승인 카드 설치(자동 기록, 실험 아님)\n";
		writeFileSync(path, `${HEAD}${old}${ops}`);
		const res = rotate({ archiveSettled: true, archivePathFor: (e) => monthlyArchivePathOf(dir, e.settledOn) }, 400);
		expect(res).toMatchObject({ status: "rotated", moved: 1 });
		expect(readFileSync(path, "utf8")).toBe(`${HEAD}${ops}`);
		expect(readFileSync(monthlyArchivePathOf(dir, "2026-10-05"), "utf8")).toBe(`${ARCHIVE_HEAD}${old}`);
	});

	test("the trailing ops log survives rotation of the unjudged last entry, which is not archived as settled", () => {
		const unjudged = entry("20261001-01", undefined, 300);
		const ops = "## 방법\n- 메모: 본문\n\n## 운영 로그\n- 판정: 효과 2026-12-01\n";
		writeFileSync(path, `${HEAD}${unjudged}${ops}`);
		// 2026-12-10: 9 days after the ops log's verdict date, so the old code archives the entry as settled.
		const res = rotate({ archiveSettled: true, now: Date.UTC(2026, 11, 10, 3, 0, 0) }, 400);
		expect(res).toMatchObject({ status: "rotated", moved: 1 });
		expect(readFileSync(path, "utf8")).toBe(`${HEAD}${ops}`);
		expect(readFileSync(archive, "utf8")).toBe(`${ARCHIVE_HEAD}${unjudged.replace("\n", " (판정 없음)\n")}`);
		expect(readFileSync(archive, "utf8")).not.toContain("## 운영 로그");
	});
});

describe("planRotation", () => {
	test("is pure: reports ids to move and the kept size", () => {
		const text = `${HEAD}${entry("20261001-01", "효과(2026-10-05)", 300)}${entry("20261201-01", "대기")}`;
		const plan = planRotation(text, NOW, TZ, { capBytes: 400 });
		expect(plan.moveIds).toEqual(["20261001-01"]);
		expect(plan.keptBytes).toBe(Buffer.byteLength(`${HEAD}${entry("20261201-01", "대기")}`));
		expect(plan.overCap).toBe(false);
	});
});

describe("DaemonExperimentsSweep", () => {
	test("rotates hourly and warns about an unfixable overflow once per day", () => {
		// Recent entries alone exceed the real 100 KiB cap, so rotation can never bring the ledger under it.
		writeFileSync(path, `${HEAD}${entry("20261205-01", "효과(2026-12-06)", EXPERIMENTS_CAP_BYTES + 100)}`);
		const clock = new FakeClock(NOW);
		const events: { level: string; event: string }[] = [];
		const record = (level: string) => (event: string) => void events.push({ level, event });
		const ctx = {
			clock,
			log: { info: record("info"), warn: record("warn") },
			options: { config: { workspaceDir: dir, timezone: TZ } },
		} as unknown as DaemonContext;
		const sweep = new DaemonExperimentsSweep(ctx);
		const warns = () => events.filter((e) => e.event === "experiments_over_cap").length;

		sweep.maybeSweep();
		expect(warns()).toBe(1);
		clock.advance(EXPERIMENTS_SWEEP_INTERVAL_MS);
		sweep.maybeSweep();
		expect(warns()).toBe(1);
		clock.advance(EXPERIMENTS_SWEEP_INTERVAL_MS / 2);
		sweep.maybeSweep();
		clock.advance(24 * 60 * 60_000);
		sweep.maybeSweep();
		expect(warns()).toBe(2);
	});

	test("moves old entries into the monthly archive file and logs `experiments_rotated`", () => {
		writeFileSync(
			path,
			`${HEAD}${entry("20261001-01", "효과(2026-10-05)", EXPERIMENTS_CAP_BYTES + 100)}${entry("20261205-01", undefined)}`,
		);
		const events: string[] = [];
		const ctx = {
			clock: new FakeClock(NOW),
			log: { info: (event: string) => void events.push(event), warn: (event: string) => void events.push(event) },
			options: { config: { workspaceDir: dir, timezone: TZ } },
		} as unknown as DaemonContext;
		new DaemonExperimentsSweep(ctx).maybeSweep();
		expect(events).toEqual(["experiments_rotated"]);
		expect(existsSync(monthlyArchivePathOf(dir, "2026-10-05"))).toBe(true);
		expect(existsSync(archive)).toBe(false);
	});

	test("under the cap, moves settled entries 7+ days after their verdict to that month's archive", () => {
		const old = entry("20261120-01", "효과(2026-11-25)");
		const fresh = entry("20261201-01", "반증(2026-12-01)");
		const waiting = entry("20261101-01", "대기");
		writeFileSync(path, `${HEAD}${old}${fresh}${waiting}`);
		const ctx = {
			clock: new FakeClock(NOW),
			log: { info: () => undefined, warn: () => undefined },
			options: { config: { workspaceDir: dir, timezone: TZ } },
		} as unknown as DaemonContext;
		new DaemonExperimentsSweep(ctx).maybeSweep();
		expect(readFileSync(path, "utf8")).toBe(`${HEAD}${fresh}${waiting}`);
		expect(readFileSync(monthlyArchivePathOf(dir, "2026-11-25"), "utf8")).toBe(`# 실험 장부 보관(오래된 항목)\n${old}`);
	});
});

describe("checkExperimentsSize", () => {
	const collect = () => {
		const warnings: string[] = [];
		return { warnings, warn: (name: string, detail: string) => void warnings.push(`${name}: ${detail}`) };
	};

	test("silent below 90% and for a missing file; warns at 90% and over the cap", () => {
		const quiet = collect();
		checkExperimentsSize(path, quiet.warn);
		writeFileSync(path, "x".repeat(Math.floor(EXPERIMENTS_CAP_BYTES * 0.9) - 1));
		checkExperimentsSize(path, quiet.warn);
		expect(quiet.warnings).toEqual([]);

		const at90 = collect();
		writeFileSync(path, "x".repeat(Math.ceil(EXPERIMENTS_CAP_BYTES * 0.9)));
		checkExperimentsSize(path, at90.warn);
		expect(at90.warnings).toHaveLength(1);
		expect(at90.warnings[0]).toContain("experiments-archive-YYYY-MM.md");

		const over = collect();
		writeFileSync(path, "x".repeat(EXPERIMENTS_CAP_BYTES + 1));
		checkExperimentsSize(path, over.warn);
		checkExperimentsSize(path, over.warn);
		expect(over.warnings).toHaveLength(2);
	});
});

describe("checkExperimentsArchiveSize", () => {
	const collect = () => {
		const warnings: string[] = [];
		return { warnings, warn: (name: string, detail: string) => void warnings.push(`${name}: ${detail}`) };
	};

	test("silent with no archives and below 90% in total; warns when monthly files add up past 90%", () => {
		const none = collect();
		checkExperimentsArchiveSize(dir, none.warn);
		expect(none.warnings).toEqual([]);

		writeFileSync(join(dir, "experiments-archive-2026-10.md"), "x".repeat(50_000));
		writeFileSync(join(dir, "experiments-archive-2026-11.md"), "x".repeat(40_000));
		writeFileSync(join(dir, "experiments.md"), "x".repeat(10));
		const below = collect();
		checkExperimentsArchiveSize(dir, below.warn);
		expect(below.warnings).toEqual([]);

		writeFileSync(join(dir, "experiments-archive.md"), "x".repeat(10_000));
		const over = collect();
		checkExperimentsArchiveSize(dir, over.warn);
		expect(over.warnings).toHaveLength(1);
		expect(over.warnings[0]).toContain("100000 bytes in 3 file(s)");
	});

	test("a file in the workspace's place is silent, not a throw", () => {
		const file = join(dir, "not-a-dir");
		writeFileSync(file, "x");
		const c = collect();
		expect(() => checkExperimentsArchiveSize(file, c.warn)).not.toThrow();
		expect(c.warnings).toEqual([]);
	});
});
