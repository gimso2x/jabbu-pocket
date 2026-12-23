import {
	type AgyFallbackDriverOptions,
	DriverRelay,
	fallbackFailure,
	fallbackFooter,
	Launch,
	messageOf,
	type Side,
	tagCursor,
	untagCursor,
	withFooter,
} from "./agy-fallback-parts";
import { AGY_RATE_LIMIT_HEAD, isAllAccountsExhausted, prependRotationContext } from "./agy-quota";
import { AGY_SESSION_LOST_EVENT } from "./agy-switch";
import {
	type OmpCommand,
	type OmpCompactResult,
	OmpDriverError,
	type OmpEntries,
	type OmpEvent,
	type OmpExitInfo,
	type OmpFinal,
	type OmpOpenResult,
	type OmpSessionDriver,
	type OmpState,
	type TodoPhase,
} from "./driver";

/** What agy still owes before its next turn: a bind (`openSession`) or a fresh session (`newSession`). */
type AgyPending = "open" | "new" | undefined;

/**
 * Conversation driver of an agy bot with `agyAccounts.fallbackModel`: a turn agy cannot even start because every pool
 * account is blocked (`isAllAccountsExhausted`, raised by `start`, `openSession` or `prompt`) runs on a lazily started
 * omp driver instead, and the next turn tries agy again. The side that ran the latest turn ("active") gets the
 * steering, aborts, state and child exits; cursors carry their side, so a cursor taken on one side reads the turn that
 * ran on the other one from that driver's own leaf before the prompt.
 */
export class AgyFallbackDriver implements OmpSessionDriver {
	readonly #options: AgyFallbackDriverOptions;
	readonly #agy: OmpSessionDriver;
	#fallback: OmpSessionDriver | undefined;
	/** Fallback drivers closed on purpose: their exit is no crash of this driver. */
	readonly #retired = new WeakSet<OmpSessionDriver>();
	/** The next fallback start opens a new session (`newSession` dropped the old one while no child ran). */
	#fallbackFresh = false;
	#agyPending: AgyPending;
	/** `setModel`/`setThinking` agy could not take while every account was blocked; applied when agy starts again. */
	#heldSettings: { model?: string; thinking?: string } = {};
	#active: Side = "agy";
	/** The side whose leaf `leafId()` reported last (what a cursor-less `entriesSince` means). */
	#reported: Side = "agy";
	/** Leaf of the active side read right before its latest prompt (`null`: its session was empty). */
	#turnBase: string | null = null;
	/** The agy exhaustion message of the running fallback turn. */
	#exhausted = "";
	#launch: Launch | undefined;
	#stopped = false;
	readonly #relay = new DriverRelay();
	#listening = false;
	/** agy's session loss from before anyone listened here. */
	#sessionLoss: OmpEvent | undefined;
	#settledSeq = 0;

