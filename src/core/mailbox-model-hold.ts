import { join } from "node:path";
import { cutCodePointSafe } from "../channel/text";
import type { Logger } from "../log";
import type { OmpEvent, OmpSessionDriver } from "../omp/driver";
import { type HealedSessionModel, healSessionModelFile, newestSessionFile } from "../omp/session-heal";
import type { SessionLeaseCheck } from "../omp/session-lease";
import { redact } from "../redact";
import type { Store } from "../store/db";
import type { OriginRow } from "../store/db-rows";
import { isRefusalFallbackReason, NON_SESSION_ROLES } from "./mailbox-fallback";
import { queuedModelKey } from "./mailbox-log-text";
import { clearPresetFailure, isPresetAbandoned, recordPresetFailure } from "./mailbox-session-guard";
import type { MailboxDeps } from "./mailbox-types";
import { parseFallbackSelector, parseModelSelector, splitListedModel, splitModel } from "./model-id";
import { originDirName } from "./origin-dir";
import { MONITOR_ORIGIN_PREFIX } from "./origin-prefixes";
import { expectedOriginSettings, type OriginSettingsDeps } from "./presets";

type ModelHoldKind = "conversation" | "work" | "monitor";
type HoldDeps = OriginSettingsDeps & Pick<MailboxDeps, "log" | "onTurnWarning">;
interface Fallback {
	from: string | undefined;
	to: string;
	reason: string | undefined;
}

const REASON_MAX = 120;

/** `provider/id` of a model selector: the `:thinking` suffix is dropped; `@vendor` stays (see `sameModelBase`). */
function baseOf(selector: string): string {
	return parseModelSelector(selector)?.model ?? selector.trim();
}

/**
 * Whether the model omp reports is the one the owner chose. Thinking levels are not compared; case is (model IDs are
 * case-sensitive); a provider or an `@vendor` route on one side only is ignored, and when both sides name one it must
 * match.
 */
export function sameModelBase(expected: string, active: string): boolean {
	const want = baseOf(expected);
	const got = baseOf(active);
	if (want === got) return true;
	const wantAt = want.indexOf("@");
	const gotAt = got.indexOf("@");
	const wantBase = wantAt === -1 ? want : want.slice(0, wantAt);
	const gotBase = gotAt === -1 ? got : got.slice(0, gotAt);
	if (wantBase !== gotBase) {
		const wantId = splitModel(wantBase);
		const gotId = splitModel(gotBase);
		if (wantId.model !== gotId.model) return false;
		if (wantId.provider !== undefined && gotId.provider !== undefined) return false;
	}
	// One side names no route: the route is ignored. Both sides name one: it must match.
	return wantAt === -1 || gotAt === -1 || want.slice(wantAt) === got.slice(gotAt);
}

/** The last `provider/id` a child of `originKey` reported for a chosen model written without its provider. */
export function seenModelCursorKey(originKey: string): string {
	return `model_seen:${originKey}`;
}

function oneLine(text: string | undefined): string {
	const flat = redact(text ?? "")
		.replace(/\s+/g, " ")
		.trim();
	return flat === "" ? "알 수 없음" : flat.length > REASON_MAX ? `${cutCodePointSafe(flat, REASON_MAX)}…` : flat;
}

/** A `!model` choice made while a turn ran, and the thread that made it (told when it cannot be applied). */
interface QueuedModel {
	model: string;
	threadRef: string;
}

export function writeQueuedModel(store: Pick<Store, "setCursor">, originKey: string, queued: QueuedModel): void {
	store.setCursor(queuedModelKey(originKey), JSON.stringify([queued.threadRef, queued.model]));
}

/** The origin's own waiting choice (never a channel's): it outlives a restart and a new epoch. */
export function readQueuedModel(store: Pick<Store, "getCursor">, originKey: string): QueuedModel | undefined {
	const raw = store.getCursor(queuedModelKey(originKey));
	if (raw === undefined) return undefined;
	const [threadRef, model]: string[] = JSON.parse(raw);
	return threadRef === undefined || model === undefined ? undefined : { model, threadRef };
}

