// 루틴(정기 작업) 카탈로그: 이름·표시 이름·한 줄 요약·기본 cron·실행 절차·단계 수집기 결과를 한곳에 모은다.
// 이 릴리스에서는 수집기·검증기가 아직 내장되지 않았으므로 모든 단계는 미구현(ok: false)으로 답한다.
import { DEFAULT_ROUTINE_CRONS, isRoutineName, type RoutineName } from "../config-routines";
import { SILENT } from "../store/monitor-settlement";

export type RoutineStage = "collect" | "check" | "verify" | "snapshot";

export interface RoutineStageResult {
	ok: boolean;
	text: string;
}

export interface RoutineEntry {
	name: RoutineName;
	label: string;
	summary: string;
	defaultCron: string;
	implemented: boolean;
	procedure(): string;
	stage(stage: RoutineStage): RoutineStageResult;
}

/** 어떤 루틴이든 공통으로 붙는 절차 문장: 자료를 지어내지 말고, 알릴 게 없으면 무음 표지를 한 줄로 답한다. */
const PROCEDURE_TAIL = [
	"이 릴리스에는 수집기·검증기가 아직 내장되지 않았다. 스스로 자료를 지어내지 말 것.",
	`오너에게 알릴 내용이 없으면 정확히 \`${SILENT}\` 한 줄로만 답하세요.`,
];

function entry(name: RoutineName, label: string, summary: string): RoutineEntry {
	return {
		name,
		label,
		summary,
		defaultCron: DEFAULT_ROUTINE_CRONS[name],
		implemented: false,
		procedure: () => [`임무: ${summary}`, ...PROCEDURE_TAIL].join("\n"),
		stage: (stage) => ({
			ok: false,
			text: `${label}: ${stage} 수집기는 이 릴리스에 아직 내장되지 않았습니다(PR 2~4).`,
		}),
	};
}

export const ROUTINES: Readonly<Record<RoutineName, RoutineEntry>> = {
	ownerDistill: entry("ownerDistill", "관찰지 증류", "오너 발화·전달 기록을 관찰지(owner.md)와 교정 장부로 증류한다"),
	selfRetro: entry("selfRetro", "자체회고", "로그·장부·세션 비용·실험을 모아 reflections를 쓴다"),
	memoryAudit: entry("memoryAudit", "기억 교정", "Mnemopi 기억의 잡음·미검증 claim을 감사해 교정한다"),
};

export function routineByName(value: string): RoutineEntry | undefined {
	return isRoutineName(value) ? ROUTINES[value] : undefined;
}

export function routineOrigin(name: RoutineName): string {
	return `jabbu/routine/${name}`;
}
