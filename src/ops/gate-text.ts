import * as gates from "./gates";

/** The gate thresholds the screens put into words; shipped to the page as JSON next to the renderers. */
export const GATE_LIMITS = {
	backupMaxAgeMs: gates.BACKUP_MAX_AGE_MS,
	sweepStalledMs: gates.SWEEP_STALLED_MS,
	socketDownMs: gates.SOCKET_DOWN_MS,
	inboundStarvationMs: gates.INBOUND_STARVATION_MS,
	originSilentMs: gates.ORIGIN_SILENT_MS,
	deliveryOverdueMs: gates.DELIVERY_OVERDUE_MS,
	ambiguousStuckMs: gates.AMBIGUOUS_STUCK_MS,
	laneStuckMs: gates.LANE_STUCK_MS,
	monitorFailureWindowMs: gates.MONITOR_FAILURE_WINDOW_MS,
	monitorOverdueMs: gates.MONITOR_OVERDUE_MS,
	turnsFailingWindowMs: gates.TURNS_FAILING_WINDOW_MS,
	turnsFailingThreshold: gates.TURNS_FAILING_THRESHOLD,
	drainOrphanedMs: gates.DRAIN_ORPHANED_MS,
};

/**
 * A health gate in words: the owner-facing name, its numbers taken from the gate constants, and the one thing to do
 * (backticks mark commands). A gate not listed keeps its own name. Self-contained apart from `GATE_LIMITS` (both are
 * shipped to the page).
 */
export function gateText(name: string): { label: string; todo: string } {
	const limits = GATE_LIMITS;
	const span = (ms: number): string =>
		ms % 3_600_000 === 0
			? `${ms / 3_600_000}시간`
			: ms % 60_000 === 0
				? `${ms / 60_000}분`
				: `${Math.round(ms / 1000)}초`;
	const TEXT: Record<string, [string, string]> = {
		turns_failing: [
			`최근 ${span(limits.turnsFailingWindowMs)} 턴 실패가 ${limits.turnsFailingThreshold}회 이상`,
			"최근 `turn_failed` 사유를 로그에서 확인",
		],
		lanes_stuck: [
			`레인이 ${span(limits.laneStuckMs)} 넘게 멈춤·머지 대기`,
			"멈춘 레인 스레드에서 이어 가거나 닫기, 머지 대기 레인은 머지·정리하기",
		],
		backup_age: [`백업이 ${span(limits.backupMaxAgeMs)} 넘게 없음`, "백업 타이머·`jabbu-pocket backup` 확인"],
		offsite_age: [
			`오프사이트 백업이 ${span(limits.backupMaxAgeMs)} 넘게 없음`,
			"오프사이트 접속·`jabbu-pocket backup` 재실행 확인",
		],
		sweep_stalled: [
			`스윕 하트비트가 ${span(limits.sweepStalledMs)} 넘게 멈춤`,
			"`systemctl --user status jabbu`로 데몬 확인",
		],
		discord_disconnected: [
			`Discord 게이트웨이가 ${span(limits.socketDownMs)} 넘게 끊김`,
			"네트워크·Discord 토큰과 데몬 로그 확인",
		],
		discord_channels_unreadable: [
			"설정한 Discord 채널을 읽지 못해 백필 격리됨",
			"Discord 채널 보기·메시지 기록 권한 확인 뒤 `jabbu-pocket reload`",
		],
		inbound_starved: [`턴이 ${span(limits.inboundStarvationMs)} 넘게 응답 없음`, "`jabbu-pocket status`로 턴 확인"],
		origin_silent: [`받은 메시지가 ${span(limits.originSilentMs)} 넘게 대기`, "`jabbu-pocket status`로 대화 확인"],
		deliveries_overdue: [`전달이 ${span(limits.deliveryOverdueMs)} 넘게 밀림`, "데몬 로그에서 전달 실패 사유 확인"],
		deliveries_ambiguous_stuck: [
			`전달 불확실 항목이 ${span(limits.ambiguousStuckMs)} 넘게 남음`,
			"`jabbu-pocket deliveries list`로 확인한 뒤 `ack` 또는 `resend`로 정리",
		],
		monitors_failed: [
			`최근 ${span(limits.monitorFailureWindowMs)} 안에 실패한 뒤 아직 성공하지 못한 모니터`,
			"현황판 모니터 화면에서 연속 실패·최근 실행 비고 확인",
		],
		monitors_stalled: [`모니터 실행이 ${span(limits.monitorOverdueMs)} 넘게 밀림`, "모니터 실행·drain 상태 확인"],
		omp_runtime: ["omp 실행 환경 이상", "`omp --version`이 `omp/<버전>`을 내는지 확인"],
		frozen: ["동결 켜짐", "동결 사유 확인 뒤 `jabbu-pocket unfreeze`"],
		ledger_unreadable: ["장부(DB)를 읽지 못함", "DB 파일 권한·디스크 확인"],
		disk_low: ["디스크 여유 공간 부족", "`df -h` 확인·`jabbu-pocket gc`·백업 정리"],
		host_pressure: ["호스트 부하·메모리 압박(시스템·cgroup)", "`uptime`·`free -m`·`systemd-cgtop` 확인"],
		drain_orphaned: [
			`apply가 죽은 뒤 drain이 ${span(limits.drainOrphanedMs)} 넘게 남음(새 메시지 보류 중)`,
			"`jabbu-pocket drain --cancel`로 풀고 `jabbu-pocket apply` 다시 실행",
		],
		inbound_identity_conflicts: [
			"같은 메시지 id가 다른 내용으로 다시 들어옴(기록만, 막지 않음)",
			"로그의 `inbound_identity_conflict`로 id·길이 확인",
		],
		cost_cap: ["오늘 비용이 하루 상한을 넘음(알림만, 모니터는 계속 돎)", "현황판 비용 카드에서 확인, 자정에 닫힘"],
	};
	const known = TEXT[name];
	return known === undefined ? { label: name, todo: "`jabbu-pocket gates` 확인" } : { label: known[0], todo: known[1] };
}
