// 레인 세션의 수명주기(멈춤·재개·터미널 인계·인수·세션 파일 선택)를 맡는다. manager.ts의 줄 수 래칫 안에서
// 이 주제를 나눠 둔다.
import { sessionToResume } from "../core/mailbox";
import { processStartedAt } from "../proc-start";
import type { LaneAttach, LaneLand, LaneMeta } from "../store/lane-meta";
import type { LaneRow, LaneStatus } from "../store/lane-rows";
import { changedFilesSince, existingSessionFile, fileSize, headOf, sessionDelta } from "./attach";
import { laneSessionActionId } from "./card";
import { laneCost } from "./cost";
import { unansweredRemedies } from "./integrity-approval";
import type { LaneAttachOutcome } from "./manager-session";
import { detachSummary } from "./manager-text";
import { editCard, ownerOf, postInThread, postInThreadWith } from "./manager-thread-io";
import type { LaneManagerDeps, LaneRequestOutcome } from "./manager-types";
import { nextGuardOnResume } from "./proof-card-guard";
import { isCoreSteerId, OWNER_PAUSE_HELD } from "./status";
import { buildNotDonePrompt } from "./trigger";
import { defaultGit } from "./verify";

/** What the session lifecycle needs of its lane manager. */
export interface LifecycleCtx {
	deps: LaneManagerDeps;
	landing: Set<string>;
	attaching: Set<string>;
	discarding: ReadonlySet<string>;
	patchLand(name: string, patch: Partial<LaneLand>, entry?: { event: string; detail?: string; sha?: string }): LaneRow;
	claimStamp(lane: LaneRow): number;
	send(name: string, kind: string, text: string): Promise<boolean>;
	sync(row: LaneRow, reason: "transition" | "milestone" | "tick"): Promise<LaneRow>;
	spawn(lane: string, work: () => Promise<void>): void;
	dropReviewFiles(lane: LaneRow): void;
	abortChecks(name: string): void;
}

/** Stops, resumes and hands a lane's session over to (and back from) a terminal omp. */
export class LifecycleHost {
	readonly #ctx: LifecycleCtx;

	constructor(ctx: LifecycleCtx) {
		this.#ctx = ctx;
	}

