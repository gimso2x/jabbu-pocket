// 루틴(정기 작업) 카탈로그: 이름·표시 이름·한 줄 요약·기본 cron·실행 절차·단계 수집기 결과를 한곳에 모은다.
// 단계(`collect|snapshot|check|verify|find`)는 컨텍스트(홈·워크스페이스·시간대·설정·현재 시각·CLI 인자)를 받아 그 자리에서
// 내장 수집기·검증기를 부른다. 단계가 없는 루틴은 미구현(ok: false)으로 답해 자료를 지어내지 않는다.

import { join } from "node:path";
import { DEFAULT_ROUTINE_CRONS, isRoutineName, type RoutineConfig, type RoutineName } from "../config-routines";
import { SILENT } from "../store/monitor-settlement";
import { localDay } from "../time";
import { ledgerValidate } from "./correction-ledger";
import { MEMORY_AUDIT_DEFAULT_KEEP_SNAPSHOTS, MEMORY_AUDIT_DEFAULT_LIMIT, parseZonedTime } from "./memory-audit-bank";
import { checkMemoryAuditFile, findMemoryAuditReplacement, verifyMemoryAudit } from "./memory-audit-check";
import { collectMemoryAudit } from "./memory-audit-collect";
import { snapshotMemoryAudit } from "./memory-audit-snapshot";
import {
	checkOwnerNotes,
	OWNER_CHECK_DEFAULT_MAX_BYTES,
	OWNER_CHECK_DEFAULT_MAX_DECISIONS,
	snapshotOwnerNotes,
} from "./owner-check";
import { collectOwnerDigest } from "./owner-digest";
import { memoryAuditProcedure } from "./procedures/memory-audit";
import { ownerDistillProcedure } from "./procedures/owner-distill";
import { selfRetroProcedure } from "./procedures/self-retro";
import { checkSelfRetro, collectSelfRetro } from "./self-retro-collect";

export type RoutineStage = "collect" | "check" | "verify" | "snapshot" | "find";

export interface RoutineStageResult {
	ok: boolean;
	text: string;
}

/** 한 단계를 실행하는 데 필요한 런타임 값: 데몬은 설정에서, CLI는 config.json과 플래그에서 채운다. */
export interface RoutineContext {
	homeDir: string;
	/** `<설정 workspaceDir>`: owner.md·corrections/가 있는 곳. */
	workspaceDir: string;
	timezone: string;
	/** 이 루틴의 `config.routines.<name>` 블록(없으면 enabled false + 기본 cron). */
	config: RoutineConfig;
	now: number;
	/** `routine collect ownerDistill --after-id N` 같은 CLI 인자(이름 뒤). */
	args: string[];
}

export interface RoutineEntry {
	name: RoutineName;
	label: string;
	summary: string;
	defaultCron: string;
	implemented: boolean;
	procedure(ctx: RoutineContext): string;
	stage(stage: RoutineStage, ctx: RoutineContext): RoutineStageResult;
}

/** 설정·CLI 값으로 컨텍스트를 만든다. 블록이 없으면 꺼진 기본 블록을 쓴다. */
export function routineContext(
	name: RoutineName,
	input: {
		homeDir: string;
		workspaceDir: string;
		timezone: string;
		config?: RoutineConfig | undefined;
		now: number;
		args?: readonly string[] | undefined;
	},
): RoutineContext {
	return {
		homeDir: input.homeDir,
		workspaceDir: input.workspaceDir,
		timezone: input.timezone,
		config: input.config ?? { enabled: false, cron: DEFAULT_ROUTINE_CRONS[name] },
		now: input.now,
		args: [...(input.args ?? [])],
	};
}

/** `--flag 값` 또는 `--flag=값` CLI 인자 하나를 정수로 읽는다(없거나 숫자가 아니면 undefined). */
function intArg(args: readonly string[], flag: string): number | undefined {
	const at = args.indexOf(flag);
	const spaced = at < 0 ? undefined : args[at + 1];
	const raw = spaced ?? args.find((arg) => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);
	if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
	return Number(raw);
}

