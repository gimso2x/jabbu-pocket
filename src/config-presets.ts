import { resolve } from "node:path";
import {
	asRecord,
	ConfigError,
	checkLaneModels,
	checkTopModel,
	invalid,
	OMP_PROFILE_PATTERN,
	OMP_THINKING_LEVELS,
	optionalString,
} from "./config-validate";
import type { LaneModelTiers } from "./model-tiers";

/** Named conversation preset (e.g. "claude" for Opus + WSL) that overrides default omp settings per origin. */
export interface PresetConfig {
	label?: string;
	model?: string;
	thinking?: string;
	ompProfile?: string;
	ompConfigOverlay?: string;
	laneModels?: LaneModelTiers;
	defaultDispatchHost?: string;
}

const PRESET_NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
const RESERVED_NAMES = new Set(["default", "reset", "off", "none"]);
const PRESET_KEYS = new Set([
	"label",
	"model",
	"thinking",
	"ompProfile",
	"ompConfigOverlay",
	"laneModels",
	"defaultDispatchHost",
]);

export interface PresetsOfOptions {
	bootChecks?: boolean;
	dispatchHosts?: Record<string, unknown>;
	overlayProblem: (path: string) => string | undefined;
}

/** Validates top-level `presets` map; returns undefined when absent or empty. */
export function presetsOf(
	configPath: string,
	home: string,
	raw: unknown,
	options: PresetsOfOptions,
): Record<string, PresetConfig> | undefined {
	if (raw === undefined) return undefined;
	const record = asRecord(raw);
	if (record === undefined) invalid(configPath, "presets");
	const out: Record<string, PresetConfig> = {};
	for (const [name, value] of Object.entries(record)) {
		if (!PRESET_NAME.test(name) || RESERVED_NAMES.has(name.toLowerCase())) invalid(configPath, `presets.${name}`);
		const item = asRecord(value);
		if (item === undefined) invalid(configPath, `presets.${name}`);
		for (const key of Object.keys(item)) {
			if (!PRESET_KEYS.has(key)) invalid(configPath, `presets.${name}.${key}`);
		}
		const preset: PresetConfig = {};
		const label = optionalString(configPath, item, "label", `presets.${name}.label`);
		if (label !== undefined) preset.label = label;
		const modelRaw = optionalString(configPath, item, "model", `presets.${name}.model`);
		if (modelRaw !== undefined) preset.model = checkTopModel(configPath, modelRaw, `presets.${name}.model`);
		const thinking = optionalString(configPath, item, "thinking", `presets.${name}.thinking`);
		if (thinking !== undefined) {
			if (!(OMP_THINKING_LEVELS as readonly string[]).includes(thinking)) {
				invalid(configPath, `presets.${name}.thinking`);
			}
			preset.thinking = thinking;
		}
		const ompProfile = optionalString(configPath, item, "ompProfile", `presets.${name}.ompProfile`);
		if (ompProfile !== undefined) {
			if (!OMP_PROFILE_PATTERN.test(ompProfile)) invalid(configPath, `presets.${name}.ompProfile`);
			preset.ompProfile = ompProfile;
		}
		const overlayRaw = optionalString(configPath, item, "ompConfigOverlay", `presets.${name}.ompConfigOverlay`);
		if (overlayRaw !== undefined) {
			const resolved = resolve(home, overlayRaw);
			const problem = options.overlayProblem(resolved);
			if (problem !== undefined && options.bootChecks !== false) {
				throw new ConfigError("config_invalid", resolved, `field=presets.${name}.ompConfigOverlay ${problem}`);
			}
			preset.ompConfigOverlay = resolved;
		}
		if (item.laneModels !== undefined) {
			checkLaneModels(configPath, item.laneModels, `presets.${name}.laneModels`);
			preset.laneModels = item.laneModels as LaneModelTiers;
		}
		const host = optionalString(configPath, item, "defaultDispatchHost", `presets.${name}.defaultDispatchHost`);
		if (host !== undefined) {
			if (options.dispatchHosts !== undefined && !Object.hasOwn(options.dispatchHosts, host)) {
				invalid(configPath, `presets.${name}.defaultDispatchHost`);
			}
			preset.defaultDispatchHost = host;
		}
		out[name] = preset;
	}
	return Object.keys(out).length === 0 ? undefined : out;
}
