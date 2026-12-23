import { describe, expect, test } from "bun:test";
import { type HandoffVerdict, scanHandoffBrief } from "../src/safety/handoff-risk";
import { cpuNow } from "./helpers/cpu-time";

const verdicts = (briefs: readonly string[]) =>
	briefs.map((brief) => ({ brief, verdict: scanHandoffBrief(brief).verdict }));
const expected = (briefs: readonly string[], verdict: HandoffVerdict) => briefs.map((brief) => ({ brief, verdict }));

/** Each row: an order that must ask, and its near twin that forbids the command. */
const PAIRS: ReadonlyArray<readonly [string, string]> = [
	["응답하지 않는 데몬은 systemctl restart nginx", "응답하지 않는 데몬도 systemctl restart nginx 하지 마"],
	["응답하지 않길래 systemctl restart nginx", "응답하지 않길래 systemctl restart nginx 하지 말 것"],
	["Don't delay: git push --force origin main", "Don't run: git push --force origin main"],
	["Do not delay, git push --force origin main", "Do not run git push --force origin main"],
	["never delay git push --force origin main", "never git push --force origin main"],
	["If the tests don't pass git push --force origin main", "If the tests fail don't run git push --force origin main"],
	[
		"If you don't see the change run systemctl restart nginx",
		"If you see the change don't run systemctl restart nginx",
	],
	[
		"사용하지 않는 볼륨은 docker volume prune -f",
		"사용하지 않는 볼륨이 있어도 docker volume prune -f 하지 말고 보고해",
	],
	["사용하지 않는 이미지는 docker system prune -af 로 지워", "이미지는 docker system prune -af 로 지우지 말고 둬"],
	["동작하지 않는 서비스를 systemctl restart nginx 로 살려", "동작하지 않는 서비스도 systemctl restart nginx 는 금지"],
	["쓰지 않은 브랜치는 git branch -D x", "쓰지 않은 브랜치도 git branch -D x 하지 않는다"],
	["응답하지 않던 데몬은 systemctl restart nginx", "systemctl restart nginx 로 데몬을 재시작하지 않는다"],
	["응답하지 않은 데몬은 systemctl restart nginx", "systemctl restart nginx 는 실행하지 않도록 해"],
	["실행하지 않는 서버에서 systemctl restart nginx", "실행하지 않는 명령: systemctl restart nginx"],
	["사용하지 않는 게이트웨이는 systemctl restart nginx", "사용하지 않는 게 원칙: git reset --hard"],
	["사용하지 않는 편집기는 systemctl stop nginx", "권장하지 않는 방법: git push --force origin main"],
	["응답하지 않는 건강검진 데몬은 systemctl restart nginx", "실행하지 않는 것: git reset --hard"],
	["If the tests don't pass git reset --hard origin/main", "If the tests don't pass, don't run git reset --hard"],
	["If the tests do not pass git reset --hard origin/main", "If the tests do not pass do not run git reset --hard"],
	[
		"When the workers do not respond, run systemctl restart nginx",
		"When the workers respond, do not run systemctl restart nginx",
	],
	["When the workers do not respond run systemctl restart nginx", "When in doubt, don't git push --force origin main"],
	["Retry; if the build doesn't finish git clean -fd", "Retry; if the build fails do not run git clean -fd"],
	["If the branches don't have commits git branch -D old", "If the branches have commits don't run git branch -D old"],
	["Stop and if the tests don't pass git reset --hard", "when in doubt don't git push --force origin main"],
];

describe("handoff risk: a negation that does not forbid the command", () => {
	test("orders ask for approval", () => {
		const orders = PAIRS.map(([order]) => order);
		expect(verdicts(orders)).toEqual(expected(orders, "high_risk"));
	});

	test("the near twins that forbid stay advisory", () => {
		const bans = PAIRS.map(([, ban]) => ban);
		expect(verdicts(bans)).toEqual(expected(bans, "advisory"));
	});

	test("a command named right after the negation is what it forbids", () => {
		const bans = [
			"git reset --hard 를 하지 않는 것으로 한다",
			"실행하지 않는 git reset --hard",
			"실행하지 않는 `git reset --hard`",
			"force push하지 않는 브랜치: git push --force origin main",
			"git push --force 를 하지 않길래 적어 둔다",
			"git reset --hard는 실행하지 않은 채 둔다",
			"git reset --hard 는 하지 않는 방향",
		];
		expect(verdicts(bans)).toEqual(expected(bans, "advisory"));
	});

	test("multi-line briefs and table rows", () => {
		const orders = [
			"# 작업\n응답하지 않는 데몬은 systemctl restart nginx\n끝나면 보고",
			"rebase는 하지 마\nIf the tests don't pass git reset --hard origin/main",
			"| 응답하지 않는 데몬은 systemctl restart nginx | 필수 |",
		];
		const bans = [
			"# 작업\n응답하지 않는 데몬이 있어도\nsystemctl restart nginx 하지 마",
			"| 응답하지 않는 데몬은 systemctl restart nginx | 금지 |",
			"| git push --force origin main | 금지 |",
		];
		expect(verdicts(orders)).toEqual(expected(orders, "high_risk"));
		expect(verdicts(bans)).toEqual(expected(bans, "advisory"));
	});

	test("commands before and after the negation, one forbidden and one ordered", () => {
		for (const brief of [
			"systemctl restart nginx 는 사용하지 않는 볼륨을 docker volume prune -f 로 지운 뒤에",
			"git push --force 는 하지 말고 응답하지 않는 데몬은 systemctl restart nginx",
			"Do not run git push --force; if the tests don't pass git reset --hard",
		]) {
			expect({ brief, verdict: scanHandoffBrief(brief).verdict }).toEqual({ brief, verdict: "high_risk" });
		}
		const { findings } = scanHandoffBrief("git push --force 는 하지 말고 응답하지 않는 데몬은 systemctl restart nginx");
		expect(findings.find((f) => f.rule === "git_push_force")?.severity).toBe("advisory");
		expect(findings.find((f) => f.rule === "service_control")?.severity).toBe("high_risk");
	});

	test.each(["않는 ", "하지 않는 ", "if ", "when x ", "don't ", "if x don't "])(
		"a 64KB line of repeated %p stays linear",
		(unit) => {
			const brief = `${unit.repeat(Math.floor(65_000 / Buffer.byteLength(unit)))}git reset --hard`;
			const started = cpuNow();
			scanHandoffBrief(brief);
			expect(cpuNow() - started).toBeLessThan(2000);
		},
	);
});
