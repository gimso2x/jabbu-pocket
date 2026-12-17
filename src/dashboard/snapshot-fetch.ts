// Reply-shape helper of the dashboard snapshot build (moved out of snapshot.ts to keep it lean; snapshot-internal).

import type { StatusReport } from "../ops/status";

export function isStatusResponse(value: unknown): value is { ok: true; status: StatusReport } {
	return typeof value === "object" && value !== null && "ok" in value && value.ok === true && "status" in value;
}
