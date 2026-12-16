// 덮인 파일 게이트: TLA+ 모델이 다루는 소스의 git blob id를 그 모델의 covered.blobs와 대조한다.
// 하나라도 다르면 실패한다 — 모델을 다시 보고 `--record`로 새로 기록한다. Java 없이 돈다(`bun run check`).
// 모델은 둘이다: 메일박스(spec/tla/mailbox)와 착지(spec/tla/land). 새 모델을 넣으면 MODELS에 더한다.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** 메일박스 모델(Mailbox.tla)이 다루는 파일. 저장소 루트 기준 posix 경로. */
export const COVERED = [
	"src/core/mailbox.ts",
	"src/core/mailbox-active-turn.ts",
	"src/core/mailbox-types.ts",
	"src/core/mailbox-commands.ts",
	"src/core/mailbox-sending.ts",
	"src/core/mailbox-boot-proof.ts",
	"src/core/mailbox-park.ts",
	"src/core/mailbox-model-hold.ts",
	"src/store/transitions.ts",
	"src/store/db.ts",
	"src/daemon/recovery.ts",
	"src/channel/pump.ts",
] as const;

/** 착지 모델(Land.tla)이 다루는 파일: 머지 가드와 되돌림(rework) 경로. */
export const LAND_COVERED = [
	"src/lanes/pr-land.ts",
	"src/lanes/pr-land-steps.ts",
	"src/lanes/land.ts",
	"src/lanes/land-outside.ts",
	"src/tasks/pr-land-task.ts",
	"src/tasks/base-rewrite.ts",
] as const;

/** 덮인 파일 게이트 하나: 모델의 이름, 그 모델이 다루는 파일, 기록 파일. */
export interface CoveredModel {
	/** 실패 메시지에 쓰는 이름(`mailbox`·`land`). */
	name: string;
	paths: readonly string[];
	blobsFile: string;
}

export const MODELS: readonly CoveredModel[] = [
	{ name: "mailbox", paths: COVERED, blobsFile: "spec/tla/mailbox/covered.blobs" },
	{ name: "land", paths: LAND_COVERED, blobsFile: "spec/tla/land/covered.blobs" },
];

export const BLOBS_FILE = "spec/tla/mailbox/covered.blobs";

/** `<blob>  <경로>` 줄들 → 경로별 blob. 빈 줄과 `#` 줄은 건너뛴다. */
export function parseBlobs(text: string, file = BLOBS_FILE): Map<string, string> {
	const blobs = new Map<string, string>();
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith("#")) continue;
		const match = /^([0-9a-f]{40,64})\s+(\S+)$/.exec(trimmed);
		if (match?.[1] === undefined || match[2] === undefined) throw new Error(`${file}: 읽을 수 없는 줄: ${line}`);
		blobs.set(match[2], match[1]);
	}
	return blobs;
}

export function formatBlobs(blobs: ReadonlyMap<string, string>, paths: readonly string[] = COVERED): string {
	const header = "# bun scripts/tla-covered.ts --record 가 쓴다. 이 파일들이 바뀌면 TLA+ 모델을 다시 본다.\n";
	return header + paths.map((path) => `${blobs.get(path)}  ${path}\n`).join("");
}

/** 기록과 다른 파일(바뀜·기록 없음) 경로, `paths` 순서. */
export function changedFiles(
	recorded: ReadonlyMap<string, string>,
	current: ReadonlyMap<string, string>,
	paths: readonly string[] = COVERED,
): string[] {
	return paths.filter((path) => recorded.get(path) !== current.get(path));
}

function git(root: string, args: string[]): string {
	const proc = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
	if (proc.exitCode !== 0) throw new Error(`git ${args[0]} 실패: ${proc.stderr.toString().trim()}`);
	return proc.stdout.toString();
}

/** 작업 트리 파일의 blob id (`git hash-object`). */
function currentBlobs(root: string, paths: readonly string[]): Map<string, string> {
	const missing = paths.filter((path) => !existsSync(join(root, path)));
	if (missing.length > 0)
		throw new Error(`덮인 파일이 없습니다: ${missing.join(", ")} — 덮인 목록과 모델을 다시 보세요`);
	const ids = git(root, ["hash-object", "--", ...paths])
		.trim()
		.split(/\r?\n/);
	return new Map(paths.map((path, i) => [path, ids[i] ?? ""]));
}

function main(): number {
	const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
	const record = process.argv.includes("--record");
	let changedTotal = 0;
	for (const model of MODELS) {
		const file = join(root, model.blobsFile);
		const current = currentBlobs(root, model.paths);
		if (record) {
			writeFileSync(file, formatBlobs(current, model.paths));
			console.log(`[tla-covered] ${model.name}: ${model.paths.length}개 파일을 ${model.blobsFile}에 기록했습니다`);
			continue;
		}
		const recorded = existsSync(file) ? parseBlobs(readFileSync(file, "utf8"), model.blobsFile) : new Map<string, string>();
		const changed = changedFiles(recorded, current, model.paths);
		changedTotal += changed.length;
		if (changed.length === 0) {
			console.log(`[tla-covered] ${model.name}: 덮인 파일 ${model.paths.length}개가 기록과 같습니다`);
			continue;
		}
		for (const path of changed) console.error(`바뀜(${model.name}): ${path}`);
		console.error(
			`[tla-covered] ${model.name} TLA+ 모델이 덮는 파일 ${changed.length}개가 바뀌었습니다. ` +
				"모델(규칙은 그 디렉터리의 README.md)을 다시 보고 `bun scripts/tla-check.ts`로 확인한 뒤 " +
				"`bun scripts/tla-covered.ts --record`로 다시 기록하세요.",
		);
	}
	return changedTotal === 0 ? 0 : 1;
}

if (import.meta.main) {
	try {
		process.exit(main());
	} catch (error) {
		console.error(`[tla-covered] ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
}
