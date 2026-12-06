// A-2 mailbox 쪽 동시 턴 슬롯 1개: 열린 턴이 쥐는 프로바이더 슬롯을 기억하고, 다섯 해제 경로(#openTurn 실패·
// #onFinal·#onExit·#newEpoch·close)에서 멱등으로 내려놓게 한다. 획득은 open 진입부의 동기 구간에서만 호출된다.
import type { MailboxDeps } from "./mailbox-types";

/** 실행 중 턴이 점유한 프로바이더 슬롯의 상태와 해제·대기 사유 (`MailboxDeps.providerConcurrency` 포트를 쓴다). */
export class ConcurrencySlot {
	#held: string | undefined;
	readonly #deps: MailboxDeps;

	constructor(deps: MailboxDeps) {
		this.#deps = deps;
	}

	/**
	 * 유휴 턴이 open 직전 동기 구간에서 슬롯을 가져간다. false = 프로바이더가 한도 참: 아무것도 보내지 않고 행은
	 * pending에 남는다(트래커 대기열 등록). steer 경로는 여기를 지나지 않으니 진행 중 턴은 절대 막히지 않는다.
	 */
	acquire(): boolean {
		const port = this.#deps.providerConcurrency;
		if (port === undefined || this.#held !== undefined) return true;
		const provider = port.providerOf(this.#deps.originKey);
		if (provider === undefined) return true;
		if (!port.tryAcquire(provider, this.#deps.originKey)) {
			this.#deps.log.info("provider_concurrency_held", { origin: this.#deps.originKey, provider });
			return false;
		}
		this.#held = provider;
		return true;
	}

	/**
	 * 슬롯을 한 번만 내려놓는다(다섯 경로에서 중복 호출돼도 안전). 트래커가 실제로 풀렸을 때만 대기자를 깨우고,
	 * `notifyWaiters: false`(데몬 종료 close)면 다음 부팅의 재발송에 맡긴다.
	 */
	release(opts?: { notifyWaiters?: boolean }): void {
		const provider = this.#held;
		if (provider === undefined) return;
		this.#held = undefined;
		const port = this.#deps.providerConcurrency;
		const released = port?.release(provider, this.#deps.originKey) ?? false;
		if (released && opts?.notifyWaiters !== false) port?.wake(provider);
	}

	/** 이 origin이 프로바이더 한도 대기 중일 때의 `/queue-jabbu` 안내 문구(쥐고 있으면 없음). */
	holdReason(): string | undefined {
		const port = this.#deps.providerConcurrency;
		if (port === undefined || this.#held !== undefined) return undefined;
		const provider = port.providerOf(this.#deps.originKey);
		return provider === undefined ? undefined : port.holdReason(provider, this.#deps.originKey);
	}
}
