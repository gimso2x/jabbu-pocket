/** 브리핑 한 항목: `text`는 마스킹을 거친 한 줄, 레인·TASK ID·스레드 링크는 있을 때만 붙는다. */
export interface BriefItem {
	text: string;
	lane?: string;
	taskId?: string;
	link?: string;
	/** 일어난 시각(ISO). 현재 상태 항목에는 없다. */
	at?: string;
	/** 기계가 읽는 부가 값(평가 시나리오 등). */
	data?: Record<string, unknown>;
}

export type BriefSectionId = "lanes" | "tasks" | "approvals" | "decisions" | "gates" | "eval";

export interface BriefSection {
	id: BriefSectionId;
	title: string;
	items: BriefItem[];
}

/** `jabbu-pocket brief --json`의 출력이기도 하다. 비어 있는 절은 `sections`에 없다. */
export interface BriefReport {
	version: 1;
	since: string;
	until: string;
	sections: BriefSection[];
}
