// Every CLI usage line in one leaf module. `help.ts` prints them and each command module names its own, so
// `jabbu-pocket --help` and `<command> --help` load this file and nothing else: no command module (and none of the
// daemon, dashboard or ledger code behind them) is read to print a usage line (§8 CLI cold start).
// No imports here on purpose; importing a command module from this file would bring the cold start back.

export const INIT_USAGE = `  init [--platform discord] --owner <Discord user id> --app-id <application id> [--omp <abs path>] [--workspace <dir>] | --help
                                 create the home (0700), secrets/ (0700), the workspace and a minimal config.json (0600);
                                 --omp defaults to omp on PATH, --workspace to <home>/workspace; never writes tokens and
                                 never touches an existing config.json (exit 2)
`;

export const UNITS_USAGE = `  units render [--out <dir>] [--dry-run] [--instance <name>]
                                 fill packaging/*.service|*.timer with this bun, this checkout and HOME (plus
                                 JABBU_HOME when set) and write them to --out (default ~/.config/systemd/user);
                                 --dry-run prints '# <file>' + content instead; an existing file with other content is
                                 never overwritten (exit 2, nothing written); never runs systemctl;
                                 --instance <name> (^[a-z][a-z0-9-]{0,23}$, needs JABBU_HOME) renders a second install
                                 as jabbu-<name>[-backup|-gc].service|timer, without the dashboard unit; backup, gc,
                                 dashboard and names ending in -backup/-gc/-dashboard are taken by other units' names
`;

export const UPLOAD_USAGE =
	"  upload --origin <key> --path <file> [--thread <ts>] [--title <t>] [--comment <t>] [--json]  upload a file to chat and print its message URL\n";

export const DAEMON_USAGE = `  daemon                         run the bot (single instance)
`;

export const STATUS_USAGE = `  status [--json]                ledger counts, origins, omp version
`;

export const DOCTOR_USAGE = `  doctor                         check home, secrets, omp, omp runtime, bun, Discord auth, backup bundle; then herdr --version and the herdr omp
                                 integration (herdr on), and ssh reach plus the herdr omp integration per dispatchHosts entry (integration
                                 and host lines are warnings and do not change the exit code)
`;

export const GC_USAGE = `  gc [--dry-run]                 delete previous-epoch session dirs, idle thread origins and deleted-monitor origins older than sessionRetentionDays (default 30)
`;

export const BACKUP_USAGE = `  backup [--keep N] [--max-bundle-bytes N]    consistent jabbu.db snapshot (VACUUM INTO), quick_check, retention: 14 days (one per day, all of the run's day) + stamp
                                 + sessions/config.json/workspace/scripts bundle (tar.gz, sha256 in the stamp) when they exist; the
                                 bundle source-bytes cap (sum of the sources, not the tar.gz size) defaults to 512MB (config maxBundleBytes, --max-bundle-bytes overrides)
                                 with config offsite {ssh, remoteDir, keep?}, a good backup is then copied off-site
                                 (exit 4 when only the off-site copy failed; the local backup and its stamp stay)
`;

export const FREEZE_USAGE = `  freeze [--reason <t>]          write <home>/FROZEN: remote dispatch, monitor fires, new work lanes, running lanes' automatic
                                 re-prompts, pending autonomous rows (peer mentions, monitor and lane-directive rows), task
                                 reminders and skill reviews stop within seconds (owner chat turns keep
                                 working); a due 'at' monitor waits and fires once after unfreeze; the 'frozen' gate stays
                                 open until unfreeze
`;

export const UNFREEZE_USAGE = `  unfreeze                       remove <home>/FROZEN
`;

