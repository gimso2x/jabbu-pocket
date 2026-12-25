// Named conversation presets (`config.presets`): which one an origin has chosen, the thread's inheritance from its
// channel, the order that picks a conversation's model and thinking, the one call that applies a preset, and the
// `!preset` answer. The daemon hands in the live blocks and the ledger;
// nothing here reads `config.json` itself, so `!preset` and `jabbu_set_preset` judge identically.

import type { JabbuConfig, PresetConfig } from "../config";
import type { Store } from "../store/db";
import type { OriginRow } from "../store/db-rows";
import { queuedModelKey } from "./mailbox-log-text";
import { clearPresetFailure } from "./mailbox-session-guard";
import type { MailboxDeps, MailboxHost } from "./mailbox-types";
import { splitModel } from "./model-id";
import { chatOriginKey, parseChatOrigin } from "./origin-key";
import { MONITOR_ORIGIN_PREFIX } from "./origin-prefixes";
import { COMMAND_TEXT } from "./types";

/** Cursor key prefix of an origin's chosen preset (`origin_preset:<originKey>`); a thread without one inherits its channel's. */
export const PRESET_CURSOR_PREFIX = "origin_preset:";

/** The words `!preset` takes as "no preset": the origin's model, thinking and profile fall back to config again. */
const RESET_WORDS: Record<string, true> = {
	default: true,
	기본: true,
	해제: true,
	reset: true,
	off: true,
	none: true,
	끄기: true,
};

/** What one preset call needs from the ledger (`Store` has all of it). */
type PresetStore = Pick<Store, "getCursor" | "setCursor" | "deleteCursor" | "getOrigin" | "setOriginSettings">;

/** An origin's preset as it resolves: the name, its block, and whether the name came from the parent channel. */
export interface ResolvedPreset {
	name: string;
	preset: PresetConfig;
	inherited: boolean;
}

/** What the argument of `!preset` (or `jabbu_set_preset`) asked for: a switch, a reset, a near miss, or no such name. */
export type PresetPick =
	| { kind: "preset"; name: string }
	| { kind: "reset" }
	| { kind: "ambiguous"; candidates: string[] }
	| { kind: "missing" };

export const presetCursorKey = (originKey: string): string => `${PRESET_CURSOR_PREFIX}${originKey}`;

/** The channel origin a thread inherits its preset from; undefined for an origin that is no thread (or no chat key). */
function parentOriginKey(originKey: string): string | undefined {
	const ref = parseChatOrigin(originKey);
	return ref?.threadId === undefined ? undefined : chatOriginKey({ ...ref, threadId: undefined });
}

/** The preset name in force for `originKey`: its own cursor, else its parent channel's (`inherited: true`). */
export function effectivePresetName(
	store: Pick<Store, "getCursor">,
	originKey: string,
): { name: string; inherited: boolean } | undefined {
	const own = store.getCursor(presetCursorKey(originKey));
	if (own !== undefined && own !== "") return { name: own, inherited: false };
	const parent = parentOriginKey(originKey);
	if (parent === undefined) return undefined;
	const inherited = store.getCursor(presetCursorKey(parent));
	return inherited === undefined || inherited === "" ? undefined : { name: inherited, inherited: true };
}

/** The preset block in force for `originKey`; undefined when none is chosen or `config.presets` no longer names it. */
export function resolveOriginPreset(
	store: Pick<Store, "getCursor">,
	presets: Record<string, PresetConfig> | undefined,
	originKey: string,
): ResolvedPreset | undefined {
	if (presets === undefined) return undefined;
	const effective = effectivePresetName(store, originKey);
	if (effective === undefined) return undefined;
	const preset = presets[effective.name];
	return preset === undefined ? undefined : { name: effective.name, preset, inherited: effective.inherited };
}

/** What decides a conversation's model and thinking besides its ledger row. */
export type OriginSettingsDeps = Pick<
	MailboxDeps,
	"store" | "originKey" | "presets" | "defaultModel" | "defaultThinking"
>;

/** A conversation's model and thinking as `expectedOriginSettings` picks them. */
export interface ExpectedOriginSettings {
	/** The chat-chosen model in force (`!model` here or in the parent channel, a monitor's own); null when none is. */
	pinnedModel: string | null;
	/** Whether `pinnedModel` is the parent channel's. */
	modelInherited: boolean;
	pinnedThinking: string | null;
	/** The model without a pinned one: the preset's in force, else the config default. */
	unpinnedModel: string | undefined;
	model: string | undefined;
	thinking: string | undefined;
}

/**
 * The one order that picks a conversation's model and thinking, each on its own; the nearer choice wins: the origin's
 * own pin (a monitor's row for a monitor), the preset a thread chose itself, its channel's pin, the channel's preset,
 * the config default. A thread's own preset stands in for the channel's whole block, so what it leaves out is never taken from there. `origin` is its ledger row; without one it pins nothing of its own.
 */
