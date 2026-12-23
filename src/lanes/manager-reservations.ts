// 예약(`jabbu_work_start`의 `after`)의 등록·시작·취소·만료와 tick의 예약 처리를 맡는다. manager.ts의 줄 수 래칫 안에서
// 이 주제를 나눠 둔다.
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { frozenMessage } from "../ops/freeze";
import { redact } from "../redact";
import type { LaneReservation, LaneRow } from "../store/lane-rows";
import type { BorrowThreadRequest } from "./borrow-thread";
import { unmention } from "./chat-text";
import { redactCriterion } from "./docs";
import { EXPIRY_UNANNOUNCED, LaneInputError, STATE_TEXT } from "./manager-constants";
import { type LaneReservationMessage, postLaneReservation } from "./manager-result";
import { slugify } from "./manager-text";
import { ownerOfThread } from "./manager-thread-io";
import type { LaneManagerDeps, LaneRequestOutcome } from "./manager-types";
import { claimRecoveryLane } from "./recovery-match";
import {
	blockerMessage,
	blockerSignature,
	buildReservationReadyMessage,
	expiredNotice,
	judgeAfter,
	RESERVATION_AFTER_MAX,
	RESERVATION_TTL_MS,
} from "./reservations";
import { type RepoMatcher, sameRepo } from "./same-repo";
import { parseStartArgs } from "./start-args";
import { normalizeLaneTitle } from "./trigger-format";
import { resolveLaneRepo } from "./worktree";

/** `LaneManager.start`'s arguments (the same shape): a reservation freezes them and hands them back to `start`. */
export interface LaneStartInput {
	title: string;
	cwd: string;
	brief?: string | undefined;
	channel: string;
	acceptance?: unknown;
	risk?: unknown;
	/** Repository-relative globs the claim's changes must stay inside (`parseLaneScope`); absent: no check. */
	scope?: unknown;
	/** A `lanes.models` tier; absent: the bot's default model. */
	model?: unknown;
	/** One line on why that tier (masked, one line); blank or absent keeps the default wording. */
	tierReason?: unknown;
	/** The judge's confidence in the tier, 0..1; anything else is a refusal. */
	tierConfidence?: unknown;
	/** The conversation that started the lane (`meta.parentOrigin`, read by the request trace). */
	parentOrigin?: string;
	/** The lane's work goes out as a GitHub PR (`parseExternalPrInput`); absent: an ordinary lane. */
	externalPr?: unknown;
	/** The workflow the starter chose (`workflowChoice`); absent: no keyword line on the first prompt. */
	workflow?: unknown;
	/** The owner ordered forcing past a tight host: a refusal passes only on an owner-card confirmation (the load warning still shows). */
	force?: boolean;
	/** An open lane of the same conversation, title and path is returned (`reused`) instead of starting another. */
	reuseOpen?: boolean;
	/** `parentOrigin`'s own thread, borrowed instead of opening a sibling when free (`claimBorrowedThread`). */
	borrowThread?: BorrowThreadRequest;
	host?: unknown; // Work lanes are always local: a host other than blank or "local" is refused (`parseStartArgs`).
}

/** A reservation's arguments: `start`'s without thread borrowing or a forced start. */
export type LaneReserveArgs = Omit<LaneStartInput, "force" | "borrowThread">;

/** The frozen start arguments read back as `start` takes them (`reserve` stored them after `parseStartArgs`). */
function startInputOf(stored: Record<string, unknown>): LaneStartInput {
	const { title, cwd, channel } = stored;
	if (typeof title !== "string" || typeof cwd !== "string" || typeof channel !== "string")
		throw new LaneInputError("예약에 저장된 시작 인자가 손상됐습니다 (title·cwd·channel).");
	return {
		title,
		cwd,
		channel,
		brief: typeof stored.brief === "string" ? stored.brief : undefined,
		acceptance: stored.acceptance,
		risk: stored.risk,
		scope: stored.scope,
		model: stored.model,
		tierReason: stored.tierReason,
		tierConfidence: stored.tierConfidence,
		externalPr: stored.externalPr,
		workflow: stored.workflow,
		host: stored.host,
	};
}