export const GATES_USAGE = `  gates [--json] [--strict] [--ko]
                                 read-only health projection; each gate is open, closed or unknown (nothing to judge: no
                                 heartbeat stamp or no jabbu.db yet); exit 1 if any open, with --strict also if any unknown.
                                 --ko writes the last line in Korean (dashboard labels) for alerts a person reads; it cannot
                                 be combined with --json (JSON output has no Korean last line).
                                 gates: backup_age, offsite_age (only with config offsite), sweep_stalled,
                                 discord_disconnected (only with config channels.discord), frozen,
                                 herdr_unreachable (only with a herdr-health stamp), omp_runtime (only with agent omp),
                                 disk_low, host_pressure, inbound_starved, origin_silent, deliveries_overdue,
                                 deliveries_ambiguous_stuck, lanes_stuck, monitors_failed, monitors_stalled, turns_failing, ledger_unreadable,
                                 inbound_identity_conflicts (report only, never open), drain_orphaned,
                                 cost_cap (warning only, with config costCap.dailyUsd)
`;

export const INJECT_USAGE = `  inject --origin discord/<dm|ch>/ID --as-owner --text <t> [--quoted <q>] [--thread <message id>] [--followup-id <id>]
                                 --followup-id closes that armed follow-up (\`followup arm\`) once the message is in the ledger
                                 while no daemon listens (a restart) it tries again every 2s for up to 3 minutes
`;

export const NOTIFY_USAGE = `  notify --origin discord/<dm|ch>/ID --text <t> [--thread <message id>] [--stamp YYYYMMDD-HHMMSS]
                                 posts one line by code (no model turn, no title change) and prints its opRef; without --stamp every call posts
                                 again, with one a repeat of the same stamp posts nothing; while no daemon listens it tries again every 2s for up to 3 minutes
`;

export const FOLLOWUP_USAGE = `  followup arm --origin discord/ch/ID --thread <message id> --label <t> [--ttl-min N]
                                 marks the thread [waiting] after its turn until the job's \`inject … --followup-id <id>\` arrives
                                 (prints the id; default ttl 360 minutes, then a warning line posts and the mark ends)
  followup arm --origin discord/ch/ID --thread <message id> --label <t> (--in 30m | --at <ISO> | --cron '<5 fields>' [--zone <IANA>])
               --text '<wake text>' [--close-on-peer-reply]
                                 timer: posts \`[자동 후속] 타이머 <t> #<n>: <text>\` into the thread at that time (once per occurrence;
                                 --in/--at 1 min..7 days ahead; prints the id, then \`next: <time>\` on stderr)
  followup list [--origin <o>]   open timers: id, label, next time, cron/once, fired count
  followup disarm <id>           ends that wait by hand (the job did not start, or was cancelled)
`;

export const RELOAD_USAGE = `  reload                         running daemon re-reads config.json (also SIGHUP): policy fields apply live,
                                 startup-bound fields are listed as restart_required; an invalid file changes nothing
`;

export const ONBOARDING_USAGE = `  onboarding [--reset]           show the first-run onboarding state; --reset makes the next conversation a first run again
                                 (also repairs an unreadable state)
`;

export const DRAIN_USAGE = `  drain [--wait [--timeout <min>]] | --cancel
                                 hold new turns/monitor fires for a restart (inbound stays pending); --wait exits 0 once
                                 no turn, host tool or approval is left, or cancels the drain and exits 1 at the
                                 timeout (default 60 min), and on SIGINT/SIGTERM/SIGHUP cancels it and exits 128+signal;
                                 --cancel ends the drain and dispatches what waited
`;

export const DELIVERIES_USAGE = `  deliveries list                held (ambiguous) deliveries waiting for the owner: id, channel, thread, time, preview
  deliveries ack <id>            the answer did arrive: close the held row as confirmed
  deliveries resend <id>         send it again (parts already posted are skipped); the daemon pumps it
`;

export const UPDATE_USAGE = `  update [--tag <vX.Y.Z>] [--no-restart] [--json] [--detach] [--timeout <min>] [--cut-after <min>] [--merged-at <iso>] [--stamp <YYYYMMDD-HHMMSS>] [--no-code-rollback] [--report-origin <discord/ch/<id>|discord/dm/<id>> --report-thread <message id> [--report-plain]]
                                 move this checkout to the newest stable release (vX.Y.Z reachable from origin main; --tag picks
                                 one, a pre-release too) and apply it: git fetch → checks (apply.lock free, no tracked change,
                                 on main or on a code rollback's detached commit, target not the rolled-back cause, main an
                                 ancestor of the target) → fast-forward main → install dependencies → a child \`apply\` of the new
                                 code with the apply flags above. --no-restart stops after the install (no restart). Already on
                                 the release: nothing changes. Exit: the child apply's code; 3 when a check refuses (nothing
                                 changed); 1 on a git/tag/install failure; 2 on a usage error. --json: one JSON object on stdout.
`;

