import type { ActionButton } from "../channel/port";
import type { RefreshOutcome } from "./scheduler";

const ACTION_PREFIX = "monitor-refresh:";

/** The action id of a monitor's 새로고침 button: the monitor id rides in it, so the click needs no stored value. */
export const monitorRefreshActionId = (monitorId: string): string => `${ACTION_PREFIX}${monitorId}`;

/** The monitor a 새로고침 click is for; `undefined` for any other action id. */
export function parseMonitorRefreshActionId(actionId: string): string | undefined {
	const match = /^monitor-refresh:(m[0-9a-f]{8})$/.exec(actionId);
	return match?.[1];
}

/** The button under the last message of a `refreshButton` monitor's verbatim answer. */
export const monitorRefreshButton = (monitorId: string): ActionButton => ({
	actionId: monitorRefreshActionId(monitorId),
	label: "🔄 새로고침",
});

/** The verbatim answer's op ref (`monitor:<id>:<event>:<attempt>:verbatim`): the monitor it belongs to. */
export function verbatimOpRefMonitor(opRef: string): string | undefined {
	const match = /^monitor:(m[0-9a-f]{8}):\d+:\d+:verbatim$/.exec(opRef);
	return match?.[1];
}

/** What the owner sees (ephemeral) after pressing the button. */
export function refreshReply(outcome: RefreshOutcome): string {
	switch (outcome.kind) {
		case "started":
			return "🔄 새로고침을 시작했습니다. 결과가 곧 올라옵니다.";
		case "busy":
			return "이미 실행 중입니다. 끝나면 결과가 올라옵니다.";
		case "frozen":
			return "동결 중이라 새로고침을 실행하지 않았습니다.";
		case "suppressed":
			return "스크립트가 올릴 내용이 없다고 답해 게시하지 않았습니다.";
		case "changed":
			return "스크립트가 도는 동안 모니터 설정이 바뀌어 결과를 버렸습니다. 다시 눌러 주세요.";
		case "unmet":
			return `스크립트가 조건 미충족(종료 코드 ${outcome.exitCode})으로 답해 게시하지 않았습니다.`;
		case "retrying":
			return "앞선 실행이 재시도 대기 중이라 새로고침하지 않았습니다. 재시도가 끝나면 다시 눌러 주세요.";
		case "disabled":
			return "꺼진 모니터라 새로고침을 실행하지 않았습니다.";
		case "restarting":
			return "봇이 재시작 중이라 새로고침을 실행하지 않았습니다. 잠시 뒤 다시 눌러 주세요.";
		case "check_failed":
			return `새로고침 스크립트가 실패했습니다: ${outcome.reason}`;
		case "unavailable":
			return "이 모니터는 지금 새로고침할 수 없습니다.";
	}
}
