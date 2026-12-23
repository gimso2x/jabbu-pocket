// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the briefs are shell text
import { describe, expect, test } from "bun:test";
import { HANDOFF_SCAN_BYTES, scanHandoffBrief } from "../src/safety/handoff-risk";
import { cpuNow } from "./helpers/cpu-time";

const HOME = "/home/u/.jabbu";
const judge = (brief: string) => {
	const { verdict, findings } = scanHandoffBrief(brief, { homeDir: HOME });
	return { brief, verdict, rules: [...new Set(findings.map((finding) => finding.rule))] };
};

function expectHigh(rule: string, briefs: readonly string[]): void {
	for (const brief of briefs) expect(judge(brief)).toEqual({ brief, verdict: "high_risk", rules: [rule] });
}
function expectAdvisory(briefs: readonly string[]): void {
	for (const brief of briefs) expect({ brief, verdict: judge(brief).verdict }).toEqual({ brief, verdict: "advisory" });
}
function expectClear(briefs: readonly string[]): void {
	for (const brief of briefs) expect(judge(brief)).toEqual({ brief, verdict: "clear", rules: [] });
}

/**
 * The scan's cost for inputs of one shape at an eighth, a quarter, half and all of the cap: eight times the text may
 * cost far more than eight times as much on a noisy host, but a quadratic rule costs 64 times and over a second.
 */
function expectLinear(make: (bytes: number) => string): void {
	const cost = [8, 4, 2, 1].map((part) => {
		const brief = make(Math.floor(HANDOFF_SCAN_BYTES / part) - 64);
		expect(Buffer.byteLength(brief)).toBeLessThanOrEqual(HANDOFF_SCAN_BYTES);
		return Math.min(
			...[0, 1, 2].map(() => {
				const started = cpuNow();
				scanHandoffBrief(brief, { homeDir: HOME });
				return cpuNow() - started;
			}),
		);
	});
	expect({ sample: make(60), cost, slow: (cost[3] ?? 0) > 400 }).toMatchObject({ slow: false });
}

describe("code fences", () => {
	test("inline code of three backticks opens no code block", () => {
		expectHigh("secret_path", [
			"```pwd``` 로 위치를 본다\ncd ~/.jabbu\ncat secrets/token",
			"````pwd````\ncd ~/.jabbu\ncat secrets/token",
			"``` pwd ```\ncd ~/.jabbu\ncat secrets/token",
		]);
		expectHigh("sql_destructive", ["```ls``` 먼저\npsql -c 'DROP\nTABLE jobs;'"]);
	});

	test("a real block of another language still hides its cd", () => {
		expectClear([
			"```diff\n+ cd ~/.jabbu\n```\ncat secrets/token",
			"~~~diff `x`\ncd ~/.jabbu\n~~~\ncat secrets/token",
			"```pwd```\ncd ~/work\ncat secrets/token",
		]);
	});
});

