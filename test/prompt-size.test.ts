import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureFixture } from "../scripts/prompt-size-measure";
import { appendixSpan, measureOmp, type Probe, splitProbes } from "../scripts/prompt-size-omp";
import {
	cacheHitRate,
	median,
	readSessions,
	sampleOfRecords,
	sessionTable,
	startOfFile,
} from "../scripts/prompt-size-sessions";

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const NOW = Date.UTC(2026, 11, 6, 12);
const assistant = (input: number, cacheRead: number, cacheWrite: number, text: string): string =>
	JSON.stringify({
		type: "message",
		message: { role: "assistant", content: text, usage: { input, output: 5, cacheRead, cacheWrite } },
	});
const user = (text: string): string => JSON.stringify({ type: "message", message: { role: "user", content: text } });
const custom = (text: string): string => JSON.stringify({ type: "custom_message", content: text });

/** Fabricated session: 100 pinned bytes, a 40-byte first user text, a 60-byte notice, calls of 1000 then 1200 tokens. */
function writeSession(home: string, origin: string, stamp: string, first: [number, number, number]): void {
	const dir = join(home, "sessions", encodeURIComponent(origin), "e1");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "pinned-owner-docs.txt"), "p".repeat(100));
	const lines = [
		custom("n".repeat(60)),
		user("u".repeat(40)),
		assistant(...first, "a".repeat(50)),
		JSON.stringify({ type: "message", message: { role: "toolResult", content: "t".repeat(50) } }),
		assistant(1, 1199, 0, "done"),
	];
	writeFileSync(join(dir, `${stamp}_abc.jsonl`), `${lines.join("\n")}\n`);
}

describe("session aggregation", () => {
	test("first call, cache reads, pieces and the remainder are counted per kind", () => {
		const home = mkdtempSync(join(tmpdir(), "jabbu-prompt-size-test-"));
		roots.push(home);
		writeSession(home, "discord/dm/1", "2026-12-05T01-00-00-000Z", [10, 0, 990]);
		writeSession(home, "discord/dm/2", "2026-12-05T02-00-00-000Z", [4, 600, 396]);
		writeSession(home, "discord/dm/3", "2026-12-05T03-00-00-000Z", [1, 999, 0]);
		writeSession(home, "monitor/m1", "2026-12-04T03-00-00-000Z", [1000, 0, 0]);
		writeSession(home, "discord/dm/old", "2026-11-01T03-00-00-000Z", [1000, 0, 0]);
		writeSession(home, "jabbu/lane/x", "2026-12-05T03-00-00-000Z", [1000, 0, 0]);

		const samples = readSessions(home, 7, NOW);
		expect(samples.map((s) => s.kind).sort()).toEqual(["Discord 대화", "Discord 대화", "Discord 대화", "모니터"]);
		const discord = samples.filter((s) => s.kind === "Discord 대화");
		expect(median(discord.map((s) => s.firstCallTokens))).toBe(1000);
		expect(discord.filter((s) => s.cacheRead)).toHaveLength(2);
		expect(discord[0]).toMatchObject({ pinnedBytes: 100, firstUserBytes: 40, customBytes: 60 });
		// Second call grew by 1200 - 1000 = 200 tokens over (50 + 50) bytes between the calls: 2 tokens per byte.
		expect(discord.find((s) => s.firstCallTokens === 1000)?.tokensPerByte).toBeGreaterThan(0);

		const table = sessionTable(samples, 7);
		const row = table.split("\n").find((l) => l.startsWith("| Discord 대화"));
		const cells = row?.split("|").map((c) => c.trim()) ?? [];
		expect(cells.slice(2, 8)).toEqual(["3", "1000", "1000", "1000", "2", "100"]);
		const measured = Number(cells[10]);
		expect(Number(cells[11])).toBe(1000 - measured);
		// The cache hit rate rides at the end: (0 + 600 + 999) of the 3 × 1000 first-call tokens.
		expect(cells[12]).toBe("53.3");
		expect(cacheHitRate(discord)).toEqual({ cacheReadTokens: 1599, totalTokens: 3000, percent: 53.3 });
		expect(cacheHitRate(samples)).toEqual({ cacheReadTokens: 1599, totalTokens: 4000, percent: 40 });
		expect(cacheHitRate([])).toEqual({ cacheReadTokens: 0, totalTokens: 0, percent: undefined });
	});

	test("an empty home reports zero sessions", () => {
		const home = mkdtempSync(join(tmpdir(), "jabbu-prompt-size-test-"));
		roots.push(home);
		expect(readSessions(home, 7, NOW)).toEqual([]);
		expect(sessionTable([], 7)).toContain("세션 0개");
	});

	test("a file named like a conversation and a name with a broken % escape are skipped: the table still comes out", () => {
		const home = mkdtempSync(join(tmpdir(), "jabbu-prompt-size-test-"));
		roots.push(home);
		writeSession(home, "discord/dm/1", "2026-12-05T01-00-00-000Z", [10, 0, 990]);
		writeFileSync(join(home, "sessions", encodeURIComponent("discord/dm/2")), "not a directory");
		// A directory whose name does not decode, holding a session that would count if it were read.
		const broken = join(home, "sessions", "discord%2Fdm%ZZ", "e1");
		mkdirSync(broken, { recursive: true });
		writeFileSync(join(broken, "2026-12-05T02-00-00-000Z_abc.jsonl"), `${assistant(1000, 0, 0, "a")}\n`);

		const samples = readSessions(home, 7, NOW);
		expect(samples).toHaveLength(1);
		const row = sessionTable(samples, 7)
			.split("\n")
			.find((l) => l.startsWith("| Discord 대화"));
		expect(row?.split("|")[2]?.trim()).toBe("1");
	});

	test("a session without a model call yields no sample and file names give start times", () => {
		expect(sampleOfRecords("모니터", [user("hi"), "not json"], 0)).toBeUndefined();
		expect(startOfFile("2026-12-06T13-38-23-686Z_x.jsonl")).toBe(Date.UTC(2026, 11, 6, 13, 38, 23, 686));
		expect(startOfFile("pinned-owner-docs.txt")).toBeUndefined();
	});
});

