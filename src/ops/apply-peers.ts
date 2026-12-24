import type { ApplyOutcome, PeerApply } from "./apply";

const msg = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Applies every other install on the checkout in turn. One that throws before it has a receipt (an unreadable
 * config, say) is a failed result with the reason, and the ones after it still run.
 */
export async function applyPeers<Peer extends { unit: string }>(
	peers: readonly Peer[],
	applyOne: (peer: Peer) => Promise<ApplyOutcome>,
): Promise<PeerApply[]> {
	const results: PeerApply[] = [];
	for (const peer of peers) {
		try {
			const { exitCode, receipt } = await applyOne(peer);
			results.push({ unit: peer.unit, status: receipt.status, exitCode, receiptPath: receipt.receiptPath });
		} catch (error) {
			results.push({ unit: peer.unit, status: "failed", exitCode: 1, error: msg(error) });
		}
	}
	return results;
}
