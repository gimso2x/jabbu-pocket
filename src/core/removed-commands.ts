/**
 * Chat commands that existed once and what to use instead. The names stay recognized on purpose: a typed one is answered
 * here instead of reaching the model as a prompt, and old ledger rows of them keep counting as commands for restart
 * recovery (`COMMAND_OP_REF`) and recall (`isRecallBookkeeping`).
 */
const REMOVED_COMMANDS = {
	distill: "스킬을 만들거나 고치려면 이 대화에서 바로 부탁하세요.",
	handoff: "맥락을 줄이려면 `!compact`, 새로 시작하려면 `!new`를 쓰세요.",
	usage: "사용량과 비용은 현황판(`jabbu-pocket dashboard`)에서 보세요.",
	"usage-reset": "쿼터 보류는 서버에서 `jabbu-pocket quota lift`로 푸세요.",
	thinking: "`!preset`으로 thinking이 정해진 프리셋을 고르거나 설정의 `thinking`을 바꾸세요.",
	fast: "대신할 명령은 없습니다. 더 빠른 답이 필요하면 `!model`로 모델을 바꾸세요.",
} as const;

export type RemovedCommand = keyof typeof REMOVED_COMMANDS;

export const REMOVED_COMMAND_NAMES = Object.keys(REMOVED_COMMANDS) as RemovedCommand[];

/** The one-line answer to a removed command. */
export function removedCommandText(name: RemovedCommand): string {
	return `🗑 \`!${name}\` 명령은 지웠습니다. ${REMOVED_COMMANDS[name]}`;
}