	/**
	 * The owner stops this one lane (`멈춰` in the thread or the ⏸ button). The registry goes to `paused` first —
	 * everything downstream (steers, verdicts, the mailbox's dispatch hold) reads the row, so a restart keeps it —
	 * then the running turn is aborted. The answer is written only from state re-read after the stop: registry
	 * `paused`, no turn, the driver settled; anything still off is named, and the owner asking again retries the stop.
	 */
	async pause(
		name: string,
		by: "owner-message" | "button" | "integrity-unanswered",
		detail: string = by,
	): Promise<LaneRequestOutcome> {
		const { store, clock, log } = this.#ctx.deps;
		const lane = store.getLane(name);
		if (lane === undefined) return { handled: false, text: `레인을 찾지 못했습니다: ${name}` };
		// The discard removes the worktree this lane would be held in: the row stays as it is.
		if (this.#ctx.discarding.has(name))
			return {
				handled: false,
				text: "레인을 폐기하는 중이라 멈출 턴이 없습니다. 폐기에 실패하면 다시 말해 주세요.",
			};
		// A closed lane has no turn to stop: only its auto-merge is held; `머지해` and the buttons keep working.
		if (lane.status === "closed") {
			const land = lane.meta.land;
			if (land === undefined || (land.state !== "pending" && land.state !== "blocked"))
				return { handled: false, text: "이 레인은 이미 완료(closed)되어 멈출 턴이 없습니다." };
			if (this.#ctx.landing.has(name)) return { handled: false, text: "머지가 이미 진행 중이라 보류하지 못했습니다." };
			// An auto-merge that already began and waits for the lane's turn is withdrawn with it: the card asks again.
			const withdrawn = land.requestedBy === "auto";
			if (land.autoLandHeld === undefined || withdrawn) {
				const held = this.#ctx.patchLand(
					name,
					{ autoLandHeld: land.autoLandHeld ?? OWNER_PAUSE_HELD, ...(withdrawn ? { requestedBy: undefined } : {}) },
					{ event: "auto_land_held", detail: OWNER_PAUSE_HELD },
				);
				const cardTs = held.meta.land?.cardTs;
				if (withdrawn && cardTs !== undefined) {
					await editCard(this.#ctx.deps, held, cardTs, {
						kind: "ask",
						ownerUserId: ownerOf(this.#ctx.deps, held),
						skipped: [OWNER_PAUSE_HELD],
					});
				}
			}
			return {
				handled: true,
				text: "⏸ 레인이 이미 완료되어 멈출 턴이 없습니다. 자동 머지만 보류합니다 — `머지해`·`머지` 버튼은 계속 동작합니다.",
			};
		}
		if (lane.status !== "paused") {
			const paused = store.transitionLane(
				name,
				"paused",
				{ event: by === "integrity-unanswered" ? "integrity_unanswered" : "paused", detail },
				{ pausedFrom: lane.status, pausedAt: clock.now(), pausedBy: by },
			);
			log.info("lane_paused", { lane: name, from: lane.status, by });
			await this.#ctx.sync(paused, "transition");
		}
		// The lane's running `[check: …]` stops with it; the registry is `paused` already, so no late result is recorded.
		this.#ctx.abortChecks(name);
		// An owner asking again retries the stop itself: a first abort may not have taken.
		const check = await this.#ctx.deps.pauseTurn(lane.originKey);
		const wrong: string[] = [];
		if (store.getLane(name)?.status !== "paused") wrong.push("레인이 멈춘 상태가 아님");
		if (check.busy) wrong.push("턴이 아직 있음");
		if (!check.settled) wrong.push("omp가 아직 정리되지 않음");
		if (wrong.length > 0) {
			log.warn("lane_pause_unconfirmed", { lane: name, ...check, status: store.getLane(name)?.status });
			return {
				handled: true,
				text: `⚠️ 멈추지 못했습니다: ${wrong.join(" · ")} — 레인은 멈춘 상태로 두었습니다. 다시 말하면 다시 멈춥니다.`,
			};
		}
		return { handled: true, text: "⏸ 멈췄습니다 (확인: 레인 멈춤 · 턴 없음 · omp 정리됨)" };
	}

	/** The owner gives the lane back (`계속`/▶), the only way out of `paused`: back to where it was (an unanswered integrity hold goes to `working` with the fix list), the answer from the re-read registry. */
	async resume(name: string, by: "owner-message" | "button" | "attach"): Promise<LaneRequestOutcome> {
		const { store, log } = this.#ctx.deps;
		const lane = store.getLane(name);
		if (lane?.status !== "paused")
			return { handled: false, text: `멈춘 레인이 아닙니다 (${lane?.status ?? "레인 없음"}).` };
		// A terminal omp writes the session now: a child started beside it would tangle the file.
		if (lane.meta.attach !== undefined) {
			return {
				handled: false,
				text: `터미널 omp가 이 레인 세션을 쓰는 중입니다 (pid ${lane.meta.attach.pid}) — 터미널을 끝내면 돌아옵니다.`,
			};
		}
		// A held owner message answers a pending claim as `onOwnerMessage` would: back to working, claim void.
		const answered = store
			.listInbound({ originKey: lane.originKey, state: "pending" })
			.some((row) => !isCoreSteerId(row.platformMessageId));
		const unanswered = lane.meta.pausedBy === "integrity-unanswered";
		const from = lane.meta.pausedFrom;
		const back: LaneStatus =
			(from === "done-claimed" || from === "not-done") && !answered && !unanswered ? from : "working";
		const patch: Partial<LaneMeta> = {
			pausedFrom: undefined,
			pausedAt: undefined,
			pausedBy: undefined,
			sessionChoices: undefined,
			guard: nextGuardOnResume(lane.meta),
		};
		// The time held by a pause is not the owner's silence: the question's window starts again at the resume.
		const asked = lane.meta.ownerQuestion;
		if (asked && asked.fallbackAt === undefined)
			patch.ownerQuestion = { ...asked, askedAt: this.#ctx.deps.clock.now() };
		if (back === "done-claimed" && lane.meta.claim !== undefined) {
			const claimedAt = this.#ctx.claimStamp(lane);
			patch.claim = { ...lane.meta.claim, claimedAt };
			patch.lastClaimedAt = claimedAt;
		} else if (lane.meta.pausedFrom === "done-claimed") patch.claim = undefined;
		const resumed = store.transitionLane(name, back, { event: "resumed", detail: by }, patch);
		log.info("lane_resumed", { lane: name, to: back, by });
		await this.#ctx.sync(resumed, "transition");
		await this.#ctx.deps.resumePending(lane.originKey);
		// The resume word follows the held messages (a freeze holds it). A terminal hand-back sends none (its turns are
		// in the session), nor does a pending claim (a nudge would start a turn the verdict does not need).
		const frozen = this.#ctx.deps.frozen?.() !== undefined;
		let steerSent = true;
		if (frozen && !unanswered) log.warn("lane_send_held_frozen", { lane: name });
		else if (by !== "attach" && back !== "done-claimed")
			steerSent = await this.#ctx.send(
				name,
				unanswered ? "not-done" : "resume",
				unanswered
					? buildNotDonePrompt(unansweredRemedies(lane))
					: "[jabbu] 오너가 재개했습니다. 멈추기 전 작업을 이어 하세요.",
			);
		if (!steerSent) log.warn("lane_resume_send_failed", { lane: name });
		if (store.getLane(name)?.status === "paused")
			return { handled: true, text: "⚠️ 재개하지 못했습니다: 레인이 여전히 paused입니다." };
		return {
			handled: true,
			text: `▶ 재개했습니다${frozen && unanswered ? " — 동결 중이라 고칠 점은 동결이 풀리면 워커에게 갑니다" : frozen ? " — 동결 중이라 재개 안내는 보내지 않았습니다. 동결이 풀린 뒤 이 스레드에 지시를 쓰세요" : steerSent ? "" : " — ⚠️ 재개 안내는 보내지 못했습니다. 이 스레드에 직접 지시하세요"}`,
		};
	}

	/**
	 * `jabbu-pocket lanes attach`: hands the lane's session to a terminal omp. The file is read first — the one the running
	 * child has open, else the one the next child would resume — then the lane is held (`paused`, registry `attach`, so no
	 * child starts and thread messages wait), its turn is aborted (`wait`: awaited instead) and the child stopped. The
	 * caller resumes exactly that file; `detach` (or the orphan check of `tick`) gives the lane back.
	 */
	async attach(name: string, request: { pid: number; wait: boolean; keepPaused: boolean }): Promise<LaneAttachOutcome> {
		const { store, clock, log, session } = this.#ctx.deps;
		const lane = store.getLane(name);
		if (lane === undefined) return { ok: false, error: `no lane named ${name}` };
		if (lane.status === "closed") return { ok: false, error: `lane ${name} is closed; nothing runs to hand over` };
		if (lane.meta.attach !== undefined || this.#ctx.attaching.has(name))
			return { ok: false, error: `lane ${name} is already attached (pid ${lane.meta.attach?.pid ?? "?"})` };
		// Marked before the first await: a second attach arriving meanwhile is refused by the check above.
		this.#ctx.attaching.add(name);
		try {
			const origin = store.getOrigin(lane.originKey);
			const candidate = (await session.openFile(lane.originKey)) ?? (origin ? sessionToResume(origin) : undefined);
			const sessionFile = existingSessionFile(candidate);
			if (sessionFile === undefined) return { ok: false, error: `lane ${name} has no session file yet` };
			const head = await headOf(this.#ctx.deps.changesGit ?? defaultGit, lane.cwd);
			// A discard may have started (or already closed the lane) during these reads.
			if (this.#ctx.discarding.has(name) || store.getLane(name)?.status === "closed")
				return { ok: false, error: `lane ${name} is being discarded or already closed; nothing was handed over` };
			const now = clock.now();
			const attach: LaneAttach = {
				pid: request.pid,
				at: now,
				pidStartedAt: (this.#ctx.deps.attachStartedAt ?? processStartedAt)(request.pid),
				sessionFile,
				size: fileSize(sessionFile),
				...(head === undefined ? {} : { head }),
				wasPaused: lane.status === "paused",
				keepPaused: request.keepPaused,
			};
			// Held before the child stops: a message arriving in between waits, and no child starts for a command.
			const held =
				lane.status === "paused"
					? store.patchLane(
							name,
							{ event: "attached", detail: String(request.pid) },
							{ attach, sessionChoices: undefined },
						)
					: store.transitionLane(
							name,
							"paused",
							{ event: "attached", detail: String(request.pid) },
							{ pausedFrom: lane.status, pausedAt: now, pausedBy: "attach", attach, sessionChoices: undefined },
						);
			if (request.wait) await session.whenTurnEnds(lane.originKey);
			else await this.#ctx.deps.pauseTurn(lane.originKey);
			await session.release(lane.originKey);
			if (session.childRunning(lane.originKey)) {
				log.warn("lane_attach_child_running", { lane: name });
				return {
					ok: false,
					error: `lane ${name}'s omp child did not stop; the core takes the lane back within a minute`,
				};
			}
			// What the stopped turn still wrote belongs to the lane, not to the terminal's summary.
			store.patchLane(name, undefined, { attach: { ...attach, size: fileSize(sessionFile) } });
			log.info("lane_attached", { lane: name, pid: request.pid, wait: request.wait, file: sessionFile });
			await this.#ctx.sync(store.getLane(name) ?? held, "transition");
			await postInThread(
				this.#ctx.deps,
				held,
				"🖥 오너가 터미널 omp에서 이 레인을 넘겨받았습니다 — 이 스레드 메시지는 터미널을 끝낸 뒤 전달합니다.",
			);
			return { ok: true, sessionFile, cwd: lane.cwd, sessionDir: lane.sessionDir };
		} finally {
			this.#ctx.attaching.delete(name);
		}
	}

	/**
	 * The terminal omp ended (`by: "cli"`) or its `jabbu-pocket lanes attach` process is gone (`"orphan"`): the attached file is
	 * pinned as the file the next child resumes — no new epoch, no child started here (the next message starts it
	 * through the mailbox) — and the lane is resumed unless it was paused before, `--keep-paused` was given, or the
	 * terminal left new session files (`newFiles`, listed by the CLI): then it stays paused and the owner picks the file.
	 */
	async detach(
		name: string,
		request: { sessionFile: string; newFiles: readonly string[]; by: "cli" | "orphan" },
	): Promise<LaneRequestOutcome> {
		const { store, log } = this.#ctx.deps;
		const lane = store.getLane(name);
		const attach = lane?.meta.attach;
		if (lane === undefined || attach === undefined) return { handled: false, text: `lane ${name} is not attached` };
		if (this.#ctx.attaching.has(name)) return { handled: false, text: `lane ${name} is still being handed over` };
		if (request.sessionFile !== attach.sessionFile) {
			return {
				handled: false,
				text: `lane ${name} was handed over as ${attach.sessionFile}, not ${request.sessionFile}`,
			};
		}
		store.pinSessionFile(lane.originKey, attach.sessionFile);
		const newFiles = request.newFiles.filter((file) => file !== attach.sessionFile);
		const stay = newFiles.length > 0 || attach.keepPaused || attach.wasPaused;
		const choices =
			newFiles.length > 0
				? { files: [attach.sessionFile, ...newFiles], resume: !attach.keepPaused && !attach.wasPaused }
				: undefined;
		const back = store.patchLane(
			name,
			{ event: "detached", detail: request.by },
			{ attach: undefined, ...(choices === undefined ? {} : { sessionChoices: choices }) },
		);
		log.info("lane_detached", { lane: name, by: request.by, newFiles: newFiles.length, stay });
		const delta = sessionDelta(attach.sessionFile, attach.size);
		const changed = await changedFilesSince(this.#ctx.deps.changesGit ?? defaultGit, lane.cwd, attach.head);
		let cost: { usd: number; calls: number } | undefined;
		try {
			const totals = await laneCost(lane);
			cost = { usd: totals.costTotal, calls: totals.calls };
		} catch (error) {
			log.warn("lane_cost_failed", { lane: name, error: String(error) });
		}
		const summary = detachSummary(delta.turns, changed, delta.costUsd, request.by === "orphan", cost);
		if (choices !== undefined) {
			await this.#ctx.sync(back, "transition");
			const buttons = choices.files.map((_file, index) => ({
				actionId: laneSessionActionId(name, index),
				label: index === 0 ? "원래 파일" : `새 파일 ${index}`,
				value: name,
			}));
			const list = choices.files
				.map((file, index) => `${index === 0 ? "원래" : `새 ${index}`}: \`${file}\``)
				.join("\n");
			await postInThreadWith(this.#ctx.deps, back, {
				text: `${summary}\n터미널에서 새 세션 파일이 생겼습니다. 레인은 멈춘 채 원래 파일에 고정했습니다 — 이어 쓸 파일을 고르세요.\n${list}`,
				buttons,
			});
			return { handled: true, text: summary };
		}
		if (stay) {
			await this.#ctx.sync(back, "transition");
			await postInThread(
				this.#ctx.deps,
				back,
				`${summary}\n레인은 멈춘 채로 두었습니다 — \`계속\`이나 ▶ 재개로 다시 맡깁니다.`,
			);
			return { handled: true, text: summary };
		}
		const resumed = await this.resume(name, "attach");
		await postInThread(
			this.#ctx.deps,
			back,
			`${summary}\n${resumed.text} — 다음 메시지부터 같은 세션 파일을 이어 씁니다.`,
		);
		return { handled: true, text: summary };
	}

	/** The owner picked the session file a lane continues after a terminal hand-back that left new files. */
	async pickSession(name: string, index: number): Promise<LaneRequestOutcome> {
		const { store, log } = this.#ctx.deps;
		const lane = store.getLane(name);
		const choices = lane?.meta.sessionChoices;
		const file = choices?.files[index];
		if (lane === undefined || choices === undefined || file === undefined)
			return { handled: false, text: "고를 세션 파일이 없습니다 (이미 골랐거나 재개됨)." };
		store.pinSessionFile(lane.originKey, file);
		store.patchLane(name, { event: "session_picked", detail: file }, { sessionChoices: undefined });
		log.info("lane_session_picked", { lane: name, file });
		if (!choices.resume)
			return { handled: true, text: `이어 쓸 파일을 \`${file}\`로 정했습니다 — 레인은 멈춘 채입니다.` };
		const resumed = await this.resume(name, "attach");
		return { handled: true, text: `이어 쓸 파일을 \`${file}\`로 정했습니다. ${resumed.text}` };
	}
}
