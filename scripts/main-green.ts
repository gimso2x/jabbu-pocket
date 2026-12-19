// main 초록 게이트: PR을 연달아 머지할 때 직전 머지의 main CI(필수 job을 묶는 `ci-required`)가 초록인지 본다.
// 사용: `bun scripts/main-green.ts [--wait]`. 종료 코드 0 초록, 1 빨강, 2 아직 결과 없음(`--wait`이면 `ci-required`가 끝날 때까지 기다린다).
// 모든 job이 끝난 가장 최근 main 실행에서 비필수 `test-wsl`이 실패했으면 경고 한 줄을 stderr에 내고, 종료 코드는 바꾸지 않는다.

/** 필수 job(`test`·`static`·`e2e-omp-mock`·`dashboard-smoke`)을 묶어 판정하는 CI job 이름. */
export const GATE_JOB = "ci-required";

export type MainVerdict = "green" | "red" | "pending";

interface Job {
	name: string;
	status: string;
	conclusion: string;
}

/** main push 실행의 job 목록에서 `ci-required` 결과를 판정한다. job이 아직 없거나 안 끝났으면 `pending`. */
export function mainVerdict(jobs: readonly Job[]): MainVerdict {
	const gate = jobs.find((job) => job.name === GATE_JOB);
	if (gate === undefined || gate.status !== "completed") return "pending";
	return gate.conclusion === "success" ? "green" : "red";
}

const WSL_JOB_NAME = /^test-wsl(?: \(\d+\))?$/;

/** 비필수 `test-wsl` 샤드 가운데 실패·시간 초과로 끝난 job 이름. 새 push에 밀린 `cancelled`는 회귀가 아니라 넣지 않는다. */
export function failedWslJobs(jobs: readonly Job[]): string[] {
	return jobs
		.filter(
			(job) =>
				WSL_JOB_NAME.test(job.name) &&
				job.status === "completed" &&
				(job.conclusion === "failure" || job.conclusion === "timed_out"),
		)
		.map((job) => job.name);
}

interface CompletedRun {
	databaseId: number;
	headSha: string;
	url: string;
}

/** 가장 최근 완료된 main 실행의 `test-wsl` 실패 경고 한 줄을 만든다. 조회 실패 시 판정에 영향을 주지 않고 `undefined`를 돌려준다. */
export function latestWslWarning(
	currentRun: string,
	currentJobs: readonly Job[],
	listDone: () => CompletedRun | undefined,
	readJobs: (runId: string) => readonly Job[],
): string | undefined {
	try {
		const done = listDone();
		if (done === undefined) return undefined;
		const doneId = String(done.databaseId);
		const jobs = doneId === currentRun ? currentJobs : readJobs(doneId);
		const failed = failedWslJobs(jobs);
		if (failed.length === 0) return undefined;
		return `[main-green] 경고: main ${done.headSha.slice(0, 7)}의 ${failed.join(", ")} 실패 — 비필수라 판정에는 안 넣지만 WSL 회귀일 수 있다 (${done.url})`;
	} catch {
		return undefined;
	}
}

const POLL_GAP_MS = 30_000;

/** `ci-required` 판정이 나올 때까지 30초 간격으로 다시 읽는다. 비필수 job(`test-wsl` 등)이 남아 돌아도 기다리지 않는다. */
export async function waitVerdict<T extends { jobs: readonly Job[] }>(read: () => T, gapMs = POLL_GAP_MS): Promise<T> {
	for (;;) {
		const view = read();
		if (mainVerdict(view.jobs) !== "pending") return view;
		await Bun.sleep(gapMs);
	}
}

function gh(args: string[]): string {
	const proc = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
	if (proc.exitCode !== 0) throw new Error(`gh ${args.join(" ")} 실패(rc=${proc.exitCode}): ${proc.stderr.toString().trim()}`);
	return proc.stdout.toString().trim();
}

const RUN_APPEAR_TRIES = 12;
const RUN_APPEAR_GAP_MS = 10_000;

async function findRun(sha: string, wait: boolean): Promise<string | undefined> {
	for (let attempt = 0; attempt < (wait ? RUN_APPEAR_TRIES : 1); attempt++) {
		if (attempt > 0) await Bun.sleep(RUN_APPEAR_GAP_MS);
		const filter = ["--workflow", "ci", "--branch", "main", "--event", "push", "--commit", sha, "-L", "1"];
		const id = gh(["run", "list", ...filter, "--json", "databaseId", "-q", ".[0].databaseId // empty"]);
		if (id !== "") return id;
	}
	return undefined;
}

if (import.meta.main) {
	const wait = process.argv.includes("--wait");
	const sha = gh(["api", "repos/{owner}/{repo}/commits/main", "-q", ".sha"]);
	const short = sha.slice(0, 7);
	const run = await findRun(sha, wait);
	if (run === undefined) {
		console.error(`[main-green] main ${short}의 CI 실행이 아직 없습니다`);
		process.exit(2);
	}
	const read = () => JSON.parse(gh(["run", "view", run, "--json", "jobs,url"])) as { jobs: Job[]; url: string };
	let view = read();
	if (wait && mainVerdict(view.jobs) === "pending") view = await waitVerdict(read);
	const verdict = mainVerdict(view.jobs);
	// test-wsl은 ci-required보다 늦게 끝나 이번 실행에서는 대개 아직 돈다. 모든 job이 끝난 가장 최근 main 실행을 본다.
	const doneFilter = ["--workflow", "ci", "--branch", "main", "--event", "push", "--status", "completed", "-L", "1"];
	const wslWarning = latestWslWarning(
		run,
		view.jobs,
		() => (JSON.parse(gh(["run", "list", ...doneFilter, "--json", "databaseId,headSha,url"])) as CompletedRun[])[0],
		(doneId) => (JSON.parse(gh(["run", "view", doneId, "--json", "jobs"])) as { jobs: Job[] }).jobs,
	);
	if (wslWarning !== undefined) console.warn(wslWarning);
	const label = { green: "초록", red: "빨강 — main을 고치는 PR만 머지한다", pending: "아직 도는 중" }[verdict];
	console.log(`[main-green] main ${short} ${GATE_JOB}: ${label} (${view.url})`);
	process.exit({ green: 0, red: 1, pending: 2 }[verdict]);
}
