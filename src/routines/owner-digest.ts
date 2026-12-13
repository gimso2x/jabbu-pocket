// 오너 발화 요약 수집: 장부를 읽기 전용으로 열어 최근 오너 inbound와 봇의 답변을 마스킹·상한 안에서 모은다.
// 결과는 던지지 않고 값으로 돌려준다(데몬 밖에서 테스트·CLI가 그대로 쓸 수 있게).
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { byteLength } from "../redact";
import { formatLocal } from "../time";
import { maskRoutineText } from "./secret-shape";

export const OWNER_DIGEST_MAX_OWNER_CHARS = 2000;
export const OWNER_DIGEST_MAX_BYTES = 24 * 1024;
export const OWNER_DIGEST_DELIVERY_CHARS = 300;

/** 한 항목의 오너 발화가 화면에서 차지하는 최대 글자수(수집·상한과 별개의 표시 한도). */
const OWNER_ENTRY_OWNER_CHARS = 500;

export interface OwnerDigestOptions {
	homeDir: string;
	now: number;
	timezone: string;
	hours?: number;
	afterId?: number;
	maxOwnerChars?: number;
	maxBytes?: number;
}

export interface OwnerDigestResult {
	ok: boolean;
	text: string;
	inboundCount: number;
	ownerChars: number;
	truncated: boolean;
	nextAfterId?: number;
}

interface OwnerInboundRow {
	inbound_id: number;
	origin_key: string;
	created_at: number;
	text_ref: string | null;
	op_ref: string | null;
}

/** `max`글자를 넘으면 앞부분 `max`글자에 `…`(U+2026)를 붙인다. */
function clipChars(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 한 항목 블록: 시각·출처, 마스킹된 오너 발화, 답변(없으면 `(없음)`). */
function entryBlock(
	createdAt: number,
	originKey: string,
	ownerText: string,
	deliveryText: string | undefined,
	timezone: string,
): string {
	const local = formatLocal(createdAt, timezone);
	const when = `${local.slice(5, 10)} ${local.slice(11, 16)}`;
	const reply =
		deliveryText === undefined ? "답: (없음)" : `답: ${clipChars(deliveryText, OWNER_DIGEST_DELIVERY_CHARS)}`;
	return `[${when}] ${originKey}\n  오너: ${ownerText}\n  ${reply}`;
}

/** 머리줄: 기간·포함 건수, 이어보기 실행이면 시작 지점. */
function headerLine(hours: number, count: number, afterId: number): string {
	const suffix = afterId > 0 ? ` (after-id ${afterId})` : "";
	return `최근 ${hours}시간 오너 발화 ${count}건${suffix}`;
}

/** 한 inbound의 답변 본문을 모아 한 칸으로 접고 마스킹한다. op_ref가 없으면 undefined. */
function deliveryTextFor(db: Database, originKey: string, opRef: string | null): string | undefined {
	if (opRef === null || opRef.length === 0) return undefined;
	const rows = db
		.query("SELECT body FROM deliveries WHERE origin_key = ? AND op_ref = ? ORDER BY part")
		.all(originKey, opRef) as Array<{ body: string | null }>;
	const joined = rows
		.map((row) => row.body ?? "")
		.filter((body) => body.length > 0)
		.join(" ");
	if (joined.length === 0) return undefined;
	return maskRoutineText(joined.replace(/\s+/gu, " "));
}

export function collectOwnerDigest(options: OwnerDigestOptions): OwnerDigestResult {
	const hours = options.hours ?? 24;
	const afterId = options.afterId ?? 0;
	const ownerCap = options.maxOwnerChars ?? OWNER_DIGEST_MAX_OWNER_CHARS;
	const byteCap = options.maxBytes ?? OWNER_DIGEST_MAX_BYTES;
	const sinceMs = options.now - hours * 3_600_000;
	const dbPath = join(options.homeDir, "jabbu.db");
	const empty = (ok: boolean, text: string): OwnerDigestResult => ({
		ok,
		text,
		inboundCount: 0,
		ownerChars: 0,
		truncated: false,
	});

	if (!existsSync(dbPath)) return empty(false, `jabbu.db 없음: ${dbPath}`);

	let db: Database | undefined;
	try {
		db = new Database(dbPath, { readonly: true, strict: true });
		db.run("PRAGMA busy_timeout = 5000");
		const rows = db
			.query(
				`SELECT inbound_id, origin_key, created_at, text_ref, op_ref FROM inbound
				 WHERE created_at >= ? AND inbound_id > ? AND peer_user_id IS NULL
				 AND (origin_key LIKE 'discord/%' OR origin_key LIKE 'slack/%')
				 ORDER BY inbound_id`,
			)
			.all(sinceMs, afterId) as OwnerInboundRow[];

		if (rows.length === 0) {
			const suffix = afterId > 0 ? ` (after-id ${afterId})` : "";
			return empty(true, `최근 ${hours}시간 오너 inbound 없음${suffix}`);
		}

		const blocks: string[] = [];
		const includedIds: number[] = [];
		let ownerChars = 0;
		let truncated = false;

		for (const row of rows) {
			const ownerText = maskRoutineText((row.text_ref ?? "").replace(/\s+/gu, " "));
			const deliveryText = deliveryTextFor(db, row.origin_key, row.op_ref);

			if (includedIds.length === 0) {
				// 첫 항목은 항상 넣는다. 오너 글자 상한을 넘으면 상한까지만 자른다(이 잘림에는 `…`를 붙이지 않는다).
				const ownerField =
					ownerText.length > ownerCap ? ownerText.slice(0, ownerCap) : clipChars(ownerText, OWNER_ENTRY_OWNER_CHARS);
				blocks.push(entryBlock(row.created_at, row.origin_key, ownerField, deliveryText, options.timezone));
				includedIds.push(row.inbound_id);
				ownerChars = Math.min(ownerText.length, ownerCap);
				continue;
			}

			const candidate = entryBlock(
				row.created_at,
				row.origin_key,
				clipChars(ownerText, OWNER_ENTRY_OWNER_CHARS),
				deliveryText,
				options.timezone,
			);
			const nextBlocks = [...blocks, candidate];
			const trial = [headerLine(hours, nextBlocks.length, afterId), ...nextBlocks].join("\n");
			if (ownerChars + ownerText.length > ownerCap || byteLength(trial) > byteCap) {
				truncated = true;
				break;
			}
			blocks.push(candidate);
			includedIds.push(row.inbound_id);
			ownerChars += ownerText.length;
		}

		const lines = [headerLine(hours, blocks.length, afterId), ...blocks];
		if (truncated) {
			const nextAfterId = includedIds[includedIds.length - 1];
			lines.push(`이어보기: jabbu-pocket routine collect ownerDistill --after-id ${nextAfterId}`);
			return {
				ok: true,
				text: lines.join("\n"),
				inboundCount: blocks.length,
				ownerChars,
				truncated: true,
				nextAfterId,
			};
		}
		return { ok: true, text: lines.join("\n"), inboundCount: blocks.length, ownerChars, truncated: false };
	} catch (error) {
		return empty(false, `수집 실패: ${maskRoutineText(String(error))}`);
	} finally {
		db?.close();
	}
}
