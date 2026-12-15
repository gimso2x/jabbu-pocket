import { parseThreadRef, TOP_LEVEL_TS } from "../core/normalize";
import type { LaneModelTiers } from "../model-tiers";
import type { FreezeState } from "../ops/freeze";
import { scanHandoffBrief } from "../safety/handoff-risk";
import type { QueueClaimResult, QueueRow } from "./queue";
import { resolveWorkerTier } from "./worker-tier";

/** 무인 착수의 위험 판정: 오너 확인 없이 `[TASK]`를 시작해도 되는지 가른다. */
export interface NonInteractiveGate {
	suffix: string;
	approved: boolean;
	refused?: string[];
	ownerDenied?: string[];
}

/** 큐 한 건을 `[TASK]`로 시작한 결과. */
export type QueueSweepDispatchResult =
	| { kind: "started"; taskId: string }
	| { kind: "refused"; reasons: string[] }
	| { kind: "failed"; error: string }
	| { kind: "needs_approval"; reasons: string[] };

export type QueueSweepOutcome =
	| { kind: "skipped"; reason: string }
	| { kind: "empty" }
	| { kind: "dispatched"; queueId: string; taskId: string }
	| { kind: "refused"; queueId: string; reasons: string[] }
	| { kind: "deferred"; queueId: string; reasons: string[] }
	| { kind: "failed"; queueId: string; error: string };

/** 한 번 착수하고 다음 착수까지 두는 최소 간격. */
export const QUEUE_SWEEP_COOLDOWN_MS = 60_000;

/** `TaskQueue`가 구조적으로 만족하는, 스윕이 쓰는 쪽의 좁은 면. */
export interface QueueSweepQueue {
	claimNext(): QueueClaimResult;
	markDispatched(queueId: string, taskId: string): QueueRow;
	markQueued(queueId: string, reason?: string): QueueRow;
	markFailed(queueId: string, error: string): QueueRow;
	hold(queueId: string, reason: string): QueueRow;
	setThreadRef(queueId: string, threadRef: string): QueueRow;
}

export interface QueueSweepDeps {
	queue: QueueSweepQueue;
	now(): number;
	log: {
		info(event: string, fields?: Record<string, unknown>): void;
		warn(event: string, fields?: Record<string, unknown>): void;
	};
	frozen?(): FreezeState | undefined;
	draining?(): boolean;
	/** 자동 반영이 멈춰 있는 사유; 있으면 새 착수를 하지 않는다. */
	autoLandHold?(): string | undefined;
	/** 비용 상한 거절 사유. */
	costRefusal?(): string | undefined;
	/** 모델별 쿼터 거절 사유. */
	quotaRefusal?(model: string | undefined, originKey: string): string | undefined;
	laneModels?(): LaneModelTiers | undefined;
	/** Config `hostTools.extraDenyCommands`, read at every sweep dispatch (live on reload). */
	extraDenyCommands?(): readonly string[] | undefined;
	dispatch(
		row: QueueRow,
		input: { threadRef: string; gate: (text: string | undefined) => NonInteractiveGate; signal: AbortSignal },
	): Promise<QueueSweepDispatchResult>;
	/** 행에 쓸 만한 스레드가 없을 때 새 스레드를 연다; 못 열면 undefined. */
	thread(row: QueueRow): Promise<string | undefined>;
	notify?(threadRef: string, text: string): Promise<boolean>;
	signal: AbortSignal;
}

/** 무인 착수용 위험 판정: 오너 차단 명령·고위험 지시문은 거절 사유를 달고, 주의 수준은 꼬리표만 붙인다. */
export function deferGateWork(text: string | undefined, denyGlobs?: readonly string[]): NonInteractiveGate {
	const scan = scanHandoffBrief(text ?? "", denyGlobs !== undefined && denyGlobs.length > 0 ? { denyGlobs } : {});
	if (scan.ownerDenied !== undefined && scan.ownerDenied.length > 0) {
		return {
			suffix: "",
			approved: false,
			refused: [`오너 명령 차단 목록(${scan.ownerDenied.join(", ")})에 걸려 무인 착수하지 않습니다`],
			ownerDenied: scan.ownerDenied,
		};
	}
	if (scan.verdict === "high_risk")
		return { suffix: "", approved: false, refused: ["고위험 지시문 — 오너 승인 없이는 무인 착수하지 않습니다"] };
	if (scan.verdict === "advisory") {
		const rules = [...new Set(scan.findings.map((finding) => finding.rule))];
		return { suffix: `\n위험 검사: advisory (${rules.join(", ")})`, approved: false };
	}
	return { suffix: "", approved: false };
}

const usable = (threadRef: string): boolean => {
	const ref = parseThreadRef(threadRef);
	return ref !== undefined && ref.threadTs !== TOP_LEVEL_TS;
};

