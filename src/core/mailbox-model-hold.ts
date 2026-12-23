import { join } from "node:path";
import { cutCodePointSafe } from "../channel/text";
import type { PresetConfig } from "../config-presets";
import type { Logger } from "../log";
import type { OmpEvent, OmpSessionDriver } from "../omp/driver";
import { type HealedSessionModel, healSessionModelFile, newestSessionFile } from "../omp/session-heal";
import type { SessionLeaseCheck } from "../omp/session-lease";
import { redact } from "../redact";
import type { Store } from "../store/db";
import type { OriginRow } from "../store/db-rows";
import { isRefusalFallbackReason, NON_SESSION_ROLES } from "./mailbox-fallback";
import { clearPresetFailure, isPresetAbandoned, recordPresetFailure } from "./mailbox-session-guard";
import { effectiveOriginSettings, expectedOriginSettings, originDefaultModel } from "./mailbox-settings";
import type { MailboxDeps } from "./mailbox-types";
import { parseFallbackSelector, splitListedModel } from "./model-id";
import { originDirName } from "./origin-dir";
import { MONITOR_ORIGIN_PREFIX } from "./origin-prefixes";

type ModelHoldKind = "conversation" | "work" | "monitor";
type HoldDeps = Pick<MailboxDeps, "log" | "originKey" | "store" | "presets" | "defaultModel" | "onTurnWarning">;
interface Fallback {
	from: string | undefined;
	to: string;
	reason: string | undefined;
}

const REASON_MAX = 120;

/** `provider/id` of a model selector: the `:thinking` suffix is dropped; `@vendor` stays (see `sameModelBase`). */
function baseOf(selector: string): string {
	return parseFallbackSelector(selector)?.model ?? selector.trim();
}

/**
 * Whether the model omp reports is the one the owner chose. Thinking levels are not compared; case is (model IDs are
 * case-sensitive); an `@vendor` route on one side only is ignored, and when both sides name one it must match.
 */
export function sameModelBase(expected: string, active: string): boolean {
	const want = baseOf(expected);
	const got = baseOf(active);
	if (want === got) return true;
	const wantAt = want.indexOf("@");
	const gotAt = got.indexOf("@");
	if (wantAt === -1 && gotAt === -1) return false;
	const wantBase = wantAt === -1 ? want : want.slice(0, wantAt);
	const gotBase = gotAt === -1 ? got : got.slice(0, gotAt);
	if (wantBase !== gotBase) return false;
	// One side names no route: the route is ignored. Both sides name one: it must match.
	return wantAt === -1 || gotAt === -1 || want.slice(wantAt) === got.slice(gotAt);
}

