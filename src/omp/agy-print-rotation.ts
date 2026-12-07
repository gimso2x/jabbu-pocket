import { COLD_RESUME_ROTATE_DEFAULT_TOKENS } from "../config";
import { num } from "./agy-acp-wire";
import type { PendingTurn } from "./agy-switch";
import { addAgyUsage } from "./agy-switch";
import { isRecord } from "./type-guards";

/**
 * Per-conversation cumulative input-token accounting for the print driver (r56 C-F4): stream-json
 * `usage` carries no window size, so the driver cannot judge the context the way the ACP driver does
 * (`#rotateIfFull`). Each `agent_response` step's `input_tokens + cache_read_tokens` is the context
 * that step's model call saw, so summing them across the conversation approximates its growth; at the
 * `coldResumeRotateTokens` budget the conversation rotates (pointer dropped, child retired).
 */
export class AgyPrintRotation {
	#tokens = 0;
	readonly #budget: number;

	constructor(budget?: number) {
		this.#budget = budget ?? COLD_RESUME_ROTATE_DEFAULT_TOKENS;
	}

	/** Cumulative input tokens seen on this conversation (0 on a fresh one). */
	get tokens(): number {
		return this.#tokens;
	}

	/** Context use for `state()`: absent when the budget is 0 (rotation off). */
	get context(): { tokens: number; window: number; percent: number } | undefined {
		if (this.#budget <= 0) return undefined;
		return { tokens: this.#tokens, window: this.#budget, percent: (this.#tokens / this.#budget) * 100 };
	}

	/** `{ context }` for spreading into `state()`, or `{}` when rotation is off. */
	contextSpread(): { context?: { tokens: number; window: number; percent: number } } {
		const context = this.context;
		return context === undefined ? {} : { context };
	}

	/**
	 * Records one `agent_response` step's usage on the turn (same accounting the driver did inline:
	 * call counts and per-step `contextTokens`) and accumulates its input tokens for rotation.
	 */
	noteStepUsage(turn: PendingTurn, step: Record<string, unknown>): void {
		if (!isRecord(step.usage)) return;
		const [input, cacheRead] = [num(step.usage.input_tokens), num(step.usage.cache_read_tokens)];
		addAgyUsage(turn.usage, { input, cacheRead, output: num(step.usage.output_tokens) });
		if (input !== undefined || cacheRead !== undefined) turn.usage.contextTokens = (input ?? 0) + (cacheRead ?? 0);
		this.#tokens += (input ?? 0) + (cacheRead ?? 0);
	}

	/** True once the conversation's cumulative input tokens reach the rotation budget (never when off). */
	shouldRotate(): boolean {
		return this.#budget > 0 && this.#tokens >= this.#budget;
	}

	/** A new conversation starts its own count. */
	reset(): void {
		this.#tokens = 0;
	}
}
