// 새 오너 스레드 자동 제목: 모델 출력 파서, 한 번짜리 호출의 argv·실패 처리, 이름 결정(폴백 포함). 스폰·sleep 없음.
import { describe, expect, test } from "bun:test";
import { purposeMemo } from "../src/core/mailbox-purpose";
import type { MailboxDeps } from "../src/core/mailbox-types";
import { threadPlace } from "../src/discord/thread-status";
import {
	openThreadName,
	parseThreadTitle,
	threadTitleFromConfig,
	threadTitleGenerator,
} from "../src/discord/thread-title";
import type { RunProcessResult } from "../src/omp/process-runner-types";

type Call = { cmd: string[]; opts: { timeoutMs?: number; stdoutCap?: number; env?: Record<string, string> } };

function fakeRun(result: Partial<RunProcessResult>, calls: Call[] = []) {
	return async (cmd: string[], opts: Call["opts"]): Promise<RunProcessResult> => {
		calls.push({ cmd, opts });
		return { code: 0, stdout: "", timedOut: false, ...result };
	};
}

describe("parseThreadTitle", () => {
	test("takes the tag body, folds newlines/control characters, strips wrapping quotes and a status word", () => {
		expect(parseThreadTitle("<title>배포 순서 정리</title>")).toBe("배포 순서 정리");
		expect(parseThreadTitle("<title>\n\t결제 배포\u0007 점검\n</title>")).toBe("결제 배포 점검");
		expect(parseThreadTitle('<title>"배포 점검"</title>')).toBe("배포 점검");
		expect(parseThreadTitle("<title>[working] 배포 점검</title>")).toBe("배포 점검");
		expect(parseThreadTitle("설명…\n<TITLE>대소문자</TITLE>")).toBe("대소문자");
	});

	test("undefined for no tag or an empty body", () => {
		expect(parseThreadTitle("제목을 못 지었습니다")).toBeUndefined();
		expect(parseThreadTitle("<title>   </title>")).toBeUndefined();
		expect(parseThreadTitle("<title>\n\n</title>")).toBeUndefined();
		expect(parseThreadTitle("<title>[working]</title>")).toBeUndefined();
	});

	test("cuts to the 60-character progress limit without a lone surrogate", () => {
		const line = parseThreadTitle(`<title>${"가".repeat(200)}</title>`);
		expect(line?.length).toBeLessThanOrEqual(60);
		const emoji = parseThreadTitle(`<title>${"😀".repeat(80)}</title>`);
		expect(emoji?.length).toBeLessThanOrEqual(60);
		expect(/[\uD800-\uDBFF]$/.test(emoji ?? "")).toBe(false);
	});
});

describe("openThreadName", () => {
	test("uses the generated title when there is one", async () => {
		expect(await openThreadName("배포 순서 정리해줘", async () => "자동 제목")).toBe("[working] 자동 제목");
	});

	test("falls back to the first line cut to 60 characters, or jabbu when that is empty", async () => {
		expect(await openThreadName("배포 순서 정리해줘", undefined)).toBe("[working] 배포 순서 정리해줘");
		expect(await openThreadName("  \n둘째 줄", async () => undefined)).toBe("[working] jabbu");
		expect(await openThreadName("   ", undefined)).toBe("[working] jabbu");
		const long = await openThreadName(`${"가".repeat(200)}\n둘째`, undefined);
		expect(long).toBe(`[working] ${"가".repeat(60)}`);
	});

	test("a rejecting generator falls back instead of breaking the thread", async () => {
		expect(
			await openThreadName("배포 점검", async () => {
				throw new Error("model down");
			}),
		).toBe("[working] 배포 점검");
	});
});

