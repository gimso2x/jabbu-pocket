/**
 * Keys of the removed Slack channel: a config that still has one is refused with a note (no migration), so a Slack
 * setting never loads as a silent no-op.
 */
export const SLACK_KEYS = [
	"slack",
	"mentionFreeChannels",
	"peerBots",
	"requireMention",
	"escalationChannel",
	"logChannel",
] as const;

/** Note on the removed herdr agent board (`herdrBoard`, `dashboard.herdrWebUrl`): a config that still has either is refused. */
export const HERDR_BOARD_REMOVED = "제거된 herdr 에이전트 보드 설정: 키를 지운다";

/** Note on the removed herdr worker runtime (root `herdr`, `dispatchHosts.<h>.herdrBin`, `dispatchHosts.<h>.runtime: "herdr"`): a config that still has one is refused. */
export const HERDR_RUNTIME_REMOVED = '제거된 herdr 워커 런타임 설정: 키를 지운다 (원격 호스트는 runtime "ssh-omp")';
