/**
 * Loads every module the daemon could still `require` later, so one process runs one version of the code. The checkout
 * under a running daemon changes (an update fast-forwards it before the restart), and a first use after that would link
 * the new file against the old modules in memory ("Export named … not found").
 * @returns how many files were loaded or already in memory.
 */
export function preloadDaemonModules(srcDir: string): number {
	const files = [...new Bun.Glob("**/*.ts").scanSync(srcDir)].filter((file) => !NOT_THE_DAEMON.test(file)).sort();
	for (const file of files) require(`${srcDir}/${file}`);
	return files.length;
}

/** The CLI and the development checks run as processes of their own; the watchdog's file is a worker thread's body. */
const NOT_THE_DAEMON = /^(?:main\.ts|cli\/.*|dev\/.*|daemon\/watchdog-worker\.ts)$|\.d\.ts$/;
