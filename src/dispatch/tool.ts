import { join } from "node:path";
import type { ProcessRunner } from "../omp/process-runner-types";
import { type FreezeState, frozenMessage } from "../ops/freeze";
import type { PromptLanguage } from "../prompt-language";
import { redact } from "../redact";
import type { HostToolDef } from "../safety/host-tools";
import { refuseOwnerDenied } from "../safety/owner-deny";
import { headlessFloorsPrompt } from "../safety/prompt";
import { skillMapNote } from "../safety/prompt-files";
import { MAX_TASK_BYTES, type OmpPrintOptions, runOmpPrint } from "./omp";
import { LOCAL_WORKER_REMOVED, removedDispatchArg } from "./removed-args";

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
	/** Config `hostTools.extraDenyCommands`, read at every call (live on reload): a brief naming one is refused. */
	extraDenyCommands?: () => readonly string[] | undefined;
	/** Test seam: process runner override. */
	run?: ProcessRunner;
	/** Freeze switch (`<home>/FROZEN`): while it returns a state every call is refused before any command runs. */
	frozen?: () => FreezeState | undefined;
	log: {
		info(event: string, fields?: Record<string, unknown>): void;
		warn(event: string, fields?: Record<string, unknown>): void;
	};
}

const DESCRIPTION =
	"태스크를 실행 계층에 넘긴다. `omp -p`로 한 번 실행하고 최종 출력을 돌려준다(10분 상한). 판단 기준: 조사·분석·회고·체크처럼 한 번의 답으로 끝나는 일은 세션에서 직접 하거나 이 도구로 넘긴다. ";
const PARAMETERS = {
	type: "object",
	properties: {
		task: { type: "string", description: "실행할 작업 지시(그 자체로 완결된 지시문)" },
		mode: { type: "string", description: "생략한다(simple만 있다)" },
	},
	required: ["task"],
	additionalProperties: false,
};
/** @public The one statement of the long-work route; only the `jabbu_dispatch` description carries it. */
export const LONG_WORK_ROUTE =
	"오래 걸리거나 여러 단계인 구현은 이 도구가 아니라 작업 레인(jabbu_work_start)으로 한다. 다른 저장소의 구현도 레인으로 간다.";
/** The arguments `jabbu_dispatch` takes; any other key is refused. */
const ALLOWED_KEYS: ReadonlySet<string> = new Set(["task", "mode"]);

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

/** The `jabbu_dispatch` host tool for chat origins; `undefined` when the omp binary is not provided. */
export function buildDispatchTool(deps: DispatchToolDeps): HostToolDef {
	return {
		name: "jabbu_dispatch",
		label: "Dispatch work",
		description:
			DESCRIPTION +
			LONG_WORK_ROUTE +
			skillMapNote(deps.homeDir, (error, path) => deps.log.warn("persona_unreadable", { path, error: String(error) })),
		parameters: PARAMETERS,
		async execute(params, context) {
			refuseIfFrozen();
			return executeDispatch(params, context.signal); // audited under the origin by the daemon's `runHostTool`
		},
	};

	/** Throws when the bot is frozen. */
	function refuseIfFrozen(): void {
		const frozen = deps.frozen?.();
		if (frozen === undefined) return;
		deps.log.warn("dispatch_refused_frozen", { origin: deps.originKey });
		throw new Error(frozenMessage(frozen));
	}

	async function executeDispatch(params: Record<string, unknown>, signal: AbortSignal): Promise<string> {
		if (params.mode !== undefined && params.mode !== "simple" && params.mode !== "worker")
			throw new Error(`mode는 simple만 됩니다: ${String(params.mode)}`);
		// Refusals of removed or unknown arguments come before anything else: no process is started.
		const removed = removedDispatchArg(params);
		if (removed !== undefined) throw new Error(removed);
		if (params.mode === "worker") throw new Error(LOCAL_WORKER_REMOVED);
		for (const key of Object.keys(params))
			if (!ALLOWED_KEYS.has(key))
				throw new Error(`알 수 없는 인자입니다: ${key} (쓸 수 있는 인자: ${[...ALLOWED_KEYS].join(", ")})`);
		// A wrong-typed scalar is a type error, not an absent value.
		if (params.task !== undefined && typeof params.task !== "string") throw new Error("task must be a string");
		const task = params.task?.trim();
		if (task === undefined || task === "") throw new Error("task is required");
		const problem = taskTextProblem(task);
		if (problem !== undefined) throw new Error(problem);
		refuseOwnerDenied(deps, task);

		deps.log.info("dispatch_simple", { origin: deps.originKey });
		const result = await runOmpPrint({
			task,
			cwd: deps.workspaceDir,
			...(deps.run === undefined ? {} : { run: deps.run }),
			// No origin: the child answers this call, not the chat, so the chat-only lines (follow-up, `inject`, answer format) do not apply.
			systemPromptAppendix: headlessFloorsPrompt(join(deps.homeDir, "secrets"), undefined, deps.promptLanguage),
			ompBin: deps.ompExecutable,
			...(deps.ompProfile === undefined ? {} : { ompProfile: deps.ompProfile }),
			...(deps.ompConfigOverlay === undefined ? {} : { overlayConfig: deps.ompConfigOverlay }),
			...deps.modelSettings?.(),
			inheritedEnv: process.env,
			signal,
		});
		deps.log.info("dispatch_simple_done", { ok: result.ok, code: result.code });
		const code = result.code ?? "없음"; // a timeout carries its own suffix; any other non-zero end is a failure
		const reason = result.timedOut ? "" : (result.failure?.slice(`종료 코드 ${code}: `.length) ?? "");
		const failed = result.ok || result.timedOut ? "" : `\n\n[실패: omp -p exit ${code} — 위 출력은 일부일 수 있음]`;
		return redact(result.output) + failed + (reason === "" ? "" : `\n사유: ${reason}`);
	}
}
