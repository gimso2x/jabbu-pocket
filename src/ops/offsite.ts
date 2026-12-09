import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { PRIVATE_DURABLE, writeFileAtomic } from "../atomic-write";
import { isOffsiteDir, OFFSITE_SSH } from "../config";
import { dispatchEnv, realProcessRunner } from "../dispatch/omp";
import type { ProcessRunner, RunProcessResult } from "../omp/process-runner-types";
import { BACKUP_FILE_PATTERN, DEFAULT_KEEP, readStamp, sha256File } from "./backup";
import { pruneRemoteRetention } from "./offsite-retention";

/** Success stamp next to `last-backup.ok`: `ts=… file=… sha256=… bundle=… bundle_sha256=… ssh=… dir=…`. */
export const OFFSITE_STAMP_FILE = "offsite.ok";
/** The ssh/scp options every remote step runs with: key auth only, so a missing key fails fast instead of prompting. */
const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15"];
/** Short remote commands (mkdir, ls, sha256sum of one file, mv, rm). */
const STEP_TIMEOUT_MS = 120_000;
/** One scp of the bundle (sessions grow; 512MB default cap). */
const COPY_TIMEOUT_MS = 20 * 60_000;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export type OffsiteErrorCode =
	| "not_configured"
	| "no_local_backup"
	| "ssh_failed"
	| "copy_failed"
	| "sha_mismatch"
	| "local_drift"
	| "stamp_failed";

export class OffsiteError extends Error {
	readonly code: OffsiteErrorCode;

	constructor(code: OffsiteErrorCode, detail: string) {
		super(`${code}: ${detail}`);
		this.name = "OffsiteError";
		this.code = code;
	}
}

export interface OffsiteTarget {
	ssh: string;
	remoteDir: string;
	keep?: number;
}

export interface OffsiteOptions {
	homeDir: string;
	target: OffsiteTarget;
	/** Process runner (tests inject a fake; the default is the bot's real runner with the credential-free env). */
	run?: ProcessRunner;
	/** Env of the ssh/scp children (default: this process's, minus Slack/bot credentials). */
	env?: Record<string, string>;
	now?: Date;
}

export interface OffsiteFileResult {
	name: string;
	sha256: string;
	/** `uploaded` this run, or `present` when the remote already held the same bytes. */
	status: "uploaded" | "present";
}

export interface OffsiteResult {
	files: OffsiteFileResult[];
	/** Remote file names removed by the retention pass. */
	removed: string[];
	/** The remote retention pass did not run or finish: why (absent when it ran cleanly). */
	retentionWarning?: string;
	stamp: string;
}

function newest(names: string[], pattern: RegExp): string | undefined {
	const matching = names.filter((name) => pattern.test(name));
	return matching.sort().at(-1);
}

/**
 * Copies the newest local db snapshot and its same-generation bundle to `<ssh>:<remoteDir>`. Each file goes to `<name>.part`, is hashed
 * on the remote with `sha256sum`, and is renamed to its final name only when that hash equals the local one, always
 * hashed fresh from the file — a stamp hash that disagrees means the local copy drifted and fails the run. The retention
 * pass then touches only names matching the strict daily patterns. The local `offsite.ok` stamp is written last and atomically, so it never claims a copy that was not verified — and its `ts=` dates the content the remote holds (the local stamp's `ts`, or the db file's mtime), not the copy run.
 * A no-op re-check therefore cannot keep `offsite_age` closed while the copy goes stale.
 * Throws `OffsiteError`; a failed run leaves the previous stamp untouched.
 */