export function expectedOriginSettings(
	deps: OriginSettingsDeps,
	origin: Pick<OriginRow, "model" | "thinking"> | undefined,
): ExpectedOriginSettings {
	const { store, originKey } = deps;
	const monitor = originKey.startsWith(MONITOR_ORIGIN_PREFIX)
		? store.monitors.getMonitor(originKey.slice(MONITOR_ORIGIN_PREFIX.length))
		: undefined;
	const resolved = resolveOriginPreset(store, deps.presets?.(), originKey);
	const own = resolved?.inherited === false ? resolved.preset : undefined;
	const parentKey = parentOriginKey(originKey);
	const channel = parentKey === undefined ? undefined : store.getOrigin(parentKey);
	const ownModel = monitor?.model ?? origin?.model ?? null;
	const pinnedModel = ownModel ?? (own?.model === undefined ? (channel?.model ?? null) : null);
	const pinnedThinking =
		monitor?.thinking ?? origin?.thinking ?? (own?.thinking === undefined ? (channel?.thinking ?? null) : null);
	const unpinnedModel = resolved?.preset.model ?? deps.defaultModel;
	return {
		pinnedModel,
		modelInherited: ownModel === null && pinnedModel !== null,
		pinnedThinking,
		unpinnedModel,
		model: pinnedModel ?? unpinnedModel,
		thinking: pinnedThinking ?? resolved?.preset.thinking ?? deps.defaultThinking,
	};
}

/** `arg` as a pick: a reset word, an exact name, an exact label, or a unique fragment of a name, label or model id. */
export function matchPresetArg(presets: Record<string, PresetConfig>, arg: string): PresetPick {
	const needle = arg.trim().toLowerCase();
	if (needle === "") return { kind: "missing" };
	if (Object.hasOwn(RESET_WORDS, needle)) return { kind: "reset" };
	const names = Object.keys(presets);
	const exact = names.find((name) => name.toLowerCase() === needle);
	if (exact !== undefined) return { kind: "preset", name: exact };
	const labelled = names.filter((name) => (presets[name]?.label ?? "").toLowerCase() === needle);
	const labelHit = labelled.length === 1 ? labelled[0] : undefined;
	if (labelHit !== undefined) return { kind: "preset", name: labelHit };
	// A model id is searched only after the exact name and label: `anthropic/claude-opus-5-5` must not steal `claude`.
	const partial = names.filter(
		(name) =>
			name.toLowerCase().includes(needle) ||
			(presets[name]?.label ?? "").toLowerCase().includes(needle) ||
			(presets[name]?.model ?? "").toLowerCase().includes(needle),
	);
	const only = partial.length === 1 ? partial[0] : undefined;
	if (only !== undefined) return { kind: "preset", name: only };
	if (partial.length > 1) return { kind: "ambiguous", candidates: partial };
	return { kind: "missing" };
}

/**
 * Writes the pick to the ledger and drops the origin's own model/thinking, so the preset's values (or config's, on a
 * reset) decide the next child. A thread writes its own cursor, which then wins over the channel's.
 */
export function applyOriginPreset(store: PresetStore, originKey: string, pick: PresetPick): void {
	if (pick.kind === "reset") store.deleteCursor(presetCursorKey(originKey));
	else if (pick.kind === "preset") store.setCursor(presetCursorKey(originKey), pick.name);
	else return;
	if (store.getOrigin(originKey) !== undefined) store.setOriginSettings(originKey, { model: null, thinking: null });
	// The later choice wins over a `!model` still waiting for the turn's end.
	store.deleteCursor(queuedModelKey(originKey));
	clearPresetFailure(store, originKey, "model");
	clearPresetFailure(store, originKey, "thinking");
}

/**
 * The answer to an applied switch or reset, read back from the ledger: what the next turn really starts on, so a preset
 * or pin the thread still takes from its channel is named. `!preset` and `jabbu_set_preset` both answer with it.
 */
export function presetAppliedText(
	deps: OriginSettingsDeps,
	pick: Extract<PresetPick, { kind: "preset" | "reset" }>,
): string {
	const presets = deps.presets?.();
	const { pinnedModel, pinnedThinking } = expectedOriginSettings(deps, deps.store.getOrigin(deps.originKey));
	// The origin's own pins are gone by now: what is left is the channel's.
	const pins = [
		...(pinnedModel === null ? [] : [`모델 ${pinnedModel}`]),
		...(pinnedThinking === null ? [] : [`thinking ${pinnedThinking}`]),
	].join(", ");
	const kept = pins === "" ? "" : ` 채널에서 고정한 ${pins}은(는) 그대로 쓰입니다.`;
	if (pick.kind === "preset") {
		const title = presetTitle(pick.name, presets?.[pick.name] ?? {});
		return `🔀 프리셋을 ${title}(으)로 바꿨습니다. 이 대화방의 다음 작업부터 적용됩니다.${kept}`;
	}
	const inherited = resolveOriginPreset(deps.store, presets, deps.originKey);
	const reset = "↩️ 프리셋을 해제했습니다. 이 대화방의 다음 작업은";
	if (inherited !== undefined)
		return `${reset} 채널에서 물려받은 프리셋 ${presetTitle(inherited.name, inherited.preset)}(으)로 시작합니다.${kept}`;
	return pins === ""
		? `${reset} config 기본 설정으로 시작합니다.`
		: `${reset} 채널에서 고정한 ${pins}(으)로 시작합니다.`;
}