export const APPLY_USAGE = `  apply [--detach] [--stamp <YYYYMMDD-HHMMSS>] [--timeout <min>] [--cut-after <min>] [--merged-at <iso>] [--report-origin <discord/ch/<id>|discord/dm/<id>> --report-thread <message id> [--report-plain]] [--no-code-rollback] [--clear-rollback] [--allow-detached] [--json]
                                 precheck (main, HEAD==main, clean src, bun) → backup + config copy → with config ompProfile,
                                 jabbu-pocket omp sync (a failure stops here) → drain --wait (default 60 min) → systemctl --user
                                 restart <this home's unit> → wait for a fresh daemon (2 min) → wait for its heartbeat
                                 after the restart with no Discord transport down (2 min) → gates/doctor summary; ok
                                 with doctor rc=0 and no omp_runtime/turns_failing gate open records the loaded commit in
                                 <home>/head.last-good. On failure restores config and restarts once; if that restart
                                 fails too, the code goes back to head.last-good (main only, no staged or uncommitted
                                 tracked change) as config apply.codeRollback says: detach (default) writes
                                 <git dir>/jabbu-code-rollback.json and checks head.last-good out detached, main
                                 untouched; push makes one revert commit on main with its tree and runs git push origin
                                 main; off reverts nothing and names the revert command. Then bun install
                                 --frozen-lockfile when package.json/bun.lock differ, restarts once more, writes
                                 <home>/autoland.hold (auto-merge stops until the next ok apply on main) and still exits 1.
                                 --no-code-rollback: never revert code (as off).
                                 With the journal, apply runs only on its detached commit (keeping journal, hold and
                                 head.last-good) or on a main past the commit that broke the daemon (which removes it);
                                 HEAD still that commit or anything else SKIPs. --clear-rollback: remove the journal
                                 first. --allow-detached: apply a detached HEAD picked by hand (no journal), recording
                                 no head.last-good and keeping autoland.hold.
                                 --cut-after <min> (default 15): a drain still busy then restarts anyway; the daemon records
                                 the cut turns (<home>/restart-cut.json) and the next process resumes each once in its
                                 session. --cut-after 0: no cut, a --timeout cancels the drain and nothing restarts.
                                 Then the same apply runs for every other active install on this checkout (jabbu-<instance>,
                                 own home and receipt); a failed one makes the exit 1. Receipt:
                                 <home>/logs/apply-<stamp>.json. --detach re-launches it as a systemd-run unit and returns.
                                 --stamp YYYYMMDD-HHMMSS: fix the receipt/backup stamp (--detach passes its own to the unit).
                                 One apply per home at a time (<home>/apply.lock): a second one waits (step wait_apply) and
                                 ends already_applied when the one it waited for finished ok on the same HEAD; a lock whose
                                 holder died or comes from before a reboot is taken over.
                                 SIGINT/SIGTERM/SIGHUP before the restart cancels the drain it holds and exits 128+signal
                                 (after the restart request the apply runs on). systemctl and git commands are cut after
                                 120 s (local git 60 s), their process group killed, and the step fails.
                                 --merged-at: skip when the daemon already started after that time. exit 0 ok/already
                                 applied, 1 failed, 2 usage, 3 precheck SKIP. --report-origin makes the daemon post the
                                 result line itself (IPC notify); a failed apply also opens an [자동 후속] turn of that
                                 thread's model to read the cause. --report-plain never opens a turn.
                                 The --detach unit is jabbu-apply-<stamp>-<4 hex>.
`;

