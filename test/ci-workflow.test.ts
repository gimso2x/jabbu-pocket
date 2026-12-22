import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkRepoHygiene, MAX_BLOB_BYTES } from "../scripts/check-repo-hygiene";
import { failedWslJobs, GATE_JOB, latestWslWarning, mainVerdict, waitVerdict } from "../scripts/main-green";
import { TLC } from "../scripts/tla-check";
import { WINDOWS_SMOKE_BUN_ARGS, WINDOWS_SMOKE_TESTS } from "../scripts/windows-smoke-tests";
import { makeInstallerRunner } from "./helpers/installer-shims";
import { trackedTempDir } from "./helpers/tracked-temp-dir";

// keeps legacy names: asserts the real repository guard in .github/workflows/*.yml
// CI 강화 계약: 워크플로가 조용히 느슨해지지 않게 YAML을 직접 읽어 확인한다.
// 러너에서 실제로 돌려 보는 대신, 고정·권한·경로 필터·설치 경로가 문서한 그대로인지 본다.
type Step = {
	id?: string;
	if?: string;
	uses?: string;
	run?: string;
	name?: string;
	shell?: string;
	env?: Record<string, string>;
	with?: Record<string, unknown>;
	"timeout-minutes"?: number;
	"continue-on-error"?: boolean;
};
const LINUX_CORE_JOB_IDS = ["test-shard", "test-arm64", "e2e-omp-mock", "e2e-omp-mock-arm64"] as const;
const WORKTREE_GUARDED_JOB_IDS = [
	...LINUX_CORE_JOB_IDS,
	"dashboard-smoke",
	"static",
	"test-wsl",
	"test-windows-smoke",
] as const;
const JOB_IDS = [...WORKTREE_GUARDED_JOB_IDS, "test", "finding-gate", "ci-required"] as const;
type JobId = (typeof JOB_IDS)[number];
type Job = {
	name?: string;
	if?: string;
	needs?: string[];
	permissions?: Record<string, string>;
	"runs-on": string;
	"timeout-minutes": number;
	strategy?: { "fail-fast"?: boolean; matrix?: { shard?: number[] } };
	steps: Step[];
};
type Workflow = {
	on: Record<string, unknown>;
	permissions: Record<string, string>;
	env?: Record<string, unknown>;
	concurrency: { group: string; "cancel-in-progress": string | boolean };
	jobs: Record<JobId, Job>;
};
type OmpLatest = {
	on: { schedule: { cron: string }[]; workflow_dispatch: unknown; pull_request: { paths: string[] } };
	permissions: Record<string, string>;
	env?: Record<string, unknown>;
	jobs: Record<string, Job>;
};
type WorkflowLint = {
	on: Record<string, unknown>;
	permissions: Record<string, string>;
	env?: Record<string, unknown>;
	concurrency: { group: string; "cancel-in-progress": string | boolean };
	jobs: Record<string, Job>;
};
type DependencyAudit = {
	on: { schedule: { cron: string }[]; workflow_dispatch: unknown; pull_request: { paths: string[] } };
	permissions: Record<string, string>;
	env?: Record<string, unknown>;
	concurrency: { group: string; "cancel-in-progress": string | boolean };
	jobs: Record<string, Job>;
};
type CompositeAction = {
	name: string;
	description: string;
	runs: { using: string; steps: Step[] };
};

const root = join(import.meta.dir, "..");
const readYaml = (path: string): unknown => Bun.YAML.parse(readFileSync(join(root, path), "utf8"));
const workflow = readYaml(".github/workflows/ci.yml") as Workflow;
const ompLatest = readYaml(".github/workflows/omp-latest.yml") as OmpLatest;
const workflowLint = readYaml(".github/workflows/workflow-lint.yml") as WorkflowLint;
const dependencyAudit = readYaml(".github/workflows/dependency-audit.yml") as DependencyAudit;
const bench = readYaml(".github/workflows/bench.yml") as WorkflowLint;
const nightlyQuality = readYaml(".github/workflows/nightly-quality.yml") as WorkflowLint;
const dependabot = readYaml(".github/dependabot.yml") as {
	version: number;
	updates: {
		"package-ecosystem": string;
		directory: string;
		schedule: { interval: string; day?: string };
		ignore?: { "dependency-name": string; "update-types": string[] }[];
		labels?: string[];
		"open-pull-requests-limit"?: number;
	}[];
};
const setup = readYaml(".github/actions/setup/action.yml") as CompositeAction;
const cleanWorktree = readYaml(".github/actions/check-clean-worktree/action.yml") as CompositeAction;
const bunPin = (
	JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
		packageManager: string;
		engines: { bun: string };
	}
).packageManager.replace(/^bun@/, "");
/** 40자 커밋 고정 + 같은 줄 버전 주석(`@<sha> # v1.2.3`). */
const PINNED = /^[^@\s]+@[0-9a-f]{40}$/;
const WORKFLOW_FILES = [
	".github/workflows/ci.yml",
	".github/workflows/omp-latest.yml",
	".github/workflows/workflow-lint.yml",
	".github/workflows/dependency-audit.yml",
	".github/workflows/bench.yml",
	".github/workflows/nightly-quality.yml",
] as const;
const ACTION_FILES = [".github/actions/setup/action.yml", ".github/actions/check-clean-worktree/action.yml"] as const;