/** The omp settings a preset block overrides in lists: model, profile, and whether it changes the lane tiers. */
function presetDetail(preset: PresetConfig): string {
	return [
		...(preset.model === undefined ? [] : [preset.model]),
		...(preset.thinking === undefined ? [] : [`thinking ${preset.thinking}`]),
		...(preset.ompProfile === undefined ? [] : [`profile ${preset.ompProfile}`]),
		...(preset.laneModels === undefined ? [] : ["레인 모델"]),
		...(preset.defaultDispatchHost === undefined ? [] : [`기본 호스트 ${preset.defaultDispatchHost}`]),
	].join(" · ");
}

/** A preset in a list: its `label` when it has one, else its name. */
export function presetTitle(name: string, preset: PresetConfig): string {
	return preset.label === undefined || preset.label === "" ? name : `${name} (${preset.label})`;
}

/** The `!preset` list answer's lines: the preset in force, every configured block, and how to switch. */
function presetListLines(
	presets: Record<string, PresetConfig>,
	store: Pick<Store, "getCursor">,
	originKey: string,
): string[] {
	const current = effectivePresetName(store, originKey);
	const names = Object.keys(presets);
	return [
		current === undefined
			? "현재 프리셋: 없음 (config 기본 설정)"
			: `현재 프리셋: ${current.name}${current.inherited ? " (채널에서 상속)" : ""} 🤖`,
		...names.map((name, i) => {
			const preset = presets[name] ?? {};
			const detail = presetDetail(preset);
			const mark = name === current?.name ? " ◀" : "";
			return `${i + 1}. ${presetTitle(name, preset)}${detail === "" ? "" : ` — ${detail}`}${mark}`;
		}),
		`바꾸기: \`${COMMAND_TEXT.preset} <이름|기본>\``,
	];
}

/** The `!preset` list answer. */
export function presetListText(
	presets: Record<string, PresetConfig>,
	store: Pick<Store, "getCursor">,
	originKey: string,
): string {
	return presetListLines(presets, store, originKey).join("\n");
}

/**
 * `!preset [이름|기본]`: lists, switches or clears the origin's preset. A switch stops the child (the session is kept),
 * so the next turn opens under the preset's model, thinking, profile and overlay.
 */
export async function presetCommand(host: MailboxHost, arg: string): Promise<string> {
	const { originKey, store, log } = host.deps;
	const configured = host.deps.presets?.();
	const presets = configured ?? {};
	const pick = matchPresetArg(presets, arg);
	// A reset works without `presets`: no other chat command clears a thinking value the removed `!thinking` pinned.
	if (configured === undefined && pick.kind !== "reset")
		return "프리셋이 설정되어 있지 않습니다 (config.json `presets`).";
	if (arg === "") return presetListText(presets, store, originKey);
	if (pick.kind === "ambiguous") return [`프리셋을 하나로 고를 수 없습니다: ${arg}`, ...pick.candidates].join("\n");
	if (pick.kind === "missing") {
		return [`그런 프리셋이 없습니다: ${arg}`, `있는 프리셋: ${Object.keys(presets).join(", ")}`].join("\n");
	}
	applyOriginPreset(store, originKey, pick);
	log.info("preset_set", { origin: originKey, preset: pick.kind === "preset" ? pick.name : null });
	// Only an idle conversation gets here. Inheriting threads are the daemon's to compare (and to leave mid-turn).
	await host.stopDriver();
	host.deps.onPresetApplied?.(originKey);
	// Rows held for the former model's provider go out now.
	host.requestRedrain();
	return presetAppliedText(host.deps, pick);
}

/** `config` with the preset's omp settings on top; a key the preset leaves out keeps the config's. */
export function withPresetConfig(config: JabbuConfig, preset: PresetConfig): JabbuConfig {
	return {
		...config,
		...(preset.model === undefined ? {} : { model: preset.model }),
		...(preset.thinking === undefined ? {} : { thinking: preset.thinking }),
		...(preset.ompProfile === undefined ? {} : { ompProfile: preset.ompProfile }),
		...(preset.ompConfigOverlay === undefined ? {} : { ompConfigOverlay: preset.ompConfigOverlay }),
	};
}

/** The child's `provider`/`model`: the preset's own `model`, else the config's split model. */
export function presetOmpModel(
	preset: PresetConfig,
	base: { provider?: string; model?: string },
): { provider?: string; model?: string } {
	return preset.model === undefined ? base : splitModel(preset.model);
}
