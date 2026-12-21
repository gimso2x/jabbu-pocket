import { resolve } from "node:path";
import {
	asRecord,
	ConfigError,
	checkLaneModels,
	checkTopModel,
	definedOnly,
	invalid,
	OMP_PROFILE_PATTERN,
	OMP_THINKING_LEVELS,
	optionalString,
	recordAt,
	rejectUnknownKeys,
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
	const record = recordAt(configPath, raw, "presets");
	const out: Record<string, PresetConfig> = {};
	for (const [name, value] of Object.entries(record)) {
		if (!PRESET_NAME.test(name) || RESERVED_NAMES.has(name.toLowerCase())) invalid(configPath, `presets.${name}`);
		const item = asRecord(value);
		if (item === undefined) invalid(configPath, `presets.${name}`);
		rejectUnknownKeys(configPath, item, `presets.${name}`, PRESET_KEYS);
		const at = (key: string): string => `presets.${name}.${key}`;
		const label = optionalString(configPath, item, "label", at("label"));
		const model = checkTopModel(configPath, optionalString(configPath, item, "model", at("model")), at("model"));
		const thinking = optionalString(configPath, item, "thinking", at("thinking"));
		if (thinking !== undefined && !(OMP_THINKING_LEVELS as readonly string[]).includes(thinking)) {
			invalid(configPath, at("thinking"));
		}
		const ompProfile = optionalString(configPath, item, "ompProfile", at("ompProfile"));
		if (ompProfile !== undefined && !OMP_PROFILE_PATTERN.test(ompProfile)) invalid(configPath, at("ompProfile"));
		const overlayRaw = optionalString(configPath, item, "ompConfigOverlay", at("ompConfigOverlay"));
		const ompConfigOverlay = overlayRaw === undefined ? undefined : resolve(home, overlayRaw);
		const problem = ompConfigOverlay === undefined ? undefined : options.overlayProblem(ompConfigOverlay);
		if (ompConfigOverlay !== undefined && problem !== undefined && options.bootChecks !== false) {
			throw new ConfigError("config_invalid", ompConfigOverlay, `field=${at("ompConfigOverlay")} ${problem}`);
		}
		if (item.laneModels !== undefined) checkLaneModels(configPath, item.laneModels, at("laneModels"));
		const host = optionalString(configPath, item, "defaultDispatchHost", at("defaultDispatchHost"));
		if (host !== undefined && options.dispatchHosts !== undefined && !Object.hasOwn(options.dispatchHosts, host)) {
			invalid(configPath, at("defaultDispatchHost"));
		}
		out[name] = definedOnly({
			label,
			model,
			thinking,
			ompProfile,
			ompConfigOverlay,
			laneModels: item.laneModels as LaneModelTiers | undefined,
			defaultDispatchHost: host,
		});
	}
	return Object.keys(out).length === 0 ? undefined : out;
}