/**
 * Gives the live child the waiting choice. It becomes the pin only once the child took it, so a restart before that
 * applies it again. A refusal drops it, tells its thread why, and leaves the old pin in force. The applied model.
 */
export async function applyQueuedModel(
	deps: Pick<MailboxDeps, "store" | "originKey" | "log" | "onTurnWarning">,
	driver: OmpSessionDriver,
): Promise<string | undefined> {
	const { store, originKey, log } = deps;
	const queued = readQueuedModel(store, originKey);
	if (queued === undefined) return undefined;
	let applied: string;
	try {
		applied = await driver.setModel(queued.model);
	} catch (error) {
		store.deleteCursor(queuedModelKey(originKey));
		log.warn("model_queued_apply_failed", { origin: originKey, model: queued.model, error: String(error) });
		const text = `⚠️ 예약한 모델 ${queued.model}(으)로 바꾸지 못했습니다. 원래 모델로 계속합니다. 이유: ${oneLine(error instanceof Error ? error.message : String(error))}`;
		deps.onTurnWarning?.({ originKey, threadRef: queued.threadRef, text, kind: "model" });
		return undefined;
	}
	store.setOriginSettings(originKey, { model: applied });
	clearPresetFailure(store, originKey, "model");
	store.deleteCursor(queuedModelKey(originKey));
	log.info("model_set", { origin: originKey, model: applied, queued: true });
	return applied;
}

/** The pinned model a heal found gone and the one standing in for it (`pinned|replacement`). */
function goneModelCursorKey(originKey: string): string {
	return `model_gone:${originKey}`;
}

/** The `provider/id` omp's restore failure names; omp writes it right after the words that say the model is gone. */
const FAILED_MODEL =
	/(?:could not restore model|model not found|unknown model|no such model):?\s+["']?([^\s"',]+\/[^\s"',]+)/i;

function holdNoticeText(expected: string, active: string): string {
	return redact(
		`⏸ 이 대화에 고정한 모델은 ${expected}인데 omp는 ${active}(으)로 돌고 있습니다. 대화를 멈췄고 글은 대기열에 있습니다. ` +
			`지금 모델을 그대로 쓰려면 \`!model ${active}\`, 정한 모델로 되돌리려면 \`!model ${expected}\`, 새 세션으로 가려면 \`!new\`를 보내세요.`,
	);
}

function fallbackNoticeText(fallback: Fallback, expected: string): string {
	return redact(
		`⚠️ 모델이 바뀌었습니다: ${fallback.from ?? "알 수 없음"} → ${fallback.to} (사유: ${oneLine(fallback.reason)}). ` +
			`오너가 정한 모델: ${expected}. 대화는 멈추지 않습니다.`,
	);
}

function mismatchNoticeText(expected: string, active: string): string {
	return redact(`⚠️ 오너가 정한 모델은 ${expected}인데 omp는 ${active}(으)로 돌고 있습니다. 대화는 멈추지 않습니다.`);
}

/**
 * One origin's "the model is not the one the owner chose" state. Only a conversation with a pinned model is held (new
 * turns wait; the rows stay pending); lanes, monitors and default-model-only conversations are told and go on.
 * The actual model comes from the child's open (`observeOpen`), `retry_fallback_applied` events and `!model`; nothing
 * here calls omp.
 */
export class ModelHold {
	readonly #deps: HoldDeps;
	readonly #kind: ModelHoldKind;
	#active: string | undefined;
	#expected: string | undefined;
	#threadRef: string | undefined;
	#explained: Fallback | undefined;
	#restoreAbandoned = false;
	/** The model chosen for the running child, as of its open or last `check`; the one a fallback replaces. */
	#chosen: string | undefined;
	/** `#chosen` when omp last fell back: the fallback stands only while that is still the choice. */
	#fallbackChosen: string | undefined;
	#held: { expected: string; active: string } | undefined;
	readonly #told = new Set<string>();

	constructor(deps: HoldDeps, kind: ModelHoldKind) {
		this.#deps = deps;
		this.#kind = kind;
	}