/** 어떤 루틴이든 공통으로 붙는 절차 문장: 자료를 지어내지 말고, 알릴 게 없으면 무음 표지를 한 줄로 답한다. */
const PROCEDURE_TAIL = [
	"이 릴리스에는 이 루틴의 수집기·검증기가 아직 내장되지 않았다. 스스로 자료를 지어내지 말 것.",
	`오너에게 알릴 내용이 없으면 정확히 \`${SILENT}\` 한 줄로만 답하세요.`,
];

/** 관찰지 증류: 수집 결과·스냅샷 안내·owner.md와 교정 장부 검사를 그대로 돌려준다. */
function ownerDistillStage(stage: RoutineStage, ctx: RoutineContext): RoutineStageResult {
	if (stage === "collect") {
		const hours = intArg(ctx.args, "--hours") ?? ctx.config.hours ?? 24;
		const afterId = intArg(ctx.args, "--after-id");
		const digest = collectOwnerDigest({
			homeDir: ctx.homeDir,
			now: ctx.now,
			timezone: ctx.timezone,
			hours,
			...(afterId === undefined ? {} : { afterId }),
		});
		return { ok: digest.ok, text: digest.text };
	}
	if (stage === "snapshot") {
		const snapshot = snapshotOwnerNotes({ workspaceDir: ctx.workspaceDir, now: ctx.now, timezone: ctx.timezone });
		return { ok: snapshot.ok, text: snapshot.text };
	}
	if (stage === "check") {
		const notes = checkOwnerNotes({
			workspaceDir: ctx.workspaceDir,
			now: ctx.now,
			timezone: ctx.timezone,
			maxBytes: ctx.config.maxBytes ?? OWNER_CHECK_DEFAULT_MAX_BYTES,
			maxDecisions: ctx.config.maxDecisions ?? OWNER_CHECK_DEFAULT_MAX_DECISIONS,
		});
		const ledger = ledgerValidate({
			homeDir: ctx.homeDir,
			workspaceDir: ctx.workspaceDir,
			now: ctx.now,
			timezone: ctx.timezone,
		});
		if (notes.ok && ledger.ok) return { ok: true, text: "OWNER_OK" };
		const lines = [
			...(notes.ok ? [] : notes.text.split("\n")),
			...(ledger.ok ? [] : ledger.messages.map((message) => `LEDGER_PROBLEM ${message}`)),
		];
		return { ok: false, text: lines.join("\n") };
	}
	return {
		ok: false,
		text: "관찰지 증류: verify 단계는 아직 없다. 교정 장부 형식은 `routine corrections validate`로 본다.",
	};
}

/** 자체회고: 로그·장부·세션·교정·실험 자료를 모아 회고 파일과 후보 장부 검사를 그대로 돌려준다. */
function selfRetroStage(stage: RoutineStage, ctx: RoutineContext): RoutineStageResult {
	if (stage === "collect") {
		const hours = intArg(ctx.args, "--hours") ?? ctx.config.hours ?? 24;
		const result = collectSelfRetro({
			homeDir: ctx.homeDir,
			workspaceDir: ctx.workspaceDir,
			now: ctx.now,
			timezone: ctx.timezone,
			hours,
			maxBytes: ctx.config.maxBytes,
			repos: ctx.config.repos,
		});
		if (ctx.args.includes("--json")) {
			const { ok, truncated, text, alerts } = result;
			return { ok, text: JSON.stringify({ ok, hours, truncated, text, alerts }) };
		}
		return { ok: result.ok, text: result.text };
	}
	if (stage === "check") {
		return checkSelfRetro({ workspaceDir: ctx.workspaceDir, now: ctx.now, timezone: ctx.timezone });
	}
	return {
		ok: false,
		text: `자체회고: ${stage} 단계는 없다. 회고 파일은 check로 검사한다.`,
	};
}

/** `--flag 값` 또는 `--flag=값` CLI 인자 하나를 글자로 읽는다(없거나 다음 인자가 플래그면 undefined). */
function stringArg(args: readonly string[], flag: string): string | undefined {
	const at = args.indexOf(flag);
	const spaced = at < 0 ? undefined : args[at + 1];
	const value = spaced !== undefined && !spaced.startsWith("--") ? spaced : undefined;
	return value ?? args.find((arg) => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);
}

