import { join } from "node:path";
import type { DispatchHostConfig, DispatchPoolConfig } from "../config";
import { type FreezeState, frozenMessage } from "../ops/freeze";
import type { RemoteProbeCache } from "../ops/remote-capacity";
import type { PromptLanguage } from "../prompt-language";
import { redact } from "../redact";
import { type ApprovalDetail, type ApprovalResult, FIELD_LIMIT } from "../safety/approval";
import { type HandoffFinding, scanHandoffBrief } from "../safety/handoff-risk";
import type { HostToolDef } from "../safety/host-tools";
import { headlessFloorsPrompt } from "../safety/prompt";
import { skillMapNote } from "../safety/prompt-files";
import type { WorkerPromptInput } from "../store/db-rows";
import { MAX_TASK_BYTES, type OmpPrintOptions } from "./omp";
import { LOCAL_WORKER_REMOVED, removedDispatchArg } from "./removed-args";
import { secretsCwdProblem } from "./secrets-cwd";
import { runSimpleWithOffload, type SimpleOffloadContext } from "./simple-remote";
import { sshOmpDispatch } from "./ssh-omp-dispatch";
import { hasSshOmpHost } from "./ssh-omp-runtime";

export interface DispatchToolDeps {
	originKey: string;
	ompExecutable: string;
	promptLanguage?: PromptLanguage;
	/** Config `ompProfile` of the simple `omp -p` run (absent: the inherited agent dir). */
	ompProfile?: string;
	/** Config `ompConfigOverlay`: the simple `omp -p` run's `--config` (absent: none). */
	ompConfigOverlay?: string;
	/** The conversation's model and thinking for the simple `omp -p` run, read at every call; a value left out adds no flag. */
	modelSettings?: () => Pick<OmpPrintOptions, "model" | "thinking">;
	homeDir: string;
	workspaceDir: string;
	/** Config `dispatchPool`, read at every dispatch call (live on reload). */
	dispatchPool?: () => DispatchPoolConfig | undefined;
	/** Remote dispatch targets (each runs its worker omp over ssh), config `dispatchHosts` read at every call (live on reload). */
	dispatchHosts?: () => Record<string, DispatchHostConfig> | undefined;
	/** Test seam: remote probe cache override. */
	probeCache?: RemoteProbeCache;
	/** Config `hostTools.extraDenyCommands`, read at every call (live on reload); fail-closed ahead of approval cards. */
	extraDenyCommands?: () => readonly string[] | undefined;
	/** Config `hostTools.extraForbiddenPaths`, read at every call (live on reload); refused as worker cwd/repo. */
	extraForbiddenPaths?: () => readonly string[] | undefined;
	/** Test seam: process runner override. */
	run?: import("../omp/process-runner-types").ProcessRunner;
	/** Host load, disk and session-ceiling readers and the clock of the simple offload and the remote start (absent: the real ones). */
	offload?: Pick<SimpleOffloadContext, "hostLoad" | "diskHeadroom" | "hostSessions" | "now">;
	/** Freeze switch (`<home>/FROZEN`): while it returns a state every call is refused before any command runs. */
	frozen?: () => FreezeState | undefined;
	/** Keeps every prompt a worker took for the dashboard trace's brief preview (`Store.recordWorkerPrompt`); absent → nothing kept. */
	recordPrompt?: (input: WorkerPromptInput) => void;
	/** Owner approval card for a high_risk brief (worker or simple); absent → such a brief is refused (`no_approver`). */
	approve?: (summary: string, detail: ApprovalDetail, signal?: AbortSignal) => Promise<ApprovalResult>;
	log: {
		info(event: string, fields?: Record<string, unknown>): void;
		warn(event: string, fields?: Record<string, unknown>): void;
	};
}

