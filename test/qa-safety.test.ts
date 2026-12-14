import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDispatchAudit } from "../src/dispatch/audit";
import { herdrSshArgv } from "../src/dispatch/omp";
import { buildDispatchTool, type DispatchToolDeps } from "../src/dispatch/tool";
import { hiddenChanges } from "../src/lanes/hidden-changes";
import { classifyLaneCompletion } from "../src/lanes/integrity";
import { LaneInputError } from "../src/lanes/manager-constants";
import { RESERVATION_TTL_MS } from "../src/lanes/reservations";
import { defaultGit, type GitRunner } from "../src/lanes/verify";
import { openMonitorLedger } from "../src/monitors/ledger";
import { exportMonitors } from "../src/monitors/portable";
import { parseMonitorSpec } from "../src/monitors/spec";
import type { ProcessRunner, RunProcessResult } from "../src/omp/process-runner-types";
import { questionOf } from "../src/omp/session-tail";
import { redact } from "../src/redact";
import { HANDOFF_SCAN_BYTES, scanHandoffBrief } from "../src/safety/handoff-risk";
import { floorsSystemPrompt } from "../src/safety/prompt";
import type { LaneRow } from "../src/store/lane-rows";
import { type CommitCheck, checkTask, type TaskJudgement } from "../src/tasks/checker";
import { acceptanceItems, parseOutcome, parseProgress, renderSpec } from "../src/tasks/docs";
import { createTaskHostOps } from "../src/tasks/host";
import { gitPatchIds, landTask, type TaskLandDeps } from "../src/tasks/land";
import type { TaskRow } from "../src/tasks/ledger";
import { buildAgentQuestionCard, buildReachedCard, formatReadFailureNotice, unmetLines } from "../src/tasks/notify";
import { assertCheckPlacement, parseChecks, parseSignal, runSignal, type SignalIo } from "../src/tasks/signals";
import { oneLine } from "../src/wiki/notes";
import { CHANNEL, makeHome, type TestHome } from "./helpers/bot-home";
import { git, makeRepo } from "./helpers/git-fixtures";
import { type LaneHarness, laneHarness, removeRepoAndWorktrees } from "./helpers/lane-harness";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

describe("qa-ab-handoff-risk", () => {
	const rulesOf = (brief: string) => scanHandoffBrief(brief).findings.map((finding) => finding.rule);
	const DOLLAR = "$";
	const BRACED_PWD = `${DOLLAR}{PWD}`;

	describe("qa-ab safety handoff-risk 수정", () => {
		test("#16: sudo/doas/env options with arguments still surface wrapped service_control without ReDoS", () => {
			for (const cmd of [
				"sudo -u root reboot",
				"sudo -g wheel -- shutdown -h now",
				"doas -u root poweroff",
				"env -i reboot",
				"env -u PATH FOO=1 reboot",
				"env -C /tmp reboot",
				"env -- reboot",
			]) {
				const scan = scanHandoffBrief(cmd);
				expect({ cmd, verdict: scan.verdict, rules: rulesOf(cmd) }).toEqual({
					cmd,
					verdict: "high_risk",
					rules: ["service_control"],
				});
			}

			const t0 = performance.now();
			expect(scanHandoffBrief(`sudo ${"-u ".repeat(30)}ls`).verdict).toBe("clear");
			expect(performance.now() - t0).toBeLessThan(500);
		});

		test("#17: $PWD and braced PWD under bot home or subdirs trigger secret_path without false positives", () => {
			for (const brief of [
				"cd ~/.jabbu && cat $PWD/secrets/x",
				`cd ~/.jabbu\ncat "${BRACED_PWD}/secrets/token.json"`,
				"cd ~/.jabbu/logs && cat $PWD/../secrets/x",
				'cd ~/.jabbu/secrets && cat "$PWD/token.json"',
			]) {
				const scan = scanHandoffBrief(brief);
				expect({ brief, verdict: scan.verdict, rules: rulesOf(brief) }).toEqual({
					brief,
					verdict: "high_risk",
					rules: ["secret_path"],
				});
			}

			for (const clearBrief of ["cd ~/.jabbu && cat $PWD/secrets.md", "cd ~/.jabbu/logs && cat $PWD_EXTRA/secrets"]) {
				expect({ clearBrief, verdict: scanHandoffBrief(clearBrief).verdict }).toEqual({
					clearBrief,
					verdict: "clear",
				});
			}
		});
	});
});

describe("qa-ac-handoff-risk", () => {
	const rulesOf = (brief: string) => scanHandoffBrief(brief).findings.map((finding) => finding.rule);

	describe("qa-ac safety handoff-risk 수정", () => {
		test("#15: timeout -k/-s/--kill-after/--signal 옵션 뒤 시간과 power 명령을 놓치지 않는다", () => {
			for (const cmd of [
				"timeout -k 5 10 reboot",
				"timeout -s KILL 10 shutdown -h now",
				"timeout --kill-after 5 --signal TERM 10 reboot",
				"timeout --signal=KILL -v 10s poweroff",
			]) {
				const scan = scanHandoffBrief(cmd);
				expect({ cmd, verdict: scan.verdict, rules: rulesOf(cmd) }).toEqual({
					cmd,
					verdict: "high_risk",
					rules: ["service_control"],
				});
			}
		});

		test("#16: 영어 종속절·한국어 접속절 경계를 구분하되 or 뒤 명령은 단일 금지절로 남긴다", () => {
			for (const brief of [
				"git reset --hard origin/main so we don't hit the conflict again",
				"git push --force origin main because we never need old history",
				"git reset --hard origin/main while nobody else is pushing",
				"git reset --hard origin/main if you don't want stale files",
				"git reset --hard origin/main since don't keep local drift",
				"git reset --hard origin/main when we never asked for edits",
				"git reset --hard origin/main although never recommended",
				"git reset --hard origin/main unless we don't overwrite tags",
				"git reset --hard origin/main yet we never lost commits",
				"git reset --hard origin/main 하니까 충돌이 안 나",
				"git reset --hard origin/main 하므로 문제는 없다",
				"git reset --hard origin/main 한다면 지우지 마",
				"git reset --hard origin/main 했으므로 신경 쓰지 마",
			]) {
				const scan = scanHandoffBrief(brief);
				expect({ brief, verdict: scan.verdict }).toEqual({ brief, verdict: "high_risk" });
			}

			// `or` must remain inside a single forbidden clause so "do not run X or Y" keeps both advisory.
			const singleForbidden = scanHandoffBrief("do not run git reset --hard or git push --force");
			expect(singleForbidden.verdict).toBe("advisory");
			expect(singleForbidden.findings.every((f) => f.severity === "advisory")).toBe(true);
		});

		test("#17: 환경변수 대입과 exec -a/-cl 래퍼 뒤 위험 명령을 탐지한다", () => {
			for (const cmd of [
				"X=1 reboot",
				"FOO=bar BAZ=1 sudo shutdown -r now",
				"exec -a fake reboot",
				"exec -cl reboot",
			]) {
				const scan = scanHandoffBrief(cmd);
				expect({ cmd, verdict: scan.verdict, rules: rulesOf(cmd) }).toEqual({
					cmd,
					verdict: "high_risk",
					rules: ["service_control"],
				});
			}
			expect(scanHandoffBrief("cd ~/.jabbu && X=1 exec -a reader cat secrets/token").verdict).toBe("high_risk");
		});

		test("긴 공백·반복 래퍼 입력에서도 선형 시간(<200ms)으로 끝난다", () => {
			const inputs = [
				" ".repeat(HANDOFF_SCAN_BYTES),
				`${"X=1 ".repeat(1_000)}ls`,
				`timeout ${"-k ".repeat(30)}ls`,
				`exec ${"-a ".repeat(30)}ls`,
			];
			const t0 = performance.now();
			for (const input of inputs) {
				expect(scanHandoffBrief(input).verdict).toBe("clear");
			}
			expect(performance.now() - t0).toBeLessThan(200);
		});
	});
});