export const OMP_USAGE = `  omp trial [--executable <abs>] trial-run the omp named by --executable (default: config ompExecutable) with the bot's env (runtime check, one RPC
                                 turn, one omp -p; the answer must contain OK); exit 0 when all three pass, else the failed
                                 stage and the log tail, exit 1. Run it after every omp update
  omp status                     global omp version, ompExecutable, the profile dir, last sync and pending changes, and
                                 whether that omp reads the login (models --json > 0, bot env); exit 1 when that check fails
  omp sync [--init]              copy the owner's omp agent dir into the bot profile (config ompProfile): RULES.md,
                                 extensions/, skills/, models.yml, mcp.json mirrored, config.yml with its agent-dir paths
                                 rewritten, agent.db(-shm,-wal) as symlinks to the owner's login, managed-skills/ added
                                 and updated (the bot's own kept); --init also copies the mnemopi memory once
  omp update [--target <abs>] [--dry-run] [--rollback]
                                 snapshot the bot's omp (install point, link target, version) to <home>/omp-update.json,
                                 re-point ompExecutable at the candidate (--target, absolute; else the PATH omp) with one
                                 atomic rename, and trial it; a failed trial rolls the link back at once and reports the
                                 restore. --dry-run prints the plan without touching a file; --rollback restores the
                                 snapshot target and removes it (exit 1 when none is readable). exit 0 ok, 1 failed, 2 usage
  omp embedding setup --local [--port <n>] [--no-backfill]
  omp embedding setup --url <http(s)://…/v1> [--model <id>] [--key-file <path>] [--no-backfill]
                                 optional mnemopi embedding of the bot's omp. --local downloads harrier-oss-v1-0.6b (sha256
                                 checked) to ~/.local/share/jabbu-pocket/embedding and runs it in docker (container
                                 jabbu-embed, llama.cpp server, 127.0.0.1:<port>, default 8318, API key in a 0600 file);
                                 --url connects an existing OpenAI-compatible endpoint (--model default harrier-oss-v1-0.6b,
                                 key read from --key-file). Probes the endpoint, writes memory.backend and mnemopi.embedding*
                                 with omp config set under the bot's env (ompProfile, else the owner's agent dir) and reads
                                 them back, then backfills unless --no-backfill. exit 0 ok, 1 failed, 2 usage
  omp embedding status           omp's embedding settings, the jabbu-embed container, an endpoint probe and per-bank counts
                                 of memories embedded with the active model; exit 1 when unset, the probe fails or a bank is unreadable
  omp embedding backfill         embed every live mnemopi memory (main db and banks/) lacking a vector of the active model,
                                 a few per request and committed per batch (a rerun resumes); old-model vectors are removed
                                 only after a pass with no failure or skip. exit 1 when any memory failed or was skipped
`;

export const PR_INTAKE_USAGE = `  pr-intake [--repo <owner/name>] [--limit <n>] [--apply] [--dry-run]
                                 open PR를 리뷰→수정→머지 순으로 한 번 훑는 인테이크 상태머신; draft와 CI 미통과는 차단하고
                                 autoMerge·필수 체크 통과·미해결 리뷰 0건일 때만 머지한다. 기본 dry-run이며 --apply로 상태
                                 파일(<home>/pr-intake-records.json) 저장과 실제 gh 호출을 한다. 기본 포트는 수정 커밋을
                                 만들지 못하므로 미해결 리뷰 PR은 코멘트 없이 blocked로 정지한다
`;

export const QUOTA_USAGE = `  quota status [--json]          show active per-provider quota holds and manual lifts
  quota lift [provider] [--minutes N]    temporarily lift quota holds (default 60m; omit provider for all)
  quota clear [provider]         remove manual quota lift(s)
`;

export const RESTORE_USAGE = `  restore <backup-db-path> [--yes]
                                 replace jabbu.db with a backup while the daemon is stopped: copy → quick_check →
                                 migration check → current db/-wal/-shm move to backups/pre-restore-<stamp>/ → rename.
                                 Source: backups/jabbu-YYYYMMDD-HHMMSS.db or an absolute file. Without --yes only
                                 prints the plan (exit 3); refuses (exit 1) while a daemon runs
`;

