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

/** `parseFallbackSelector` for a model the owner wrote, whose provider may be left out: `id[@vendor][:thinking]`. */
export function parseModelSelector(raw: string): { model: string; thinking?: string } | undefined {
	if (raw.includes("/")) return parseFallbackSelector(raw);
	const parsed = parseFallbackSelector(`x/${raw.trim()}`);
	return parsed === undefined ? undefined : { ...parsed, model: parsed.model.slice(2) };
}

/** The entry of `models` that `id` names. Without a provider it is the one entry of that name; several stay unresolved. */
function listedAs(models: readonly string[] | undefined, id: string): string | undefined {
	if (models === undefined || models.includes(id)) return models && id;
	if (id.includes("/")) return undefined;
	const named = models.filter((model) => splitModel(model).model === id);
	return named.length === 1 ? named[0] : undefined;
}

/**
 * What to hand `setModel` for a configured model: `models` (the child's list) holds `provider/id`, so a left-out
 * provider is filled in and a `:thinking` suffix is split off. An id the list holds as written merely ends that way and
 * stays whole.
 */
export function splitListedModel(
	models: readonly string[] | undefined,
	configured: string,
): { model: string; thinking?: string } {
	const whole = listedAs(models, configured);
	const parsed = whole === undefined ? parseModelSelector(configured) : undefined;
	if (parsed === undefined) return { model: whole ?? configured };
	const model = listedAs(models, parsed.model);
	return parsed.thinking === undefined
		? { model: model ?? configured }
		: { model: model ?? parsed.model, thinking: parsed.thinking };
}