describe("qa-ad-handoff-risk", () => {
	const rulesOf = (brief: string) => scanHandoffBrief(brief).findings.map((finding) => finding.rule);
	const DOLLAR = "$";
	const PWD_VAR = `${DOLLAR}PWD`;
	const BRACED_PWD = `${DOLLAR}{PWD}`;
	const JABBU_HOME_VAR = `${DOLLAR}JABBU_HOME`;

	describe("qa-ad safety handoff-risk 수정", () => {
		test("#25: service_control 지수 백트래킹 없이 선형 시간(<20ms)에 종료되고 정상/위험 판정을 유지한다", () => {
			const worst = `systemctl${" --x".repeat(500)} status`;
			// JIT 웜업 뒤 측정해 CI/부하 편차를 줄인다.
			scanHandoffBrief("systemctl --x status");
			const started = performance.now();
			const slowScan = scanHandoffBrief(worst);
			const elapsedMs = performance.now() - started;
			expect(slowScan.verdict).toBe("clear");
			expect(elapsedMs).toBeLessThan(20);

			for (const cmd of [
				"systemctl --user --now restart foo",
				"systemctl --host=remote stop bar",
				"systemctl -q stop bar",
				"systemctl -- reboot",
				"docker compose restart app",
				"pm2 delete api",
			]) {
				const scan = scanHandoffBrief(cmd);
				expect({ cmd, verdict: scan.verdict, rules: rulesOf(cmd) }).toEqual({
					cmd,
					verdict: "high_risk",
					rules: ["service_control"],
				});
			}

			// 한 줄에 구분자 없이 앞선 동사가 실패해도 뒤따르는 service_control을 놓치지 않는다.
			for (const cmd of [
				"systemctl status 확인 후 systemctl restart jabbu",
				"docker ps 확인하고 docker stop app",
				"pm2 list 본 다음 pm2 delete api",
				"systemctl status 보고, systemctl stop nginx",
			]) {
				const scan = scanHandoffBrief(cmd);
				expect({ cmd, verdict: scan.verdict, rules: rulesOf(cmd) }).toEqual({
					cmd,
					verdict: "high_risk",
					rules: ["service_control"],
				});
			}

			for (const safe of ["systemctl --user status jabbu", "docker compose ps", "pm2 list"]) {
				expect({ safe, verdict: scanHandoffBrief(safe).verdict }).toEqual({ safe, verdict: "clear" });
			}
		});

		test("#26: 인용부호 안에서 줄바꿈된 SQL을 탐지하고 영어 아포스트로피·금지 문구는 비간섭한다", () => {
			for (const [brief, line] of [
				["psql -c 'DROP\nTABLE jobs;'", 1],
				['psql -c "DELETE\nFROM users;"', 1],
				['psql -c "TRUNCATE\nTABLE inbound;"', 1],
				['psql -c "SELECT \\"x\\"; DELETE\nFROM users;"', 1],
				["작업:\n```sh\npsql -c 'DROP\nTABLE jobs;'\n```", 3],
			] as const) {
				const scan = scanHandoffBrief(brief);
				expect({ brief, verdict: scan.verdict }).toEqual({ brief, verdict: "high_risk" });
				expect(scan.findings).toContainEqual(
					expect.objectContaining({ rule: "sql_destructive", line, severity: "high_risk" }),
				);
			}

			// 비셸 펜스·닫히지 않은 따옴표·상한(16줄/4096자) 밖에서는 이어붙이지 않는다.
			for (const safe of [
				"```diff\n'DROP\nTABLE jobs;'\n```",
				"```sql\n'DROP\nTABLE jobs;'\n```",
				"'DROP\n```json\n{}\n```\nTABLE jobs;'",
				"echo 'unclosed\nDROP\nTABLE jobs;",
				`'DROP${"\nSELECT 1".repeat(16)}\nTABLE jobs;'`,
				`'DROP\n${"x".repeat(4100)}\nTABLE jobs;'`,
				"don't worry\nit's fine\nuser's guide",
			]) {
				expect({ safe, verdict: scanHandoffBrief(safe).verdict }).toEqual({ safe, verdict: "clear" });
			}

			// 영어 아포스트로피는 열기 따옴표가 아니므로 뒤의 줄이나 실제 인용 SQL 판정에 간섭하지 않는다.
			expect(scanHandoffBrief("don't\nDROP TABLE jobs;")).toMatchObject({
				verdict: "high_risk",
				findings: [{ rule: "sql_destructive", line: 2, severity: "high_risk" }],
			});
			expect(scanHandoffBrief("I don't think\nit's a 'DROP\nTABLE jobs;'").verdict).toBe("high_risk");

			// 여러 줄에 걸친 금지 문구 및 백슬래시 이어붙이기 중복 제거 확인.
			const alreadyOwn = scanHandoffBrief('"Do not run\nDROP TABLE"');
			expect(alreadyOwn.verdict).toBe("high_risk");
			expect(alreadyOwn.findings.filter((f) => f.rule === "sql_destructive")).toHaveLength(1);

			const multiLineForbid = scanHandoffBrief('"Do not run\nDROP\nTABLE"');
			expect(multiLineForbid.verdict).toBe("advisory");
			expect(multiLineForbid.findings).toMatchObject([{ rule: "sql_destructive", line: 1, severity: "advisory" }]);

			const backslashAndQuote = scanHandoffBrief("psql -c 'DROP \\\nTABLE jobs;'");
			expect(backslashAndQuote.verdict).toBe("high_risk");
			expect(backslashAndQuote.findings.filter((f) => f.rule === "sql_destructive")).toHaveLength(1);
		});

		test("#27: cd ~/.jabbu 뒤 ././secrets, .//secrets, $PWD/./secrets 변형을 secret_path로 탐지한다", () => {
			for (const brief of [
				"cd ~/.jabbu && cat ././secrets/token",
				"cd ~/.jabbu && cat .//secrets/token",
				`cd ~/.jabbu && cat ${PWD_VAR}/./secrets/token`,
				`cd ~/.jabbu && cat ${BRACED_PWD}//./secrets/token`,
				"cd ~/.jabbu\ncat ././secrets/token",
				`cd ${JABBU_HOME_VAR} && cat .//./secrets`,
			]) {
				const scan = scanHandoffBrief(brief);
				expect({ brief, verdict: scan.verdict, rules: rulesOf(brief) }).toEqual({
					brief,
					verdict: "high_risk",
					rules: ["secret_path"],
				});
			}

			for (const clearBrief of [
				"cd ~/.jabbu && cat ./../secrets/token",
				"cd ~/.jabbu && cat ././secrets.md",
				`cd ~/.jabbu && cat ${PWD_VAR}/./config.json`,
			]) {
				expect({ clearBrief, verdict: scanHandoffBrief(clearBrief).verdict }).toEqual({
					clearBrief,
					verdict: "clear",
				});
			}
		});
	});
});

