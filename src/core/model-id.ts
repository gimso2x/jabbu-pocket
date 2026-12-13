// `provider/model` of config.json (and of a preset block) as the two RpcClient options; shared by the daemon's boot
// model, the preset override and `jabbu-pocket omp` so none of them carries its own split.

/** `provider/model` in config.json becomes the two RpcClient options. */
export function splitModel(model: string | undefined): { provider?: string; model?: string } {
	if (model === undefined) return {};
	const slash = model.indexOf("/");
	return slash === -1 ? { model } : { provider: model.slice(0, slash), model: model.slice(slash + 1) };
}