describe("ci.yml", () => {
	test("main pushes are never cancelled; only a newer PR push replaces a PR run", () => {
		// 워크플로 파일에 적힌 GitHub 표현식 원문을 그대로 단언한다(`${`를 포함한 문자열이 정상이다).
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub 표현식 원문 비교
		const group = "ci-${{ github.event_name }}-${{ github.event.pull_request.number || github.run_id }}";
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub 표현식 원문 비교
		const cancel = "${{ github.event_name == 'pull_request' }}";
		expect(workflow.concurrency.group).toBe(group);
		expect(workflow.concurrency["cancel-in-progress"]).toBe(cancel);
	});

	test("the token is read-only and Node 24 JS actions are forced across workflows", () => {
		expect(workflow.permissions).toEqual({ contents: "read" });
		for (const wf of [workflow, ompLatest, workflowLint, dependencyAudit, bench, nightlyQuality]) {
			expect(String(wf.env?.FORCE_JAVASCRIPT_ACTIONS_TO_NODE24)).toBe("true");
		}
	});

	test.each(["test", "ci-required"] as const)(
		"the %s gate script passes only when every job it needs succeeded",
		(id) => {
			const job = workflow.jobs[id];
			const step = job.steps[0];
			const names = Object.keys(step?.env ?? {});
			expect(names).toHaveLength(job.needs?.length ?? 0);
			// GitHub runs a `run` step without `shell` as `bash -e`, which a failure left of `&&` does not stop.
			expect(step?.shell).toBeUndefined();
			const exitCode = (results: Record<string, string>): number =>
				Bun.spawnSync(["bash", "-e", "-c", step?.run ?? ""], { env: { PATH: process.env.PATH, ...results } })
					.exitCode ?? -1;
			const allGreen = Object.fromEntries(names.map((name) => [name, "success"]));
			expect(exitCode(allGreen)).toBe(0);
			for (const name of names) {
				for (const result of ["failure", "cancelled", "skipped"]) {
					expect(exitCode({ ...allGreen, [name]: result }), `${name}=${result}`).not.toBe(0);
				}
			}
		},
	);

	test("no path filter: every PR and every main push runs CI", () => {
		for (const trigger of ["push", "pull_request"] as const) {
			const config = workflow.on[trigger] as Record<string, unknown>;
			expect(config).not.toHaveProperty("paths");
			expect(config).not.toHaveProperty("paths-ignore");
		}
	});

	test("the static job gates on check, knip, hygiene and TLA+ alone (no LOC label gate)", () => {
		expect(workflow.on.pull_request).toEqual({ types: ["opened", "synchronize", "reopened", "edited"] });
		const job = workflow.jobs.static;
		expect(job.permissions).toEqual({ contents: "read" });
		expect(job.steps[0]?.with).toEqual({ "fetch-depth": 0, "persist-credentials": false });
		expect(job.steps.some((step) => step.name === "loc-raise label")).toBe(false);
		const gates = job.steps.find((step) => step.run?.includes("bun run check"));
		expect(gates?.run).toContain("bun run check");
		expect(gates?.run).toContain("bun run knip");
		expect(gates?.run).toContain("bun scripts/check-repo-hygiene.ts");
		expect(gates?.run).toContain("bun scripts/tla-check.ts --strict");
		expect(gates?.env).toBeUndefined();
		for (const id of Object.keys(workflow.jobs) as JobId[]) {
			if (id === "static") continue;
			expect(workflow.jobs[id].permissions).toBeUndefined();
		}
	});

	test.each(JOB_IDS)("job %s runs on a pinned runner image with a timeout", (job) => {
		expect(workflow.jobs[job]["runs-on"]).toMatch(/^(?:ubuntu-\d+\.\d+(?:-arm)?|windows-\d+)$/);
		expect(workflow.jobs[job]["timeout-minutes"]).toBeGreaterThan(0);
	});

	test.each([...WORKFLOW_FILES, ...ACTION_FILES])(
		"every action in %s is pinned to a 40-hex commit with its version noted",
		(file) => {
			const text = readFileSync(join(root, file), "utf8");
			const lines = text.split("\n").filter((line) => line.includes("uses: ") && !line.includes("uses: ./"));
			if (file !== ".github/actions/check-clean-worktree/action.yml") expect(lines.length).toBeGreaterThan(0);
			for (const line of lines) {
				const ref = line
					.replace(/#.*$/, "")
					.trim()
					.replace(/^-\s*uses:\s*|^uses:\s*/, "");
				expect(ref).toMatch(PINNED);
				expect(line).toMatch(/#\s*v[0-9]+\.[0-9]+\.[0-9]+/);
			}
		},
	);

	test("every actions/checkout step disables persist-credentials", () => {
		const workflows: Array<[string, Record<string, Job>]> = [
			["ci.yml", workflow.jobs],
			["omp-latest.yml", ompLatest.jobs],
			["workflow-lint.yml", workflowLint.jobs],
			["dependency-audit.yml", dependencyAudit.jobs],
			["bench.yml", bench.jobs],
			["nightly-quality.yml", nightlyQuality.jobs],
		];
		for (const [file, jobs] of workflows) {
			for (const [jobId, job] of Object.entries(jobs)) {
				const checkouts = job.steps.filter((step) => step.uses?.startsWith("actions/checkout@"));
				for (const step of checkouts) {
					expect(step.with?.["persist-credentials"], `${file}:${jobId}`).toBe(false);
				}
			}
		}
	});

	test("gitleaks comes only from the checksum-verifying installer, never a piped download", () => {
		for (const job of LINUX_CORE_JOB_IDS) {
			const steps = workflow.jobs[job].steps.filter((step) => step.run?.includes("gitleaks"));
			expect(steps.length).toBe(1);
			expect(steps[0]?.run).toContain('bash scripts/ci-install-gitleaks.sh "$RUNNER_TEMP/bin"');
			expect(steps[0]?.run).toContain('echo "JABBU_GITLEAKS=$RUNNER_TEMP/bin/gitleaks" >> "$GITHUB_ENV"');
		}
		const wslInstall = workflow.jobs["test-wsl"].steps.find((step) => step.run?.includes("ci-install-gitleaks.sh"));
		expect(wslInstall?.run).toContain('bash scripts/ci-install-gitleaks.sh "$HOME/.local/bin"');
		expect(wslInstall?.run).toContain('bash scripts/ci-install-bun.sh "$HOME/.bun/bin"');
		for (const wf of [workflow, ompLatest, workflowLint, dependencyAudit]) {
			for (const job of Object.values(wf.jobs)) {
				for (const step of job.steps) expect(step.run ?? "").not.toContain("curl");
			}
		}
	});

	test("all CI jobs keep their structure, hygiene gate, multi-env coverage and clean-worktree guard", () => {
		expect(Object.keys(workflow.jobs)).toEqual([
			"test-shard",
			"test",
			"static",
			"test-arm64",
			"e2e-omp-mock",
			"e2e-omp-mock-arm64",
			"dashboard-smoke",
			"test-wsl",
			"test-windows-smoke",
			"finding-gate",
			"ci-required",
		]);
		expect(workflow.jobs["test-arm64"]["runs-on"]).toBe("ubuntu-24.04-arm");
		expect(workflow.jobs["test-shard"]["runs-on"]).toBe("ubuntu-24.04");
		expect(workflow.jobs.test["runs-on"]).toBe("ubuntu-24.04");
		expect(workflow.jobs["e2e-omp-mock"]["runs-on"]).toBe("ubuntu-24.04");
		expect(workflow.jobs["e2e-omp-mock-arm64"]["runs-on"]).toBe("ubuntu-24.04-arm");
		// The dashboard smoke runs on every PR and main push (no `if`), uploads nothing, and ends with the guard.
		const smoke = workflow.jobs["dashboard-smoke"];
		expect(smoke["runs-on"]).toBe("ubuntu-24.04");
		expect(smoke.if).toBeUndefined();
		expect(smoke.needs).toBeUndefined();
		expect(smoke.strategy).toBeUndefined();
		expect(smoke.steps[0]?.with).toEqual({ "persist-credentials": false });
		expect(smoke.steps.map((step) => step.run ?? step.uses)).toEqual([
			expect.stringContaining("actions/checkout@"),
			"./.github/actions/setup",
			expect.stringContaining('bun run ui-smoke -- --out "$RUNNER_TEMP/ui-smoke"'),
			"./.github/actions/check-clean-worktree",
		]);
		expect(smoke.steps.some((step) => step.uses?.startsWith("actions/upload-artifact@"))).toBe(false);
		expect(smoke.steps.some((step) => step.run?.includes("curl"))).toBe(false);

		expect(workflow.jobs["test-wsl"]["runs-on"]).toBe("windows-2025");
		expect(workflow.jobs["test-wsl"].if).toBe("github.event_name != 'pull_request'");
		expect(workflow.jobs["test-windows-smoke"]["runs-on"]).toBe("windows-2025");
		expect(workflow.jobs["ci-required"]["runs-on"]).toBe("ubuntu-24.04");
		const finding = workflow.jobs["finding-gate"];
		expect(finding["runs-on"]).toBe("ubuntu-24.04");
		expect(finding.if).toBe("github.event_name == 'pull_request'");
		expect(finding.steps[0]?.with).toEqual({ "fetch-depth": 0, "persist-credentials": false });
		expect(finding.steps.map((step) => step.run ?? step.uses)).toEqual([
			expect.stringContaining("actions/checkout@"),
			"./.github/actions/setup",
			'bun scripts/check-finding-gate.ts --event "$GITHUB_EVENT_PATH"',
		]);
		// The suite is sharded across 4 runners while the static gates + TLA+ run beside it in parallel.
		for (const jobId of ["test-shard", "test-arm64", "test-wsl"] as const) {
			expect(workflow.jobs[jobId].strategy).toEqual({ "fail-fast": false, matrix: { shard: [1, 2, 3, 4] } });
		}
		expect(workflow.jobs["test-shard"].steps.map((step) => step.run ?? step.uses)).toEqual([
			expect.stringContaining("actions/checkout@"),
			"./.github/actions/setup",
			expect.stringContaining("ci-install-gitleaks.sh"),
			'bun test --parallel=4 --shard="$SHARD/4"',
			"./.github/actions/check-clean-worktree",
		]);
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub 표현식 원문 비교
		expect(workflow.jobs.test.if).toBe("${{ always() }}");
		expect(workflow.jobs.test.needs).toEqual(["test-shard"]);
		expect(workflow.jobs.test.steps[0]?.run).toContain('test "$TEST_SHARD_RESULT" = success');
		expect(workflow.jobs.static["runs-on"]).toBe("ubuntu-24.04");
		expect(workflow.jobs.static.needs).toBeUndefined();
		expect(workflow.jobs.static.steps.map((step) => step.run ?? step.uses)).toEqual([
			expect.stringContaining("actions/checkout@"),
			"./.github/actions/setup",
			expect.stringContaining("actions/setup-java@"),
			expect.stringContaining("actions/cache/restore@"),
			expect.stringContaining("bun scripts/tla-check.ts --strict"),
			expect.stringContaining("actions/cache/save@"),
			"./.github/actions/check-clean-worktree",
		]);
		// arm64 keeps both halves in one sharded job (static gates on shard 1 only), without the TLA+ models.
		const gateRuns = ["bun run check", "bun run knip", "bun scripts/check-repo-hygiene.ts"];
		expect(workflow.jobs["test-arm64"].steps.slice(0, 3)).toEqual(workflow.jobs["test-shard"].steps.slice(0, 3));
		expect(workflow.jobs["test-arm64"].steps.slice(3, 6).map((step) => step.run)).toEqual(gateRuns);
		expect(workflow.jobs["test-arm64"].steps.slice(3, 6).every((step) => step.if === "matrix.shard == 1")).toBe(true);
		expect(workflow.jobs["test-arm64"].steps.slice(3, 6).some((step) => step.env !== undefined)).toBe(false);
		expect(workflow.jobs["test-arm64"].steps.slice(6)).toEqual(workflow.jobs["test-shard"].steps.slice(3));
		const staticParallel = workflow.jobs.static.steps.find((step) => step.run?.includes("bun run check"))?.run ?? "";
		for (const cmd of gateRuns) expect(staticParallel).toContain(cmd);
		expect(workflow.jobs["e2e-omp-mock-arm64"].steps).toEqual(workflow.jobs["e2e-omp-mock"].steps);

		const wslSteps = workflow.jobs["test-wsl"].steps;
		const wslSetups = wslSteps.filter((step) => step.uses?.startsWith("Vampire/setup-wsl@"));
		const [setupWsl, retryWsl] = wslSetups;
		// 멈춘 설치는 단계 상한에서 끊고 한 번만 다시 한다. 두 번째 실패는 잡을 실패시킨다.
		expect(wslSetups).toHaveLength(2);
		expect(setupWsl).toMatchObject({ id: "wsl", "continue-on-error": true });
		expect(retryWsl).toEqual({
			if: "steps.wsl.outcome == 'failure'",
			uses: setupWsl?.uses,
			"timeout-minutes": setupWsl?.["timeout-minutes"],
			with: setupWsl?.with,
		});
		expect(wslSteps.find((step) => step.run?.includes("wsl --unregister"))?.if).toBe("steps.wsl.outcome == 'failure'");
		expect(setupWsl?.with).toMatchObject({
			distribution: "Ubuntu-24.04",
			"wsl-version": "2",
			"use-cache": "false",
			"wsl-shell-user": "runner",
		});
		expect(String(setupWsl?.with?.["wsl-conf"])).toContain("systemd=true");
		const wslRunStep = wslSteps.find((step) => step.run?.includes("bun test --parallel=4"));
		expect(wslRunStep?.env?.WSLENV).toBe("SHARD");
		const wslRuns = wslSteps.map((step) => step.run ?? "");
		expect(wslRuns.some((run) => run.includes("ci-install-bun.sh"))).toBe(true);
		expect(wslRuns.some((run) => run.includes("ci-install-gitleaks.sh"))).toBe(true);
		for (const cmd of [...gateRuns, 'bun test --parallel=4 --shard="$SHARD/4"']) {
			expect(wslRuns.some((run) => run.includes(cmd))).toBe(true);
		}

		expect(workflow.jobs["test-windows-smoke"].steps.map((step) => step.run ?? step.uses)).toEqual([
			expect.stringContaining("actions/checkout@"),
			"./.github/actions/setup",
			"bun run check",
			"bun run knip",
			"bun scripts/check-repo-hygiene.ts",
			"bun scripts/windows-smoke-tests.ts",
			"./.github/actions/check-clean-worktree",
		]);

		for (const job of WORKTREE_GUARDED_JOB_IDS) {
			const clean = workflow.jobs[job].steps.at(-1);
			expect(clean?.uses).toBe("./.github/actions/check-clean-worktree");
			expect(clean?.if).toBe("always() && !cancelled()");
		}
		const required = workflow.jobs["ci-required"];
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub 표현식 원문 비교
		expect(required.if).toBe("${{ always() }}");
		expect(required.needs).toEqual(["test-shard", "static", "e2e-omp-mock", "dashboard-smoke"]);
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub 표현식 원문 비교
		const TEST = "${{ needs.test-shard.result }}";
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub 표현식 원문 비교
		const STATIC = "${{ needs.static.result }}";
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub 표현식 원문 비교
		const E2E = "${{ needs.e2e-omp-mock.result }}";
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub 표현식 원문 비교
		const DASHBOARD_SMOKE = "${{ needs.dashboard-smoke.result }}";
		const gateEnv = {
			TEST_RESULT: TEST,
			STATIC_RESULT: STATIC,
			E2E_RESULT: E2E,
			DASHBOARD_SMOKE_RESULT: DASHBOARD_SMOKE,
		};
		expect(required.steps[0]?.env).toEqual(gateEnv);
		expect(Object.keys(required.steps[0]?.env ?? {})).toEqual([
			"TEST_RESULT",
			"STATIC_RESULT",
			"E2E_RESULT",
			"DASHBOARD_SMOKE_RESULT",
		]);
	});

	test("the static job installs temurin 21, runs TLA+ strictly, and caches tla2tools with main-only save", () => {
		const steps = workflow.jobs.static.steps;
		const java = steps.find((step) => step.uses?.startsWith("actions/setup-java@"));
		expect(java?.with).toEqual({ distribution: "temurin", "java-version": "21" });
		const check = steps.findIndex((step) => step.run?.includes("bun scripts/tla-check.ts --strict"));
		expect(check).toBeGreaterThan(steps.indexOf(java as Step));
		const restore = steps[check - 1];
		expect(restore?.uses).toContain("actions/cache/restore@");
		expect(restore?.id).toBe("tla-cache");
		expect(restore?.with?.path).toBe(`~/.cache/jabbu-pocket/tla2tools-${TLC.tag}.jar`);
		expect(restore?.with?.key).toBe(`tla2tools-${TLC.tag}-${TLC.sha256}`);
		const save = steps[check + 1];
		expect(save?.uses).toContain("actions/cache/save@");
		expect(save?.if).toContain("refs/heads/main");
		expect(save?.if).toContain("pull_request");
		expect(save?.if).toContain("tla-cache.outputs.cache-hit != 'true'");
		const others = [...LINUX_CORE_JOB_IDS, "dashboard-smoke", "test", "test-wsl", "test-windows-smoke"];
		for (const job of others as JobId[])
			expect(workflow.jobs[job].steps.some((step) => step.run?.includes("tla-check"))).toBe(false);
	});

	test("e2e-omp-mock installs the npm latest omp, caches it by version, saves only on main, and never sets --omp-only", () => {
		const text = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
		expect(text).not.toContain("--omp-only");
		const steps = workflow.jobs["e2e-omp-mock"].steps;
		const at = (needle: string) => steps.findIndex((step) => step.run?.includes(needle));
		const resolveAt = at("npm view");
		const installAt = at("JABBU_OMP_EXECUTABLE=");
		// omp-latest.yml's daily run must judge the same version the same way.
		expect(steps[resolveAt]?.run).toBe(
			ompLatest.jobs["omp-latest"]?.steps.find((step) => step.run?.includes("npm view"))?.run as string,
		);
		expect(steps[installAt]?.run).toContain("@oh-my-pi/pi-coding-agent@$JABBU_OMP_EXPECT_VERSION");
		expect(steps[installAt]?.run).toContain('dir="$RUNNER_TEMP/');
		expect(resolveAt).toBeGreaterThanOrEqual(0);
		expect(resolveAt).toBeLessThan(steps.findIndex((step) => step.id === "omp-host-cache"));
		expect(resolveAt).toBeLessThan(installAt);
		const restore = steps.find((step) => step.uses?.includes("actions/cache/restore@"));
		const save = steps.find((step) => step.uses?.includes("actions/cache/save@"));
		expect(restore?.id).toBe("omp-host-cache");
		expect(restore?.with?.path).toBe("~/.cache/jabbu-omp-host-bun");
		expect(String(restore?.with?.key)).toContain("env.JABBU_OMP_EXPECT_VERSION");
		expect(save?.if).toContain("refs/heads/main");
		expect(save?.if).toContain("omp-host-cache.outputs.cache-hit != 'true'");
	});

	test("every setup-action job installs dependencies through the shared setup action", () => {
		for (const job of [...LINUX_CORE_JOB_IDS, "dashboard-smoke", "test-windows-smoke"] as const)
			expect(workflow.jobs[job].steps.some((step) => step.uses === "./.github/actions/setup")).toBe(true);
	});

	test("ci-install-bun.sh pins the same Bun version as package.json", () => {
		const installer = readFileSync(join(root, "scripts/ci-install-bun.sh"), "utf8");
		expect(installer).toContain(`VERSION=${bunPin}\n`);
	});

	test("WINDOWS_SMOKE_TESTS is non-empty, sorted, deduplicated, and points to existing test files", () => {
		expect(WINDOWS_SMOKE_TESTS.length).toBeGreaterThan(0);
		expect([...WINDOWS_SMOKE_TESTS]).toEqual([...WINDOWS_SMOKE_TESTS].sort());
		expect(new Set(WINDOWS_SMOKE_TESTS).size).toBe(WINDOWS_SMOKE_TESTS.length);
		for (const file of WINDOWS_SMOKE_TESTS) {
			expect(file).toMatch(/^test\/.*\.test\.ts$/);
			expect(existsSync(join(root, file)), file).toBe(true);
		}
	});

	test("the Windows smoke runner raises the per-test timeout above Bun's 5,000ms default", () => {
		expect(WINDOWS_SMOKE_BUN_ARGS[0]).toBe("test");
		expect(WINDOWS_SMOKE_BUN_ARGS).toContain("--parallel=3");
		// 데몬을 띄우는 시험과 느린 러너의 파일 로드가 기본 5,000ms를 넘겨 가끔 실패했다(test-wsl 잡은 15,000ms).
		const timeoutArg = WINDOWS_SMOKE_BUN_ARGS.find((arg) => arg.startsWith("--timeout="));
		expect(timeoutArg).toBeDefined();
		const timeoutMs = Number(timeoutArg?.slice("--timeout=".length));
		expect(timeoutMs).toBeGreaterThanOrEqual(15_000);
		expect(timeoutMs).toBeLessThanOrEqual(60_000);
		const source = readFileSync(join(root, "scripts/windows-smoke-tests.ts"), "utf8");
		expect(source).toContain("...WINDOWS_SMOKE_BUN_ARGS");
	});

	test("the e2e-omp-mock job checks its fixtures before running the real omp e2e", () => {
		const runs = workflow.jobs["e2e-omp-mock"].steps.map((step) => step.run ?? "").filter((run) => run !== "");
		const check = runs.findIndex((run) => run.includes("bun src/dev/check-test-fixtures.ts"));
		const e2e = runs.findIndex((run) => run.includes("test/omp-mock.e2e.test.ts"));
		expect(check).toBeGreaterThanOrEqual(0);
		expect(check).toBeLessThan(e2e);
		const e2eStep = workflow.jobs["e2e-omp-mock"].steps.find((step) => step.run?.includes("test/omp-mock.e2e.test.ts"));
		expect(e2eStep?.env).toEqual({ JABBU_E2E_OMP_MOCK: "1" });
	});
});

describe("omp-latest.yml", () => {
	const job = ompLatest.jobs["omp-latest"] as Job;
	const stepRun = (needle: string) => job.steps.find((step) => step.run?.includes(needle));

	test("runs daily, on demand and on PRs touching only its own inputs", () => {
		expect(ompLatest.on.schedule).toEqual([{ cron: "30 18 * * *" }]);
		expect(ompLatest.on).toHaveProperty("workflow_dispatch");
		expect(ompLatest.on.pull_request.paths.sort()).toEqual(
			[
				".github/workflows/omp-latest.yml",
				"src/dev/check-test-fixtures.ts",
				"test/omp-mock.e2e.test.ts",
				"test/omp-unanswered-tool-call.test.ts",
			].sort(),
		);
		expect(Object.keys(ompLatest.on).sort()).toEqual(["pull_request", "schedule", "workflow_dispatch"]);
	});

	test("one read-only job with a fork schedule guard, timeout and the shared setup action", () => {
		expect(ompLatest.permissions).toEqual({ contents: "read" });
		expect(Object.keys(ompLatest.jobs)).toEqual(["omp-latest"]);
		expect(job.if).toBe("github.event_name != 'schedule' || github.repository == 'gimso2x/jabbu-pocket'");
		expect(job["runs-on"]).toBe("ubuntu-24.04");
		expect(job["timeout-minutes"]).toBeGreaterThan(0);
		expect(job.steps.some((step) => step.uses === "./.github/actions/setup")).toBe(true);
	});

	test("resolves the npm latest as an exact x.y.z without curl and installs only that version", () => {
		const resolve = stepRun("npm view");
		expect(resolve?.run).toContain("@oh-my-pi/pi-coding-agent");
		expect(resolve?.run).toContain("JABBU_OMP_EXPECT_VERSION");
		expect(resolve?.run).toContain("^[0-9]+\\.[0-9]+\\.[0-9]+$");
		const install = stepRun("JABBU_OMP_EXECUTABLE");
		expect(install?.run).toContain("@oh-my-pi/pi-coding-agent@$JABBU_OMP_EXPECT_VERSION");
		expect(install?.run).toContain("$RUNNER_TEMP");
		for (const step of job.steps) expect(step.run ?? "").not.toContain("curl");
	});

	test("checks the expected version, then runs exactly the two mock e2e files and fails on any skip", () => {
		const runs = job.steps.map((step) => step.run ?? "");
		const check = runs.findIndex((run) => run.includes("bun src/dev/check-test-fixtures.ts --omp-only"));
		const e2e = runs.findIndex((run) => run.includes("test/omp-mock.e2e.test.ts"));
		expect(check).toBeGreaterThanOrEqual(0);
		expect(check).toBeLessThan(e2e);
		const step = job.steps[e2e];
		expect(step?.env).toEqual({ JABBU_E2E_OMP_MOCK: "1" });
		expect(step?.run).toContain("bun test test/omp-mock.e2e.test.ts test/omp-unanswered-tool-call.test.ts");
		expect(step?.run).not.toContain("omp-rpc.contract");
		expect(step?.run).toContain("set -o pipefail");
		expect(step?.run).toContain("[1-9][0-9]* pass$");
		expect(step?.run).toContain("[0-9]+ skip$");
		expect(runs.some((run) => run.includes("gitleaks"))).toBe(false);
	});
});

describe("workflow-lint.yml", () => {
	test("restricts workflow permissions and configures zizmor and actionlint", () => {
		expect(workflowLint.permissions).toEqual({});
		expect(Object.keys(workflowLint.jobs)).toEqual(["zizmor", "actionlint"]);
		const zizmorJob = workflowLint.jobs.zizmor as Job;
		expect(zizmorJob.permissions).toEqual({ contents: "read" });
		const zizmorStep = zizmorJob.steps.find((step) => step.uses?.startsWith("zizmorcore/zizmor-action@"));
		expect(zizmorStep?.with).toEqual({
			inputs: ".github",
			"advanced-security": false,
			annotations: true,
			"min-confidence": "high",
			"min-severity": "high",
		});
		const actionlintJob = workflowLint.jobs.actionlint as Job;
		expect(actionlintJob.permissions).toEqual({ contents: "read" });
		const runs = actionlintJob.steps.map((step) => step.run ?? "");
		expect(runs.some((run) => run.includes('bash scripts/ci-install-actionlint.sh "$RUNNER_TEMP/bin"'))).toBe(true);
		expect(runs.some((run) => run.includes("awk"))).toBe(true);
		expect(runs.some((run) => run.includes('"$RUNNER_TEMP/bin/actionlint"'))).toBe(true);
	});
});

describe("dependency-audit.yml", () => {
	test("audits root production and dev dependencies daily with a fork schedule guard", () => {
		expect(dependencyAudit.permissions).toEqual({ contents: "read" });
		expect(dependencyAudit.on.schedule).toEqual([{ cron: "23 22 * * *" }]);
		expect(dependencyAudit.on.pull_request.paths).toEqual([".github/workflows/dependency-audit.yml"]);
		const auditJob = dependencyAudit.jobs.audit as Job;
		expect(auditJob.if).toBe("github.event_name != 'schedule' || github.repository == 'gimso2x/jabbu-pocket'");
		expect(auditJob["runs-on"]).toBe("ubuntu-24.04");
		expect(auditJob["timeout-minutes"]).toBeGreaterThan(0);
		const bunStep = auditJob.steps.find((step) => step.uses?.startsWith("oven-sh/setup-bun@"));
		expect(bunStep?.with?.["bun-version-file"]).toBe("package.json");
		expect(auditJob.steps.some((step) => step.run === "bun audit --audit-level=high")).toBe(true);
	});
});

describe("bench.yml", () => {
	test("reports main vs PR from one read-only job and never gates the PR", () => {
		expect(bench.permissions).toEqual({ contents: "read" });
		expect(Object.keys(bench.jobs)).toEqual(["bench"]);
		const job = bench.jobs.bench as Job;
		expect(job["runs-on"]).toMatch(/^ubuntu-\d+\.\d+$/);
		expect(job["timeout-minutes"]).toBeGreaterThan(0);
		expect(readFileSync(join(root, ".github/workflows/bench.yml"), "utf8")).not.toContain("continue-on-error");
		const runs = job.steps.map((step) => step.run ?? "").join("\n");
		expect(runs).toContain("bun run bench");
		expect(runs).toContain("scripts/bench/harness-report.ts");
	});
});

describe("nightly-quality.yml", () => {
	test("runs random-seed PBT and UI smoke nightly with a fork guard and read-only token", () => {
		expect(nightlyQuality.permissions).toEqual({ contents: "read" });
		expect(Object.keys(nightlyQuality.jobs)).toEqual(["pbt-nightly", "fuzz-hotspots", "ui-smoke", "soak-nightly"]);
		const pbt = nightlyQuality.jobs["pbt-nightly"] as Job;
		const fuzz = nightlyQuality.jobs["fuzz-hotspots"] as Job;
		const ui = nightlyQuality.jobs["ui-smoke"] as Job;
		const soak = nightlyQuality.jobs["soak-nightly"] as Job;
		for (const job of [pbt, fuzz, ui, soak]) {
			expect(job.if).toBe("github.event_name != 'schedule' || github.repository == 'gimso2x/jabbu-pocket'");
			expect(job["runs-on"]).toBe("ubuntu-24.04");
			expect(job["timeout-minutes"]).toBeGreaterThan(0);
			expect(job.steps.some((step) => step.uses === "./.github/actions/setup")).toBe(true);
			expect(job.steps.at(-1)?.uses).toBe("./.github/actions/check-clean-worktree");
		}
		expect(
			pbt.steps.some((step) => step.run?.includes("JABBU_PROP_SEED=") && step.run?.includes("bun run test:prop")),
		).toBe(true);
		expect(fuzz.steps.some((step) => step.run?.includes("scripts/hotspot-review.ts"))).toBe(true);
		expect(ui.steps.some((step) => step.run?.includes("bun run ui-smoke"))).toBe(true);
		expect(ui.steps.some((step) => step.uses?.startsWith("actions/upload-artifact@"))).toBe(true);
		expect(soak.steps.some((step) => step.run?.includes("scripts/soak.ts"))).toBe(true);
	});
});

describe("dependabot.yml", () => {
	const find = (ecosystem: string, directory: string) =>
		dependabot.updates.find((u) => u["package-ecosystem"] === ecosystem && u.directory === directory);

	test("github-actions and bun directories are all declared weekly on Monday", () => {
		expect(dependabot.version).toBe(2);
		const keys = dependabot.updates.map((u) => `${u["package-ecosystem"]} ${u.directory}`).sort();
		expect(keys).toEqual(["bun /", "github-actions /", "github-actions /.github/actions/setup"].sort());
		for (const update of dependabot.updates) {
			expect(update.schedule).toEqual({ interval: "weekly", day: "monday" });
			expect(update["open-pull-requests-limit"]).toBe(5);
			expect(update).not.toHaveProperty("labels");
		}
	});

	test("bun updates skip semver-major", () => {
		expect(find("bun", "/")?.ignore).toEqual([
			{ "dependency-name": "*", "update-types": ["version-update:semver-major"] },
		]);
	});
});

describe("setup action", () => {
	test("reads the Bun version from package.json where packageManager is pinned", () => {
		expect(setup.name.length).toBeGreaterThan(0);
		expect(setup.description.length).toBeGreaterThan(0);
		expect(setup.runs.using).toBe("composite");
		expect(bunPin).toMatch(/^\d+\.\d+\.\d+$/);
		expect(setup.runs.steps[0]?.uses).toContain("setup-bun@");
		expect(setup.runs.steps[0]?.with?.["bun-version-file"]).toBe("package.json");
	});

	test("the cache key carries runner.arch so x64 and arm64 native packages never share a cache", () => {
		expect(String(setup.runs.steps[1]?.with?.key)).toContain("runner.arch");
	});

	test("restores cache with restore-keys, retries install on cache corruption, and saves only on main", () => {
		const restore = setup.runs.steps[1];
		expect(restore?.id).toBe("bun-cache");
		expect(restore?.uses).toContain("actions/cache/restore@");
		expect(restore?.with?.path).toBe("~/.bun/install/cache");
		expect(String(restore?.with?.key)).toContain("hashFiles('bun.lock')");
		expect(String(restore?.with?.key)).toContain("-bun-root-");
		expect(String(restore?.with?.["restore-keys"])).toContain("runner.arch");
		expect(String(restore?.with?.["restore-keys"])).toContain("-bun-root-");

		const install = setup.runs.steps[2];
		expect(install?.shell).toBe("bash");
		expect(install?.run).toContain("bun install --frozen-lockfile");
		expect(install?.run).toContain("--cache-dir=");

		const save = setup.runs.steps[3];
		expect(save?.uses).toContain("actions/cache/save@");
		expect(save?.if).toContain("refs/heads/main");
		expect(save?.if).toContain("pull_request");
		expect(save?.if).toContain("bun-cache.outputs.cache-hit != 'true'");
		expect(save?.with?.path).toBe("~/.bun/install/cache");
	});
});

describe("check-clean-worktree action", () => {
	test("checks tracked and untracked files via git status --porcelain=v1", () => {
		expect(cleanWorktree.name).toBe("check-clean-worktree");
		expect(cleanWorktree.runs.using).toBe("composite");
		const step = cleanWorktree.runs.steps[0];
		expect(step?.shell).toBe("bash");
		expect(step?.run).toContain("git -C");
		expect(step?.run).toContain("status --porcelain=v1 --untracked-files=normal");
	});
});

describe("scripts/check-repo-hygiene.ts", () => {
	test("flags oversized blobs and conflict markers while allowing allowlisted blobs and binary NUL files", () => {
		const dir = mkdtempSync(join(tmpdir(), "jabbu-hygiene-"));
		try {
			writeFileSync(join(dir, "ok.txt"), "clean line\n");
			writeFileSync(join(dir, "big.txt"), "a".repeat(200));
			const markers = ["<".repeat(7), "=".repeat(7), ">".repeat(7)];
			writeFileSync(join(dir, "conflict.txt"), `ok\n${markers[0]} HEAD\n${markers[1]}\n${markers[2]} main\n`);
			writeFileSync(join(dir, "binary.bin"), Buffer.from([0, 1, 2, ...Buffer.from(`\n${markers[0]}\n`)]));

			expect(MAX_BLOB_BYTES).toBe(512_000);
			expect(checkRepoHygiene(dir, ["ok.txt"])).toEqual([]);

			const hits = checkRepoHygiene(dir, ["ok.txt", "big.txt", "conflict.txt", "binary.bin"], { maxBytes: 100 });
			expect(hits).toEqual([
				"blob-size: big.txt (200B > 100B)",
				"conflict-marker: conflict.txt:2",
				"conflict-marker: conflict.txt:3",
				"conflict-marker: conflict.txt:4",
			]);

			const allowlisted = checkRepoHygiene(dir, ["big.txt"], {
				maxBytes: 100,
				allowLarge: new Set(["big.txt"]),
			});
			expect(allowlisted).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("repository paths the CI files point at", () => {
	test("every scripts/, test/, src/ and .github/ path in the workflows, actions and PR template exists", () => {
		const files = [...WORKFLOW_FILES, ...ACTION_FILES, ".github/pull_request_template.md"];
		const missing: string[] = [];
		for (const file of files) {
			const text = readFileSync(join(root, file), "utf8");
			for (const token of text.match(/(?<![\w./-])(?:scripts|test|src|\.github)\/[\w./-]*[\w-]/g) ?? [])
				if (!existsSync(join(root, token))) missing.push(`${file}: ${token}`);
		}
		expect(missing).toEqual([]);
	});
});

// bun·gitleaks 설치 스크립트: CI는 태그 설치나 파이프 다운로드 대신 고정 버전을
// 받아 체크섬을 확인한 바이트만 설치한다. 외부 호출(curl·timeout·sleep·sha256sum·unzip/tar)은 PATH 앞 shim으로 대신한다.
describe.skipIf(process.platform === "win32")("ci-install", () => {
	const scratch: string[] = [];
	afterAll(() => {
		for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	const tempDir = (prefix: string): string => trackedTempDir(scratch, prefix);

	const installers = [
		{
			name: "ci-install-bun",
			bin: "bun",
			archiveBytes: "zip-bytes",
			extractShim: {
				name: "unzip",
				body: `member=""; dir=""; prev=""
for a in "$@"; do
  if [ "$prev" = "-d" ]; then dir=$a;
  elif [ "\${a#*/}" = "bun" ]; then member=$a; fi
  prev=$a
done
mkdir -p "$dir/$(dirname "$member")"
printf '#!/bin/sh\\nexit 0\\n' > "$dir/$member"\n`,
			},
			archiveName: "bun.zip",
			sha: "a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e",
			arm64Label: "aarch64",
			arm64Asset: "bun-v1.5.0/bun-linux-aarch64.zip",
			arm64NotAsset: "bun-linux-x64",
			arm64Sha: "24f0230bcb70747cf48920197a22ba4e057d67636381a3a764b6a77f7062f159",
			x64Asset: "bun-v1.5.0/bun-linux-x64.zip",
			x64NotAsset: "bun-linux-aarch64",
			extractCmd: "unzip ",
		},
		{
			name: "ci-install-gitleaks",
			bin: "gitleaks",
			archiveBytes: "tarball-bytes",
			extractShim: {
				name: "tar",
				body: `dir=""; prev=""
for a in "$@"; do [ "$prev" = "-C" ] && dir=$a; prev=$a; done
printf '#!/bin/sh\\nexit 0\\n' > "$dir/gitleaks"; chmod +x "$dir/gitleaks"\n`,
			},
			archiveName: "gitleaks.tar.gz",
			sha: "a65b5253807a68ac0cafa4414031fd740aeb55f54fb7e55f386acb52e6a840eb",
			arm64Label: "arm64",
			arm64Asset: "gitleaks_8.28.0_linux_arm64.tar.gz",
			arm64NotAsset: "linux_x64",
			arm64Sha: "eff65261156100e5d94a6b3dec313d532fddfe19ae1590bf7a2b4f2699128356",
			x64Asset: "gitleaks_8.28.0_linux_x64.tar.gz",
			x64NotAsset: "linux_arm64",
			extractCmd: "tar ",
		},
	];

	describe.each(installers)("$name", (row) => {
		const script = resolve(import.meta.dir, "..", "scripts", `${row.name}.sh`);
		const binPrefix = `${row.bin}-bin-`;
		const binPath = (binDir: string): string => join(binDir, row.bin);

		/** Run the installer with the shims first on PATH. */
		const install = makeInstallerRunner({
			script,
			prefix: row.bin,
			archiveBytes: row.archiveBytes,
			extractShim: row.extractShim,
			dirs: scratch,
		});

		const leftovers = (binDir: string): string[] =>
			readdirSync(binDir).filter((name) => name.startsWith(`.${row.bin}-download`));

		test.each([0, 2])("installs only verified bytes after %s transient failures", (failTimes) => {
			const binDir = tempDir(binPrefix);
			const result = install(binDir, { FAIL_TIMES: String(failTimes), FAIL_EXIT: "1" });
			expect(result.code).toBe(0);
			expect(readFileSync(binPath(binDir), "utf8")).toContain("exit 0");
			// Every byte that got installed came from an archive the checksum step saw.
			expect(result.log).toContain("sha256sum -c -");
			expect(result.stdin).toContain(row.sha);
			expect(result.stdin).toContain(row.archiveName);
			// Retries back off 20 then 40 seconds.
			const sleeps = result.log.split("\n").filter((line) => line.startsWith("sleep "));
			expect(sleeps).toEqual(failTimes === 0 ? [] : ["sleep 20", "sleep 40"].slice(0, failTimes));
			expect(leftovers(binDir)).toEqual([]);
		});

		test.each([1, 124])("bounds retries and cleans partial bytes on download exit %s", (failExit) => {
			const binDir = tempDir(binPrefix);
			writeFileSync(binPath(binDir), "previous");
			const result = install(binDir, { FAIL_TIMES: "9", FAIL_EXIT: String(failExit) });
			expect(result.code).toBe(22);
			// Three attempts, two waits, then give up without touching the installed binary.
			expect(result.log.split("\n").filter((line) => line.startsWith("curl ")).length).toBe(3);
			expect(result.log.split("\n").filter((line) => line.startsWith("sleep "))).toEqual(["sleep 20", "sleep 40"]);
			expect(readFileSync(binPath(binDir), "utf8")).toBe("previous");
			expect(leftovers(binDir)).toEqual([]);
		});

		test.each(["aarch64", "arm64"])(
			`arm64 (%s) downloads the ${row.arm64Label} asset and verifies its own checksum`,
			(arch) => {
				const binDir = tempDir(binPrefix);
				const result = install(binDir, {}, arch);
				expect(result.code).toBe(0);
				expect(result.log).toContain(row.arm64Asset);
				expect(result.log).not.toContain(row.arm64NotAsset);
				expect(result.stdin).toContain(row.arm64Sha);
				expect(readFileSync(binPath(binDir), "utf8")).toContain("exit 0");
			},
		);

		test("x86_64 downloads the x64 asset", () => {
			const result = install(tempDir(binPrefix), {}, "x86_64");
			expect(result.log).toContain(row.x64Asset);
			expect(result.log).not.toContain(row.x64NotAsset);
		});

		test.each(["armv7l", "riscv64", "i686"])("unsupported architecture %s fails before any download", (arch) => {
			const binDir = tempDir(binPrefix);
			const result = install(binDir, {}, arch);
			expect(result.code).not.toBe(0);
			expect(result.err).toContain(arch);
			expect(result.log).not.toContain("curl ");
			expect(existsSync(binPath(binDir))).toBe(false);
		});

		test("checksum rejection preserves the existing binary and cleans the download", () => {
			const binDir = tempDir(binPrefix);
			writeFileSync(binPath(binDir), "previous");
			const result = install(binDir, { SHA_OK: "0" });
			expect(result.code).not.toBe(0);
			expect(result.log).not.toContain(row.extractCmd);
			expect(readFileSync(binPath(binDir), "utf8")).toBe("previous");
			expect(leftovers(binDir)).toEqual([]);
		});

		test("a missing BIN_DIR argument prints usage instead of installing somewhere", () => {
			const p = Bun.spawnSync(["bash", script], { stdout: "pipe", stderr: "pipe" });
			expect(p.exitCode).toBe(2);
			expect(new TextDecoder().decode(p.stderr).trim()).toBe(`usage: ${row.name}.sh BIN_DIR`);
		});
	});
});

const job = (name: string, status: string, conclusion = "") => ({ name, status, conclusion });

describe("main-green", () => {
	test("ci-required가 성공으로 끝났으면 비필수 job이 실패해도 초록이다", () => {
		expect(mainVerdict([job("test-wsl", "completed", "failure"), job(GATE_JOB, "completed", "success")])).toBe("green");
	});

	test("경고 대상은 실패·시간 초과로 끝난 test-wsl 샤드뿐이다(취소·성공·진행 중·다른 job 실패는 제외)", () => {
		const jobs = [
			job("test-wsl", "completed", "failure"),
			job("test-wsl (1)", "completed", "failure"),
			job("test-wsl (2)", "completed", "timed_out"),
			job("test-wsl (3)", "completed", "cancelled"),
			job("test-wsl (4)", "completed", "success"),
			job("test-wsl (5)", "in_progress"),
			job("test-wsl-extra", "completed", "failure"),
			job("test-windows-smoke", "completed", "failure"),
			job(GATE_JOB, "completed", "success"),
		];
		expect(failedWslJobs(jobs)).toEqual(["test-wsl", "test-wsl (1)", "test-wsl (2)"]);
		expect(failedWslJobs([job("test-wsl (1)", "completed", "success")])).toEqual([]);
	});

	test("latestWslWarning은 완료 실행 없음·같은 실행 재사용·조회 실패를 안전하게 처리한다", () => {
		const currentJobs = [job("test-wsl (2)", "completed", "failure")];
		// 완료된 실행 없음
		expect(
			latestWslWarning(
				"10",
				currentJobs,
				() => undefined,
				() => [],
			),
		).toBeUndefined();
		// 같은 실행이면 readJobs를 다시 부르지 않고 currentJobs를 재사용한다
		let readCalled = 0;
		const reused = latestWslWarning(
			"10",
			currentJobs,
			() => ({ databaseId: 10, headSha: "abcdef123456", url: "https://example.invalid/10" }),
			() => {
				readCalled++;
				return [];
			},
		);
		expect(readCalled).toBe(0);
		expect(reused).toContain("abcdef1");
		expect(reused).toContain("test-wsl (2)");
		// 다른 완료 실행이면 readJobs로 조회한다
		const other = latestWslWarning(
			"10",
			[],
			() => ({ databaseId: 9, headSha: "1234567890ab", url: "https://example.invalid/9" }),
			() => [job("test-wsl (4)", "completed", "timed_out")],
		);
		expect(other).toContain("1234567");
		expect(other).toContain("test-wsl (4)");
		// 조회 예외는 무시하고 undefined를 반환해 판정 종료 코드를 바꾸지 않는다
		expect(
			latestWslWarning(
				"10",
				currentJobs,
				() => {
					throw new Error("gh failed");
				},
				() => [],
			),
		).toBeUndefined();
	});

	test("ci-required가 실패·취소로 끝났으면 빨강이다", () => {
		expect(mainVerdict([job(GATE_JOB, "completed", "failure")])).toBe("red");
		expect(mainVerdict([job(GATE_JOB, "completed", "cancelled")])).toBe("red");
	});

	test("ci-required가 없거나 안 끝났으면 아직 판정하지 않는다", () => {
		expect(mainVerdict([job("test", "completed", "success")])).toBe("pending");
		expect(mainVerdict([job(GATE_JOB, "in_progress")])).toBe("pending");
	});

	test("--wait은 ci-required가 끝난 뒤 비필수 job이 아직 돌아도 바로 돌아온다", async () => {
		const first = { jobs: [job("test", "in_progress"), job(GATE_JOB, "queued")], url: "u" };
		const settled = { jobs: [job("test-wsl", "in_progress"), job(GATE_JOB, "completed", "success")], url: "u" };
		let reads = 0;
		const read = () => (reads++ === 0 ? first : settled);
		const view = await waitVerdict(read, 1);
		expect(mainVerdict(view.jobs)).toBe("green");
		expect(reads).toBe(2);
	});

	test("--wait은 ci-required가 빨강이면 그대로 돌려준다", async () => {
		let reads = 0;
		const read = () => {
			reads++;
			return { jobs: [job(GATE_JOB, "completed", "failure")], url: "u" };
		};
		const view = await waitVerdict(read, 1);
		expect(mainVerdict(view.jobs)).toBe("red");
		expect(reads).toBe(1);
	});
});
