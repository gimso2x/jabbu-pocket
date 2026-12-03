import type { Logger } from "../log";
import type { AgyAccountPool } from "./agy-account-pool";
import {
	entryText,
	type OmpEntry,
	type OmpEvent,
	type OmpExitInfo,
	type OmpFinal,
	type OmpSessionDriver,
} from "./driver";

export interface AgyFallbackDriverOptions {
	/** The conversation's agy driver: every turn tries it first. */
	agy: OmpSessionDriver;
	/** Builds the omp driver a turn falls back to; called lazily, again after the previous one was closed. */
	createFallback: () => OmpSessionDriver;
	/** omp model id (`provider/id`) the fallback runs; named in the footer, the notices and the logs. */
	fallbackModel: string;
	/** The agy account pool: `selectAvailable(now) === null` means every account is blocked. */
	accounts?: Pick<AgyAccountPool, "selectAvailable" | "soonestReset">;
	now?: () => number;
	/** Recent conversation block prepended to the first turn on the other side of a switch. */
	rotationContext: () => string | null;
	log?: Logger;
	originKey?: string;
}

/** Which driver of an `AgyFallbackDriver` ran a turn; cursors carry it as a prefix. */
export type Side = "agy" | "fallback";

const CURSOR_TAG: Record<Side, string> = { agy: "agy:", fallback: "fallback:" };

export function tagCursor(side: Side, id: string | null): string | null {
	return id === null ? null : `${CURSOR_TAG[side]}${id}`;
}

export function untagCursor(cursor: string): { side: Side; id: string } | undefined {
	for (const side of ["agy", "fallback"] as const) {
		if (cursor.startsWith(CURSOR_TAG[side])) return { side, id: cursor.slice(CURSOR_TAG[side].length) };
	}
	return undefined;
}

/** Head of the footer every fallback answer carries once. */
export const AGY_FALLBACK_FOOTER_HEAD = "-# agy 계정이 모두 한도라";

export function fallbackFooter(model: string): string {
	return `${AGY_FALLBACK_FOOTER_HEAD} ${model}으로 답함`;
}

/** The failure of a turn neither agy (every account blocked) nor the fallback could answer. */
export function fallbackFailure(exhausted: string, model: string, reason: string): string {
	return `${exhausted} — 폴백 ${model}도 실패: ${reason}`;
}

export function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The last stop-ended assistant answer of `entries` ends with `footer`, exactly as the turn's final text does. */
export function withFooter(entries: OmpEntry[], footer: string): OmpEntry[] {
	const at = entries.findLastIndex(
		(entry) =>
			entry.type === "message" &&
			entry.message?.role === "assistant" &&
			entry.message.stopReason === "stop" &&
			entryText(entry).trim() !== "",
	);
	const entry = entries[at];
	if (entry?.message === undefined) return entries;
	const message = { ...entry.message, content: [{ type: "text", text: `${entryText(entry)}\n\n${footer}` }] };
	return entries.with(at, { ...entry, message });
}

/** A fallback start in flight (the prompt that needs it waits on it); `abort()`/`stop()` cut it short. */
export class Launch {
	readonly #cut = Promise.withResolvers<"cut">();
	isCut = false;

	cut(): void {
		this.isCut = true;
		this.#cut.resolve("cut");
	}

	/** `run`'s result, or `"cut"` once cut first; a cut run may still settle (or fail) later. */
	step(run: () => Promise<unknown>): Promise<unknown> {
		const running = run();
		running.catch(() => undefined);
		return Promise.race([running, this.#cut.promise]);
	}
}

/**
 * Listener sets of the wrapping driver. While held (a prompt in flight), finals and events queue and reach listeners
 * only on `release()`, so the caller records the turn before its final arrives; exits are never held.
 */
export class DriverRelay {
	readonly #finals = new Set<(final: OmpFinal) => void>();
	readonly #events = new Set<(event: OmpEvent) => void>();
	readonly #exits = new Set<(info: OmpExitInfo) => void>();
	#held: Array<() => void> | undefined;

	hold(): void {
		this.#held = [];
	}

	release(): void {
		const held = this.#held ?? [];
		this.#held = undefined;
		for (const deliver of held) deliver();
	}

	final(final: OmpFinal): void {
		this.#deliver(() => {
			for (const listener of this.#finals) listener(final);
		});
	}

	event(event: OmpEvent): void {
		this.#deliver(() => {
			for (const listener of this.#events) listener(event);
		});
	}

	exit(info: OmpExitInfo): void {
		for (const listener of this.#exits) listener(info);
	}

	onFinal(listener: (final: OmpFinal) => void): () => void {
		this.#finals.add(listener);
		return () => this.#finals.delete(listener);
	}

	onEvent(listener: (event: OmpEvent) => void): () => void {
		this.#events.add(listener);
		return () => this.#events.delete(listener);
	}

	onExit(listener: (info: OmpExitInfo) => void): () => void {
		this.#exits.add(listener);
		return () => this.#exits.delete(listener);
	}

	#deliver(deliver: () => void): void {
		if (this.#held === undefined) deliver();
		else this.#held.push(deliver);
	}
}
