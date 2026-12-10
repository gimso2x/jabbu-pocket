// 프롬프트 다이어트 측정: 대화 세션 첫 호출에 jabbu가 더하는 덩어리별 글자·바이트·추정 토큰 표와 합계.
// `--fixture`: 픽스처 홈으로 잰다. `--max-ratio R`: 합계(추정 토큰)가 기준값 파일의 R배를 넘으면 rc 1.
// `--write-baseline`: 기준값 파일을 쓴다(줄이기 전 첫 커밋에서 한 번만 쓰고 고치지 않는다).
// `--home H [--days N] [--min-cache-rate R]`: 설치본 홈의 세션 기록(읽기 전용)으로 새 대화 첫 호출을 종류별로 집계한다(종료 코드 0).
// `--min-cache-rate R`을 주면 전체 캐시 히트율이 R% 미만일 때 rc 1(릴리스 지표 하한).
// `--omp [--agent-dir D] [--config-overlay F]`: 진짜 omp + 가짜 모델로 첫 요청의 조각을 잰다(`JABBU_E2E_OMP_MOCK=1`일 때만).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Chunk, measureFixture } from "../../scripts/prompt-size-measure";
import { cacheHitRate, readSessions, sessionTable } from "../../scripts/prompt-size-sessions";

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

const flagValue = (args: readonly string[], flag: string): string | undefined => {
	const at = args.indexOf(flag);
	return at === -1 ? undefined : args[at + 1];
};

/** `--omp`: 3단계. omp 실행 파일이 없거나 가짜 모델 환경변수가 없으면 건너뛰고 0으로 끝난다(보고 도구). */
async function runOmp(args: readonly string[]): Promise<void> {
	const ompExecutable = process.env.JABBU_OMP_EXECUTABLE ?? Bun.which("omp") ?? undefined;
	if (process.env.JABBU_E2E_OMP_MOCK !== "1" || ompExecutable === undefined) {
		console.log("[skip] --omp: JABBU_E2E_OMP_MOCK=1과 omp 실행 파일이 있어야 잰다(토큰 0, 가짜 모델)");
		return;
	}
	const { measureOmp, ompTable } = await import("../../scripts/prompt-size-omp");
	const agentDir = flagValue(args, "--agent-dir");
	const overlay = flagValue(args, "--config-overlay");
	const rows = await measureOmp({
		ompExecutable,
		...(agentDir === undefined ? {} : { agentDir }),
		...(overlay === undefined ? {} : { overlay }),
	});
	console.log(ompTable(rows));
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const home = flagValue(args, "--home");
	if (home !== undefined) {
		const days = Number(flagValue(args, "--days") ?? 7);
		if (!Number.isFinite(days) || days <= 0) {
			console.error("[prompt-size] --days는 0보다 큰 수여야 한다");
			process.exit(2);
		}
		const samples = readSessions(home, days);
		console.log(sessionTable(samples, days));
		const min = flagValue(args, "--min-cache-rate");
		if (min !== undefined) {
			const floor = Number(min);
			if (!Number.isFinite(floor) || floor < 0 || floor > 100) {
				console.error("[prompt-size] --min-cache-rate는 0에서 100 사이 수여야 한다");
				process.exit(2);
			}
			const rate = cacheHitRate(samples);
			const shown = rate.percent === undefined ? "잴 세션 없음" : `${rate.percent}%`;
			const verdict = rate.percent !== undefined && rate.percent >= floor ? "통과" : "실패";
			console.log(
				`[prompt-size] 캐시 읽기 ${rate.cacheReadTokens} / 첫 호출 ${rate.totalTokens} = ${shown} (하한 ${floor}%) ${verdict}`,
			);
			process.exit(verdict === "통과" ? 0 : 1);
		}
		process.exit(0);
	}
	if (args.includes("--omp")) {
		await runOmp(args);
		process.exit(0);
	}
	if (!args.includes("--fixture")) {
		console.error(
			"usage: bun src/dev/prompt-size.ts --fixture [--max-ratio R] [--write-baseline] | --home H [--days N] [--min-cache-rate R] | --omp [--agent-dir D] [--config-overlay F]",
		);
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
