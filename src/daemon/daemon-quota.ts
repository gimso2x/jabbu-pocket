// 데몬 주기 폴링, 새 레인·[TASK] 쿼터 게이트, 한도 오류 대기열 보류 및 여유 회복 자동 해제.
import { classifyFailure } from "../core/failure-kind";
import { realProcessRunner } from "../dispatch/omp";
import type { AgyAccountPool } from "../omp/agy-account-pool";
import { buildChildEnv, withOmpProfile } from "../omp/env";
import type { ProcessRunner } from "../omp/process-runner-types";
import { readOmpUsage } from "../omp/usage-json";
import {
	DEFAULT_QUOTA_HOLD_PCT,
	DEFAULT_QUOTA_POLL_MINUTES,
	formatHoldRefusal,
	loadQuotaGateSnapshot,
	ProviderQuotaGate,
	providerOfModel,
	QUOTA_LIFT_CACHE_MS,
	type QuotaLiftEntry,
	readQuotaLifts,
	writeQuotaGateSnapshot,
} from "../ops/quota-gate";
import {
	parseResetAtMs,
	QUOTA_RECOVERY_CURSOR,
	QuotaRecoveryTracker,
	type QuotaReleaseEvent,
} from "../ops/quota-recovery";
import { buildQuotaResetSnapshot, executeQuotaReset, type QuotaResetSnapshot } from "../ops/quota-reset";
import { redact } from "../redact";
import { type DaemonContext, dispatchPending, postThreadNotices } from "./daemon-context";
import { pollAgyLoginExpired, shouldPollAgy } from "./daemon-quota-agy";
import { noteDisabledCredentials } from "./daemon-quota-oauth";
import { notePace } from "./daemon-quota-pace";
import { effectiveProviderOfOrigin } from "./provider-resolve";

/** 데몬의 프로바이더별 쿼터 게이트 및 한도 오류 자동 복구 감시자. */
export class DaemonQuotaGate {
	readonly #ctx: DaemonContext;
	readonly #run: ProcessRunner | undefined;
	readonly #gate = new ProviderQuotaGate();
	readonly #recovery = new QuotaRecoveryTracker();
	readonly #holdNoticed = new Set<string>();
	/** Hold-notice keys whose post is still in flight (the key joins `#holdNoticed` only once it lands). */
	readonly #holdNoticePending = new Set<string>();
	#loaded = false;
	#lastPollAt = Number.NEGATIVE_INFINITY;
	#lastConfigKey: string | undefined;
	#polling = false;
	#pollPromise: Promise<void> = Promise.resolve();
	#wasEnabled = false;
	#liftCheckedAt = Number.NEGATIVE_INFINITY;
	#lifts = new Map<string, QuotaLiftEntry>();
	#agyPool: AgyAccountPool | undefined;

	constructor(ctx: DaemonContext, run?: ProcessRunner) {
		this.#ctx = ctx;
		this.#run = run;
	}

	/** `agy` 계정 풀을 연결해 `/usage-reset-jabbu`가 차단된 계정도 조회·해제할 수 있게 한다. */
	setAgyPool(pool: AgyAccountPool | undefined): void {
		this.#agyPool = pool;
	}

	/** `/usage-reset-jabbu` 피커·안내 문구용 현재 보류·차단·수동 해제 스냅샷을 반환한다. */
	resetSnapshot(): QuotaResetSnapshot {
		const config = this.#ctx.options.config;
		this.#ensureLoaded();
		const now = this.#ctx.clock.now();
		return buildQuotaResetSnapshot({
			isAgy: config.agent === "agy",
			agyStatus: config.agent === "agy" ? this.#agyPool?.status(now) : undefined,
			runtimeHolds: this.#recovery.listHolds(),
			gateHolds: this.#gate.snapshot(now).held,
			lifts: this.#currentLifts(now),
			timezone: config.timezone,
		});
	}