/** 지금 기준 `offsetMs` 시각을 세션 파일 이름 모양으로 만든다(`--home`은 실제 시각으로 거르므로 고정 날짜를 쓰지 않는다). */
const stampAt = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString().replace(/[:.]/g, "-");

describe("--min-cache-rate release gate", () => {
	const run = (home: string, min: string) =>
		Bun.spawnSync([process.execPath, "src/dev/prompt-size.ts", "--home", home, "--min-cache-rate", min], {
			cwd: join(import.meta.dir, ".."),
			env: { ...process.env },
			stdout: "pipe",
			stderr: "pipe",
		});

	/** 최근 두 세션: 첫 호출 2000 토큰 가운데 캐시 읽기 600 = 30.0%. */
	const twoRecentSessions = (): string => {
		const home = mkdtempSync(join(tmpdir(), "jabbu-prompt-size-test-"));
		roots.push(home);
		writeSession(home, "discord/dm/1", stampAt(-3_600_000), [4, 600, 396]);
		writeSession(home, "discord/dm/2", stampAt(-1_800_000), [10, 0, 990]);
		return home;
	};

	test("it passes at the floor and prints both numbers", () => {
		const ok = run(twoRecentSessions(), "30");
		expect(ok.exitCode, ok.stderr.toString()).toBe(0);
		const out = ok.stdout.toString();
		expect(out).toContain("캐시 히트율(%)");
		expect(out).toContain("[prompt-size] 캐시 읽기 600 / 첫 호출 2000 = 30% (하한 30%) 통과");
	});

	test("it fails below the floor", () => {
		const low = run(twoRecentSessions(), "30.1");
		expect(low.exitCode).toBe(1);
		expect(low.stdout.toString()).toContain("[prompt-size] 캐시 읽기 600 / 첫 호출 2000 = 30% (하한 30.1%) 실패");
	});

	test("a floor outside 0..100 is a usage error", () => {
		const home = twoRecentSessions();
		for (const bad of ["101", "-1", "abc"]) expect(run(home, bad).exitCode, bad).toBe(2);
	});

	test("a home with no sessions cannot pass the gate", () => {
		const home = mkdtempSync(join(tmpdir(), "jabbu-prompt-size-test-"));
		roots.push(home);
		const none = run(home, "0");
		expect(none.exitCode).toBe(1);
		expect(none.stdout.toString()).toContain("잴 세션 없음");
	});
});

