// `!council`의 협의 본체: 독립 답변 → 상호 비판(익명) → 종합, 세 단계로 유한하게 끝난다. 모델 호출은 주입(`CouncilCall`).

import { cutCodePointSafe } from "../channel/text";
import type { CouncilConfig } from "../config-council";
import { redact } from "../redact";

export const COUNCIL_DEFAULT_TIMEOUT_SEC = 600;
/** 한 모델 답을 다른 모델 프롬프트에 실을 때의 글자 상한(호출 수·프롬프트 크기가 모델 수에 비례해 커지지 않게). */
const ANSWER_CLIP = 6_000;
const LABELS = "ABCD";

export type CouncilStage = "answer" | "critique" | "synth";

/**
 * A lane's read-only change snapshot for `!council`: the inline material every prompt gets, plus files the isolated
 * runs may read from their own cwd (`lane.diff`). The collector caps the text and redacts both before this exists.
 */
export interface CouncilContext {
	/** Inline material (already capped by the collector). */
	text: string;
	/** Files put into each isolated run's cwd (read-only): name → content. */
	files: Readonly<Record<string, string>>;
	/** The lane the snapshot came from: its name, branch and commit, for the start notice and the report. */
	lane: string;
	branch?: string;
	sha?: string;
	/** Whether the diff itself is in the material (a stat-only snapshot says no). */
	diffIncluded: boolean;
}

export interface CouncilCallInput {
	model: string;
	stage: CouncilStage;
	task: string;
	timeoutMs: number;
	signal?: AbortSignal;
	/** Lane snapshot the call may read; absent on a plain `!council`, whose prompt is unchanged. */
	context?: CouncilContext;
}

/** 한 번의 읽기 전용 비대화 omp 실행 결과(`OmpPrintResult`의 부분집합). */
export interface CouncilCallResult {
	ok: boolean;
	output: string;
	failure?: string;
	timedOut?: boolean;
	/** 이 호출이 쓴 비용(달러)과 가격 매겨진 모델 호출 수; 실패한 호출도 쓴 만큼 적는다. */
	costUsd?: number;
	calls?: number;
}

export type CouncilCall = (input: CouncilCallInput) => Promise<CouncilCallResult>;

export interface CouncilParticipant {
	model: string;
	/** 독립 답변이 실패해 `fallbacks`의 대체 모델로 바꿨으면 원래 모델과 그 실패 사유. */
	replaced?: { model: string; failure: string };
	/** 익명 표지(A/B/…): 독립 답변이 성공한 모델만 받는다. */
	label?: string;
	answer?: string;
	critique?: string;
	critiqueFailure?: string;
	failure?: string;
}

export interface CouncilOutcome {
	ok: boolean;
	/** 채팅에 올릴 글: 종합 + 모델별 한 줄 요약(실패 표시 포함), 실패면 사유. */
	text: string;
	/** 파일로 남길 원문: 모든 답·비판·종합. */
	report: string;
	participants: CouncilParticipant[];
}

export interface CouncilInput {
	config: CouncilConfig;
	question: string;
	call: CouncilCall;
	signal?: AbortSignal;
	/** 단계가 끝날 때마다 한 줄(채팅 진행 알림용). */
	progress?: (line: string) => void;
	/** 대체 모델 호출 전 쿼터 보류 문구: 보류 중이면 그 대체는 부르지 않고 참여자를 실패로 남긴다. */
	quotaRefusal?: (model: string) => string | undefined;
	/** 레인 스레드의 읽기 전용 변경 스냅샷: 있으면 모든 프롬프트와 원문 보고서에 붙는다(없으면 기존과 동일). */
	context?: CouncilContext;
}

export const COUNCIL_SNAPSHOT_HEADER = "## 참고 자료 (레인 변경 스냅샷, 읽기 전용)";

const ANSWER_RULES =
	"읽기 전용 조사 참가자입니다. 파일을 쓰거나 명령을 실행하지 말고 아는 것과 읽을 수 있는 자료로만 답하세요. 한국어로 간결하게 답하세요.";