describe("threadTitleGenerator", () => {
	test("one omp -p call with the title flags and the prompt after --", async () => {
		const calls: Call[] = [];
		const generate = threadTitleGenerator({
			ompBin: "/opt/omp",
			run: fakeRun({ stdout: "<title>결제 배포 점검</title>" }, calls),
		});
		expect(await generate("배포 순서 정리해줘")).toBe("결제 배포 점검");
		expect(calls).toHaveLength(1);
		const cmd = calls[0]?.cmd ?? [];
		expect(cmd.slice(0, 7)).toEqual([
			"/opt/omp",
			"-p",
			"--no-session",
			"--no-title",
			"--no-tools",
			"--thinking=off",
			"--",
		]);
		expect(cmd.some((part) => part === "--model")).toBe(false);
		expect(cmd.at(-1)).toContain("배포 순서 정리해줘");
		expect(calls[0]?.opts.timeoutMs).toBe(5_000);
	});

	test("passes --model only when configured", async () => {
		const calls: Call[] = [];
		const generate = threadTitleGenerator({ ompBin: "omp", model: "x/y", timeoutMs: 1_200, run: fakeRun({}, calls) });
		await generate("배포 점검");
		const cmd = calls[0]?.cmd ?? [];
		expect(cmd.slice(6, 8)).toEqual(["--model", "x/y"]);
		expect(calls[0]?.opts.timeoutMs).toBe(1_200);
	});

	test("undefined on a nonzero exit, a timeout, a throwing runner or output without a tag", async () => {
		const base = { ompBin: "omp" };
		expect(await threadTitleGenerator({ ...base, run: fakeRun({ code: 1 }) })("배포 점검")).toBeUndefined();
		expect(await threadTitleGenerator({ ...base, run: fakeRun({ timedOut: true }) })("배포 점검")).toBeUndefined();
		expect(await threadTitleGenerator({ ...base, run: fakeRun({ stdout: "태그 없음" }) })("배포 점검")).toBeUndefined();
		const throwing = async (): Promise<RunProcessResult> => {
			throw new Error("spawn failed");
		};
		expect(await threadTitleGenerator({ ...base, run: throwing })("배포 점검")).toBeUndefined();
	});

	test("a low-signal message never spends a call", async () => {
		const calls: Call[] = [];
		const generate = threadTitleGenerator({ ompBin: "omp", run: fakeRun({}, calls) });
		expect(await generate("")).toBeUndefined();
		expect(await generate("응")).toBeUndefined();
		expect(await generate("  \n ")).toBeUndefined();
		expect(calls).toHaveLength(0);
	});
});

describe("threadTitleFromConfig", () => {
	const base = { ompExecutable: "/opt/omp" };

	test("absent or disabled builds no generator", () => {
		expect(threadTitleFromConfig(base)).toBeUndefined();
		expect(threadTitleFromConfig({ ...base, threadTitle: { enabled: false, timeoutMs: 5_000 } })).toBeUndefined();
	});

	test("enabled builds the one-shot generator", () => {
		expect(typeof threadTitleFromConfig({ ...base, threadTitle: { enabled: true, timeoutMs: 5_000 } })).toBe(
			"function",
		);
	});
});

describe("thread place across a status change", () => {
	test("the state word never reaches the place, so the purpose memo is not re-sent", () => {
		expect(threadPlace("[working] 자동 제목")).toBe("자동 제목");
		expect(threadPlace("[done] 자동 제목")).toBe("자동 제목");
		let place = "[working] 자동 제목";
		const deps = {
			conversationContext: () => ({ channelName: "배포", threadName: threadPlace(place) }),
		} as unknown as MailboxDeps;
		const memo = purposeMemo();
		expect(memo(deps, true)).not.toBeNull();
		place = "[done] 자동 제목";
		expect(memo(deps, false)).toBeNull();
	});
});

describe("openThreadName against the 100-code-point thread name limit", () => {
	test("a long generated title is cut safely, never past THREAD_NAME_MAX", async () => {
		const name = await openThreadName("배포 점검", async () => "가".repeat(200));
		expect(name).toBe(`[working] ${"가".repeat(90)}`);
		expect(name.length).toBeLessThanOrEqual(100);
		const emoji = await openThreadName("배포 점검", async () => "😀".repeat(120));
		expect(emoji.length).toBeLessThanOrEqual(100);
		expect(/[\uD800-\uDBFF]$/.test(emoji)).toBe(false);
	});
});