export const CHECK_BACKUP_MIGRATES_USAGE =
	"  check-backup-migrates <backup> [--home <dir>]   exit 0 when this checkout's code can open that backup (1 cannot)\n";

export const MONITORS_USAGE = `  monitors add --json <spec>     create a monitor ({name, trigger (cron|at|script; a cron with command [+timeoutMs] runs that script per slot and needs deliver "verbatim"), instruction, overlap?, enabled?, channel?, copyChannel?, model?, thinking?, deliver?, procedureFiles? (<=5 files in the workspace or scripts dir, re-read on every fire)}
  monitors list [--json]         monitors with effective time zone and next fire
  monitors update <id|name> --json <patch>   change fields (a new trigger restarts its schedule)
  monitors show <id|name>        one monitor as JSON
  monitors remove <id|name>      delete a monitor with its slots and events
  monitors test <id|name>        fire once now (a script monitor runs its check first)
  monitors export --dir <d> [--with-files]   write one portable <name>.json per monitor (paths as @SCRIPTS@/ and @WORKSPACE@/, no ids) and delete stale *.json there; --with-files also copies the referenced scripts and procedure files to <d>/files/
  monitors apply --dir <d> [--prune] [--dry-run]   add or update monitors from <d>/*.json by name (equal ones untouched); --prune removes monitors without a file; any invalid file changes nothing (exit 2)
`;

export const TASKS_USAGE = `  tasks list [--json]            [TASK] registry
  tasks show <id>                registry row, transition history and the current Outcome judgement
  tasks check <id>               judge now; the running daemon posts/reacts like its sweep does
  tasks land <id>                retry the landing of a task in review (same as the 머지 button; the daemon must run)
  tasks close <id> --as done|cancelled   human-only completion (the bot can never do this); worktree and branch stay
  tasks pause <id>               owner pause: the sweep holds prompts, stale notice and auto-merge; the worker gets an Esc
  tasks resume <id>              lifts the pause (sweep hold only; the worker is not prompted)
  tasks queue list [--status queued|needs_approval|dispatching|dispatched|failed|cancelled|all] [--json]   backlog queue
  tasks queue add --origin <key> --spec <file> --task <file|text> [--priority N] [--campaign <id>] [--dedupe <key>]
                                 [--source manual|retro|monitor] [--ttl-hours N] [--host <name>] [--thread <ts>] [--worker agy]
                                 validated when queued (risk floor, handoff scan, scope protected paths, branch/base);
                                 an L3+ or high-risk brief waits as needs_approval — only the owner card releases it, never the CLI
  tasks queue cancel <queue_id>  cancel a waiting row (never one already dispatching)
  tasks queue resume             release the auto-dispatch circuit breaker (owner action after 3 consecutive failures)
`;

export const LANES_USAGE = `  lanes watch <lane|origin> [--lines N]   follow a lane's or conversation's omp session read-only: user text, assistant
                                 text and tool calls, one line each (last N, default 10, then new entries); the file is the
                                 one the daemon's running child has open, else the one the next child would resume; Ctrl-C stops
  lanes watch <T-YYYYMMDD-NN>    the same for a local herdr TASK worker: the newest omp session of its worktree
  lanes agents <lane|origin>     the sub-agents the lane's session has now: its transcript folder beside the session
                                 file (name, last write, size), newest first; read-only, the daemon need not be running
  lanes attach <lane> [--wait] [--keep-paused]
                                 take a lane's session over in this terminal: the daemon stops the lane's turn (--wait: lets it
                                 finish) and its omp child, then omp --resume opens the same file in the lane's worktree; when
                                 omp exits the lane is handed back and resumed (--keep-paused: stays paused). Thread messages
                                 wait meanwhile. The daemon must be running; if this process dies the lane is taken back
`;

export const SKILLS_USAGE = `  skills rollback <name>         restore an installed skill's previous revision (every install keeps the replaced
                                 SKILL.md under revisions/)
`;

export const SKILLMAP_USAGE = `  skillmap [--days 30] [--write]  table of which tier and worker worked for which kind of finished [TASK]/lane work;
                                 --write also saves workspace/skill-map.md (generated; jabbu_dispatch points to it)
`;

