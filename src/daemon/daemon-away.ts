import { collectAwayRooms, isAway, renderAwayDigest } from "../brief/away";
import { DEFAULT_AWAY_AFTER, parseAwayAfter } from "../config-away";
import { isAutonomousRow } from "../core/mailbox-types";
import { parseChatOrigin } from "../core/origin-key";
import { isLaneOrigin } from "../core/origin-prefixes";
import { parseCommand } from "../core/types";
import { DiscordChannel } from "../discord/channel";
import type { InboundRow } from "../store/db-rows";
import { type DaemonContext, ownerTarget } from "./daemon-context";

/** 오너의 직전 메시지 시각(epoch ms 문자열)을 두는 커서 키: 새 표 없이 장부의 커서 표만 쓴다. */
const OWNER_LAST_CURSOR = "away:owner-last";

/**
 * 자리비움 다이제스트: 오너 메시지마다 직전 메시지 시각을 커서에 갱신하고, 간격이 `awayAfter` 이상이면 그 사이를
 * 모델 턴·메일박스 행 없이 오너 알림 대상에 한 번 올린다. 자율·피어·주입 행과 명령 글은 복귀로 치지 않고, 첫 오너
 * 메시지는 기준 시각만 남긴다. 레인 스레드의 오너 메시지도 Discord 복귀다. 보내기에 실패한 다이제스트는 커서를
 * 되돌려 다음 오너 메시지가 같은 기간을 다시 띄우게 한다. 설정은 데몬 시작 때의 값이다(`channels`는 재시작 키).
 */
export class DaemonAway {
	readonly #ctx: DaemonContext;
	#queue: Promise<void> = Promise.resolve();

	constructor(ctx: DaemonContext) {
		this.#ctx = ctx;
	}

	/** 진행 중인 다이제스트가 끝날 때까지 대기한다. */
	idle(): Promise<void> {
		return this.#queue;
	}

	/** 기록된 오너 행 하나: 커서를 갱신하고 복귀면 다이제스트를 띄운다(기다리지 않는다; 실패는 로그만). */
	noteOwner(row: InboundRow): void {
		const { config } = this.#ctx.options;
		const discord = config.channels.discord;
		const store = this.#ctx.store;
		if (discord === undefined || store === undefined) return;
		if (parseChatOrigin(row.originKey)?.platform !== "discord" && !isLaneOrigin(row.originKey)) return;
		if (row.injected || isAutonomousRow(row.originKey, row) || parseCommand(row.textRef) !== undefined) return;
		try {
			const now = this.#ctx.clock.now();
			const raw = store.getCursor(OWNER_LAST_CURSOR);
			store.setCursor(OWNER_LAST_CURSOR, String(now));
			const last = raw === undefined ? Number.NaN : Number(raw);
			const afterMs = parseAwayAfter(discord.awayAfter ?? DEFAULT_AWAY_AFTER);
			if (Number.isNaN(last) || afterMs === undefined || !isAway(last, now, afterMs)) return;
			this.#queue = this.#queue
				.then(() => this.#digest(last, now, row.platformMessageId))
				.catch((error: unknown) => {
					// The digest never reached the owner: the cursor goes back so the next owner message re-triggers this period.
					this.#restoreCursor(last, now);
					this.#ctx.log.warn("away_digest_failed", { error: String(error) });
				});
		} catch (error) {
			this.#ctx.log.warn("away_digest_failed", { error: String(error) });
		}
	}

	async #digest(last: number, now: number, excludeId: string): Promise<void> {
		const { config, statfs, hostLoad, channels } = this.#ctx.options;
		const discord = config.channels.discord;
		if (discord === undefined) return;
		const owner = ownerTarget(this.#ctx, "away_digest");
		if (owner === undefined) return;
		const sinceMs = now - last;
		const { collectBrief } = require("../brief/collect") as typeof import("../brief/collect");
		const brief = collectBrief({
			homeDir: config.homeDir,
			now,
			sinceMs,
			config,
			gateDeps: { ...(statfs === undefined ? {} : { statfs }), ...(hostLoad === undefined ? {} : { hostLoad }) },
		});
		const port = channels.map((binding) => binding.port).find((p) => p instanceof DiscordChannel);
		const rooms = discord.awayChannelIds ?? [];
		const read =
			port instanceof DiscordChannel && rooms.length > 0
				? await collectAwayRooms({
						transport: port.transport,
						rooms,
						sinceMs: last,
						ownerUserId: discord.ownerUserId,
						now: () => this.#ctx.clock.now(),
						// The return message itself is inside `after`'s range: it is not "meanwhile".
						excludeId,
					})
				: { rooms: [], more: false };
		const text = renderAwayDigest(brief, read, config.timezone);
		if (text === undefined) return;
		if (!(await owner.adapter.postNotice(owner.channel, text))) {
			this.#restoreCursor(last, now);
			this.#ctx.log.warn("away_digest_post_failed", {});
		}
	}

	/**
	 * Put the owner-last cursor back to `last` after a failed digest post — but only when no newer owner
	 * message has moved the cursor past `now` since this digest was queued.
	 */
	#restoreCursor(last: number, now: number): void {
		const store = this.#ctx.store;
		if (store === undefined || store.getCursor(OWNER_LAST_CURSOR) !== String(now)) return;
		store.setCursor(OWNER_LAST_CURSOR, String(last));
	}
}
