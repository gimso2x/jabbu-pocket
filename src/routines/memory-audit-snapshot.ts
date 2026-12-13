// 기억 교정 스냅샷: Mnemopi 은행을 읽기 전용으로 열어 그 내용을 backups 디렉터리에 한 파일로 남긴다.
// python 원본(examples/monitors/memory-audit/audit.py snapshot)과 같이 원본 DB는 건드리지 않고,
// 같은 은행의 최근 스냅샷 `keepSnapshots`장만 남긴다(다른 은행 파일은 그대로 둔다).
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { writeFileAtomic } from "../atomic-write";
import { localIso } from "../time";
import {
	expandHomePath,
	findMemoryBank,
	firstLine,
	MEMORY_AUDIT_DEFAULT_BANKS_ROOT,
	MEMORY_AUDIT_DEFAULT_KEEP_SNAPSHOTS,
	openMemoryBank,
} from "./memory-audit-bank";

/** @public `routine snapshot memoryAudit` 입력. `outDir`은 `~`로 시작할 수 있고 `now`는 epoch ms다. */
export interface MemoryAuditSnapshotOptions {
	/** 명시한 `--bank <mnemopi.db>`. 없으면 banksRoot 아래에서 작업 공간이 맞는 은행을 고른다. */
	bank?: string | undefined;
	banksRoot?: string | undefined;
	workspaceDir: string;
	/** 스냅샷을 두는 디렉터리(없으면 만든다). */
	outDir: string;
	/** 같은 은행의 스냅샷을 몇 장까지 남길지(기본 4). */
	keepSnapshots?: number | undefined;
	now: number;
	timezone: string;
}

/** @public 스냅샷 결과. `text`는 만든 파일 경로 한 줄이거나 `은행 없음: …`·`스냅샷 실패: …`다. */
export interface MemoryAuditSnapshotResult {
	ok: boolean;
	text: string;
}

/** `<YYYYMMDD-HHMMSS>`: 설정 시간대의 벽시계(python `strftime("%Y%m%d-%H%M%S")`). */
function stampText(ms: number, timezone: string): string {
	const iso = localIso(ms, timezone); // 2026-11-15T05:00:00+09:00
	const compact = `${iso.slice(0, 10)}${iso.slice(11, 19)}`.replaceAll("-", "").replaceAll(":", "");
	return `${compact.slice(0, 8)}-${compact.slice(8)}`;
}

/** 은행 내용을 바이트로 뜬다: 읽기 전용 연결 하나를 열어 곧바로 닫는다(`-wal`·`-journal`도 만들지 않는다). */
function bankBytes(path: string): Uint8Array {
	const db = openMemoryBank(path);
	try {
		return db.serialize();
	} finally {
		db.close();
	}
}

/**
 * 같은 은행의 스냅샷만(`<이름>-YYYYMMDD-HHMMSS.db`) 이름순으로 골라 오래된 것부터 지운다.
 * 다른 은행 파일·임시 파일은 건드리지 않는다. 이름은 정규식 특수문자를 글자 그대로 견주도록 되돌린다
 * (python `re.escape`).
 */
function pruneSnapshots(outDir: string, name: string, keepSnapshots: number): string[] {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const pattern = new RegExp(`^${escaped}-\\d{8}-\\d{6}\\.db$`);
	const mine = readdirSync(outDir)
		.filter((entry) => pattern.test(entry))
		.sort();
	const keep = Number.isFinite(keepSnapshots) ? Math.max(0, keepSnapshots) : MEMORY_AUDIT_DEFAULT_KEEP_SNAPSHOTS;
	const expired = mine.slice(0, Math.max(0, mine.length - keep));
	for (const old of expired) rmSync(join(outDir, old), { force: true });
	return expired;
}

/**
 * 은행 하나를 `outDir/<은행 이름>-<YYYYMMDD-HHMMSS>.db`로 복사한다. 반쪽 파일이 남지 않도록
 * 임시 파일에 다 쓴 뒤 rename한다. 원본은 읽기만 하므로 스냅샷 뒤에도 은행 바이트가 그대로다.
 */
export function snapshotMemoryAudit(options: MemoryAuditSnapshotOptions): MemoryAuditSnapshotResult {
	const bank = findMemoryBank(options);
	if (bank === undefined) {
		const root = options.banksRoot ?? MEMORY_AUDIT_DEFAULT_BANKS_ROOT;
		return { ok: false, text: `은행 없음: ${options.bank ?? `${root} (cwd ${options.workspaceDir})`}` };
	}
	const name = basename(dirname(bank));
	const outDir = expandHomePath(options.outDir);
	const target = join(outDir, `${name}-${stampText(options.now, options.timezone)}.db`);
	try {
		mkdirSync(outDir, { recursive: true });
		writeFileAtomic(target, bankBytes(bank), { mode: 0o600, fsync: true });
		const expired = pruneSnapshots(outDir, name, options.keepSnapshots ?? MEMORY_AUDIT_DEFAULT_KEEP_SNAPSHOTS);
		if (expired.includes(basename(target))) return { ok: false, text: "스냅샷 실패: 최신 스냅샷 보존 범위 밖입니다." };
	} catch (error) {
		return { ok: false, text: `스냅샷 실패: ${firstLine(error)}` };
	}
	return { ok: true, text: target };
}
