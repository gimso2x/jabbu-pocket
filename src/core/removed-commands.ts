/**
 * Chat commands that existed once and what to use instead. The names stay recognized on purpose: a typed one is answered
 * here instead of reaching the model as a prompt, and old ledger rows of them keep counting as commands for restart
 * recovery (`COMMAND_OP_REF`) and recall (`isRecallBookkeeping`).
 */
const REMOVED_COMMANDS = {
	distill: "스킬을 만들거나 고치려면 이 대화에서 바로 부탁하세요.",
	handoff: "맥락을 줄이려면 `!compact`, 새로 시작하려면 `!new`를 쓰세요.",
	usage: "사용량과 비용은 현황판(`jabbu-pocket dashboard`)에서 보세요.",
	"usage-reset": "한도 사용률은 현황판(`jabbu-pocket dashboard`)에서 보고, 한도에 닿았으면 `!model`로 모델을 바꾸세요.",
	thinking:
		"`!preset`이나 설정의 `thinking`으로 정하세요. 예전에 고정한 값은 고정한 채널·스레드에서 `!preset 기본`으로 풉니다.",
	fast: "대신할 명령은 없습니다. 더 빠른 답이 필요하면 `!model`로 모델을 바꾸세요.",
	secret:
		"비밀값은 채팅에 쓰지 말고 서버의 `<jabbu 홈>/secrets/<이름>` 파일(0600)에 직접 저장하세요. 새 값은 봇을 재시작해야 로그와 답변에서 가려집니다.",
} as const;

export type RemovedCommand = keyof typeof REMOVED_COMMANDS;

export const REMOVED_COMMAND_NAMES = Object.keys(REMOVED_COMMANDS) as RemovedCommand[];

/** The one-line answer to a removed command. */
export function removedCommandText(name: RemovedCommand): string {
	return `🗑 \`!${name}\` 명령은 지웠습니다. ${REMOVED_COMMANDS[name]}`;
}
