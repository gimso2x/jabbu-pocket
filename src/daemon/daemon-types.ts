import type { ChannelBinding } from "../channel/adapter";
import type { JabbuConfig } from "../config";
import type { StandbyKeeper } from "../core/idle-keep";
import type { DriverFactory } from "../core/mailbox";
import type { MailboxClock } from "../core/types";
import type { CrashPoint } from "../crash";
import type { GatedLand } from "../lanes/land-gate";
import type { ClaimEvidence, VerifyResult } from "../lanes/verify";
import type { Logger } from "../log";
import type { AgyAccountsStatus } from "../omp/agy-account-pool";
import type { ProcessRunner } from "../omp/process-runner-types";
import type { BackupOptions, BackupResult } from "../ops/backup";
import type { HostLoadReader, StatfsReader } from "../turn/host-resources";
import type { ReleaseCheckDeps } from "./daemon-release-notice";
import type { OmpNotices } from "./omp-notices";
import type { RestartLauncherDeps } from "./restart";

export interface DaemonOptions {
	config: JabbuConfig;
	/** The config.json text `loadConfig` validated for this boot (`undefined` = unreadable); only it can become last-good at ready. Absent (tests) → read at `start()`. */
	bootConfigText?: string | undefined;
	/** The chat platforms, one binding each: its port carries the core's posts (redacted), its adapter the inbound path and delivery pump. */
	channels: readonly ChannelBinding[];
	/** Builds the raw driver for (origin, sessionDir); the daemon namespaces its opRefs. */
	driverFactory: DriverFactory;
	/** Keeps the omp child `driverFactory` may hand a new conversation; absent = `standbyOmp` is off. */
	standby?: StandbyKeeper;
	/** Tells the owner of a changed omp version and of omp extension errors; absent (tests) = neither. */
	ompNotices?: Pick<OmpNotices, "ready" | "close">;
	log: Logger;
	ompVersion: string;
	/** Id of this daemon boot (also written to the lock file). */
	bootId: string;
	clock?: MailboxClock;
	/** Monotonic clock (ms) paired with `clock`: production wires `performance.now()` so a backward wall jump neither masks a dead sweep nor pauses gate evaluation; tests inject a fake to exercise wall-clock jumps in `GateSweep`. */
	monoNow?: () => number;
	crash?: (point: CrashPoint) => void;
	sweepMs?: number;
	/** Gate sweep cadence (default 5 minutes); 0 disables gate reporting (test-only). */
	gateSweepMs?: number;
	/** Test seam for the `host_pressure` gate in sweeps and status (default this machine's readings). */
	hostLoad?: Partial<HostLoadReader>;
	/** Test seam for the `disk_low` gate in sweeps and status (default `statfsSync`). */
	statfs?: StatfsReader;
	/** `start()` first-install backup runner; default {@link runBackup}. */
	bootBackup?: (options: BackupOptions) => BackupResult | Promise<BackupResult>;
	/** Test seam: the tar the default (worker) boot backup runs, so a test can hold it mid-run (default `tar` on PATH). */
	bootBackupTarBin?: string;
	/** Sweep retry cadence for stranded pending rows (default {@link PENDING_RETRY_MS}); 0 disables it. */
	pendingRetryMs?: number;
	/** Approval buttons unanswered for this long count as denied (default 30 minutes). */
	approvalTimeoutMs?: number;
	/** Concurrent work lanes (default 4). */
	maxLanes?: number;
	/** How long stop() waits for running turns to settle before stopping children (default STOP_DRAIN_MS). */
	stopDrainMs?: number;
	/** Test seam: how long a turn waits for the thread read of its context (default 10s in the mailbox). */
	threadContextTimeoutMs?: number;
	/** Test seam for done-claim verification; default checks the real git repository. */
	verifyClaim?: (evidence: ClaimEvidence, cwd: string) => Promise<VerifyResult>;
	/**
	 * Test seam for landing a closed work lane (one lander, serialized per repository);
	 * default merges, pushes and cleans up with real git.
	 */
	landLane?: GatedLand;
	/** Test seam for the lanes' independent review (`taskAutoLand.review`); default runs the real `omp -p`. */
	laneReviewRun?: ProcessRunner;
	/** Test seam for whether a `jabbu-pocket lanes attach` process lives; default signal 0 on this machine. */
	pidAlive?: (pid: number) => boolean;
	/** Test seam for the start time of a `jabbu-pocket lanes attach` process (pid-reuse check); default the `/proc` read. */
	attachStartedAt?: (pid: number) => number | undefined;
	/** Test seam for `!restart`: git/systemctl/systemd-run runner, bun lookup and lock-holder check. */
	restart?: Partial<Pick<RestartLauncherDeps, "run" | "isAlive" | "isExecutable" | "pathEnv" | "repoDir">>;
	/** The new-release notice's checkout, PATH and git runner; absent (tests) = no check and no request (`releaseNotice`). */
	releaseCheck?: ReleaseCheckDeps;
	/** Test seam for the agy login check's `agy -p /usage` command execution. */
	usageLimitsRun?: ProcessRunner;
	/** Live `agy` account pool status when `agent: "agy"` uses an account pool. */
	agyStatus?: () => AgyAccountsStatus | undefined;
}

export interface InjectRequest {
	origin: string;
	asOwner: boolean;
	text: string;
	quoted?: string | undefined;
	/** Thread root ts: the marker and the owner message become replies in that thread (exercises a thread reply). */
	thread?: string | undefined;
	followupId?: number | undefined;
}

export interface InjectResult {
	nonce: string;
	threadRef: string;
}

/** Sweep-retry state of one origin with stranded pending rows (see `#sweepPendingDispatch`). */
export interface PendingRetryState {
	/** Monotonic time of the last retry attempt (the per-origin cadence gate); the row age it guards stays wall. */
	at: number;
	/** Platform message id of the oldest stale pending row: progress is measured on it leaving pending. */
	oldestId: string;
	/** Failed retries in a row; progress clears the whole state. */
	failures: number;
	/** Last drain error text (the alert incident's sign); empty while no retry has rejected. */
	sign: string;
}
