import { MONITOR_ORIGIN_PREFIX } from "../core/origin-prefixes";
import { redact } from "../redact";

/**
 * The thread text of a turn warning, or undefined when it is not posted. A monitor's cost warning would repeat on every
 * fire, so its log line is its record. A monitor's model warning (once per expected/actual pair) lands at the top of
 * its result channel: it names the monitor and how to fix the pinned model (`model: null` drops the pin), since a
 * pinned model omp lacks otherwise runs on another model unseen.
 */
export function turnWarningNotice(
	info: { originKey: string; text: string; kind: "cost" | "model" },
	monitorName: (id: string) => string | undefined,
): string | undefined {
	const text = redact(info.text);
	if (!info.originKey.startsWith(MONITOR_ORIGIN_PREFIX)) return text;
	if (info.kind === "cost") return undefined;
	const id = info.originKey.slice(MONITOR_ORIGIN_PREFIX.length);
	const name = monitorName(id);
	const label = name === undefined ? id : `${name} (${id})`;
	return `[모니터 ${label}] ${text}\n모니터 모델을 고치려면 \`jabbu-pocket monitors update ${id} --json '{"model":"<provider/id>"}'\`, 기본 모델로 돌리려면 \`'{"model":null}'\`을 쓰세요.`;
}
