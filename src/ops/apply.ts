import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { PRIVATE_DURABLE, writeFileAtomic } from "../atomic-write";
import { type CodeRollbackMode, defaultHomeDir } from "../config";
import { parseChatOrigin } from "../core/origin-key";
import { killTree, readPipeText } from "../core/terminate-tree";
import { type CrashPoint, crashHook } from "../crash";
import { IpcNoResponse } from "../ipc-errors";
import { currentBootId } from "../lock";
import { type BackupResult, backupStamp } from "./backup";
import type { DrainWaitResult } from "./drain-types";
import type { SweepHeartbeat } from "./heartbeat";
import { RESTART_CUT_FILE } from "./recovery-restart-cut";

/** The backup step made `file` but could not use it; apply records the file in the receipt before failing. */
export class BackupUnusableError extends Error {
	constructor(
		readonly file: string,
		message: string,
	) {
		super(message);
		this.name = "BackupUnusableError";
	}
}

import { APPLY_LOCK_FILE, type ApplyLockInfo, errorCode, releaseApplyLock } from "./apply-lock";
import { acquireApplyLock, type LockWaitResult } from "./apply-lock-wait";
import { sendApplyReport } from "./apply-report";
import type { RollbackDbResult } from "./apply-rollback-db";
import { shellPathArg } from "./apply-shell-arg";
import { waitTransports } from "./apply-wait";
import { type EnsureDepsResult, ensureDeps } from "./deps";
import type { Gate } from "./gates";
import { restoreLastGoodDetail } from "./last-good";
import type { Runner, RunOptions, RunResult } from "./run-types";
import { UnitHomeUnreadableError, unitJabbuHomeLenient } from "./unit-home";
import { UNITS_WARN } from "./units-render";
import { noUserSessionHint } from "./user-session";

/** How long the restarted daemon gets to answer IPC `status` from a fresh start. */
export const READY_TIMEOUT_MS = 120_000;
const READY_POLL_MS = 1_000;
export const DEFAULT_DRAIN_TIMEOUT_MIN = 60;
/** `apply --cut-after` default: a drain still busy after this many minutes restarts anyway (the cut turns resume). */
export const DEFAULT_DRAIN_CUT_MIN = 15;
export const SYSTEMD_UNIT = "jabbu";

/** The apply report goes to a Discord DM or channel origin (`discord/ch/<id>`, `discord/dm/<id>`), never a thread
 * origin. */
export const isReportOrigin = (originKey: string): boolean => {
	const ref = parseChatOrigin(originKey);
	return ref?.platform === "discord" && ref.threadId === undefined;
};
/** `--report-thread` of a report origin: a Discord message id (snowflake) — as `inject` checks. */
export const reportThreadPattern = (): RegExp => /^\d{17,20}$/;
/** The config copies `apply` itself makes (`config.json.bak-<stamp>-apply`); hand-made bak names never match. */
const APPLY_CONFIG_COPY = /^config\.json\.bak-\d{8}-\d{6}-apply$/;
const KEEP_APPLY_CONFIG_COPIES = 10;

/** Limits of the commands apply runs: a hung `systemctl` or `git` must not keep the apply (and its lock) forever. */
export const SYSTEMCTL_TIMEOUT_MS = 120_000;
export const GIT_TIMEOUT_MS = 60_000;
export const GIT_PUSH_TIMEOUT_MS = 120_000;
const KILL_GRACE_MS = 5_000;

export interface ApplyOptions {
	timeoutMin: number;
	/**
	 * Drain cut limit (min): still busy by then, the daemon records its running turns (`drain_cut`) and the restart
	 * goes ahead. Absent or 0: no cut, the drain waits `timeoutMin` and a timeout cancels it.
	 */
	cutAfterMin?: number;
	/** Receipt/unit stamp; `--detach` fixes it up front so the receipt path can be announced. Default: start time. */
	stamp?: string;
	/** The change was merged at this instant; a daemon started after it already runs the new code. */
	mergedAt?: Date;
	reportOrigin?: string;
	reportThread?: string;
	/** `--report-plain` (`!restart`): the result line is posted by the daemon (`notify`) and a failed apply never opens a `[자동 후속]` model turn (`inject`; I27/D19). */
	reportPlain?: boolean;
	/**
	 * Why this apply never reverts code after a failed config rollback (`--no-code-rollback`, or a peer install: the
	 * first home's apply owns the shared checkout). Absent: the code rollback is on.
	 */
	codeRollbackOff?: string;
	/** How the code goes back (config `apply.codeRollback`, which the CLI always passes; its default is `detach`); absent: `push`. */
	codeRollback?: CodeRollbackMode;
	/** `--clear-rollback`: the detach journal is removed first, then the ordinary checks run. */
	clearRollback?: boolean;
	/** `--allow-detached`: a detached HEAD picked by hand is applied as is (no journal); head.last-good stays as it was. */
	allowDetached?: boolean;
	/**
	 * This apply runs as a peer of another home's apply, which holds that home's lock all along. A live holder of this
	 * home's lock is then not waited for: it is an apply of this checkout that applies this home itself and runs its
	 * own peers, so waiting could close a cycle (apply A waits for B's home while B's peer step waits for A's, 11-25).
	 */
	peerOf?: string;
}

/** Everything `runApply` touches outside the home directory; tests replace the external effects with fakes. */
export interface ApplyDeps {
	homeDir: string;
	/** systemd user unit running the daemon of `homeDir` (`jabbu`, `jabbu-<instance>`). */
	unit: string;
	/** Checkout holding `src/main.ts`; the daemon loads its code from here. */
	repoDir: string;
	/**
	 * Applies the same code to the other installs running from this checkout, after this one is up. `afterCodeRollback`:
	 * the checkout was just reverted, so every peer restarts onto it (no `--merged-at` shortcut).
	 */
	peers?: (afterCodeRollback?: boolean) => Promise<PeerApply[]>;
	/** PATH (with ~/.local/bin and ~/.bun/bin prepended) for every child process and for finding bun. */
	pathEnv: string;
	now: () => number;
	sleep: (ms: number) => Promise<void>;
	run: Runner;
	/**
	 * Called right before each `systemctl restart` of this home's daemon: from then on its drain belongs to a process
	 * being replaced, so a signal to the apply no longer cancels it (`DrainSignalGuard`).
	 */
	onRestart?: () => void;
	callDaemon: (request: unknown, timeoutMs: number) => Promise<unknown>;
	/** `cutAfterMin` is passed only when the apply cuts (see `ApplyOptions.cutAfterMin`). */
	drain: (timeoutMin: number, cutAfterMin?: number) => Promise<DrainWaitResult>;
	backup: () => BackupResult;
	/**
	 * Re-opens the backup snapshot with the code the checkout holds now, before a restart onto a HEAD that moved
	 * after preflight (a fresh process: this one loaded its modules before the merge). A throw refuses the restart.
	 * Absent: no re-validation (tests that stub deps).
	 */
	revalidateBackup?: (backupFile: string) => Promise<void>;
	/**
	 * Restores the pre-apply snapshot (`runRestore` path) while no daemon runs; the code rollback calls it when
	 * the ledger is newer than the rolled-back code's schema. Absent: the rollback names the restore command.
	 */
	restoreBackup?: (backupFile: string) => Promise<RollbackDbResult>;
	gates: () => Gate[];
	doctor: () => Promise<{ code: number; lines: string[] }>;
	/**
	 * `jabbu-pocket omp sync` of the bot profile (config `ompProfile`), run before the drain; absent without a profile. A
	 * failure (thrown) ends the apply with nothing drained or restarted.
	 */
	ompSync?: () => { changed: number };
	/** `startedAt` (ms) of the process holding `jabbu.lock`; undefined when there is no readable lock. */
	lockStartedAt: () => number | undefined;
	/** `<home>/sweep-heartbeat` as the daemon last wrote it; undefined when absent or unreadable. */
	heartbeat: () => SweepHeartbeat | undefined;
	/** This process; recorded in `<home>/apply.lock`. */
	pid: number;
	/**
	 * Whether the process holding `<home>/apply.lock` still runs; a dead holder's lock is taken over, and so is one
	 * whose recorded boot id is not this boot's.
	 */
	isAlive: (pid: number) => boolean;
	/** Start time of a process (ms), for the apply lock's recorded start check; absent: the real `/proc` read. */
	processStartedAt?: (pid: number) => number | undefined;
	isExecutable: (path: string) => boolean;
	log: (line: string) => void;
	/**
	 * Test-only crash points between steps (default: `crashHook()` over the environment, inert unless
	 * `JABBU_TEST_HOOKS=1`): a test proves that a re-run after a death anywhere finishes or cleanly reverts.
	 */
	crash?: (point: CrashPoint) => void;
}

