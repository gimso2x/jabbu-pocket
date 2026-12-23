// A preset's `ompProfile` and `ompConfigOverlay` are read only when a child starts, so a reload that changes what an
// origin's child would start from has to replace the running child. A running turn is never cut: the origin stays
// marked until its child is replaced or gone, because a message arriving mid-turn cancels the mailbox's own
// stop-after-turn.

import type { JabbuConfig } from "../config";
import { resolveOriginPreset, withPresetConfig } from "../core/presets";
import type { Store } from "../store/db";
import type { DaemonContext } from "./daemon-context";

/** The start-time settings of a child of `originKey` under `config`, comparable as a string. */
function startSettings(store: Store, config: JabbuConfig, originKey: string): string {
	const preset = resolveOriginPreset(store, config.presets, originKey);
	const { ompProfile, ompConfigOverlay } = preset === undefined ? config : withPresetConfig(config, preset.preset);
	return JSON.stringify([ompProfile, ompConfigOverlay]);
}

/** Which conversation children still run on the settings of a config a reload has replaced. */
export class PresetReload {
	readonly #ctx: DaemonContext;
	/** Origins the router started a child for, until the child and the origin's row are both gone. */
	readonly #launched = new Set<string>();
	readonly #stale = new Set<string>();

	constructor(ctx: DaemonContext) {
		this.#ctx = ctx;
	}

	/** A new child of `originKey` is being started: it reads the live config. */
	launched(originKey: string): void {
		this.#launched.add(originKey);
		this.#stale.delete(originKey);
	}

	/** A reload replaced `previous` with `next`: stop, once idle, every child that would now start differently. */
	reloaded(previous: JabbuConfig, next: JabbuConfig): void {
		const { store } = this.#ctx;
		if (store === undefined) return;
		for (const originKey of this.#launched) {
			if (this.#forgetGone(originKey)) continue;
			if (startSettings(store, previous, originKey) === startSettings(store, next, originKey)) continue;
			this.#stale.add(originKey);
			this.#stop(originKey);
		}
	}

	/** A turn of `originKey` ended: ask again if its child is still the old one. */
	turnSettled(originKey: string): void {
		if (this.#stale.has(originKey)) this.#stop(originKey);
	}

	sweep(): void {
		for (const originKey of this.#launched) {
			if (this.#hasChild(originKey)) this.turnSettled(originKey);
			else {
				this.#stale.delete(originKey);
				this.#forgetGone(originKey);
			}
		}
	}

	/** A child runs or is being started (never creates a mailbox). */
	#hasChild(originKey: string): boolean {
		const router = this.#ctx.router;
		return router !== undefined && (router.sessionOps().childRunning(originKey) || router.hasRunningTurn(originKey));
	}

	/** Drops an origin with neither a child nor a ledger row: its mailbox is gone too. */
	#forgetGone(originKey: string): boolean {
		if (this.#hasChild(originKey) || this.#ctx.store?.getOrigin(originKey) !== undefined) return false;
		this.#launched.delete(originKey);
		this.#stale.delete(originKey);
		return true;
	}

	#stop(originKey: string): void {
		void this.#ctx.router
			?.mailbox(originKey)
			.stopWhenIdle()
			.catch((error: unknown) =>
				this.#ctx.log.warn("preset_reload_stop_failed", { origin: originKey, error: String(error) }),
			);
	}
}
