import type { ChannelRegistry } from "../channel/registry";
import type { LaneSessionOps } from "../core/lane-session-port";
import type { PauseCheck } from "../core/mailbox";
import type { ChatPlatform } from "../core/origin-key";
import type { InboundRecord, MailboxClock } from "../core/types";
import type { Logger } from "../log";
import type { LaneModelTiers } from "../model-tiers";
import type { FreezeState } from "../ops/freeze";
import type { QuotaRefusalCheck } from "../ops/quota-gate";
import type { ApprovalDetail, ApprovalOrigin, ApprovalResult } from "../safety/approval";
import type { Store } from "../store/db";
import type { LaneRow, LaneStatus } from "../store/lane-rows";
import type { AutoLandPolicy } from "../tasks/auto-land-policy";
import type { TaskHostOps } from "../tasks/host";
import type { HostLoadReader, StatfsReader } from "../turn/host-resources";
import type { SessionCeilingGate } from "../turn/host-sessions";
import type { WikiNotes } from "../wiki/notes";
import type { IntegrityInput, IntegrityRefusal, LaneDiffRange } from "./integrity";
import type { CoreRebaseResult, LandLane } from "./land";
import type { LaneDiff } from "./lane-diff";
import type { LaneAttachOutcome } from "./manager-session";
import type { PrTools } from "./pr";
import type { LaneLandMode, PrLandSeams } from "./pr-land-steps";
import type { GateSlot } from "./qa";
import type { LaneReviewDeps } from "./review";
import type { ClaimEvidence, GitRunner, VerifyResult } from "./verify";

/** What settling a claim reports: the owner-facing text, plus the registry's row when the settle transitioned the lane. */
export interface SettleOutcome {
	text: string;
	/** The post-transition row; absent when the settle left the registry as it found it. */
	row?: LaneRow;
}

/** The core's rebase of a not-ff lane; `superseded`: it rebased, but the lane had left `working` (paused) meanwhile. */
export type LaneCoreRebase =
	| CoreRebaseResult
	| { state: "superseded"; status: LaneStatus; oldSha: string; newSha: string };

/** What a merge or discard request did: `handled` false = the lane was not in a state that takes it (nothing changed). */
export interface LaneRequestOutcome {
	handled: boolean;
	text: string;
}

