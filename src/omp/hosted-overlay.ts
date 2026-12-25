// The overlay every hosted omp child gets first (`--config`, ahead of the owner's own overlay): `lsp.shared: false`,
// `lsp.lazy: true`, `lsp.diagnosticsOnWrite: false`, `lsp.diagnosticsOnEdit: false`, `lsp.formatOnWrite: false`,
// `mcp.shared: false`, and `tools.textToolCalls: false`.
import { join } from "node:path";

/**
 * Absolute path of `hosted-overlay.yml`, next to this module. `--config` overlays merge in argv order, so the owner's
 * overlay passed after this one still wins (a `lsp.shared: true`, `lsp.diagnosticsOnWrite: true`, or `mcp.shared: true`
 * there re-enables it).
 */
export function hostedOmpOverlayPath(): string {
	return join(import.meta.dir, "hosted-overlay.yml");
}

/**
 * `options` with `baseOverlayConfig` set to the hosted overlay, unless the run is isolated (`isolation`: its own
 * overlay already carries the isolation rules) or already carries a base overlay.
 */
export function withHostedBaseOverlay<T extends { isolation?: unknown; baseOverlayConfig?: string }>(
	options: T,
): T & { baseOverlayConfig?: string } {
	if (options.isolation !== undefined || options.baseOverlayConfig !== undefined) return options;
	return { ...options, baseOverlayConfig: hostedOmpOverlayPath() };
}
