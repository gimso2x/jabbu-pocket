import type { ConfigWarning } from "./config-validate";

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

/** Note on the removed TASK worker settings (root `workerOmpArgs`, `workerAgy`, `dispatchHosts.<h>.recordsDir`, `dispatchHosts.<h>.branchRules`): a config that still has one is refused. */
export const TASK_CONFIG_REMOVED = "제거된 TASK 워커 설정: 키를 지운다 (긴 구현은 작업 레인)";

/** Top-level keys of the removed TASK worker settings. */
export const REMOVED_ROOT_KEYS = ["workerOmpArgs", "workerAgy"] as const;

/** `dispatchHosts.<h>` keys of the removed TASK records and branch rules. */
export const REMOVED_HOST_KEYS = ["recordsDir", "branchRules"] as const;

/**
 * Keys of removed features that an old file may still hold, by block: each is dropped with a `config_key_ignored` warning
 * whatever its value, so the daemon still starts. `taskAutoLand.qa` takes the whole block with it (`config.ts`): lanes that
 * were to merge only after a QA must not merge without one.
 */
const IGNORED_KEYS = {
	"channels.discord": ["awayAfter", "awayChannelIds", "laneForumId"],
	taskAutoLand: ["qa"],
	dispatchPool: ["qaOffload", "qaFallbackLocal"],
	wikiNotes: ["turns"],
} as const;

/** `record` (the `block` of the file) without its removed keys; each one found is warned. */
export function dropIgnoredKeys(
	block: keyof typeof IGNORED_KEYS,
	record: Record<string, unknown>,
	warnings: ConfigWarning[],
): Record<string, unknown> {
	const kept = { ...record };
	for (const key of IGNORED_KEYS[block]) {
		if (!Object.hasOwn(kept, key)) continue;
		delete kept[key];
		warnings.push({ field: `${block}.${key}`, reason: "config_key_ignored" });
	}
	return kept;
}
