// A-2 데몬 공용 프로바이더 해석과 동시 턴 슬롯 깨움: daemon-quota의 사본을 하나로 모으고, quotaHoldReason과
// 별개인 프로바이더 동시 턴 상한(ProviderConcurrencyTracker)의 대기자를 연쇄로 깨운다.
import { MONITOR_ORIGIN_PREFIX } from "../monitors/ledger";
import { providerOfModel } from "../ops/quota-gate";
import type { ProviderConcurrencyPort } from "../turn/provider-concurrency";
import type { DaemonContext } from "./daemon-context";
import { taskOfOrigin } from "./daemon-task-resume";

/**
 * 한 대화의 유효 프로바이더: 레인·[TASK]·모니터·origin 모델 → 부모 origin 모델 → 기본 모델 순으로 읽는다.
 * `agent: "agy"`일 때는 명시적으로 non-agy 모델을 쓴 경우가 아니면 `"agy"`(quotaGate 활성 여부와 무관).
 * daemon-quota의 보류 계산과 동시 턴 상한이 같은 값을 쓰게 하는 단일 출처다.
 */
export function effectiveProviderOfOrigin(ctx: DaemonContext, originKey: string): string | undefined {
	const store = ctx.store;
	const config = ctx.options.config;
	let model: string | null | undefined;
	if (store !== undefined) {
		model = store.getLaneByOrigin(originKey)?.meta.workerModel ?? taskOfOrigin(store.tasks, originKey)?.workerModel;
		if (model === undefined && originKey.startsWith(MONITOR_ORIGIN_PREFIX)) {
			model = store.monitors.getMonitor(originKey.slice(MONITOR_ORIGIN_PREFIX.length))?.model;
		}
		if (model === undefined) {
			model = store.getOrigin(originKey)?.model;
			if (model === null || model === undefined) {
				const threadMark = originKey.indexOf("/t/");
				if (threadMark !== -1) model = store.getOrigin(originKey.slice(0, threadMark))?.model;
			}
		}
	}
	const provider = providerOfModel(model ?? config.model);
	if (config.agent === "agy" && (provider === undefined || provider === "agy")) return "agy";
	return provider;
}

/**
 * 슬롯이 난 프로바이더의 대기자를 앞에서부터 깨운다: 대기열 길이를 상한으로 삼고 용량이 남는 동안
 * `popNextWaiter` → `resumePending()`을 반복한다. 선두 대기자가 `!model`·`/queue drop`·pause로 시작 없이
 * 빠져도 뒤 대기자가 기아에 빠지지 않게 하는 연쇄 깨움이다. await 사이에 슬롯을 남이 가져가면 tryAcquire가
 * 그 origin을 대기열 되돌리고 false를 내므로 루프는 용량 확인에서 멈춘다.
 */
export function wakeConcurrencyWaiters(ctx: DaemonContext, provider: string): void {
	const router = ctx.router;
	const tracker = ctx.providerConcurrency;
	if (router === undefined || tracker === undefined) return;
	const bound = tracker.snapshot()[provider]?.waiting ?? 0;
	void (async () => {
		for (let woken = 0; woken < bound && tracker.hasCapacity(provider); woken++) {
			const next = tracker.popNextWaiter(provider);
			if (next === undefined) return;
			try {
				await router.mailbox(next).resumePending();
			} catch (error) {
				ctx.log.warn("provider_concurrency_wake_failed", { origin: next, provider, error: String(error) });
			}
		}
	})();
}

/** 데몬이 모든 mailbox에 공유하는 포트: 해석은 `effectiveProviderOfOrigin`, 깨움은 `wakeConcurrencyWaiters`. */
export function providerConcurrencyPort(ctx: DaemonContext): ProviderConcurrencyPort | undefined {
	const tracker = ctx.providerConcurrency;
	if (tracker === undefined) return undefined;
	return {
		providerOf: (originKey) => effectiveProviderOfOrigin(ctx, originKey),
		tryAcquire: (provider, originKey) => tracker.tryAcquire(provider, originKey),
		release: (provider, originKey) => tracker.release(provider, originKey),
		holdReason: (provider, originKey) => tracker.holdReason(provider, originKey),
		wake: (provider) => wakeConcurrencyWaiters(ctx, provider),
	};
}
