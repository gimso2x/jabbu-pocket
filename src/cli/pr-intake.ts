// `jabbu-pocket pr-intake`: open PR를 리뷰 → 수정 → 머지 순으로 한 번 훑는 명령(§UP-07). 기본은 dry-run이고,
// --apply일 때만 코멘트·수정·머지 호출과 상태 파일(<home>/pr-intake-records.json) 저장이 일어난다. GitHub 접근은
// gh CLI를 감싼 기본 포트로 하며, 테스트는 deps.ports로 가짜 GitHub을 주입하고 deps.stdout으로 출력을 가로챈다.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { writeFileAtomic } from "../atomic-write";
import type { ProcRunner } from "../lanes/pr";
import { defaultPrTools, githubRepoOfUrl, isGithubRepo } from "../lanes/pr";
import type { PrIntakeCandidate } from "../pr/intake-order";
import { flattenOneLine } from "../pr/intake-order";
import type { PrIntakePorts } from "../pr/intake-runner";
import { runIntakeSweep } from "../pr/intake-runner";
import { PR_INTAKE_STATES, type PrIntakeRecord, type PrIntakeState } from "../pr/intake-state";
import { PR_INTAKE_USAGE } from "./usage";

/** 이 체크아웃(src/cli/pr-intake.ts → 저장소 뿌리): 기본 포트의 git·gh가 일할 cwd. */
const REPO_ROOT = resolve(import.meta.dir, "..", "..");

/** `pr-intake`의 선택 의존성: ports로 가짜 GitHub을 주입하고, stdout으로 출력 줄을 가로챈다. */
export interface PrIntakeCliDeps {
	ports?: () => Promise<PrIntakePorts>;
	stdout?: (line: string) => void;
	/** `--repo`가 없을 때 origin을 읽는 git. 테스트는 체크아웃의 실제 원격 대신 가짜를 준다. */
	git?: ProcRunner;
}

/** 객체로 온 JSON 값을 기록으로만 받는다. 배열과 원시값은 버린다. */
const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** 7개 인테이크 상태 중 하나인지 좁힌다. */
const isPrIntakeState = (value: string): value is PrIntakeState =>
	(PR_INTAKE_STATES as readonly string[]).includes(value);

/**
 * 상태 파일 내용을 행마다 검증한다: pr(양의 정수)·state(7개 중 하나)·fixRounds(0 이상 정수)·
 * headSha·reviewCursor(문자열). 어긋난 행이나 중복 pr 행은 파일명과 행 번호를 들어 던진다
 * (조용한 오판보다 스윕 전체 중단이 낫다). reason·updatedAt은 전이 때 다시 찍히므로 없어도 빈 문자열로 둔다.
 */
export function validateIntakeRecords(parsed: unknown, recordsPath: string): readonly PrIntakeRecord[] {
	if (!Array.isArray(parsed)) throw new Error(`pr-intake 상태 파일이 배열이 아니다: ${recordsPath}`);
	const seen = new Set<number>();
	return parsed.map((row, index) => {
		const where = `${recordsPath} 행 ${index}`;
		const record = asRecord(row);
		if (record === undefined) throw new Error(`pr-intake 상태 파일 ${where}가 객체가 아니다`);
		if (typeof record.pr !== "number" || !Number.isInteger(record.pr) || record.pr <= 0) {
			throw new Error(`pr-intake 상태 파일 ${where}의 pr이 양의 정수가 아니다`);
		}
		if (typeof record.state !== "string" || !isPrIntakeState(record.state)) {
			throw new Error(`pr-intake 상태 파일 ${where}의 state가 7개 상태 중 하나가 아니다: ${record.state}`);
		}
		if (typeof record.fixRounds !== "number" || !Number.isInteger(record.fixRounds) || record.fixRounds < 0) {
			throw new Error(`pr-intake 상태 파일 ${where}의 fixRounds가 0 이상의 정수가 아니다`);
		}
		if (typeof record.headSha !== "string" || typeof record.reviewCursor !== "string") {
			throw new Error(`pr-intake 상태 파일 ${where}의 headSha·reviewCursor가 문자열이 아니다`);
		}
		if (seen.has(record.pr)) throw new Error(`pr-intake 상태 파일 ${where}에 pr ${record.pr}이(가) 중복된다`);
		seen.add(record.pr);
		return {
			pr: record.pr,
			state: record.state,
			fixRounds: record.fixRounds,
			headSha: record.headSha,
			reviewCursor: record.reviewCursor,
			// r58 P1이 두는 마지막 미해결 수: 있으면 그대로 실어 나른다(없으면 진전으로 본다).
			...(typeof record.unresolvedReviews === "number" && record.unresolvedReviews >= 0
				? { unresolvedReviews: record.unresolvedReviews }
				: {}),
			reason: typeof record.reason === "string" ? record.reason : "",
			updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : "",
		};
	});
}

