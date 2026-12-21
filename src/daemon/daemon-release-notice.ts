// New-release notice: once a day the daemon asks the checkout's `origin` for its stable release tags and, when one is
// newer than the running version and not yet announced, posts one notice with an update button to the owner's notice
// target without a model turn (I27). The notice only tells; the owner's click (or `jb update`) installs, through the
// same detached run as `!restart` (`RestartLauncher`, kind `update`). A tag the code rollback came from is never announced.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PRIVATE_DURABLE, writeFileAtomic } from "../atomic-write";
import { threadRefOf } from "../core/normalize";
import { GIT_TIMEOUT_MS, readCodeRollbackJournal } from "../ops/apply";
import {
	isNewerVersion,
	newestStableRelease,
	RELEASE_CHECK_EVERY_MS,
	RELEASE_CHECK_FIRST_MS,
	RELEASE_CHECK_RETRY_MS,
	RELEASE_NOTICE_FILE,
	releaseNoticeText,
	releasePageUrl,
	releaseUpdateActionId,
} from "../ops/release-notice";
import type { Runner, RunResult } from "../ops/run-types";
import { type DaemonContext, ownerTarget } from "./daemon-context";

/** What the check runs against; absent in `DaemonOptions` (tests) means no check and no request at all. */
export interface ReleaseCheckDeps {
	/** The checkout the daemon runs from: its `package.json` version is the running one, its `origin` is asked. */
	repoDir: string;
	/** PATH for git (`applyPathEnv`). */
	pathEnv: string;
	run: Runner;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class DaemonReleaseNotice {
	readonly #ctx: DaemonContext;
	readonly #deps: ReleaseCheckDeps | undefined;
	/** Wall time of the next check; set by the first tick to `RELEASE_CHECK_FIRST_MS` after it. */
	#nextAt: number | undefined;
	#queue: Promise<void> = Promise.resolve();
	#busy = false;

	constructor(ctx: DaemonContext, deps: ReleaseCheckDeps | undefined) {
		this.#ctx = ctx;
		this.#deps = deps;
	}

	/** Every sweep: starts a background check when one is due; `releaseNotice: false` makes no request. */
	maybeTick(): void {
		const deps = this.#deps;
		if (deps === undefined || this.#ctx.options.config.releaseNotice === false || this.#busy) return;
		const now = this.#ctx.clock.now();
		if (this.#nextAt === undefined) {
			this.#nextAt = now + RELEASE_CHECK_FIRST_MS;
			return;
		}
		if (now < this.#nextAt) return;
		this.#busy = true;
		this.#queue = this.#check(deps)
			.catch((error: unknown) => {
				this.#ctx.log.warn("release_check_failed", { error: errorText(error) });
				return false;
			})
			.then((settled) => {
				this.#nextAt = now + (settled ? RELEASE_CHECK_EVERY_MS : RELEASE_CHECK_RETRY_MS);
			})
			.finally(() => {
				this.#busy = false;
			});
	}

	/** Resolves when a running check is over (the shutdown waits before the ledger closes). */
	idle(): Promise<void> {
		return this.#queue;
	}

	/** One check; false when it should run again soon (git or the post failed). */
	async #check(deps: ReleaseCheckDeps): Promise<boolean> {
		const { log } = this.#ctx;
		const git = (...args: string[]) =>
			deps.run(["git", "-C", deps.repoDir, ...args], { env: { PATH: deps.pathEnv }, timeoutMs: GIT_TIMEOUT_MS });
		const pkg = JSON.parse(readFileSync(join(deps.repoDir, "package.json"), "utf8")) as { version?: unknown };
		if (typeof pkg.version !== "string") throw new Error("package.json has no version");
		const current = pkg.version;
		const listed = await git("ls-remote", "--tags", "origin", "v*");
		if (listed.code !== 0) {
			log.warn("release_check_failed", { rc: listed.code, error: listed.stderr.trim() });
			return false;
		}
		const newest = newestStableRelease(listed.stdout);
		if (newest === undefined || !isNewerVersion(newest.tag, current)) return true;
		const statePath = join(this.#ctx.options.config.homeDir, RELEASE_NOTICE_FILE);
		const announced = this.#announced(statePath);
		if (announced !== undefined && !isNewerVersion(newest.tag, announced)) return true;
		if (await this.#rolledBackFrom(newest.commit, git)) {
			log.info("release_notice_skipped_rollback", { tag: newest.tag });
			return true;
		}
		const remote = await git("remote", "get-url", "origin");
		const url = remote.code === 0 ? releasePageUrl(remote.stdout, newest.tag) : undefined;
		if (!(await this.#post(releaseNoticeText(current, newest.tag, url), newest.tag))) {
			log.warn("release_notice_post_failed", { tag: newest.tag });
			return false;
		}
		writeFileAtomic(statePath, `${JSON.stringify({ announced: newest.tag })}\n`, PRIVATE_DURABLE);
		log.info("release_notice_sent", { current, tag: newest.tag });
		return true;
	}

	/** Posts the notice with its update button to the owner's notice target; false when there is none or the post failed. */
	async #post(text: string, tag: string): Promise<boolean> {
		const owner = ownerTarget(this.#ctx, "release_notice");
		const route = owner === undefined ? undefined : this.#ctx.channels.forConversation(owner.channel);
		if (route === undefined) return false;
		try {
			await route.port.post(route.target, {
				text,
				buttons: [{ actionId: releaseUpdateActionId(tag), label: "⬆️ 업데이트", value: text, style: "primary" }],
			});
			return true;
		} catch (error) {
			this.#ctx.log.warn("release_notice_post_error", { error: errorText(error) });
			return false;
		}
	}

	/** The tag already announced; undefined without a readable record (a damaged one is logged and announced over). */
	#announced(statePath: string): string | undefined {
		let text: string;
		try {
			text = readFileSync(statePath, "utf8");
		} catch (error) {
			if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
			this.#ctx.log.warn("release_notice_state_unreadable", { error: errorText(error) });
			return undefined;
		}
		try {
			const parsed = JSON.parse(text) as { announced?: unknown };
			return typeof parsed.announced === "string" ? parsed.announced : undefined;
		} catch (error) {
			this.#ctx.log.warn("release_notice_state_unreadable", { error: errorText(error) });
			return undefined;
		}
	}

	/** Whether the checkout's code rollback came from `commit` (`jb update` refuses that tag too). */
	async #rolledBackFrom(commit: string, git: (...args: string[]) => Promise<RunResult>): Promise<boolean> {
		const gitDir = await git("rev-parse", "--absolute-git-dir");
		if (gitDir.code !== 0) return false;
		try {
			return readCodeRollbackJournal(gitDir.stdout.trim())?.head === commit;
		} catch (error) {
			this.#ctx.log.warn("release_notice_rollback_unreadable", { error: errorText(error) });
			return false;
		}
	}
}

/** One click on the notice's update button (the adapter and the sink already refused every user but the owner). */
export interface ReleaseUpdateClick {
	channel?: string | undefined;
	messageTs?: string | undefined;
	/** The button's value: the notice text. */
	value?: string | undefined;
	/** The stable release tag pinned on the button action id; absent on legacy untagged notices. */
	tag?: string | undefined;
	replyEphemeral?: ((text: string) => void) | undefined;
}

/** Starts the update for `origin`, reporting under `threadRef`: `RestartLauncher.launch` with kind `update`. */
export type ReleaseUpdateLaunch = (
	origin: string,
	threadRef: string,
	tag?: string,
) => Promise<{ text: string; launched: boolean }>;

/**
 * The update button: launches `update` with the notice message as the report thread. Launched, the notice is redrawn
 * with the answer and without the button (a second click has nothing to press); refused, only the owner sees why.
 */
export async function handleReleaseUpdateClick(
	ctx: DaemonContext,
	launch: ReleaseUpdateLaunch,
	click: ReleaseUpdateClick,
): Promise<void> {
	const { channel, messageTs } = click;
	if (channel === undefined || messageTs === undefined) return;
	const route = ctx.channels.forConversation(channel);
	if (route === undefined) return;
	const platform = route.port.platform;
	// The report origin names the conversation the notice sits in: the owner's DM, or a channel (alert channel, `!home`).
	const kind = ctx.store?.getOrigin(`${platform}/dm/${channel}`) === undefined ? "ch" : "dm";
	const answer = await launch(`${platform}/${kind}/${channel}`, threadRefOf(channel, messageTs), click.tag);
	if (answer.launched && click.value !== undefined) {
		try {
			await route.port.edit(
				{ platform, conversationId: channel, messageId: messageTs },
				{ text: `${click.value}\n${answer.text}`, buttons: [] },
			);
			return;
		} catch (error) {
			ctx.log.warn("release_notice_edit_failed", { error: errorText(error) });
		}
	}
	click.replyEphemeral?.(answer.text);
}