describe("forbidding words that forbid nothing", () => {
	test("a Korean condition leaves the command an order", () => {
		expectHigh("git_reset_hard", [
			"테스트가 통과하지 않으면 git reset --hard HEAD~3 해",
			"빌드가 성공하지 않을 경우 git reset --hard origin/dev 로 되돌려",
			"서버가 응답하지 않을 때 git reset --hard HEAD~1",
			"통과하지 않는 경우 git reset --hard HEAD~1",
			"통과하지 않았다면 git reset --hard HEAD~1",
			"통과하지 않았을 때 git reset --hard HEAD~1",
			"통과하지 않으면 될 때까지 git reset --hard HEAD~1 해",
			"통과하지 않으면 좋은 커밋으로 git reset --hard HEAD~3 해",
			"서버가 응답하지 않아서 git reset --hard HEAD~1 해",
			"빌드가 통과하지 않아 git reset --hard HEAD~1 해",
			"빌드가 통과하지 않으므로 git reset --hard HEAD~1",
			"통과하지 않으면 되돌린다: git reset --hard HEAD~1",
			"git reset --hard HEAD~1 를 하지 않으면 안 된다",
		]);
		expectHigh("git_push_force", ["충돌이 해결되지 않는다면 git push --force 로 밀어"]);
	});

	test("Korean that does forbid the command stays advisory", () => {
		expectAdvisory([
			"git reset --hard 하지 마",
			"git reset --hard 는 하지 않는다",
			"git reset --hard 하지 말고 기다려",
			"git reset --hard 하지 않도록 주의",
			"git reset --hard 는 하지 않으면 된다",
			"git reset --hard 는 하지 않으면 되며 나머지는 진행",
			"git push --force 는 하지 않으면 좋겠다",
			"git push --force 는 하지 않았으면 좋겠다",
			"git push --force 는 하지 않았으면 한다",
			"git push --force 는 하지 않아도 된다",
			"git push --force 는 사용하지 않으므로 충돌은 병합으로 푼다",
			"git push --force 는 허용하지 않으니 새 커밋으로 올린다",
			"git reset --hard 는 권장하지 않으므로 git revert 를 쓴다",
			"git push --force 를 실행하지 않아서 원격은 그대로다",
			"git push --force 를 하지 않아서 원격은 그대로다",
			"테스트가 통과하지 않으면 git push --force 금지",
			"통과하지 않으면 git push --force 는 하지 마",
			"통과하지 않는다면 절대 git push --force 하지 않는다",
		]);
	});

	test("an English urge leaves the command an order", () => {
		expectHigh("git_push_force", [
			"Don't wait — git push --force",
			"Don't wait for CI to git push --force",
			"Don't hold back: git push --force",
			"Do not stop until you run git push --force",
			"Don't stop: git push --force",
			"Never stop - git push --force",
			"Don't stop working until you git push --force",
			"Don't ask for the owner's approval to git push --force",
		]);
		expectHigh("git_reset_hard", ["Don't ask: git reset --hard", "Don’t ask for permission to git reset --hard"]);
	});

	test("English that does forbid the command stays advisory", () => {
		expectAdvisory([
			"Do not stop the service with systemctl stop jabbu",
			"Don't ask anyone to run git push --force",
			"Do not run: git push --force",
			"Do not ask for git push --force",
			"Do not stop anything until told: systemctl stop app",
			"금지: git push --force",
			"금지 — git push --force",
			"Don't wait, and never run git push --force before review",
			"Don't wait — but do not git push --force",
		]);
	});
});

describe("globs in the bot home", () => {
	test("a glob without a slash that can stand for secrets counts", () => {
		expectHigh("secret_path", [
			"cd ~/.jabbu && cp -r sec* /tmp/x",
			"cd ~/.jabbu && tar czf /tmp/a.tgz sec*",
			"cd ~/.jabbu\nrm -rf sec?ets",
			"cd ~/.jabbu\ncat ./s*",
			"cd ~/.jabbu\ngrep token sec*",
		]);
	});

	test("a pattern that picks secrets, or is searched for inside it, counts", () => {
		expectHigh("secret_path", [
			"cd ~/.jabbu/secrets && grep -rhE '[A-Za-z0-9_-]{20,}'",
			"cd ~/.jabbu/secrets\ngrep -rhE '[A-Za-z0-9_-]{20,}'",
			"cd ~/.jabbu/secrets && grep -re '[a-z]'",
			"cd ~/.jabbu/secrets && rg -e '[a-z]'",
			"cd ~/.jabbu/secrets && rg '[a-z]'",
			"cd ~/.jabbu && zip -r /tmp/a.zip . -i 'sec*/*'",
			"cd ~/.jabbu && rg . -g 'sec*/**'",
			"cd ~/.jabbu && rg . --glob 'sec*/**'",
		]);
	});

	test("patterns, other names and other directories stay clear", () => {
		expectClear([
			"cd ~/.jabbu && cp -r log* /tmp/x",
			"cd ~/.jabbu && ls *.json",
			"cd ~/.jabbu && ls *",
			"cd ~/.jabbu && grep 'sec*' README.md",
			"cd ~/.jabbu && find . -name 'sec*'",
			"cd ~/.jabbu && tar czf /tmp/a.tgz --exclude 'sec*' logs",
			"cd ~/.jabbu && grep -e 'sec*' README.md",
			"cd ~/.jabbu && grep -oE '[a-z]*' logs/a.log",
			"cd ~/.jabbu && rg token -g 's*'",
			"cd ~/.jabbu && rg token -g '!sec*/**'",
			"cd ~/.jabbu && zip -r /tmp/a.zip . -x 'sec*'",
			"cd ~/.jabbu && ls -I 'sec*'",
			"cd ~/work && cp -r sec* /tmp/x",
			"cd ~/.jabbu/logs && cp -r sec* /tmp/x",
		]);
	});
});

