// `!council` 시작 관문과 진행 알림: 설정·동결·쿼터·비용 상한·origin당 하나를 확인한 뒤 협의를 백그라운드로 돌린다.
import type { CouncilConfig } from "../config-council";
import { classifyFailure } from "../core/failure-kind";
import type { Logger } from "../log";
import { usd } from "../turn/turn-cap";
import { type CouncilCall, type CouncilContext, type CouncilOutcome, runCouncil } from "./council";

export const COUNCIL_OP_PREFIX = "council:run:";

export const COUNCIL_UNCONFIGURED_TEXT = [
	"`council`이 설정되지 않았습니다. `config.json`에 협의할 모델(2~4개)을 넣으면 `!council <질문>`을 쓸 수 있습니다. 예:",
	'```json\n"council": { "models": ["anthropic/claude-sonnet-5", "openai/gpt-5", "google/gemini-3-pro"], "synthModel": "anthropic/claude-sonnet-5", "critiqueRounds": 1, "timeoutSec": 600 }\n```',
].join("\n");

export const COUNCIL_USAGE_TEXT =
	"사용법: `!council <질문>` — 설정한 모델들이 독립 답변 → 상호 비판 → 종합으로 협의합니다.";

/** 시작 안내: 레인 스냅샷을 읽었으면 그 근거(레인·브랜치·커밋·diff 포함 여부)를 한 줄 덧붙인다(AC-4). */
function startNotice(settings: CouncilConfig, synthModel: string, context: CouncilContext | undefined): string {
	const base = `🧑‍⚖️ 협의를 시작했습니다: 모델 ${settings.models.length}개 · 독립 답변${(settings.critiqueRounds ?? 1) > 0 ? " → 상호 비판" : ""} → 종합(${synthModel}). 끝나면 이 스레드에 결과를 올립니다.`;
	if (context === undefined) return base;
	const sha = context.sha === undefined ? "(없음)" : context.sha.slice(0, 12);
	return `${base}\n레인 \`${context.lane}\` · 브랜치 \`${context.branch ?? "(없음)"}\` · 커밋 \`${sha}\` · ${context.diffIncluded ? "diff 포함" : "diff 없음(stat만)"}`;
}

export interface CouncilServiceDeps {
	config: () => CouncilConfig | undefined;
	call: CouncilCall;
	/** 협의 상태·결과를 질문을 받은 스레드에 올린다(전달 장부). */
	post: (input: { originKey: string; threadRef: string; opRef: string; text: string }) => void;
	/** 동결 중이면 그 안내 문구. */
	frozenReason: () => string | undefined;
	/** 모델 하나의 쿼터 보류 문구(`quotaGate`). originKey를 넘기면 그 대화방에 기록된
	 * 프로바이더 미상(`*`) 보류까지 본다. */
	quotaRefusal: (model: string, originKey?: string) => string | undefined;
	noteQuotaError?: (info: { originKey: string; threadRef: string; model?: string; reason: string }) => void;

	/** 하루 비용 상한(`costCap.dailyUsd`)을 넘었으면 그 안내 문구. */
	costRefusal: () => string | undefined;
	/** 호출이 쓴 비용을 하루 비용 장부(`usage_daily`)에 더한다. 호출마다 바로 불러 `costCap` 판정이 진행 중 지출을 본다. */
	charge: (originKey: string, costUsd: number, calls: number) => void;
	/** 원문 보고서를 파일로 남기고 경로를 돌려준다(못 남기면 undefined). */
	saveReport: (stamp: string, report: string) => string | undefined;
	/** 레인 스레드의 읽기 전용 변경 스냅샷: 있으면 협의가 그 코드 근거를 읽는다. 없거나 실패하면 일반 협의로 진행한다. */
	context?: (input: { originKey: string; threadRef: string }) => Promise<CouncilContext | undefined>;
	/** 협의가 시작(`true`)·끝(`false`)났다: 그동안 스레드 제목이 `[done]`이 되지 않게 하는 자리. */
	onRunning?: (input: { originKey: string; threadRef: string }, running: boolean) => void;
	now: () => number;
	log: Pick<Logger, "info" | "warn">;
}

/** origin마다 하나의 협의만 돌린다. 시작 관문을 통과하면 진행 안내를 답으로 돌려주고 결과는 스레드에 따로 올린다. */
export class CouncilService {
	readonly #deps: CouncilServiceDeps;
	readonly #running = new Map<string, Promise<void>>();
	readonly #abort = new AbortController();
	#seq = 0;

	constructor(deps: CouncilServiceDeps) {
		this.#deps = deps;
	}