export interface PeerApply {
	unit: string;
	status: ApplyStatus;
	exitCode: 0 | 1 | 3;
	/** Absent when the install's apply threw before it had one; `error` then says why. */
	receiptPath?: string;
	error?: string;
}

interface DaemonUnit {
	unit: string;
	homeDir: string;
}

/**
 * Active user units running `<repoDir>/src/main.ts daemon`, with the home each uses (`Environment=JABBU_HOME=`, else
 * `defaultHome`). Second installs (`units render --instance`) share the checkout.
 */
export async function findDaemonUnits(
	run: Runner,
	pathEnv: string,
	repoDir: string,
	defaultHome: string,
): Promise<DaemonUnit[]> {
	try {
		const units = await findCheckoutUnits(run, pathEnv, repoDir, defaultHome, "daemon");
		return units.map(({ unit, homeDir }) => ({ unit, homeDir }));
	} catch (error) {
		if (error instanceof UnitHomeUnreadableError) throw error; // an unreadable unit home stops the apply
		return []; // no user bus or systemctl failed: no peers to apply to
	}
}

/**
 * Active `jabbu*` user units whose ExecStart runs `<repoDir>/src/main.ts <command>`, with their home and when they
 * last became active (ms; undefined when systemd does not say).
 */
async function findCheckoutUnits(
	run: Runner,
	pathEnv: string,
	repoDir: string,
	defaultHome: string,
	command: "daemon" | "dashboard",
): Promise<Array<DaemonUnit & { activeSince: number | undefined }>> {
	const env = { PATH: pathEnv };
	const listed = await run(
		["systemctl", "--user", "list-units", "--type=service", "--state=active", "--no-legend", "--plain", "jabbu*"],
		{ env, timeoutMs: SYSTEMCTL_TIMEOUT_MS },
	);
	if (listed.code !== 0) throw new Error(`systemctl list-units rc=${listed.code}: ${listed.stderr.trim()}`);
	const names = listed.stdout.split("\n").flatMap((line) => line.trim().split(/\s+/, 1));
	const units = names.filter((name) => name.endsWith(".service"));
	if (units.length === 0) return [];
	const shown = await run(
		[
			"systemctl",
			"--user",
			"show",
			"-p",
			"Id",
			"-p",
			"Environment",
			"-p",
			"ExecStart",
			"-p",
			"ActiveEnterTimestamp",
			"--timestamp=unix",
			...units,
		],
		{ env, timeoutMs: SYSTEMCTL_TIMEOUT_MS },
	);
	if (shown.code !== 0) throw new Error(`systemctl show rc=${shown.code}: ${shown.stderr.trim()}`);
	const argv = `${join(repoDir, "src", "main.ts")} ${command} `;
	const found: Array<DaemonUnit & { activeSince: number | undefined }> = [];
	const unreadable: string[] = [];
	for (const props of parseSystemctlShow(shown.stdout)) {
		const id = props.get("Id");
		if (id === undefined || !(props.get("ExecStart") ?? "").includes(argv)) continue;
		const unit = id.replace(/\.service$/, "");
		const homeDir = unitJabbuHomeLenient(unit, props.get("Environment") ?? "", unreadable, defaultHome);
		if (homeDir === undefined) continue;
		found.push({
			unit,
			homeDir,
			activeSince: parseUnixTimestamp(props.get("ActiveEnterTimestamp") ?? ""),
		});
	}
	if (unreadable.length > 0) throw new UnitHomeUnreadableError(unreadable[0] ?? "", found, unreadable);
	return found;
}

interface StepRecord {
	name: string;
	ok: boolean;
	detail: string;
	ms: number;
}

type ApplyStatus = "ok" | "already_applied" | "failed" | "skipped";

export interface ApplyReceipt {
	stamp: string;
	startedAt: string;
	finishedAt: string;
	status: ApplyStatus;
	exitCode: 0 | 1 | 3;
	repoDir: string;
	/** The commit the restarted daemon loads: read again right before the restart, since a merge can land during drain. When it moved, the snapshot is re-validated against the new checkout before restarting onto it. */
	head: string | undefined;
	/** HEAD at preflight, set only when HEAD moved between preflight and the restart. */
	headAtPreflight?: string;
	/** `<home>/head.last-good` at preflight: the commit the last verified apply loaded. */
	lastGoodHead: string | undefined;
	/** The code a revert goes back to: `lastGoodHead` when recorded, else where HEAD pointed before the latest
	 * checkout/merge move (reflog `HEAD@{1}`). */
	previousHead: string | undefined;
	revertCommand: string | undefined;
	/** The code rollback mode this apply ran with. */
	codeRollback: CodeRollbackMode;
	configBackup: string | undefined;
	backupFile: string | undefined;
	steps: StepRecord[];
	/** `unknown`: gates that could not be judged (absent when all could). */
	gates: { open: number; total: number; opened: string[]; unknown?: string[] } | undefined;
	/** `units`: installed systemd units that differ from packaging/ (doctor `warn units` lines); set only when some do. */
	doctor: { code: number; failed: string[]; units?: string[] } | undefined;
	report: { origin: string; thread: string | undefined; ok: boolean; detail: string } | undefined;
	receiptPath: string;
	receiptWriteFailed?: string; // the receipt file could not be written; the outcome still stands
}

export interface ApplyOutcome {
	exitCode: 0 | 1 | 3;
	receipt: ApplyReceipt;
}

type StepResult = { ok: boolean; detail: string };

export function receiptPathFor(homeDir: string, stamp: string): string {
	return join(homeDir, "logs", `apply-${stamp}.json`);
}

/** PATH directories a systemd user unit lacks; `~/.local/bin` and `~/.bun/bin` come first. */
export function applyPathEnv(env: Record<string, string | undefined>): string {
	const home = env.HOME ?? homedir();
	const inherited = env.PATH ? env.PATH.split(delimiter) : [];
	return [join(home, ".local", "bin"), join(home, ".bun", "bin"), ...inherited].join(delimiter);
}

/** First executable `bun` along the prepended PATH. */
export function findBun(pathEnv: string, isExecutable: (path: string) => boolean): string | undefined {
	const found = pathEnv.split(delimiter).find((dir) => dir !== "" && isExecutable(join(dir, "bun")));
	return found === undefined ? undefined : join(found, "bun");
}

/** Restores the tree of `prev` as a new commit; unlike `git revert A..B` it works across merge commits. The 2-way
 * `read-tree -m -u HEAD prev` only touches paths that differ between the two, so unrelated local edits and untracked
 * files survive (and a conflicting local edit makes it refuse instead of overwriting). */
export function revertCommandFor(repoDir: string, prev: string): string {
	const dir = shellPathArg(repoDir);
	// Staged changes would ride along in the revert commit (its tree would no longer be prev's): refuse instead.
	return `git -C ${dir} diff --cached --quiet && git -C ${dir} read-tree -m -u HEAD ${prev} && git -C ${dir} commit -m "revert: restore tree of ${prev}"`;
}

const LAST_GOOD_SUFFIX = ".last-good";

