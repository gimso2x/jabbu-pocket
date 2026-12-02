import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { approvalTitle } from "../dashboard/approval-title";
import { gateText } from "../dashboard/text";
import { discordThreadHref } from "../dashboard/work-types";
import { LANE_ORIGIN_PREFIX, type LaneRow } from "../lanes/status";
import { collectGates, type GatesOptions, gateOptionsFromConfig } from "../ops/gates";
import { redact } from "../redact";
import { type DeliverySql, type InboundSql, type LaneSql, toDelivery, toInbound, toLane } from "../store/db-rows";
import { readTaskSql, type TaskRow, type TaskSql } from "../tasks/ledger";
import { readEvalSection } from "./eval-section";
import type { BriefItem, BriefReport, BriefSection, BriefSectionId } from "./types";

/** 레인 history 이벤트 → 브리핑 문구. 착지·폐기·보류만 모은다. */
const LANE_EVENTS: Record<string, string> = {
	landed: "착지",
	merged_not_pushed: "머지됨(push 안 됨)",
	discarded: "폐기",
	pr_held: "PR 게시 보류",
	auto_land_held: "자동 머지 보류",
};

const APPROVAL_OUTCOMES: Record<string, string> = {
	approved: "승인",
	denied: "거부",
	expired: "시간 초과",
	replied: "답변",
};

export interface BriefOptions {
	homeDir: string;
	now: number;
	/** 훑을 기간(ms). */
	sinceMs: number;
	/** 설정 파일이 있으면 그 일부: 게이트 옵션과 Discord 링크의 서버 id를 만든다. */
	config?:
		| (Parameters<typeof gateOptionsFromConfig>[0] & { channels?: { discord?: { guildIds?: string[] } } })
		| undefined;
	/** 시험용: 이 머신 대신 쓸 디스크·부하 읽기. */
	gateDeps?: Pick<GatesOptions, "statfs" | "hostLoad">;
}

const iso = (ms: number): string => new Date(ms).toISOString();

function hasTable(db: Database, name: string): boolean {
	return db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;
}

function laneOf(originKey: string | null): string | undefined {
	return originKey?.startsWith(LANE_ORIGIN_PREFIX) === true ? originKey.slice(LANE_ORIGIN_PREFIX.length) : undefined;
}

/** 장부(읽기 전용)와 홈 파일에서 `[now - sinceMs, now]`의 밤사이 결과와 지금 오너가 결정할 일을 모은다. 모델은 부르지 않는다. */
export function collectBrief(options: BriefOptions): BriefReport {
	const { homeDir, now, sinceMs } = options;
	const since = now - sinceMs;
	const guilds = options.config?.channels?.discord?.guildIds;
	const guild = guilds?.length === 1 ? (guilds[0] ?? null) : null;
	const link = (originKey: string | null, threadRef: string | null): string | undefined =>
		discordThreadHref(guild, originKey, threadRef) || undefined;
	const sections = new Map<BriefSectionId, BriefItem[]>();
	const add = (id: BriefSectionId, item: BriefItem): void => {
		const items = sections.get(id) ?? [];
		items.push(item);
		sections.set(id, items);
	};

	const dbPath = join(homeDir, "jabbu.db");
	if (existsSync(dbPath)) {
		const db = new Database(dbPath, { readonly: true, strict: true });
		try {
			db.run("PRAGMA busy_timeout = 5000");
			const tasks = hasTable(db, "tasks")
				? (db.query("SELECT * FROM tasks").all() as TaskSql[]).map((r) => readTaskSql(r).row)
				: [];
			const lanes = hasTable(db, "lanes") ? (db.query("SELECT * FROM lanes").all() as LaneSql[]).map(toLane) : [];
			const taskByThread = new Map(tasks.map((task) => [task.threadRef, task.taskId]));
			addLanes(lanes, since, link, add);
			addTasks(tasks, since, link, add);
			if (hasTable(db, "approvals")) addApprovals(db, since, taskByThread, link, add);
			addOpenWork(lanes, tasks, link, add);
			if (hasTable(db, "deliveries")) addAmbiguous(db, link, add);
			if (hasTable(db, "inbound")) addUncertain(db, link, add);
		} finally {
			db.close();
		}
	}
	for (const gate of collectGates({
		homeDir,
		now,
		...gateOptionsFromConfig(options.config),
		...options.gateDeps,
	})) {
		if (gate.state === "open")
			add("gates", { text: `${gateText(gate.name).label}(${gate.detail}) — ${gateText(gate.name).todo}` });
	}
	for (const item of readEvalSection(homeDir, since)) add("eval", item);

	const titles: Record<BriefSectionId, string> = {
		lanes: "작업 레인",
		tasks: "[TASK]",
		approvals: "승인·질문 카드 처리 결과",
		decisions: "지금 결정이 필요한 것",
		gates: "열린 건강 게이트",
		eval: "평가 보고서",
	};
	const out: BriefSection[] = [];
	for (const id of Object.keys(titles) as BriefSectionId[]) {
		const items = sections.get(id);
		if (items !== undefined && items.length > 0) out.push({ id, title: titles[id], items });
	}
	// 마스킹은 문자열 필드마다: 평문을 만든 뒤가 아니라 구조 단계에서 거쳐 JSON에도 같이 적용된다.
	return { version: 1, since: iso(since), until: iso(now), sections: maskSections(out) };
}