describe("fixture host tool rows", () => {
	test("each conversation kind has a fixed-scope row, the jabbu sum has none of them", () => {
		const chunks = measureFixture();
		const tools = chunks.filter((c) => c.name.startsWith("호스트 도구 정의"));
		expect(tools.length).toBeGreaterThanOrEqual(3);
		expect(tools.every((c) => c.scope === "fixed" && c.bytes > 0)).toBe(true);
		const dm = tools.find((c) => c.name.endsWith("DM"))?.bytes ?? 0;
		const peer = tools.find((c) => c.name.endsWith("피어가 건드린 대화"))?.bytes ?? 0;
		expect(dm).toBeGreaterThan(peer);
	});
});

describe("omp probe split", () => {
	const appendix = `JABBU-FLOORS head\n${"body of the floors ".repeat(8)}end`;
	const system = (...parts: string[]): string => parts.join("\n");
	const empty: Probe = { system: system("omp base", appendix), tools: { bash: 100, read: 50 }, userBytes: 10 };
	const installed: Probe = {
		system: system("omp base", "skill list and rules", appendix),
		tools: { bash: 100, read: 50, ext_tool: 70 },
		userBytes: 10,
	};

	test("the appendix span is found whole or by its head", () => {
		expect(appendixSpan(empty.system, appendix)?.length).toBe(Buffer.byteLength(appendix));
		expect(appendixSpan(`ab ${appendix.slice(0, 100)}`, appendix)?.at).toBe(3);
		expect(appendixSpan("nothing", appendix)).toBeUndefined();
	});

	test("omp, install and jabbu shares add up to the install's request", () => {
		const rows = splitProbes(empty, installed, appendix, ["jabbu_dispatch"]);
		const bytes = (name: string): number => rows.find((r) => r.name.startsWith(name))?.bytes ?? -1;
		const jabbu = Buffer.byteLength(appendix);
		expect(bytes("시스템 프롬프트: jabbu")).toBe(jabbu);
		expect(bytes("시스템 프롬프트: omp")).toBe(Buffer.byteLength(empty.system) - jabbu);
		expect(bytes("시스템 프롬프트: omp") + bytes("시스템 프롬프트: 스킬") + bytes("시스템 프롬프트: jabbu")).toBe(
			Buffer.byteLength(installed.system),
		);
		expect(rows.find((r) => r.name.endsWith("ext_tool"))?.owner).toBe("설치본");
		expect(rows.find((r) => r.name.endsWith("bash"))?.owner).toBe("omp");
	});
});

const enabled = process.env.JABBU_E2E_OMP_MOCK === "1";
const omp = process.env.JABBU_OMP_EXECUTABLE ?? Bun.which("omp") ?? undefined;
if (!enabled)
	console.log("[skip] prompt-size omp probe: set JABBU_E2E_OMP_MOCK=1 to run against a real omp (no tokens)");
describe.skipIf(!enabled || omp === undefined)("omp probe against the scripted mock model", () => {
	test("an empty agent dir gives omp and jabbu system shares and omp's tool list", async () => {
		const rows = await measureOmp({ ompExecutable: omp ?? "omp" });
		expect(rows.find((r) => r.name.startsWith("시스템 프롬프트: jabbu"))?.bytes).toBeGreaterThan(0);
		expect(rows.find((r) => r.name.startsWith("시스템 프롬프트: omp"))?.bytes).toBeGreaterThan(0);
		expect(rows.some((r) => r.name.startsWith("도구 정의:") && r.owner === "omp")).toBe(true);
	}, 120_000);
});
