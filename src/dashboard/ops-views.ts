import type { Section } from "../ops/section";
import { type HostChecksInfo, hostChecksLevel, repoCountsText } from "./host-checks";
import { esc } from "./text";

/** `호스트 점검` card in the `시스템` view; self-contained for `SCRIPT` (`html.ts`). */
export function renderHostChecksCard(
	checks: Section<HostChecksInfo>,
	hostChecksUrl: string | undefined,
	dur: (ms: number | null | undefined) => string,
	badge: (text: string, tone: string) => string,
	facts: (rows: Array<[string, string]>) => string,
	note: (text: string) => string,
	pushCard: (
		id: string,
		title: string,
		level: string,
		body: string,
		wide?: boolean,
		link?: { href: string; text: string },
	) => void,
): void {
	const link = hostChecksUrl === undefined ? undefined : { href: hostChecksUrl, text: "전체 보기" };
	if (!checks.ok) {
		pushCard("hosts", "호스트 점검", "bad", note(`호스트 점검을 읽지 못했어요: ${checks.error}`), true, link);
		return;
	}
	const rows: Array<[string, string]> = [];
	const lines: string[] = [];
	const line = (key: string, state: string, tone: string, word: string, label: string, detail: string) =>
		`<li class="gate-row is-open" data-check="${esc(key)}" data-state="${esc(state)}"><span class="sys-dot ${tone}" aria-hidden="true"></span><span class="gate-word">${word}</span><span class="gate-label">${esc(
			label,
		)}</span><code class="gate-detail">${esc(detail)}</code></li>`;
	for (const host of checks.hosts) {
		const age = host.reportAgeMs === null ? "보고 없음" : `${dur(host.reportAgeMs)} 전`;
		const repo = host.repoCounts === undefined ? undefined : repoCountsText(host.repoCounts);
		const repoShown = repo !== undefined && host.issues.some((issue) => issue.detail === repo);
		rows.push([
			host.label,
			host.online
				? [
						`정상 ${host.okCount}/${host.total}`,
						age,
						...(host.skipped > 0 ? [`건너뜀 ${host.skipped}`] : []),
						...(repo === undefined || repoShown ? [] : [`저장소 ${repo}`]),
					]
						.map(esc)
						.join(" · ")
				: badge(`보고 끊김 · ${age}`, "is-danger"),
		]);
		const stale = host.online ? [] : host.issues.filter((issue) => issue.state === "stale");
		for (const issue of host.issues) {
			if (stale.includes(issue)) continue;
			const alert = issue.state === "fail" && issue.severity === "alert";
			const word = issue.severity === "alert" ? "❌" : issue.severity === "notice" ? "🆕" : "ℹ";
			lines.push(
				line(
					`${host.host}:${issue.id}`,
					issue.state,
					alert ? "is-danger" : "is-warning",
					word,
					`${host.label} · ${issue.label}`,
					issue.detail,
				),
			);
		}
		if (stale.length > 0) {
			lines.push(line(host.host, "stale", "is-danger", "판정 보류", host.label, `점검 ${stale.length}개 판정 보류`));
		}
	}
	pushCard(
		"hosts",
		"호스트 점검",
		hostChecksLevel(checks),
		`${facts(rows)}${lines.length === 0 ? "" : `<ul class="gate-list">${lines.join("")}</ul>`}`,
		true,
		link,
	);
}