/**
 * statusCheckRollup의 conclusion들로 체크 상태를 판정한다: 하나라도 실패면 fail, null(진행 중)·대기면 pending,
 * 전부 통과 계열이면 pass, 그 외(빈 배열 포함)는 unknown.
 */
const checksStateOf = (rollup: unknown): PrIntakeCandidate["checksState"] => {
	if (!Array.isArray(rollup) || rollup.length === 0) return "unknown";
	const conclusions = rollup.map((item) => asRecord(item)?.conclusion);
	if (
		conclusions.some(
			(conclusion) =>
				typeof conclusion === "string" && ["FAILURE", "TIMED_OUT", "STARTUP_FAILURE"].includes(conclusion),
		)
	) {
		return "fail";
	}
	if (
		conclusions.some(
			(conclusion) =>
				conclusion === null ||
				(typeof conclusion === "string" && ["PENDING", "IN_PROGRESS", "QUEUED"].includes(conclusion)),
		)
	) {
		return "pending";
	}
	if (
		conclusions.every(
			(conclusion) => typeof conclusion === "string" && ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(conclusion),
		)
	)
		return "pass";
	return "unknown";
};

/** `gh pr list`의 JSON 항목 하나를 인테이크 후보로 옮긴다. 꼴이 맞지 않는 항목은 버린다. */
const candidateOf = (entry: unknown): PrIntakeCandidate | undefined => {
	const record = asRecord(entry);
	if (record === undefined || typeof record.number !== "number" || typeof record.title !== "string") return undefined;
	const labels = Array.isArray(record.labels)
		? record.labels
				.map((label) => asRecord(label)?.name)
				.filter((name): name is string => typeof name === "string" && name !== "")
		: [];
	return {
		pr: record.number,
		title: record.title,
		isDraft: record.isDraft === true,
		labels,
		checksState: checksStateOf(record.statusCheckRollup),
		headSha: typeof record.headRefOid === "string" ? record.headRefOid : "",
	};
};

/** gh 호출 한 번: 실패는 stderr 꼬리 한 줄만 이름을 대고 던진다. 원문 전체를 밖으로 내보지 않는다. */
const ghText = async (gh: ProcRunner, argv: string[], label: string): Promise<string> => {
	const result = await gh(argv, { cwd: REPO_ROOT, signal: new AbortController().signal });
	if (result.code !== 0) {
		const tail =
			result.stderr
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line !== "")
				.at(-1) ?? `exit ${result.code}`;
		throw new Error(`${label} 실패: ${tail.slice(0, 200)}`);
	}
	return result.stdout;
};

/** gh 호출의 stdout을 JSON으로 읽는다. 깨진 JSON은 이름을 대고 던진다. 객체·배열 판정은 호출자가 한다. */
const ghJson = async (gh: ProcRunner, argv: string[], label: string): Promise<unknown> => {
	const stdout = await ghText(gh, argv, label);
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch (error) {
		throw new Error(`${label} 출력을 JSON으로 읽지 못했다: ${error instanceof Error ? error.message : String(error)}`);
	}
	return parsed;
};

/** 리뷰 스레드 목록을 한 번에 요약한다: 미해결 수·가장 큰 코멘트 id·스레드별 리뷰 텍스트. */
export function summarizeReviewThreads(threadNodes: readonly unknown[]): {
	unresolvedReviews: number;
	reviewCursor: string;
	reviewText: string;
} {
	let unresolvedReviews = 0;
	let maxCommentId = 0;
	const threadTexts: string[] = [];
	for (const thread of threadNodes) {
		const threadRecord = asRecord(thread);
		if (threadRecord === undefined) continue;
		const commentsWrapper = asRecord(threadRecord.comments);
		const comments =
			commentsWrapper === undefined ? [] : Array.isArray(commentsWrapper.nodes) ? commentsWrapper.nodes : [];
		for (const comment of comments) {
			const id = asRecord(comment)?.databaseId;
			if (typeof id === "number" && Number.isSafeInteger(id) && id > maxCommentId) maxCommentId = id;
		}
		if (threadRecord.isResolved === true) continue;
		unresolvedReviews++;
		// 스레드마다 첫 코멘트(지적 본문)와 마지막 코멘트를 함께 모은다: 마지막 스레드의 꼬리만 남기지 않는다.
		const first = comments.length > 0 ? asRecord(comments[0]) : undefined;
		const last = comments.length > 0 ? asRecord(comments[comments.length - 1]) : undefined;
		const firstBody = typeof first?.body === "string" ? first.body : "";
		const lastBody = typeof last?.body === "string" ? last.body : "";
		const text = lastBody !== "" && lastBody !== firstBody ? `${firstBody} / ${lastBody}` : firstBody;
		if (text !== "") threadTexts.push(text);
	}
	return {
		unresolvedReviews,
		reviewCursor: maxCommentId > 0 ? String(maxCommentId) : "",
		reviewText: threadTexts.join(" | "),
	};
}