function maskSections(sections: BriefSection[]): BriefSection[] {
	const mask = (value: unknown): unknown => {
		if (typeof value === "string") return redact(value);
		if (Array.isArray(value)) return value.map(mask);
		if (typeof value === "object" && value !== null) {
			return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, mask(inner)]));
		}
		return value;
	};
	return mask(sections) as BriefSection[];
}

type Add = (id: BriefSectionId, item: BriefItem) => void;
type Link = (originKey: string | null, threadRef: string | null) => string | undefined;

function addLanes(lanes: LaneRow[], since: number, link: Link, add: Add): void {
	for (const lane of lanes) {
		for (const entry of lane.history) {
			const label = LANE_EVENTS[entry.event];
			if (label === undefined || entry.at < since) continue;
			const detail = entry.detail === undefined ? "" : ` — ${entry.detail}`;
			add("lanes", {
				text: `${lane.title}: ${label}${detail}`,
				lane: lane.name,
				...optionalLink(link(lane.originKey, lane.threadRef)),
				at: iso(entry.at),
			});
		}
	}
}

const optionalLink = (url: string | undefined): { link?: string } => (url === undefined ? {} : { link: url });

function addTasks(tasks: TaskRow[], since: number, link: Link, add: Add): void {
	for (const task of tasks) {
		const closed = task.closedAt ?? task.updatedAt;
		let label: string | undefined;
		if (task.status === "done" && closed >= since) label = "완료";
		else if (task.status === "cancelled" && closed >= since) label = "취소·실패";
		else if (task.land?.state === "rework" && task.updatedAt >= since) label = "rework";
		if (label === undefined) continue;
		const reason = task.land?.reason === undefined || label !== "rework" ? "" : ` — ${task.land.reason}`;
		add("tasks", {
			text: `${task.title}: ${label}${reason}`,
			taskId: task.taskId,
			...optionalLink(link(task.originKey, task.threadRef)),
			at: iso(label === "rework" ? task.updatedAt : closed),
		});
	}
}

interface ApprovalSql {
	approval_id: string;
	summary: string;
	status: string;
	decided_at: number | null;
	expires_at: number;
	origin_key: string | null;
	origin_thread_ref: string | null;
	card_url: string | null;
	origin_url: string | null;
}

