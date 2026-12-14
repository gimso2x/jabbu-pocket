/** The answer-only notice a closed lane puts in front of the owner's message (`buildClosedLaneQuestion`); the store strips it when it compares a re-received text with the stored one. */
export const CLOSED_LANE_NOTICE =
	"[jabbu] 이 레인은 closed(완료)입니다. 아래 오너 메시지에 답만 하고 파일 수정·커밋·`jabbu_claim_done`·`jabbu_lane_progress`는 하지 마세요. 수정이 필요하면 오너에게 이 스레드에 `!reopen <지시>`를 쓰라고 안내하세요.";
