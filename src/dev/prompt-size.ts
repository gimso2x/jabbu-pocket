// 프롬프트 다이어트 측정: 대화 세션 첫 호출에 jabbu가 더하는 덩어리별 글자·바이트·추정 토큰 표와 합계.
// `--fixture`: 픽스처 홈으로 잰다. `--max-ratio R`: 합계(추정 토큰)가 기준값 파일의 R배를 넘으면 rc 1.
// `--write-baseline`: 기준값 파일을 쓴다(줄이기 전 첫 커밋에서 한 번만 쓰고 고치지 않는다).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Chunk, measureFixture } from "../../scripts/prompt-size-measure";

const BASELINE = join(import.meta.dir, "prompt-size-baseline.json");

interface Baseline {
	totalTokens: number;
	chunks: Record<string, number>;
}

const counted = (chunks: readonly Chunk[]): Chunk[] => chunks.filter((c) => c.scope === "jabbu");
const sum = (chunks: readonly Chunk[], key: "chars" | "bytes" | "tokens"): number =>
	counted(chunks).reduce((total, c) => total + c[key], 0);

const total = (chunks: readonly Chunk[], key: "chars" | "bytes" | "tokens"): number =>
	chunks.reduce((all, c) => all + c[key], 0);

function table(chunks: readonly Chunk[]): string {
	const rows = chunks.map((c) =>
		c.scope === "external"
			? `| ${c.name} | 범위 밖 | 범위 밖 | 범위 밖 |`
			: `| ${c.name}${c.scope === "fixed" ? " (고정)" : ""} | ${c.chars} | ${c.bytes} | ${c.tokens} |`,
	);
	return [
		"| 덩어리 | 글자 | 바이트 | 추정 토큰 |",
		"|---|---:|---:|---:|",
		...rows,
		`| 합계(jabbu 추가분, 고정 제외) | ${sum(chunks, "chars")} | ${sum(chunks, "bytes")} | ${sum(chunks, "tokens")} |`,
		`| 참고: 고정 포함 전체 | ${total(chunks, "chars")} | ${total(chunks, "bytes")} | ${total(chunks, "tokens")} |`,
	].join("\n");
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	if (!args.includes("--fixture")) {
		console.error("usage: bun src/dev/prompt-size.ts --fixture [--max-ratio R] [--write-baseline]");
		process.exit(2);
	}
	const chunks = measureFixture();
	console.log(table(chunks));
	if (args.includes("--write-baseline")) {
		const baseline: Baseline = {
			totalTokens: sum(chunks, "tokens"),
			chunks: Object.fromEntries(counted(chunks).map((c) => [c.name, c.tokens])),
		};
		writeFileSync(BASELINE, `${JSON.stringify(baseline, null, "\t")}\n`);
		console.log(`[prompt-size] 기준값 기록: ${baseline.totalTokens}토큰`);
	}
	const at = args.indexOf("--max-ratio");
	if (at !== -1) {
		const ratio = Number(args[at + 1]);
		if (!Number.isFinite(ratio) || ratio <= 0) {
			console.error("[prompt-size] --max-ratio는 0보다 큰 수여야 한다");
			process.exit(2);
		}
		const baseline = JSON.parse(readFileSync(BASELINE, "utf8")) as Baseline;
		const now = sum(chunks, "tokens");
		const actual = now / baseline.totalTokens;
		const verdict = actual <= ratio ? "통과" : "실패";
		console.log(
			`[prompt-size] ${now} / 기준 ${baseline.totalTokens} = ${actual.toFixed(3)} (상한 ${ratio}) ${verdict}`,
		);
		if (actual > ratio) process.exit(1);
	}
}