function addApprovals(db: Database, since: number, taskByThread: Map<string, string>, link: Link, add: Add): void {
	const rows = db
		.query(
			"SELECT * FROM approvals WHERE status = 'pending' OR (decided_at IS NOT NULL AND decided_at >= ?) ORDER BY created_at",
		)
		.all(since) as ApprovalSql[];
	for (const row of rows) {
		const lane = laneOf(row.origin_key);
		const taskId = row.origin_thread_ref === null ? undefined : taskByThread.get(row.origin_thread_ref);
		const url = row.origin_url ?? row.card_url ?? link(row.origin_key, row.origin_thread_ref);
		const common = {
			...(lane === undefined ? {} : { lane }),
			...(taskId === undefined ? {} : { taskId }),
			...optionalLink(url ?? undefined),
		};
		if (row.status === "pending") {
			add("decisions", { text: `열린 카드: ${approvalTitle(row.summary)}`, ...common });
		} else if (row.decided_at !== null) {
			add("approvals", {
				text: `${approvalTitle(row.summary)}: ${APPROVAL_OUTCOMES[row.status] ?? row.status}`,
				...common,
				at: iso(row.decided_at),
			});
		}
	}
}

/** handoff 대기: 닫힌 레인의 머지·폐기 대기와 막힘, PR 게시 대기, 멈춘 TASK PR 착지. */
function addOpenWork(lanes: LaneRow[], tasks: TaskRow[], link: Link, add: Add): void {
	for (const lane of lanes) {
		const land = lane.meta.land?.state;
		const pr = lane.meta.pr?.state;
		let waiting: string | undefined;
		if (lane.status === "closed" && land === "pending") waiting = "머지·폐기 결정 대기";
		else if (lane.status === "closed" && land === "blocked")
			waiting = `머지 막힘 — ${lane.meta.land?.reason ?? "이유 없음"}`;
		else if (pr === "asking" || pr === "held") waiting = pr === "asking" ? "PR 게시 승인 대기" : "PR 게시 보류 중";
		if (waiting === undefined) continue;
		add("decisions", {
			text: `${lane.title}: ${waiting}`,
			lane: lane.name,
			...optionalLink(link(lane.originKey, lane.threadRef)),
		});
	}
	for (const task of tasks) {
		const state = task.land?.state;
		// A closed task's leftover landing state is no decision: `tasks land` only retries a task in review.
		if (task.status === "done" || task.status === "cancelled") continue;
		if (state !== "held" && state !== "blocked") continue;
		add("decisions", {
			text: `${task.title}: PR 착지 ${state === "held" ? "보류" : "막힘"}${task.land?.reason === undefined ? "" : ` — ${task.land.reason}`}`,
			taskId: task.taskId,
			...optionalLink(link(task.originKey, task.threadRef)),
		});
	}
}

function addAmbiguous(db: Database, link: Link, add: Add): void {
	for (const row of (
		db.query("SELECT * FROM deliveries WHERE state = 'failed_ambiguous' ORDER BY delivery_id").all() as DeliverySql[]
	).map(toDelivery)) {
		const lane = laneOf(row.originKey);
		add("decisions", {
			text: `전달 불명 #${row.deliveryId}(ack 또는 resend 필요)${row.lastError === null ? "" : ` — ${row.lastError}`}`,
			...(lane === undefined ? {} : { lane }),
			...optionalLink(link(row.originKey, row.threadRef)),
		});
	}
}

function addUncertain(db: Database, link: Link, add: Add): void {
	for (const row of (
		db.query("SELECT * FROM inbound WHERE state = 'uncertain' ORDER BY inbound_id").all() as InboundSql[]
	).map(toInbound)) {
		const lane = laneOf(row.originKey);
		add("decisions", {
			text: `불확실 입력 ${row.platformMessageId}(!queue retry 또는 폐기 필요)${row.uncertainReason === null ? "" : ` — ${row.uncertainReason}`}`,
			...(lane === undefined ? {} : { lane }),
			...optionalLink(link(row.originKey, row.threadRef)),
		});
	}
}
