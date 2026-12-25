// A preset's `ompProfile` and `ompConfigOverlay` are read only when a child starts, so `!preset`, `jabbu_set_preset` or
// a config reload that changes what an origin's child would start from has to replace the running child. The settings
// each child was started with are compared with what they resolve to now; a running turn is never cut, the origin is
// compared again when it ends.

import type { JabbuConfig } from "../config";
import { parseModelSelector } from "../core/model-id";
import { MONITOR_ORIGIN_PREFIX } from "../core/origin-prefixes";
import { expectedOriginSettings, resolveOriginPreset, withPresetConfig } from "../core/presets";
import type { Store } from "../store/db";
import type { DaemonContext } from "./daemon-context";

type StartSettings = Pick<JabbuConfig, "ompProfile" | "ompConfigOverlay" | "model" | "thinking">;

/** The preset and config settings a child of `originKey` starts from under `config`. */
function startSettings(store: Store, config: JabbuConfig, originKey: string): StartSettings {
	const preset = resolveOriginPreset(store, config.presets, originKey);
	const { ompProfile, ompConfigOverlay, model, thinking } =
		preset === undefined ? config : withPresetConfig(config, preset.preset);
	// A `:thinking` suffix of the model is the child's thinking unless one is set.
	const suffix = model === undefined ? undefined : parseModelSelector(model)?.thinking;
	return { ompProfile, ompConfigOverlay, model, thinking: thinking ?? suffix };
}

/**
 * Whether a running child started on `was` has to be replaced to run on `now`. A model or thinking change is left to
 * the turn-start sync, except where that sync cannot bring it: a monitor, a pinned model, an agy model, or a value that
 * is gone.
 */
function needsNewChild(
	store: Store,
	config: JabbuConfig,
	originKey: string,
	was: StartSettings,
	now: StartSettings,
): boolean {
	if (was.ompProfile !== now.ompProfile || was.ompConfigOverlay !== now.ompConfigOverlay) return true;
	const { pinnedModel, pinnedThinking } = expectedOriginSettings(
		{ store, originKey, presets: () => config.presets },
		store.getOrigin(originKey),
	);
	const monitor = originKey.startsWith(MONITOR_ORIGIN_PREFIX);
	if (was.model !== now.model && pinnedModel === null) {
		if (monitor || config.agent === "agy" || now.model === undefined || now.model.startsWith("agy/")) return true;
	}
	if (was.thinking === now.thinking || pinnedThinking !== null) return false;
	return monitor || pinnedModel !== null || now.thinking === undefined;
}

/** Which conversation children still run on settings their origin no longer resolves to. */
export class PresetReload {
	readonly #ctx: DaemonContext;
	/** What the router started each origin's child with, until the child and the origin's row are both gone. */
	readonly #launched = new Map<string, StartSettings>();

	constructor(ctx: DaemonContext) {
		this.#ctx = ctx;
	}

	/** A new child of `originKey` is being started: it reads the live config and preset cursor. */
	launched(originKey: string): void {
		const { store, options } = this.#ctx;
		if (store !== undefined) this.#launched.set(originKey, startSettings(store, options.config, originKey));
	}

	/**
	 * A preset or config change, an ended turn, or a sweep: stop, once idle, every child that would now start
	 * differently. An origin with a running turn is left for its end, so a change taken back meanwhile stops nothing.
	 */
	recheck(): void {
		const { store, options, router } = this.#ctx;
		if (store === undefined || router === undefined) return;
		for (const [originKey, was] of this.#launched) {
			if (router.hasRunningTurn(originKey)) continue;
			if (!router.sessionOps().childRunning(originKey)) {
				// Neither a child nor a ledger row: its mailbox is gone too.
				if (store.getOrigin(originKey) === undefined) this.#launched.delete(originKey);
				continue;
			}
			const now = startSettings(store, options.config, originKey);
			if (needsNewChild(store, options.config, originKey, was, now)) this.#stop(originKey);
		}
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
