import { join } from "node:path";
import { PRIVATE_DURABLE, writeFileAtomic } from "../atomic-write";
import type { ChannelAdapter, NoticeProgress } from "../channel/adapter";
import { DEFAULT_BRIEF_SINCE, parseBriefSince } from "../config-morning-brief";
import { firesBetween, parseCron } from "../cron";
import { readStampFields } from "../ops/stamp";
import { type DaemonContext, ownerTarget } from "./daemon-context";

/** 발송 시각을 이만큼 넘기면(재시작·장애로 놓침) 그 회차는 건너뛴다: 아침 요약이 오후에 오는 것보다 낫다. */
const LATE_GRACE_MS = 60 * 60_000;
const STAMP_FILE = "morning-brief.stamp";

/**
 * 정기 아침 브리핑: `morningBrief`가 있으면 스윕마다 cron 시각이 지났는지 보고, 지났으면 `collectBrief` 결과를 모델
 * 턴 없이 오너 알림 대상(`ownerTarget`)에 한 번 보낸다. 마지막으로 처리한 시각은 `<홈>/morning-brief.stamp`에만 둔다
 * (스키마 변경 없음). 설정은 매번 `ctx.options.config`에서 읽으므로 reload로 켜고 끄고 바꾸면 바로 적용된다.
 */
export class DaemonMorningBrief {
	readonly #ctx: DaemonContext;
	#queue: Promise<void> = Promise.resolve();
	#busy = false;
	/** 일부만 올라간 회차: 다시 렌더하면 조각 경계가 달라지므로 글을 그대로 들고 남은 조각만 올린다(메모리에만). */
	#pending: { slot: number; channel: string; text: string; sections: number; progress: NoticeProgress } | undefined;

	constructor(ctx: DaemonContext) {
		this.#ctx = ctx;
	}

	/** 스윕마다 호출: 회차가 되었으면 백그라운드로 보낸다. */
	maybeTick(): void {
		if (this.#ctx.options.config.morningBrief === undefined || this.#busy) return;
		this.#busy = true;
		this.#queue = this.#tick()
			.catch((error: unknown) => this.#ctx.log.warn("morning_brief_failed", { error: String(error) }))
			.finally(() => {
				this.#busy = false;
			});
	}

	/** 진행 중인 발송이 끝날 때까지 대기한다(종료 시 장부를 닫기 전). */
	idle(): Promise<void> {
		return this.#queue;
	}

	/** `morningBrief.channel`이 있으면 그 Discord 채널, 없으면 오너 알림 대상. */
	#target(channel: string | undefined): { adapter: ChannelAdapter; channel: string } | undefined {
		if (channel === undefined) return ownerTarget(this.#ctx, "morning_brief");
		const discord = this.#ctx.adapters.get("discord");
		if (discord === undefined) this.#ctx.log.warn("morning_brief_channel_unbound", { channel });
		return discord === undefined ? undefined : { adapter: discord, channel };
	}

	async #tick(): Promise<void> {
		const { config } = this.#ctx.options;
		const brief = config.morningBrief;
		if (brief === undefined) return;
		const now = this.#ctx.clock.now();
		const stamp = join(config.homeDir, STAMP_FILE);
		const last = readStampFields(stamp)?.ts.getTime();
		if (last === undefined) {
			// 처음 켠 때: 지난 회차를 소급해 보내지 않고 지금부터 센다.
			writeFileAtomic(stamp, `ts=${new Date(now).toISOString()}\n`, PRIVATE_DURABLE);
			return;
		}
		const slot = firesBetween(parseCron(brief.cron), config.timezone, last, now, 1_000).at(-1);
		if (slot === undefined) return;
		if (now - slot > LATE_GRACE_MS) {
			this.#ctx.log.warn("morning_brief_skipped_late", { slot: new Date(slot).toISOString() });
			writeFileAtomic(stamp, `ts=${new Date(now).toISOString()}\n`, PRIVATE_DURABLE);
			return;
		}
		const owner = this.#target(brief.channel);
		if (owner === undefined) return;
		if (this.#pending?.slot !== slot || this.#pending.channel !== owner.channel) {
			const { text, sections } = this.#render(brief.since, now);
			const progress = { sent: 0, nonceKey: `morning-brief:${slot}:${now}` };
			this.#pending = { slot, channel: owner.channel, text, sections, progress };
		}
		const { text, sections, progress } = this.#pending;
		// 실패하면 도장을 갱신하지 않아 다음 스윕이 같은 회차의 남은 조각을 다시 시도한다(유예 시간 안에서만).
		if (!(await owner.adapter.postNotice(owner.channel, text, undefined, progress))) {
			this.#ctx.log.warn("morning_brief_post_failed", { slot: new Date(slot).toISOString() });
			return;
		}
		this.#pending = undefined;
		writeFileAtomic(stamp, `ts=${new Date(now).toISOString()}\n`, PRIVATE_DURABLE);
		this.#ctx.log.info("morning_brief_sent", { slot: new Date(slot).toISOString(), sections });
	}

	#render(since: string | undefined, now: number): { text: string; sections: number } {
		const { config, statfs, hostLoad } = this.#ctx.options;
		const sinceMs = parseBriefSince(since ?? DEFAULT_BRIEF_SINCE) ?? parseBriefSince(DEFAULT_BRIEF_SINCE) ?? 0;
		const { collectBrief } = require("../brief/collect") as typeof import("../brief/collect");
		const { renderBrief } = require("../brief/render") as typeof import("../brief/render");
		const report = collectBrief({
			homeDir: config.homeDir,
			now,
			sinceMs,
			config,
			gateDeps: { ...(statfs === undefined ? {} : { statfs }), ...(hostLoad === undefined ? {} : { hostLoad }) },
		});
		return { text: renderBrief(report, config.timezone), sections: report.sections.length };
	}
}
