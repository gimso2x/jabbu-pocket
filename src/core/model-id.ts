// `provider/model` of config.json (and of a preset block) as the two RpcClient options; shared by the daemon's boot
// model, the preset override and `jabbu-pocket omp` so none of them carries its own split.

/** `provider/model` in config.json becomes the two RpcClient options. */
export function splitModel(model: string | undefined): { provider?: string; model?: string } {
	if (model === undefined) return {};
	const slash = model.indexOf("/");
	return slash === -1 ? { model } : { provider: model.slice(0, slash), model: model.slice(slash + 1) };
}

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"]);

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

/**
 * What to hand `setModel` for a configured model: `models` (the child's list) holds bare ids, so a `:thinking` suffix
 * is split off. An id the list holds as written merely ends that way and stays whole.
 */
export function splitListedModel(
	models: readonly string[] | undefined,
	configured: string,
): { model: string; thinking?: string } {
	const parsed = models?.includes(configured) === true ? undefined : parseFallbackSelector(configured);
	return parsed?.thinking === undefined ? { model: configured } : parsed;
}
