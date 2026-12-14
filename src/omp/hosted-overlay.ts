// The overlay every hosted omp child gets first (`--config`, ahead of the owner's own overlay): `lsp.shared: false`.
import { join } from "node:path";

/**
 * Absolute path of `hosted-overlay.yml`, next to this module. `--config` overlays merge in argv order, so the owner's
 * overlay passed after this one still wins (a `lsp.shared: true` there re-enables the shared daemon).
 */
export function hostedOmpOverlayPath(): string {
	return join(import.meta.dir, "hosted-overlay.yml");
}

/**
 * `options` with `baseOverlayConfig` set to the hosted overlay, unless the run is isolated (`isolation`: its own
 * overlay already carries the isolation rules) or already carries a base overlay. Isolated runs must not get a local
 * path: the lane QA's argv is built for a remote host, where this file does not exist.
 */
export function withHostedBaseOverlay<T extends { isolation?: unknown; baseOverlayConfig?: string }>(
	options: T,
): T & { baseOverlayConfig?: string } {
	if (options.isolation !== undefined || options.baseOverlayConfig !== undefined) return options;
	return { ...options, baseOverlayConfig: hostedOmpOverlayPath() };
}
