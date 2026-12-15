import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CouncilCallResult, CouncilContext } from "../src/dispatch/council";
import { readReferencedFiles, runNoToolCall } from "../src/dispatch/council-notool";
import { trackedRealTempDir } from "./helpers/tracked-temp-dir";

const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function layout() {
	const root = trackedRealTempDir(dirs, "council-nt-aj-");
	const secretsDir = join(root, "bot", "secrets");
	const homeDir = join(root, "home");
	mkdirSync(secretsDir, { recursive: true });
	mkdirSync(join(homeDir, ".kube"), { recursive: true });
	mkdirSync(join(homeDir, ".omp", "agent"), { recursive: true });
	const kube = join(homeDir, ".kube", "config");
	const omp = join(homeDir, ".omp", "agent", "auth.json");
	const safe = join(root, "safe.md");
	const diffFile = join(root, "diff-leak.md");
	writeFileSync(kube, "KUBE-SECRET");
	writeFileSync(omp, "OMP-AUTH");
	writeFileSync(safe, "SAFE-CONTENT");
	writeFileSync(diffFile, "DIFF-PATH-CONTENT");
	return { root, secretsDir, homeDir, kube, omp, safe, diffFile };
}

function context(text: string): CouncilContext {
	return { text, files: {}, lane: "L-1", diffIncluded: true };
}

describe("council no-tool material reads", () => {
	test("readReferencedFiles skips protected home dirs of the given homeDir", () => {
		const l = layout();
		const out = readReferencedFiles(`질문 ${l.safe} ${l.kube} ${l.omp}`, l.secretsDir, {}, l.homeDir);
		const joined = out.map((m) => m.content).join("\n");
		expect(joined).toContain("SAFE-CONTENT");
		expect(joined).not.toContain("KUBE-SECRET");
		expect(joined).not.toContain("OMP-AUTH");
		expect(out.map((m) => m.label)).not.toContain(l.kube);
		expect(out.map((m) => m.label)).not.toContain(l.omp);
	});

	for (const withContext of [true, false]) {
		test(`runNoToolCall strips the lane snapshot section before reading files (context ${withContext ? "given" : "absent"})`, async () => {
			const l = layout();
			const task = `질문 ${l.safe} 를 봐\n\n## 참고 자료 (레인 변경 스냅샷, 읽기 전용)\n${l.diffFile} 내용`;
			const prompts: string[] = [];
			const result = await runNoToolCall({
				stage: "answer",
				task,
				timeoutMs: 5000,
				secretsDir: l.secretsDir,
				homeDir: l.homeDir,
				...(withContext ? { context: context(l.diffFile) } : {}),
				runOnce: async (prompt): Promise<CouncilCallResult> => {
					prompts.push(prompt);
					return { ok: true, output: "ok" };
				},
			});
			expect(result.ok).toBe(true);
			const all = prompts.join("\n");
			expect(all).toContain("SAFE-CONTENT");
			expect(all).not.toContain("DIFF-PATH-CONTENT");
			expect(all).not.toContain(`### 파일: ${l.diffFile}`);
		});
	}
});