function oneLine(text: string | undefined): string {
	const flat = redact(text ?? "")
		.replace(/\s+/g, " ")
		.trim();
	return flat === "" ? "알 수 없음" : flat.length > REASON_MAX ? `${cutCodePointSafe(flat, REASON_MAX)}…` : flat;
}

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

	/** The child just opened: `active` is the model it reports after the chat-chosen settings were applied. */
	observeOpen(active: string | undefined): void {
		this.#active = active;
		this.#explained = undefined;
		this.#restoreAbandoned = false;
	}

	/** The actual model reported by a turn-start read: remembers it without touching a held or explained state. */
	observeActive(model: string): void {
		this.#active = model;
	}

	/** A `!model` choice (or a refusal restore) took effect: the actual model is `model` and nothing explains a difference. */
	observeApplied(model: string): void {
		this.#active = model;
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

	/** Whether the active model is a fallback (omp switched or a refusal restore was abandoned) the preset must not override. */
	alternativeActive(): boolean {
		if (this.#restoreAbandoned) return true;
		const explained = this.#explained;
		return explained !== undefined && this.#active !== undefined && sameModelBase(explained.to, this.#active);
	}

	/** omp switched models on its own (`retry_fallback_applied`): remember it and tell the thread once per pair. */
	observeFallback(event: OmpEvent): void {
		if (event.type !== "retry_fallback_applied" || typeof event.to !== "string") return;
		if (typeof event.role === "string" && NON_SESSION_ROLES.has(event.role)) return;
		const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
		this.#active = event.to;
		this.#explained = { from: text(event.from), to: event.to, reason: text(event.reason) };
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
	 * Before a new turn's prompt: true when the turn must wait (the row stays pending). `pinned` is the model the owner
	 * chose for this conversation (`!model`); without one the expected model is the preset's or the config default.
	 */
	check(threadRef: string, pinned: string | null | undefined): boolean {
		const { log, originKey } = this.#deps;
		this.#threadRef = threadRef;
		this.#held = undefined;
		const want = pinned ?? originDefaultModel(this.#deps);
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
		if (this.#explained !== undefined && sameModelBase(this.#explained.to, active)) {
			this.#tellFallback();
			return false;
		}
		const hold = this.#kind === "conversation" && !!pinned;
		this.#noticeOnce(threadRef, want, active, hold);
		if (hold) this.#held = { expected: want, active };
		return hold;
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

	/** One line for `!queue` (shown after `⏸`) while the conversation waits on the model; undefined when it does not. */
	reason(): string | undefined {
		const held = this.#held;
		return held === undefined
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
 * The session a failed `!resume` could not open, per mailbox deps: the heal that follows repairs that file, not the
 * one the ledger still points at. The retried command takes the entry out.
 */
export const unopenedResumes = new WeakMap<object, { file: string; healed: boolean }>();

/** Rewrites a removed session model to the fallback after backing up the original session file; tells `threadRef`. */
export async function healSessionFileFor(
	deps: HoldDeps & Pick<MailboxDeps, "sessionBackupsRoot" | "checkSessionLease">,
	threadRef?: string,
): Promise<HealedSessionModel | undefined> {
	const { store, log, originKey, sessionBackupsRoot } = deps;
	if (sessionBackupsRoot === undefined) return undefined;
	const origin = store.getOrigin(originKey);
	if (origin === undefined) return undefined;
	const chosen = effectiveOriginSettings(store, originKey, origin).model ?? originDefaultModel(deps);
	if (chosen === undefined) return undefined;
	// The session record names a model alone: a preset's `:thinking` suffix would leave it unrestorable again.
	const fallback = parseFallbackSelector(chosen)?.model ?? chosen;
	const unopened = unopenedResumes.get(deps);
	if (unopened !== undefined) unopened.healed = true;
	const file = unopened?.file ?? origin.sessionFile ?? newestSessionFile(origin.sessionDir);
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
		const healed = healSessionModelFile(file, fallback, join(sessionBackupsRoot, originDirName(originKey)));
		if (healed !== undefined) {
			log.warn("model_file_healed", { origin: originKey, from: healed.from, to: healed.to, file });
			if (threadRef !== undefined) {
				const text = `🩹 세션에 남은 모델 ${healed.from}이(가) 없어져 ${healed.to}(으)로 고쳤습니다.`;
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

type TurnSyncInput = {
	store: Store;
	originKey: string;
	origin: OriginRow;
	presets?: Record<string, PresetConfig> | undefined;
	defaultModel: string | undefined;
	defaultThinking: string | undefined;
	alternativeActive: boolean;
};

/** The settings a turn-start sync should match, or undefined when nothing is to be done (no RPC, no await needed). */
export function planTurnModelSync(
	input: TurnSyncInput,
): { model: string | undefined; thinking: string | undefined } | undefined {
	if (input.originKey.startsWith(MONITOR_ORIGIN_PREFIX)) return undefined;
	const expected = expectedOriginSettings(
		{ ...input, presets: input.presets === undefined ? undefined : () => input.presets },
		input.origin,
	);
	if (expected.pinnedModel !== null) return undefined;
	if (expected.model?.startsWith("agy/")) return undefined;
	if (input.alternativeActive) return undefined;
	if (expected.model === undefined && expected.thinking === undefined) return undefined;
	return { model: expected.model, thinking: expected.thinking };
}

/**
 * Before a turn's prompt: brings the live child's model and thinking to the conversation's expected settings (preset,
 * else config default) when no pinned model, fallback alternative or abandoned setting stands in the way. A model the
 * list does not offer or a refused setModel is recorded in the preset guard so the same setting is not retried forever;
 * warnings for what could not be matched are left to `ModelHold.check`. Calls no RPC when there is nothing to match.
 */
export async function syncOriginSettingsBeforeTurn(input: {
	driver: OmpSessionDriver;
	store: Store;
	originKey: string;
	origin: OriginRow;
	presets?: Record<string, PresetConfig> | undefined;
	defaultModel: string | undefined;
	defaultThinking: string | undefined;
	alternativeActive: boolean;
	log: Logger;
}): Promise<TurnModelSync | undefined> {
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
	const suffixed =
		expected.model === undefined || expected.model === activeModel ? undefined : parseFallbackSelector(expected.model);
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