/** gh CLI로 만든 기본 포트. pushFix는 수정 커밋을 만들지 않는다(ports 주입으로 확장한다). */
const defaultPorts = (repo: string, limit: number, recordsPath: string): PrIntakePorts => ({
	listPrs: async () => {
		const parsed = await ghJson(
			defaultPrTools.gh,
			[
				"pr",
				"list",
				"--repo",
				repo,
				"--state",
				"open",
				"--limit",
				String(limit),
				"--json",
				"number,title,isDraft,labels,headRefOid,statusCheckRollup",
			],
			"gh pr list",
		);
		if (!Array.isArray(parsed)) throw new Error("gh pr list 출력이 배열 JSON이 아니다");
		return parsed.map(candidateOf).filter((candidate): candidate is PrIntakeCandidate => candidate !== undefined);
	},
	getPrDetail: async (pr) => {
		const view = asRecord(
			await ghJson(
				defaultPrTools.gh,
				["pr", "view", String(pr), "--repo", repo, "--json", "headRefOid,mergeStateStatus,statusCheckRollup"],
				`gh pr view ${pr}`,
			),
		);
		if (view === undefined) throw new Error(`gh pr view ${pr} 출력이 객체 JSON이 아니다`);
		// 리뷰 스레드의 해소 여부는 REST에 없다(gh api repos/.../pulls/N/threads는 404). GraphQL reviewThreads로 읽는다.
		const [owner = "", name = ""] = repo.split("/");
		if (owner === "" || name === "") throw new Error(`repo를 owner/name으로 나누지 못했다: ${repo}`);
		// 스레드는 first:100 단위로 끝까지 읽는다(잘리면 미해결 리뷰를 과소 집계해 머지 게이트를 통과시킨다).
		// 코멘트는 스레드마다 최신 100개(last:100)만 읽어 커서가 가장 새 코멘트를 보게 한다.
		const threadNodes: unknown[] = [];
		let threadAfter: string | undefined;
		for (;;) {
			const afterVar = threadAfter === undefined ? "" : ", $threadAfter: String";
			const afterArg = threadAfter === undefined ? "" : ", after: $threadAfter";
			const response = asRecord(
				await ghJson(
					defaultPrTools.gh,
					[
						"api",
						"graphql",
						"-f",
						`query=query($owner:String!,$name:String!,$number:Int!${afterVar}){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100${afterArg}){pageInfo{hasNextPage endCursor} nodes{isResolved comments(last:100){nodes{databaseId body}}}}}}}`,
						"-F",
						`owner=${owner}`,
						"-F",
						`name=${name}`,
						"-F",
						`number=${pr}`,
						...(threadAfter === undefined ? [] : ["-F", `threadAfter=${threadAfter}`]),
					],
					`gh api reviewThreads ${pr}`,
				),
			);
			if (response === undefined) throw new Error(`gh api reviewThreads ${pr} 출력이 객체 JSON이 아니다`);
			const data = asRecord(response.data);
			const repository = data === undefined ? undefined : asRecord(data.repository);
			const pullRequest = repository === undefined ? undefined : asRecord(repository.pullRequest);
			const reviewThreads = pullRequest === undefined ? undefined : asRecord(pullRequest.reviewThreads);
			if (reviewThreads === undefined) throw new Error(`gh api reviewThreads ${pr} 응답에 reviewThreads가 없다`);
			const pageNodes = reviewThreads.nodes;
			if (!Array.isArray(pageNodes)) throw new Error(`gh api reviewThreads ${pr} 응답에 reviewThreads.nodes가 없다`);
			threadNodes.push(...pageNodes);
			const pageInfo = asRecord(reviewThreads.pageInfo);
			const endCursor = pageInfo?.endCursor;
			if (
				pageInfo?.hasNextPage !== true ||
				typeof endCursor !== "string" ||
				endCursor === "" ||
				endCursor === threadAfter
			)
				break;
			threadAfter = endCursor;
		}
		const summary = summarizeReviewThreads(threadNodes);
		return {
			pr,
			headSha: typeof view.headRefOid === "string" ? view.headRefOid : "",
			// 머지 가능은 CLEAN일 때만 본다: UNKNOWN은 "모른다"를 "된다"로 해석하지 않고,
			// BLOCKED·DRAFT·DIRTY도 머지를 시도하지 않는다.
			mergeable: view.mergeStateStatus === "CLEAN",
			mergeUnknown: view.mergeStateStatus === "UNKNOWN",
			checksPass: checksStateOf(view.statusCheckRollup) === "pass",
			...summary,
		};
	},
	postComment: async (pr, text) => {
		// ProcRunner는 stdin을 연결하지 않으므로 --body-file - 대신 임시 파일로 본문을 넘긴다(lanes/pr.ts와 같은 방식).
		const dir = mkdtempSync(join(tmpdir(), "jabbu-printake-"));
		const bodyPath = join(dir, "comment.md");
		try {
			writeFileSync(bodyPath, text, { mode: 0o600 });
			await ghText(
				defaultPrTools.gh,
				["pr", "comment", String(pr), "--repo", repo, "--body-file", bodyPath],
				`gh pr comment ${pr}`,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
	canPushFix: false,
	pushFix: async () => {
		throw new Error("pr-intake 기본 포트는 수정 커밋을 만들지 않는다(ports 주입으로 확장)");
	},
	mergePr: async (pr) => {
		await ghText(defaultPrTools.gh, ["pr", "merge", String(pr), "--repo", repo, "--squash"], `gh pr merge ${pr}`);
	},
	now: () => new Date().toISOString(),
	loadRecords: async () => {
		let text: string;
		try {
			text = readFileSync(recordsPath, "utf8");
		} catch (error) {
			// 아직 상태 파일이 없는 첫 실행은 빈 저장소로 시작한다. 다른 읽기 오류는 위로 올린다.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		const parsed: unknown = JSON.parse(text);
		return validateIntakeRecords(parsed, recordsPath);
	},
	saveRecords: async (records) => {
		writeFileAtomic(recordsPath, `${JSON.stringify(records, null, "\t")}\n`);
	},
});

/** `jabbu-pocket pr-intake`의 진입점. 사용법 오류는 2, gh·port 오류는 1, 성공은 0. */
export async function prIntakeCommand(args: string[], homeDir: string, deps?: PrIntakeCliDeps): Promise<number> {
	const write =
		deps?.stdout ??
		((line: string): void => {
			process.stdout.write(`${line}\n`);
		});
	const { values } = parseArgs({
		args,
		options: {
			repo: { type: "string" },
			limit: { type: "string" },
			apply: { type: "boolean" },
			"dry-run": { type: "boolean" },
			help: { type: "boolean" },
		},
	});
	if (values.help === true) {
		write(PR_INTAKE_USAGE);
		return 0;
	}
	if (values.apply === true && values["dry-run"] === true) {
		process.stderr.write("pr-intake: --apply와 --dry-run은 함께 쓸 수 없다 (jabbu-pocket pr-intake --help)\n");
		return 2;
	}
	const dryRun = values.apply !== true;
	const limit = Number.parseInt(values.limit ?? "50", 10);
	if (!Number.isInteger(limit) || limit <= 0) {
		process.stderr.write("pr-intake: --limit은 양의 정수여야 한다 (jabbu-pocket pr-intake --help)\n");
		return 2;
	}
	let repo = values.repo;
	if (repo !== undefined && !isGithubRepo(repo)) {
		process.stderr.write(`pr-intake: --repo는 owner/name 형태여야 한다: ${repo} (jabbu-pocket pr-intake --help)\n`);
		return 2;
	}
	let repoFromOrigin = false;
	if (repo === undefined) {
		const remote = await (deps?.git ?? defaultPrTools.git)(["remote", "get-url", "origin"], {
			cwd: REPO_ROOT,
			signal: new AbortController().signal,
		});
		repo = remote.code === 0 ? githubRepoOfUrl(remote.stdout.trim()) : undefined;
		if (repo === undefined) {
			process.stderr.write(
				"pr-intake: --repo가 필요하다(이 체크아웃의 origin 원격에서 GitHub 저장소를 읽지 못했다) (jabbu-pocket pr-intake --help)\n",
			);
			return 2;
		}
		repoFromOrigin = true;
	}
	if (repoFromOrigin) {
		process.stderr.write(
			`pr-intake: --repo가 없어 이 체크아웃의 origin에서 저장소를 가져왔다: ${repo} (자동 머지 전에 대상을 확인하라)\n`,
		);
	}
	const ports =
		deps?.ports !== undefined ? await deps.ports() : defaultPorts(repo, limit, join(homeDir, "pr-intake-records.json"));
	try {
		const sweep = await runIntakeSweep(ports, { autoMerge: true }, { dryRun });
		for (const outcome of sweep.results) {
			write(`pr-intake pr=${outcome.pr} state=${outcome.state} action=${outcome.action} reason=${outcome.reason}`);
		}
		write(
			`pr_intake_done dry_run=${dryRun ? 1 : 0} merged=${sweep.merged} blocked=${sweep.blocked} skipped=${sweep.skipped} reviewed=${sweep.reviewed} fixed=${sweep.fixed} errors=${sweep.errors}`,
		);
		return 0;
	} catch (error) {
		write(`pr_intake_error ${flattenOneLine(error instanceof Error ? error.message : String(error))}`);
		return 1;
	}
}
