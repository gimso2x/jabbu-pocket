// `!council`의 협의 본체: 독립 답변 → 상호 비판(익명) → 종합, 세 단계로 유한하게 끝난다. 모델 호출은 주입(`CouncilCall`).

import { cutCodePointSafe } from "../channel/text";
import type { CouncilConfig } from "../config-council";
import { byteLength, redact } from "../redact";
import { clipWithin, NO_TOOL_PROMPT_MAX_BYTES, shareBudget } from "./council-budget";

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

interface LabeledText {
	label: string;
	text: string;
}

interface PromptSection {
	heading: string;
	/** 잘렸다는 경고에 쓰는 항목 이름. */
	kind: "답" | "비판";
	items: ReadonlyArray<LabeledText>;
}

interface BuiltPrompt {
	prompt: string;
	/** 상한(`ANSWER_CLIP`·바이트) 때문에 줄인 것들의 이름. 비었으면 전부 그대로 실었다. */
	cut: string[];
}

/** 레인 자료가 이보다 작게만 남으면 조각을 싣지 않고 블록째 뺀다. */
const CONTEXT_MIN_BYTES = 200;

/** 남은 `room` 바이트에 맞춘 레인 자료: 다 들어가면 그대로, 모자라면 본문을 자르고, 거의 없으면 뺀다. */
function fitContext(context: CouncilContext | undefined, room: number): CouncilContext | undefined {
	if (context === undefined || byteLength(withContext("", context)) <= room) return context;
	const textRoom = room - byteLength(withContext("", { ...context, text: "" }));
	return textRoom < CONTEXT_MIN_BYTES ? undefined : { ...context, text: clipWithin(context.text, textRoom) };
}

/**
 * 비판·종합 프롬프트를 만드는 한 경로. `maxBytes`(도구 없는 모델)를 넘으면 뒤를 통째로 자르지 않고, 고정 문구를 뺀
 * 바이트를 질문·답·비판이 나눠 갖고 레인 자료는 그 나머지를 쓴다: 모든 참가자의 것이 앞부분이라도 실려야 한다.
 */
function buildPrompt(
	intro: string,
	question: string,
	sections: readonly PromptSection[],
	context: CouncilContext | undefined,
	maxBytes: number | undefined,
): BuiltPrompt {
	const render = (asked: string, bodies: readonly string[]): string => {
		let next = 0;
		const blocks = sections.map(
			(section) =>
				`${section.heading}\n${section.items.map((item) => `### ${item.label}\n${bodies[next++] ?? ""}`).join("\n\n")}`,
		);
		return [ANSWER_RULES, intro, `## 질문\n${asked}`, ...blocks].join("\n\n");
	};
	const clipped = sections.flatMap((section) => section.items.map((item) => cutCodePointSafe(item.text, ANSWER_CLIP)));
	let asked = question;
	let bodies = clipped;
	let block = context;
	if (maxBytes !== undefined && byteLength(withContext(render(question, clipped), context)) > maxBytes) {
		const room = maxBytes - byteLength(render("", []));
		const [questionShare = 0, ...shares] = shareBudget([question, ...clipped].map(byteLength), room);
		asked = clipWithin(question, questionShare);
		bodies = clipped.map((text, i) => clipWithin(text, shares[i] ?? 0));
		block = fitContext(context, maxBytes - byteLength(render(asked, bodies)));
	}
	const cut = asked === question ? [] : ["질문"];
	let next = 0;
	for (const section of sections) {
		const labels = section.items.filter((item) => bodies[next++] !== item.text).map((item) => item.label);
		if (labels.length > 0) cut.push(`${section.kind} ${labels.join("·")}`);
	}
	if (block !== context) cut.push("레인 자료");
	return { prompt: withContext(render(asked, bodies), block), cut };
}