/**
 * 0원 슬롯 디스패처: 큐에서 한 건을 꺼내 `[TASK]`로 시작한다. 한 번의 `run()`은 최대 한 건만 착수하고,
 * 착수 사이에는 {@link QUEUE_SWEEP_COOLDOWN_MS}를 둔다. 스윕은 큐에 넣지 않는다(enqueue 없음) — 실패하는
 * 자동 항목이 스스로를 다시 채울 수 없고, 큐의 24시간 실패 중복 쿨다운이 재귀를 막는 브레이크다.
 */
export class QueueSweep {
	readonly #deps: QueueSweepDeps;
	#lastDispatchAt = 0;

	constructor(deps: QueueSweepDeps) {
		this.#deps = deps;
	}

	/** 한 번 훑는다. 던지지 않는다. */
	async run(): Promise<QueueSweepOutcome> {
		try {
			return await this.#pass();
		} catch (error) {
			this.#deps.log.warn("task_queue_sweep_failed", { error: error instanceof Error ? error.message : String(error) });
			return { kind: "skipped", reason: "error" };
		}
	}

	async #pass(): Promise<QueueSweepOutcome> {
		const d = this.#deps;
		const now = d.now();
		if (now - this.#lastDispatchAt < QUEUE_SWEEP_COOLDOWN_MS) return { kind: "skipped", reason: "cooldown" };
		if (d.frozen?.() !== undefined) return { kind: "skipped", reason: "freeze" };
		if (d.draining?.() === true) return { kind: "skipped", reason: "draining" };
		if (d.autoLandHold?.() !== undefined) return { kind: "skipped", reason: "auto_land_hold" };
		if (d.costRefusal?.() !== undefined) return { kind: "skipped", reason: "cost_cap" };
		const claim = d.queue.claimNext();
		if (claim.kind === "circuit_open") return { kind: "skipped", reason: "circuit_open" };
		if (claim.kind === "empty") return { kind: "empty" };
		this.#lastDispatchAt = now;
		const row = claim.row;
		const threadRef = usable(row.threadRef) ? row.threadRef : await d.thread(row);
		if (threadRef === undefined || !usable(threadRef)) {
			d.queue.markFailed(row.queueId, "no usable thread");
			return { kind: "failed", queueId: row.queueId, error: "no usable thread" };
		}
		if (threadRef !== row.threadRef) d.queue.setThreadRef(row.queueId, threadRef);
		const spec = row.spec?.spec;
		const tier = resolveWorkerTier(row.risk, { tier: spec?.tier, tierReason: spec?.tierReason }, d.laneModels?.());
		const quota = d.quotaRefusal?.(tier.model ?? undefined, row.originKey);
		if (quota !== undefined) {
			d.queue.markQueued(row.queueId, quota);
			d.log.warn("task_queue_quota_skipped", { queue: row.queueId, reason: quota });
			return { kind: "skipped", reason: "quota" };
		}
		return this.#start(row, threadRef);
	}

	async #start(row: QueueRow, threadRef: string): Promise<QueueSweepOutcome> {
		const d = this.#deps;
		const queueId = row.queueId;
		let result: QueueSweepDispatchResult;
		try {
			result = await d.dispatch(row, {
				threadRef,
				gate: (text) => deferGateWork(text, d.extraDenyCommands?.()),
				signal: d.signal,
			});
		} catch (error) {
			result = { kind: "failed", error: error instanceof Error ? error.message : String(error) };
		}
		switch (result.kind) {
			case "started":
				d.queue.markDispatched(queueId, result.taskId);
				d.log.info("task_queue_dispatched", { queue: queueId, task: result.taskId });
				return { kind: "dispatched", queueId, taskId: result.taskId };
			case "refused": {
				d.queue.markQueued(queueId, result.reasons.join(", "));
				d.log.info("task_queue_refused", { queue: queueId, reasons: result.reasons });
				return { kind: "refused", queueId, reasons: result.reasons };
			}
			case "needs_approval": {
				d.queue.hold(queueId, result.reasons.join(", "));
				d.log.info("task_queue_deferred", { queue: queueId, reasons: result.reasons });
				return { kind: "deferred", queueId, reasons: result.reasons };
			}
			case "failed": {
				const after = d.queue.markFailed(queueId, result.error);
				if (after.status === "failed") {
					d.log.warn("task_queue_dead_letter", { queue: queueId, error: result.error });
					await d.notify?.(
						threadRef,
						`큐 항목 ${queueId}(${row.title})이 재시도를 모두 써서 실패로 닫혔습니다: ${result.error}`,
					);
				} else d.log.info("task_queue_retry", { queue: queueId, next_try_at: after.nextTryAt });
				return { kind: "failed", queueId, error: result.error };
			}
		}
	}
}
