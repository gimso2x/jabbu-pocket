import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { trackedTempDir } from "./tracked-temp-dir";

export interface InstallerRunnerOptions {
	script: string;
	prefix: string;
	archiveBytes: string;
	extractShim: { name: string; body: string };
	dirs: string[];
}

/** Write an executable shim; every call appends its argv (and optional stdin) to the shared log. */
function shim(dir: string, name: string, body: string): void {
	const file = join(dir, name);
	writeFileSync(file, `#!/usr/bin/env bash\nset -u\nstate=$SHIM_STATE\necho "${name} $*" >> "$state/log"\n${body}`);
	chmodSync(file, 0o755);
}

/** Builds a runner that invokes `options.script` with fake curl/timeout/sleep/uname/sha256sum and extractor shims on PATH. */
export function makeInstallerRunner(options: InstallerRunnerOptions) {
	const createShims = (): string => {
		const dir = trackedTempDir(options.dirs, `${options.prefix}-shims-`);
		const state = join(dir, "state");
		mkdirSync(state);
		writeFileSync(join(state, "count"), "0");
		shim(
			dir,
			"timeout",
			`while [ $# -gt 0 ]; do case "$1" in --kill-after=*|--kill-after|[0-9]*s) shift ;; *) break ;; esac; done\nexec "$@"\n`,
		);
		shim(
			dir,
			"curl",
			`n=$(( $(cat "$SHIM_STATE/count") + 1 )); echo "$n" > "$SHIM_STATE/count"
[ "$n" -le "\${FAIL_TIMES:-0}" ] && exit "\${FAIL_EXIT:-1}"
out=""; prev=""
for a in "$@"; do [ "$prev" = "-o" ] && out=$a; prev=$a; done
printf '${options.archiveBytes}' > "$out"\nexit 0\n`,
		);
		shim(dir, "sleep", "exit 0\n");
		shim(dir, "uname", `echo "$SHIM_ARCH"\n`);
		shim(dir, "sha256sum", `cat >> "$SHIM_STATE/stdin"\n[ "\${SHA_OK:-1}" = "1" ]\n`);
		shim(dir, options.extractShim.name, options.extractShim.body);
		return dir;
	};

	return (binDir: string, env: Record<string, string>, arch = "x86_64") => {
		const shimsDir = createShims();
		const state = join(shimsDir, "state");
		const p = Bun.spawnSync(["bash", options.script, binDir], {
			env: {
				PATH: `${shimsDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
				SHIM_STATE: state,
				SHIM_ARCH: arch,
				...env,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const log = existsSync(join(state, "log")) ? readFileSync(join(state, "log"), "utf8") : "";
		const stdin = existsSync(join(state, "stdin")) ? readFileSync(join(state, "stdin"), "utf8") : "";
		return {
			code: p.exitCode,
			out: new TextDecoder().decode(p.stdout),
			err: new TextDecoder().decode(p.stderr),
			log,
			stdin,
		};
	};
}