/** With no worker runtime (no headless port and no `dispatchHosts`) the tool is simple-only: no host, name, cwd or mode in what the model sees. */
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
	"오래 걸리거나 여러 단계인 구현은 이 도구가 아니라 작업 레인(jabbu_work_start)으로 한다. 다른 저장소의 구현도 레인으로 간다. 이 도구는 한 번에 끝나는 일(simple)과 원격 호스트의 자유 형식 worker에만 쓴다.";
/** The arguments `jabbu_dispatch` takes; any other key is refused. */
const ALLOWED_KEYS: ReadonlySet<string> = new Set(["task", "mode", "name", "host", "cwd"]);
const NO_WORKER_MESSAGE = "원격 호스트(dispatchHosts)가 없어 simple만 쓸 수 있습니다";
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

/**
 * The finding lines that fit the approval card's `실행 내용` whole, in the given order (five at most, always one), and
 * how the rest is named: that goes in the summary, which leads the card and is far from its own limit.
 */
function cardFindings(findings: readonly HandoffFinding[]): { action: string; omitted: string } {
	const lines = findings.map((finding) => `L${finding.line} ${finding.rule}: ${redact(finding.excerpt)}`);
	let shown = 1;
	while (shown < Math.min(lines.length, 5) && lines.slice(0, shown + 1).join("\n").length <= FIELD_LIMIT) shown++;
	const rest = findings.slice(shown);
	const rules = [...new Set(rest.map((finding) => finding.rule))];
	return {
		action: lines.slice(0, shown).join("\n"),
		omitted: rest.length === 0 ? "" : `\n아래 ${shown}건 외 ${rest.length}건 더 있음 (${rules.join(", ")})`,
	};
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
	target?: string,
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
	const cleanTarget = target?.trim();
	const impact =
		cleanTarget === undefined || cleanTarget === ""
			? "승인하면 이 지시문이 사람 없이 워커에서 실행됩니다"
			: `실행 대상: ${redact(cleanTarget)}\n승인하면 이 지시문이 사람 없이 워커에서 실행됩니다`;
	const { action, omitted } = cardFindings([...high, ...rest]);
	const detail: ApprovalDetail = { action, impact };
	const headline = scan.truncated
		? "워커 위임 지시문이 64KiB를 넘어 끝까지 검사하지 못했습니다"
		: "워커 위임 지시문에 고위험 명령이 있습니다";
	const summary = `${headline}${omitted}`;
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

const HOST_PARAM_DESCRIPTION = "원격 실행 대상(config dispatchHosts 키) 또는 local(simple을 로컬에 고정)";

function hostParamDescription(hosts: Record<string, DispatchHostConfig> | undefined): string {
	const keys = Object.keys(hosts ?? {}).sort();
	if (keys.length === 0) return HOST_PARAM_DESCRIPTION;
	const list = keys
		.map((key) => {
			const desc = hosts?.[key]?.description?.trim();
			return desc ? `${key}(${redact(desc)})` : key;
		})
		.join(", ");
	return `${HOST_PARAM_DESCRIPTION}. 등록 호스트: ${list}`;
}

/** The `jabbu_dispatch` host tool for chat origins; `undefined` when the omp binary is not provided. */
export function buildDispatchTool(deps: DispatchToolDeps): HostToolDef {
	const hosts = deps.dispatchHosts?.();
	const workerOn = hasSshOmpHost(hosts);
	const tool: HostToolDef = {
		name: "jabbu_dispatch",
		label: "Dispatch work",
		description:
			"태스크를 실행 계층에 넘긴다. mode=simple(기본)은 단순 작업: `omp -p`로 한 번 실행하고 최종 출력을 돌려준다(10분 상한). mode=worker는 원격 호스트(host)의 자유 형식 워커(omp 에이전트): host+name+task로 시작하거나 같은 name에 task를 다시 보내 후속 지시를 하고, task 없이 host+name만 보내면 최근 출력을 돌려준다. 로컬 워커는 없다. 판단 기준: 조사·분석·회고·체크처럼 한 번의 답으로 끝나는 일은 세션에서 직접 하거나 simple. " +
			LONG_WORK_ROUTE +
			skillMapNote(deps.homeDir, (error, path) => deps.log.warn("persona_unreadable", { path, error: String(error) })),
		parameters: {
			type: "object",
			properties: {
				task: {
					type: "string",
					description: "실행할 작업 지시(그 자체로 완결된 지시문). worker + host + name 만 있으면 생략(현재 출력 조회)",
				},
				mode: { type: "string", enum: ["simple", "worker"], description: "실행 방식(기본 simple)" },
				name: {
					type: "string",
					description:
						"원격 워커 이름(소문자·숫자·-·_ 32자 이내). 같은 이름에 task를 다시 보내면 후속 지시가 되고, task 없이 보내면 현재 출력을 돌려준다",
				},
				host: {
					type: "string",
					description: hostParamDescription(hosts),
				},
				cwd: {
					type: "string",
					description: "원격(host) 새 에이전트의 작업 디렉터리, 기본은 호스트 설정의 workDir",
				},
			},
			additionalProperties: false,
		},
		async execute(params, context) {
			refuseIfFrozen();
			return executeDispatch(params, context.signal); // audited under the origin by the daemon's `runHostTool`
		},
	};
	return workerOn ? tool : { ...tool, description: SIMPLE_ONLY_DESCRIPTION, parameters: SIMPLE_ONLY_PARAMETERS };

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
	function gateWork(
		text: string | undefined,
		signal: AbortSignal,
		target?: string,
	): Promise<{ suffix: string; approved: boolean }> {
		return text === undefined || text === ""
			? Promise.resolve(CLEAR_GATE)
			: gateHandoff({ ...deps, afterApproval: refuseIfFrozen }, text, signal, target);
	}

	async function executeDispatch(params: Record<string, unknown>, signal: AbortSignal): Promise<string> {
		if (params.mode !== undefined && params.mode !== "simple" && params.mode !== "worker")
			throw new Error(`mode는 simple 또는 worker입니다: ${String(params.mode)}`);
		// Refusals of removed or unknown arguments come before anything else: no worktree, db row, ssh call or process.
		const removed = removedDispatchArg(params);
		if (removed !== undefined) throw new Error(removed);
		for (const key of Object.keys(params))
			if (!ALLOWED_KEYS.has(key))
				throw new Error(`알 수 없는 인자입니다: ${key} (쓸 수 있는 인자: ${[...ALLOWED_KEYS].join(", ")})`);
		// A wrong-typed scalar is a type error, not an absent value: coercing it misroutes the call.
		for (const key of ["task", "name", "host", "cwd"] as const)
			if (params[key] !== undefined && typeof params[key] !== "string") throw new Error(`${key} must be a string`);
		const task = typeof params.task === "string" ? params.task.trim() : undefined;
		const rawHost = typeof params.host === "string" && params.host.trim() !== "" ? params.host.trim() : undefined;
		const host = rawHost === "local" ? undefined : rawHost;
		const name = typeof params.name === "string" && params.name.trim() !== "" ? params.name.trim() : undefined;
		const givenCwd = typeof params.cwd === "string" && params.cwd.trim() !== "" ? params.cwd.trim() : undefined;
		// A name, cwd or host is a worker argument: the simple path would drop it and claim a one-shot print.
		if (params.mode === "simple" && (name !== undefined || givenCwd !== undefined || host !== undefined))
			throw new Error("simple 모드는 name·cwd·host를 받지 않습니다. 워커는 mode=worker로 부르세요");
		const mode = params.mode === "worker" || name !== undefined || givenCwd !== undefined ? "worker" : "simple";
		// There is no local free-form worker: a worker call without a remote host has nothing to run.
		if (mode === "worker" && host === undefined) throw new Error(LOCAL_WORKER_REMOVED);
		if (!workerOn && mode === "worker") throw new Error(NO_WORKER_MESSAGE);
		const hosts = deps.dispatchHosts?.();
		const hostEntry = host !== undefined && Object.hasOwn(hosts ?? {}, host) ? hosts?.[host] : undefined;
		// The brief's risk scan never sees the cwd: a worker opened in a secrets directory is refused here, before any process.
		const extraForbidden = deps.extraForbiddenPaths?.();
		const cwdProblem =
			givenCwd === undefined
				? undefined
				: secretsCwdProblem(givenCwd, host !== undefined, deps.homeDir, {
						extraForbiddenPaths: extraForbidden,
						workspaceDir: deps.workspaceDir,
					});
		if (cwdProblem !== undefined) throw new Error(cwdProblem);
		if (task !== undefined) {
			const problem = taskTextProblem(task);
			if (problem !== undefined) throw new Error(problem);
		}
		if (host !== undefined) {
			return sshOmpDispatch({
				host,
				hostEntry,
				knownHosts: Object.keys(hosts ?? {}),
				name,
				givenCwd,
				task,
				workspaceDir: deps.workspaceDir,
				originKey: deps.originKey,
				signal,
				...(deps.ompProfile === undefined ? {} : { botOmpProfile: deps.ompProfile }),
				...(extraForbidden === undefined || extraForbidden.length === 0 ? {} : { extraForbiddenPaths: extraForbidden }),
				...(deps.run === undefined ? {} : { run: deps.run }),
				...(deps.recordPrompt === undefined ? {} : { recordPrompt: deps.recordPrompt }),
				...(deps.offload?.now === undefined ? {} : { now: deps.offload.now }),
				gateWork,
				log: deps.log,
			});
		}

		if (task === undefined || task === "") throw new Error("task is required");
		const pool = deps.dispatchPool?.();
		const canOffload =
			rawHost !== "local" &&
			pool?.simpleOffload === true &&
			Object.values(hosts ?? {}).some((entry) => entry.pool?.enabled === true);
		const simpleTarget = canOffload
			? `simple (로컬 또는 오프로드 풀, ${deps.workspaceDir})`
			: `simple (로컬, ${deps.workspaceDir})`;
		const gate = await gateWork(task, signal, simpleTarget);
		const secrets = join(deps.homeDir, "secrets");
		const result = await runSimpleWithOffload(
			{
				task,
				cwd: deps.workspaceDir,
				...(deps.run === undefined ? {} : { run: deps.run }),
				// No origin: the child answers this call, not the chat, so the chat-only lines (follow-up, `inject`, answer format) do not apply.
				systemPromptAppendix: headlessFloorsPrompt(secrets, undefined, deps.promptLanguage),
				ompBin: deps.ompExecutable,
				...(deps.ompProfile === undefined ? {} : { ompProfile: deps.ompProfile }),
				...(deps.ompConfigOverlay === undefined ? {} : { overlayConfig: deps.ompConfigOverlay }),
				...deps.modelSettings?.(),
				inheritedEnv: process.env,
				signal,
			},
			{
				originKey: deps.originKey,
				homeDir: deps.homeDir,
				workspaceDir: deps.workspaceDir,
				pinnedLocal: rawHost === "local",
				dispatchPool: pool,
				dispatchHosts: hosts,
				hostLoad: deps.offload?.hostLoad,
				diskHeadroom: deps.offload?.diskHeadroom,
				hostSessions: deps.offload?.hostSessions,
				probeCache: deps.probeCache,
				...(extraForbidden === undefined || extraForbidden.length === 0 ? {} : { extraForbiddenPaths: extraForbidden }),
				now: deps.offload?.now,
				log: deps.log,
			},
		);
		const code = result.code ?? "없음"; // a timeout carries its own suffix; any other non-zero end is a failure
		const reason = result.timedOut ? "" : (result.failure?.slice(`종료 코드 ${code}: `.length) ?? "");
		const failed = result.ok || result.timedOut ? "" : `\n\n[실패: omp -p exit ${code} — 위 출력은 일부일 수 있음]`;
		return redact(result.output) + failed + (reason === "" ? "" : `\n사유: ${reason}`) + gate.suffix;
	}
}