	#cursorKey(): string {
		return `model_hold:${this.#deps.originKey}`;
	}

	#warn(threadRef: string, text: string): void {
		this.#deps.onTurnWarning?.({ originKey: this.#deps.originKey, threadRef, text, kind: "model" });
	}

	#choice(): string | undefined {
		return expectedOriginSettings(this.#deps, this.#deps.store.getOrigin(this.#deps.originKey)).model;
	}

	/** Remembers the model in use; one the owner chose without naming its provider is kept for the limit hold. */
	#see(active: string): void {
		this.#active = active;
		const { store, originKey } = this.#deps;
		const chosen = this.#choice();
		if (chosen === undefined || chosen.includes("/") || !sameModelBase(chosen, active)) return;
		const key = seenModelCursorKey(originKey);
		if (store.getCursor(key) !== active) store.setCursor(key, active);
	}

	/** The child just opened: `active` is the model it reports after the chat-chosen settings were applied. */
	observeOpen(active: string | undefined): void {
		this.#active = undefined;
		this.#chosen = this.#choice();
		if (active !== undefined) this.#see(active);
		this.#explained = undefined;
		this.#restoreAbandoned = false;
	}

	/** The actual model reported by a turn-start read: remembers it without touching a held or explained state. */
	observeActive(model: string): void {
		this.#see(model);
	}

	/** A `!model` choice (or a refusal restore) took effect: the actual model is `model` and nothing explains a difference. */
	observeApplied(model: string): void {
		this.#see(model);
		this.#explained = undefined;
		this.#restoreAbandoned = false;
	}

	/**
	 * After `!model <x>`: when the child now reports the pinned model the choice took effect, so the hold ends. True if
	 * that lifted a hold (waiting rows can go out). A choice that failed or matched nothing changes nothing.
	 */
	observeChosen(pinned: string | null | undefined, actual: string | undefined): boolean {
		if (typeof pinned !== "string" || actual === undefined || !sameModelBase(pinned, actual)) return false;
		const lifted = this.#held !== undefined;
		this.observeApplied(actual);
		this.clear();
		return lifted;
	}

	/** The restore of a refusal fallback was given up: that fallback is no longer an explained switch. */
	observeRestoreAbandoned(): void {
		this.#explained = undefined;
		this.#restoreAbandoned = true;
	}

	/** Whether the active model is a fallback (omp switched or a refusal restore was abandoned) from the model still chosen: a turn-start sync must not override it. */
	alternativeActive(): boolean {
		return (this.#restoreAbandoned || this.#onFallback()) && this.#stillChosen(this.#fallbackChosen);
	}

	/** Whether the active model is the one omp said it fell back to. */
	#onFallback(): boolean {
		const explained = this.#explained;
		return explained !== undefined && this.#active !== undefined && sameModelBase(explained.to, this.#active);
	}

	/** Whether `model`, the choice of an earlier moment, is what the ledger chooses now. */
	#stillChosen(model: string | undefined): boolean {
		const now = this.#choice();
		return now === undefined || model === undefined ? now === model : sameModelBase(model, now);
	}

	/** omp switched models on its own (`retry_fallback_applied`): remember it and tell the thread once per pair. */
	observeFallback(event: OmpEvent): void {
		if (event.type !== "retry_fallback_applied" || typeof event.to !== "string") return;
		if (typeof event.role === "string" && NON_SESSION_ROLES.has(event.role)) return;
		const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
		this.#see(event.to);
		this.#explained = { from: text(event.from), to: event.to, reason: text(event.reason) };
		this.#fallbackChosen = this.#chosen;
		// A refusal fallback is restored before the next turn: told only if it is still in place at `check`.
		if (!isRefusalFallbackReason(this.#explained.reason)) this.#tellFallback();
	}

	#tellFallback(): void {
		const fallback = this.#explained;
		const { log, originKey } = this.#deps;
		if (fallback === undefined || this.#expected === undefined || this.#threadRef === undefined) return;
		if (sameModelBase(this.#expected, fallback.to)) return;
		const pair = `${fallback.from ?? ""}|${fallback.to}`;
		if (this.#told.has(pair)) return;
		this.#told.add(pair);
		log.info("model_fallback_notice", { origin: originKey, from: fallback.from, to: fallback.to });
		this.#warn(this.#threadRef, fallbackNoticeText(fallback, this.#expected));
	}

	/**
	 * Before a new turn's prompt: true when the turn must wait (the row stays pending). Only a pinned model (`!model`,
	 * the channel's for a thread) holds; without one the expected model is the preset's or the config default.
	 */
	check(threadRef: string): boolean {
		const { log, originKey, store } = this.#deps;
		this.#threadRef = threadRef;
		this.#held = undefined;
		const { model: want, pinnedModel } = expectedOriginSettings(this.#deps, store.getOrigin(originKey));
		this.#chosen = want;
		if (this.#standingIn(pinnedModel)) return false;
		if (want === undefined || want.startsWith("agy/")) {
			this.#expected = undefined;
			return false;
		}
		this.#expected = want;
		const active = this.#active;
		if (active === undefined) {
			log.info("model_check_unknown", { origin: originKey, expected: want });
			return false;
		}
		if (sameModelBase(want, active)) {
			this.#told.clear();
			this.#unnotice();
			return false;
		}
		if (!this.#restoreAbandoned && this.alternativeActive()) {
			this.#tellFallback();
			return false;
		}
		const hold = this.#kind === "conversation" && pinnedModel !== null;
		this.#noticeOnce(threadRef, want, active, hold);
		if (hold) this.#held = { expected: want, active };
		return hold;
	}

	/**
	 * Whether the child runs the stand-in of a pinned model a session heal found gone (the heal told the thread): the
	 * pin stays in the ledger and holds nothing. The record ends once the pin changes or the child runs it again.
	 */
	#standingIn(pinned: string | null): boolean {
		const { store, originKey } = this.#deps;
		const key = goneModelCursorKey(originKey);
		const record = store.getCursor(key);
		const active = this.#active;
		if (record === undefined || active === undefined) return false;
		const [gone, standIn = ""] = record.split("|");
		if (pinned === null || pinned !== gone || sameModelBase(pinned, active)) {
			store.deleteCursor(key);
			return false;
		}
		const unpinned = expectedOriginSettings(this.#deps, store.getOrigin(originKey)).unpinnedModel;
		if (!sameModelBase(standIn, active) && (unpinned === undefined || !sameModelBase(unpinned, active))) return false;
		this.#expected = undefined;
		this.#unnotice();
		return true;
	}

	#noticeOnce(threadRef: string, expected: string, active: string, hold: boolean): void {
		const { store, log, originKey } = this.#deps;
		const value = `${expected}|${active}`;
		if (store.getCursor(this.#cursorKey()) === value) return;
		store.setCursor(this.#cursorKey(), value);
		log.warn(hold ? "model_hold" : "model_mismatch", { origin: originKey, expected, active });
		this.#warn(threadRef, hold ? holdNoticeText(expected, active) : mismatchNoticeText(expected, active));
	}

	#unnotice(): void {
		const { store } = this.#deps;
		if (store.getCursor(this.#cursorKey()) !== undefined) store.deleteCursor(this.#cursorKey());
	}

	/**
	 * One line for `!queue` (shown after `⏸`) while the conversation waits on the model; undefined when it does not. A
	 * hold ends with the choice it was for: another one (the channel's pin, a preset) is tried by the next turn.
	 */
	reason(): string | undefined {
		const held = this.#held;
		return held === undefined || !this.#stillChosen(held.expected)
			? undefined
			: `모델 불일치: 고정 ${held.expected} ≠ 실제 ${held.active}. \`!model\`로 정하세요`;
	}

	/**
	 * The hold ends (`!model`, `!new`, `!resume`, child detach). The actual model stays known until the next open. A
	 * detach passes `keepNotice`: the same mismatch is not announced again when the child reopens (I28).
	 */
	clear(keepNotice = false): void {
		this.#held = undefined;
		this.#explained = undefined;
		this.#restoreAbandoned = false;
		this.#told.clear();
		if (!keepNotice) this.#unnotice();
	}
}

/**
 * Rewrites a removed session model to a live one after backing up the original session file; tells `threadRef`. The
 * candidates are `preferred` (a `!model provider/id`, told by the command's answer instead), the pinned model, then the preset or config model; the model
 * `failure` names is never one. A `failure` naming another model than the file's leaves the file alone.
 * `sessionFile`: the file to repair when it is not the origin's own session (`!resume`).
 */
export async function healSessionFileFor(
	deps: HoldDeps & Pick<MailboxDeps, "sessionBackupsRoot" | "checkSessionLease">,
	threadRef?: string,
	sessionFile?: string,
	{ failure, preferred }: { failure?: string; preferred?: string } = {},
): Promise<HealedSessionModel | undefined> {
	const { store, log, originKey, sessionBackupsRoot } = deps;
	if (sessionBackupsRoot === undefined) return undefined;
	const origin = store.getOrigin(originKey);
	if (origin === undefined) return undefined;
	const { pinnedModel, unpinnedModel } = expectedOriginSettings(deps, origin);
	const dead = failure?.match(FAILED_MODEL)?.[1]?.replace(/[.;:)]+$/, "");
	const gone = store.getCursor(goneModelCursorKey(originKey))?.split("|")[0];
	const pinGone =
		pinnedModel !== null && (pinnedModel === gone || (dead !== undefined && sameModelBase(pinnedModel, dead)));
	// A pin an earlier heal found gone comes last. The session record names a model alone: a preset's `:thinking`
	// suffix would leave it unrestorable again.
	const usual = pinGone ? [unpinnedModel, pinnedModel] : [pinnedModel, unpinnedModel];
	const candidates = [preferred, ...usual].flatMap((model) =>
		model == null ? [] : [parseFallbackSelector(model)?.model ?? model],
	);
	if (candidates.length === 0) return undefined;
	const file = sessionFile ?? origin.sessionFile ?? newestSessionFile(origin.sessionDir);
	if (file === undefined) return undefined;
	if (deps.checkSessionLease !== undefined && file.endsWith(".jsonl")) {
		let lease: SessionLeaseCheck;
		try {
			lease = await deps.checkSessionLease(originKey, file);
		} catch (error) {
			lease = { status: "unknown", detail: String(error) };
		}
		if (lease.status !== "free") {
			log.warn("model_file_heal_skipped_lease", {
				origin: originKey,
				file,
				status: lease.status,
				...(lease.detail === undefined ? {} : { detail: lease.detail }),
			});
			return undefined;
		}
	}
	try {
		const healed = healSessionModelFile(
			file,
			(from) => {
				if (dead !== undefined && from !== undefined && !sameModelBase(dead, from)) return undefined;
				return candidates.find((model) => dead === undefined || !sameModelBase(model, dead));
			},
			join(sessionBackupsRoot, originDirName(originKey)),
		);
		if (healed !== undefined) {
			const { from, to } = healed;
			log.warn("model_file_healed", { origin: originKey, ...(from === undefined ? {} : { from }), to, file });
			const standsIn = pinGone && !sameModelBase(pinnedModel, to);
			if (standsIn) store.setCursor(goneModelCursorKey(originKey), `${pinnedModel}|${to}`);
			// A model the owner just named: whether it exists shows only when it opens, and the command's answer tells.
			if (threadRef !== undefined && preferred === undefined) {
				const text = standsIn
					? `🩹 고정한 모델 ${pinnedModel}이(가) 없어져 대신 ${to}(으)로 이어갑니다. 고정은 풀지 않았습니다.`
					: from === undefined
						? `🩹 세션에 모델 기록이 없어 ${to}(으)로 정해 두었습니다.`
						: `🩹 세션에 남은 모델 ${from}이(가) 없어져 ${to}(으)로 고쳤습니다.`;
				deps.onTurnWarning?.({ originKey, threadRef, text: redact(text), kind: "model" });
			}
		}
		return healed;
	} catch (error) {
		log.warn("model_file_heal_failed", { origin: originKey, file, error: String(error) });
		return undefined;
	}
}

/** What a turn-start sync changed: the model it applied (if any) and the model the child reported. */
export interface TurnModelSync {
	active?: string;
	applied?: string;
}

type TurnSyncInput = OriginSettingsDeps & { origin: OriginRow; alternativeActive: boolean };

/** The settings a turn-start sync should match, or undefined when nothing is to be done (no RPC, no await needed). */
export function planTurnModelSync(
	input: TurnSyncInput,
): { model: string | undefined; thinking: string | undefined } | undefined {
	if (input.originKey.startsWith(MONITOR_ORIGIN_PREFIX)) return undefined;
	const expected = expectedOriginSettings(input, input.origin);
	// The origin's own pin is applied when it is chosen; one taken from the channel may change under a running child.
	if (expected.pinnedModel !== null && !expected.modelInherited) return undefined;
	if (expected.pinnedModel === null && expected.model?.startsWith("agy/")) return undefined;
	if (input.alternativeActive) return undefined;
	if (expected.model === undefined && expected.thinking === undefined) return undefined;
	return { model: expected.model, thinking: expected.thinking };
}

/**
 * Before a turn's prompt: brings the live child's model and thinking to the conversation's expected settings (the
 * channel's pin, a preset, the config default) when no pin of its own, fallback from that same model or abandoned
 * setting stands in the way. A model the
 * list does not offer or a refused setModel is recorded in the preset guard so the same setting is not retried forever;
 * warnings for what could not be matched are left to `ModelHold.check`. Calls no RPC when there is nothing to match.
 */
export async function syncOriginSettingsBeforeTurn(
	input: TurnSyncInput & { driver: OmpSessionDriver; log: Logger },
): Promise<TurnModelSync | undefined> {
	const { driver, store, originKey, log } = input;
	const expected = planTurnModelSync(input);
	if (expected === undefined) return undefined;
	let state: Awaited<ReturnType<OmpSessionDriver["state"]>>;
	try {
		state = await driver.state();
	} catch (error) {
		log.warn("model_sync_state_failed", { origin: originKey, error: String(error) });
		return undefined;
	}
	const activeModel = state.model;
	let appliedModel: string | undefined;
	// A preset model may carry `:thinking`: spawn hands it to omp whole, setModel takes the bare id. A selector the
	// child or its model list already knows as written is an id that merely ends that way.
	const known = expected.model === activeModel || expected.model === splitModel(activeModel).model;
	const suffixed = expected.model === undefined || known ? undefined : parseModelSelector(expected.model);
	let suffixThinking =
		suffixed !== undefined && activeModel !== undefined && sameModelBase(suffixed.model, activeModel)
			? suffixed.thinking
			: undefined;
	if (
		expected.model !== undefined &&
		activeModel !== undefined &&
		!sameModelBase(expected.model, activeModel) &&
		!isPresetAbandoned(store, originKey, "model", expected.model)
	) {
		const models = await driver.availableModels().catch((error: unknown) => {
			log.warn("models_list_failed", { origin: originKey, error: String(error) });
			return undefined;
		});
		if (models !== undefined) {
			const target = splitListedModel(models, expected.model);
			if (!models.includes(target.model)) {
				log.warn("model_apply_unavailable", { origin: originKey, model: expected.model });
				recordPresetFailure(
					store,
					originKey,
					"model",
					expected.model,
					new Error(`model_unavailable: ${expected.model}`),
					log,
				);
			} else {
				try {
					const applied = await driver.setModel(target.model);
					suffixThinking = target.thinking;
					clearPresetFailure(store, originKey, "model");
					log.info("preset_model_applied", { origin: originKey, from: activeModel, to: applied });
					appliedModel = applied;
				} catch (error) {
					log.warn("model_apply_failed", { origin: originKey, model: expected.model, error: String(error) });
					recordPresetFailure(store, originKey, "model", expected.model, error, log);
				}
			}
		}
	}
	// An explicit preset or config thinking beats the suffix, as omp's `--thinking` does at spawn.
	const thinking = expected.thinking ?? suffixThinking;
	if (thinking !== undefined && !isPresetAbandoned(store, originKey, "thinking", thinking)) {
		const activeThinking = state.configuredThinking ?? state.thinking;
		if (activeThinking !== thinking) {
			try {
				await driver.setThinking(thinking);
				clearPresetFailure(store, originKey, "thinking");
			} catch (error) {
				log.warn("thinking_apply_failed", { origin: originKey, thinking, error: String(error) });
				recordPresetFailure(store, originKey, "thinking", thinking, error, log);
			}
		}
	}
	return { active: activeModel, applied: appliedModel };
}