export function critiquePrompt(
	question: string,
	own: string,
	others: ReadonlyArray<LabeledText>,
	context?: CouncilContext,
	maxBytes?: number,
): BuiltPrompt {
	return buildPrompt(
		`당신은 이 질문에 이미 답했습니다(당신의 표지: ${own}). 아래는 다른 참가자의 익명 답변입니다. 각 답에 대해 동의하는 점, 반박할 점, 빠진 점을 짧게(답변마다 3줄 이내) 쓰세요. 새 답을 처음부터 쓰지 마세요.`,
		question,
		[{ heading: "## 다른 참가자의 답변", kind: "답", items: others }],
		context,
		maxBytes,
	);
}

export function synthPrompt(
	question: string,
	answers: ReadonlyArray<LabeledText>,
	critiques: ReadonlyArray<LabeledText>,
	context?: CouncilContext,
	maxBytes?: number,
): BuiltPrompt {
	const sections: PromptSection[] = [{ heading: "## 독립 답변", kind: "답", items: answers }];
	if (critiques.length > 0)
		sections.push({ heading: "## 상호 비판(표지는 비판한 참가자)", kind: "비판", items: critiques });
	return buildPrompt(
		"여러 참가자(익명 A/B/…)가 한 질문에 독립으로 답했고 서로를 비판했습니다. 이를 종합해 다음 세 절로 정리하세요: `## 합의점`, `## 쟁점`(참가자 표지를 넣어 어디서 갈렸는지), `## 권고`(하나의 결론). 참가자 이름을 추측하지 마세요.",
		question,
		sections,
		context,
		maxBytes,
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
	const capOf = (model: string): number | undefined =>
		config.noToolModels?.includes(model) === true ? NO_TOOL_PROMPT_MAX_BYTES : undefined;
	/** 줄여 보낸 호출마다 한 줄: 조용히 빠진 입력이 온전한 결과로 보이지 않게 결과 글과 원문에 붙는다. */
	const notes: string[] = [];
	// 비판·종합은 run이 호출 전에 보류를 다시 검사한다(답변은 시작 관문·대체가 맡는다).
	const run = (
		model: string,
		stage: CouncilStage,
		task: string,
		cut: readonly string[] = [],
	): Promise<CouncilCallResult> => {
		const refusal = stage === "answer" ? undefined : input.quotaRefusal?.(model);
		if (refusal !== undefined) return Promise.resolve({ ok: false, output: "", failure: refusal });
		if (cut.length > 0) {
			const name = stage === "critique" ? "비판" : "종합";
			notes.push(`⚠ 입력 상한 때문에 줄여서 넣음 — ${name}(${model}): ${cut.join(", ")}`);
		}
		return safeCall(call, {
			model,
			stage,
			task,
			timeoutMs,
			...(signal === undefined ? {} : { signal }),
			...(context === undefined ? {} : { context }),
		});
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
			{ model: "", swap: "" },
			context,
			[],
		);
	}

	// (b) 상호 비판: 자기 것을 뺀 다른 답을 익명 표지로만 보여 준다.
	if ((config.critiqueRounds ?? 1) > 0) {
		const critiqued = await Promise.all(
			alive.map((p) => {
				const built = critiquePrompt(
					question,
					p.label ?? "",
					alive.filter((o) => o !== p).map((o) => ({ label: o.label ?? "", text: o.answer ?? "" })),
					context,
					capOf(p.model),
				);
				return run(p.model, "critique", built.prompt, built.cut);
			}),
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
	// 종합은 원하는 모델(명시한 `synthModel`, 없으면 models[0])에 맡기되, 답하지 못했거나 이어서 부를 수 없는 모델에는 맡기지 않는다.
	const wanted = config.synthModel ?? config.models[0] ?? "";
	const first = synthModelFor(wanted, participants, alive);
	const held = (model: string): boolean => input.quotaRefusal?.(model) !== undefined;
	const { model: synthModel, why } = usableSynth(first, alive, held);
	const reason = first === wanted ? why : "답하지 못해";
	const swap = synthModel === wanted ? "" : ` (${wanted}가 ${reason} 바꿈)`;
	const built = synthPrompt(question, answers, critiques, context, capOf(synthModel));
	const synth = await run(synthModel, "synth", built.prompt, built.cut);
	if (!synth.ok) {
		const failure = `협의 실패: 종합(${synthModel})이 ${reasonOf(synth)}${swap}`;
		return finish(false, failure, participants, { model: synthModel, swap: "" }, context, notes);
	}
	return finish(true, synth.output, participants, { model: synthModel, swap }, context, notes);
}

/**
 * 답한 참가자면 그대로, 대체된 모델이면 답한 대체 모델, 답하지 못한 참가자면 살아남은 첫 모델.
 * 참가자가 아닌 모델(따로 둔 종합 모델)은 그대로 부른다.
 */
function synthModelFor(
	wanted: string,
	participants: readonly CouncilParticipant[],
	alive: readonly CouncilParticipant[],
): string {
	if (alive.some((p) => p.model === wanted)) return wanted;
	const first = alive[0]?.model ?? wanted;
	const replaced = participants.find((p) => p.replaced?.model === wanted);
	if (replaced !== undefined) return replaced.answer === undefined ? first : replaced.model;
	return participants.some((p) => p.model === wanted) ? first : wanted;
}

/**
 * `first`가 비판에 실패했거나 쿼터 보류 중이면 대신 종합할 답한 모델: 비판까지 성공하고 보류가 아닌 모델, 없으면
 * 보류가 아닌 모델, 그것도 없으면 `first` 그대로(종합 호출이 그 사유로 실패한다). `why`는 `first`를 건너뛴 사유.
 */
function usableSynth(
	first: string,
	alive: readonly CouncilParticipant[],
	held: (model: string) => boolean,
): { model: string; why: string } {
	const failedCritique = alive.some((p) => p.model === first && p.critiqueFailure !== undefined);
	const why = held(first) ? "쿼터 보류 중이라" : failedCritique ? "비판에 실패해" : "";
	if (why === "") return { model: first, why };
	const open = alive.filter((p) => !held(p.model));
	const next = open.find((p) => p.critiqueFailure === undefined) ?? open.find((p) => p.model === first) ?? open[0];
	return { model: next?.model ?? first, why };
}

function finish(
	ok: boolean,
	main: string,
	participants: CouncilParticipant[],
	synth: { model: string; swap: string },
	context: CouncilContext | undefined,
	notes: readonly string[],
): CouncilOutcome {
	const lines = participants.map((p) => {
		const swap = p.replaced === undefined ? "" : ` [${p.replaced.model} 실패(${p.replaced.failure})로 대체]`;
		if (p.answer === undefined) return `• ${p.model}${swap}: ⚠ 실패(${p.failure ?? "알 수 없음"}) — 제외`;
		const critique = p.critiqueFailure === undefined ? "" : ` (비판 실패: ${p.critiqueFailure})`;
		return `• ${p.model}(${p.label})${swap}: ${oneLine(p.answer)}${critique}`;
	});
	const head = ok ? `🧑‍⚖️ 협의 결과 · 종합 ${synth.model}${synth.swap}` : "🧑‍⚖️ 협의가 끝나지 못했습니다";
	const warnings = notes.length === 0 ? "" : `\n\n${notes.join("\n")}`;
	const text = redact(`${head}\n\n${main.trim()}\n\n**모델별 요약**\n${lines.join("\n")}${warnings}`);
	const sections = participants.map((p) => {
		const parts = [
			`## ${p.model}${p.label === undefined ? "" : ` (${p.label})`}${p.replaced === undefined ? "" : ` — ${p.replaced.model} 실패(${p.replaced.failure})로 대체`}`,
			p.answer === undefined ? `실패: ${p.failure ?? ""}` : `### 독립 답변\n${p.answer}`,
		];
		if (p.critique !== undefined && p.critique !== "") parts.push(`### 비판\n${p.critique}`);
		return parts.join("\n\n");
	});
	const provenance = context === undefined ? "" : `${contextReport(context)}\n\n`;
	const changed = synth.swap === "" ? "" : `종합 ${synth.model}${synth.swap}\n\n`;
	const body = `${changed}${main.trim()}\n\n${sections.join("\n\n")}`;
	const report = redact(`# 협의 원문\n\n${provenance}## 종합\n\n${body}${warnings}\n`);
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