	async request(originKey: string, threadRef: string, question: string): Promise<string> {
		const { config, frozenReason, quotaRefusal, costRefusal, log } = this.#deps;
		const settings = config();
		if (settings === undefined) return COUNCIL_UNCONFIGURED_TEXT;
		if (question.trim() === "") return COUNCIL_USAGE_TEXT;
		if (this.#running.has(originKey)) return "이미 이 대화방에서 협의가 진행 중입니다. 끝난 뒤 다시 보내 주세요.";
		const frozen = frozenReason();
		if (frozen !== undefined) return `협의를 시작하지 않았습니다. ${frozen}`;
		const synthModel = settings.synthModel ?? settings.models[0] ?? "";
		for (const model of new Set([...settings.models, synthModel])) {
			const held = quotaRefusal(model, originKey);
			if (held !== undefined) return `협의를 시작하지 않았습니다. ${model}: ${held}`;
		}
		const spent = costRefusal();
		if (spent !== undefined) return `협의를 시작하지 않았습니다. ${spent}`;
		const stamp = `${this.#deps.now().toString(36)}-${(this.#seq++).toString(36)}`;
		const opRef = `${COUNCIL_OP_PREFIX}${stamp}`;
		const post = (suffix: string, text: string): void =>
			this.#deps.post({ originKey, threadRef, opRef: `${opRef}:${suffix}`, text });
		// 레인 스냅샷은 협의당 한 번 모은다: 수집이 끝나기 전에도 origin 선점은 등록해 두 번째 요청을 막는다.
		const collected = this.#collectContext(originKey, threadRef);
		const task = collected
			.then((context) => this.#run(originKey, threadRef, settings, question, post, stamp, context))
			.catch((error) => log.warn("council_failed", { origin: originKey, error: String(error) }));
		const tracked = task.finally(() => {
			this.#running.delete(originKey);
			this.#deps.onRunning?.({ originKey, threadRef }, false);
		});
		this.#running.set(originKey, tracked);
		this.#deps.onRunning?.({ originKey, threadRef }, true);
		const context = await collected;
		log.info("council_started", { origin: originKey, models: settings.models.length });
		return startNotice(settings, synthModel, context);
	}

	/**
	 * The lane snapshot for this request; a collector that throws or hangs nowhere changes the run: a warning only,
	 * and the council goes on as a plain one (AC-3).
	 */
	async #collectContext(originKey: string, threadRef: string): Promise<CouncilContext | undefined> {
		const collect = this.#deps.context;
		if (collect === undefined) return undefined;
		try {
			return await collect({ originKey, threadRef });
		} catch (error) {
			this.#deps.log.warn("council_context_failed", { origin: originKey, error: String(error).slice(0, 200) });
			return undefined;
		}
	}

	async #run(
		originKey: string,
		threadRef: string,
		settings: CouncilConfig,
		question: string,
		post: (suffix: string, text: string) => void,
		stamp: string,
		context: CouncilContext | undefined,
	): Promise<void> {
		let step = 0;
		let spent = 0;
		// 진행 중 상한: 시작 관문만으로는 협의 도중 장부에 쌓인 지출을 못 본다. 호출마다
		// costRefusal()을 다시 읽어 상한에 닿으면 남은 호출을 일으키지 않고 그 호출을 실패로
		// 돌린다 — runCouncil은 실패한 호출을 그 모델의 실패로 처리해 지금까지의 답을 보고한다.
		let capped: string | undefined;

		const outcome: CouncilOutcome = await runCouncil({
			config: settings,
			question,
			...(context === undefined ? {} : { context }),
			quotaRefusal: (model) => this.#deps.quotaRefusal(model, originKey),
			call: async (input) => {
				const refusal = this.#deps.costRefusal();
				if (refusal !== undefined) {
					capped ??= refusal;
					return { ok: false, output: "", failure: refusal };
				}
				const result = await this.#deps.call(input);
				// 협의 자체의 한도 실패도 보류로 기록한다 — #1691의 재검사와 다음 시작 관문이 보게 하려고 (`rate_limited`는 `noteQuotaError`가 건너뛴다).
				if (!result.ok && result.failure !== undefined && classifyFailure(result.failure).kind === "provider_limit")
					this.#deps.noteQuotaError?.({ originKey, threadRef, model: input.model, reason: result.failure });
				const cost = result.costUsd ?? 0;
				if (cost > 0 || (result.calls ?? 0) > 0) {
					spent += cost;
					this.#deps.charge(originKey, cost, result.calls ?? 0);
				}
				return result;
			},
			signal: this.#abort.signal,
			progress: (line) => post(`step${++step}`, `⏳ ${line}`),
		});
		if (capped !== undefined) this.#deps.log.warn("council_cost_capped", { origin: originKey, reason: capped });
		const path = this.#deps.saveReport(stamp, outcome.report);
		const costLine = spent > 0 ? `\n\n비용 약 ${usd(spent)}(오늘 비용 집계에 포함)` : "";
		post("done", `${outcome.text}${costLine}${path === undefined ? "" : `\n원문: \`${path}\``}`);
		this.#deps.log.info("council_done", { ok: outcome.ok });
	}

	/** 종료: 돌고 있는 협의의 omp 자식을 끊는다. */
	stop(): void {
		this.#abort.abort();
	}

	/** 돌고 있는 협의 수. 협의는 데몬 메모리에서만 돌아 재시작이 끊으므로 반영 전 drain이 기다린다. */
	get running(): number {
		return this.#running.size;
	}

	/** 돌고 있는 협의가 모두 끝날 때까지(시험·종료 동기화용). */
	async idle(): Promise<void> {
		await Promise.all([...this.#running.values()]);
	}
}