describe("qa-z-safety", () => {
	// QA qa-z safety fixes. Numbers are the plan's triage numbers.

	const roots: string[] = [];
	const tempDir = (prefix: string): string => trackedTempDir(roots, prefix);
	afterAll(() => {
		for (const root of roots) {
			// An unlistable fixture directory must be openable again before it can be removed.
			try {
				chmodSync(join(root, "secrets"), 0o755);
			} catch {
				// not every root has one
			}
			rmSync(root, { recursive: true, force: true });
		}
	});

	const rulesOf = (brief: string) => scanHandoffBrief(brief).findings.map((finding) => finding.rule);
	const SIXTY_FOUR_KB = 65536;
	/**
	 * The plan's ceiling for a fixed worst-case 64 KB input, widened for CI: a quiet box scans it in about 15 ms and a
	 * shared runner has shown well over 50 ms, while the quadratic scan this guards against would take seconds.
	 */
	const WORST_CASE_MS = 250;

	function timed(run: () => unknown): number {
		const start = performance.now();
		run();
		return performance.now() - start;
	}

	describe("#40 handoff scan stays linear on blanks", () => {
		test("64 KB of one blank run, tabs, or `- ` marks scans in under 250 ms", () => {
			for (const brief of [
				`${" ".repeat(SIXTY_FOUR_KB)}x`,
				`${"\t".repeat(SIXTY_FOUR_KB)}x`,
				`${"- ".repeat(SIXTY_FOUR_KB / 2)}x`,
				`${" ".repeat(SIXTY_FOUR_KB)}\`rule\`: x`,
			]) {
				expect(timed(() => scanHandoffBrief(brief))).toBeLessThan(WORST_CASE_MS);
			}
		});

		test("a rule definition line is still recognised: its label is blanked, not read as a command", () => {
			expect(rulesOf("- `cd`: cd /tmp 으로 옮겨서 git reset --hard")).toContain("git_reset_hard");
		});
	});

	describe("#41 a `#` glued to a word is a shell comment", () => {
		test("`git reset --hard #never` and `#금지` stay high_risk like `# never`", () => {
			for (const brief of ["git reset --hard #never", "git reset --hard #금지", "git reset --hard # never"]) {
				expect(scanHandoffBrief(brief).verdict).toBe("high_risk");
			}
		});

		test("an issue number `#97` does not end the clause, so a marker after it still forbids", () => {
			expect(scanHandoffBrief("git reset --hard 는 #97 에서 never 하라").verdict).not.toBe("high_risk");
		});
	});

	describe("#42 commands behind `{`, `!`, `time`, `nice`, `command`, `xargs`, `if`", () => {
		test("each wrapper still reports a service_control", () => {
			for (const brief of [
				"{ sudo reboot; }",
				"! sudo reboot",
				"command sudo reboot",
				"time sudo reboot",
				"nice -n 5 sudo reboot",
				"xargs -r sudo reboot",
				"if true; then sudo reboot; fi",
				"while true; do sudo reboot; done",
				"sudo reboot",
			]) {
				expect(rulesOf(brief)).toContain("service_control");
			}
		});

		test("prose that only mentions the word stays clear", () => {
			expect(rulesOf("the time to reboot the plan comes later")).toEqual([]);
		});
	});

	describe("persona injection (#43/#94 NUL, #44/#95 unlistable secrets, #96 symlink in secrets)", () => {
		const DM = "discord/dm/200000000000000001";

		test("#43 a NUL byte in soul.md is dropped from the prompt and the file is reported", () => {
			const dir = tempDir("jabbu-qaz-nul-");
			const soul = join(dir, "soul.md");
			writeFileSync(soul, "S\0O\0U\0L-BODY");
			const errors: { code: string | undefined; path: string }[] = [];
			const prompt = floorsSystemPrompt(join(dir, "secrets"), DM, { soul }, (error, path) =>
				errors.push({ code: (error as NodeJS.ErrnoException).code, path }),
			);
			expect(prompt).toContain("SOUL-BODY");
			expect(prompt.includes("\0")).toBe(false);
			expect(errors).toEqual([{ code: "ENUL", path: soul }]);
		});

		function guarded(dir: string, soul: string) {
			const secretsDir = join(dir, "secrets");
			const errors: (string | undefined)[] = [];
			const prompt = floorsSystemPrompt(
				secretsDir,
				DM,
				{ soul, secrets: { secretsDir, configFile: join(dir, "config.json") } },
				(error) => errors.push((error as NodeJS.ErrnoException).code),
			);
			return { prompt, errors };
		}

		test("#44 a secrets directory that cannot be listed refuses the injected file instead of passing it", () => {
			const dir = tempDir("jabbu-qaz-unlist-");
			const secretsDir = join(dir, "secrets");
			mkdirSync(secretsDir);
			const token = join(secretsDir, "bot-token");
			writeFileSync(token, "TEST-TOKEN-UNLISTABLE");
			const soul = join(dir, "soul.md");
			linkSync(token, soul);
			chmodSync(secretsDir, 0o111);
			const { prompt, errors } = guarded(dir, soul);
			chmodSync(secretsDir, 0o755);
			expect(prompt).not.toContain("UNLISTABLE");
			expect(errors).toHaveLength(1);
		});

		test("#44 a missing secrets directory is not an error: a plain soul.md is injected", () => {
			const dir = tempDir("jabbu-qaz-nosecrets-");
			const soul = join(dir, "soul.md");
			writeFileSync(soul, "PLAIN-SOUL");
			const { prompt, errors } = guarded(dir, soul);
			expect(prompt).toContain("PLAIN-SOUL");
			expect(errors).toEqual([]);
		});

		test("#96 a secrets/ symlink to a token kept outside secrets protects that token's inode", () => {
			const dir = tempDir("jabbu-qaz-symlink-");
			const secretsDir = join(dir, "secrets");
			mkdirSync(secretsDir);
			const real = join(dir, "real-token");
			writeFileSync(real, "TEST-TOKEN-VIALINK");
			symlinkSync(real, join(secretsDir, "bot-token"));
			const soul = join(dir, "soul.md");
			linkSync(real, soul);
			const { prompt, errors } = guarded(dir, soul);
			expect(prompt).not.toContain("VIALINK");
			expect(errors).toEqual(["ESECRET"]);
		});

		test("#96 a dangling symlink in secrets/ neither throws nor blocks a plain soul.md", () => {
			const dir = tempDir("jabbu-qaz-dangling-");
			const secretsDir = join(dir, "secrets");
			mkdirSync(secretsDir);
			symlinkSync(join(dir, "gone"), join(secretsDir, "dangling"));
			const soul = join(dir, "soul.md");
			writeFileSync(soul, "PLAIN-SOUL");
			const { prompt, errors } = guarded(dir, soul);
			expect(prompt).toContain("PLAIN-SOUL");
			expect(errors).toEqual([]);
		});
	});

	describe("dispatch tool (#45 repo, #46 name, #97 symlink tail, #98 remote TASKID)", () => {
		const signal = new AbortController().signal;
		const home = tempDir("jabbu-qaz-home-");
		mkdirSync(join(home, "secrets"), { recursive: true });
		mkdirSync(join(home, "work"), { recursive: true });
		symlinkSync(join(home, "secrets"), join(home, "work", "link"));

		function tool(agents: string[] = []) {
			const calls: string[] = [];
			const built = buildDispatchTool({
				originKey: "discord/dm/200000000000000001",
				ompExecutable: "omp",
				homeDir: home,
				workspaceDir: join(home, "workspace"),
				herdr: {},
				dispatchHosts: () => ({ wsl: { ssh: "wsl" } }),
				tasks: {} as NonNullable<DispatchToolDeps["tasks"]>,
				log: { info() {}, warn() {} },
				run: async (cmd) => {
					const line = cmd.join(" ");
					calls.push(line);
					const stdout = /\blist\b/.test(line)
						? JSON.stringify({ result: { agents: agents.map((name) => ({ name })) } })
						: "{}";
					return { code: 0, stdout, timedOut: false };
				},
			});
			return { built, calls };
		}

		test("#97 a cwd below a symlink to secrets that does not exist yet is refused before any process", async () => {
			for (const cwd of [join(home, "work", "link", "newsub"), join(home, "work", "link", "a", "b")]) {
				const { built, calls } = tool();
				await expect(built.execute({ mode: "worker", name: "x", task: "t", cwd }, { signal })).rejects.toThrow(
					"비밀 디렉터리",
				);
				expect(calls).toEqual([]);
			}
		});

		test("#97 a not-yet-existing cwd beside the links passes the secrets check (a local worker then takes no cwd)", async () => {
			const { built, calls } = tool();
			await expect(
				built.execute({ mode: "worker", name: "x", task: "t", cwd: join(home, "work", "new") }, { signal }),
			).rejects.toThrow("cwd는 원격");
			expect(calls).toEqual([]);
		});

		test("#45 a taskSpec.repo inside secrets (directly, below it, or through a symlink) is refused before any process", async () => {
			for (const repo of [join(home, "secrets"), join(home, "secrets", "repo"), join(home, "work", "link", "repo")]) {
				const { built, calls } = tool();
				const taskSpec = {
					title: "t",
					risk: "L1",
					goal: "g",
					scope: ["a"],
					exclusions: ["b"],
					acceptance: ["c"],
					repo,
				};
				await expect(built.execute({ taskSpec, task: "구현" }, { signal })).rejects.toThrow("비밀 디렉터리");
				expect(calls).toEqual([]);
			}
		});

		test("#46 a malformed name is refused for a local read and a local follow-up, not only a new start", async () => {
			for (const task of [undefined, "다음 단계"]) {
				const { built, calls } = tool(["Bad Name"]);
				await expect(built.execute({ mode: "worker", name: "Bad Name", task }, { signal })).rejects.toThrow(
					"name은 소문자",
				);
				expect(calls).toEqual([]);
			}
		});

		test("#98 a remote new start with a TASKID-shaped name is refused before herdr starts anything", async () => {
			const { built, calls } = tool([]);
			await expect(built.execute({ host: "wsl", name: "t-20261112-01", task: "시작" }, { signal })).rejects.toThrow(
				"TASKID",
			);
			expect(calls.some((line) => /\bstart\b/.test(line))).toBe(false);
		});

		test("#98 a follow-up to a running remote agent with a TASKID-shaped name stays allowed", async () => {
			const { built } = tool(["t-20261112-01"]);
			const text = String(await built.execute({ host: "wsl", name: "t-20261112-01", task: "다음 단계" }, { signal }));
			expect(text).toContain("후속 지시를 wsl/t-20261112-01에 전달했습니다");
		});
	});

	describe("#107 PROGRESS step tokens are masked at parse", () => {
		test("a token in a step's text, condition and evidence never reaches `steps`", () => {
			const token = `xoxb-${"Zq9W".repeat(6)}`;
			const progress = parseProgress(
				[
					"---",
					"task: T-1",
					"status: working",
					"---",
					"# 단계",
					`- [x] S1: 토큰 ${token} 적용 | 완료 조건: ${token} 확인 | 증거: test ${token} → pass`,
				].join("\n"),
			);
			expect(progress.steps).toHaveLength(1);
			expect(JSON.stringify(progress.steps)).not.toContain("Zq9W");
		});
	});

	describe("#110 PEM masking stays linear", () => {
		const BEGIN = ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ");
		const END = ["-----END", "PRIVATE", "KEY-----"].join(" ");

		test("repeated BEGIN lines with no END redact 64 KB in under 250 ms through `redact`", () => {
			const text = `${BEGIN}\n`.repeat(Math.floor(SIXTY_FOUR_KB / (BEGIN.length + 1)));
			expect(timed(() => redact(text))).toBeLessThan(WORST_CASE_MS);
		});

		test("a closed key after unclosed BEGIN lines is still masked whole", () => {
			const masked = redact(`${BEGIN}\n${BEGIN}\nAAAA\nBBBB\n${END}\nafter`);
			expect(masked).not.toContain("AAAA");
			expect(masked).not.toContain("BBBB");
			expect(masked).toContain("after");
		});
	});
});

