// `get_state`의 `isSettled`는 볼 수 있는 순간의 값일 뿐이다: 목표·대화상자·도구 시작이 그 응답을 읽는 도중에
// 도착하면 방금 받은 settled 스냅샷은 이미 낡았다. 이 카운터는 그런 네이티브 활동마다 올라가고, 읽기 전에 잰 값과
// 확인 시점의 값을 비교하면 낡은 스냅샷을 버릴 수 있다 (SA #99 `modelIdleVersion`의 jabbu 판).
import type { OmpEvent } from "./driver";
import { DIALOG_METHODS } from "./rpc-dialog";

/** 세션을 다시 바쁘게 만들 수 있는 이벤트: 목표·루프·어드바이저 검토·일시정지가 갱신되거나 에이전트/도구 실행이 시작된 순간. */
const STALE_IDLE_EVENTS: ReadonlySet<string> = new Set([
	"goal_updated",
	"loop_updated",
	"advisor_reviewing_changed",
	"paused_changed",
	"agent_start",
	"tool_execution_start",
]);

/** Native activity counter: an idle snapshot is only trustworthy while this number did not move across its read. */
export class IdleVersion {
	#value = 0;

	get value(): number {
		return this.#value;
	}

	/** Counts `event` when it could have changed omp's idle state (a dialog still waiting for the owner counts). */
	note(event: OmpEvent): void {
		if (STALE_IDLE_EVENTS.has(event.type)) {
			this.#value += 1;
			return;
		}
		if (
			event.type === "extension_ui_request" &&
			typeof event.id === "string" &&
			DIALOG_METHODS.has(String(event.method))
		)
			this.#value += 1;
	}
}
