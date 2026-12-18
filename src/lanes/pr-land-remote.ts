import { join } from "node:path";
import type { LaneLandMode } from "./pr-land-steps";

/** `<recordsRepo>/release/denylist.txt` — the leak-check denylist, as `LaneLandMode.denylistFile` carries it. */
export const denylistOf = (recordsRepo: string | undefined): Pick<LaneLandMode, "denylistFile"> =>
	recordsRepo === undefined ? {} : { denylistFile: join(recordsRepo, "release", "denylist.txt") };
