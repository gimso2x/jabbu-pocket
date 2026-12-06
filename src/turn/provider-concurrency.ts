// A-2 프로바이더별 동시 턴 상한 트래커: 한도 설정 프로바이더마다 실행 중 origin 집합과 FIFO 대기열을 관리한다.
// quotaHoldReason(공급자 한도 오류 보류)과 완전히 별개다. 핵심 동작은 모두 동기 함수라 mailbox의 open 직전 동기 구간에서만 쓴다.

/** 실시간 스냅샷 값: 실행 중 슬롯 수와 한도, 대기 중 origin 수. */
export interface ProviderConcurrencySlotInfo {
	inFlight: number;
	limit: number;
	waiting: number;
}

/** `provider` → 실황. 한도를 설정한 프로바이더만 나온다. */
export type ProviderConcurrencySnapshot = Record<string, ProviderConcurrencySlotInfo>;

/** mailbox가 쓰는 포트(데몬이 모든 mailbox에 하나씩 공유): 해석·획득·해제·대기 사유·깨움. */
export interface ProviderConcurrencyPort {
	/** origin의 유효 프로바이더(소문자). undefined = 셈하지 않음. */
	providerOf: (originKey: string) => string | undefined;
	/** 슬롯 하나를 가져간다. false = 한도 참: origin은 FIFO 대기열에 섭니다(중복 등록 없음). */
	tryAcquire: (provider: string, originKey: string) => boolean;
	/** 슬롯을 내려놓는다. false = 쥐고 있지 않았음(멱등 호출용). */
	release: (provider: string, originKey: string) => boolean;
	/** 이 origin이 한도 대기 중일 때 `/queue-jabbu` 안내 문구. */
	holdReason: (provider: string, originKey: string) => string | undefined;
	/** 슬롯이 하나 비었음: 그 프로바이더의 다음 대기자를 깨운다(데몬의 연쇄 깨움). */
	wake: (provider: string) => void;
}

/**
 * 프로바이더별 동시 턴 상한(`config.providerConcurrency`). 한도 미설정 프로바이더는 무제한이며 상태를 남기지
 * 않고, 설정된 프로바이더는 `active` 집합과 `waiters` FIFO(중복 없음)를 유지한다. 설정은 getter로 매번 읽어
 * reload가 바로 적용된다.
 */
export class ProviderConcurrencyTracker {
	readonly #limits: () => Record<string, number> | undefined;
	readonly #active = new Map<string, Set<string>>();
	readonly #waiters = new Map<string, string[]>();

	constructor(limits: () => Record<string, number> | undefined) {
		this.#limits = limits;
	}

	#limitOf(provider: string): number | undefined {
		return this.#limits()?.[provider];
	}

	/** 슬롯 획득. 이미 쥔 origin의 재호출은 true(멱등), 한도 참이면 대기열 등록 후 false. */
	tryAcquire(provider: string, originKey: string): boolean {
		const limit = this.#limitOf(provider);
		if (limit === undefined) return true;
		const active = this.#active.get(provider);
		if (active?.has(originKey)) return true;
		if ((active?.size ?? 0) < limit) {
			if (active === undefined) this.#active.set(provider, new Set([originKey]));
			else active.add(originKey);
			return true;
		}
		const waiters = this.#waiters.get(provider) ?? [];
		if (!waiters.includes(originKey)) waiters.push(originKey);
		this.#waiters.set(provider, waiters);
		return false;
	}

	/** 슬롯 해제(멱등): 쥐고 있지 않으면 false. */
	release(provider: string, originKey: string): boolean {
		const active = this.#active.get(provider);
		if (active === undefined || !active.delete(originKey)) return false;
		if (active.size === 0) this.#active.delete(provider);
		return true;
	}

	/** 한도가 남아 있을 때만 대기자를 꺼낸다(순서 보존). */
	popNextWaiter(provider: string): string | undefined {
		if (!this.hasCapacity(provider)) return undefined;
		return this.#waiters.get(provider)?.shift();
	}

	/** 무제한 프로바이더는 항상 true. */
	hasCapacity(provider: string): boolean {
		const limit = this.#limitOf(provider);
		return limit === undefined || (this.#active.get(provider)?.size ?? 0) < limit;
	}

	/** origin이 한도 대기 중일 때만 안내 문구(실행 중 수·한도·대기 순서 포함). */
	holdReason(provider: string, originKey: string): string | undefined {
		const limit = this.#limitOf(provider);
		const active = this.#active.get(provider);
		const inFlight = active?.size ?? 0;
		if (limit === undefined || inFlight < limit) return undefined;
		if (!this.#waiters.get(provider)?.includes(originKey)) return undefined;
		const order = this.#waiters.get(provider)?.indexOf(originKey) ?? -1;
		return `프로바이더(${provider}) 동시 턴 상한(${limit}) 대기 중 — 실행 중 ${inFlight}/${limit}, 대기 ${order + 1}번째. 앞 턴이 끝나면 자동 시작합니다.`;
	}

	/** 설정된 프로바이더의 실황. `status` 표시와 깨움 상한 계산에 쓴다. */
	snapshot(): ProviderConcurrencySnapshot {
		const out: ProviderConcurrencySnapshot = {};
		for (const [provider, limit] of Object.entries(this.#limits() ?? {})) {
			out[provider] = {
				inFlight: this.#active.get(provider)?.size ?? 0,
				limit,
				waiting: this.#waiters.get(provider)?.length ?? 0,
			};
		}
		return out;
	}
}
