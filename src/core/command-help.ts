/** `!help` answer: the command surface in three short sections, under Discord's 2000-character message limit. */
const COMMON = "/help · /preset · /council · /repair · /model · /queue · /status · /stop · /new · /restart";
const TYPED =
	"!usage · !usage-reset · !thinking · !fast · !compact · !handoff · !resume · !followup · !distill · !home · !secret";
const LANE = "!reopen · !pr · !prwatch off <레인> · !pause · !unpause(`멈춰`·`계속`)";

/** `!help`·`/help` answer: what can be typed, without a model turn. */
export function helpCommandText(): string {
	return [
		"📖 명령어",
		`▪ 공통 10종(슬래시 /와 ! 둘 다): ${COMMON}`,
		"   예: `/status`는 `!status`, `/council 질문`은 `!council 질문`과 같습니다.",
		`▪ ! 전용: ${TYPED}`,
		`▪ 레인·작업 스레드 전용: ${LANE}`,
		"   `작업: <제목> @<절대경로>` — 그 경로에서 작업 레인을 엽니다.",
		"인자를 받는 명령만 뒤에 값을 붙일 수 있습니다(`!model`, `!queue drop <번호>` 등).",
	].join("\n");
}