/** Text of `<home>/config.json`, or undefined when it cannot be read (or is no regular file: a FIFO would block). */
export function readConfigText(homeDir: string): string | undefined {
	try {
		const path = join(homeDir, "config.json");
		if (!statSync(path).isFile()) return undefined;
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

/**
 * Records `<home>/config.json` as the rollback target (`config.json.last-good`, atomic 0600). Called by the daemon once
 * it runs on that config (boot ready, successful reload) and by `apply`; failure is reported, never thrown. With
 * `content` it records exactly that text (what the caller validated), never a file edited since.
 */
export function recordLastGoodConfig(
	homeDir: string,
	warn: (error: string) => void = () => {},
	content?: string,
): boolean {
	const configPath = join(homeDir, "config.json");
	const target = `${configPath}${LAST_GOOD_SUFFIX}`;
	try {
		if (content === undefined && !existsSync(configPath)) return false;
		writeFileAtomic(target, content ?? readFileSync(configPath), PRIVATE_DURABLE);
		return true;
	} catch (error) {
		warn(msg(error));
		return false;
	}
}

const msg = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * `<git dir>/jabbu-code-rollback.json`: written by a `detach` code rollback before it checks out head.last-good. It
 * belongs to the checkout, so every home on it sees it: while it exists, apply runs only on that detached commit
 * (the peers too) or on a main that moved past the commit that broke the daemon (which removes it).
 */
export const CODE_ROLLBACK_JOURNAL = "jabbu-code-rollback.json";

export interface CodeRollbackJournal {
	/** The commit checked out detached (head.last-good). */
	lastGood: string;
	/** HEAD (main) when the daemon failed to start: the commit that broke it. */
	head: string;
	stamp: string;
	home: string;
}

/** The journal in `gitDir`; undefined when there is none. Throws when it exists but is not a complete journal. */
export function readCodeRollbackJournal(gitDir: string): CodeRollbackJournal | undefined {
	let text: string;
	const path = join(gitDir, CODE_ROLLBACK_JOURNAL);
	try {
		// A FIFO or device in the journal's place would block the read for good.
		if (!statSync(path).isFile()) throw new Error("not a regular file");
		text = readFileSync(path, "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
	const parsed: unknown = JSON.parse(text);
	if (typeof parsed !== "object" || parsed === null) throw new Error("not a JSON object");
	const fields = parsed as Record<string, unknown>;
	for (const key of ["lastGood", "head", "stamp", "home"] as const)
		if (typeof fields[key] !== "string" || fields[key] === "") throw new Error(`no ${key}`);
	return parsed as CodeRollbackJournal;
}

/** `<home>/head.last-good`: the commit the last apply that passed every check loaded (the code rollback target). */
const HEAD_LAST_GOOD_FILE = "head.last-good";
/** Gates that, open after the restart, keep the loaded commit from becoming `head.last-good`. */
const LAST_GOOD_BLOCKING_GATES: readonly string[] = ["omp_runtime", "turns_failing"];

/** The commit in `<home>/head.last-good`; undefined when absent or not a full commit id. */
function readHeadLastGood(homeDir: string): string | undefined {
	try {
		const text = readFileSync(join(homeDir, HEAD_LAST_GOOD_FILE), "utf8").trim();
		return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(text) ? text : undefined;
	} catch {
		return undefined;
	}
}

/**
 * `<home>/autoland.hold`: written by an apply that reverted the code, so the commit that broke the daemon is not merged
 * again unasked. Auto-merge of lanes skips while it exists; the owner's own 머지 does not; the next apply
 * that ends ok removes it.
 */
const AUTOLAND_HOLD_FILE = "autoland.hold";

/** Why auto-merge is held (`<reason> (<at>)`); undefined when there is no hold file. */
export function readAutoLandHold(homeDir: string): string | undefined {
	let text: string;
	try {
		text = readFileSync(join(homeDir, AUTOLAND_HOLD_FILE), "utf8");
	} catch (error) {
		return errorCode(error) === "ENOENT" ? undefined : `${AUTOLAND_HOLD_FILE} unreadable: ${msg(error)}`;
	}
	try {
		const parsed: unknown = JSON.parse(text);
		if (typeof parsed === "object" && parsed !== null && "reason" in parsed && typeof parsed.reason === "string") {
			const at = "at" in parsed && typeof parsed.at === "string" ? ` (${parsed.at})` : "";
			return `${parsed.reason}${at}`;
		}
	} catch {
		// a hand-written or broken hold still holds
	}
	return text.trim() || AUTOLAND_HOLD_FILE;
}

/** `systemctl show` of several units: one `Key=Value` map per blank-line separated block. */
export function parseSystemctlShow(stdout: string): Array<Map<string, string>> {
	return stdout.split(/\n\s*\n/).map((block) => {
		const props = new Map<string, string>();
		for (const line of block.split("\n")) {
			const eq = line.indexOf("=");
			if (eq > 0) props.set(line.slice(0, eq), line.slice(eq + 1));
		}
		return props;
	});
}

/** Parses `systemctl show --timestamp=unix` output (`@<seconds>`) into ms; undefined for empty/unknown. */
export function parseUnixTimestamp(text: string): number | undefined {
	const m = /^@(\d+)$/.exec(text.trim());
	return m ? Number(m[1]) * 1000 : undefined;
}

/** Why the receipt of the apply waited on does not cover this one; undefined when it does (finished ok, same HEAD). */
function priorReceiptGap(path: string, head: string | undefined): string | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		return `receipt unreadable: ${msg(error)}`;
	}
	if (typeof parsed !== "object" || parsed === null) return "receipt malformed";
	const prior = parsed as Partial<ApplyReceipt>;
	if (prior.status !== "ok" && prior.status !== "already_applied") return `status=${String(prior.status)}`;
	if (head === undefined || prior.head !== head) return `head ${String(prior.head)} is not HEAD ${head ?? "(unknown)"}`;
	if (typeof prior.finishedAt !== "string" || prior.finishedAt === "") return "receipt not finished";
	return undefined;
}

/** What apply's preflight reads off the checkout: branch, HEAD against main, the code rollback journal, `src` changes. */
interface CheckoutCheck {
	/** Why an apply SKIPs here; empty when the checkout may be applied. */
	skipReasons: string[];
	/** Informational preflight notes (`--clear-rollback` removing the journal). */
	notes: string[];
	head: string | undefined;
	/** `<git dir>/jabbu-code-rollback.json`; "" when the git dir is unknown. */
	journalPath: string;
	/** A journal while HEAD is a main past the commit that broke the daemon: the apply that comes up removes it. */
	journalOnMain: boolean;
	/**
	 * Passes on a detached HEAD (the journal's commit, or `--allow-detached`): not main, so no head.last-good is
	 * recorded and neither the hold nor the journal is removed.
	 */
	detached: boolean;
	/** How a passing non-plain checkout is described in the preflight detail; "" for a plain main. */
	checkout: string;
}

/**
 * The checkout half of apply's preflight, shared with `!restart` (which refuses up front rather than launch an apply
 * that would SKIP). `clearRollback` removes the journal first, so only an apply passes it.
 */
export async function checkCheckout(
	git: (...args: string[]) => Promise<RunResult>,
	options: Pick<ApplyOptions, "clearRollback" | "allowDetached">,
): Promise<CheckoutCheck> {
	const result: CheckoutCheck = {
		skipReasons: [],
		notes: [],
		head: undefined,
		journalPath: "",
		journalOnMain: false,
		detached: false,
		checkout: "",
	};
	const { skipReasons } = result;
	const branch = (await git("branch", "--show-current")).stdout.trim();
	const head = await git("rev-parse", "HEAD");
	const main = await git("rev-parse", "main");
	result.head = head.code === 0 ? head.stdout.trim() : undefined;
	const current = result.head;
	const onMain = branch === "main" && head.code === 0 && main.code === 0 && current === main.stdout.trim();
	let journal: CodeRollbackJournal | undefined;
	const gitDir = await git("rev-parse", "--absolute-git-dir");
	if (gitDir.code !== 0) {
		skipReasons.push(`git rev-parse --absolute-git-dir rc=${gitDir.code}: ${gitDir.stderr.trim()}`);
	} else {
		const journalPath = join(gitDir.stdout.trim(), CODE_ROLLBACK_JOURNAL);
		result.journalPath = journalPath;
		if (options.clearRollback === true && existsSync(journalPath)) {
			rmSync(journalPath, { force: true });
			result.notes.push(`${journalPath} cleared (--clear-rollback)`);
		}
		try {
			journal = readCodeRollbackJournal(gitDir.stdout.trim());
		} catch (error) {
			skipReasons.push(`${journalPath} unreadable (${msg(error)}); remove it with apply --clear-rollback`);
		}
	}
	if (journal !== undefined) {
		const short = (sha: string | undefined): string => sha?.slice(0, 7) ?? "(unknown)";
		if (branch === "" && current === journal.lastGood) {
			result.detached = true;
			result.checkout = `detached@${current} (code rollback of apply ${journal.stamp}, cause ${short(journal.head)})`;
		} else if (onMain && current === journal.head) {
			skipReasons.push(
				`원인 커밋 ${short(journal.head)}가 아직 HEAD — 고친 커밋을 받은 뒤 apply, 환경만 고쳤으면 \`apply --clear-rollback\``,
			);
		} else if (onMain) {
			result.journalOnMain = true;
			result.checkout = `main@${current} past the cause ${short(journal.head)} of code rollback ${journal.stamp}`;
		} else {
			skipReasons.push(
				`${result.journalPath}: HEAD ${short(current)} (branch "${branch || "(detached)"}") is neither the rolled-back ${short(journal.lastGood)} nor main past the cause ${short(journal.head)}; check the checkout, then apply --clear-rollback`,
			);
		}
	} else if (branch === "" && options.allowDetached === true && current !== undefined) {
		result.detached = true;
		result.checkout = `detached@${current} (--allow-detached)`;
	} else if (branch !== "main") skipReasons.push(`checkout is on branch "${branch || "(detached)"}", not main`);
	else if (!onMain) skipReasons.push("HEAD differs from main");
	// The deps hash covers package.json + bun.lock too; split without trimming (it eats the first line's `XY ` prefix).
	const dirty = await git("status", "--porcelain", "--", "src", "package.json", "bun.lock");
	const paths = dirty.stdout.split("\n").flatMap((line) => (line.trim() === "" ? [] : [line.slice(3)]));
	const srcFiles = paths.filter((path) => path.startsWith("src/")).length;
	const depFiles = paths.filter((path) => !path.startsWith("src/"));
	if (dirty.code !== 0) skipReasons.push(`git status failed: ${dirty.stderr.trim()}`);
	else if (srcFiles > 0) skipReasons.push(`uncommitted changes under src: ${srcFiles} file(s)`);
	if (dirty.code === 0 && depFiles.length > 0) skipReasons.push(`uncommitted changes to ${depFiles.join(", ")}`);
	return result;
}

/** What the checkout became since preflight: `refusal` when that is not main moving forward (or no move at all). */
interface CheckoutRecheck extends CheckoutCheck {
	refusal: string | undefined;
}

/**
 * Preflight's checkout check once more, right before the first restart: a drain can take an hour, and the daemon loads
 * whatever the checkout holds then. Only main moving forward (a merge that landed meanwhile) may change it; the same
 * detached HEAD preflight passed is still that HEAD. Never clears the journal again.
 */
async function recheckCheckout(
	git: (...args: string[]) => Promise<RunResult>,
	options: Pick<ApplyOptions, "allowDetached">,
	before: { head: string | undefined; detached: boolean },
): Promise<CheckoutRecheck> {
	const now = await checkCheckout(git, options.allowDetached === true ? { allowDetached: true } : {});
	let refusal = now.skipReasons.length === 0 ? undefined : now.skipReasons.join("; ");
	if (refusal === undefined && before.head !== undefined && now.head !== undefined && now.head !== before.head) {
		const forward =
			!before.detached && !now.detached && (await git("merge-base", "--is-ancestor", before.head, now.head)).code === 0;
		if (!forward) refusal = `HEAD ${before.head.slice(0, 7)}→${now.head.slice(0, 7)} is not main moving forward`;
	}
	return { ...now, refusal };
}

/** Re-exported so existing importers (`daemon/restart`, `cli/apply`, tests) keep one import site. */
export { APPLY_UNIT_PREFIX, detachedApplyCommand } from "./detached-apply-command";

/**
 * One apply per home at a time: takes `<home>/apply.lock` (waiting for a live holder, taking over a stale one), runs
 * the apply and removes its own lock after the final receipt, so a waiter always finds that receipt complete.
 */
export async function runApply(options: ApplyOptions, deps: ApplyDeps): Promise<ApplyOutcome> {
	const stamp = options.stamp ?? backupStamp(new Date(deps.now()));
	const lockPath = join(deps.homeDir, APPLY_LOCK_FILE);
	const lock = {
		info: { pid: deps.pid, stamp, startedAt: new Date(deps.now()).toISOString(), bootId: currentBootId() },
		held: false,
	};
	try {
		return await applyUnderLock({ ...options, stamp }, deps, lockPath, lock);
	} finally {
		if (lock.held) {
			try {
				if (releaseApplyLock(lockPath, lock.info)) deps.log(`apply lock released ${lockPath}`);
			} catch (error) {
				deps.log(`apply lock release failed ${lockPath}: ${msg(error)}`);
			}
		}
	}
}

/**
 * Applies a merged change to the running daemon in one auditable pass: precheck → backup (db + config copy) →
 * drain → restart → wait for a fresh daemon and its transports → record gates/doctor → roll back config and restart
 * once on failure. A failed restart goes back once to `head.last-good` (`apply.codeRollback`: a revert commit on
 * main, pushed, or a detached checkout with main untouched) plus one restart; otherwise (`off`, no safe target) the
 * receipt carries the previous HEAD and the revert command.
 */
async function applyUnderLock(
	options: ApplyOptions & { stamp: string },
	deps: ApplyDeps,
	lockPath: string,
	lock: { info: ApplyLockInfo; held: boolean },
): Promise<ApplyOutcome> {
	const { homeDir, repoDir, unit } = deps;
	const startedMs = deps.now();
	const { stamp } = options;
	const mode: CodeRollbackMode = options.codeRollback ?? "push";
	const receiptPath = receiptPathFor(homeDir, stamp);
	const steps: StepRecord[] = [];
	const receipt: ApplyReceipt = {
		stamp,
		startedAt: new Date(startedMs).toISOString(),
		finishedAt: "",
		status: "failed",
		exitCode: 1,
		repoDir,
		head: undefined,
		lastGoodHead: undefined,
		previousHead: undefined,
		revertCommand: undefined,
		codeRollback: mode,
		configBackup: undefined,
		backupFile: undefined,
		steps,
		gates: undefined,
		doctor: undefined,
		report: undefined,
		receiptPath,
	};

	const step = async (name: string, fn: () => Promise<StepResult> | StepResult): Promise<boolean> => {
		const t0 = deps.now();
		const result = await Promise.resolve()
			.then(fn)
			.catch((error: unknown) => ({ ok: false, detail: msg(error) }));
		steps.push({ name, ok: result.ok, detail: result.detail, ms: deps.now() - t0 });
		deps.log(`apply step=${name} ok=${result.ok} detail=${result.detail}`);
		return result.ok;
	};

	// A receipt that cannot be written (disk full, read-only home) must not fail the apply it records.
	const writeReceipt = (): void => {
		receipt.finishedAt = new Date(deps.now()).toISOString();
		try {
			mkdirSync(join(homeDir, "logs"), { recursive: true, mode: 0o700 });
			writeFileAtomic(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, PRIVATE_DURABLE);
		} catch (error) {
			receipt.receiptWriteFailed = msg(error);
			deps.log(`apply receipt write failed ${receiptPath}: ${msg(error)}`);
		}
	};

	// A test asks the environment to kill this process at a point (`JABBU_TEST_HOOKS=1` + `JABBU_TEST_CRASH_AT`);
	// in production the hook never fires.
	const crash = deps.crash ?? crashHook();
	const systemctlOptions: RunOptions = { env: { PATH: deps.pathEnv }, timeoutMs: SYSTEMCTL_TIMEOUT_MS };
	const git = async (...args: string[]): Promise<RunResult> =>
		deps.run(["git", "-C", repoDir, ...args], {
			env: { PATH: deps.pathEnv },
			// A push talks to the network; everything else is local.
			timeoutMs: args[0] === "push" ? GIT_PUSH_TIMEOUT_MS : GIT_TIMEOUT_MS,
		});

	// Set once the daemon confirmed `drain_cut`: every end of this apply (ok, failed, rolled back) removes the file
	// then, after the restarts it covers. A dead apply leaves it to the 3-hour expiry of recovery.
	let cutRecorded = false;
	// The revert commit a code rollback made on main; the report names it so the owner fixes the cause and merges again.
	let codeRevert: string | undefined;
	// The commit a `detach` code rollback checked out (main untouched); the report says how to come back.
	let codeDetached: string | undefined;
	const finish = async (status: ApplyStatus, exitCode: 0 | 1 | 3): Promise<ApplyOutcome> => {
		if (cutRecorded) {
			const cutPath = join(homeDir, RESTART_CUT_FILE);
			try {
				rmSync(cutPath, { force: true });
				deps.log(`apply restart cut removed ${cutPath}`);
			} catch (error) {
				deps.log(`apply restart cut remove failed ${cutPath}: ${msg(error)}`);
			}
		}
		receipt.status = status;
		receipt.exitCode = exitCode;
		writeReceipt();
		if (options.reportOrigin !== undefined) {
			let reverted = "";
			if (codeRevert !== undefined)
				reverted = ` 코드 롤백함: main에 revert 커밋 ${codeRevert.slice(0, 7)}, 원인 수정 뒤 다시 머지.`;
			else if (codeDetached !== undefined)
				reverted = ` 코드 롤백함: ${codeDetached.slice(0, 7)}로 detached checkout(main 그대로), 고친 커밋을 받은 뒤 git checkout main && apply.`;
			const { ok, detail } = await sendApplyReport(deps, {
				origin: options.reportOrigin,
				thread: options.reportThread,
				plain: options.reportPlain === true,
				stamp,
				reverted,
				receipt,
			});
			receipt.report = { origin: options.reportOrigin, thread: options.reportThread, ok, detail };
			writeReceipt();
		}
		return { exitCode, receipt };
	};

	// 0. apply lock (`acquireApplyLock`). Recorded as a step only when there was someone to wait for or take over (or it failed).
	const lockStartedMs = deps.now();
	let acquired: LockWaitResult;
	try {
		const limitMs = options.timeoutMin * 60_000 + READY_TIMEOUT_MS;
		acquired = await acquireApplyLock({ lockPath, lock, stamp, limitMs, peerOf: options.peerOf }, deps);
	} catch (error) {
		acquired = { ok: false, detail: msg(error), noted: true };
	}
	const waitedFor = acquired.waitedFor;
	// A peer that found its home held by a live apply leaves the home to it: nothing changed here, no failure.
	const stepOk = acquired.ok || acquired.busy === true;
	if (acquired.noted) {
		steps.push({ name: "wait_apply", ok: stepOk, detail: acquired.detail, ms: deps.now() - lockStartedMs });
		deps.log(`apply step=wait_apply ok=${stepOk} detail=${acquired.detail}`);
	}
	if (acquired.busy === true) return finish("skipped", 0);
	if (!acquired.ok) return finish("failed", 1);

	// 1. precheck: anything wrong here changes nothing and ends as SKIP.
	const skipReasons: string[] = [];
	let bun: string | undefined;
	let alreadyApplied: string | undefined;
	// `<git dir>/jabbu-code-rollback.json`, known once preflight passed.
	let journalPath = "";
	// A journal while HEAD is a main past the commit that broke the daemon: the apply that comes up removes it.
	let journalOnMain = false;
	// Passed on a detached HEAD (the journal's commit, or `--allow-detached`): not main, so no head.last-good is
	// recorded and neither the hold nor the journal is removed.
	let detached = false;
	let checkout = "";
	const preflightNotes: string[] = [];
	await step("preflight", async () => {
		const mainTs = join(repoDir, "src", "main.ts");
		const exists = existsSync(mainTs);
		if (!exists) skipReasons.push(`src/main.ts not found in ${repoDir}`);
		else {
			const check = await checkCheckout(git, options);
			skipReasons.push(...check.skipReasons);
			preflightNotes.push(...check.notes);
			receipt.head = check.head;
			({ journalPath, journalOnMain, detached, checkout } = check);
			const shown = await deps
				.run(
					["systemctl", "--user", "show", "-p", "ExecStart", "-p", "ActiveEnterTimestamp", "--timestamp=unix", unit],
					systemctlOptions,
				)
				.catch(() => ({ code: -1, stdout: "" }));
			const active = await deps
				.run(["systemctl", "--user", "is-active", unit], systemctlOptions)
				.catch(() => ({ code: -1 }));
			if (active.code !== 0) {
				const why = (await noUserSessionHint(deps.run, systemctlOptions)) ?? "daemon not active";
				skipReasons.push(`systemctl --user is-active ${unit} rc=${active.code} (${why})`);
			} else if (shown.stdout.includes("ExecStart=") && !shown.stdout.includes(`${mainTs} daemon `)) {
				// Skip only on positive evidence: a shown ExecStart running another checkout; no ExecStart
				// (failed/stubbed show) is no evidence, so it must not SKIP. Raw check, not a line parse, as a path may hold a newline (r34 F3 repair).
				skipReasons.push(`unit ${unit} does not run this checkout (${repoDir})`);
			}
			// The last verified commit is the revert target; without one, the reflog's previous position.
			receipt.lastGoodHead = readHeadLastGood(homeDir);
			let prev = receipt.lastGoodHead;
			const reflog = prev === undefined ? await git("rev-parse", "--verify", "-q", "HEAD@{1}") : undefined;
			if (reflog !== undefined && reflog.code === 0) prev = reflog.stdout.trim();
			if (prev !== undefined && receipt.head !== undefined && prev !== receipt.head) {
				receipt.previousHead = prev;
				receipt.revertCommand = revertCommandFor(repoDir, prev);
			}
			if (skipReasons.length === 0 && options.mergedAt !== undefined) {
				const enteredAt = parseUnixTimestamp(/^ActiveEnterTimestamp=(.*)$/m.exec(shown.stdout)?.[1] ?? "");
				if (enteredAt !== undefined && enteredAt > options.mergedAt.getTime())
					alreadyApplied = `daemon active since ${new Date(enteredAt).toISOString()} is after merge ${options.mergedAt.toISOString()}`;
			}
		}
		bun = findBun(deps.pathEnv, deps.isExecutable);
		if (bun === undefined) skipReasons.push(`bun not found on PATH (${deps.pathEnv})`);
		if (skipReasons.length > 0) return { ok: false, detail: [...skipReasons, ...preflightNotes].join("; ") };
		const ready = alreadyApplied ?? `${checkout || `main@${receipt.head}`} clean, bun=${bun}`;
		return { ok: true, detail: [`${ready} codeRollback=${mode}`, ...preflightNotes].join("; ") };
	});
	if (skipReasons.length > 0) return finish("skipped", 3);

	// Once this daemon runs the code, the other installs on the same checkout get it too. A peer that fails turns
	// the whole apply into a failure (exit 1) so a caller does not mistake a half-applied checkout for done.
	// true when every peer applied (or there is none).
	const runPeers = async (afterCodeRollback: boolean): Promise<boolean> => {
		const { peers } = deps;
		if (peers === undefined) return true;
		// The step's own verdict: a throw inside it is a failure too.
		return step("peers", async () => {
			const results = await peers(afterCodeRollback);
			const detail = results.map((p) => `${p.unit}=${p.status}(${p.error ?? p.receiptPath})`).join(" ");
			return { ok: results.every((p) => p.exitCode === 0), detail: detail || "no other install on this checkout" };
		});
	};
	const finishWithPeers = async (status: "ok" | "already_applied"): Promise<ApplyOutcome> =>
		(await runPeers(false)) ? finish(status, 0) : finish("failed", 1);
	// The status page is its own process on this checkout: one up since before this daemon still draws the old code
	// (11-13 it missed a gate merged after it started). Only this home's page; whatever happens here is a detail, never
	// the apply's status or exit code.
	const restartDashboard = (): Promise<boolean> =>
		step("dashboard", async () => {
			try {
				const allPages = await findCheckoutUnits(deps.run, deps.pathEnv, repoDir, defaultHomeDir({}), "dashboard");
				const pages = allPages.filter((page) => resolve(page.homeDir) === resolve(homeDir));
				if (pages.length === 0) return { ok: true, detail: "skipped: no active dashboard unit of this home" };
				const show = await deps.run(
					["systemctl", "--user", "show", "-p", "ActiveEnterTimestamp", "--value", "--timestamp=unix", unit],
					systemctlOptions,
				);
				const daemonSince = show.code === 0 ? parseUnixTimestamp(show.stdout) : undefined;
				if (daemonSince === undefined) return { ok: true, detail: `skipped: ${unit} start time unknown` };
				const details: string[] = [];
				for (const page of pages) {
					if (page.activeSince === undefined || page.activeSince > daemonSince) {
						const why = page.activeSince === undefined ? "start time unknown" : "dashboard newer";
						details.push(`skipped: ${why} (${page.unit})`);
						continue;
					}
					const restarted = await deps.run(["systemctl", "--user", "restart", page.unit], systemctlOptions);
					details.push(
						restarted.code === 0
							? `restarted ${page.unit}`
							: `failed: systemctl restart ${page.unit} rc=${restarted.code}: ${restarted.stderr.trim()}`,
					);
				}
				return { ok: true, detail: details.join("; ") };
			} catch (error) {
				return { ok: true, detail: `failed: ${msg(error)}` };
			}
		});
	// After waiting, the apply waited for may already have put this HEAD in place (here and on the peers): its receipt
	// decides. Anything short of a finished ok/already_applied receipt on this HEAD runs the full apply below.
	if (waitedFor !== undefined) {
		let covered = false;
		await step("prior_apply", () => {
			const gap = priorReceiptGap(receiptPathFor(homeDir, waitedFor), receipt.head);
			covered = gap === undefined;
			return {
				ok: true,
				detail: covered ? `applied by apply-${waitedFor}` : `apply-${waitedFor} not reused (${gap}): full apply`,
			};
		});
		if (covered) return finish("already_applied", 0);
	}
	if (alreadyApplied !== undefined) return restartDashboard().then(() => finishWithPeers("already_applied"));

	// 2. backup: ledger/bundle snapshot plus a config copy to roll back to.
	const configPath = join(homeDir, "config.json");
	const backedUp = await step("backup", () => {
		let result: BackupResult;
		try {
			result = deps.backup();
		} catch (error) {
			// A snapshot made but refused by the schema check still goes into the receipt.
			if (error instanceof BackupUnusableError) receipt.backupFile = error.file;
			throw error;
		}
		receipt.backupFile = result.file;
		let detail = `db=${result.file}`;
		if (existsSync(configPath)) {
			// Stamps sort by time. A config unchanged since the newest copy reuses it instead of piling up duplicates.
			const copies = readdirSync(homeDir)
				.filter((name) => APPLY_CONFIG_COPY.test(name))
				.sort();
			const newest = copies.at(-1);
			if (newest !== undefined && readFileSync(join(homeDir, newest)).equals(readFileSync(configPath))) {
				receipt.configBackup = join(homeDir, newest);
				detail += ` config=${receipt.configBackup} (unchanged, reused)`;
			} else {
				const target = `${configPath}.bak-${stamp}-apply`;
				writeFileAtomic(target, readFileSync(configPath), PRIVATE_DURABLE);
				receipt.configBackup = target;
				detail += ` config=${target}`;
				const made = `config.json.bak-${stamp}-apply`;
				const all = [...new Set([...copies, made])].sort();
				// The receipt names the copy just made, so it stays even when an older --stamp sorts it low.
				for (const old of all.slice(0, -KEEP_APPLY_CONFIG_COPIES))
					if (old !== made) rmSync(join(homeDir, old), { force: true });
			}
		}
		return { ok: true, detail };
	});
	if (!backedUp) return finish("failed", 1);
	crash("apply_after_backup");

	// 2b. bot omp profile: the restarted daemon reads the synced settings; a failed sync leaves the running bot alone.
	const { ompSync } = deps;
	if (ompSync !== undefined) {
		const synced = await step("omp_sync", () => ({
			ok: true,
			detail: `omp_profile_sync changed=${ompSync().changed}`,
		}));
		if (!synced) return finish("failed", 1);
	}

	// A path that ends without a verified new daemon leaves the old one draining: cancel it and record it.
	const cancelDrain = async (): Promise<string> => {
		try {
			const response = await deps.callDaemon({ op: "drain_cancel" }, 10_000);
			const ok = typeof response === "object" && response !== null && "ok" in response && response.ok === true;
			return ok ? "drain cancelled" : `drain cancel refused: ${JSON.stringify(response)}`;
		} catch (error) {
			return `drain cancel failed: ${msg(error)}`;
		}
	};

	// 3. drain: a timeout cancels the drain itself, so nothing was changed and no restart follows. An unreachable
	// daemon may still have taken the drain (a lost answer): cancel it too, best effort, so no restart leaves it held.
	// With a cut limit, a drain still busy then restarts anyway once the daemon confirmed `drain_cut` (its running
	// turns are on disk for the next process to resume); without that confirmation it ends like a timeout.
	const cutAfterMin = options.cutAfterMin !== undefined && options.cutAfterMin > 0 ? options.cutAfterMin : undefined;
	const drained = await step("drain", async () => {
		const result = await deps.drain(options.timeoutMin, cutAfterMin);
		if (result.ok) {
			const counts = `turns=${result.counts.turns} hostTools=${result.counts.hostTools} approvals=${result.counts.approvals}`;
			if (result.cut !== true) return { ok: true, detail: counts };
			let refused: string;
			try {
				const response = await deps.callDaemon({ op: "drain_cut", applyStamp: stamp }, 30_000);
				if (typeof response === "object" && response !== null && "ok" in response && response.ok === true) {
					cutRecorded = true;
					return { ok: true, detail: `cut=true ${counts}` };
				}
				refused = `drain_cut refused: ${JSON.stringify(response)}`;
			} catch (error) {
				refused = `drain_cut failed: ${msg(error)}`;
				if (error instanceof IpcNoResponse) {
					// A lost reply after the daemon wrote the cut: confirm it before cancelling a restart the daemon prepared for.
					const status = await deps.callDaemon({ op: "drain_cut_status", applyStamp: stamp }, 10_000).catch(() => null);
					const cut = typeof status === "object" && status !== null && "cut" in status ? status.cut : null;
					if (typeof cut === "object" && cut !== null && "applyStamp" in cut && cut.applyStamp === stamp) {
						cutRecorded = true;
						return { ok: true, detail: `cut=true ${counts} (drain_cut reply lost; cut confirmed)` };
					}
				}
			}
			return { ok: false, detail: `timeout after ${cutAfterMin} min (${refused}; ${await cancelDrain()})` };
		}
		if (result.reason === "unreachable")
			return { ok: false, detail: `daemon not reachable: ${result.error}; ${await cancelDrain()}` };
		return { ok: false, detail: `${result.reason} after ${options.timeoutMin} min (drain cancelled)` };
	});
	if (!drained) return finish("failed", 1);
	crash("apply_after_drain");

	// 4+5. restart and wait for a daemon that started after the restart request. `first`: the old daemon is still up, so
	// a checkout that is no longer what preflight passed refuses the restart. The rollback restarts skip that check: the
	// daemon is already down, and refusing would keep it down.
	let restartRefused = false;
	const restartAndWait = async (first = false): Promise<StepResult & { restartAt: number }> => {
		const refuse = async (reason: string) => {
			restartRefused = true;
			return { ok: false, detail: `${reason}; not restarted (${await cancelDrain()})`, restartAt: deps.now() };
		};
		let note = "";
		// The daemon loads whatever the checkout holds at restart; a merge landing during drain moves HEAD past preflight.
		// Checking the moved code takes time too, so the first restart looks again until nothing moved under it.
		for (;;) {
			let current: string | undefined;
			if (first) {
				const now = await recheckCheckout(git, options, { head: receipt.head, detached });
				if (now.refusal !== undefined) return refuse(`checkout changed after preflight: ${now.refusal}`);
				({ detached, journalOnMain } = now);
				current = now.head;
			} else {
				const head = await git("rev-parse", "HEAD");
				current = head.code === 0 ? head.stdout.trim() : undefined;
			}
			if (current === undefined || receipt.head === undefined || current === receipt.head) break;
			const movedTo = `HEAD moved after preflight to ${current.slice(0, 7)} but`;
			receipt.headAtPreflight ??= receipt.head;
			receipt.head = current;
			// The preflight backup check ran against the old code: re-validate the snapshot against the new
			// checkout before restarting onto it. A failure refuses the restart — the merge is not a failed start,
			// so no config/code rollback follows; the drained daemon resumes on the old code. Deps are re-installed below for the same reason: the install ran against the old tree.
			let refusal: string | undefined;
			if (deps.revalidateBackup !== undefined && receipt.backupFile !== undefined)
				await deps.revalidateBackup(receipt.backupFile).catch((error) => {
					refusal = `the new code cannot open the ledger snapshot: ${msg(error)}`;
				});
			if (refusal !== undefined) return refuse(`${movedTo} ${refusal}`);
			const reinstalled = await installDeps();
			if (!reinstalled.ok) return refuse(`${movedTo} deps install failed: ${reinstalled.detail}`);
			note = ` (HEAD moved after preflight: ${receipt.headAtPreflight?.slice(0, 7)}→${current.slice(0, 7)}${reinstalled.noted ? `; deps ${reinstalled.detail}` : ""})`;
			if (!first) break;
		}
		const restartAt = deps.now();
		deps.onRestart?.();
		const restart = await deps.run(["systemctl", "--user", "restart", unit], systemctlOptions);
		if (restart.code !== 0)
			return { ok: false, detail: `systemctl restart rc=${restart.code}: ${restart.stderr.trim()}`, restartAt };
		return { ok: true, detail: `restart requested${note}`, restartAt };
	};
	const waitReady = async (restartAt: number): Promise<StepResult> => {
		const deadline = deps.now() + READY_TIMEOUT_MS;
		let last = "no answer";
		for (;;) {
			try {
				const response = await deps.callDaemon({ op: "status" }, 5_000);
				const answered = typeof response === "object" && response !== null && "ok" in response && response.ok === true;
				const startedAt = deps.lockStartedAt();
				if (answered && startedAt !== undefined && startedAt > restartAt)
					return { ok: true, detail: `daemon started ${new Date(startedAt).toISOString()}` };
				last = answered
					? `answering but started ${startedAt === undefined ? "unknown" : new Date(startedAt).toISOString()}, not after restart`
					: "status not ok";
			} catch (error) {
				last = msg(error);
			}
			if (deps.now() >= deadline) return { ok: false, detail: `not ready within ${READY_TIMEOUT_MS / 1000}s: ${last}` };
			await deps.sleep(READY_POLL_MS);
		}
	};

	const installDeps = async (): Promise<EnsureDepsResult> =>
		ensureDeps(repoDir, { ...deps, bun: bun ?? "bun", stamp }).catch((error: unknown) => ({
			ok: false,
			detail: msg(error),
			noted: true,
		}));

	// 3b. dependencies: the restarted daemon loads node_modules as the checkout holds it. Recorded as a step only when
	// the marker was not up to date; a failed install restarts nothing and lets the old daemon take turns again.
	// Before the install too: it would put another branch's dependencies under the daemon that keeps running.
	const beforeDeps = await recheckCheckout(git, options, { head: receipt.head, detached });
	if (beforeDeps.refusal !== undefined) {
		const { refusal } = beforeDeps;
		await step("restart", async () => ({
			ok: false,
			detail: `checkout changed after preflight: ${refusal}; not restarted (${await cancelDrain()})`,
		}));
		return finish("failed", 1);
	}
	const depsT0 = deps.now();
	const ensured = await installDeps();
	if (ensured.noted) {
		const detail = ensured.ok
			? ensured.detail
			: `${ensured.detail}\nnot restarted; by hand: cd ${shellPathArg(repoDir)} && bun install --frozen-lockfile && bun src/main.ts apply; ${await cancelDrain()}`;
		steps.push({ name: "deps", ok: ensured.ok, detail, ms: deps.now() - depsT0 });
		deps.log(`apply step=deps ok=${ensured.ok} detail=${detail}`);
	} else deps.log(`apply deps ${ensured.detail}`);
	if (!ensured.ok) return finish("failed", 1);
	crash("apply_after_deps");

	// The text the restarted daemon is about to load: only this text may become last-good at the end.
	const validatedConfigText = readConfigText(homeDir);
	let restartAt = 0;
	const restarted = await step("restart", async () => {
		const r = await restartAndWait(true);
		restartAt = r.restartAt;
		return r;
	});
	const ready =
		restarted &&
		(await step("ready", () => waitReady(restartAt))) &&
		(await step("transports", () => waitTransports(restartAt, deps, READY_POLL_MS)));
	// A new daemon is up and every transport with it: the point a killed apply leaves the most behind (no receipt).
	if (ready) crash("apply_after_restart");

	// Why the checkout may not be reverted to head.last-good now (a reason), or what to revert from and to. Never mixes
	// in someone's work: main only, nothing staged, no tracked file edited.
	const codeRollbackTarget = async (): Promise<string | { lastGood: string; head: string }> => {
		if (options.codeRollbackOff !== undefined) return options.codeRollbackOff;
		if (mode === "off") return "apply.codeRollback=off";
		const lastGood = receipt.lastGoodHead;
		if (lastGood === undefined) return `${HEAD_LAST_GOOD_FILE} 없음`;
		const head = await git("rev-parse", "HEAD");
		if (head.code !== 0) return `git rev-parse HEAD rc=${head.code}: ${head.stderr.trim()}`;
		const current = head.stdout.trim();
		if (current === lastGood) return `${HEAD_LAST_GOOD_FILE} ${lastGood.slice(0, 7)}가 HEAD와 같음`;
		const ancestor = await git("merge-base", "--is-ancestor", lastGood, current);
		if (ancestor.code !== 0)
			return `${HEAD_LAST_GOOD_FILE} ${lastGood.slice(0, 7)}가 HEAD ${current.slice(0, 7)}의 조상이 아님`;
		const branch = (await git("branch", "--show-current")).stdout.trim();
		if (branch !== "main") return `브랜치가 main이 아님 (${branch || "(detached)"})`;
		const staged = await git("diff", "--cached", "--quiet");
		if (staged.code !== 0) return "staged 변경 있음";
		const dirty = await git("status", "--porcelain", "--untracked-files=no");
		if (dirty.code !== 0) return `git status failed: ${dirty.stderr.trim()}`;
		if (dirty.stdout.trim() !== "") return `추적 파일 미커밋 변경 ${dirty.stdout.trim().split("\n").length}개`;
		return { lastGood, head: current };
	};

	// 8. code rollback, once. `push`: a new commit on main with the tree of head.last-good (the 2-way read-tree of
	// `revertCommandFor`), pushed. `detach`: the journal, then head.last-good checked out detached, main untouched.
	// Then `ensureDeps` (installs when the deps marker differs) and one more restart.
	const rollbackCode = async (target: { lastGood: string; head: string }): Promise<StepResult> => {
		const details: string[] = [];
		const failed = async (detail: string): Promise<StepResult> => {
			details.push(detail, await cancelDrain());
			return { ok: false, detail: details.join("; ") };
		};
		const moved = mode === "detach" ? await detachToLastGood(target, details) : await revertOnMain(target, details);
		if (typeof moved === "string") return failed(moved);
		try {
			writeFileAtomic(join(homeDir, AUTOLAND_HOLD_FILE), `${JSON.stringify(moved)}\n`, PRIVATE_DURABLE);
			details.push(`${AUTOLAND_HOLD_FILE} written`);
		} catch (error) {
			details.push(`${AUTOLAND_HOLD_FILE} write failed: ${msg(error)}`);
		}
		const installed = await installDeps();
		const byHand = `cd ${shellPathArg(repoDir)} && bun install --frozen-lockfile && systemctl --user restart ${unit}`;
		if (!installed.ok) return failed(`${installed.detail}\nnot restarted; by hand: ${byHand}`);
		details.push(installed.detail);
		// A migrated ledger would make the rolled-back code exit on `newer_schema`: restore the snapshot first.
		const { restoreLedgerForRollback } = require("./apply-rollback-db") as typeof import("./apply-rollback-db");
		const restoredDb = await restoreLedgerForRollback(deps, { homeDir, repoDir, unit }, receipt.backupFile);
		if (!restoredDb.ok) return failed(restoredDb.detail);
		if (restoredDb.detail !== "") details.push(restoredDb.detail);
		const r = await restartAndWait();
		if (!r.ok) return failed(r.detail);
		const w = await waitReady(r.restartAt);
		if (!w.ok) return failed(`restart failed: ${w.detail}`);
		const t = await waitTransports(r.restartAt, deps, READY_POLL_MS);
		if (!t.ok) return failed(`restart failed: ${t.detail}`);
		details.push(`restart ok: ${w.detail}, ${t.detail}`);
		return { ok: true, detail: details.join("; ") };
	};

	// `detach`: the journal goes first, so a crash after the checkout still leaves the checkout explained. A failed
	// checkout removes it again (HEAD stays on main). The autoland hold to write, or why it failed.
	async function detachToLastGood(
		target: { lastGood: string; head: string },
		details: string[],
	): Promise<Record<string, string> | string> {
		const { lastGood, head } = target;
		const journal: CodeRollbackJournal = { lastGood, head, stamp, home: homeDir };
		try {
			writeFileAtomic(journalPath, `${JSON.stringify(journal)}\n`, PRIVATE_DURABLE);
		} catch (error) {
			return `${journalPath} write failed: ${msg(error)}`;
		}
		const checkout = await git("checkout", "-q", "--detach", lastGood);
		if (checkout.code !== 0) {
			rmSync(journalPath, { force: true });
			return `git checkout --detach ${lastGood} rc=${checkout.code}: ${checkout.stderr.trim()} (journal removed, HEAD stays at ${head})`;
		}
		codeDetached = lastGood;
		details.push(`HEAD detached at ${lastGood}, main stays at ${head}; journal ${journalPath}`);
		return {
			reason: `코드 롤백(apply ${stamp}): detach → ${lastGood.slice(0, 7)} (main ${head.slice(0, 7)} 그대로)`,
			at: new Date(deps.now()).toISOString(),
			lastGood,
			receipt: receiptPath,
		};
	}

	// `push`: the revert commit on main, pushed (a failed push is recorded and the rollback goes on).
	async function revertOnMain(
		target: { lastGood: string; head: string },
		details: string[],
	): Promise<Record<string, string> | string> {
		const { lastGood, head } = target;
		const read = await git("read-tree", "-m", "-u", "HEAD", lastGood);
		if (read.code !== 0) return `git read-tree rc=${read.code}: ${read.stderr.trim()}`;
		const title = `revert(apply): ${stamp} 기동 실패로 ${lastGood.slice(0, 7)} 트리로 복원`;
		const body = `되돌린 범위: ${lastGood}..${head}\n영수증: ${receiptPath}`;
		// Hooks are skipped: the tree is one that already ran, and a hook must not keep the bot down.
		const commit = await git("commit", "-q", "--no-verify", "-m", title, "-m", body);
		if (commit.code !== 0) {
			const back = await git("read-tree", "-m", "-u", lastGood, "HEAD");
			return `git commit rc=${commit.code}: ${commit.stderr.trim()} (worktree ${back.code === 0 ? "restored to HEAD" : `restore failed: ${back.stderr.trim()}`})`;
		}
		const revert = (await git("rev-parse", "HEAD")).stdout.trim();
		codeRevert = revert;
		details.push(`revert ${revert} = tree of ${lastGood} (reverted ${lastGood}..${head})`);
		const push = await git("push", "origin", "main");
		const pushFailure =
			push.code === 0 ? undefined : `push 실패: rc=${push.code} ${push.stderr.trim().split("\n").at(-1) ?? ""}`.trim();
		details.push(pushFailure ?? "pushed origin main");
		return {
			reason: `코드 롤백(apply ${stamp}): revert ${revert.slice(0, 7)} → ${lastGood.slice(0, 7)} 트리${pushFailure === undefined ? "" : `; ${pushFailure}`}`,
			at: new Date(deps.now()).toISOString(),
			revert,
			lastGood,
			receipt: receiptPath,
		};
	}

	// 7. rollback on failure: last known-good config back, one more restart. Only when that fails too, the code goes
	// back to head.last-good (8); otherwise the code stays and the receipt describes how to revert it.
	if (!ready) {
		// The restart never happened: the merge is not a failed start, so no config/code rollback.
		if (restartRefused) return finish("failed", 1);
		let codeTarget: { lastGood: string; head: string } | undefined;
		const recovered = await step("rollback", async () => {
			const details: string[] = [];
			const lastGood = `${configPath}${LAST_GOOD_SUFFIX}`;
			if (existsSync(lastGood)) details.push(restoreLastGoodDetail(configPath, lastGood));
			else details.push("복원할 정상 config 없음 (config untouched)");
			const r = await restartAndWait();
			let ok = r.ok;
			if (!r.ok) details.push(r.detail);
			// A refused restart never leads to a code rollback: the drain is already cancelled, the old daemon resumes.
			if (restartRefused) return { ok: false, detail: details.join("; ") };
			if (r.ok) {
				const w = await waitReady(r.restartAt);
				ok = w.ok;
				details.push(`restart ${w.ok ? "ok" : "failed"}: ${w.detail}`);
				// Answering IPC with every chat transport down is not a recovery: same bar as the apply restart.
				if (w.ok) {
					const t = await waitTransports(r.restartAt, deps, READY_POLL_MS);
					ok = t.ok;
					details.push(`transports ${t.ok ? "ok" : "failed"}: ${t.detail}`);
				}
			}
			// Asked first, whatever else would skip the rollback: it also decides whether the revert command can work,
			// which matters just as much when the config alone brought the daemon back.
			const back = receipt.lastGoodHead ?? receipt.previousHead;
			const { ledgerBlocksRollback } = require("./apply-rollback-db") as typeof import("./apply-rollback-db");
			const blocked =
				back === undefined ? undefined : await ledgerBlocksRollback(git, homeDir, back, receipt.backupFile);
			if (blocked !== undefined) receipt.revertCommand = undefined;
			if (!ok) {
				const target =
					blocked === undefined ? await codeRollbackTarget() : `${blocked}; 고친 커밋을 받은 뒤 다시 apply`;
				if (typeof target === "string") details.push(await cancelDrain(), `code rollback skipped: ${target}`);
				else {
					codeTarget = target;
					details.push(`code rollback to ${target.lastGood} follows`);
					return { ok, detail: details.join("; ") };
				}
			}
			if (receipt.revertCommand !== undefined) details.push(`code not reverted; to revert: ${receipt.revertCommand}`);
			else
				details.push(
					receipt.previousHead === undefined ? "code not reverted (previous HEAD unknown)" : "code not reverted",
				);
			return { ok, detail: details.join("; ") };
		});
		if (recovered || codeTarget === undefined) return finish("failed", 1);
		const target = codeTarget;
		const cameUp = await step("code_rollback", () => rollbackCode(target));
		// The peers share the checkout: they restart onto the reverted code too. The apply still failed.
		if (cameUp) await runPeers(true);
		return finish("failed", 1);
	}

	// 6. record health; open gates or doctor failures are reported, they do not undo the apply.
	const unverified: string[] = [];
	let verified = false;
	await step("verify", async () => {
		const gates = deps.gates();
		const open = gates.filter((g) => g.state === "open");
		const unknown = gates.filter((g) => g.state === "unknown").map((g) => g.name);
		receipt.gates = {
			open: open.length,
			total: gates.length,
			opened: open.map((g) => `${g.name}(${g.detail})`),
			...(unknown.length > 0 ? { unknown } : {}),
		};
		const doctor = await deps.doctor();
		// A unit that differs from packaging/ is a warning, not a failure: it is reported, it does not block last-good.
		const unitsPrefix = `warn ${UNITS_WARN}: `;
		const units = doctor.lines
			.filter((l) => l.startsWith(unitsPrefix))
			.map((l) => l.slice(unitsPrefix.length).split(" ")[0] ?? "");
		receipt.doctor = {
			code: doctor.code,
			failed: doctor.lines.filter((l) => l.startsWith("fail ")),
			...(units.length > 0 ? { units } : {}),
		};
		if (doctor.code !== 0) unverified.push(`doctor rc=${doctor.code}`);
		for (const g of open) if (LAST_GOOD_BLOCKING_GATES.includes(g.name)) unverified.push(`gate ${g.name} open`);
		verified = true;
		return {
			ok: true,
			detail: `gates open=${open.length}/${gates.length} doctor rc=${doctor.code} failed=${receipt.doctor.failed.length}${units.length > 0 ? ` units_differ=${units.join(",")}` : ""}`,
		};
	});
	// The daemon came up on this config: remember it as the rollback target of the next failed apply. Its code becomes
	// the code rollback target only when doctor and the runtime gates agree. An auto-merge hold (and a detach journal)
	// ends here only on main: a detached apply (a peer or a retry after a code rollback, `--allow-detached`) runs code
	// that is not main, so it keeps both and records no head.last-good.
	await step("last_good", () => {
		const recorded = recordLastGoodConfig(homeDir, undefined, validatedConfigText);
		const details = [recorded ? `${configPath}${LAST_GOOD_SUFFIX}` : "no config.json or copy failed"];
		if (detached) {
			details.push(`${HEAD_LAST_GOOD_FILE}, ${AUTOLAND_HOLD_FILE} and journal kept (detached HEAD)`);
			return { ok: true, detail: details.join("; ") };
		}
		if (!verified) unverified.push("verify did not finish");
		if (receipt.head === undefined) unverified.push("HEAD unknown");
		if (unverified.length > 0) details.push(`${HEAD_LAST_GOOD_FILE} not recorded (${unverified.join(", ")})`);
		else {
			try {
				writeFileAtomic(join(homeDir, HEAD_LAST_GOOD_FILE), `${receipt.head}\n`, PRIVATE_DURABLE);
				details.push(`${HEAD_LAST_GOOD_FILE}=${receipt.head}`);
			} catch (error) {
				details.push(`${HEAD_LAST_GOOD_FILE} write failed: ${msg(error)}`);
			}
		}
		const holdPath = join(homeDir, AUTOLAND_HOLD_FILE);
		if (existsSync(holdPath)) {
			rmSync(holdPath, { force: true });
			details.push(`${AUTOLAND_HOLD_FILE} removed`);
		}
		if (journalOnMain) {
			rmSync(journalPath, { force: true });
			details.push(`${journalPath} removed`);
		}
		return { ok: true, detail: details.join("; ") };
	});
	await restartDashboard();
	return finishWithPeers("ok");
}

/** Reads the daemon lock `startedAt` (ms); undefined when absent or malformed. */
export function readLockStartedAt(homeDir: string): number | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(homeDir, "jabbu.lock"), "utf8"));
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"startedAt" in parsed &&
			typeof parsed.startedAt === "number"
		) {
			return parsed.startedAt;
		}
	} catch {
		// no lock yet: the daemon has not started
	}
	return undefined;
}