export interface LaneManagerDeps {
	/** `recordsRepo` as of now (live config): the lane's `doc/plans/*.md` are read from there. */
	recordsRepo?(): string | undefined;
	laneForumId?(): string | undefined; // channels.discord.laneForumId as of now: lanes open as posts there
	idStart?(): number | undefined; // `idStart` as of now (live config): the first daily lane number
	/** `herdrBoard.url` as of now (live config); the owner-facing cards link the dashboard's diff view under it. */
	boardUrl?(): string | undefined;
	store: Store;
	channels: ChannelRegistry;
	clock: MailboxClock;
	/** The bot's zone (`config.timezone`): a lane id carries the date of this zone's calendar day. */
	timezone: string;
	log: Logger;
	sessionsRoot: string;
	/** Hands a record to the mailbox of `record.originKey`; resolves once it has been dispatched. */
	route(record: InboundRecord): Promise<void>;
	/** Stops the lane's omp child after its running turn (the lane is closed). */
	stopWhenIdle(originKey: string): Promise<void>;
	/** Stops the lane's running turn for a pause: aborts and settles it; resolves with the re-read state. */
	pauseTurn(originKey: string): Promise<PauseCheck>;
	/** Dispatches the rows that piled up while the lane was held (the owner resumed it). */
	resumePending(originKey: string): Promise<void>;
	/** The lane child as the terminal hand-over (`jabbu-pocket lanes attach`) needs it. */
	session: LaneSessionOps;
	/** Whether the attaching CLI process still lives (test seam; default signal 0 on this machine). */
	pidAlive?: (pid: number) => boolean;
	/** Start time of the attaching CLI process, for the pid-reuse check (test seam; default the `/proc` read). */
	attachStartedAt?: (pid: number) => number | undefined;
	/** Concurrent open lanes, read at every start (config `lanes.maxConcurrent`, live on reload); absent or `undefined` → `DEFAULT_MAX_LANES`. */
	maxLanes?: () => number | undefined;
	/** Freeze switch (`<home>/FROZEN`): while it returns a state no lane starts. */
	frozen?: () => FreezeState | undefined;
	/** `<jabbu home>/lanes`: a closing lane's file evidence is copied to `<lanes>/<lane>/artifacts/<sha256>` before its worktree goes. */
	lanesDir?: string;
	/** Test seam; default checks the real git repository. */
	verify?: (evidence: ClaimEvidence, cwd: string, baseSha?: string, baseBranch?: string) => Promise<VerifyResult>;
	/** Test seam; default reads the lane's `git diff` from the merge-base with its base branch (`collectLaneDiff`). */
	collectDiff?: (laneCwd: string, range: LaneDiffRange, sha: string) => Promise<LaneDiff>;
	/** Test seam; default judges the claim's summary + diff. */
	integrity?: (input: IntegrityInput) => IntegrityRefusal[];
	/** Worktree creation and `[check: …]` runs on this machine (test seam; default `createTaskHostOps()`). */
	hostOps?: TaskHostOps;
	/** The approval card of an external PR publish, a forced lane start past a capacity/quota refusal and an integrity/inconclusive-check override (`ApprovalBroker.ask`, lane thread as `origin`). Absent: `PR 게시` and a forced start are refused, an override is not asked. */
	requestApproval?(request: {
		channel: string;
		summary: string;
		detail: ApprovalDetail;
		origin: ApprovalOrigin;
		signal: AbortSignal;
	}): Promise<ApprovalResult>;
	/** git and gh of an external PR publish (test seam; default the real programs). */
	prTools?: PrTools;
	/** `lanes.land` of the lane's repository and its denylist file (live config); absent or `ff`: the lane lands as always. */
	landMode?: (repo: string) => Promise<LaneLandMode | undefined>;
	/** Test seams of the PR landing (default: the real leak check, gitleaks and git). */
	prLandSeams?: PrLandSeams;
	/** Joins `<sessionsRoot>/<origin>/e1` the way `sessionDirFor` does (injected to keep this module free of origin.ts). */
	sessionDirFor: (originKey: string) => string;
	/** `taskAutoLand`, read at each close (a live setting); `undefined` → every closed lane waits for the owner. */
	autoLandPolicy?: () => AutoLandPolicy | undefined;
	/** Why auto-merge is held after an apply code rollback (`<home>/autoland.hold`); undefined = not held. */
	autoLandHold?: () => string | undefined;
	/** Whether the repository at `path` is one of `repos` (test seam; default the git common-directory comparison). */
	repoMatches?: (path: string, repos: readonly string[]) => Promise<boolean>;
	/** Lands a closed lane (test seam; default `createLaneLander` over real git and `hostOps.removeWorktree`). */
	land?: LandLane;
	/** Mentioned on cards that need the owner's decision: one id, or the owner's id on the lane's platform. */
	ownerUserId?: string | ((platform: ChatPlatform) => string | undefined);
	/** Whether the lane's session is in a turn (the claiming one still writes its report); landing/discard waits for it. Default: never busy. */
	laneBusy?: (originKey: string) => boolean;
	/** How the independent review (`taskAutoLand.review`) runs `omp -p`: the omp binary, safety floors, `<jabbu home>/reviews`. Absent: `inconclusive`. */
	reviewer?: Omit<LaneReviewDeps, "headOf" | "now">;
	/** `<jabbu home>/qa-worktrees`: the run QA's copies (leftovers removed at start). Absent: a QA policy finds no runner (`inconclusive`). */
	qaWorktreesDir?: string;
	/** The one review-or-QA slot, shared with the [TASK] gate (default: a slot of the manager's own). */
	gateSlot?: GateSlot;
	/** The QA's own slot (`createGateSlot(1)`), shared with the [TASK] gate's QA; default: `gateSlot`, so reviews and QAs still share one. */
	qaSlot?: GateSlot;
	/** Git for the Outcome card's change summary (test seam; default 10 seconds per call, `computeLaneChanges`). */
	changesGit?: GitRunner;
	/** `$JABBU_HOME/followups.jsonl`: a merged lane's non-blocking leftovers are appended there (`appendFollowups`); absent: none. */
	followupsFile?: string;
	/** The wiki result note of a landed lane (`src/wiki`): draft kept when a landing begins, written once `landed`. Absent: no note. */
	wikiNotes?: Pick<WikiNotes, "laneDraft" | "laneDropDraft" | "laneLanded">;
	/** Git for the core's rebase of a lane whose landing was not fast-forward (test seam; default `defaultGit`). */
	rebaseGit?: GitRunner;
	/** Git for the outside-land check of a `merged-not-pushed` lane (test seam; default `defaultGit`). */
	landGit?: GitRunner;
	/** `lanes.models`, read at each start (live setting). */
	laneModels?: () => LaneModelTiers | undefined;
	/** Minutes an owner question waits before its recommendation goes ahead; absent: the fallback is off. */
	ownerSilenceMinutes?: () => number;
	hostLoad?: Partial<HostLoadReader>; // Start-capacity memory reader test seam; a refusal throws, `force` passes.
	statfs?: StatfsReader;
	hostSessions?: SessionCeilingGate;
	quotaRefusal?: QuotaRefusalCheck;
	/** Config `hostTools.extraDenyCommands`, read at every lane brief gate (live on reload). */
	extraDenyCommands?: () => readonly string[] | undefined;
}
export type { LaneAttachOutcome };