/** 기억 교정: 은행 스냅샷·수집·형식 검사·교체 id 찾기·반영 검증을 내장 수집기·검증기에 그대로 넘긴다. */
function memoryAuditStage(stage: RoutineStage, ctx: RoutineContext): RoutineStageResult {
	const bank = stringArg(ctx.args, "--bank");
	const banksRoot = stringArg(ctx.args, "--banks-root");
	const rawNow = stringArg(ctx.args, "--now");
	const now = rawNow === undefined ? ctx.now : parseZonedTime(rawNow, ctx.timezone);
	if (now === undefined) return { ok: false, text: "routine: invalid --now (ISO8601 시각이 아님)" };
	const common = {
		...(bank === undefined ? {} : { bank }),
		...(banksRoot === undefined ? {} : { banksRoot }),
		workspaceDir: ctx.workspaceDir,
		now,
		timezone: ctx.timezone,
	};
	if (stage === "collect") {
		const limit = intArg(ctx.args, "--limit") ?? ctx.config.limit ?? MEMORY_AUDIT_DEFAULT_LIMIT;
		return collectMemoryAudit({ ...common, limit });
	}
	if (stage === "snapshot") {
		const outDir = stringArg(ctx.args, "--out-dir") ?? join(ctx.homeDir, "backups", "memory-audit");
		const keepSnapshots =
			intArg(ctx.args, "--keep-snapshots") ?? ctx.config.keepSnapshots ?? MEMORY_AUDIT_DEFAULT_KEEP_SNAPSHOTS;
		return snapshotMemoryAudit({ ...common, outDir, keepSnapshots });
	}
	if (stage === "find") {
		const rawSince = stringArg(ctx.args, "--since");
		const since = rawSince === undefined ? undefined : parseZonedTime(rawSince, ctx.timezone);
		if (since === undefined) return { ok: false, text: "routine: --since <ISO8601>이 필요합니다." };
		return findMemoryAuditReplacement({ ...common, since });
	}
	const file =
		stringArg(ctx.args, "--file") ?? join(ctx.workspaceDir, "memory-audit", `${localDay(now, ctx.timezone)}.md`);
	if (stage === "check") return checkMemoryAuditFile(file);
	if (stage === "verify") return verifyMemoryAudit({ ...common, file, record: ctx.args.includes("--record") });
	return { ok: false, text: `기억 교정: ${stage} 단계는 없다.` };
}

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
			text: `${label}: ${stage} 수집기는 이 릴리스에 아직 내장되지 않았습니다(PR 3~4).`,
		}),
	};
}

export const ROUTINES: Readonly<Record<RoutineName, RoutineEntry>> = {
	ownerDistill: {
		...entry("ownerDistill", "관찰지 증류", "오너 발화·전달 기록을 관찰지(owner.md)와 교정 장부로 증류한다"),
		implemented: true,
		procedure: (ctx) =>
			ownerDistillProcedure({
				homeDir: ctx.homeDir,
				workspaceDir: ctx.workspaceDir,
				timezone: ctx.timezone,
				hours: ctx.config.hours ?? 24,
			}),
		stage: ownerDistillStage,
	},
	selfRetro: {
		...entry("selfRetro", "자체회고", "로그·장부·세션 비용·실험을 모아 reflections를 쓴다"),
		implemented: true,
		procedure: (ctx) =>
			selfRetroProcedure({
				homeDir: ctx.homeDir,
				workspaceDir: ctx.workspaceDir,
				timezone: ctx.timezone,
				hours: ctx.config.hours ?? 24,
			}),
		stage: selfRetroStage,
	},
	memoryAudit: {
		...entry("memoryAudit", "기억 교정", "Mnemopi 기억의 잡음·미검증 claim을 감사해 교정한다"),
		implemented: true,
		procedure: (ctx) =>
			memoryAuditProcedure({
				homeDir: ctx.homeDir,
				workspaceDir: ctx.workspaceDir,
				timezone: ctx.timezone,
				limit: ctx.config.limit ?? MEMORY_AUDIT_DEFAULT_LIMIT,
				keepSnapshots: ctx.config.keepSnapshots ?? MEMORY_AUDIT_DEFAULT_KEEP_SNAPSHOTS,
			}),
		stage: memoryAuditStage,
	},
};

export function routineByName(value: string): RoutineEntry | undefined {
	return isRoutineName(value) ? ROUTINES[value] : undefined;
}

export function routineOrigin(name: RoutineName): string {
	return `jabbu/routine/${name}`;
}
