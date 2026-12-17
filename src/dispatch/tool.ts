import { join } from "node:path";
import type { DispatchHostConfig, DispatchPoolConfig, WorkerAgyConfig } from "../config";
import type { LaneLandRepoConfig } from "../config-validate";
import type { LaneModelTier, LaneModelTiers } from "../model-tiers";
import { type FreezeState, frozenMessage } from "../ops/freeze";
import type { RemoteProbeCache } from "../ops/remote-capacity";
import type { PromptLanguage } from "../prompt-language";
import { redact } from "../redact";
import type { ApprovalDetail, ApprovalResult } from "../safety/approval";
import { scanHandoffBrief } from "../safety/handoff-risk";
import type { HostToolDef } from "../safety/host-tools";
import { headlessFloorsPrompt } from "../safety/prompt";
import { contextMapFile, skillMapNote, soulFilesOf } from "../safety/prompt-files";
import type { WorkerPromptInput } from "../store/db-rows";
import { agyOccupant, resumeTask, type TaskDispatchDeps, taskSummaryLine } from "../tasks/dispatch";
import { parseTaskSpecInput, TASK_ID_PATTERN } from "../tasks/docs";
import { followupTask } from "../tasks/followup";
import type { TaskRow } from "../tasks/ledger";
import { runtimeFor } from "../tasks/runtime";
import { hasSshOmpHost, isSshOmpHost } from "../tasks/ssh-omp-runtime";
import { resolveAgyWorker, resolveWorkerTier, type WorkerTier } from "../tasks/worker-tier";
import { skipExhaustedSpecTier } from "../tasks/worker-tier-quota";
import { type BoardLinkResolver, boardCardLink, type HerdrBoardConfig } from "./board";
import { MAX_TASK_BYTES, OWNER_NAME_PATTERN } from "./omp";
import { dispatchNewTaskSpec, remoteHostDispatch } from "./remote-dispatch";
import { secretsCwdProblem } from "./secrets-cwd";
import { runSimpleWithOffload } from "./simple-remote";
import { ENQUEUE_ON_FULL_SCHEMA, TASK_SPEC_SCHEMA } from "./task-spec-schema";
import { WORKER_CALL_TIMEOUT_MS } from "./worker-status";

export interface DispatchToolDeps {
	originKey: string;
	ompExecutable: string;
	promptLanguage?: PromptLanguage;
	/** Config `ompProfile` of the simple `omp -p` run (absent: the inherited agent dir). */
	ompProfile?: string;
	/** Config `ompConfigOverlay`: the simple `omp -p` run's `--config` (absent: none). */
	ompConfigOverlay?: string;
	homeDir: string;
	workspaceDir: string;
	/** Config `dispatchPool`, read at every dispatch call (live on reload). */
	dispatchPool?: () => DispatchPoolConfig | undefined;
	/** Remote dispatch targets (hub fleet pattern, ssh herdr), config `dispatchHosts` read at every call (live on reload). */
	dispatchHosts?: () => Record<string, DispatchHostConfig> | undefined;
	/** Config `lanes.land`, read for remote repository fallback mappings when auto-picking a host. */
	laneLand?: () => Record<string, LaneLandRepoConfig> | undefined;
	/** Test seam: remote probe cache override. */
	probeCache?: RemoteProbeCache;
	/** Config `workerOmpArgs`: extra omp arguments of local herdr workers (remote ones take their host's `ompArgs`). */
	workerOmpArgs?: string[];
	/** Config `lanes.models`, read at every new [TASK] (a reload applies to the next one); absent → no `--model`. */
	laneModels?: () => LaneModelTiers | undefined;
	/** Config `workerAgy`, read at every new [TASK] and agy start; absent → `taskSpec.worker: "agy"` runs on omp. */
	workerAgy?: () => WorkerAgyConfig | undefined;
	/** Config `hostTools.extraDenyCommands`, read at every call (live on reload); fail-closed ahead of approval cards. */
	extraDenyCommands?: () => readonly string[] | undefined;
	/** Test seam: process runner override. */
	run?: import("../omp/process-runner-types").ProcessRunner;
	/** herdr-web-ui task board (`config.herdrBoard`): started agents get a card link; absent → no links. */
	herdrBoard?: HerdrBoardConfig;
	/** [TASK] state docs (`taskSpec`); absent → `taskSpec` is refused and dispatch is exactly the plain flow. */
	tasks?: Omit<
		TaskDispatchDeps,
		| "originKey"
		| "workspaceDir"
		| "dispatchHosts"
		| "workerOmpArgs"
		| "workerAgy"
		| "extraDenyCommands"
		| "secretsDir"
		| "run"
		| "log"
		| "boardLink"
		| "recordPrompt"
	>;
	/** Freeze switch (`<home>/FROZEN`): while it returns a state every call is refused before any command runs. */
	frozen?: () => FreezeState | undefined;
	/** Config `herdr`: present → remote hosts and agy workers work (herdr is optional); local [TASK] workers run headless (`tasks.headless`). */
	herdr?: { bin?: string };
	/** Keeps every prompt a worker took for the dashboard's 마지막 지시 (`Store.recordWorkerPrompt`); absent → nothing kept. */
	recordPrompt?: (input: WorkerPromptInput) => void;
	/** Owner approval card for a high_risk brief (herdr or simple); absent → such a brief is refused (`no_approver`). */
	approve?: (summary: string, detail: ApprovalDetail, signal?: AbortSignal) => Promise<ApprovalResult>;
	log: {
		info(event: string, fields?: Record<string, unknown>): void;
		warn(event: string, fields?: Record<string, unknown>): void;
	};
}

