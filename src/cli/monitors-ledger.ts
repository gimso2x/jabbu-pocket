import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { type MonitorLedger, openMonitorLedger } from "../monitors/ledger";
import {
	type ApplyResult,
	applyMonitors,
	type ExportResult,
	exportMonitors,
	type PortableContext,
} from "../monitors/portable";
import { PortableUsageError } from "../monitors/portable-files";

/** `monitors export` found no ledger file: an empty one would make the target directory mirror nothing. */
export class MonitorsLedgerMissingError extends Error {
	constructor(path: string) {
		super(`장부가 없습니다: ${path} — 모니터를 내보낼 장부(jabbu.db)가 없어 아무것도 바꾸지 않았습니다`);
		this.name = "MonitorsLedgerMissingError";
	}
}

/**
 * The ledger of one `monitors` CLI run. With no ledger file, a verb that cannot do anything without one (`list`·`show`·
 * `update`·`remove`·`test`, `apply --dry-run`) gets an empty in-memory ledger instead of creating the file: a
 * ledger holding only the monitor tables is what `gates` and `status` report as unreadable, and `deliveries list` fails on
 * it with `no such table`. The rule `tasks` already follows (`cli/tasks.ts`). `add`, and an `apply` that writes, create it.
 */
export function monitorsLedger(sub: string, homeDir: string, dryRun = false): MonitorLedger {
	const path = join(homeDir, "jabbu.db");
	if (sub === "export" && !existsSync(path)) throw new MonitorsLedgerMissingError(path);
	return existsSync(path) || sub === "add" || (sub === "apply" && !dryRun)
		? openMonitorLedger(path)
		: openMonitorLedger(":memory:");
}

/**
 * Runs `monitors apply`: when the ledger file does not exist yet, validates and dry-runs against an in-memory ledger
 * first so failed validation or an empty directory (`added + updated + removed === 0`) leaves no empty `jabbu.db`.
 */
export function applyPortableMonitors(
	dir: string,
	homeDir: string,
	ctx: PortableContext,
	options: { prune: boolean; dryRun: boolean },
): ApplyResult {
	const dbPath = join(homeDir, "jabbu.db");
	if (!existsSync(dbPath)) {
		const dryLedger = openMonitorLedger(":memory:");
		let dry: ApplyResult;
		try {
			dry = applyMonitors(dryLedger, dir, ctx, { prune: options.prune, dryRun: true });
		} finally {
			dryLedger.close();
		}
		if (options.dryRun || dry.added + dry.updated + dry.removed === 0) return dry;
	}
	const ledger = openMonitorLedger(dbPath);
	try {
		return applyMonitors(ledger, dir, ctx, options);
	} finally {
		ledger.close();
	}
}

/** Runs `monitors export`; a home with no ledger fails (`MonitorsLedgerMissingError`) before the target directory is touched and without creating `jabbu.db`. */
export function exportPortableMonitors(
	dir: string,
	homeDir: string,
	ctx: PortableContext,
	options: { withFiles: boolean },
): ExportResult {
	// Usage error first: a non-directory target is refused before the ledger check, and a missing ledger still never touches it.
	if (existsSync(dir) && !statSync(dir).isDirectory())
		throw new PortableUsageError(`--dir is not a directory: ${dir} (not a directory)`);
	const ledger = monitorsLedger("export", homeDir);
	try {
		return exportMonitors(ledger, dir, ctx, options);
	} finally {
		ledger.close();
	}
}