/**
 * Puts the lane snapshot after a prompt. No context returns the prompt unchanged: a plain `!council` sends exactly
 * the text it sent before lanes had a snapshot.
 */
function withContext(prompt: string, context: CouncilContext | undefined): string {
	if (context === undefined) return prompt;
	const files = Object.keys(context.files);
	const tail =
		files.length === 0
			? ""
			: `\n\n읽기 전용 자료 파일이 작업 디렉터리에 있다: ${files.map((name) => `\`${name}\``).join(", ")} — read·grep·glob으로 읽어라.`;
	return `${prompt}\n\n${COUNCIL_SNAPSHOT_HEADER}\n${context.text}${tail}`;
}

export function answerPrompt(question: string, context?: CouncilContext): string {
	return withContext(`${ANSWER_RULES}\n\n## 질문\n${question}`, context);
}

function labeled(items: ReadonlyArray<{ label: string; text: string }>): string {
	return items.map((item) => `### ${item.label}\n${cutCodePointSafe(item.text, ANSWER_CLIP)}`).join("\n\n");
}

export function critiquePrompt(
	question: string,
	own: string,
	others: ReadonlyArray<{ label: string; text: string }>,
	context?: CouncilContext,
): string {
	return withContext(
		[
			ANSWER_RULES,
			`당신은 이 질문에 이미 답했습니다(당신의 표지: ${own}). 아래는 다른 참가자의 익명 답변입니다. 각 답에 대해 동의하는 점, 반박할 점, 빠진 점을 짧게(답변마다 3줄 이내) 쓰세요. 새 답을 처음부터 쓰지 마세요.`,
			`## 질문\n${question}`,
			`## 다른 참가자의 답변\n${labeled(others)}`,
		].join("\n\n"),
		context,
	);
}

export function synthPrompt(
	question: string,
	answers: ReadonlyArray<{ label: string; text: string }>,
	critiques: ReadonlyArray<{ label: string; text: string }>,
	context?: CouncilContext,
): string {
	return withContext(
		[
			ANSWER_RULES,
			"여러 참가자(익명 A/B/…)가 한 질문에 독립으로 답했고 서로를 비판했습니다. 이를 종합해 다음 세 절로 정리하세요: `## 합의점`, `## 쟁점`(참가자 표지를 넣어 어디서 갈렸는지), `## 권고`(하나의 결론). 참가자 이름을 추측하지 마세요.",
			`## 질문\n${question}`,
			`## 독립 답변\n${labeled(answers)}`,
			...(critiques.length === 0 ? [] : [`## 상호 비판(표지는 비판한 참가자)\n${labeled(critiques)}`]),
		].join("\n\n"),
		context,
	);
}

/** 제목(`#`)이나 굵은 글씨뿐인 줄: 요약이 아니라 머리말이다. */
const isHeading = (raw: string): boolean => /^\s*#/.test(raw) || /^\s*\*\*[^*]+\*\*[:：]?\s*$/.test(raw);