/** With no worker runtime (no herdr and no headless port) the tool is simple-only: no host, name, cwd or taskSpec in what the model sees. */
const SIMPLE_ONLY_DESCRIPTION =
	"태스크를 실행 계층에 넘긴다. `omp -p`로 한 번 실행하고 최종 출력을 돌려준다(10분 상한). 판단 기준: 조사·분석·회고·체크처럼 한 번의 답으로 끝나는 일은 세션에서 직접 하거나 이 도구로 넘긴다.";
const SIMPLE_ONLY_PARAMETERS = {
	type: "object",
	properties: { task: { type: "string", description: "실행할 작업 지시(그 자체로 완결된 지시문)" } },
	required: ["task"],
	additionalProperties: false,
};
/** @public The one statement of the long-work route; only the `jabbu_dispatch` description carries it. */
export const LONG_WORK_ROUTE =
	"오래 걸리거나 여러 단계인 구현의 기본 길은 이 도구의 worker(+taskSpec)다. 다른 저장소의 구현도 worker로 보낸다(taskSpec.repo에 그 저장소). jabbu_work_start(작업 레인, 이 대화의 도구 목록에 있을 때만 쓸 수 있다)는 오너가 레인을 달라고 했거나 그 일이 오너와 주고받을 스레드를 따로 가져야 할 때만 쓴다. 결과를 GitHub PR로 내보내야 하는 일(externalPr)은 레인만 할 수 있어 레인으로 간다.";
const HERDR_OFF_MESSAGE = "herdr가 꺼져 있어 simple만 쓸 수 있습니다(원격 host·agy 워커는 herdr가 필요합니다)";
/** A [TASK] agent's name (its TASKID, lowercased); an ad hoc local start never takes one. */
const TASK_AGENT_NAME = new RegExp(TASK_ID_PATTERN.source, "i");
const taskNameStartRefusal = (name: string): string =>
	`TASKID 꼴 이름(${name})으로는 새 에이전트를 시작하지 않습니다. [TASK] 작업은 taskSpec으로 등록하거나 재개하세요`;
/** A brief the handoff risk scan found nothing in (or a call with no brief): the result goes out unchanged. */
const CLEAR_GATE = { suffix: "", approved: false };

/** Why `task` cannot go to a child as one argument (a control character other than tab/newline, or too long); else undefined. */
function taskTextProblem(task: string): string | undefined {
	for (const char of task) {
		const code = char.codePointAt(0) as number;
		if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f)
			return "task에 제어문자가 들어 있습니다(NUL 등). 지시문에서 빼고 다시 보내세요";
	}
	const bytes = Buffer.byteLength(task);
	return bytes > MAX_TASK_BYTES
		? `task가 너무 깁니다(${bytes}바이트, 상한 ${MAX_TASK_BYTES}). 파일로 저장하고 경로를 넘기세요`
		: undefined;
}

