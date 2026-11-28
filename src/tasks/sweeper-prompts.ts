export const NUDGE_HEAD =
	"Outcome 판정이 아직 미도달입니다. 아래를 채우거나, 진행할 수 없으면 PROGRESS.md status를 blocked로 바꾸고 사유를 적으세요.";
/** The prompt a block gets once before it reaches the owner (the worker's `blocked_reason` follows as one line). */
export const BLOCK_RETRY_HEAD =
	"막힘으로 보고하기 전에 한 번 더: 지금까지와 다른 접근을 하나 이상 시도하라. 풀리면 `status: working`으로 돌려 이어 가라. 그래도 막히면 시도한 것 2가지와 결과를 `blocked_reason`에 적고 `updated`를 고친 뒤 멈춰라. 승인·자격증명·실계정·오너만 정할 범위 선택이 원인이면 시도하지 말고 `needs_owner: yes`를 쓰고 `updated`를 고쳐라.";
/** Sent once per block and HEAD when every `[check: …]` passes while PROGRESS still says blocked (records mode: no docs commit). */
export const blockedChecksPassHead = (recordsInRepo: boolean): string =>
	`jabbu가 이 HEAD에서 수락기준 \`[check: …]\`를 다시 돌렸고 모두 통과했다. 막힌 원인이 검사 환경(명령을 못 찾음 등)이었다면 해소됐으니 PROGRESS.md를 \`status: working\`(끝났으면 완료 상태)으로 돌리고 \`updated\`를 고쳐 ${recordsInRepo ? "docs만 커밋하라" : "저장하라(기록 문서는 커밋하지 않는다)"}. 다른 이유로 막혔다면 그대로 두라.`;