/** `jabbu_work_start` with `after`: the start arguments to freeze. */
export interface LaneReserveInput {
	args: LaneReserveArgs;
	after: unknown;
	originKey: string;
	threadRef: string | undefined;
}

/** What the reservations need of their lane manager. */
export interface ReservationCtx {
	deps: LaneManagerDeps;
	/** Whether two worktrees belong to the same repository (`#repoMatches`). */
	matcher: RepoMatcher;
	/** Starts the frozen lane (nothing borrowed, nothing forced). */
	start(input: LaneStartInput): Promise<LaneRow>;
}

/** Stores, starts, cancels and expires lanes that wait for other lanes (`after`). */
export class ReservationHost {
	readonly #ctx: ReservationCtx;
	/** Reservations whose ▶ is inside `start` in this process: a `started` row without a lane is not an orphan yet. */
	readonly #starting = new Set<number>();

	constructor(ctx: ReservationCtx) {
		this.#ctx = ctx;
	}

	/**
	 * `jabbu_work_start` with `after`: stores the start arguments instead of starting a lane. Refused (`LaneInputError`, nothing stored) for an argument `start` would refuse, for a
	 * prerequisite that is missing, in another repository, without a worktree (made before lanes had one) or already
	 * discarded, for a repeated one, one named like the lane itself, or more than
	 * `RESERVATION_AFTER_MAX`. `args` is `start`'s input without `parentOrigin` (that is `originKey`) or `force`
	 * (a reservation never freezes an override: ▶ is judged by the host at click time).
	 */
	async reserve(input: LaneReserveInput): Promise<LaneReservation> {
		const { store, clock } = this.#ctx.deps;
		const { args } = input;
		const names = Array.isArray(input.after)
			? input.after.map((name) => (typeof name === "string" ? name.trim() : ""))
			: [];
		if (names.length < 1 || names.length > RESERVATION_AFTER_MAX || names.some((name) => name === ""))
			throw new LaneInputError(`after는 선행 레인 이름 1~${RESERVATION_AFTER_MAX}개여야 합니다.`);
		if (new Set(names).size !== names.length) throw new LaneInputError("after에 같은 레인이 두 번 들어 있습니다.");
		const { title, titleHash } = normalizeLaneTitle(args.title);
		if (title === "") throw new LaneInputError("작업 제목이 비어 있습니다.");
		parseStartArgs(args, this.#ctx.deps.laneModels?.(input.originKey));
		if (names.includes(slugify(title)))
			throw new LaneInputError(
				`선행 레인 ${slugify(title)}은 이 예약의 레인과 같은 이름입니다 (순환): 제목을 바꾸세요.`,
			);
		if (!isAbsolute(args.cwd)) throw new LaneInputError(`프로젝트 경로는 절대경로여야 합니다: ${args.cwd}`);
		let cwd: string;
		try {
			cwd = realpathSync(args.cwd);
			if (!statSync(cwd).isDirectory()) throw new Error("not a directory");
		} catch {
			throw new LaneInputError(`프로젝트 경로가 디렉터리가 아니거나 없습니다: ${args.cwd}`);
		}
		const found = await resolveLaneRepo(cwd);
		if (!found.ok) throw new LaneInputError(found.problem);
		const { repo } = found.value;
		for (const name of names) {
			const lane = store.getLane(name);
			if (lane === undefined) throw new LaneInputError(`선행 레인을 찾을 수 없습니다: ${name}`);
			if (lane.meta.repo === undefined)
				throw new LaneInputError(`선행 레인 ${name}은 worktree 도입 전 레인이라 선행으로 쓸 수 없습니다.`);
			if (!(await sameRepo(lane.meta.repo, repo, this.#ctx.matcher)))
				throw new LaneInputError(`선행 레인 ${name}은 다른 저장소의 레인입니다.`);
			if (lane.meta.land?.state === "discarded") throw new LaneInputError(`선행 레인 ${name}은 이미 폐기됐습니다.`);
		}
		if (input.threadRef === undefined) throw new LaneInputError("예약을 올릴 대화를 찾지 못했습니다.");
		const frozen = this.#ctx.deps.frozen?.();
		if (frozen !== undefined) throw new LaneInputError(frozenMessage(frozen));
		const reservation = store.insertLaneReservation({
			originKey: input.originKey,
			threadRef: input.threadRef,
			repo,
			after: names,
			startArgs: {
				...args,
				title,
				...(titleHash === undefined ? {} : { titleHash }),
				...(args.brief === undefined ? {} : { brief: redact(args.brief) }),
				...(typeof args.tierReason === "string" ? { tierReason: redact(args.tierReason) } : {}),
				// Masked before `stripAcPrefix` so a bare "AC-1:" or "AC-1: AC-2: foo" survives the later reparse.
				...(args.acceptance === undefined
					? {}
					: { acceptance: (args.acceptance as string[]).map((text, index) => redactCriterion(text, index)) }),
			},
			expiresAt: clock.now() + RESERVATION_TTL_MS,
		});
		this.#ctx.deps.log.info("lane_reserved", { reservation: reservation.id, after: names.join(","), title });
		return reservation;
	}

	/** ▶ 시작: the prerequisites and the expiry are read again, then the frozen arguments go to `start`. */
	async startReservation(id: number): Promise<LaneRequestOutcome> {
		const { store, clock, log } = this.#ctx.deps;
		const reservation = store.getLaneReservation(id);
		if (reservation === undefined) return { handled: false, text: `예약 #${id}을 찾을 수 없습니다.` };
		if (reservation.state !== "ready") {
			return {
				handled: false,
				text:
					reservation.state === "waiting"
						? `예약 #${id}은 아직 선행이 반영되지 않았습니다.`
						: `예약 #${id}은 이미 ${STATE_TEXT[reservation.state]} 상태입니다.`,
			};
		}
		if (clock.now() >= reservation.expiresAt) {
			await this.#expireReservation(reservation);
			return { handled: false, text: `예약 #${id}은 만료됐습니다.` };
		}
		if (!judgeAfter(reservation.after, (name) => store.getLane(name)).ready) {
			store.moveLaneReservation(id, ["ready"], "waiting");
			return {
				handled: false,
				text: `예약 #${id}의 선행 ${reservation.after.join(", ")}이 더는 반영 상태가 아닙니다. 다시 기다립니다.`,
			};
		}
		// One click wins: a second one finds the reservation already `started`.
		if (!store.moveLaneReservation(id, ["ready"], "started"))
			return { handled: false, text: `예약 #${id}은 이미 시작 중입니다.` };
		this.#starting.add(id);
		try {
			const lane = await this.#ctx.start({
				...startInputOf(reservation.startArgs),
				parentOrigin: reservation.originKey,
			});
			store.moveLaneReservation(id, ["started"], "started", { laneName: lane.name });
			return { handled: true, text: `▶ 예약 #${id} 시작: 레인 \`${lane.name}\`` };
		} catch (error) {
			store.moveLaneReservation(id, ["started"], "ready");
			log.warn("lane_reservation_start_failed", { reservation: id, error: String(error) });
			return {
				handled: false,
				text: `예약 #${id}을 시작하지 못했습니다: ${unmention(error instanceof Error ? error.message : String(error))}`,
			};
		} finally {
			this.#starting.delete(id);
		}
	}

	/** ✖ 취소: a `waiting` or `ready` reservation is dropped. */
	cancelReservation(id: number): LaneRequestOutcome {
		const { store } = this.#ctx.deps;
		const reservation = store.getLaneReservation(id);
		if (reservation === undefined) return { handled: false, text: `예약 #${id}을 찾을 수 없습니다.` };
		if (!store.moveLaneReservation(id, ["waiting", "ready"], "cancelled"))
			return { handled: false, text: `예약 #${id}은 이미 ${STATE_TEXT[reservation.state]} 상태입니다.` };
		return { handled: true, text: `✖ 예약 #${id} 취소됨` };
	}

	/**
	 * Closes a `waiting` or `ready` reservation as `expired` and announces it. The notice stays owed (`notice`) until a
	 * post succeeds, so a failed post or an unresolved thread is tried again by the next tick (qa-x #71).
	 */
	async #expireReservation(reservation: LaneReservation): Promise<void> {
		const { store } = this.#ctx.deps;
		if (!store.moveLaneReservation(reservation.id, ["waiting", "ready"], "expired", { notice: EXPIRY_UNANNOUNCED }))
			return;
		await this.#announceExpiry(reservation);
	}

	async #announceExpiry(reservation: LaneReservation): Promise<void> {
		if (await this.#postReservation(reservation, { text: expiredNotice(reservation) }))
			this.#ctx.deps.store.moveLaneReservation(reservation.id, ["expired"], "expired", { notice: null });
	}

	/**
	 * A `started` reservation without its lane and not starting in this process was left by a process that died inside
	 * `start` (qa-x #70): the lane it opened, if its registry row exists, is recorded; otherwise it goes back to `ready`
	 * so the owner can click ▶ again or cancel. A start that died before its row leaves no lane the owner could use.
	 * The match is the frozen start args (brief, scope, acceptance) on top of title, repository and origin, and a lane
	 * already named by another `started` reservation is never handed out twice (r47 L-F6).
	 */
	#recoverStartedReservations(): void {
		const { store, log } = this.#ctx.deps;
		const started = store.listLaneReservations(["started"]);
		// A lane already named by another `started` reservation is taken: without this, the first matching row is
		// handed to every reservation with the same title (r47 L-F6).
		const claimed = new Set(started.flatMap((row) => (row.laneName === null ? [] : [row.laneName])));
		const lanes = store.listLanes();
		for (const reservation of started) {
			if (reservation.laneName !== null || this.#starting.has(reservation.id)) continue;
			const lane = claimRecoveryLane(reservation, lanes, claimed);
			const moved =
				lane === undefined
					? store.moveLaneReservation(reservation.id, ["started"], "ready")
					: store.moveLaneReservation(reservation.id, ["started"], "started", { laneName: lane.name });
			if (moved) log.warn("lane_reservation_recovered", { reservation: reservation.id, lane: lane?.name ?? "none" });
		}
	}

	/** Posts into the reservation's thread; false when the post failed (logged), so the caller tries again next tick. */
	async #postReservation(reservation: LaneReservation, message: LaneReservationMessage): Promise<boolean> {
		return postLaneReservation(this.#ctx.deps, reservation, message);
	}

	/**
	 * The tick's pass over `waiting` and `ready` reservations. Each one reads its prerequisites' registry rows again, so a
	 * landing, an outside merge and a lane without a worktree are judged by the same rule. Expired ones are closed and
	 * announced; `ready` ones wait for the owner's click.
	 */
	async tick(): Promise<void> {
		const { store, clock } = this.#ctx.deps;
		this.#recoverStartedReservations();
		for (const reservation of store.listLaneReservations(["expired"]))
			if (reservation.notice === EXPIRY_UNANNOUNCED) await this.#announceExpiry(reservation);
		for (const reservation of store.listLaneReservations(["waiting", "ready"])) {
			if (clock.now() >= reservation.expiresAt) {
				await this.#expireReservation(reservation);
				continue;
			}
			if (reservation.state !== "waiting") continue;
			const verdict = judgeAfter(reservation.after, (name) => store.getLane(name));
			if (verdict.ready) {
				// `ready` before the post: a click on the card must find the reservation startable; a failed post undoes it.
				if (!store.moveLaneReservation(reservation.id, ["waiting"], "ready", { notice: null })) continue;
				const card = buildReservationReadyMessage(reservation, ownerOfThread(this.#ctx.deps, reservation.threadRef));
				if (!(await this.#postReservation(reservation, card)))
					store.moveLaneReservation(reservation.id, ["ready"], "waiting");
				continue;
			}
			const signature = blockerSignature(verdict.blockers);
			if (signature === (reservation.notice ?? "")) continue;
			if (signature === "") {
				store.moveLaneReservation(reservation.id, ["waiting"], "waiting", { notice: null });
			} else if (await this.#postReservation(reservation, blockerMessage(reservation, verdict.blockers))) {
				store.moveLaneReservation(reservation.id, ["waiting"], "waiting", { notice: signature });
			}
		}
	}
}