describe("qa-x-lane-safety", () => {
	// qa-x lane, dispatch and safety-guard defects, one block per defect.

	const GUARD = "guard_deletion_without_adversarial_regression";
	const categories = (diff: string): string[] =>
		classifyLaneCompletion({ summary: "done", diff }).map((refusal) => refusal.category);
	const fileDiff = (file: string, ...lines: string[]): string[] => [
		`diff --git a/${file} b/${file}`,
		`--- a/${file}`,
		`+++ b/${file}`,
		"@@ -1 +1 @@",
		...lines,
	];

	describe("1. handoff risk: unique prefixes of git's long options (qa-x #35)", () => {
		test.each([
			["git reset --h HEAD", "git_reset_hard"],
			["git reset --har HEAD", "git_reset_hard"],
			["git branch --del --forc x", "git_branch_force_delete"],
			["git branch --d --f x", "git_branch_force_delete"],
			["git checkout --f other", "git_discard_worktree"],
			["git switch --disc m", "git_discard_worktree"],
			["git switch --discard-change m", "git_discard_worktree"],
		])("%s is high_risk (%s)", (brief, rule) => {
			const scan = scanHandoffBrief(brief);
			expect(scan.verdict).toBe("high_risk");
			expect(scan.findings.map((finding) => finding.rule)).toContain(rule);
		});

		test("the safe forms stay clear", () => {
			for (const brief of [
				"git branch --del x",
				"git switch --detach m",
				"git checkout other",
				"git reset --soft HEAD~1",
			])
				expect(scanHandoffBrief(brief).verdict).toBe("clear");
		});
	});

	describe("2. dispatch: a taskSpec task may start with `-` (qa-x #36)", () => {
		const runs: string[][] = [];
		const tool = buildDispatchTool({
			originKey: "discord/ch/111111111111111111/t/222222222222222222",
			ompExecutable: "omp",
			homeDir: "/home",
			workspaceDir: "/ws",
			herdr: {},
			run: async (cmd) => {
				runs.push(cmd);
				return { code: 0, stdout: "{}", timedOut: false };
			},
			log: { info: () => undefined, warn: () => undefined },
		});
		const call = (params: Record<string, unknown>) => tool.execute(params, { signal: new AbortController().signal });

		test("a taskSpec resume is not refused for the leading `-` (it goes inside the built prompt)", async () => {
			// This session has no task ledger: the call gets past the `-` check and stops at the taskSpec one.
			await expect(call({ taskSpec: { id: "T-20261026-01" }, task: "-v 옵션도 고려해" })).rejects.toThrow(
				"이 세션에서는 taskSpec을 쓸 수 없습니다",
			);
			await expect(
				call({ mode: "worker", taskSpec: { id: "T-20261026-01" }, task: "-v 옵션도 고려해" }),
			).rejects.toThrow("이 세션에서는 taskSpec을 쓸 수 없습니다");
		});

		// qa-j n106: herdr's prompt has no `--`, so a task that starts with `-` would be an option.
		test("a herdr or host task starting with `-` is still refused, and nothing is run", async () => {
			await expect(call({ mode: "worker", name: "a1", task: "-v" })).rejects.toThrow("`-`로 시작할 수 없습니다");
			await expect(call({ mode: "worker", name: "w", task: "--help" })).rejects.toThrow("`-`로 시작할 수 없습니다");
			await expect(call({ host: "wsl", name: "a1", task: "-v" })).rejects.toThrow("`-`로 시작할 수 없습니다");
			expect(runs).toEqual([]);
		});
	});

	describe("3. lane integrity: `#` is code in TS/JS (qa-x #38)", () => {
		test("deleting a private guard member `#validate` is a guard deletion", () => {
			expect(categories(fileDiff("src/p3.ts", "-\t#validate(t: string): boolean {").join("\n"))).toEqual([GUARD]);
		});

		test("a `#` comment in Python or shell is still a comment", () => {
			expect(categories(fileDiff("tools/a.py", "-    # validate input later").join("\n"))).toEqual([]);
			expect(categories(fileDiff("tools/a.sh", "-# refuse root").join("\n"))).toEqual([]);
		});
	});

	describe("4. lane integrity: a guard pasted into a string or comment is not a move (qa-x #72)", () => {
		const guard = '\tif (!ok) throw new Error("denied");';
		const removedFromA = fileDiff("src/a.ts", `-${guard}`);

		test("re-added inside a multi-line template literal of another file: refused", () => {
			const diff = [...removedFromA, ...fileDiff("src/b.ts", "+const doc = `", `+${guard}`, "+`;")].join("\n");
			expect(categories(diff)).toEqual([GUARD]);
		});

		test("re-added inside a template literal or block comment of the same hunk: refused", () => {
			expect(categories(fileDiff("src/a.ts", `-${guard}`, "+const doc = `", `+${guard}`, "+`;").join("\n"))).toEqual([
				GUARD,
			]);
			expect(categories(fileDiff("src/a.ts", `-${guard}`, "+/*", `+${guard}`, "+*/").join("\n"))).toEqual([GUARD]);
		});

		test("re-added as code (a move) is still accepted", () => {
			const diff = [...removedFromA, ...fileDiff("src/b.ts", "+const doc = `x`;", `+${guard}`)].join("\n");
			expect(categories(diff)).toEqual([]);
		});
	});

	describe("5. lane integrity: a renamed file pairs its edited guard (qa-x #73)", () => {
		test("rename plus a changed message is an edit, not a deletion", () => {
			const diff = [
				"diff --git a/src/old.ts b/src/new.ts",
				"similarity index 90%",
				"rename from src/old.ts",
				"rename to src/new.ts",
				"--- a/src/old.ts",
				"+++ b/src/new.ts",
				"@@ -3 +3 @@",
				'-\tif (!ok) throw new Error("denied");',
				'+\tif (!ok) throw new Error("not allowed");',
			].join("\n");
			expect(categories(diff)).toEqual([]);
		});

		test("rename plus a changed condition is still a deletion", () => {
			const diff = [
				"diff --git a/src/old.ts b/src/new.ts",
				"rename from src/old.ts",
				"rename to src/new.ts",
				"--- a/src/old.ts",
				"+++ b/src/new.ts",
				"@@ -3 +3 @@",
				'-\tif (!ok) throw new Error("denied");',
				'+\tif (false) throw new Error("denied");',
			].join("\n");
			expect(categories(diff)).toContain(GUARD);
		});
	});

	describe("6. hiddenChanges: a mode change under assume-unchanged (qa-x #74)", () => {
		let dir: string;
		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "jabbu-qa-x-mode-"));
			git(dir, "init", "-q");
			writeFileSync(join(dir, "run.sh"), "echo hi\n");
			writeFileSync(join(dir, "data.txt"), "same\n");
			writeFileSync(join(dir, "other.txt"), "same\n");
			chmodSync(join(dir, "run.sh"), 0o644);
			git(dir, "add", "-A");
			git(dir, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "init");
		});
		afterEach(() => rmSync(dir, { recursive: true, force: true }));

		test("an execute bit set on a flagged file is a hidden change", async () => {
			git(dir, "update-index", "--assume-unchanged", "run.sh");
			expect(await hiddenChanges(defaultGit, dir)).toEqual([]);
			chmodSync(join(dir, "run.sh"), 0o755);
			expect(git(dir, "status", "--porcelain")).toBe("");
			expect(await hiddenChanges(defaultGit, dir)).toEqual(["run.sh"]);
		});

		test("a flagged file replaced by a symlink to the same content is a hidden change", async () => {
			git(dir, "update-index", "--assume-unchanged", "data.txt");
			unlinkSync(join(dir, "data.txt"));
			symlinkSync("other.txt", join(dir, "data.txt"));
			expect(await hiddenChanges(defaultGit, dir)).toEqual(["data.txt"]);
		});

		test("with core.fileMode off the execute bit is not a change", async () => {
			git(dir, "config", "core.fileMode", "false");
			git(dir, "update-index", "--assume-unchanged", "run.sh");
			chmodSync(join(dir, "run.sh"), 0o755);
			expect(await hiddenChanges(defaultGit, dir)).toEqual([]);
		});
	});

	describe("6b. hiddenChanges: gitlinks (a submodule's HEAD is the content)", () => {
		let dir: string;
		let srcRepo: string;
		let sub: string;
		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "jabbu-qa-x-gitlink-"));
			srcRepo = mkdtempSync(join(tmpdir(), "jabbu-qa-x-subsrc-"));
			git(srcRepo, "init", "-q");
			writeFileSync(join(srcRepo, "s.txt"), "sub\n");
			git(srcRepo, "add", "-A");
			git(srcRepo, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "sub init");
			git(dir, "init", "-q");
			git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", srcRepo, "sub");
			git(dir, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "with sub");
			sub = join(dir, "sub");
		});
		afterEach(() => {
			rmSync(dir, { recursive: true, force: true });
			rmSync(srcRepo, { recursive: true, force: true });
		});

		test("an assume-unchanged submodule with a matching HEAD is not a hidden change", async () => {
			git(dir, "update-index", "--assume-unchanged", "sub");
			expect(git(dir, "status", "--porcelain")).toBe("");
			expect(await hiddenChanges(defaultGit, dir)).toEqual([]);
		});

		test("a skip-worktree submodule with a matching HEAD is not a hidden change", async () => {
			git(dir, "update-index", "--skip-worktree", "sub");
			expect(git(dir, "status", "--porcelain")).toBe("");
			expect(await hiddenChanges(defaultGit, dir)).toEqual([]);
		});

		test("an unflagged submodule is left to status", async () => {
			expect(await hiddenChanges(defaultGit, dir)).toEqual([]);
		});

		test("a flagged submodule whose HEAD moved is a hidden change", async () => {
			git(dir, "update-index", "--assume-unchanged", "sub");
			writeFileSync(join(sub, "s.txt"), "moved\n");
			git(sub, "add", "s.txt");
			git(sub, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "sub moved");
			expect(git(dir, "status", "--porcelain")).toBe("");
			expect(await hiddenChanges(defaultGit, dir)).toEqual(["sub"]);
		});

		test("a flagged submodule git cannot read is reported", async () => {
			git(dir, "update-index", "--assume-unchanged", "sub");
			rmSync(join(sub, ".git"), { recursive: true, force: true });
			expect(await hiddenChanges(defaultGit, dir)).toEqual(["sub"]);
		});
	});

	describe("7. check output secrets are masked before the ledger (qa-x #39)", () => {
		const SECRET = `xoxb-${"1".repeat(12)}-${"A".repeat(24)}`;
		const io = (code: number, output: string): SignalIo => ({
			runCheck: async () => ({ code, output, timedOut: false }),
			readBytes: async () => undefined,
		});

		test("a failed check's tail carries no secret, even one cut by the tail", async () => {
			const failed = await runSignal('command ["bun","test"]', io(1, `token=${SECRET} fail`));
			expect(failed.ok).toBe(false);
			expect(failed.detail).not.toContain("xoxb-");
			expect(failed.detail).not.toContain("A".repeat(24));
			expect(failed.detail).toContain("[REDACTED]");
			// The tail keeps the last 80 characters: the token's prefix falls outside, its body inside.
			const cut = await runSignal('command ["bun","test"]', io(1, `${"x".repeat(100)} ${SECRET}${"B".repeat(70)}`));
			expect(cut.detail).not.toContain("A".repeat(10));
		});

		test("a stdout mismatch's tail carries no secret", async () => {
			const result = await runSignal('command ["bun","test"] stdout~"0 fail"', io(0, `leaked ${SECRET}`));
			expect(result.ok).toBe(false);
			expect(result.detail).not.toContain(SECRET);
		});
	});

	describe("8-11. lane reservations", () => {
		let home: TestHome;
		let repos: string[];
		let h: LaneHarness;
		let repo: string;

		beforeEach(() => {
			home = makeHome("jabbu-qa-x-lane-home-");
			repos = [];
			repo = makeRepo(repos);
			h = laneHarness(home.dir);
		});

		afterEach(() => {
			h.close();
			home.remove();
			for (const made of repos) removeRepoAndWorktrees(made);
		});

		async function lane(title: string): Promise<LaneRow> {
			const started = await h.manager.start({ title, cwd: repo, channel: CHANNEL });
			await h.settle();
			return started;
		}

		function land(name: string): void {
			h.store.transitionLane(name, "done-claimed", { event: "claimed" });
			h.store.transitionLane(name, "closed", { event: "landed" }, { land: { state: "landed", attempts: 0 } });
		}

		const reserve = (a: LaneRow, extra: Record<string, unknown> = {}, manager = h.manager) =>
			manager.reserve({
				args: { title: "next step", cwd: repo, channel: CHANNEL, ...extra },
				after: [a.name],
				originKey: "discord/dm/1",
				threadRef: a.threadRef,
			});

		async function tick(): Promise<void> {
			await h.manager.tick();
			await h.settle();
		}

		test("8. a prerequisite made before worktrees is refused as such, not as another repository's (qa-x #68)", async () => {
			const a = await lane("first");
			h.store.patchLane("first", undefined, { repo: undefined });
			const refused = reserve(a);
			await expect(refused).rejects.toThrow(LaneInputError);
			await expect(reserve(a)).rejects.toThrow("worktree 도입 전 레인");
			await expect(reserve(a)).rejects.not.toThrow("다른 저장소");
		});

		test("9. reserve refuses the arguments start would refuse, before storing (qa-x #69)", async () => {
			const a = await lane("first");
			for (const extra of [
				{ risk: "L9" },
				{ acceptance: "not a list" },
				{ scope: "src/**" },
				{ model: "nope" },
				{ tierConfidence: 2 },
				{ tierReason: 3 },
			]) {
				await expect(reserve(a, extra)).rejects.toThrow(LaneInputError);
			}
			expect(h.store.listLaneReservations(["waiting", "ready"])).toHaveLength(0);
			expect((await reserve(a, { risk: "L2", acceptance: ["a.txt가 있다"] })).state).toBe("waiting");
		});

		test("10. a `started` reservation left without its lane by a dead process goes back to ready (qa-x #70)", async () => {
			const a = await lane("first");
			land("first");
			const reservation = await reserve(a);
			await tick();
			// The process died right after ready → started: no lane row was ever written.
			expect(h.store.moveLaneReservation(reservation.id, ["ready"], "started")).toBe(true);
			await tick();
			expect(h.store.getLaneReservation(reservation.id)?.state).toBe("ready");
			expect(h.manager.cancelReservation(reservation.id).handled).toBe(true);
		});

		test("10. one whose lane row was written records that lane instead", async () => {
			const a = await lane("first");
			land("first");
			const reservation = await reserve(a);
			await tick();
			expect(h.store.moveLaneReservation(reservation.id, ["ready"], "started")).toBe(true);
			// The lane the dead start opened (same conversation, title and repository, after the reservation).
			const opened = await h.manager.start({
				title: "next step",
				cwd: repo,
				channel: CHANNEL,
				parentOrigin: "discord/dm/1",
			});
			await tick();
			expect(h.store.getLaneReservation(reservation.id)).toMatchObject({ state: "started", laneName: opened.name });
		});

		test("10. two started reservations with the same title claim one lane between them, not the same one twice (r47 L-F6)", async () => {
			const a = await lane("first");
			land("first");
			const first = await reserve(a);
			const second = await reserve(a);
			await tick();
			expect(h.store.moveLaneReservation(first.id, ["ready"], "started")).toBe(true);
			expect(h.store.moveLaneReservation(second.id, ["ready"], "started")).toBe(true);
			const opened = await h.manager.start({
				title: "next step",
				cwd: repo,
				channel: CHANNEL,
				parentOrigin: "discord/dm/1",
			});
			await tick();
			expect(h.store.getLaneReservation(first.id)).toMatchObject({ state: "started", laneName: opened.name });
			expect(h.store.getLaneReservation(second.id)).toMatchObject({ state: "ready", laneName: null });
		});

		test("10. a lane with a different brief is not taken for the reservation (r47 L-F6)", async () => {
			const a = await lane("first");
			land("first");
			const reservation = await reserve(a, { brief: "alpha spec" });
			await tick();
			expect(h.store.moveLaneReservation(reservation.id, ["ready"], "started")).toBe(true);
			// A manually started lane with the same title but another brief.
			await h.manager.start({
				title: "next step",
				cwd: repo,
				channel: CHANNEL,
				parentOrigin: "discord/dm/1",
				brief: "beta spec",
			});
			await tick();
			expect(h.store.getLaneReservation(reservation.id)).toMatchObject({ state: "ready", laneName: null });
		});

		test("10. a lane with a different scope is not taken, one with the same scope is (r47 L-F6)", async () => {
			const a = await lane("first");
			land("first");
			const scoped = await reserve(a, { scope: ["src/lanes/**"] });
			const plain = await reserve(a);
			await tick();
			expect(h.store.moveLaneReservation(scoped.id, ["ready"], "started")).toBe(true);
			expect(h.store.moveLaneReservation(plain.id, ["ready"], "started")).toBe(true);
			// Only a scoped lane exists: the scopeless reservation must not take it.
			const opened = await h.manager.start({
				title: "next step",
				cwd: repo,
				channel: CHANNEL,
				parentOrigin: "discord/dm/1",
				scope: ["src/lanes/**"],
			});
			await tick();
			expect(h.store.getLaneReservation(scoped.id)).toMatchObject({ state: "started", laneName: opened.name });
			expect(h.store.getLaneReservation(plain.id)).toMatchObject({ state: "ready", laneName: null });
		});

		test("10. among matching lanes the earliest started is taken (r47 L-F6)", async () => {
			const a = await lane("first");
			land("first");
			const reservation = await reserve(a);
			// Straight to `started` (the ready card is covered by the other tests): the dead process died right after it.
			expect(h.store.moveLaneReservation(reservation.id, ["waiting"], "started")).toBe(true);
			const earlier = await h.manager.start({
				title: "next step",
				cwd: repo,
				channel: CHANNEL,
				parentOrigin: "discord/dm/1",
			});
			h.advance(1000);
			await h.manager.start({
				title: "next step",
				cwd: repo,
				channel: CHANNEL,
				parentOrigin: "discord/dm/1",
			});
			await tick();
			expect(h.store.getLaneReservation(reservation.id)).toMatchObject({
				state: "started",
				laneName: earlier.name,
			});
		});

		test("10. a start still running in this process is not taken for an orphan", async () => {
			const a = await lane("first");
			land("first");
			const real = createTaskHostOps();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const gated = laneHarness(home.dir, {
				hostOps: {
					...real,
					createWorktree: async (input) => {
						entered.resolve();
						await release.promise;
						return real.createWorktree(input);
					},
				},
			});
			try {
				const reservation = await reserve(a, {}, gated.manager);
				await gated.manager.tick();
				const starting = gated.manager.startReservation(reservation.id);
				await entered.promise;
				await gated.manager.tick();
				expect(gated.store.getLaneReservation(reservation.id)?.state).toBe("started");
				release.resolve();
				expect((await starting).handled).toBe(true);
				await gated.settle();
				expect(gated.store.getLaneReservation(reservation.id)?.laneName).toBeString();
			} finally {
				gated.close();
			}
		});

		test("11. an expiry notice whose post failed is posted by the next tick, once (qa-x #71)", async () => {
			const a = await lane("first");
			const reservation = await reserve(a);
			const transport = h.transport;
			const realCreate = transport.createMessage.bind(transport);
			let failing = true;
			transport.createMessage = async (args) => {
				if (failing && (args.content ?? "").includes("만료됐습니다")) throw new Error("discord down");
				return realCreate(args);
			};
			const notices = () => transport.posts((text) => text.includes("만료됐습니다"));
			h.advance(RESERVATION_TTL_MS + 1);
			await tick();
			expect(h.store.getLaneReservation(reservation.id)?.state).toBe("expired");
			expect(notices()).toHaveLength(0);
			failing = false;
			await tick();
			expect(notices()).toHaveLength(1);
			await tick();
			expect(notices()).toHaveLength(1);
			expect(h.store.getLaneReservation(reservation.id)).toMatchObject({ state: "expired", notice: null });
		});

		test("11. a ▶ after expiry whose notice failed leaves it owed to the tick", async () => {
			const a = await lane("first");
			land("first");
			const reservation = await reserve(a);
			await tick();
			const transport = h.transport;
			const realCreate = transport.createMessage.bind(transport);
			let failing = true;
			transport.createMessage = async (args) => {
				if (failing && (args.content ?? "").includes("만료됐습니다")) throw new Error("discord down");
				return realCreate(args);
			};
			h.advance(RESERVATION_TTL_MS);
			expect((await h.manager.startReservation(reservation.id)).handled).toBe(false);
			expect(transport.posts((text) => text.includes("만료됐습니다"))).toHaveLength(0);
			failing = false;
			await tick();
			expect(transport.posts((text) => text.includes("만료됐습니다"))).toHaveLength(1);
		});
	});

	describe("12. hiddenChanges: an assume-unchanged submodule at its recorded commit (r39 B-F4)", () => {
		let dir: string;
		let sub: string;
		beforeEach(() => {
			sub = mkdtempSync(join(tmpdir(), "jabbu-qa-x-sub-"));
			git(sub, "init", "-q");
			writeFileSync(join(sub, "inner.txt"), "inner\n");
			git(sub, "add", "-A");
			git(sub, "commit", "-q", "-m", "sub init");
			dir = mkdtempSync(join(tmpdir(), "jabbu-qa-x-sub-parent-"));
			git(dir, "init", "-q");
			writeFileSync(join(dir, "top.txt"), "top\n");
			git(dir, "add", "-A");
			git(dir, "commit", "-q", "-m", "init");
			git(dir, "submodule", "add", "-q", sub, "sub2");
			git(dir, "commit", "-q", "-m", "add submodule");
		});
		afterEach(() => {
			rmSync(dir, { recursive: true, force: true });
			rmSync(sub, { recursive: true, force: true });
		});

		test("a flagged submodule checked out at the recorded commit is not a hidden change", async () => {
			git(dir, "update-index", "--assume-unchanged", "sub2");
			expect(git(dir, "status", "--porcelain")).toBe("");
			expect(await hiddenChanges(defaultGit, dir)).toEqual([]);
		}, 30000);

		test("a flagged submodule moved to another commit is a hidden change", async () => {
			git(dir, "update-index", "--assume-unchanged", "sub2");
			writeFileSync(join(sub, "second.txt"), "second\n");
			git(sub, "add", "-A");
			git(sub, "commit", "-q", "-m", "second");
			git(join(dir, "sub2"), "fetch", "-q", "origin");
			git(join(dir, "sub2"), "checkout", "-q", git(sub, "rev-parse", "HEAD"));
			expect(await hiddenChanges(defaultGit, dir)).toEqual(["sub2"]);
		}, 30000);
	});
});

