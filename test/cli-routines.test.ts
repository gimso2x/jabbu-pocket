import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { commandHelp } from "../src/cli/help";
import { routineCommand } from "../src/cli/routines";
import { makeHome, type TestHome } from "./helpers/bot-home";

const SLOT = Date.parse("2026-12-02T00:00:00Z"); // 09:00 KST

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
test("routine list: 설정이 없으면 세 루틴이 전부 off·implemented=yes", async () => {
	const { code, stdout } = await run(["list"]);
	expect(code).toBe(0);
	const lines = stdout.trimEnd().split("\n");
	expect(lines.map((line) => line.split("\t")[0])).toEqual(["ownerDistill", "selfRetro", "memoryAudit"]);
	const [owner, selfRetro, memory] = lines;
	expect(owner).toMatch(/\toff\tcron=[^\t]+\tnext=-\tlast=-\timplemented=yes$/);
	expect(selfRetro).toMatch(/\toff\tcron=[^\t]+\tnext=-\tlast=-\timplemented=yes$/);
	expect(memory).toMatch(/\toff\tcron=[^\t]+\tnext=-\tlast=-\timplemented=yes$/);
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
test("routine collect memoryAudit: 은행이 없으면 0과 소스 상태 missing, 모르는 이름은 2", async () => {
	const stage = await run(["collect", "memoryAudit", "--banks-root", join(home.dir, "banks")]);
	expect([stage.code, stage.stderr]).toEqual([0, ""]);
	expect(stage.stdout).toContain("## 소스 상태");
	expect(stage.stdout).toContain("- 은행: missing");
	expect((await run(["run", "nope"])).code).toBe(2);
});
test("routine collect selfRetro: 자료원이 없어도 0과 없음 줄을 stdout으로 낸다", async () => {
	const stage = await run(["collect", "selfRetro"], { now: () => SLOT });
	expect(stage.code).toBe(0);
	expect(stage.stdout).toContain("## 로그");
	expect(stage.stdout).toContain("logs/jabbu.log 없음");
	expect(stage.stderr).toBe("");
});
test("routine check selfRetro: 회고 파일이 없으면 1과 SELF_PROBLEM을 stderr로 낸다", async () => {
	const stage = await run(["check", "selfRetro"], { now: () => SLOT });
	expect([stage.code, stage.stdout]).toEqual([1, ""]);
	expect(stage.stderr).toContain("SELF_PROBLEM missing_reflection");
});
test("routine collect ownerDistill: 장부가 없으면 1과 jabbu.db 없음을 stderr로 낸다", async () => {
	const stage = await run(["collect", "ownerDistill"], { now: () => SLOT });
	expect([stage.code, stage.stdout]).toEqual([1, ""]);
	expect(stage.stderr).toContain("jabbu.db 없음");
});
test("routine corrections validate: 빈 장부는 0과 장부 정상을 stdout으로 낸다", async () => {
	const { code, stdout } = await run(["corrections", "validate"]);
	expect(code).toBe(0);
	expect(stdout).toContain("장부 정상");
});
test("routine corrections rule-add는 rules.tsv에 한 줄을 더하고 같은 id는 중복으로 거절한다", async () => {
	const args = ["corrections", "rule-add", "--id", "r-tone-short", "--text", "답은 짧게", "--source", "owner.md"];
	const first = await run(args);
	expect(first.code).toBe(0);
	const rules = readFileSync(join(home.dir, "workspace", "corrections", "rules.tsv"), "utf8");
	expect(rules.split("\n")).toContain("r-tone-short\t답은 짧게\towner.md");
	const second = await run(args);
	expect([second.code, second.stdout]).toEqual([1, ""]);
	expect(second.stderr).toContain("중복");
});
test("routine corrections report --json: 기록이 없으면 days·min만 되돌리고 rules는 빈다", async () => {
	await run(["corrections", "rule-add", "--id", "r-tone-short", "--text", "답은 짧게", "--source", "owner.md"]);
	const { code, stdout } = await run(["corrections", "report", "--days", "14", "--min", "1", "--json"]);
	expect(code).toBe(0);
	expect(JSON.parse(stdout)).toEqual({ days: 14, min: 1, rules: [] });
});
test("routine --help는 usage:와 routine list를 담는다", () => {
	const help = commandHelp("routine", ["--help"]) ?? "";
	expect(help).toContain("usage:");
	expect(help).toContain("routine list");
});