/** `taskSpec.worker` taken off the raw spec (the four documents never carry it): `"agy"` or absent. */
function takeWorkerKind(raw: unknown): { worker: "agy" | undefined; rest: unknown } {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw) || !Object.hasOwn(raw, "worker"))
		return { worker: undefined, rest: raw };
	const { worker, ...rest } = raw as Record<string, unknown>;
	if (worker !== "agy") throw new Error(`taskSpec.worker는 agy만 받습니다: ${String(worker)}`);
	return { worker, rest };
}

/**
 * Handoff risk scan of a brief about to go to a worker or an `omp -p` run. clear/advisory pass (advisory adds a
 * result line); high_risk passes only on an `approved` owner card (no `approve` → refused as `no_approver`), anything
 * else throws before a worker is touched. `afterApproval` runs once a card came back approved (the freeze re-check).
 */
export async function gateHandoff(
	deps: Pick<DispatchToolDeps, "originKey" | "approve" | "log" | "extraDenyCommands"> & { afterApproval?: () => void },
	text: string,
	signal: AbortSignal,
): Promise<{ suffix: string; approved: boolean }> {
	const denyGlobs = deps.extraDenyCommands?.();
	const scan = scanHandoffBrief(text, denyGlobs !== undefined && denyGlobs.length > 0 ? { denyGlobs } : {});
	const origin = deps.originKey;
	if (scan.ownerDenied !== undefined && scan.ownerDenied.length > 0) {
		deps.log.warn("dispatch_owner_deny_blocked", { origin, patterns: scan.ownerDenied });
		throw new Error(
			`오너 명령 차단 목록(${scan.ownerDenied.join(", ")})에 걸려 실행할 수 없습니다(승인 카드로도 우회할 수 없습니다). 지시문에서 해당 명령을 빼고 다시 시도하세요`,
		);
	}
	if (scan.verdict === "clear") return CLEAR_GATE;
	if (scan.verdict === "advisory") {
		const rules = [...new Set(scan.findings.map((finding) => finding.rule))];
		deps.log.info("dispatch_risk_advisory", { origin, rules });
		return { suffix: `\n위험 검사: advisory (${rules.join(", ")})`, approved: false };
	}
	const high = scan.findings.filter((finding) => finding.severity === "high_risk");
	const rest = scan.findings.filter((finding) => finding.severity !== "high_risk");
	const rules = [...new Set([...high.map((finding) => finding.rule), ...(scan.truncated ? ["truncated"] : [])])];
	deps.log.warn("dispatch_risk_high", { origin, rules });
	const detail: ApprovalDetail = {
		action: [...high, ...rest]
			.slice(0, 5)
			.map((finding) => `L${finding.line} ${finding.rule}: ${redact(finding.excerpt)}`)
			.join("\n"),
		impact: "승인하면 이 지시문이 사람 없이 워커에서 실행됩니다",
	};
	const summary = scan.truncated
		? "herdr 위임 지시문이 64KiB를 넘어 끝까지 검사하지 못했습니다"
		: "herdr 위임 지시문에 고위험 명령이 있습니다";
	const answer = deps.approve === undefined ? "no_approver" : await deps.approve(summary, detail, signal);
	if (answer === "approved") {
		deps.afterApproval?.();
		deps.log.info("dispatch_risk_approved", { origin, rules });
		return { suffix: `\n위험 검사: high_risk 승인됨 (${rules.join(", ")})`, approved: true };
	}
	const outcome = typeof answer === "object" ? "replied" : answer;
	deps.log.warn("dispatch_risk_refused", { origin, outcome });
	throw new Error(
		`위험 검사에서 막혔습니다(${outcome}): ${rules.join(", ")}. 지시문에서 해당 명령을 빼거나 금지 문장으로 바꾸고 다시 시도하세요`,
	);
}

