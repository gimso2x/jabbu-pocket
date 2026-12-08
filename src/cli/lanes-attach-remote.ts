// `lanes attach`의 원격 레인 갈림길: 원격 레인(`meta.host`)의 omp 세션 파일은 그 호스트 위에 있어 이 터미널의
// 로컬 핸드오버(`lane_attach`)가 로컬 세션을 찾지 못한다. 데몬에 손을 대기 전에 원격 레인을 가려내 안내와
// 바로 복사해 쓸 수 있는 수동 `ssh -t` 명령(원격 worktree cd + `--session-dir … --continue`)을 출력하고 끝낸다.
// 로컬 레인(`meta.host` 없음)은 읽지 못한 것으로 치고 기존 attach 경로를 그대로 돌게 한다.
import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { DispatchHostConfig } from "../config-dispatch-hosts";
import { remoteSessionDirForEpoch } from "../lanes/remote-lane-target";

/** A lane that runs on a `dispatchHosts` host, as `lanes attach` sees it from the ledger. */
interface RemoteLane {
	host: string;
	cwd: string | undefined;
	remoteWorktree: string | undefined;
	remoteSessionDir: string | undefined;
}

/** `meta` of the lane row `lane` names (`lanes.name`, else its origin key) from a read-only ledger, with its origin epoch (`/new` bumps it; the remote session dir follows it). */
function laneRowOf(
	homeDir: string,
	lane: string,
): { cwd: unknown; meta: unknown; epoch: number | undefined } | undefined {
	let row: unknown;
	let epoch: number | undefined;
	try {
		const db = new Database(join(homeDir, "jabbu.db"), { readonly: true, strict: true });
		try {
			row = db
				.query("SELECT cwd, meta, origin_key FROM lanes WHERE name = ? OR origin_key = ?")
				.get(lane, lane) as unknown;
			const originKey = (row as { origin_key?: unknown } | null)?.origin_key;
			const epochRow =
				typeof originKey === "string"
					? (db.query("SELECT epoch FROM origins WHERE origin_key = ?").get(originKey) as { epoch?: unknown } | null)
					: null;
			epoch = typeof epochRow?.epoch === "number" ? epochRow.epoch : undefined;
		} finally {
			db.close();
		}
	} catch {
		return undefined; // catch-ok: a missing or locked ledger falls through to the daemon attach path
	}
	if (row === undefined || row === null || typeof row !== "object") return undefined;
	const record = row as { cwd?: unknown; meta?: unknown };
	if (typeof record.meta !== "string") return undefined;
	try {
		return { cwd: record.cwd, meta: JSON.parse(record.meta), epoch };
	} catch {
		return undefined; // not JSON is not a remote lane
	}
}

/** The lane `lane` names, when it runs on a `dispatchHosts` host; `undefined` for a local or unknown lane. */
function remoteLaneOf(homeDir: string, lane: string): RemoteLane | undefined {
	const row = laneRowOf(homeDir, lane);
	const meta = row?.meta;
	if (row === undefined || typeof meta !== "object" || meta === null) return undefined;
	const fields = meta as Record<string, unknown>;
	const host = fields.host;
	if (typeof host !== "string" || host === "") return undefined;
	const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
	const sessionDir = text(fields.remoteSessionDir);
	return {
		host,
		cwd: text(row.cwd),
		remoteWorktree: text(fields.remoteWorktree),
		remoteSessionDir:
			sessionDir === undefined || row.epoch === undefined
				? sessionDir
				: remoteSessionDirForEpoch(sessionDir, row.epoch),
	};
}

/** One word as a single-quoted remote-shell word (`'` becomes `'\''`), so a pasted command reads one argument. */
const sq = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

/** A remote-shell word: plain while it carries no shell metacharacters, single-quoted otherwise. */
const word = (value: string): string => (/^[A-Za-z0-9_@%+=:,./~-]+$/.test(value) ? value : sq(value));

/**
 * The remote-lane side of `jabbu-pocket lanes attach`: prints the guidance and the manual `ssh -t` command of the
 * lane's host, and returns true. `false` means "not a remote lane" — the caller runs the local hand-over unchanged.
 * The lane itself is not touched: no `lane_attach` is sent, so a running remote lane keeps running.
 */
export function remoteLaneAttachGuidance(
	homeDir: string,
	lane: string,
	hosts: Record<string, DispatchHostConfig> | undefined,
	write: (line: string) => void,
): boolean {
	const remote = remoteLaneOf(homeDir, lane);
	if (remote === undefined) return false;
	const entry = hosts?.[remote.host];
	const cwd = remote.cwd ?? remote.remoteWorktree;
	if (remote.remoteSessionDir === undefined || cwd === undefined) {
		write(
			`lane ${lane}은(는) ${remote.host} 호스트의 원격 레인이지만 원격 세션 디렉터리가 기록되어 있지 않아` +
				` 수동 명령을 만들 수 없습니다. 이 터미널의 attach는 원격 세션을 넘겨받지 않습니다.`,
		);
		return true;
	}
	// The ssh target lives on the host entry, not the key: with the entry gone there is no target to print —
	// the key itself may be an alias or a display name, and guessing it could attach to the wrong host.
	if (entry === undefined) {
		write(
			`lane ${lane}은(는) ${remote.host} 호스트의 원격 레인이지만 호스트 설정이 dispatchHosts에서 사라져` +
				` 수동 명령을 만들 수 없습니다. ${remote.host}를 다시 등록한 뒤 다시 시도하세요.`,
		);
		return true;
	}
	const profile = entry.ompProfile;
	const steps = [
		`cd ${word(cwd)}`,
		...(profile === undefined ? [] : [`export OMP_PROFILE=${word(profile)}`]),
		`${word(entry.ompBin ?? "omp")} --session-dir ${word(remote.remoteSessionDir)} --continue`,
	];
	write(
		`lane ${lane}은(는) ${remote.host} 호스트에서 도는 원격 레인입니다: 세션 파일이 그 호스트에 있어` +
			` 이 터미널로 넘겨받을 수 없습니다.`,
	);
	write(`레인을 먼저 멈춘 뒤(레인 스레드에서 '멈춰') 다음 명령으로 그 호스트에서 세션을 이어 가세요:`);
	write("");
	write(`  ssh -t ${entry.ssh} ${sq(steps.join(" && "))}`);
	return true;
}
