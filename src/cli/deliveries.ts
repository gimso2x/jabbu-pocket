import { attempt, errorMessage } from "../attempt";
import { command, fail, out, usageError, verbOf } from "./command";
import { openDeliveriesLedgerFor } from "./deliveries-ledger";
import { heldLine } from "./deliveries-list";
import { DELIVERIES_USAGE } from "./usage";

const DONE = { list: "", ack: "acked", resend: "resent" } as const;
const VERBS = { list: "list", ack: "ack", resend: "resend" } as const;

/** `jabbu-pocket deliveries list|ack <id>|resend <id>`: the owner's way out of a held (`failed_ambiguous`) delivery. */
export const deliveriesCommand = command((args: string[], homeDir: string) => {
	const verb = verbOf<keyof typeof VERBS>("deliveries", VERBS, args[0], DELIVERIES_USAGE);
	if (args.length > (verb === "list" ? 1 : 2))
		usageError("usage: jabbu-pocket deliveries <list|ack|resend> (too many arguments)", DELIVERIES_USAGE);
	if (verb !== "list" && !/^\d+$/.test(args[1] ?? ""))
		usageError(`deliveries ${verb}: needs a delivery id`, DELIVERIES_USAGE);
	const failed = (error: unknown): never => fail(`deliveries ${verb}: ${errorMessage(error)}`);
	// The open runs the first query, so a corrupt jabbu.db throws here and gets the clean line, not a raw SQLiteError.
	const ledger = attempt(() => openDeliveriesLedgerFor(homeDir), failed);
	if (ledger === undefined) return 1;
	try {
		if (verb === "list") out(ledger.listAmbiguous().map(heldLine).join("\n") || "no ambiguous deliveries");
		else out(`${DONE[verb]} ${ledger.resolveAmbiguous(Number(args[1]), verb).deliveryId}`);
		return 0;
	} catch (error) {
		return failed(error);
	} finally {
		ledger.close();
	}
});
