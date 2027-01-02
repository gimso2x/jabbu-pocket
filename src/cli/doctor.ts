import { resolve } from "node:path";
import { runDoctor } from "../daemon/doctor";

/** This checkout (src/cli/doctor.ts → repo root): the daemon's code and any code rollback journal. */
const REPO_DIR = resolve(import.meta.dir, "..", "..");

/** `jabbu-pocket doctor`: runs doctor checks. */
export async function doctorCommand(
	homeDir: string,
	write: (line: string) => void,
	deps: { doctor?: typeof runDoctor } = {},
): Promise<number> {
	return (deps.doctor ?? runDoctor)(homeDir, write, REPO_DIR);
}
