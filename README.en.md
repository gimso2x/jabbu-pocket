<div align="center">
<img src="docs/assets/jabbu-pocket-mascot.svg" alt="jabbu-pocket mascot: a dark canvas pocket holding tools" width="200">

<h1>jabbu-pocket</h1>

**Your own resident coding agent, driven from Discord**

One bot for chat, approvals, delegation, monitors and self-diagnosis

[![License](https://img.shields.io/badge/license-MIT-white?style=flat-square&labelColor=black)](LICENSE)
[![Bun](https://img.shields.io/badge/bun-1.5.0%2B-f9f1e1?style=flat-square&labelColor=black&logo=bun)](https://bun.sh)
[![Agent](https://img.shields.io/badge/agent-omp%20%7C%20agy-58a6ff?style=flat-square&labelColor=black)](docs/usage.md#대화-에이전트-고르기)
[![Discord](https://img.shields.io/badge/Discord-Gateway-5865F2?style=flat-square&labelColor=black&logo=discord)](https://discord.com/developers/docs/events/gateway)

[Quick start](#quick-start) · [Features](#features) · [How it works](#how-it-works) · [Control](#control-stays-with-you) · [Commands](#commands-at-a-glance) · [User guide](docs/guide.md) · [Design core](docs/architecture.md)

</div>

---

jabbu-pocket hands the requests it receives in Discord DMs and channels to [omp](https://github.com/can1357/oh-my-pi) (oh-my-pi, a terminal AI coding agent) on your own server, and returns the answer to the same conversation. It does not modify a single line of omp. On top of omp it adds chat (Discord), a ledger (a SQLite DB that records every received message and sent answer), approvals and the operations layer. One person installs and commands the bot; this document calls that person the owner. The agent that handles conversations is chosen from omp (default) and the Antigravity CLI (agy). The bot's messages and the rest of its documentation are in Korean.

- Fix a repository on your server from your phone in one line, and get the result back with its test evidence.
- It asks for approval by button only in front of actions that cannot be undone, and finishes everything else before reporting.
- It loses no message across restarts or dropped connections, and tells you first when something goes wrong.

## What it looks like in chat

```text
👤  Find out why the deploy script times out and fix it
🤖  ✅ The cause was a fixed 60s retry wait. Switched to exponential backoff and added 3 tests.
       Changed · scripts/deploy.ts  Verified · bun test → 42 pass  Left · merge to main
👤  Merge and restart the server
🤖  🔐 Approval requested — will do: merge main, then restart the service · Impact: about 10s downtime   [ Approve ]  [ Deny ]
```

This is an illustration; the bot itself answers in Korean. The approval wait (30 minutes by default, then denial) is changed with `approvalTimeoutMinutes` followed by a restart. When a goal is ambiguous, it asks once instead of guessing ([Chat](docs/usage.md#대화), [Answer format](docs/usage.md#페르소나와-답변-형식)).

## Quick start

**Requirements:** Linux with a systemd user session (otherwise see [Hosts without systemd](docs/install.md#systemd-없는-호스트)), `git`, `curl`, [Bun](https://bun.sh) 1.5.0 or later, `~/.bun/bin` on `PATH`, and the right to create and invite a Discord bot ([Requirements](docs/install.md#요구-사항)). Only three steps need your hands: `omp login` (1), creating the bot (3) and pasting the token (4). To leave the installation to an AI agent, use the prompt under [Let an AI agent install it](docs/install.md#ai-에이전트에게-설치-맡기기).

**0. From a bare terminal** (Debian/Ubuntu. The bun installer needs `unzip`, and `~/.bun/bin` is not on `PATH` yet in the shell you installed from)

```sh
sudo apt-get update && sudo apt-get install -y git curl unzip ca-certificates
curl -fsSL https://bun.sh/install | bash
export PATH="$HOME/.bun/bin:$PATH"         # new shells get it from the line the bun installer added to ~/.bashrc
```

**1. Prepare omp**

```sh
bun install -g @oh-my-pi/pi-coding-agent   # only if omp is missing
omp login                                  # at least one model provider
omp models                                 # must show at least one model (if empty, every bot answer fails)
```

**2. Install the release:** the latest stable release goes into `~/opt/jabbu`, its dependencies are installed, and `jb` (short for `jabbu-pocket`) is linked. The folder is set with `JABBU_DIR`, the tag with `JABBU_TAG`, and `JABBU_NO_LINK=1` skips `bun link`. If the folder already exists, the installer stops without overwriting (upgrades go through `jb update`). To do it by hand, see [Install › Get the source](docs/install.md#1-소스-받기). This folder is for production: `jb update` moves it to a new release, so do not edit it. Develop and send PRs from a separate clone.

```sh
curl -fsSL https://raw.githubusercontent.com/gimso2x/jabbu-pocket/main/install.sh | bash
```

At the end it asks whether to install the **memory embedding** server (optional; the default is no). With `y` it downloads the harrier-oss-v1-0.6b model, starts an embedding server on this host with docker and connects it to omp's memory (mnemopi). At install time the bot has no configuration yet, so this writes to the human's `~/.omp/agent`; for the bot's own `ompProfile`, run `jb omp embedding setup` again after `init`. To skip the question, decide with `curl … | JABBU_MEMORY_EMBEDDING=local bash` (install), `off` (skip) or `http(s)://…/v1` (a server you already run; its key goes in `JABBU_MEMORY_EMBEDDING_KEY_FILE`). Later, the same choice is made with `jb omp embedding setup` ([Memory embedding](docs/install.md#8-메모리-임베딩선택)).

**3. Create the Discord bot:** follow [Create the Discord bot](docs/discord.md) to create the bot, turn on only the **Message Content Intent**, and invite it to your server. Have the bot token, the Application ID and your own user ID ready.

**4. Home and token**

```sh
jb init --platform discord --owner <your Discord user ID> --app-id <Application ID>
umask 077
cat > ~/.jabbu/secrets/discord-bot-token   # paste the bot token, then Ctrl-D
```

**5. Check it and run it as a service**

```sh
jb doctor   # there must be no fail lines
jb units render
systemctl --user daemon-reload && systemctl --user enable --now jabbu jabbu-backup.timer jabbu-gc.timer
loginctl enable-linger "$USER"   # (optional) keeps the bot running after logout and reboot
```

- On a first install, `warn backup bundle`, `warn omp judge` and `warn supervisor` are normal and stay out of exit code 0. Start the service, wait for the first backup to finish (`boot_backup_done` in `journalctl --user -u jabbu`) and run `jb doctor` again: `warn supervisor` and `warn backup bundle` disappear. `warn omp judge` disappears once you choose the judge in omp `/models` → Roles → Judge.
- If an `omp models` line says `available=0`, run `omp login` again as the bot account.
- The time zone follows the server. To change it, put `"timezone": "Asia/Seoul"` in `config.json` and restart. For every setting, see [The configuration file](docs/install.md#5-설정-파일-jabbuconfigjson).

Send the bot a DM. When 👀 and an answer come back, you are done. In its first conversation, a newly installed bot asks by button whether it may read your material; if you decline, it reads nothing ([First-run onboarding](docs/usage.md#첫-실행-온보딩)).

### Update

```sh
jb update                  # move to the latest stable release and apply (`apply`: back up, wait for running turns, restart, roll back on failure)
jb update --tag v0.2.3     # a specific release (pre-release tags work too)
jb update --no-restart     # code and dependencies only, no restart
```

If it is already current, it ends with `이미 최신` (already latest). It stops with exit code 3 and a one-line reason when there are uncommitted changes in tracked files, the branch is not main, main has diverged, or an `apply` is in progress.

## Features

- **[A separate session per thread](docs/usage.md#대화)**: its own omp session for every DM, channel and thread. Steering into a running turn, `!followup`, attachments, model switching.
- **[Approval gate](docs/usage.md#승인) and [question cards](docs/usage.md#질문-카드)**: button cards only in front of actions that are hard to undo (deletion, force push, key changes, public posting). Timeouts and double clicks count as denial and expiry. Delegations that contain risky commands go through an approval card too.
- **[Delegation](docs/delegation.md#작업-위임) and [work lanes](docs/delegation.md#작업-레인)**: long jobs and multi-step implementations are handed to `작업: <title> @<path>` lanes (4 at a time by default, `lanes.maxConcurrent`), and completion is judged by acceptance criteria with commit and test evidence. A completion that skips tests or removes guards goes through an owner approval card. `jabbu_dispatch` is for one-shot jobs and remote host workers.
- **[Peer bots](docs/usage.md#피어-봇)**: cross-review in the same thread with a second bot on another provider's model.
- **[Monitors](docs/monitors.md#모니터) and [self-diagnosis](docs/monitors.md#건강-게이트와-자가-보고)**: wake the agent by cron, a set time or a script condition, and judge 21 health gates (some only when configured) every 5 minutes to report problems and recoveries.
- **[A ledger that loses nothing](docs/operations.md#재시작과-drain)**: every receipt and delivery is written to SQLite, so messages that arrived while it was down are read again and running turns are waited for on restart. **[Backups](docs/operations.md#백업)** take a daily DB snapshot and a session and settings bundle; `jb restore` recovers.
- **[Dashboard](docs/dashboard.md#현황판)**: a read-only one-page view and JSON API that open on loopback only (optional; all core features work with Discord and the CLI alone). **[Security](docs/operations.md#보안-메모)**: input from anyone but the owner is ignored (registered peer bots excepted), secrets are masked, `!secret` takes secrets without leaving them in chat, uploads from secret paths are blocked, and `jb freeze` is the kill switch.
- **Optional** (on only when the setting is present; see [The configuration file](docs/install.md#5-설정-파일-jabbuconfigjson)): [auto-merge](docs/delegation.md#레인-자동-머지) `taskAutoLand`, agy conversations with `agent` ([the difference](docs/usage.md#대화-에이전트-고르기)), `costCap`, remote execution with `dispatchHosts` and `dispatchPool`, `!council <question>` (`council`), `morningBrief`, `wikiNotes`.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/how-it-works-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/how-it-works-light.svg">
  <img src="docs/how-it-works-light.svg" width="100%" alt="Five-step flow: the jabbu-pocket daemon takes an owner request from Discord, decides and delegates, omp RPC and work lanes do the job, verification evidence is checked, and it ends with approval and merge">
</picture>

One daemon handles receiving, delivery, approvals, monitors and restarts, while a separate omp session runs for each conversation. Messages, answers, approvals and job progress are written to the SQLite ledger before memory, so they survive a restart, and completion is announced only after the test evidence is checked. By default it commits, pushes to private remotes and delegates on its own, and asks only for actions that are hard to undo. Module structure and invariants are in the [design core](docs/architecture.md).

## Control stays with you

It processes only messages sent from the owner's Discord user ID (channel mentions from registered peer bots are accepted, without owner rights), and nothing is switched on by installation alone (service registration, auto-merge, monitors, the dashboard and off-site backups are each configured separately). Tokens and secret values are masked in logs, answers, cards and the dashboard and removed from subprocess environments. The only outgoing traffic is calls to the model provider the owner chose and, when enabled, the Discord, wiki and memory embedding servers. There is no telemetry.

## Commands at a glance

| In chat | What it does |
| --- | --- |
| Any message | Gives omp a job (steered into the running turn if one is in progress) |
| `!followup <message>` | Sends it once the current job has finished |
| `!model` | Show or change the model of this conversation (no argument lists them) |
| `!status` | Context, ledger and gate summary |
| `!new` | Starts a new conversation |
| `!queue` · `!stop` | Shows the queue; stops the running turn and queued messages (the session is kept). During a running turn in an ordinary conversation, a message that is exactly `멈춰`, `그만`, `중지`, `중단` or `stop` is handled like `!stop` |
| `!secret <name>` | Takes a token or API key through a private Discord input window and stores it in the server's secrets folder (the value stays out of chat and logs). When a one-time code is needed, the bot posts the input card itself |
| `!restart` | Restarts the daemon without a model turn |
| `작업: <title> @<path>` | Opens a work lane |
| `멈춰` · `계속` | Stops or resumes the job in a work lane thread |

The full list is in [User guide › Commands](docs/usage.md#명령).

## Documentation

The [user guide](docs/guide.md) is the topic index (in Korean): [Install](docs/install.md), [Create the Discord bot](docs/discord.md), [Usage](docs/usage.md), [Delegation](docs/delegation.md), [Monitors](docs/monitors.md), [Operations](docs/operations.md), [Dashboard](docs/dashboard.md).
Design: [design core](docs/architecture.md), [feature map](docs/feature-map.md), [measurements](docs/measurements.md) and [changelog](CHANGELOG.md). Security: [security notes](docs/operations.md#보안-메모) and [vulnerability reporting](SECURITY.md). Contributing: [CONTRIBUTING.md](CONTRIBUTING.md).

The design and operations borrow ideas from omp-superagent (workflow and worker operations), Cataly (release installs, restart checks) and Gajaeway (single-gateway chat and worker coordination).

## License

[MIT](LICENSE)
