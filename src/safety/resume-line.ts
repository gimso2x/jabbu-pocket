import { parseChatOrigin } from "../core/origin-key";
import { koBoth, type PromptLanguage, say } from "../prompt-language";
import { INJECT_TARGET_HEAD } from "./inject-target";

/** Whether `originKey` is a thread of a server channel: the only conversation the daemon lets `followup arm` mark (a DM has none, a channel without a thread has none to mark). */
export function isArmableThread(originKey: string): boolean {
	const ref = parseChatOrigin(originKey);
	return ref?.kind === "ch" && ref.threadId !== undefined;
}

/** The English stand-in for the inject target: the header line's value is copied as is. */
export const EN_INJECT_TARGET = `<exact value of this turn's header ${INJECT_TARGET_HEAD} line>`;

/** The background-resume line for a conversation `followup arm` refuses: the same detached run and `inject`, without a followup id. */
export function plainResumeLine(cli: string, target: string, language: PromptLanguage): string {
	return say(
		koBoth(
			`- 10분 넘는 작업을 턴 안에서 기다리면 이 대화와 재시작이 막힌다(그 안쪽은 턴에서). 분리 실행해 단계마다 \`notify --text '[진행] n/m <단계>'\`, 끝날 때(성패 모두) \`${cli} inject ${target} --as-owner --text '[자동 후속] <작업> 끝남(<결과>). 다음: <일>'\`을 걸고 보고 후 턴을 끝낸다.`,
			`Work under ~10 min runs in the turn; waiting in it on longer work blocks this conversation and the restart drain: run detached, have the script post each step with notify --text '[진행] n/m <step>', chain \`${cli} inject ${EN_INJECT_TARGET} --as-owner --text '[자동 후속] <task> done(<result>). Next: <step>'\` to its end (success or failure), report, end the turn.`,
		),
		language,
	);
}