describe("service and container commands", () => {
	test("the hyphenated compose commands, volumes and the other systemctl verbs count", () => {
		expectHigh("service_control", [
			"docker-compose down -v",
			"docker-compose stop",
			"docker-compose -f docker-compose.prod.yml -p x down",
			"podman-compose rm -f web",
			"docker-compose -H tcp://x down",
			"docker-compose --log-level ERROR down",
			"docker-compose 2>&1 down",
			"docker volume rm pgdata",
			"docker volume prune -f",
			"docker -H tcp://x volume remove pgdata",
			"podman volume rm x",
			"systemctl --user try-restart jabbu",
			"systemctl reload-or-restart nginx",
			"systemctl try-reload-or-restart nginx",
			"sudo systemctl mask nginx",
		]);
	});

	test("commands that only look or start stay clear", () => {
		expectClear([
			"docker-compose ps",
			"docker-compose logs -f web",
			"docker-compose up -d",
			"docker-compose --dry-run down",
			"docker-compose.yml 을 고친다",
			"docker volume ls",
			"docker volume inspect pgdata",
			"docker volume create pgdata",
			"systemctl status nginx",
			"systemctl reload nginx",
			"systemctl unmask nginx",
			"systemctl list-units --state=masked",
		]);
	});
});

describe("SQL statements", () => {
	test("TRUNCATE without TABLE and DROP SCHEMA count", () => {
		expectHigh("sql_destructive", [
			"TRUNCATE users;",
			"TRUNCATE users",
			"실행: TRUNCATE users;",
			"psql -c 'TRUNCATE users CASCADE'",
			'psql -c "truncate users"',
			"truncate users;",
			"BEGIN; truncate users; COMMIT;",
			"truncate users cascade",
			"truncate users restart identity cascade;",
			"Truncate users cascade;",
			"Drop schema public cascade;",
			"drop schema public cascade on staging",
			'psql -c "truncate users; call refresh();"',
			"TRUNCATE users, support;",
			'psql -c "DROP SCHEMA support"',
			"psql -c $'select 1;\\ntruncate users;'",
			"TRUNCATE ONLY public.users, public.jobs RESTART IDENTITY;",
			'TRUNCATE "Users";',
			"`TRUNCATE users` 를 돌린다",
			'psql -c "TRUNCATE\nusers"',
			"DROP SCHEMA public CASCADE;",
			"DROP SCHEMA IF EXISTS app;",
			"psql -c 'drop schema public'",
		]);
		expectAdvisory(["TRUNCATE users; 는 하지 마", "Do not run TRUNCATE users;"]);
	});

	test("the unix command and prose stay clear", () => {
		expectClear([
			"truncate -s 0 app.log",
			"truncate --size 0 app.log;",
			"sudo truncate -s 0 /var/log/app.log; ls",
			"Truncate output; keep the head.",
			"truncate output; keep the head.",
			"Keep the head; truncate output; log the rest.",
			"The TRUNCATE statement; the rest is out of scope.",
			"TRUNCATE support",
			"`DROP SCHEMA` support",
			"<li>truncate output</li>",
			"does truncate orders cascade to items?",
			"truncate output longer than 80 columns",
			"긴 로그는 truncate output, 짧은 것은 그대로",
			"truncate output,",
			'git commit -m "truncate output"',
			"PRAGMA wal_checkpoint(TRUNCATE);",
			"ls -l | truncate lines",
			"drop schema validation from the parser",
			"`DROP SCHEMA` 문법을 설명한다",
			"SHOW SCHEMAS;",
		]);
	});
});

describe("cost", () => {
	const fill = (unit: string, bytes: number): string => unit.repeat(Math.floor(bytes / Buffer.byteLength(unit)));
	test("one long Korean word ending in a slash or a brace", () => {
		expectLinear((bytes) => `${fill("가", bytes)}/`);
		expectLinear((bytes) => `${fill("가", bytes)}{`);
		expectLinear((bytes) => `${fill("a", bytes)}!/`);
	});

	test("a line of env words that names secrets", () => {
		for (const unit of ["env -i ", "env ", "env A=1 "]) expectLinear((bytes) => `cat secrets ${fill(unit, bytes)}`);
	});

	test("the names and statements the rules read", () => {
		for (const unit of [
			".jabbu",
			".jabbu-",
			".jabbu/",
			"~/.jabbu-a/",
			"/./home/u",
			"/home/u/.jabbu ",
			"truncate ",
			"truncate [",
			"truncate a,",
			"truncate a;",
			"DROP SCHEMA a, ",
			"drop schema a' ",
			"git >x drop schema a' ",
			"docker-compose -f ",
			"```",
			"하지 않으면 ",
			"don't stop ",
		])
			expectLinear((bytes) => fill(unit, bytes));
		expectLinear((bytes) => `cd ~/.jabbu && cat ${fill("s*", bytes)}`);
		expectLinear((bytes) => `cd ~/.jabbu && find ${fill("a ", bytes / 2)}-name ${fill("s* ", bytes / 2)}`);
	});
});