/** 답의 첫 본문 줄 하나(제목 줄은 건너뛰고 마크다운 표지 제거, 100자). 본문 줄이 없으면 첫 줄. */
export function oneLine(text: string): string {
	const lines = text
		.split("\n")
		.map((raw) => ({
			heading: isHeading(raw),
			clean: raw
				.replace(/^[\s#>*\-•`]+/, "")
				.replace(/\*\*/g, "")
				.replace(/[\s*`_:：]+$/, "")
				.trim(),
		}))
		.filter((line) => line.clean !== "");
	const line = (lines.find((candidate) => !candidate.heading) ?? lines[0])?.clean ?? "(빈 답)";
	return line.length > 100 ? `${cutCodePointSafe(line, 99)}…` : line;
}

function reasonOf(result: CouncilCallResult): string {
	return result.timedOut === true ? "시간 초과" : (result.failure ?? "실행 실패");
}

async function safeCall(call: CouncilCall, input: CouncilCallInput): Promise<CouncilCallResult> {
	try {
		return await call(input);
	} catch (error) {
		return { ok: false, output: "", failure: error instanceof Error ? error.message : String(error) };
	}
}

/** 진행 글에 붙이는 실패 모델 이름. 사유는 결과 글이 적는다. */
function failedModels(failed: readonly CouncilParticipant[]): string {
	return failed.length === 0 ? "" : ` · 실패: ${failed.map((p) => p.model).join(", ")}`;
}

/** 독립 답변 → (비판) → 종합. 한 모델이 실패해도 남은 모델로 계속하고, 답이 2개 미만이면 실패로 끝난다. */
export async function runCouncil(input: CouncilInput): Promise<CouncilOutcome> {
	const { config, question, call, signal, progress, context } = input;
	const timeoutMs = (config.timeoutSec ?? COUNCIL_DEFAULT_TIMEOUT_SEC) * 1000;
	const participants: CouncilParticipant[] = config.models.map((model) => ({ model }));
	// 비판·종합은 run이 호출 전에 보류를 다시 검사한다(답변은 시작 관문·대체가 맡는다).
	const run = (model: string, stage: CouncilStage, task: string): Promise<CouncilCallResult> => {
		const refusal = stage === "answer" ? undefined : input.quotaRefusal?.(model);
		return refusal === undefined
			? safeCall(call, {
					model,
					stage,
					task,
					timeoutMs,
					...(signal === undefined ? {} : { signal }),
					...(context === undefined ? {} : { context }),
				})
			: Promise.resolve({ ok: false, output: "", failure: refusal });
	};

	// (a) 독립 답변: 같은 질문만, 서로의 답 없이 병렬로.
	const prompt = answerPrompt(question, context);
	const answered = await Promise.all(participants.map((p) => run(p.model, "answer", prompt)));
	participants.forEach((p, i) => {
		const result = answered[i];
		if (result?.ok === true) p.answer = result.output;
		else p.failure = result === undefined ? "실행 실패" : reasonOf(result);
	});
	// (a') 대체: 실패(한도 소진·시간 초과 등)한 모델은 설정한 대체 모델로 한 번 다시 묻는다.
	// 단, 대체 모델이 쿼터 보류 중이면 부르지 않고 참여자를 원래 실패 그대로 남긴다
	// (대체된 모델이 비판·종합 단계에 그대로 쓰이므로, 검사를 빼면 우회가 협의 전체로 퍼진다).
	const retried = participants.filter((p) => p.failure !== undefined && config.fallbacks?.[p.model] !== undefined);
	await Promise.all(
		retried.map(async (p) => {
			const fallback = config.fallbacks?.[p.model] ?? "";
			if (input.quotaRefusal?.(fallback) !== undefined) return;
			const result = await run(fallback, "answer", prompt);
			p.replaced = { model: p.model, failure: p.failure ?? "" };
			p.model = fallback;
			if (result.ok) {
				p.answer = result.output;
				p.failure = undefined;
			} else p.failure = reasonOf(result);
		}),
	);
	const alive = participants.filter((p) => p.answer !== undefined);
	alive.forEach((p, i) => {
		p.label = LABELS[i] ?? String(i + 1);
	});
	const missing = participants.filter((p) => p.answer === undefined);
	progress?.(`1/3 독립 답변 ${alive.length}/${participants.length}개 도착${failedModels(missing)}.`);
	if (alive.length < 2) {
		const failed = participants.filter((p) => p.failure !== undefined);
		const reasons = failed.map((p) => `${p.model}: ${p.failure}`).join(", ");
		return finish(
			false,
			`협의 실패: 답한 모델이 ${alive.length}개뿐입니다(최소 2개). ${reasons}`,
			participants,
			"",
			context,
		);
	}

	// (b) 상호 비판: 자기 것을 뺀 다른 답을 익명 표지로만 보여 준다.
	if ((config.critiqueRounds ?? 1) > 0) {
		const critiqued = await Promise.all(
			alive.map((p) =>
				run(
					p.model,
					"critique",
					critiquePrompt(
						question,
						p.label ?? "",
						alive.filter((o) => o !== p).map((o) => ({ label: o.label ?? "", text: o.answer ?? "" })),
						context,
					),
				),
			),
		);
		alive.forEach((p, i) => {
			const result = critiqued[i];
			if (result?.ok === true) p.critique = result.output;
			else p.critiqueFailure = result === undefined ? "실행 실패" : reasonOf(result);
		});
		const silent = alive.filter((p) => p.critique === undefined);
		progress?.(`2/3 상호 비판 ${alive.length - silent.length}/${alive.length}개 도착${failedModels(silent)}.`);
	}

	// (c) 종합.
	const answers = alive.map((p) => ({ label: p.label ?? "", text: p.answer ?? "" }));
	const critiques = alive
		.filter((p) => p.critique !== undefined)
		.map((p) => ({ label: p.label ?? "", text: p.critique ?? "" }));
	// 기본 종합 모델은 models[0]이되, 그 모델이 실패해 대체됐으면 대체 모델(죽은 모델에 종합을 맡기지 않는다).
	// 명시한 종합 모델도 마찬가지: 대체됐으면 대체 모델, 대체마저 실패했으면 살아남은 첫 모델.
	const replacedSynth =
		config.synthModel === undefined ? undefined : participants.find((p) => p.replaced?.model === config.synthModel);
	const synthModel =
		replacedSynth !== undefined
			? replacedSynth.answer !== undefined
				? replacedSynth.model
				: (alive[0]?.model ?? config.models[0] ?? "")
			: (config.synthModel ?? alive[0]?.model ?? config.models[0] ?? "");
	const synth = await run(synthModel, "synth", synthPrompt(question, answers, critiques, context));
	if (!synth.ok) {
		return finish(false, `협의 실패: 종합(${synthModel})이 ${reasonOf(synth)}`, participants, "", context);
	}
	return finish(true, synth.output, participants, synthModel, context);
}

function finish(
	ok: boolean,
	main: string,
	participants: CouncilParticipant[],
	synthModel: string,
	context?: CouncilContext,
): CouncilOutcome {
	const lines = participants.map((p) => {
		const swap = p.replaced === undefined ? "" : ` [${p.replaced.model} 실패(${p.replaced.failure})로 대체]`;
		if (p.answer === undefined) return `• ${p.model}${swap}: ⚠ 실패(${p.failure ?? "알 수 없음"}) — 제외`;
		const critique = p.critiqueFailure === undefined ? "" : ` (비판 실패: ${p.critiqueFailure})`;
		return `• ${p.model}(${p.label})${swap}: ${oneLine(p.answer)}${critique}`;
	});
	const head = ok ? `🧑‍⚖️ 협의 결과 · 종합 ${synthModel}` : "🧑‍⚖️ 협의가 끝나지 못했습니다";
	const text = redact(`${head}\n\n${main.trim()}\n\n**모델별 요약**\n${lines.join("\n")}`);
	const sections = participants.map((p) => {
		const parts = [
			`## ${p.model}${p.label === undefined ? "" : ` (${p.label})`}${p.replaced === undefined ? "" : ` — ${p.replaced.model} 실패(${p.replaced.failure})로 대체`}`,
			p.answer === undefined ? `실패: ${p.failure ?? ""}` : `### 독립 답변\n${p.answer}`,
		];
		if (p.critique !== undefined && p.critique !== "") parts.push(`### 비판\n${p.critique}`);
		return parts.join("\n\n");
	});
	const provenance = context === undefined ? "" : `${contextReport(context)}\n\n`;
	const report = redact(`# 협의 원문\n\n${provenance}## 종합\n\n${main.trim()}\n\n${sections.join("\n\n")}\n`);
	return { ok, text, report, participants };
}

/** The report's first section: which lane's snapshot the council read, and whether the diff itself was in it. */
function contextReport(context: CouncilContext): string {
	return [
		"## 레인 컨텍스트",
		`- 레인: ${context.lane}`,
		`- 브랜치: ${context.branch ?? "(없음)"}`,
		`- 커밋: ${context.sha ?? "(없음)"}`,
		`- diff: ${context.diffIncluded ? "포함 (lane.diff)" : "미포함 (stat만)"}`,
	].join("\n");
}
