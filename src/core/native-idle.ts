// 스톨·정지 뒤 "omp가 정말 놀고 있는가"를 네이티브 증거로만 판정한다: idle 스냅샷 읽기 두 번 사이에
// 네이티브 활동(목표·대화상자·도구 시작)이 끼면 첫 스냅샷은 낡은 것이므로 settled로 치지 않는다.
import type { OmpSessionDriver, OmpState } from "../omp/driver";

/** Why an idle snapshot was not accepted; `late_activity` = a goal/dialog/run arrived while it was being read. */
export type IdleFenceReason = "unreadable" | "not_settled" | "queued" | "late_activity";

export interface IdleProof {
	/** True only when two reads agree on the native activity version and the state is settled with nothing queued. */
	settled: boolean;
	reason?: IdleFenceReason;
	state?: OmpState;
}

/** A fresh idle proof: the version is sampled before each read, so a frame arriving mid-read moves the second sample. */
export async function proveIdle(driver: Pick<OmpSessionDriver, "state">): Promise<IdleProof> {
	let first: OmpState;
	try {
		first = await driver.state();
	} catch {
		return { settled: false, reason: "unreadable" };
	}
	let second: OmpState;
	try {
		second = await driver.state();
	} catch {
		return { settled: false, reason: "unreadable" };
	}
	if ((first.idleVersion ?? 0) !== (second.idleVersion ?? 0))
		return { settled: false, reason: "late_activity", state: second };
	if (!second.settled) return { settled: false, reason: "not_settled", state: second };
	if (second.queuedMessageCount > 0) return { settled: false, reason: "queued", state: second };
	return { settled: true, state: second };
}