	constructor(options: AgyFallbackDriverOptions) {
		this.#options = options;
		this.#agy = options.agy;
		this.#agy.onFinal((final) => {
			if (this.#active === "agy") this.#relay.final(this.#agyFinal(final));
		});
		this.#agy.onEvent((event) => {
			// A lost agy session is reported whichever side runs, and kept until the mailbox listens.
			const loss = event.type === AGY_SESSION_LOST_EVENT;
			if (loss && !this.#listening) this.#sessionLoss = event;
			else if (loss || this.#active === "agy") this.#relay.event(event);
		});
		this.#agy.onExit((info) => {
			if (this.#active === "agy") this.#relay.exit(info);
		});
	}

	get pid(): number | undefined {
		return this.#activeDriver().pid;
	}

	async start(): Promise<void> {
		this.#agyPending = await this.#swallowExhausted("start", () => this.#agy.start(), "open");
	}

	async openSession(): Promise<OmpOpenResult> {
		let opened: OmpOpenResult = { resumed: false, sessionId: "" };
		const open = async () => {
			opened = await this.#agy.openSession();
		};
		this.#agyPending = await this.#swallowExhausted("openSession", open, "open");
		return opened;
	}

	async prompt(text: string): Promise<string> {
		if (this.#launch !== undefined) throw new OmpDriverError("rpc_error", "a turn is already running");
		this.#relay.hold();
		const previous = this.#active;
		try {
			return await this.#promptAgy(text, previous);
		} catch (error) {
			if (!isAllAccountsExhausted(error)) throw error;
			return await this.#promptFallback(text, previous, messageOf(error));
		} finally {
			// A macrotask hop: the caller records the turn on `prompt`'s resolution before its final can reach it.
			setTimeout(() => this.#relay.release(), 0);
		}
	}

	async #promptAgy(text: string, previous: Side): Promise<string> {
		await this.#bindAgy();
		const returning = previous === "fallback";
		const promptText = returning ? prependRotationContext(text, this.#options.rotationContext()) : text;
		const base = await this.#agy.leafId();
		this.#active = "agy";
		this.#turnBase = base;
		try {
			const opRef = await this.#agy.prompt(promptText);
			if (returning) {
				this.#options.log?.info("agy.fallback.returned", { origin: this.#options.originKey });
				void this.#retireFallback();
			}
			return opRef;
		} catch (error) {
			this.#active = previous;
			throw error;
		}
	}

	/** Binds agy when a blocked start, open or `/new` left it unbound, then applies the settings it could not take. */
	async #bindAgy(): Promise<void> {
		const pending = this.#agyPending;
		if (pending === "open") await this.#agy.openSession();
		else if (pending === "new") await this.#agy.newSession();
		this.#agyPending = undefined;
		const { model, thinking } = this.#heldSettings;
		this.#heldSettings = {};
		if (model !== undefined) await this.#applyHeld("model", () => this.#agy.setModel(model));
		if (thinking !== undefined) await this.#applyHeld("thinking", () => this.#agy.setThinking(thinking));
	}

	async #applyHeld(setting: string, apply: () => Promise<unknown>): Promise<void> {
		try {
			await apply();
		} catch (error) {
			if (isAllAccountsExhausted(error)) throw error;
			const fields = { origin: this.#options.originKey, setting, error: messageOf(error) };
			this.#options.log?.warn("agy.fallback.setting_failed", fields);
		}
	}

	async #promptFallback(text: string, previous: Side, exhausted: string): Promise<string> {
		const { fallbackModel: model, log, originKey: origin } = this.#options;
		const launch = new Launch();
		this.#launch = launch;
		try {
			const driver = await this.#startFallback(launch);
			if (driver === undefined) return this.#settledTurn("aborted", "cancelled");
			const promptText = previous === "agy" ? prependRotationContext(text, this.#options.rotationContext()) : text;
			const base = await driver.leafId();
			this.#exhausted = exhausted;
			this.#active = "fallback";
			this.#turnBase = base;
			const opRef = await driver.prompt(promptText);
			log?.info("agy.fallback.used", { origin, model, soonestReset: this.#soonestReset() });
			return opRef;
		} catch (error) {
			if (launch.isCut) return this.#settledTurn("aborted", "cancelled");
			this.#active = previous;
			log?.warn("agy.fallback.failed", { origin, model, error: messageOf(error) });
			// An error final, not a rejection: the owner's notice then names both the exhaustion and the fallback's failure.
			return this.#settledTurn("error", fallbackFailure(exhausted, model, messageOf(error)));
		} finally {
			this.#launch = undefined;
		}
	}

	/** The live fallback, started (and its session opened) when none runs; `undefined` once `abort`/`stop` cut it. */
	async #startFallback(launch: Launch): Promise<OmpSessionDriver | undefined> {
		const live = this.#fallback;
		if (live !== undefined) return live;
		const driver = this.#options.createFallback();
		this.#fallback = driver;
		driver.onFinal((final) => {
			if (this.#fallback === driver && this.#active === "fallback") this.#relay.final(this.#fallbackFinal(final));
		});
		driver.onEvent((event) => {
			if (this.#fallback === driver && this.#active === "fallback") this.#relay.event(event);
		});
		driver.onExit((info) => this.#onFallbackExit(driver, info));
		try {
			if ((await launch.step(() => driver.start())) === "cut") return undefined;
			const fresh = this.#fallbackFresh;
			if ((await launch.step(() => (fresh ? driver.newSession() : driver.openSession()))) === "cut") return undefined;
			this.#fallbackFresh = false;
			return driver;
		} catch (error) {
			await this.#retireFallback();
			throw error;
		}
	}

	/** A fallback turn that ended before the fallback ran it (start cut or failed): it still gets an opRef, its final follows. */
	#settledTurn(status: "aborted" | "error", error: string): string {
		const opRef = `agy-fallback-${status}-${++this.#settledSeq}`;
		this.#relay.final({ opRef, status, text: "", error });
		return opRef;
	}

	#cutLaunch(): Promise<void> {
		if (this.#launch === undefined) return Promise.resolve();
		this.#launch.cut();
		return this.#retireFallback();
	}

	async #retireFallback(): Promise<void> {
		const driver = this.#fallback;
		if (driver === undefined) return;
		this.#fallback = undefined;
		this.#retired.add(driver);
		await driver.stop().catch((error: unknown) => {
			this.#options.log?.warn("agy.fallback.stop_failed", { origin: this.#options.originKey, error: messageOf(error) });
		});
	}

	#onFallbackExit(driver: OmpSessionDriver, info: OmpExitInfo): void {
		if (this.#retired.has(driver) || this.#fallback !== driver) return;
		this.#fallback = undefined;
		if (this.#active !== "fallback") return; // an idle fallback behind a working agy: the next fallback turn starts anew
		const why = `${this.#exhausted} — 폴백 ${this.#options.fallbackModel} 종료`;
		this.#relay.exit({ ...info, stderr: info.stderr === "" ? why : `${why}: ${info.stderr}` });
	}

	#agyFinal(final: OmpFinal): OmpFinal {
		const error = final.error;
		if (final.status !== "error" || error === undefined || !error.startsWith(AGY_RATE_LIMIT_HEAD)) return final;
		if (this.#options.accounts?.selectAvailable(this.#now()) !== null) return final;
		return { ...final, error: `${error} 다음 메시지부터 ${this.#options.fallbackModel}로 답합니다` };
	}

	#fallbackFinal(final: OmpFinal): OmpFinal {
		if (final.status === "completed")
			return final.text.trim() === ""
				? final
				: { ...final, text: `${final.text}\n\n${fallbackFooter(this.#options.fallbackModel)}` };
		if (final.status !== "error") return final;
		const { fallbackModel: model, log, originKey: origin } = this.#options;
		const reason = final.error ?? "error";
		log?.warn("agy.fallback.failed", { origin, model, error: reason });
		return { ...final, error: fallbackFailure(this.#exhausted, model, reason) };
	}

	#now(): number {
		return this.#options.now?.() ?? Date.now();
	}

	#soonestReset(): string | undefined {
		const soonest = this.#options.accounts?.soonestReset(this.#now());
		return soonest === undefined ? undefined : new Date(soonest.until).toISOString();
	}

	/** Runs an agy call; the all-exhausted error leaves `pending` (logged) instead of failing. */
	async #swallowExhausted(step: string, run: () => Promise<unknown>, pending: AgyPending): Promise<AgyPending> {
		try {
			await run();
			return undefined;
		} catch (error) {
			if (!isAllAccountsExhausted(error)) throw error;
			this.#options.log?.info("agy.fallback.agy_unbound", { origin: this.#options.originKey, step });
			return pending;
		}
	}

	/** The side the current or latest turn ran on; agy when that fallback is gone. */
	#liveSide(): Side {
		return this.#active === "fallback" && this.#fallback !== undefined ? "fallback" : "agy";
	}

	#activeDriver(): OmpSessionDriver {
		return (this.#liveSide() === "fallback" ? this.#fallback : undefined) ?? this.#agy;
	}

	async steer(text: string): Promise<void> {
		await this.#activeDriver().steer(text);
	}

	async abort(): Promise<void> {
		if (this.#launch !== undefined) return this.#cutLaunch();
		await this.#activeDriver().abort();
	}

	/** `/new`: agy starts a new session (once an account frees up when none is free now); the fallback session goes too. */
	async newSession(): Promise<{ cancelled: boolean }> {
		// Assign unconditionally, like `start`/`openSession`: a success clears a stale pending replay, so the
		// next prompt binds to the session just created instead of starting another one.
		this.#agyPending = await this.#swallowExhausted("newSession", () => this.#agy.newSession(), "new");
		const fallback = this.#fallback;
		if (fallback === undefined) this.#fallbackFresh = true;
		else await fallback.newSession();
		this.#active = "agy";
		this.#reported = "agy";
		this.#turnBase = null;
		return { cancelled: false };
	}

	switchSession(sessionFile: string): Promise<{ cancelled: boolean; resumed?: boolean }> {
		return this.#agy.switchSession(sessionFile);
	}

	availableModels(): Promise<string[]> {
		return this.#agy.availableModels();
	}

	setModel(model: string): Promise<string> {
		return this.#setOnAgy({ model }, () => this.#agy.setModel(model), model);
	}

	thinkingLevels(): Promise<string[]> {
		return this.#agy.thinkingLevels();
	}

	availableCommands(): Promise<OmpCommand[]> {
		return this.#agy.availableCommands();
	}

	setThinking(level: string): Promise<void> {
		return this.#setOnAgy({ thinking: level }, () => this.#agy.setThinking(level), undefined);
	}

	/** A setting agy cannot take while every account is blocked is held for its next bind (`#bindAgy`). */
	async #setOnAgy<T>(held: { model?: string; thinking?: string }, apply: () => Promise<T>, unbound: T): Promise<T> {
		if (this.#agyPending === undefined) {
			try {
				return await apply();
			} catch (error) {
				if (!isAllAccountsExhausted(error)) throw error;
			}
		}
		Object.assign(this.#heldSettings, held);
		return unbound;
	}

	setTodos(phases: TodoPhase[]): Promise<void> {
		return this.#activeDriver().setTodos(phases);
	}

	compact(instructions?: string): Promise<OmpCompactResult> {
		return this.#activeDriver().compact(instructions);
	}

	/** The side `compact()` would run on now: the barrier's "unsupported" latch is scoped to this. */
	compactSide = (): string => this.#liveSide();

	state(): Promise<OmpState> {
		return this.#activeDriver().state();
	}

	async leafId(): Promise<string | null> {
		const side = this.#liveSide();
		this.#reported = side;
		return tagCursor(side, await this.#activeDriver().leafId());
	}

	/** A cursor of the turn's own side reads on; one of the other side (a switch turn) reads from the turn's base leaf. */
	async entriesSince(since?: string): Promise<OmpEntries> {
		const tagged = since === undefined ? undefined : untagCursor(since);
		if (since !== undefined && tagged === undefined)
			throw new OmpDriverError("unknown_since", `no such entry: ${since}`);
		const cursorSide = tagged?.side ?? this.#reported;
		const side = this.#liveSide();
		const from = cursorSide === side ? tagged?.id : (this.#turnBase ?? undefined);
		const read = await this.#activeDriver().entriesSince(from);
		const entries =
			side === "fallback" ? withFooter(read.entries, fallbackFooter(this.#options.fallbackModel)) : read.entries;
		return { entries, leafId: tagCursor(side, read.leafId) };
	}

	onFinal(listener: (final: OmpFinal) => void): () => void {
		return this.#relay.onFinal(listener);
	}

	onEvent(listener: (event: OmpEvent) => void): () => void {
		const off = this.#relay.onEvent(listener);
		this.#listening = true;
		const loss = this.#sessionLoss;
		this.#sessionLoss = undefined;
		if (loss !== undefined) listener(loss);
		return off;
	}

	onExit(listener: (info: OmpExitInfo) => void): () => void {
		return this.#relay.onExit(listener);
	}

	async stop(): Promise<void> {
		if (this.#stopped) return;
		this.#stopped = true;
		let hasError = false;
		let firstError: unknown;
		const run = async (task: () => Promise<void>): Promise<void> => {
			try {
				await task();
			} catch (error) {
				if (!hasError) {
					hasError = true;
					firstError = error;
				}
			}
		};
		await run(() => this.#cutLaunch());
		await run(() => this.#retireFallback());
		await run(() => this.#agy.stop());
		if (hasError) throw firstError;
	}
}