export async function runOffsite(options: OffsiteOptions): Promise<OffsiteResult> {
	const { homeDir, target } = options;
	// Validated again here: this runs from the CLI with a config object, and these strings reach a remote shell.
	// Same predicate as config load: a `..` segment is refused, `a..b` is a plain name.
	if (!OFFSITE_SSH.test(target.ssh) || !isOffsiteDir(target.remoteDir)) {
		throw new OffsiteError("not_configured", "invalid ssh or remoteDir");
	}
	const keep = target.keep ?? DEFAULT_KEEP;
	const run = options.run ?? realProcessRunner;
	const env = options.env ?? dispatchEnv(process.env);
	const backupsDir = join(homeDir, "backups");

	let localNames: string[];
	try {
		localNames = readdirSync(backupsDir);
	} catch {
		throw new OffsiteError("no_local_backup", backupsDir);
	}
	const dbName = newest(localNames, BACKUP_FILE_PATTERN);
	if (dbName === undefined) throw new OffsiteError("no_local_backup", `no jabbu-*.db in ${backupsDir}`);
	const stamp = readStamp(backupsDir);
	// The bundle is the db's own generation: the same timestamp in its name, when that file is here. The stamp is
	// only a cross-check for the hashes, never the source of the pairing — a stamp naming another run's db, or a
	// missing stamp, must not pair this db with a stale bundle or drop its own.
	const dbTs = /^jabbu-(\d{8}-\d{6})\.db$/.exec(dbName)?.[1];
	const ownBundle = dbTs === undefined ? undefined : `jabbu-bundle-${dbTs}.tar.gz`;
	const bundleName = ownBundle !== undefined && localNames.includes(ownBundle) ? ownBundle : undefined;

	const items = [{ name: dbName, sha256: stamp?.file === dbName ? stamp.sha256 : undefined }];
	if (bundleName !== undefined)
		items.push({ name: bundleName, sha256: stamp?.bundle === bundleName ? stamp.bundleSha256 : undefined });
	// Always hash the file itself: a stamp hash that disagrees means the local copy drifted after the backup
	// (bit rot, an operator edit), and neither shipping the drifted bytes nor calling them `present` is honest.
	const files = items.map((item) => ({ name: item.name, sha256: sha256File(join(backupsDir, item.name)) }));
	for (const [i, item] of items.entries())
		if (item.sha256 !== undefined && SHA256_HEX.test(item.sha256) && item.sha256 !== files[i]?.sha256)
			throw new OffsiteError("local_drift", `${item.name} stamp=${item.sha256} local=${files[i]?.sha256}`);

	// `~/x` stays unquoted so the remote shell expands it (the charset is safe); scp has no tilde, so its path is
	// the same place relative to the login directory.
	// Repeated slashes collapse first (isOffsiteDir judged the collapsed path), so `~//x` stays relative for scp.
	const dir = target.remoteDir.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
	const remote = (command: string, timeoutMs = STEP_TIMEOUT_MS) =>
		run(["ssh", ...SSH_OPTIONS, "--", target.ssh, command], { env, timeoutMs });
	const fail = (code: OffsiteErrorCode, what: string, result: RunProcessResult) =>
		new OffsiteError(code, describeResult(result, what));
	/** One line for a failed remote step: what, timed-out or exit code, and the remote's own words. */
	const describeResult = (result: RunProcessResult, what: string): string =>
		// ssh/scp write their own connection errors to stderr; stdout carries only the remote command's output.
		`${what} ${result.timedOut ? "timed out" : `exit=${result.code}`} ${(result.stderr?.trim() || result.stdout.trim()).slice(0, 200)}`.trim();
	/** sha256 of a remote file; `undefined` when it does not exist. */
	const remoteSha = async (path: string): Promise<string | undefined> => {
		const result = await remote(`sha256sum -- ${path}`);
		if (result.timedOut) throw fail("ssh_failed", "sha256sum", result);
		if (result.code !== 0) return undefined;
		const sha = result.stdout.trim().split(/\s+/)[0] ?? "";
		return SHA256_HEX.test(sha) ? sha : undefined;
	};

	const made = await remote(`mkdir -p -m 700 ${dir}`);
	if (made.code !== 0) throw fail("ssh_failed", "mkdir", made);

	const results: OffsiteFileResult[] = [];
	for (const file of files) {
		const final = `${dir}/${file.name}`;
		if ((await remoteSha(final)) === file.sha256) {
			results.push({ ...file, status: "present" });
			continue;
		}
		const part = `${final}.part`;
		const failPart = async (error: OffsiteError): Promise<never> => {
			await remote(`rm -f -- ${part}`);
			throw error;
		};
		const copy = await run(
			[
				"scp",
				"-B",
				"-p",
				"-q",
				...SSH_OPTIONS,
				"--",
				join(backupsDir, file.name),
				`${target.ssh}:${dir.replace(/^~\//, "")}/${file.name}.part`,
			],
			{ env, timeoutMs: COPY_TIMEOUT_MS },
		);
		if (copy.code !== 0) await failPart(fail("copy_failed", `scp ${file.name}`, copy));
		const got = await remoteSha(part);
		if (got !== file.sha256)
			await failPart(
				new OffsiteError("sha_mismatch", `${file.name} local=${file.sha256} remote=${got ?? "unreadable"}`),
			);
		const moved = await remote(`mv -f -- ${part} ${final}`);
		if (moved.code !== 0) await failPart(fail("ssh_failed", `rename ${file.name}`, moved));
		results.push({ ...file, status: "uploaded" });
	}

	// Retention: only strict daily names, `keep` days per kind (all of the uploaded files' day, the latest of each
	// other day), never the files this run just verified - the same rule as the local prune.
	const { removed, retentionWarning } = await pruneRemoteRetention({
		remote,
		dir,
		keep,
		guarded: files.map((file) => file.name),
		describe: describeResult,
	});

	const [db, bundle] = results;
	// The stamp dates the content the remote holds, not the copy run: a no-op re-check (`present`) must not refresh `offsite_age` while the offsite copy goes stale.
	// The local stamp's `ts` is the content's age when it names the copied db; otherwise the db file's mtime is. `options.now` is only the last-resort fallback.
	let contentTs: Date | undefined;
	if (stamp !== undefined && stamp.file === db?.name) contentTs = stamp.ts;
	else if (db !== undefined) contentTs = statSync(join(backupsDir, db.name), { throwIfNoEntry: false })?.mtime;
	let stampPath: string;
	try {
		stampPath = writeFileAtomic(
			join(backupsDir, OFFSITE_STAMP_FILE),
			`ts=${(contentTs ?? options.now ?? new Date()).toISOString()} file=${db?.name} sha256=${db?.sha256}${
				bundle === undefined ? "" : ` bundle=${bundle.name} bundle_sha256=${bundle.sha256}`
			} ssh=${target.ssh} dir=${target.remoteDir}\n`,
			PRIVATE_DURABLE,
		);
	} catch (error) {
		throw new OffsiteError("stamp_failed", error instanceof Error ? error.message : String(error));
	}
	return { files: results, removed, retentionWarning, stamp: stampPath };
}
