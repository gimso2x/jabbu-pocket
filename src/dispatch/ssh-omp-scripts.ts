import { readFileSync } from "node:fs";
import { profileExportLines } from "../core/remote-shell";
import { hostedOmpOverlayPath } from "../omp/hosted-overlay";
import { remoteShellQuote } from "./omp";

/**
 * One bash command that writes the hosted overlay to `path` (a shell word the caller already quoted). The remote host has
 * no copy of this package, so the file's content travels inside the script; base64 keeps it one quoting-safe word.
 */
export function hostedOverlayLine(path: string): string {
	const encoded = Buffer.from(readFileSync(hostedOmpOverlayPath(), "utf8"), "utf8").toString("base64");
	return `printf '%s' '${encoded}' | base64 -d > ${path}`;
}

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
		// EXIT only: interrupt() relies on SIGINT killing the runner, and bash still runs this trap on a fatal signal.
		"OVERLAY=",
		`trap 'rm -f "$OVERLAY"' EXIT`,
		// One private file per runner, so a runner losing the lock never removes the winner's overlay.
		`if ! OVERLAY=$(mktemp "\${TMPDIR:-/tmp}/jabbu-overlay.XXXXXX.yml") || ! ${hostedOverlayLine('"$OVERLAY"')}; then`,
		`  printf '%s\\n' 'omp 설정 오버레이 임시 파일을 만들지 못해 실행하지 않았습니다.' > "$DIR/last-answer.txt"`,
		"  exit 1",
		"fi",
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
		`    "$OMP_BIN" -p --mode json --session-dir "$DIR/session" "\${extra[@]}" --config "$OVERLAY" "\${OMP_ARGS[@]}" -- "$prompt" >"$out_json" 2>"$DIR/last-stderr.txt"`,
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

/**
 * The lines that install `runner` as `$DIR/runner.sh`. Written aside and renamed: bash reads a running script by offset,
 * so an in-place rewrite could feed a still-exiting runner the middle of the new one.
 */
export function runnerWriteLines(runner: string): string {
	return [
		`cat <<'__JABBU_RUNNER__' > "$DIR/runner.sh.$$.tmp"\n${runner}\n__JABBU_RUNNER__`,
		'chmod 700 "$DIR/runner.sh.$$.tmp"',
		'mv -f "$DIR/runner.sh.$$.tmp" "$DIR/runner.sh"',
	].join("\n");
}

/**
 * Lines (before the first `mkdir` of a start script, under `set -eu`) that make a failed start leave nothing of itself
 * behind: a leftover `session/` would turn a retry into a follow-up that runs the old instruction too. The script sets
 * `STAGED=1` once its three files are backed up (`keep`), `MINE` to its prompt file's inode line, and `DONE=1` once the
 * unit is launched.
 */
export function startUndoLines(unit: string): string {
	return [
		"DONE=",
		"STAGED=",
		"MINE=",
		"MADE_DIR=",
		"MADE_SESSION=",
		"MADE_PENDING=",
		'[ -d "$DIR" ] || MADE_DIR=1',
		'[ -d "$DIR/session" ] || MADE_SESSION=1',
		'[ -d "$DIR/pending" ] || MADE_PENDING=1',
		'keep() { rm -f "$1.prev"; if [ -e "$1" ]; then cp -p "$1" "$1.prev"; fi; }',
		'restore() { if [ -e "$1.prev" ]; then mv -f "$1.prev" "$1"; else rm -f "$1"; fi; }',
		"undo() {",
		"  rc=$?",
		"  set +e",
		'  if [ -z "$DONE" ]; then',
		'    [ "$rc" -ne 0 ] || rc=1',
		// By inode: a concurrent start may have renamed its own prompt over ours, and that one must stay.
		'    if [ -n "$MINE" ] && [ "$(ls -i "$DIR/pending/0000-start.txt" 2>/dev/null)" = "$MINE" ]; then restore "$DIR/pending/0000-start.txt"; fi',
		'    rm -f "$DIR/pending/0000-start.txt.tmp" "$DIR/runner.sh.$$.tmp"',
		// Another start won the race: its unit owns the directory, workdir and runner; only our prompt goes.
		`    if ! systemctl --user is-active -q "${unit}"; then`,
		'      if [ -n "$STAGED" ]; then',
		'        restore "$DIR/workdir.txt"',
		'        restore "$DIR/runner.sh"',
		"      fi",
		// `rmdir`, never `rm -rf`: anything someone else put there keeps the directory.
		'      [ -z "$MADE_PENDING" ] || rmdir "$DIR/pending" 2>/dev/null',
		'      [ -z "$MADE_SESSION" ] || rmdir "$DIR/session" 2>/dev/null',
		'      [ -z "$MADE_DIR" ] || rmdir "$DIR" 2>/dev/null',
		"    fi",
		"  fi",
		'  rm -f "$DIR/pending/0000-start.txt.prev" "$DIR/workdir.txt.prev" "$DIR/runner.sh.prev"',
		'  exit "$rc"',
		"}",
		"trap undo EXIT",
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
