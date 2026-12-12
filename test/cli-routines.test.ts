import { afterEach, beforeEach, expect, test } from "bun:test";
import { commandHelp } from "../src/cli/help";
import { routineCommand } from "../src/cli/routines";
import { makeHome, type TestHome } from "./helpers/bot-home";

let home: TestHome;
beforeEach(() => {
	home = makeHome("jabbu-cli-routines-");
});
afterEach(() => home.remove());
/** `routineCommand`를 stdout/stderr 캡처와 함께 돌린다(끝나면 원래 writer 복구). */
async function run(args: string[], deps: Parameters<typeof routineCommand>[2] = {}) {
	const out: string[] = [];
	const err: string[] = [];
	const [realOut, realErr] = [process.stdout.write, process.stderr.write];
	process.stdout.write = ((chunk: unknown) => out.push(String(chunk)) > 0) as typeof process.stdout.write;
	process.stderr.write = ((chunk: unknown) => err.push(String(chunk)) > 0) as typeof process.stderr.write;
	try {
		return { code: await routineCommand(args, home.dir, deps), stdout: out.join(""), stderr: err.join("") };
	} finally {
		process.stdout.write = realOut;
		process.stderr.write = realErr;
	}
}
test("routine list: 설정이 없으면 세 루틴이 전부 off·implemented=no", async () => {
	const { code, stdout } = await run(["list"]);
	expect(code).toBe(0);
	const lines = stdout.trimEnd().split("\n");
	expect(lines.map((line) => line.split("\t")[0])).toEqual(["ownerDistill", "selfRetro", "memoryAudit"]);
	for (const line of lines) expect(line).toMatch(/\toff\tcron=[^\t]+\tnext=-\tlast=-\timplemented=no$/);
});
test("routine list --json: 파싱 가능하고 항목 3개", async () => {
	const { code, stdout } = await run(["list", "--json"]);
	expect(code).toBe(0);
	const parsed = JSON.parse(stdout) as { routines: unknown[] }; // 우리가 낸 출력: 형태는 아래 단언이 본다
	expect(parsed.routines).toHaveLength(3);
});
test("routine run: 데몬 요청 모양과 stdout", async () => {
	const calls: unknown[] = [];
	const call = async (request: unknown) => {
		calls.push(request);
		return { ok: true, text: "hello" };
	};
	const { code, stdout } = await run(["run", "ownerDistill"], { call });
	expect([code, stdout]).toEqual([0, "hello\n"]);
	expect(calls).toEqual([{ op: "routine_run", name: "ownerDistill" }]);
});
test("routine collect은 미내장 안내를 stderr로 내고 1, 모르는 이름은 2", async () => {
	const stage = await run(["collect", "selfRetro"]);
	expect([stage.code, stage.stdout]).toEqual([1, ""]);
	expect(stage.stderr).not.toBe("");
	expect((await run(["run", "nope"])).code).toBe(2);
});
test("routine --help는 usage:와 routine list를 담는다", () => {
	const help = commandHelp("routine", ["--help"]) ?? "";
	expect(help).toContain("usage:");
	expect(help).toContain("routine list");
});
