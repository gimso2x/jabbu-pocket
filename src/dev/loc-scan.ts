// 총줄 수 스캔: 상한을 두지 않고 src·test 쪽 줄 수를 세기만 한다(check-loc이 참고로 출력한다).
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** src 쪽(`src/**`·`scripts/**`)과 test 쪽(`test/**`) 총줄 수. */
export type LocTotals = { srcLines: number; testLines: number };

/** 텍스트의 줄 수. 끝 개행은 빈 줄을 더하지 않는다(`"a\n"`은 1줄). */
export function countLines(text: string): number {
	return text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

function sumLines(root: string, pattern: string): number {
	let sum = 0;
	for (const file of new Bun.Glob(pattern).scanSync(root)) {
		if (file.split(/[\\/]/).includes("node_modules")) continue;
		sum += countLines(readFileSync(join(root, file), "utf8"));
	}
	return sum;
}

/** `root` 아래 `.ts`·`.mts`·`.js` 총줄 수. `node_modules`는 세지 않는다. */
export function scanTotals(root: string): LocTotals {
	return {
		srcLines: sumLines(root, "{src,scripts}/**/*.{ts,mts,js}"),
		testLines: sumLines(root, "test/**/*.{ts,mts,js}"),
	};
}
