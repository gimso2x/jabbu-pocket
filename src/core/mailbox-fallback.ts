import type { OmpEvent, OmpSessionDriver } from "../omp/driver";
import {
	isTransientPresetFailure,
	PRESET_MAX_NON_TRANSIENT_FAILURES,
	PRESET_MAX_TRANSIENT_FAILURES,
} from "./mailbox-session-guard";
import { effectiveOriginSettings, originDefaultModel, originDefaultThinking } from "./mailbox-settings";
import type { MailboxDeps } from "./mailbox-types";

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"]);
const REFUSAL_FALLBACK_REASON =
	/^(?:(?:Request failed|Turn stopped):\s*)?(?:Refusal(?:\s*\([^)]*\)|\b)|Content flagged by safety filters\b|(?:upstream error:\s*)?upstream reply had only an unparseable tool_call block\b)/i;
export const NON_SESSION_ROLES = new Set(["advisor", "fireworks-fast"]);

interface PendingRefusalRestore {
	model: string;
	fromThinking?: string;
	to?: string;
	reason: string;
	attempts: number;
}

/**
 * Splits `"provider/id[@vendor][:thinking]"` into model (preserving `@vendor` upstream route) and optional thinking
 * level while preserving colons inside model IDs (e.g. `:free@vendor:auto`). Rejects malformed `@` routes.
 */
export function parseFallbackSelector(raw: string | undefined): { model: string; thinking?: string } | undefined {
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash === trimmed.length - 1) return undefined;
	let model = trimmed;
	let thinking: string | undefined;
	const colon = trimmed.lastIndexOf(":");
	if (colon > slash) {
		const suffix = trimmed.slice(colon + 1).toLowerCase();
		if (THINKING_LEVELS.has(suffix)) {
			model = trimmed.slice(0, colon);
			thinking = suffix;
		}
	}
	if (model.length <= slash + 1) return undefined;
	const at = model.indexOf("@");
	if (at !== -1) {
		if (at <= slash + 1 || at === model.length - 1) return undefined;
		const vendor = model.slice(at + 1);
		if (vendor.includes("@") || /[\s:]/.test(vendor)) return undefined;
	}
	return thinking === undefined ? { model } : { model, thinking };
}

/** Whether an omp `retry_fallback_applied` reason is a single-message classifier refusal or safety-filter block. */
export function isRefusalFallbackReason(reason: string | undefined): boolean {
	return typeof reason === "string" && REFUSAL_FALLBACK_REASON.test(reason.trim());
}

/**
 * Tracks a classifier-refusal retry fallback (`omp` pins it with no cooldown) so the mailbox restores the
 * session's configured model and thinking level before the next turn starts.
 */
export class RefusalFallbackTracker {
	#pending: PendingRefusalRestore | undefined;

	/** Logs `retry_fallback_applied` and arms a pre-turn restore when a session role fell back on a refusal. */
	observe(
		event: OmpEvent,
		deps: Pick<MailboxDeps, "log" | "originKey" | "store" | "presets" | "defaultModel">,
	): boolean {
		if (event.type !== "retry_fallback_applied") return false;
		const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
		const from = text(event.from);
		const to = text(event.to);
		const role = text(event.role);
		const reason = text(event.reason);
		deps.log.info("retry_fallback_applied", {
			origin: deps.originKey,
			from,
			to,
			...(role === undefined ? {} : { role }),
			reason,
		});
		if (role !== undefined && NON_SESSION_ROLES.has(role)) return true;
		if (reason === undefined || !isRefusalFallbackReason(reason) || this.#pending !== undefined) return true;
		const parsed = parseFallbackSelector(from);
		const origin = deps.store.getOrigin(deps.originKey);
		const effective = origin === undefined ? undefined : effectiveOriginSettings(deps.store, deps.originKey, origin);
		const model = parsed?.model ?? effective?.model ?? originDefaultModel(deps);
		if (model === undefined) return true;
		this.#pending = {
			model,
			...(parsed?.thinking === undefined ? {} : { fromThinking: parsed.thinking }),
			...(to === undefined ? {} : { to }),
			reason,
			attempts: 0,
		};
		return true;
	}

	/** Restores the pre-refusal model and thinking before a new turn: `restored` (applied model), `abandoned` (gave up, the fallback stays), or undefined (nothing restored this time). */
	async restoreBeforeTurn(
		driver: OmpSessionDriver,
		deps: Pick<MailboxDeps, "log" | "originKey" | "store" | "presets" | "defaultThinking">,
	): Promise<{ restored: string } | { abandoned: true } | undefined> {
		const pending = this.#pending;
		if (pending === undefined) return undefined;
		let applied: string;
		try {
			applied = await driver.setModel(pending.model);
		} catch (error) {
			pending.attempts += 1;
			const transient = isTransientPresetFailure(error);
			const limit = transient ? PRESET_MAX_TRANSIENT_FAILURES : PRESET_MAX_NON_TRANSIENT_FAILURES;
			deps.log.warn("refusal_fallback_restore_failed", {
				origin: deps.originKey,
				model: pending.model,
				attempts: pending.attempts,
				error: String(error),
			});
			if (pending.attempts >= limit) {
				this.#pending = undefined;
				deps.log.warn("refusal_fallback_restore_abandoned", {
					origin: deps.originKey,
					model: pending.model,
					attempts: pending.attempts,
					transient,
				});
				return { abandoned: true };
			}
			return undefined;
		}
		this.#pending = undefined;
		const origin = deps.store.getOrigin(deps.originKey);
		const effective = origin === undefined ? undefined : effectiveOriginSettings(deps.store, deps.originKey, origin);
		const thinking = effective?.thinking ?? originDefaultThinking(deps) ?? pending.fromThinking;
		let appliedThinking: string | undefined;
		if (thinking !== undefined) {
			try {
				await driver.setThinking(thinking);
				appliedThinking = thinking;
			} catch (error) {
				deps.log.warn("refusal_fallback_thinking_failed", {
					origin: deps.originKey,
					model: applied,
					thinking,
					error: String(error),
				});
			}
		}
		deps.log.info("refusal_fallback_restored", {
			origin: deps.originKey,
			from: pending.to,
			to: applied,
			...(appliedThinking === undefined ? {} : { thinking: appliedThinking }),
		});
		return { restored: applied };
	}

	/** Drops any pending restore (on child detach/stop or explicit `/model` switch). */
	clear(): void {
		this.#pending = undefined;
	}
}