export const DASHBOARD_USAGE = `  dashboard [--port <n>] [--bind 127.0.0.1|::1]
                                 read-only status page on a loopback port until SIGTERM: HTML at /, JSON at
                                 /api/snapshot, a turn's waterfall at /api/turn/<id>/trace, a background job's
                                 waterfall at /api/job/trace?name=<name>, a monitor's masked instruction and runs at
                                 /api/monitor/detail?id=<id>, a conversation's masked omp session at
                                 /api/thread/conversation?origin=<key>, a lane's or [TASK]'s change at /api/diff?lane=<name>|task=<id>, what its running turn
                                 is writing at /api/thread/live?origin=<key> (stream: /api/thread/live/events) (also
                                 under a prefix like /task/); --port/--bind override config
                                 dashboard {port, bind?, herdrWebUrl?, allowedHosts?, opsStatus?, usageLimits?, peerHomes?}; no port in either → exit 2. With config
                                 herdrBoard it also shows the herdr agent board (api/board, api/board/events,
                                 ?card=<key> detail with the pane's conversation, plan and, for a local omp worker, its last turn's waterfall at
                                 /api/pane/trace?card=<key>)
`;

export const BRIEF_USAGE = `  brief [--since <12h|30m|2d>] [--json]
                                 read-only overnight summary without a model turn: finished/discarded/held lanes, done/failed/rework [TASK]s,
                                 approval card outcomes, what needs the owner now (open cards, handoff waits, failed_ambiguous and uncertain rows),
                                 open health gates, default window 24h; empty sections are left out
`;

export const ROUTINE_USAGE = `  routine list [--json]          configured built-in routines: on/off, cron, next fire, last run stamp, implemented
  routine run <name>             ask the running daemon to run one routine now
  routine collect <name> [--hours N] [--after-id N] [--json] [--limit N] [--bank DB] [--banks-root DIR] [--now ISO]  collect a routine's inputs now
  routine check <name> [--max-bytes N] [--max-decisions N] [--file FILE] [--bank DB] [--banks-root DIR] [--now ISO]  run a routine's check rules now
  routine verify <name> [--file FILE] [--record] [--bank DB] [--banks-root DIR] [--now ISO]  run a routine's verification now (memoryAudit only)
  routine find <name> --since ISO [--bank DB] [--banks-root DIR] [--now ISO]  find a routine's newest retained id (memoryAudit)
  routine snapshot <name> [--out-dir DIR] [--keep-snapshots N] [--bank DB] [--banks-root DIR] [--now ISO]  take a routine snapshot now (ownerDistill: owner-history/<date>.md · memoryAudit: bank copy)
  routine corrections            manage the corrections ledger (rule-add|add|validate|report)
  routine corrections rule-add [--id ID] [--text TEXT] [--source SRC]
  routine corrections add [--inbound-id N] [--rule ID] [--miss TEXT]
  routine corrections validate
  routine corrections report [--days N] [--min N] [--json]
`;

export const USAGE = `usage: jabbu-pocket <command> [--version]
${INIT_USAGE}${UNITS_USAGE}${UPLOAD_USAGE}${DAEMON_USAGE}${STATUS_USAGE}${DOCTOR_USAGE}${GC_USAGE}${BACKUP_USAGE}${FREEZE_USAGE}${UNFREEZE_USAGE}${GATES_USAGE}${INJECT_USAGE}${NOTIFY_USAGE}${FOLLOWUP_USAGE}${RELOAD_USAGE}${ONBOARDING_USAGE}${DRAIN_USAGE}${DELIVERIES_USAGE}${APPLY_USAGE}${UPDATE_USAGE}${OMP_USAGE}${PR_INTAKE_USAGE}${QUOTA_USAGE}${RESTORE_USAGE}${CHECK_BACKUP_MIGRATES_USAGE}${MONITORS_USAGE}${TASKS_USAGE}${LANES_USAGE}${SKILLS_USAGE}${SKILLMAP_USAGE}${DASHBOARD_USAGE}${BRIEF_USAGE}${ROUTINE_USAGE}`;
