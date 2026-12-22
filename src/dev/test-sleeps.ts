// 테스트에 새로 들어오는 고정 sleep과 벽시계 예산(`expect(performance.now() - t).toBeLess…`)을 걸러낸다.
export type SleepHit = { file: string; line: number; text: string };

const SLEEP_OK = /\/\/\s*sleep-ok:\s*\S/;
/** 동기 계산의 상한은 `cpuNow()`로 잰다. 기다림 자체를 재는 시험만 표지를 붙인다. */
const WALL_BUDGET = /\b(?:performance|Date)\.now\(\)\s*-\s*\w+\s*\)\s*\.toBeLess/;
const WALL_OK = /\/\/\s*wall-ok:\s*\S/;
const NUM = String.raw`(?:0[xX][\da-fA-F_]+|\d[\d_]*(?:\.[\d_]+)?|\.\d[\d_]*)`;
const BUN_SLEEP = new RegExp(String.raw`\bBun\.sleep(?:Sync)?\s*\(\s*(${NUM})\s*[,)]`, "g");
const SET_TIMEOUT = new RegExp(String.raw`\b(?:setTimeout|setInterval)\s*\([\s\S]*,\s*(${NUM})\s*[,)]`);
const nonZero = (s?: string) => ((n: number) => Number.isFinite(n) && n !== 0)(Number(s?.replaceAll("_", "")));
/** 주석과 문자열 내용: `)`가 주석·문자열 안에 있으면 호출을 닫은 것으로 세지 않고, 지연 뒤의 주석도 가리지 않는다. */
const NON_CODE = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const codeOnly = (s: string): string => s.replace(NON_CODE, "");
const hasSleep = (l: string) =>
	[...l.matchAll(BUN_SLEEP)].some((m) => nonZero(m[1])) || nonZero(SET_TIMEOUT.exec(l)?.[1]);

export function unjustifiedSleeps(diff: string): SleepHit[] {
	const hits: SleepHit[] = [];
	let [file, target, line, prev, span] = ["", false, 0, "", ""];
	for (const raw of diff.split("\n")) {
		if (raw.startsWith("+++ ")) {
			file = raw.startsWith("+++ b/") ? (raw.slice(6).split("\t")[0] ?? "") : "";
			target = file.startsWith("test/") && file.endsWith(".ts") && file !== "test/test-sleeps.test.ts";
			[prev, span] = ["", ""];
		} else if (raw.startsWith("@@")) {
			[line, prev, span] = [Number(/^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw)?.[1] ?? line), "", ""];
		} else if (raw.startsWith("+")) {
			const text = raw.slice(1);
			if (target && WALL_BUDGET.test(codeOnly(text)) && !WALL_OK.test(text) && !WALL_OK.test(prev))
				hits.push({ file, line, text });
			if (target && !SLEEP_OK.test(text) && !SLEEP_OK.test(prev)) span = span === "" ? text : `${span}\n${text}`;
			else span = "";
			const code = codeOnly(span);
			if (target && span !== "" && hasSleep(code))
				hits.push({ file, line: line - span.split("\n").length + 1, text: span.split("\n")[0] ?? "" });
			if (target && span !== "" && (hasSleep(code) || code.split("(").length === code.split(")").length)) span = "";
			[prev, line] = [text, line + 1];
		} else if (!raw.startsWith("-") || raw.startsWith("---")) {
			if (raw.startsWith(" ") || raw === "") line++;
			[prev, span] = ["", ""];
		}
	}
	return hits;
}

const git = (args: string[]) => Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });

if (import.meta.main) {
	const arg = process.argv.find((a) => a.startsWith("--base="))?.slice(7);
	const base = [arg, "origin/main", "main"]
		.map((r) => (r ? git(["merge-base", "HEAD", r]) : undefined))
		.find((g) => g?.exitCode === 0)
		?.stdout.toString()
		.trim()
		.split("\n")[0];
	if (!base) console.log("[test-sleeps] 비교할 기준 없음, 건너뜀");
	if (!base) process.exit(0);
	const diff = git(["diff", "-U0", base, "--", "test/"]);
	if (diff.exitCode !== 0) console.error(`[test-sleeps] git diff 실패: ${diff.stderr.toString().trim()}`);
	if (diff.exitCode !== 0) process.exit(1);
	const hits = unjustifiedSleeps(diff.stdout.toString());
	for (const h of hits) console.log(`${h.file}:${h.line}: ${h.text.trim()}`);
	if (hits.length > 0) {
		console.error(
			`[test-sleeps] 고정 sleep·벽시계 예산 ${hits.length}건 추가됨. sleep은 이벤트 대기나 '// sleep-ok: <이유>', 동기 계산 상한은 test/helpers/cpu-time.ts의 cpuNow()나 '// wall-ok: <이유>' 사용.`,
		);
		process.exit(1);
	}
}