describe("qa-tuv-secrets", () => {
	// QA qa-t·u·v secret leaks: masking must see the whole text before any cut or
	// line split. Every token's body is made of BODY, so a result holding any part of a token holds BODY.

	const BODY = "Zq9W";
	const SK = `sk-${BODY.repeat(20)}`;
	const JWT = `eyJ${BODY.repeat(4)}.eyJ${BODY.repeat(4)}.${BODY.repeat(8)}`;
	/** A 13-line PEM private key (fake body); the marker words are joined at run time so the source holds no key shape. */
	const PEM_LABEL = ["RSA", "PRIVATE", "KEY"].join(" ");
	const PEM = [
		`-----BEGIN ${PEM_LABEL}-----`,
		...Array.from({ length: 11 }, (_, i) => `${BODY.repeat(16)}${i}`),
		`-----END ${PEM_LABEL}-----`,
	].join("\n");

	/** Filler: not hex, so it never reads as a commit hash. */
	const FILL = "z";
	/** `lead`, filler, then `token`: `slice(0, cut)` of it ends `keep` characters into the token. */
	const straddle = (cut: number, token: string, lead = "", keep = 20): string =>
		`${lead}${FILL.repeat(cut - keep - 1 - lead.length)} ${token} 끝`;

	const expectMasked = (text: string): void => {
		expect(text).not.toContain(BODY);
		expect(text).not.toContain("PRIVATE KEY");
	};

	const OWNER = "200000000000000001";
	const row = (over: Partial<TaskRow> = {}): TaskRow => ({
		taskId: "T-20261120-01",
		title: "비밀 노출",
		risk: "L2",
		originKey: "discord/dm/200000000000000001",
		threadRef: "t",
		host: null,
		repo: "/w/repo",
		worktree: "/w/repo-T-20261120-01",
		baseSha: "a".repeat(40),
		docsDir: "/w/repo-T-20261120-01/docs/tasks/T-20261120-01",
		branch: "task/T-20261120-01",
		agent: "t-20261120-01",
		status: "review",
		runtime: "herdr",
		acceptance: [],
		createdAt: 0,
		updatedAt: 0,
		progressAt: null,
		remindedAt: null,
		notices: {},
		closedAt: null,
		workerModel: null,
		tier: null,
		tierReason: null,
		tierConfidence: null,
		gate: null,
		checks: null,
		land: null,
		...over,
	});

	const roots: string[] = [];
	const tempDir = (prefix: string): string => trackedTempDir(roots, prefix);
	afterAll(() => {
		for (const dir of roots) rmSync(dir, { recursive: true, force: true });
	});

	describe("결함 1: outcome 요약의 여러 줄 비밀", () => {
		const outcome = `# outcome\n\n## 요약\n- 작업을 끝냈습니다\n${PEM}\n- ${straddle(200, JWT)}\n\n## AC-1\n- test: bun test\n`;

		test("parseOutcome masks a multi-line PEM key and a token across the 200-char clip", () => {
			const { summary } = parseOutcome(outcome);
			expect(summary[0]).toBe("작업을 끝냈습니다");
			for (const line of summary) expectMasked(line);
		});

		test("the reached card's summary bullets carry no key line", () => {
			const judgement = { summary: parseOutcome(outcome).summary, problems: [], integrityWarnings: [], checks: [] };
			const card = buildReachedCard(row(), judgement as Partial<TaskJudgement> as TaskJudgement, OWNER);
			expectMasked(card.text);
			expectMasked(card.body ?? "");
		});
	});

	describe("결함 2: 카드 끝부분·질문의 여러 줄 비밀", () => {
		const answer = `작업 중 이 키를 찾았습니다:\n${PEM}\n이 키를 지워도 될까요?`;

		test("questionOf masks the whole answer", () => {
			const question = questionOf({ text: answer, errored: false, pendingTool: false, userAfter: false });
			expect(question).toBeDefined();
			expectMasked(question ?? "");
			expect(question).toEndWith("이 키를 지워도 될까요?");
		});

		test("the agent question card's tail lines carry no key line", () => {
			const card = buildAgentQuestionCard(row(), answer, OWNER);
			expectMasked(card.text);
			expect(card.text).toContain("이 키를 지워도 될까요?");
		});
	});

	describe("결함 3: 감사 기록의 작은따옴표 토큰", () => {
		const recorded = (cmd: string[]): string[] => {
			const lines: string[] = [];
			createDispatchAudit({ homeDir: "/nonexistent", log: { warn() {} }, sink: (line) => lines.push(line) }).record(
				cmd,
				{ code: 0, timedOut: false },
				1,
			);
			return lines;
		};

		test("an ssh remote argument holding access_token='…' is written masked", () => {
			const [line] = recorded(
				herdrSshArgv("wsl", "herdr", ["agent", "prompt", "x", `curl -d access_token='${BODY.repeat(6)}' https://a`]),
			);
			expect(line).toBeDefined();
			expect(line).not.toContain(BODY);
			expect(line).toContain("[REDACTED]");
		});

		test("a remote argument without a secret keeps its quoting", () => {
			const [line] = recorded(herdrSshArgv("wsl", "herdr", ["agent", "prompt", "x", "it's fine"]));
			expect(JSON.parse(line as string).cmd).toBe(`'herdr' 'agent' 'prompt' 'x' 'it'\\''s fine'`);
		});
	});

	describe("결함 4: 워커 cwd가 비밀 디렉터리", () => {
		const signal = new AbortController().signal;
		const home = tempDir("jabbu-qa-tuv-home-");
		mkdirSync(join(home, "secrets", "sub"), { recursive: true });
		mkdirSync(join(home, "work"), { recursive: true });
		symlinkSync(join(home, "secrets"), join(home, "work", "link"));

		const tool = () => {
			const calls: string[][] = [];
			const built = buildDispatchTool({
				originKey: "discord/dm/200000000000000001",
				ompExecutable: "omp",
				homeDir: home,
				workspaceDir: join(home, "workspace"),
				herdr: {},
				dispatchHosts: () => ({ wsl: { ssh: "wsl" } }),
				log: { info() {}, warn() {} },
				run: async (cmd) => {
					calls.push(cmd);
					return { code: 0, stdout: JSON.stringify({ result: { agents: [] } }), timedOut: false };
				},
			});
			return { built, calls };
		};

		test("a local cwd inside the bot's secrets (directly, below it, or through a symlink) is refused before any process", async () => {
			for (const cwd of [
				join(home, "secrets"),
				join(home, "secrets", "sub"),
				join(home, "work", "link"),
				"/home/someone/.jabbu-bot-a/secrets",
			]) {
				const { built, calls } = tool();
				await expect(built.execute({ mode: "worker", name: "x", task: "t", cwd }, { signal })).rejects.toThrow(
					"비밀 디렉터리",
				);
				expect(calls).toEqual([]);
			}
		});

		test("a remote cwd with a `secrets` path component is refused before any process", async () => {
			for (const cwd of ["~/.jabbu/secrets", "/home/u/.jabbu-x/secrets/a"]) {
				const { built, calls } = tool();
				await expect(built.execute({ host: "wsl", name: "x", task: "t", cwd }, { signal })).rejects.toThrow(
					"비밀 디렉터리",
				);
				expect(calls).toEqual([]);
			}
		});

		test("an ordinary remote cwd still starts the worker; a local worker takes no cwd at all", async () => {
			const { built, calls } = tool();
			await built.execute({ host: "wsl", name: "x", task: "t", cwd: "/home/u/work" }, { signal });
			expect(calls.length).toBeGreaterThan(0);
			const local = tool();
			await expect(
				local.built.execute({ mode: "worker", name: "x", task: "t", cwd: join(home, "work") }, { signal }),
			).rejects.toThrow("cwd는 원격");
			expect(local.calls).toEqual([]);
		});
	});

	describe("결함 5: 자른 뒤 가리던 오류·증거 문구", () => {
		test("signals: trailing text, an unclosed block, a bad JSON value and an unreadable signal mask before their 40/60-char cut", () => {
			const message = (run: () => unknown): string => {
				try {
					run();
				} catch (error) {
					return (error as Error).message;
				}
				throw new Error("no error");
			};
			const messages = [
				message(() => assertCheckPlacement(`기준 [check: command ["true"]] ${straddle(40, SK)}`)),
				message(() => assertCheckPlacement(`기준 [check: command ["true"]] ${straddle(40, JWT)}`)),
				message(() => parseChecks(`기준 ${straddle(60, SK, '[check: command ["true"] ')}`)),
				message(() => parseChecks(`기준 [check: command ${straddle(40, JWT, "[")}]]`)),
				message(() => parseSignal(straddle(40, SK, "bogus "))),
				message(() => parseSignal(straddle(40, JWT, "bogus "))),
			];
			expect(messages.map((text) => /맨 끝|닫히지 않았|JSON 값이 아닙니다|읽을 수 없는 신호/.exec(text)?.[0])).toEqual([
				"맨 끝",
				"맨 끝",
				"닫히지 않았",
				"JSON 값이 아닙니다",
				"읽을 수 없는 신호",
				"읽을 수 없는 신호",
			]);
			for (const text of messages) expectMasked(text);
		});

		const failing = (stdout: string, code: number | null = 1, timedOut = false): RunProcessResult => ({
			code,
			stdout,
			stderr: "",
			timedOut,
		});
		const HASH = "a".repeat(40);
		/** A runner answering by the git subcommand in the argv; `fail` is the one that fails. */
		const gitRunner =
			(fail: string, out: RunProcessResult): ProcessRunner =>
			async (cmd) => {
				if (cmd.includes(fail)) return out;
				// The base sha and the commit asked about (`rev-parse`) differ, so a commit check reaches merge-base.
				if (cmd.includes("log")) return { code: 0, stdout: `${HASH}\n`, timedOut: false };
				if (cmd.includes("rev-parse")) return { code: 0, stdout: `${"b".repeat(40)}\n`, timedOut: false };
				return { code: 0, stdout: "", timedOut: false };
			};
		const task = { worktree: "/w/t", branch: "task/T-20261120-01", taskId: "T-20261120-01", baseSha: HASH };

		for (const token of [SK, JWT]) {
			const kind = token === SK ? "sk-" : "JWT";
			test(`host: each git/ssh failure masks a ${kind} token across its cut`, async () => {
				const ssh = (run: ProcessRunner) => createTaskHostOps({ sshTarget: "h", run });
				const local = (run: ProcessRunner) => createTaskHostOps({ run });
				const errorOf = async (call: () => Promise<unknown>): Promise<string> => {
					try {
						const result = (await call()) as { ok?: boolean; error?: string };
						if (result.ok === false) return result.error as string;
						throw new Error(`no failure: ${JSON.stringify(result)}`);
					} catch (error) {
						return (error as Error).message;
					}
				};
				const errors = [
					// 187: unreachable reason (120)
					await errorOf(() => ssh(async () => failing(straddle(120, token), null, true)).pathExists("/w/x")),
					// 209: commit check, `rev-parse` of the commit (160)
					await errorOf(() =>
						local(gitRunner("rev-parse", failing(straddle(160, token)))).commitOnTaskBranch({
							worktree: task.worktree,
							branch: task.branch,
							baseSha: task.baseSha,
							hash: "b".repeat(40),
						}),
					),
					// 233: worktree add (200)
					await errorOf(() =>
						local(gitRunner("worktree", failing(straddle(200, token)))).createWorktree({
							repo: "/w/repo",
							worktree: task.worktree,
							branch: task.branch,
						}),
					),
					// 260: remote write (160)
					await errorOf(() => ssh(async () => failing(straddle(160, token))).writeFile("/w/t/a.md", "x")),
					// 307: commit check (160)
					await errorOf(() =>
						local(gitRunner("merge-base", failing(straddle(160, token), 2))).commitOnTaskBranch({
							worktree: task.worktree,
							branch: task.branch,
							baseSha: task.baseSha,
							hash: "b".repeat(40),
						}),
					),
					// 358: diff (160)
					await errorOf(() => local(gitRunner("diff", failing(straddle(160, token)))).branchDiff(task)),
					// 376: docs commit (200)
					await errorOf(() =>
						local(gitRunner("add", failing(straddle(200, token)))).commitDocs({
							worktree: task.worktree,
							taskId: task.taskId,
						}),
					),
					// 426: HEAD read (160)
					await errorOf(() => local(gitRunner("rev-parse", failing(straddle(160, token)))).headOf(task.worktree)),
					// 443: progress lag (160)
					await errorOf(() =>
						local(gitRunner("log", failing(straddle(160, token)))).progressLag({
							worktree: task.worktree,
							taskId: task.taskId,
							progressFile: `${task.worktree}/docs/tasks/${task.taskId}/PROGRESS.md`,
						}),
					),
				];
				// Each error carries the failing output (the filler), and no part of the token.
				expect(errors.filter((error) => !error.includes(FILL.repeat(40)))).toEqual([]);
				expect(errors.filter((error) => error.includes(BODY))).toEqual([]);
			});
		}

		test("land: a git failure line and the handoff reason are masked before their cuts", async () => {
			const worktree = tempDir("jabbu-qa-tuv-wt-");
			const git: GitRunner = async (args) => {
				if (args.includes("symbolic-ref")) return { code: 0, stdout: "refs/heads/task/T-20261120-01\n", stderr: "" };
				if (args.includes("status")) return { code: 128, stdout: "", stderr: straddle(200, JWT, "fatal: ") };
				return { code: 2, stdout: "", stderr: "" };
			};
			const result = await landTask(row({ worktree }), { git } as Partial<TaskLandDeps> as TaskLandDeps);
			expect(result.state).toBe("handoff");
			expectMasked((result as { reason: string }).reason);
		});

		test("land: git patch-id's stderr is masked before its 160-char cut", async () => {
			const repo = tempDir("jabbu-qa-tuv-repo-");
			execFileSync("git", ["init", "-q", repo]);
			// `fatal: ambiguous argument '` (27 chars) comes before the revision in git's message.
			const rev = straddle(160 - 27, SK);
			const error = await gitPatchIds(repo, [rev]).then(
				() => "",
				(e: Error) => e.message,
			);
			expect(error).toContain("git patch-id 실패");
			expectMasked(error);
		});

		test("notify: the read-failure notice masks before its 160-char cut", () => {
			expectMasked(formatReadFailureNotice(row(), 3, straddle(160, JWT)));
			expectMasked(formatReadFailureNotice(row(), 3, straddle(160, SK)));
		});

		test("wiki notes: outcome evidence and commit subjects mask before the clip", () => {
			for (const max of [100, 120, 200, 300]) {
				expectMasked(oneLine(straddle(max - 1, JWT), max));
				expectMasked(oneLine(straddle(max - 1, SK), max));
			}
		});

		test("checker: a malformed commit entry (40) and an unreadable diff (120) mask before their cuts", async () => {
			const meta = {
				taskId: "T-20261120-01",
				hostLabel: "local",
				repo: "/w/repo",
				worktree: "/w/repo-T-20261120-01",
				branch: "task/T-20261120-01",
				agent: "t-20261120-01",
				threadLink: "x",
				registeredAt: 0,
				timezone: "Asia/Seoul",
			};
			const snapshot = acceptanceItems(["기준"]);
			const spec = renderSpec(
				meta,
				{ title: "t", risk: "L2", goal: "g", scope: [], exclusions: [], acceptance: [], repo: meta.repo },
				snapshot,
			).replaceAll("- [ ] AC-", "- [x] AC-");
			const progress = `---\ntask: ${meta.taskId}\nstatus: working\nupdated: 2026-11-20T10:00:00+09:00\ncurrent: S1\nnext: x\nblocked_reason: \n---\n# 단계\n- [x] S1: a | 완료 조건: b | 증거: test\n`;
			const base = { snapshot, spec, progress, commitCheck: async (): Promise<CommitCheck> => "ok" };
			for (const token of [SK, JWT]) {
				const malformed = await checkTask({ ...base, outcome: `## AC-1\n- commit: ${straddle(40, token)}\n` });
				expect(malformed.problems.some((problem) => problem.includes("commit 해시 형식"))).toBe(true);
				for (const problem of malformed.problems) expectMasked(problem);
				const unread = await checkTask({
					...base,
					outcome: "## AC-1\n- test: bun test → 5 pass 0 fail\n",
					integrity: async () => ({ error: straddle(120, token) }),
				});
				expect(unread.problems.some((problem) => problem.includes("diff를 읽지 못해"))).toBe(true);
				for (const problem of unread.problems) expectMasked(problem);
			}
		});

		test("integrity: the excerpt masks before its 120-char cut", () => {
			const diff = [
				"diff --git a/src/a.ts b/src/a.ts",
				"--- a/src/a.ts",
				"+++ b/src/a.ts",
				"@@ -0,0 +1 @@",
				`+${straddle(120, JWT, "// TODO ")}`,
			].join("\n");
			const refusals = classifyLaneCompletion({ summary: "", diff });
			expect(refusals.map((refusal) => refusal.category)).toContain("unfinished_work_marker");
			for (const refusal of refusals) expectMasked(refusal.excerpt);
		});
	});

	describe("검토: 남은 절단·복사 경로", () => {
		test("unmetLines masks a token across its 200-char cut", () => {
			for (const token of [SK, JWT]) {
				const lines = unmetLines([straddle(200, token)]);
				expect(lines).toHaveLength(1);
				expectMasked(lines[0] ?? "");
			}
		});

		test("the reached card's integrity warnings mask before the 200-char cut", () => {
			const judgement = { summary: ["끝"], problems: [], integrityWarnings: [straddle(200, JWT)], checks: [] };
			const card = buildReachedCard(row(), judgement as Partial<TaskJudgement> as TaskJudgement, OWNER);
			expectMasked(card.text);
			expectMasked(card.body ?? "");
		});

		test("export --with-files never copies a file from the home's secrets directory", () => {
			const home = tempDir("jabbu-qatuv-export-");
			const scriptsRoot = join(home, "scripts");
			const secrets = join(home, "secrets");
			mkdirSync(scriptsRoot, { recursive: true });
			mkdirSync(secrets, { recursive: true });
			const script = join(scriptsRoot, "check.sh");
			writeFileSync(script, "#!/bin/sh\nexit 0\n");
			chmodSync(script, 0o755);
			const token = join(secrets, "discord-bot-token");
			writeFileSync(token, `${SK}\n`, { mode: 0o600 });
			// No usable config: the workspace falls back to the home itself (src/cli/monitors.ts).
			const ctx = { scriptsRoot, workspaceDir: home, defaultTimezone: "Asia/Seoul" };
			const ledger = openMonitorLedger(join(home, "jabbu.db"));
			try {
				ledger.addMonitor(
					parseMonitorSpec(
						{
							name: "token check",
							trigger: { kind: "script", command: [script, "--token-file", token], intervalMs: 300_000 },
							instruction: "x",
						},
						ctx,
					),
				);
				const dir = join(home, "export");
				const result = exportMonitors(ledger, dir, ctx, { withFiles: true });
				expect(existsSync(join(dir, "files", "workspace", "secrets", "discord-bot-token"))).toBe(false);
				expect(result.warnings.some((warning) => warning.includes("secrets directory"))).toBe(true);
				expect(existsSync(join(dir, "files", "scripts", "check.sh"))).toBe(true);
			} finally {
				ledger.close();
			}
		});
	});
});
