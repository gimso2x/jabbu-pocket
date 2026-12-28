// 정산 뒤 불확실 행 정리: 저널 증명만으로 닫지 않고 omp가 실제로 놀고 있다는 네이티브 증거(idle 두 번 읽기)를
// 먼저 요구한다. 자식이 아직 뒤처리 중이면 이번 패스는 접고, 다음 `session_settled`나 재시작 복구가 다시 본다.
import type { OmpSessionDriver } from "../omp/driver";
import { trySettleReachedUncertainFromFile } from "./mailbox-boot-proof";
import type { MailboxDeps } from "./mailbox-types";
import { sessionToResume } from "./mailbox-types";
import { proveIdle } from "./native-idle";
import { tryCloseToolFreeFromFile } from "./tool-free-recovery";

/** Closes rows whose journal proof is terminal (or settles positively reached answers), only while no live child could still act on them. */
export async function sweepUncertainRows(
	deps: Pick<MailboxDeps, "store" | "log" | "originKey">,
	driver: OmpSessionDriver | undefined,
	model: string | undefined,
	onProviderLimit: (threadRef: string, reason: string, model: string | undefined) => void,
): Promise<void> {
	const uncertain = deps.store.listInbound({ originKey: deps.originKey, state: "uncertain" });
	if (uncertain.length === 0) return;
	const origin = deps.store.getOrigin(deps.originKey);
	const sessionFile = origin === undefined ? undefined : sessionToResume(origin);
	if (sessionFile === undefined) return;
	// No live child: nothing can act any more. A live one must prove it is idle (no run, goal, dialog or queued input).
	if (driver !== undefined) {
		const proof = await proveIdle(driver);
		if (!proof.settled) {
			deps.log.info("tool_free_sweep_fenced", { origin: deps.originKey, reason: proof.reason, rows: uncertain.length });
			return;
		}
	}
	const sending = deps.store.listInbound({ originKey: deps.originKey, state: "sending" });
	const holders = new Map<string, number>();
	for (const candidate of [...uncertain, ...sending]) {
		if (candidate.entryCursor === null || candidate.entryCursor === "") continue;
		holders.set(candidate.entryCursor, (holders.get(candidate.entryCursor) ?? 0) + 1);
	}
	for (const row of uncertain) {
		const proof = tryCloseToolFreeFromFile(deps.store, deps.log, row, sessionFile, "post_turn");
		if (proof?.failureKind === "provider_limit") onProviderLimit(row.threadRef, proof.reason, model);
		if (deps.store.getInbound(row.platformMessageId)?.state !== "uncertain") continue;
		const sharedCursor = row.entryCursor !== null && row.entryCursor !== "" && (holders.get(row.entryCursor) ?? 0) > 1;
		trySettleReachedUncertainFromFile(deps.store, deps.log, row, sessionFile, sharedCursor, "post_turn");
	}
}
