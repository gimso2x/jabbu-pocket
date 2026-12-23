// 협의 프롬프트의 바이트 상한: 상한 값, 코드 포인트를 깨지 않는 자르기, 항목별 몫 나누기.

import { byteLength } from "../redact";

/** 도구 없는 모델(`council.noToolModels`)에 보내는 프롬프트 하나의 UTF-8 바이트 상한. */
export const NO_TOOL_PROMPT_MAX_BYTES = 20_000;
const CLIP_SUFFIX = "\n...(입력 크기 상한으로 뒤쪽 생략)";

export function clipUtf8(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;
	let end = maxBytes;
	while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end -= 1;
	return buf.subarray(0, end).toString("utf8");
}

/** `maxBytes` 안으로 자르고, 표지가 들어갈 만하면 잘랐다는 표지를 붙인다(표지까지 상한 안). */
export function clipWithin(text: string, maxBytes: number): string {
	if (byteLength(text) <= maxBytes) return text;
	const suffixBytes = byteLength(CLIP_SUFFIX);
	return maxBytes <= suffixBytes ? clipUtf8(text, maxBytes) : `${clipUtf8(text, maxBytes - suffixBytes)}${CLIP_SUFFIX}`;
}

/**
 * 최대-최소 공정 몫: 균등 몫보다 작은 항목은 그대로 두고, 남은 바이트를 큰 항목끼리 똑같이 나눈다.
 * 몫의 합은 `total`을 넘지 않고, 결과는 `sizes`와 같은 순서다.
 */
export function shareBudget(sizes: readonly number[], total: number): number[] {
	const shares = [...sizes];
	const ascending = sizes.map((size, index) => ({ size, index })).sort((a, b) => a.size - b.size);
	let left = Math.max(0, total);
	for (let i = 0; i < ascending.length; i += 1) {
		const even = Math.floor(left / (ascending.length - i));
		const smallest = ascending[i]?.size ?? 0;
		if (smallest > even) {
			for (const item of ascending.slice(i)) shares[item.index] = even;
			break;
		}
		left -= smallest;
	}
	return shares;
}