	/** `/usage-reset-jabbu [arg]`: 현재 상태를 보이거나 전체·개별 프로바이더/agy 차단 보류를 해제한다. */
	async resetUsage(rawArg: string): Promise<string> {
		const config = this.#ctx.options.config;
		this.#ensureLoaded();
		const now = this.#ctx.clock.now();
		return executeQuotaReset({
			rawArg,
			homeDir: config.homeDir,
			now,
			isAgy: config.agent === "agy",
			agyPool: this.#agyPool,
			recovery: this.#recovery,
			gate: this.#gate,
			log: this.#ctx.log,
			resetSnapshot: () => this.resetSnapshot(),
			onClearLifts: () => {
				this.#liftCheckedAt = Number.NEGATIVE_INFINITY;
			},
			onReleaseEvents: (events) => this.#releaseEvents(events),
			onSaveSnapshot: () => this.#saveSnapshot(config.homeDir, now),
			onPollNow: () => {
				void this.pollNow();
			},
		});
	}

	/** 진행 중인 사용량 조회가 끝날 때까지 기다린다(종료 전 store 닫기 동기화용). */
	idle(): Promise<void> {
		return this.#pollPromise;
	}

	/** `sweep()`마다 호출: 수동 해제·상한 만료를 정리하고, 게이트 또는 복구 감시가 필요하면 백그라운드로 조회한다. */
	maybePoll(): void {
		const config = this.#ctx.options.config;
		const cfg = config.quotaGate;
		this.#ensureLoaded();
		// Notice keys for holds that are gone would stay forever: drop them. A key survives while any live
		// hold with the same hit time still covers its origin, so a live hold still notices only once.
		const liveHolds = this.#recovery.listHolds();
		for (const key of [...this.#holdNoticed]) {
			const sep = key.lastIndexOf(":");
			const live = liveHolds.some(
				(hold) => hold.hitAt === Number(key.slice(sep + 1)) && hold.origins.includes(key.slice(0, sep)),
			);
			if (!live) this.#holdNoticed.delete(key);
		}
		const now = this.#ctx.clock.now();
		this.#releaseEvents(this.#recovery.checkLiftsAndExpiry(now, this.#currentLifts(now)));

		if (cfg === undefined || config.agent === "agy") {
			if (this.#wasEnabled || this.#gate.hasHolds) {
				this.#gate.clearAll();
				this.#lastPollAt = Number.NEGATIVE_INFINITY;
				this.#wasEnabled = false;
				this.#saveSnapshot(config.homeDir, now);
			}
			this.#lastConfigKey = undefined;
			const recoveryDue =
				config.agent !== "agy" &&
				this.#recovery.hasHolds &&
				this.#recovery.shouldProbeNow(now, this.#lastPollAt, DEFAULT_QUOTA_POLL_MINUTES * 60_000);
			if (shouldPollAgy(config, this.#polling, now, this.#lastPollAt) || (!this.#polling && recoveryDue)) {
				this.#lastPollAt = now;
				void this.pollNow();
			}
			return;
		}
		this.#wasEnabled = true;
		const configKey = JSON.stringify(cfg);
		if (this.#lastConfigKey !== undefined && this.#lastConfigKey !== configKey) {
			this.#lastPollAt = Number.NEGATIVE_INFINITY;
		}
		this.#lastConfigKey = configKey;
		const cleared = this.#gate.pruneExpired(now);
		if (cleared.length > 0) {
			for (const provider of cleared) this.#ctx.log.info("quota_gate_cleared", { provider, reason: "reset_elapsed" });
			this.#saveSnapshot(config.homeDir, now);
		}
		const pollMs = (cfg.pollMinutes ?? DEFAULT_QUOTA_POLL_MINUTES) * 60_000;
		const due = now - this.#lastPollAt >= pollMs || this.#recovery.shouldProbeNow(now, this.#lastPollAt, pollMs);
		if (this.#polling || !due) return;
		this.#lastPollAt = now;
		void this.pollNow();
	}

	/** `omp usage --json`을 1회 실행해 게이트 상태와 한도 보류 대기열 복구 여부를 갱신한다. */
	pollNow(): Promise<void> {
		if (this.#polling) return this.#pollPromise;
		const run = this.#runPoll();
		this.#pollPromise = run.catch(() => undefined);
		return run;
	}

	async #runPoll(): Promise<void> {
		const config = this.#ctx.options.config;
		this.#ensureLoaded();
		if (config.agent !== "agy" && config.quotaGate === undefined && !this.#recovery.hasHolds) return;
		this.#polling = true;
		try {
			if (config.agent === "agy") {
				await pollAgyLoginExpired(this.#ctx, this.#run ?? this.#ctx.options.usageLimitsRun ?? realProcessRunner);
				return;
			}
			const response = await readOmpUsage({
				executable: config.ompExecutable,
				...(config.ompProfile === undefined ? {} : { profile: config.ompProfile }),
				...(config.ompConfigOverlay === undefined ? {} : { overlayConfig: config.ompConfigOverlay }),
				env: buildChildEnv({}, withOmpProfile(process.env, config.ompProfile)),
				run: this.#run ?? this.#ctx.options.usageLimitsRun ?? realProcessRunner,
			});
			const afterConfig = this.#ctx.options.config;
			const afterCfg = afterConfig.quotaGate;
			const now = this.#ctx.clock.now();
			if (afterConfig.agent === "agy") {
				if (this.#wasEnabled || this.#gate.hasHolds) {
					this.#gate.clearAll();
					this.#wasEnabled = false;
					this.#saveSnapshot(afterConfig.homeDir, now);
				}
				return;
			}
			if (afterCfg !== undefined) {
				const { opened, cleared } = this.#gate.updateFromUsage(response, afterCfg, now);
				for (const hold of opened) {
					this.#ctx.log.warn("quota_gate_opened", {
						provider: hold.provider,
						mode: afterCfg.mode ?? "hold",
						causes: hold.causes.map((cause) => `${cause.label}:${Math.round(cause.usedPct)}%`),
					});
				}
				for (const provider of cleared) {
					this.#ctx.log.info("quota_gate_cleared", { provider, reason: "usage_recovered" });
				}
				this.#saveSnapshot(afterConfig.homeDir, now);
			} else if (this.#wasEnabled || this.#gate.hasHolds) {
				this.#gate.clearAll();
				this.#wasEnabled = false;
				this.#saveSnapshot(afterConfig.homeDir, now);
			}
			const holdPct = afterCfg?.holdPct ?? DEFAULT_QUOTA_HOLD_PCT;
			const recovered = this.#recovery.evaluateUsageRecovery(response, holdPct, now);
			const lifted = this.#recovery.checkLiftsAndExpiry(now, this.#currentLifts(now));
			this.#releaseEvents([...recovered, ...lifted]);
			await noteDisabledCredentials(this.#ctx, response);
			if (afterCfg !== undefined) await notePace(this.#ctx, response, { holdPct, providers: afterCfg.providers }, now);
		} catch (error) {
			const now = this.#ctx.clock.now();
			const message = redact(error instanceof Error ? error.message : String(error));
			if (this.#ctx.options.config.quotaGate !== undefined) {
				const cleared = this.#gate.notePollError(message, now);
				for (const provider of cleared) this.#ctx.log.info("quota_gate_cleared", { provider, reason: "reset_elapsed" });
				this.#ctx.log.warn("quota_gate_poll_failed", { error: message });
				this.#saveSnapshot(this.#ctx.options.config.homeDir, now);
			} else {
				this.#ctx.log.warn("quota_recovery_poll_failed", { error: message });
			}
			this.#releaseEvents(this.#recovery.checkLiftsAndExpiry(now, this.#currentLifts(now)));
		} finally {
			this.#polling = false;
		}
	}

	/** 턴·전송이 공급자 한도 오류로 실패했을 때 그 프로바이더의 대기열 자동 보류를 기록한다. */
	noteQuotaError(info: { originKey: string; threadRef: string; model?: string; reason: string }): void {
		const config = this.#ctx.options.config;
		if (config.agent === "agy") return;
		this.#ensureLoaded();
		const now = this.#ctx.clock.now();
		const provider = providerOfModel(info.model) ?? effectiveProviderOfOrigin(this.#ctx, info.originKey) ?? "*";
		const classification = classifyFailure(info.reason);
		if (classification.kind === "provider_limit" && classification.limitScope === "rate_limited") {
			this.#ctx.log.info("quota_error_hold_skipped", { provider, origin: info.originKey, reason: "rate_limited" });
			return;
		}
		const resetAt = parseResetAtMs(classification.resetAt, now, config.timezone);
		const recorded = this.#recovery.recordQuotaError({
			provider,
			originKey: info.originKey,
			reason: redact(info.reason),
			...(resetAt === undefined ? {} : { resetAt }),
			now,
		});
		this.#saveRecovery();
		this.#ctx.log.warn("quota_error_hold_opened", {
			provider,
			origin: info.originKey,
			...(resetAt === undefined ? {} : { resetAt }),
		});
		const store = this.#ctx.store;
		if (store === undefined) return;
		if (store.listInbound({ originKey: info.originKey, state: "pending" }).length === 0) return;
		const noticeKey = `${info.originKey}:${recorded.hold.hitAt}`;
		if (this.#holdNoticed.has(noticeKey) || this.#holdNoticePending.has(noticeKey)) return;
		const label = provider === "*" ? "현재 모델" : provider;
		// The key joins `#holdNoticed` only once the post lands: a failed post must not consume the notice
		// for the whole hold, and the in-flight set keeps a second error for the same hold from double-posting.
		this.#holdNoticePending.add(noticeKey);
		void postThreadNotices(
			this.#ctx,
			[info.threadRef],
			`⏸ 공급자 한도(${label})로 대기열을 보류했습니다. 여유 회복이 확인되면 자동 재개합니다(\`/model-jabbu\`로 즉시 전환 가능).`,
		)
			.then((posted) => {
				if (posted) this.#holdNoticed.add(noticeKey);
			})
			.finally(() => this.#holdNoticePending.delete(noticeKey));
	}

	/** 해당 대화방의 유효 모델이 런타임 한도 오류 보류 중이면 안내 문구를 반환한다. */
	holdReasonForOrigin(originKey: string): string | undefined {
		const config = this.#ctx.options.config;
		if (config.agent === "agy") return undefined;
		this.#ensureLoaded();
		const now = this.#ctx.clock.now();
		const lifts = this.#currentLifts(now);
		const provider = effectiveProviderOfOrigin(this.#ctx, originKey);
		const hold = this.#recovery.holdForProvider(provider, now, lifts, originKey);
		return hold === undefined ? undefined : this.#recovery.formatOriginHold(hold, config.timezone);
	}

	/** `model`의 프로바이더가 보류 중이고 수동 해제가 없으면 거절 문구를 반환한다.
	 * originKey를 넘기면 그 대화방에 기록된 프로바이더 미상(`*`) 보류까지 본다. */
	refusalFor(model: string | undefined, originKey?: string): string | undefined {
		const config = this.#ctx.options.config;
		if (config.quotaGate === undefined || config.agent === "agy") return undefined;
		this.#ensureLoaded();
		const now = this.#ctx.clock.now();
		const lifts = this.#currentLifts(now);
		const effective = model ?? config.model;
		if (config.quotaGate.mode !== "warn") {
			const hold = this.#gate.checkModel(effective, now, lifts);
			if (hold !== undefined) return formatHoldRefusal(hold, config.timezone);
		}
		const runtimeHold = this.#recovery.holdForProvider(providerOfModel(effective), now, lifts, originKey);
		return runtimeHold === undefined ? undefined : this.#recovery.formatOriginHold(runtimeHold, config.timezone);
	}

	#currentLifts(now: number): Map<string, QuotaLiftEntry> {
		const homeDir = this.#ctx.options.config.homeDir;
		if (now - this.#liftCheckedAt >= QUOTA_LIFT_CACHE_MS || now < this.#liftCheckedAt) {
			this.#lifts = readQuotaLifts(homeDir, now);
			this.#liftCheckedAt = now;
		}
		return this.#lifts;
	}

	#ensureLoaded(): void {
		if (this.#loaded) return;
		this.#loaded = true;
		const now = this.#ctx.clock.now();
		const loaded = loadQuotaGateSnapshot(this.#ctx.options.config.homeDir, now);
		if (loaded.kind === "ok") {
			this.#gate.restore(loaded.value, now);
		} else if (loaded.kind === "unreadable") {
			this.#gate.markUnreadable(loaded.detail);
			this.#ctx.log.warn("quota_gate_snapshot_unreadable", { reason: loaded.reason, error: loaded.detail });
		}
		const store = this.#ctx.store;
		if (store === undefined) return;
		const rec = this.#recovery.restore(store.getCursor(QUOTA_RECOVERY_CURSOR), now);
		if (rec.kind === "unreadable") {
			this.#ctx.log.warn("quota_recovery_cursor_unreadable", { reason: rec.reason, error: rec.detail });
		}
	}

	#saveRecovery(): void {
		try {
			this.#ctx.store?.setCursor(QUOTA_RECOVERY_CURSOR, this.#recovery.serialize());
		} catch (error) {
			this.#ctx.log.warn("quota_recovery_save_failed", { error: String(error) });
		}
	}

	#releaseEvents(events: readonly QuotaReleaseEvent[]): void {
		if (events.length === 0) return;
		this.#saveRecovery();
		const store = this.#ctx.store;
		if (store === undefined) return;
		const pendingRows = store.listInbound({ state: "pending" });
		const reasonByOrigin = new Map<string, QuotaReleaseEvent>();
		for (const event of events) {
			for (const originKey of event.origins) reasonByOrigin.set(originKey, event);
			for (const row of pendingRows) {
				if (event.provider === "*" || effectiveProviderOfOrigin(this.#ctx, row.originKey) === event.provider) {
					reasonByOrigin.set(row.originKey, event);
				}
			}
		}
		for (const [originKey, event] of reasonByOrigin) {
			if (this.holdReasonForOrigin(originKey) !== undefined) continue;
			const originPending = pendingRows.filter((row) => row.originKey === originKey);
			this.#ctx.log.info("quota_queue_released", {
				provider: event.provider,
				origin: originKey,
				reason: event.reason,
				pending: originPending.length,
			});
			if (originPending.length === 0) continue;
			const label = event.provider === "*" ? "현재 모델" : event.provider;
			const why = event.reason === "manual_lift" ? "수동 해제로" : "여유 회복을 확인해";
			const lead = originPending[0];
			if (lead !== undefined) {
				postThreadNotices(
					this.#ctx,
					[lead.threadRef],
					`▶️ 공급자 한도(${label}) ${why} 보류 중이던 대기열을 자동 재개합니다.`,
				);
			}
			dispatchPending(this.#ctx, originKey);
		}
	}

	#saveSnapshot(homeDir: string, now: number): void {
		try {
			writeQuotaGateSnapshot(homeDir, this.#gate.snapshot(now, this.#ctx.options.config.quotaGate?.mode));
		} catch (error) {
			this.#ctx.log.warn("quota_gate_snapshot_failed", { error: String(error) });
		}
	}
}
