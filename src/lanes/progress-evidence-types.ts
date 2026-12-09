import type { LaneProgressEvidence } from "../store/lane-meta-deps";

/** What `verifyProgressEvidence` answers: the recorded evidence, or why the report is not evidence. */
export type ProgressEvidenceResult = { ok: true; value: LaneProgressEvidence } | { ok: false; reason: string };
