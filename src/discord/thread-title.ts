// 새 오너 스레드의 자동 제목: `omp -p` 한 번으로 짧은 한 줄을 받아 `<title>` 태그에서 꺼낸다. 실패는 전부 undefined(폴백).
import { oneLine, progressLine } from "../channel/text";
import type { JabbuConfig } from "../config";
import { THREAD_TITLE_TIMEOUT_DEFAULT_MS, type ThreadTitleConfig } from "../config-thread-title";
import { dispatchEnv } from "../dispatch/omp";
import { type ProcessRunner, realProcessRunner } from "../dispatch/process-runner";
import { withOmpProfile } from "../omp/env";
import { workingThreadName } from "./thread-status";

const TITLE_TAG = /<title>([\s\S]*?)<\/title>/i;
const STATUS_PREFIX = /^\[(?:working|waiting|done)\]\s*/i;
const WRAPPING_QUOTES = /^["'`\u201c\u201d\u2018\u2019]+|["'`\u201c\u201d\u2018\u2019]+$/g;
/** 모델에 넣는 오너 첫 메시지의 최대 길이(제어문자 정리 뒤). */
const INPUT_MAX = 500;

/** 모델 출력에서 `<title>` 내용을 꺼내 한 줄로 다듬는다(따옴표·상태어 접두사 제거, 60자 절단). 태그·내용이 없으면 undefined. */
export function parseThreadTitle(output: string): string | undefined {
	const match = TITLE_TAG.exec(output);
	if (match === null) return undefined;
	let text = (match[1] ?? "").trim().replace(WRAPPING_QUOTES, "").trim();
	const prefix = STATUS_PREFIX.exec(text);
	if (prefix !== null) text = text.slice(prefix[0].length).trim();
	const line = progressLine(text.replace(/[\p{Cc}\s]+/gu, " ").trim());
	return line === "" ? undefined : line;
}

export interface ThreadTitleGeneratorOptions {
	/** omp 실행 파일(설치본의 `ompExecutable`). */
	ompBin: string;
	/** `omp -p` 자식의 `OMP_PROFILE`(대화 자식과 같게). */
	ompProfile?: string;
	model?: string;
	timeoutMs?: number;
	/** 대화 자식과 같은 정리된 환경(`process.env`). */
	inheritedEnv?: Record<string, string | undefined>;
	/** omp를 띄우는 대신 시험이 끼우는 러너. */
	run?: ProcessRunner;
}

/** 새 오너 스레드 제목을 짓는 `(text) => title | undefined`를 만든다. reject하지 않는다(실패는 undefined). */
export function threadTitleGenerator(
	options: ThreadTitleGeneratorOptions,
): (text: string) => Promise<string | undefined> {
	const run = options.run ?? realProcessRunner;
	const timeoutMs = options.timeoutMs ?? THREAD_TITLE_TIMEOUT_DEFAULT_MS;
	const argv = [
		options.ompBin,
		"-p",
		"--no-session",
		"--no-title",
		"--no-tools",
		"--thinking=off",
		...(options.model === undefined ? [] : ["--model", options.model]),
	];
	return async (text) => {
		// 공백·낱자 1~2개 입력은 모델을 부를 만하지 않다(그대로 폴백).
		if ([...text.replace(/\s/gu, "")].length < 3) return undefined;
		const env = withOmpProfile(dispatchEnv(options.inheritedEnv ?? process.env), options.ompProfile);
		const prompt = [
			"아래는 오너가 Discord에서 보낸 첫 메시지다. 이 대화로 열 작업을 나타내는 짧은 제목을 지어라.",
			"규칙: 한국어, 60자 이내, 한 줄, 마침표 없음, 따옴표 없음, 상태어([working] 등) 없음.",
			"설명 없이 <title>제목</title> 한 줄만 출력하라.",
			"",
			"메시지:",
			oneLine(text, INPUT_MAX),
		].join("\n");
		try {
			const result = await run([...argv, "--", prompt], { timeoutMs, stdoutCap: 2_000, env });
			return result.code === 0 && !result.timedOut ? parseThreadTitle(result.stdout) : undefined;
		} catch {
			return undefined;
		}
	};
}

/** `threadTitle` 설정에서 어댑터가 쓸 생성기를 만든다. 꺼져 있거나 없으면 undefined(첫 줄 폴백). */
export function threadTitleFromConfig(
	config: Pick<JabbuConfig, "threadTitle" | "ompExecutable" | "ompProfile">,
): ((text: string) => Promise<string | undefined>) | undefined {
	const title = config.threadTitle as ThreadTitleConfig | undefined;
	if (title === undefined || !title.enabled) return undefined;
	return threadTitleGenerator({
		ompBin: config.ompExecutable,
		ompProfile: config.ompProfile,
		model: title.model,
		timeoutMs: title.timeoutMs,
	});
}

/** 새 오너 스레드의 이름: 생성기가 준 제목이 있으면 그것, 없거나 실패하면 첫 줄 60자(비면 `jabbu`). */
export async function openThreadName(
	text: string,
	generate: ((text: string) => Promise<string | undefined>) | undefined,
): Promise<string> {
	const title = await generate?.(text).catch(() => undefined);
	return workingThreadName(title ?? (progressLine(text.split("\n")[0] ?? "") || "jabbu"));
}
