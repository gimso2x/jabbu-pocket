// `omp -p --mode json` 한 번의 실행: 이벤트 줄에서 최종 답과 모델 호출 비용(`usage.cost.total`)을 읽는다(`!council`의 비용 집계용).

import { withOmpProfile } from "../omp/env";
import { withHostedBaseOverlay } from "../omp/hosted-overlay";
import { withSystemPromptFile } from "../omp/system-prompt-file";
import { redactThenClip } from "../redact";
import { messageCost } from "../turn/turn-cap";
import { dispatchEnv, type OmpPrintOptions, type OmpPrintResult, ompPrintArgs, realProcessRunner } from "./omp";

/** json 이벤트 스트림은 답이 여러 번 되풀이되므로 일반 stdout 상한보다 넉넉히 모은다. */
const JSON_STDOUT_CAP = 8_000_000;

export interface OmpJsonResult extends OmpPrintResult {
	/** 이 실행의 모든 assistant 메시지 비용 합(omp 정가 환산 달러). 실패·시간 초과여도 그때까지 모인 만큼. */
	costUsd: number;
	/** 가격이 매겨진 assistant 메시지 수. */
	calls: number;
}

function textOf(message: { content?: unknown }): string {
	if (!Array.isArray(message.content)) return "";
	return message.content
		.map((part: unknown) =>
			typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text"
				? String((part as { text?: unknown }).text ?? "")
				: "",
		)
		.join("");
}

/** 이벤트 줄들에서 마지막 assistant 답 글과 비용·호출 수를 모은다. 해석 못 하는 줄(잘린 끝줄 포함)은 건너뛴다. */
export function parseJsonRun(stdout: string): { text: string; costUsd: number; calls: number } {
	let text = "";
	let costUsd = 0;
	let calls = 0;
	for (const line of stdout.split("\n")) {
		if (!line.startsWith('{"type":"message_end"')) continue;
		let event: { message?: { role?: unknown; content?: unknown } };
		try {
			event = JSON.parse(line) as typeof event;
		} catch {
			continue;
		}
		const message = event.message;
		if (message?.role !== "assistant") continue;
		const cost = messageCost(message);
		if (cost > 0) {
			costUsd += cost;
			calls += 1;
		}
		const said = textOf(message);
		if (said.trim() !== "") text = said;
	}
	return { text, costUsd, calls };
}

/** `runOmpPrint`와 같은 인자·환경·실패 표기로 `--mode json`을 돌려 사용량까지 돌려준다. */
export async function runOmpPrintJson(options: OmpPrintOptions): Promise<OmpJsonResult> {
	const result = await withSystemPromptFile(
		[...ompPrintArgs(withHostedBaseOverlay(options)), "--mode", "json", "--", options.task],
		(argv) =>
			(options.run ?? realProcessRunner)(argv, {
				cwd: options.cwd,
				timeoutMs: options.timeoutMs ?? 600_000,
				stdoutCap: JSON_STDOUT_CAP,
				env: {
					...withOmpProfile(dispatchEnv(options.inheritedEnv ?? process.env), options.ompProfile),
					...options.env,
				},
				...(options.signal === undefined ? {} : { signal: options.signal }),
			}),
	);
	const parsed = parseJsonRun(result.stdout);
	const suffix = result.timedOut ? "\n\n[시간 초과로 중단됨 — 출력 일부만 수집]" : "";
	const output = `${redactThenClip(parsed.text.trim(), options.maxChars ?? 8_000)}${suffix}`.trim();
	const said = redactThenClip(result.stderr?.trim().split("\n").at(-1) ?? "", 160);
	return {
		ok: !result.timedOut && result.code === 0,
		output: output === "" ? "(빈 출력)" : output,
		code: result.code,
		timedOut: result.timedOut,
		costUsd: parsed.costUsd,
		calls: parsed.calls,
		...(result.code === 0 ? {} : { failure: `종료 코드 ${result.code ?? "없음"}${said === "" ? "" : `: ${said}`}` }),
	};
}
