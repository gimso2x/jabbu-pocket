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
		// Taken by rename: a start that failed, or a look (`lookLines`), may be moving the same file away right now, and an
		// instruction someone else took must not run here too.
		'    if ! mv "$next" "$DIR/pending/current" 2>/dev/null; then [ ! -e "$next" ] || exit 1; continue; fi',
		'    prompt=$(cat "$DIR/pending/current")',
		'    rm -f "$DIR/pending/current"',
		// Gone before omp runs: a runner that dies during this one must not leave the earlier answer to be read as its own.
		'    rm -f "$DIR/last-answer.txt"',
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
		"    text = err",
		'if rc != "0":',
		// What a failed run wrote is not its final answer, so say so: last, as `read` serves only the end of a long one.
		'    mark = f"(비정상 종료: 종료 코드 {rc})"',
		'    text = f"{text}\\n{mark}" if text else mark',
		"elif not text:",
		'    text = "(빈 출력)"',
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

/** Where a start queues its instruction; it sorts ahead of every follow-up. */
export const START_PROMPT = "0000-start.txt";
/** Where a look moves it, so that a start still running over there cannot take it back. Sorts ahead of the next start. */
const KEPT_START_PROMPT = "0000-start-kept.txt";

/**
 * What tells one instruction from every other on the host: `SAVED`, its text before it is queued, and `SENT`, its
 * record, a dangling symlink (created with its content in one step, and only if there is none) that says `sent`. The
 * order is save (whole, or the script ends there), record, queue by renaming `SAVED`. So the instruction was queued
 * exactly when the record is there and the saved file is not, at whatever step the script stops. `lookLines` reads it
 * that way.
 */
const instructionPaths = (id: string): string[] => [`SENT="$DIR/${id}.sent"`, `SAVED="$DIR/pending/${id}.tmp"`];

/**
 * The first half of a send, reading the instruction `text` from stdin; `queueLine` is the second. Needs
 * `forgetUnsentLine` on exit. An ssh client killed halfway does not stop this script: `cat` sees an ordinary end of
 * input after a part of the text, so only the length, which travels in the script itself, tells that it is a part.
 */
export function recordLines(id: string, text: string): string {
	const bytes = Buffer.byteLength(text, "utf8");
	return [
		...instructionPaths(id),
		`cat > "$DIR/pending/${id}.tmp"`,
		'GOT=$(wc -c < "$SAVED" | tr -d " ")',
		`[ "$GOT" = ${bytes} ] || { echo "지시가 ${bytes}바이트 중 \${GOT}바이트만 닿아 보내지 않았습니다" >&2; exit 1; }`,
		'WHY=$(ln -s sent "$SENT" 2>&1) || { echo "지시 기록을 남기지 못해 보내지 않았습니다: $WHY" >&2; exit 1; }',
	].join("\n");
}

/** Queues the recorded instruction. */
export const queueLine = (id: string, file: string): string => `mv "$DIR/pending/${id}.tmp" "$DIR/pending/${file}"`;

/** Removes an instruction that was not queued. Record first: without it the saved file alone says "not queued". */
export const forgetUnsentLine = (id: string): string =>
	`if [ -e "$DIR/pending/${id}.tmp" ]; then rm -f "$DIR/${id}.sent"; rm -f "$DIR/pending/${id}.tmp"; fi`;

/**
 * Sets `CAME` to what became of a lost instruction: `yes`, `no` or `unknown`. The script that was sending it may still
 * be running, so each answer is first made final: `no` leaves a record of its own (`void`) or takes the saved text
 * away, after which that script fails before it queues; `yes` moves a start's prompt out of the reach of its undo.
 */
export function lookLines(lost: { kind: "start" | "followup"; id: string }): string {
	return [
		...instructionPaths(lost.id),
		"look() {",
		// Again when unknown: a start undoing itself meanwhile can change what these checks read, at most four times (the
		// prompt taken back, the record, the saved file and the directory removed). A fifth pass sees it settled.
		"  for _ in 1 2 3 4 5; do",
		'  mkdir -p "$DIR" 2>/dev/null',
		'  if ln -s void "$SENT" 2>/dev/null || [ "$(readlink "$SENT")" = void ]; then CAME=no',
		// `.void` outlives the record until both are gone: a look cut off in between still reads `no`.
		'  elif mv "$SAVED" "$SAVED.void" 2>/dev/null || [ -e "$SAVED.void" ]; then CAME=no; rm -f "$SENT"; rm -f "$SAVED.void"',
		'  elif [ -L "$SENT" ] && [ ! -e "$SAVED" ]; then CAME=yes',
		"  else CAME=unknown; continue; fi",
		"  break; done",
		"}",
		"look",
		...(lost.kind === "start"
			? [
					// Every start queues under one name, so another start's record means ours may have been replaced unrun.
					'for f in "$DIR"/start-*.sent; do if [ "$CAME" = yes ] && [ "$f" != "$SENT" ] && [ "$(readlink "$f")" = sent ]; then CAME=unknown; fi; done',
					// Not there: it was run, or its start has just taken it back, which a second look tells apart.
					`[ "$CAME" != yes ] || mv "$DIR/pending/${START_PROMPT}" "$DIR/pending/${KEPT_START_PROMPT}" 2>/dev/null || look`,
				]
			: []),
	].join("\n");
}

/**
 * Lines (before the first `mkdir` of a start script, under `set -eu`) that make a failed start leave nothing of itself
 * behind: a leftover `session/` would turn a retry into a follow-up that runs the old instruction too. The script sets
 * `STAGED=1` once its three files are backed up (`keep`), `MINE` to its prompt file's inode before queueing it, and
 * `DONE=1` once the unit is launched.
 */
export function startUndoLines(unit: string, id: string): string {
	const queued = `"$DIR/pending/${START_PROMPT}"`;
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
		// By inode: a concurrent start may have renamed its own prompt over ours, and that one must stay. Taken back to where
		// it was saved, which is "not queued" again; a prompt that is no longer there was run or kept, and so is its record.
		`    case "$(ls -i ${queued} 2>/dev/null)" in "$MINE "*)`,
		`      if mv ${queued} "$DIR/pending/${id}.tmp" && [ -e ${queued}.prev ]; then mv -f ${queued}.prev ${queued}; fi ;;`,
		"    esac",
		`    ${forgetUnsentLine(id)}`,
		'    rm -f "$DIR/runner.sh.$$.tmp"',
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
