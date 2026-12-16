import type { ProcessRunner } from "../omp/process-runner-types";
import { parseSystemctlShow, parseUnixTimestamp } from "../ops/apply";
import { localIso } from "../time";
import { JOB_DETAIL_CHARS, JOB_NAME, JOB_TITLE_CHARS, type JobInfo, jobText } from "./snapshot-jobs";

/** Running `systemd-run --user --unit=jabbu-<name>` work is a job even without a progress file. */
const UNIT_JOB_PREFIXES = ["jabbu-"];
/** `jabbu-job-*` units only write a job file for another unit: listing them too would show that work twice. */
const UNIT_HELPER_PREFIX = "jabbu-job-";
const UNIT_TIMEOUT_MS = 5_000;
const UNIT_PROPERTIES = ["Id", "Description", "Transient", "ActiveState", "ActiveEnterTimestamp", "MainPID"];

/**
 * The user's running transient `jabbu-*.service` units (`systemd-run`), as `running` jobs named
 * without the prefix. A unit that a job file or an earlier unit already shows (same name or pid) or a helper unit is left
 * out. A host without `systemctl` has none; any other failure comes back as one `invalid` row so the files still show.
 */
export async function readUnitJobs(
	run: ProcessRunner,
	files: JobInfo[],
	now: number,
	timezone: string,
): Promise<JobInfo[]> {
	const result = await run(
		[
			"systemctl",
			"--user",
			"show",
			`--property=${UNIT_PROPERTIES.join(",")}`,
			"--timestamp=unix",
			...UNIT_JOB_PREFIXES.map((prefix) => `${prefix}*.service`),
		],
		{ timeoutMs: UNIT_TIMEOUT_MS },
	);
	if (result.code === null && !result.timedOut && result.stdout.startsWith("spawn failed")) return [];
	if (result.code !== 0 || result.timedOut) {
		const why = result.timedOut ? "timed out" : result.stderr?.trim() || result.stdout.trim() || `exit ${result.code}`;
		return [
			{
				name: "systemd",
				title: "systemd 유닛 목록",
				state: null,
				updatedAt: localIso(now, timezone),
				ageMs: 0,
				detail: jobText(`systemctl --user show 실패: ${why}`, JOB_DETAIL_CHARS) ?? "",
				health: "invalid",
			},
		];
	}
	const known = new Set(files.map((job) => job.name));
	const knownPids = new Set(files.flatMap((job) => (job.pid === undefined ? [] : [job.pid])));
	const jobs: JobInfo[] = [];
	for (const unit of parseSystemctlShow(result.stdout)) {
		const id = unit.get("Id") ?? "";
		if (unit.get("Transient") !== "yes" || unit.get("ActiveState") !== "active") continue;
		const prefix = UNIT_JOB_PREFIXES.find((candidate) => id.startsWith(candidate));
		if (prefix === undefined || id.startsWith(UNIT_HELPER_PREFIX) || !id.endsWith(".service")) continue;
		const name = id.slice(prefix.length, -".service".length);
		const pid = Number(unit.get("MainPID"));
		if (!JOB_NAME.test(name) || known.has(name) || knownPids.has(pid)) continue;
		known.add(name);
		const started = parseUnixTimestamp(unit.get("ActiveEnterTimestamp") ?? "");
		const description = unit.get("Description");
		jobs.push({
			name,
			// `systemd-run` without `--description` describes the unit by its command line (`/usr/bin/bash -c "…"`):
			// a script body is no title, so such a unit goes by its name.
			title: (description?.startsWith("/") ? undefined : jobText(description, JOB_TITLE_CHARS)) ?? name,
			state: "running",
			...(started === undefined ? {} : { startedAt: localIso(started, timezone) }),
			updatedAt: localIso(now, timezone),
			ageMs: 0,
			...(Number.isSafeInteger(pid) && pid > 0 ? { pid } : {}),
			detail: `systemd 유닛 ${id}`,
			health: "ok",
		});
	}
	return jobs;
}
