import { remoteShellQuote } from "../dispatch/omp";
import { profileExportLines } from "../ops/host-health";

/** The remote runner script: drains the pending prompt queue through `omp -p` under a flock. */
export function buildRunnerScript(dirExpr: string, ompBin: string, args: readonly string[], profile?: string): string {
	return [
		"#!/usr/bin/env bash",
		"set -u",
		'export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"',
		...profileExportLines(profile),
		`DIR="${dirExpr}"`,
		`OMP_BIN=${remoteShellQuote(ompBin)}`,
		`OMP_ARGS=(${args.map(remoteShellQuote).join(" ")})`,
		'WD=$(cat "$DIR/workdir.txt")',
		"while true; do",
		'  exec 9>"$DIR/run.lock"',
		"  flock -n 9 || exit 0",
		"  while true; do",
		'    next=$(ls -1 "$DIR/pending"/*.txt 2>/dev/null | head -n 1 || true)',
		'    [ -z "$next" ] && break',
		'    prompt=$(cat "$next")',
		'    rm -f "$next"',
		"    extra=()",
		'    if [ -n "$(find "$DIR/session" -maxdepth 2 -name "*.jsonl" -print -quit 2>/dev/null)" ]; then',
		"      extra+=(--continue)",
		"    fi",
		'    out_json="$DIR/last-run.jsonl"',
		`    "$OMP_BIN" -p --mode json --session-dir "$DIR/session" "\${extra[@]}" "\${OMP_ARGS[@]}" -- "$prompt" >"$out_json" 2>"$DIR/last-stderr.txt"`,
		"    rc=$?",
		'    python3 - "$out_json" "$DIR/last-answer.txt" "$rc" <<\'PY\'',
		"import json, os, sys",
		"src, dst, rc = sys.argv[1], sys.argv[2], sys.argv[3]",
		'text = ""',
		"try:",
		'    with open(src, "r", encoding="utf-8", errors="replace") as f:',
		"        for line in f:",
		'            if not line.startswith(\'{"type":"message_end"\'):',
		"                continue",
		"            try:",
		"                ev = json.loads(line)",
		"            except Exception:",
		"                continue",
		'            msg = ev.get("message")',
		'            if not isinstance(msg, dict) or msg.get("role") != "assistant":',
		"                continue",
		'            parts = msg.get("content")',
		"            if isinstance(parts, list):",
		'                said = "".join(str(p.get("text", "")) for p in parts if isinstance(p, dict) and p.get("type") == "text")',
		"                if said.strip():",
		"                    text = said",
		"except Exception:",
		"    pass",
		"if not text.strip():",
		'    err = ""',
		"    try:",
		'        with open(os.path.join(os.path.dirname(dst), "last-stderr.txt"), "r", encoding="utf-8", errors="replace") as ef:',
		"            err = ef.read().strip()",
		"    except Exception:",
		"        pass",
		'    text = err or (f"(exit {rc})" if rc != "0" else "(빈 출력)")',
		'tmp = dst + ".tmp"',
		'with open(tmp, "w", encoding="utf-8") as out:',
		"    out.write(text)",
		"os.replace(tmp, dst)",
		"PY",
		"  done",
		"  flock -u 9",
		'  [ -n "$(ls -1 "$DIR/pending"/*.txt 2>/dev/null | head -n 1 || true)" ] || break',
		"done",
	].join("\n");
}

/** The `systemd-run` launch lines that start the runner unit, waiting out a unit still shutting down. */
export function systemdLaunchLines(unit: string, props: string): string {
	return [
		// Wait out a previous unit that is still shutting down, not just one that is active: `is-active` already
		// reports false while deactivating, and a `systemd-run` into that window fails with "unit already exists".
		`for _ in $(seq 1 150); do s=$(systemctl --user show "${unit}" -p ActiveState --value 2>/dev/null || echo inactive); case "$s" in active|activating|deactivating|reloading) sleep 0.1 ;; *) break ;; esac; done`,
		`systemctl --user reset-failed "${unit}" 2>/dev/null || true`,
		`systemd-run --user --unit="${unit}" --working-directory="$WD" -E OMP_WIKI_NOTE_DISABLE=1 ${props} -- /bin/bash "$DIR/runner.sh"`,
	].join("\n");
}