export function isExecutableFile(path: string): boolean {
	try {
		return statSync(path).isFile() && (statSync(path).mode & 0o111) !== 0;
	} catch {
		return false;
	}
}

/**
 * Runs `cmd` to completion. With `timeoutMs` the command gets its own process group, and past the limit the whole
 * tree gets SIGTERM, then SIGKILL after the grace: a grandchild holding stdout open (an ssh under `git push`) would
 * otherwise keep the read waiting. A timed-out run ends `code: 124, timedOut: true`, the limit named in `stderr`.
 */
export async function spawnRunner(cmd: string[], options: RunOptions = {}): Promise<RunResult> {
	const { timeoutMs } = options;
	const proc = Bun.spawn(cmd, {
		cwd: options.cwd,
		env: { ...process.env, ...options.env },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		detached: timeoutMs !== undefined,
	});
	const [out, err] = [proc.stdout.getReader(), proc.stderr.getReader()];
	let killedWith: "SIGTERM" | "SIGKILL" | undefined;
	let termTimer: Timer | undefined, killTimer: Timer | undefined;
	if (timeoutMs !== undefined) {
		termTimer = setTimeout(() => {
			killedWith = "SIGTERM";
			killTree(proc.pid, "SIGTERM");
			killTimer = setTimeout(() => {
				killedWith = "SIGKILL";
				killTree(proc.pid, "SIGKILL");
				for (const reader of [out, err]) reader.cancel().catch(() => undefined);
			}, options.killGraceMs ?? KILL_GRACE_MS);
		}, timeoutMs);
	}
	try {
		const [stdout, stderr, code] = await Promise.all([readPipeText(out), readPipeText(err), proc.exited]);
		if (killedWith === undefined) return { code, stdout, stderr };
		const note = `timed out after ${(timeoutMs ?? 0) / 1000}s: process tree killed (${killedWith})`;
		return { code: 124, stdout, stderr: stderr.trim() === "" ? note : `${stderr.trimEnd()}\n${note}`, timedOut: true };
	} finally {
		clearTimeout(termTimer);
		clearTimeout(killTimer);
	}
}