/** A forced [TASK] start past a capacity/quota refusal asks the owner on a card; only an explicit 승인 counts. */
const FORCE_START_SUMMARY = "시작 거부 사유를 무시하고 [TASK]를 강행 시작합니다";
const FORCE_START_IMPACT = "승인하면 거부 사유를 무시하고 워크트리와 워커를 시작합니다(중간에 실패할 수 있음)";

/** Board card link failures only warn: the start reply still goes out without the link. */
const boardLinkError = (log: DispatchToolDeps["log"], host: string | null) => (error: string) =>
	log.warn("dispatch_board_link_failed", { host: host ?? "local", error });

/** The `jabbu_dispatch` host tool for chat origins; `undefined` when the omp binary is not provided. */
export function buildDispatchTool(deps: DispatchToolDeps): HostToolDef {
	const herdrOn = deps.herdr !== undefined;
	const workerOn = herdrOn || deps.tasks?.headless !== undefined || hasSshOmpHost(deps.dispatchHosts?.());
	const board = deps.herdrBoard;
	const boardLink: BoardLinkResolver | undefined =
		board === undefined
			? undefined
			: (host, paneId) => boardCardLink(board, host, paneId, { onError: boardLinkError(deps.log, host) });
	const tool: HostToolDef = {
		name: "jabbu_dispatch",
		label: "Dispatch work",
		description:
			'태스크를 실행 계층에 넘긴다. mode=simple(기본)은 단순 작업: `omp -p`로 한 번 실행하고 최종 출력을 돌려준다(10분 상한). mode=worker는 복잡·장기 작업: [TASK] 워커(omp 에이전트)에 일을 맡긴다 — 계속 실행되므로 이후 jabbu_dispatch mode=worker + name 으로 진행을 확인하거나 후속 지시를 보낸다. 로컬 워커는 taskSpec으로만 시작한다. 판단 기준: 조사·분석·회고·체크처럼 한 번의 답으로 끝나는 일은 세션에서 직접 하거나 simple. 구현은 예상 30분 초과·다단계·새 모듈·스키마 변경 중 하나라도 걸리면 무조건 worker(+taskSpec) — 세션에서 직접 구현하지 않는다(세션 안 하위 에이전트로 구현하는 것도 직접 구현이다). 직접 구현은 설정값 변경·작은 수선(오너 요청 하나에 src 4개·200줄 이내, 테스트·문서 제외), 세션 컨텍스트 없이는 판단할 수 없는 긴급 디버깅만. 추가 판단: 여러 단계이거나 하루를 넘길 작업이면 taskSpec을 채운다(대상 저장소에 워크트리·4문서(context/spec/PROGRESS/outcome)·상태 파일을 만들고 TASKID로 추적, 수락기준×증거로 jabbu가 Outcome 도달을 판정한다). 단발성 작업은 taskSpec을 비운다. 시작되면 jabbu가 스레드에 접수 카드(맡았습니다·진행 보기 링크·[목표]·[가정])를 올리므로 assumptions에 오너 말을 어떻게 해석했는지 한 줄로 적는다. 막힘·Outcome 알림에 오너가 결정을 답하면 그 원문을 taskSpec:{id}와 task로 넘겨 재개한다. taskSpec 신규는 {title,risk(L0~L4),goal,scope[],exclusions[],acceptance[](1개 이상),repo(대상 호스트의 git 저장소 절대경로),background?}와 task(지시문)를 함께 주고, 재개는 taskSpec:{id:"T-…"}만 준다. taskSpec에는 name을 주지 않는다. 워커가 글로 질문하고 멈추면 스레드에 ❓ 카드가 오고, 오너 답은 봇이 워커에게 넘긴다. 완료 처리·merge는 오너만 한다. ' +
			LONG_WORK_ROUTE +
			skillMapNote(deps.homeDir),
		parameters: {
			type: "object",
			properties: {
				task: {
					type: "string",
					description: "실행할 작업 지시(그 자체로 완결된 지시문). herdr + name 만 있으면 생략(현재 출력 조회)",
				},
				mode: { type: "string", enum: ["simple", "worker"], description: "실행 방식(기본 simple)" },
				name: {
					type: "string",
					description:
						"[TASK] 워커 이름(TASKID 소문자). 같은 이름에 task를 다시 보내면 후속 지시가 되고, task 없이 보내면 현재 출력을 돌려준다",
				},
				host: {
					type: "string",
					description:
						"원격 실행 대상(config dispatchHosts 키, 또는 auto·local). auto는 3노드 여유 자원을 재서 자동 배치하고, local은 로컬 고정",
				},
				cwd: {
					type: "string",
					description:
						"원격(host) 새 에이전트의 작업 디렉터리, 기본은 호스트 설정의 workDir. 로컬 워커는 받지 않는다(taskSpec.repo)",
				},
				force: {
					type: "boolean",
					description:
						"taskSpec 신규 등록이 `시작 거부: 호스트 여유`(메모리·디스크)나 프로바이더 쿼터 보류로 거부된 뒤 오너가 강행을 명시했을 때만 true. 강행은 오너 승인 카드로 확인하고 카드가 거부·시간 초과되면 시작하지 않는다. 다른 거부 사유나 단순 부하 경고에는 쓰지 않고 사유를 오너에게 그대로 전달한다",
				},
				enqueueOnFull: ENQUEUE_ON_FULL_SCHEMA,
				taskSpec: TASK_SPEC_SCHEMA,
			},
			additionalProperties: false,
		},
		async execute(params, context) {
			refuseIfFrozen();
			return executeDispatch(params, context.signal); // audited under the origin by the daemon's `runHostTool`
		},
	};
	return workerOn ? tool : { ...tool, description: SIMPLE_ONLY_DESCRIPTION, parameters: SIMPLE_ONLY_PARAMETERS };

	/** The worker a resume with `tier` and/or `worker` asks for; an agy request outside the trial's bounds says why. */
	function resolveResumeWorker(
		row: TaskRow,
		input: { tier?: LaneModelTier; tierReason?: string },
		workerKind: "agy" | undefined,
		taskDeps: TaskDispatchDeps,
	): WorkerTier {
		const wanted = { tier: input.tier ?? row.tier ?? undefined, tierReason: input.tierReason };
		const omp = resolveWorkerTier(row.risk, wanted, deps.laneModels?.());
		return workerKind === "agy"
			? resolveAgyWorker(omp, {
					risk: row.risk,
					host: row.host,
					agy: deps.workerAgy?.(),
					busy: agyOccupant(taskDeps.ledger, row.taskId),
					runtime: row.runtime === "herdr" ? herdrOn : row.runtime === "ssh-omp" || taskDeps.headless !== undefined,
				})
			: omp;
	}

	/** Throws when the bot is frozen: checked on entry and again after an owner card, which can outlast a freeze. */
	function refuseIfFrozen(): void {
		const frozen = deps.frozen?.();
		if (frozen === undefined) return;
		deps.log.warn("dispatch_refused_frozen", { origin: deps.originKey });
		throw new Error(frozenMessage(frozen));
	}

	/**
	 * The one gate every work-sending branch passes: the handoff risk scan of its brief (no brief → nothing to scan).
	 * Only a high_risk brief asks the owner; a peer bot having written in the thread asks nothing more (owner, 11-09).
	 */
	function gateWork(text: string | undefined, signal: AbortSignal): Promise<{ suffix: string; approved: boolean }> {
		return text === undefined || text === ""
			? Promise.resolve(CLEAR_GATE)
			: gateHandoff({ ...deps, afterApproval: refuseIfFrozen }, text, signal);
	}

	async function executeDispatch(params: Record<string, unknown>, signal: AbortSignal): Promise<string> {
		if (params.mode !== undefined && params.mode !== "simple" && params.mode !== "worker")
			throw new Error(`mode는 simple 또는 worker입니다: ${String(params.mode)}`);
		// A wrong-typed scalar is a type error, not an absent value: coercing it misroutes the call.
		for (const key of ["task", "name", "host", "cwd"] as const)
			if (params[key] !== undefined && typeof params[key] !== "string") throw new Error(`${key} must be a string`);
		if (params.force !== undefined && typeof params.force !== "boolean") throw new Error("force must be true or false");
		const workerArgs =
			params.mode === "worker" || ["name", "host", "cwd", "taskSpec"].some((key) => params[key] !== undefined);
		if (!workerOn && workerArgs) throw new Error(HERDR_OFF_MESSAGE);
		const task = typeof params.task === "string" ? params.task.trim() : undefined;
		const rawHost = typeof params.host === "string" && params.host.trim() !== "" ? params.host.trim() : undefined;
		if (rawHost === "auto" && params.taskSpec === undefined)
			throw new Error("host: auto는 taskSpec 신규 등록에서만 쓸 수 있습니다");
		const host = rawHost === "local" && params.taskSpec === undefined ? undefined : rawHost;
		const name = typeof params.name === "string" && params.name.trim() !== "" ? params.name.trim() : undefined;
		const givenCwd = typeof params.cwd === "string" && params.cwd.trim() !== "" ? params.cwd.trim() : undefined;
		const hosts = deps.dispatchHosts?.();
		const hostEntry =
			host !== undefined && host !== "auto" && host !== "local" && Object.hasOwn(hosts ?? {}, host)
				? hosts?.[host]
				: undefined;
		if (
			host !== undefined &&
			host !== "auto" &&
			host !== "local" &&
			!herdrOn &&
			!isSshOmpHost(hostEntry) &&
			!(hostEntry === undefined && hasSshOmpHost(hosts))
		)
			throw new Error(HERDR_OFF_MESSAGE);
		// A name, cwd, taskSpec or host is a worker argument: the simple path would drop it and claim a one-shot print.
		if (
			params.mode === "simple" &&
			(name !== undefined ||
				givenCwd !== undefined ||
				params.taskSpec !== undefined ||
				(rawHost !== undefined && rawHost !== "local"))
		)
			throw new Error("simple 모드는 name·cwd·taskSpec·host를 받지 않습니다. 워커는 mode=worker로 부르세요");
		const mode = params.mode === "worker" || name !== undefined || givenCwd !== undefined ? "worker" : "simple";
		// The brief's risk scan never sees the cwd: a worker opened in a secrets directory is refused here, before any process.
		const cwdProblem =
			givenCwd === undefined ? undefined : secretsCwdProblem(givenCwd, host !== undefined, deps.homeDir);
		if (cwdProblem !== undefined) throw new Error(cwdProblem);
		if (task !== undefined) {
			const problem = taskTextProblem(task);
			if (problem !== undefined) throw new Error(problem);
			// herdr's `agent prompt` has no `--`: a leading `-` reads as an option (a taskSpec task never comes first).
			if (task.startsWith("-") && params.taskSpec === undefined && (mode === "worker" || host !== undefined))
				throw new Error(
					"워커로 보내는 task는 `-`로 시작할 수 없습니다(옵션으로 읽힙니다). 첫 글자를 바꿔 다시 보내세요",
				);
		}
		const extraDeny = deps.extraDenyCommands?.();
		const taskDeps: TaskDispatchDeps | undefined =
			deps.tasks === undefined
				? undefined
				: {
						...deps.tasks,
						originKey: deps.originKey,
						workspaceDir: deps.workspaceDir,
						...(hosts === undefined ? {} : { dispatchHosts: hosts }),
						...(deps.workerOmpArgs === undefined ? {} : { workerOmpArgs: deps.workerOmpArgs }),
						...(extraDeny === undefined || extraDeny.length === 0 ? {} : { extraDenyCommands: extraDeny }),
						secretsDir: join(deps.homeDir, "secrets"),
						soulFiles: soulFilesOf(deps.homeDir),
						contextMap: contextMapFile(deps.homeDir),
						...(deps.run === undefined ? {} : { run: deps.run }),
						...(boardLink === undefined ? {} : { boardLink }),
						...(deps.recordPrompt === undefined ? {} : { recordPrompt: deps.recordPrompt }),
						...(deps.approve === undefined
							? {}
							: {
									confirmForce: async (reasons) => {
										const detail = { action: reasons.join("\n"), impact: FORCE_START_IMPACT };
										const answer = await deps.approve?.(FORCE_START_SUMMARY, detail, signal);
										if (answer !== "approved") return false;
										refuseIfFrozen();
										return true;
									},
								}),
						gateBrief: (brief) => gateWork(brief, signal),
						log: deps.log,
					};
		if (params.taskSpec !== undefined) {
			if (taskDeps === undefined) throw new Error("이 세션에서는 taskSpec을 쓸 수 없습니다");
			if (name !== undefined || givenCwd !== undefined)
				throw new Error("taskSpec에는 name·cwd를 줄 수 없습니다(이름은 TASKID에서, 저장소는 taskSpec.repo로 정합니다)");
			const { worker: workerKind, rest } = takeWorkerKind(params.taskSpec);
			const input = parseTaskSpecInput(rest);
			// The repo is the worker's working tree: it is refused inside a secrets directory like a `cwd` (qa-z #7).
			const remoteHost = rawHost !== undefined && rawHost !== "local" && rawHost !== "auto";
			const repoProblem =
				input.kind === "resume" ? undefined : secretsCwdProblem(input.spec.repo, remoteHost, deps.homeDir);
			if (repoProblem !== undefined) throw new Error(repoProblem);
			if (input.kind === "resume") {
				if (rawHost === "auto")
					throw new Error("taskSpec 재개에는 host: auto를 쓸 수 없습니다(원래 호스트에서 이어 갑니다)");
				const resumeHost = rawHost === "local" ? null : rawHost;
				const gate = await gateWork(task === "" ? undefined : task, signal);
				// tier or worker given: the resume runs on that worker (handoff) instead of the registered one.
				const registered = taskDeps.ledger.get(input.id);
				const switchTo =
					registered === undefined || (input.tier === undefined && workerKind === undefined)
						? undefined
						: resolveResumeWorker(registered, input, workerKind, taskDeps);
				const args = { id: input.id, task, host: resumeHost, ...(switchTo === undefined ? {} : { switchTo }) };
				return redact(await resumeTask(taskDeps, args)) + gate.suffix;
			}
			return dispatchNewTaskSpec({
				rawHost,
				spec: skipExhaustedSpecTier(input.spec, deps.laneModels?.(), taskDeps.quotaRefusal),
				workerKind,
				task,
				force: params.force === true,
				enqueueOnFull: params.enqueueOnFull === true,
				herdrOn,
				hosts,
				dispatchPool: deps.dispatchPool?.(),
				laneLand: deps.laneLand?.(),
				laneModels: deps.laneModels?.(),
				workerAgy: deps.workerAgy?.(),
				...(extraDeny === undefined || extraDeny.length === 0 ? {} : { extraDenyCommands: extraDeny }),
				probeCache: deps.probeCache,
				run: deps.run,
				homeDir: deps.homeDir,
				originKey: deps.originKey,
				herdrOffMessage: HERDR_OFF_MESSAGE,
				taskDeps,
				gateWork,
				signal,
			});
		}
		const herdrOptions = {
			cwd: deps.workspaceDir,
			timeoutMs: WORKER_CALL_TIMEOUT_MS,
			...(deps.run === undefined ? {} : { run: deps.run }),
			...(hostEntry?.herdrBin === undefined ? {} : { herdrBin: hostEntry.herdrBin }),
		};

		if (host !== undefined) {
			return remoteHostDispatch({
				host,
				hostEntry,
				knownHosts: Object.keys(hosts ?? {}),
				name,
				givenCwd,
				task,
				taskDeps,
				workspaceDir: deps.workspaceDir,
				originKey: deps.originKey,
				signal,
				...(deps.ompProfile === undefined ? {} : { botOmpProfile: deps.ompProfile }),
				...(deps.run === undefined ? {} : { run: deps.run }),
				...(boardLink === undefined ? {} : { boardLink }),
				...(deps.recordPrompt === undefined ? {} : { recordPrompt: deps.recordPrompt }),
				gateWork,
				taskNameStartRefusal,
				isTaskAgentName: (n) => TASK_AGENT_NAME.test(n),
				log: deps.log,
			});
		}

		if (mode === "worker") {
			if (name === undefined) throw new Error("worker 모드에는 name이 필요합니다");
			// A TASKID-shaped name is a [TASK] worker's; any other bad name is refused for read and follow-up alike.
			if (!OWNER_NAME_PATTERN.test(name) && !TASK_AGENT_NAME.test(name))
				throw new Error(`name은 소문자·숫자·-·_ 32자 이내여야 합니다: ${name}`);
			if (givenCwd !== undefined)
				throw new Error("cwd는 원격(host) 시작에서만 씁니다. 로컬 워커의 저장소는 taskSpec.repo로 주세요");
			const agent = TASK_AGENT_NAME.test(name) ? name.toLowerCase() : name; // TASKID names are stored lowercase
			// A local worker is a registered [TASK] (no ad hoc local start): its row says what runs it, herdr or headless.
			const row = taskDeps?.ledger.getByAgent(agent, null);
			if (taskDeps === undefined || row === undefined)
				throw new Error(
					`등록된 로컬 작업이 아닙니다: ${name}. 로컬 워커는 taskSpec으로 등록하세요(자유 형식 시작은 없습니다)`,
				);
			const runtime = runtimeFor(row, {
				herdr: () => herdrOptions,
				headless: taskDeps.headless,
				warn: (event, fields) => deps.log.warn(event, fields),
			});
			if (task === undefined || task === "") {
				const read = await runtime.read(row);
				if (!read.ok) return `읽기 실패: ${read.error ?? "unknown"}`;
				const summary = await taskSummaryLine(taskDeps, agent, null);
				return `▸ ${agent} 최근 출력:\n${redact(read.output ?? "")}${summary === undefined ? "" : `\n${summary}`}`;
			}
			const followDeps = {
				ledger: taskDeps.ledger,
				runtime: () => runtime,
				gate: (text: string) => gateWork(text, signal),
				originKey: deps.originKey,
				...(deps.recordPrompt === undefined ? {} : { recordPrompt: deps.recordPrompt }),
				log: deps.log,
			};
			return (await followupTask(followDeps, { id: row.taskId, text: task, source: "tool" })).text;
		}

		if (task === undefined || task === "") throw new Error("task is required");
		const gate = await gateWork(task, signal);
		const secrets = join(deps.homeDir, "secrets");
		const result = await runSimpleWithOffload(
			{
				task,
				cwd: deps.workspaceDir,
				...(deps.run === undefined ? {} : { run: deps.run }),
				systemPromptAppendix: headlessFloorsPrompt(secrets, deps.originKey, deps.promptLanguage),
				ompBin: deps.ompExecutable,
				...(deps.ompProfile === undefined ? {} : { ompProfile: deps.ompProfile }),
				...(deps.ompConfigOverlay === undefined ? {} : { overlayConfig: deps.ompConfigOverlay }),
				inheritedEnv: process.env,
				signal,
			},
			{
				originKey: deps.originKey,
				homeDir: deps.homeDir,
				workspaceDir: deps.workspaceDir,
				pinnedLocal: rawHost === "local",
				dispatchPool: deps.dispatchPool?.(),
				dispatchHosts: hosts,
				localActiveWorkers: taskDeps?.ledger.listActive().filter((row) => row.host === null).length ?? 0,
				hostLoad: taskDeps?.hostLoad,
				diskHeadroom: taskDeps?.diskHeadroom,
				hostSessions: taskDeps?.hostSessions,
				probeCache: deps.probeCache,
				now: taskDeps?.now,
				log: deps.log,
			},
		);
		const code = result.code ?? "없음"; // a timeout carries its own suffix; any other non-zero end is a failure
		const reason = result.timedOut ? "" : (result.failure?.slice(`종료 코드 ${code}: `.length) ?? "");
		const failed = result.ok || result.timedOut ? "" : `\n\n[실패: omp -p exit ${code} — 위 출력은 일부일 수 있음]`;
		return redact(result.output) + failed + (reason === "" ? "" : `\n사유: ${reason}`) + gate.suffix;
	}
}
