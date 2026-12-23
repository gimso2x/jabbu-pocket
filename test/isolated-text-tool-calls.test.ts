// 격리 실행(레인 리뷰·협의·진단)의 omp가 인용문 속 도구 호출을 실행하지 않는지: 마지막으로 넘어간 `--config` 내용으로 본다.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonContext } from "../src/daemon/daemon-context";
import { createCouncilService } from "../src/daemon/daemon-council";
import { RepairService } from "../src/dispatch/repair";
import { ISOLATION_OVERLAY_YAML, REVIEW_OVERLAY_YAML } from "../src/lanes/review";
import type { ProcessRunner } from "../src/omp/process-runner-types";

/** 실행마다 넘어온 `--config` 경로와 그때의 내용을 적고, `omp --mode json`과 글 출력 양쪽에 맞는 답을 준다. */
function configRecorder(stdout: string) {
	const seen: Array<{ paths: string[]; settings: unknown[] }> = [];
	const run: ProcessRunner = async (cmd) => {
		const paths = cmd.flatMap((arg, i) => (cmd[i - 1] === "--config" ? [arg] : []));
		seen.push({ paths, settings: paths.map((path) => Bun.YAML.parse(readFileSync(path, "utf8"))) });
		return { code: 0, stdout, timedOut: false };
	};
	return { run, seen };
}

const TEXT_TOOL_CALLS_OFF = { tools: { textToolCalls: false } };

describe("격리 실행의 텍스트 도구 호출 끄기", () => {
	test("격리·리뷰 오버레이가 tools.textToolCalls를 끈다", () => {
		expect(Bun.YAML.parse(ISOLATION_OVERLAY_YAML)).toMatchObject(TEXT_TOOL_CALLS_OFF);
		expect(Bun.YAML.parse(REVIEW_OVERLAY_YAML)).toMatchObject({
			...TEXT_TOOL_CALLS_OFF,
			retry: { modelFallback: false },
		});
	});

	test("협의 호출마다 끈 설정이 넘어가고 임시 파일은 남지 않는다", async () => {
		const home = mkdtempSync(join(tmpdir(), "jabbu-council-iso-"));
		try {
			const { run, seen } = configRecorder(
				JSON.stringify({
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: "answer" }] },
				}),
			);
			const ctx = {
				options: { config: { homeDir: home, timezone: "UTC", council: { models: ["p/a", "p/b"] } } },
				clock: { now: () => 1_000 },
				frozen: () => undefined,
				store: {
					getLaneByOrigin: () => undefined,
					getLaneByThread: () => undefined,
					addDailyUsage: () => {},
					dailyCost: () => 0,
					recordAnswer: () => {},
				},
				log: { info: () => {}, warn: () => {} },
			} as unknown as DaemonContext;
			const service = createCouncilService(ctx, run);
			await service.request("o", "t", "Q?");
			await service.idle();
			// 답 2 + 비판 2 + 종합 1
			expect(seen).toHaveLength(5);
			for (const { paths, settings } of seen) {
				expect(settings).toEqual([expect.objectContaining(TEXT_TOOL_CALLS_OFF)]);
				expect(paths.filter((path) => existsSync(path))).toEqual([]);
			}
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("격리 진단에도 끈 설정이 넘어가고 임시 파일은 남지 않는다", async () => {
		const home = mkdtempSync(join(tmpdir(), "jabbu-repair-iso-"));
		try {
			const { run, seen } = configRecorder("HEALTHY\n관찰: 대기 상태다.");
			const posts: string[] = [];
			const service = new RepairService({
				homeDir: home,
				ompBin: "omp-test",
				systemPromptAppendix: "floors",
				statusText: () => "STATUS",
				post: ({ text }) => void posts.push(text),
				inheritedEnv: {},
				run,
				now: () => 1_000,
				log: { info: () => {}, warn: () => {} },
			});
			await service.request("o", "t", "", "op");
			await service.idle();
			expect(posts.join("\n")).toContain("HEALTHY");
			expect(seen).toHaveLength(1);
			expect(seen[0]?.settings).toEqual([expect.objectContaining(TEXT_TOOL_CALLS_OFF)]);
			expect((seen[0]?.paths ?? []).filter((path) => existsSync(path))).toEqual([]);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
