import { join } from "node:path";
import type { OmpEvent } from "../omp/driver";
import { type HealedSessionModel, healSessionModelFile, newestSessionFile } from "../omp/session-heal";
import { redact } from "../redact";
import { isRefusalFallbackReason, NON_SESSION_ROLES, parseFallbackSelector } from "./mailbox-fallback";
import { effectiveOriginSettings, originDefaultModel } from "./mailbox-settings";
import type { MailboxDeps } from "./mailbox-types";
import { originDirName } from "./origin-dir";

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
	return flat === "" ? "알 수 없음" : flat.length > REASON_MAX ? `${flat.slice(0, REASON_MAX)}…` : flat;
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
 * turns wait; the rows stay pending); lanes, tasks, monitors and default-model-only conversations are told and go on.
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
	}

	/** A `!model` choice (or a refusal restore) took effect: the actual model is `model` and nothing explains a difference. */
	observeApplied(model: string): void {
		this.#active = model;
		this.#explained = undefined;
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
		this.#told.clear();
		if (!keepNotice) this.#unnotice();
	}
}

/** Rewrites a removed session model to the fallback after backing up the original session file; tells `threadRef`. */
export async function healSessionFileFor(
	deps: HoldDeps & Pick<MailboxDeps, "sessionBackupsRoot">,
	threadRef?: string,
): Promise<HealedSessionModel | undefined> {
	const { store, log, originKey, sessionBackupsRoot } = deps;
	if (sessionBackupsRoot === undefined) return undefined;
	const origin = store.getOrigin(originKey);
	if (origin === undefined) return undefined;
	const fallback = effectiveOriginSettings(store, originKey, origin).model ?? originDefaultModel(deps);
	if (fallback === undefined) return undefined;
	const file = origin.sessionFile ?? newestSessionFile(origin.sessionDir);
	if (file === undefined) return undefined;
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
