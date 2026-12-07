// `config.json` reload triggers: SIGHUP and the file watcher share one guarded `reloadConfig` call.
import { join } from "node:path";
import { errorFields } from "../channel/text";
import { type FileWatch, type FileWatchOptions, watchFiles } from "../core/file-watch";
import type { Logger } from "../log";
import type { Daemon } from "./daemon";

/** A throw inside `reloadConfig` (a closed or busy store when the trigger lands mid-shutdown, a quota poll hitting
 * the same store) must not become a fatal exit — the IPC `reload` op already answers `{ ok: false }` for the same
 * failure, and `reloadConfig` itself only guards the config load. */
export function reloadGuarded(daemon: Daemon, log: Logger, trigger: "sighup" | "watch"): void {
	try {
		daemon.reloadConfig(trigger);
	} catch (error) {
		log.warn("config_reload_failed", {
			trigger,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/** Reloads the config when `<homeDir>/config.json` changes. Start it after `daemon.start()`, stop it before `daemon.stop()`. */
export function startConfigWatch(options: {
	homeDir: string;
	daemon: Daemon;
	log: Logger;
	watch?: (options: FileWatchOptions) => FileWatch;
}): { stop(): void } {
	const watcher = (options.watch ?? watchFiles)({
		paths: [join(options.homeDir, "config.json")],
		onChange: () => reloadGuarded(options.daemon, options.log, "watch"),
		onError: (error) => options.log.warn("config_watch_error", errorFields(error)),
	});
	return { stop: () => watcher.close() };
}
