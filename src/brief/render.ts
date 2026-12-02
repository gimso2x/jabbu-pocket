import { localIso } from "../time";
import type { BriefItem, BriefReport } from "./types";

export const BRIEF_EMPTY_LINE = "밤사이 특이사항 없음";

function itemLine(item: BriefItem, timezone: string): string {
	const tags = [item.lane === undefined ? "" : `레인 ${item.lane}`, item.taskId ?? ""].filter((tag) => tag !== "");
	const time =
		item.at === undefined ? "" : `${localIso(Date.parse(item.at), timezone).slice(5, 16).replace("T", " ")} `;
	const link = item.link === undefined ? "" : ` ${item.link}`;
	return `- ${time}${tags.length === 0 ? "" : `[${tags.join(" · ")}] `}${item.text}${link}`;
}

/** 오너가 읽는 한국어 텍스트. 절이 하나도 없으면 한 줄만 낸다. */
export function renderBrief(report: BriefReport, timezone: string): string {
	if (report.sections.length === 0) return BRIEF_EMPTY_LINE;
	const range = `${localIso(Date.parse(report.since), timezone).slice(0, 16).replace("T", " ")} ~ ${localIso(Date.parse(report.until), timezone).slice(0, 16).replace("T", " ")}`;
	const blocks = report.sections.map(
		(section) => `**${section.title}**\n${section.items.map((item) => itemLine(item, timezone)).join("\n")}`,
	);
	return [`아침 브리핑 (${range})`, ...blocks].join("\n\n");
}
