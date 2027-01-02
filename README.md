<div align="center">
<img src="docs/assets/jabbu-pocket-mascot.svg" alt="jabbu-pocket 마스코트: 공구를 든 짙은 캔버스 주머니" width="200">

<h1>jabbu-pocket</h1>

**Discord에서 부리는, 나만의 상주 코딩 에이전트**

대화, 승인, 위임, 모니터, 자가진단까지 한곳에서 다루는 에이전트 봇

[![License](https://img.shields.io/badge/license-MIT-white?style=flat-square&labelColor=black)](LICENSE)
[![Bun](https://img.shields.io/badge/bun-1.5.0%2B-f9f1e1?style=flat-square&labelColor=black&logo=bun)](https://bun.sh)
[![Agent](https://img.shields.io/badge/agent-omp%20%7C%20agy-58a6ff?style=flat-square&labelColor=black)](docs/usage.md#대화-에이전트-고르기)
[![Discord](https://img.shields.io/badge/Discord-Gateway-5865F2?style=flat-square&labelColor=black&logo=discord)](https://discord.com/developers/docs/events/gateway)

[English](README.en.md) · [빠른 시작](#빠른-시작) · [핵심 기능](#핵심-기능) · [작동 방식](#작동-방식) · [통제권](#통제권은-사용자에게-있습니다) · [명령](#명령-한눈에) · [사용 설명서](docs/guide.md) · [설계 코어](docs/architecture.md)

</div>

---

jabbu-pocket는 Discord DM과 채널에서 받은 요청을 내 서버의 [omp](https://github.com/can1357/oh-my-pi)(oh-my-pi, 터미널에서 도는 AI 코딩 에이전트)에게 넘기고, 답을 같은 대화로 돌려보냅니다. omp 코드는 한 줄도 고치지 않고 그 위에 채팅(Discord)·장부(받은 메시지와 보낸 답을 모두 적는 SQLite DB)·승인·운영 계층을 얹습니다. 봇을 설치하고 명령할 수 있는 사람은 한 명이고, 이 사람을 오너라고 부릅니다. 대화를 맡을 에이전트는 omp(기본)·Antigravity CLI(agy) 가운데 고릅니다. 봇의 안내 문구와 문서는 한국어입니다.

- 휴대폰에서 한 줄로 서버의 저장소를 고치고 검사 증거와 함께 결과를 받습니다.
- 되돌릴 수 없는 일 앞에서만 버튼으로 승인을 묻고 나머지는 끝까지 마친 뒤 보고합니다.
- 재시작·연결 끊김 뒤에도 메시지를 잃지 않고, 이상이 생기면 봇이 먼저 알립니다.

## 대화창에서는 이렇게 보입니다

```text
👤  배포 스크립트에서 타임아웃 나는 원인 찾아서 고쳐줘
🤖  ✅ 원인은 재시도 대기가 60초로 고정된 것이었습니다. 지수 백오프로 바꾸고 테스트 3개를 추가했습니다.
       바뀐 것 · scripts/deploy.ts  확인한 것 · bun test → 42 pass  남은 것 · main 머지
👤  머지하고 서버 재시작해
🤖  🔐 승인 요청 — 할 일: main 머지 후 서비스 재시작 · 영향: 약 10초 중단   [ 승인 ]  [ 거부 ]
```

예시입니다. 승인 대기(기본 30분, 넘으면 거부)는 `approvalTimeoutMinutes`로 바꾸고 재시작합니다. 목표가 흐리면 짐작하지 않고 한 번 되묻습니다([대화](docs/usage.md#대화), [답변 형식](docs/usage.md#페르소나와-답변-형식)).

## 빠른 시작

**필요한 것:** systemd user 세션이 있는 Linux(없으면 [systemd 없는 호스트](docs/install.md#systemd-없는-호스트)), `git`, `curl`, [Bun](https://bun.sh) 1.5.0 이상, `PATH`의 `~/.bun/bin`, Discord 봇을 만들고 초대할 권한([요구 사항](docs/install.md#요구-사항)). 손으로 할 일은 `omp login`(1), 봇 만들기(3), 토큰 붙여넣기(4)뿐입니다. 설치를 AI 에이전트에게 맡기려면 [AI 에이전트에게 설치 맡기기](docs/install.md#ai-에이전트에게-설치-맡기기)의 프롬프트를 씁니다.

**0. 아무것도 없는 터미널이면** (Debian·Ubuntu 기준. bun 설치기는 `unzip`이 있어야 하고, 설치한 셸에는 `~/.bun/bin`이 아직 `PATH`에 없습니다)

```sh
sudo apt-get update && sudo apt-get install -y git curl unzip ca-certificates
curl -fsSL https://bun.sh/install | bash
export PATH="$HOME/.bun/bin:$PATH"         # 새 셸은 bun 설치기가 ~/.bashrc에 넣은 줄로 됩니다
```

**1. omp 준비**

```sh
bun install -g @oh-my-pi/pi-coding-agent   # omp가 없을 때만
omp login                                  # 모델 공급자 하나 이상
omp models                                 # 모델이 하나 이상 보여야 합니다(비면 봇의 모든 답이 실패)
```

**2. 릴리즈 설치:** 최신 안정 릴리즈를 `~/opt/jabbu`에 받고 의존성을 설치한 뒤 `jb`(`jabbu-pocket`의 짧은 이름)를 연결합니다. 폴더는 `JABBU_DIR`, 태그는 `JABBU_TAG`로 바꾸고 `JABBU_NO_LINK=1`이면 `bun link`를 건너뜁니다. 폴더가 이미 있으면 덮어쓰지 않고 멈춥니다(업데이트는 `jb update`). 손으로 하려면 [설치 › 소스 받기](docs/install.md#1-소스-받기). 이 폴더는 운영용이라 `jb update`가 새 릴리즈로 옮기므로 직접 고치지 않고, 개발·PR은 별도 clone에서 합니다.

```sh
curl -fsSL https://raw.githubusercontent.com/gimso2x/jabbu-pocket/main/install.sh | bash
```

끝에 **메모리 임베딩**(선택)을 설치할지 묻습니다(기본 아니요). `y`면 harrier-oss-v1-0.6b 모델을 받아 docker로 이 호스트에 임베딩 서버를 띄우고 omp의 기억(mnemopi)에 연결합니다(설치 때는 봇 설정이 아직 없어 사람의 `~/.omp/agent`에 쓰고, 봇 전용 `ompProfile`은 `init` 뒤 `jb omp embedding setup`을 다시 돌립니다). 묻지 않게 하려면 `curl … | JABBU_MEMORY_EMBEDDING=local bash`(설치)·`off`(건너뜀)·`http(s)://…/v1`(이미 있는 서버, 키는 `JABBU_MEMORY_EMBEDDING_KEY_FILE`)로 정하고, 나중에는 `jb omp embedding setup`으로 합니다([메모리 임베딩](docs/install.md#8-메모리-임베딩선택)).

**3. Discord 봇 만들기:** [Discord 봇 만들기](docs/discord.md)대로 봇을 만들고 **Message Content Intent**만 켠 뒤 서버에 초대합니다. 봇 토큰·Application ID·내 사용자 ID를 준비합니다.

**4. 홈과 토큰**

```sh
jb init --platform discord --owner <Discord 사용자 ID> --app-id <Application ID>
umask 077
cat > ~/.jabbu/secrets/discord-bot-token   # 봇 토큰을 붙여넣고 Ctrl-D
```

**5. 점검하고 서비스로 띄우기**

```sh
jb doctor   # fail 줄이 없어야 합니다
jb units render
systemctl --user daemon-reload && systemctl --user enable --now jabbu jabbu-backup.timer jabbu-gc.timer
loginctl enable-linger "$USER"   # (선택) 로그아웃·재부팅 뒤에도 봇이 돌게
```

- 첫 설치의 `warn backup bundle`·`warn omp judge`·`warn supervisor`는 정상이며 종료 코드 0에 안 들어갑니다. 서비스를 켜고 첫 백업이 끝나(`journalctl --user -u jabbu`에 `boot_backup_done`) `jb doctor`를 다시 돌리면 `warn supervisor`·`warn backup bundle`이 사라집니다. `warn omp judge`는 omp `/models` → Roles → Judge에서 정하면 사라집니다.
- `omp models` 줄이 `available=0`이면 봇 계정에서 `omp login`을 다시 합니다.
- 시간대는 서버를 따르며 바꾸려면 `config.json`에 `"timezone": "Asia/Seoul"`을 넣고 재시작합니다. 설정 키 전체는 [설정 파일](docs/install.md#5-설정-파일-jabbuconfigjson).

봇에게 DM을 보내 👀와 답이 오면 끝입니다. 새로 설치한 봇은 첫 대화에서 내 자료를 읽어도 되는지 버튼으로 묻고, 거절하면 아무것도 읽지 않습니다([첫 실행 온보딩](docs/usage.md#첫-실행-온보딩)).

### 업데이트

```sh
jb update                  # 최신 안정 릴리즈로 올리고 반영(`apply`: 백업·진행 중 턴 마무리 대기·재시작·실패 시 되돌리기)
jb update --tag v0.2.3     # 특정 릴리즈로(프리릴리즈 태그도 됨)
jb update --no-restart     # 재시작 없이 코드·의존성만
```

이미 최신이면 `이미 최신`으로 끝납니다. 추적 중인 파일의 미커밋 변경, main이 아닌 브랜치, 갈라진 main, 진행 중인 `apply`가 있으면 이유를 한 줄로 알리고 종료 코드 3으로 멈춥니다.

## 핵심 기능

- **[스레드마다 독립 세션](docs/usage.md#대화)**: DM·채널·스레드마다 별도 omp 세션. 끼워 넣기, `!followup`, 첨부, 모델 전환.
- **[승인 게이트](docs/usage.md#승인)·[질문 카드](docs/usage.md#질문-카드)**: 되돌리기 어려운 일(삭제·강제 push·키 변경·공개 게시) 앞에서만 버튼 카드, 시간 초과·중복 클릭은 거부·만료. 위험한 명령이 든 위임도 승인 카드를 거칩니다.
- **[작업 위임](docs/delegation.md#작업-위임)·[작업 레인](docs/delegation.md#작업-레인)**: 긴 일과 여러 단계 구현을 `작업: <제목> @<경로>` 레인(기본 동시 4개, `lanes.maxConcurrent`)으로 떼어 맡기고, 수락기준과 커밋·테스트 증거로 완료를 판정합니다. 테스트를 건너뛰거나 가드를 지운 완료는 오너 승인 카드를 거칩니다. `jabbu_dispatch`는 한 번에 끝나는 일과 원격 호스트 worker용입니다.
- **[피어 봇](docs/usage.md#피어-봇)**: 다른 공급자 모델의 두 번째 봇과 같은 스레드에서 교차 검토.
- **[모니터](docs/monitors.md#모니터)·[자가진단](docs/monitors.md#건강-게이트와-자가-보고)**: cron·지정 시각·스크립트 조건으로 에이전트를 깨우고, 21개 건강 게이트(설정에 따라 일부만 켜짐)를 5분마다 판정해 문제·회복을 알립니다.
- **[잃지 않는 장부](docs/operations.md#재시작과-drain)**: 모든 수신·전달을 SQLite에 기록해 꺼진 동안의 메시지를 다시 읽고 재시작 때 진행 중인 턴을 기다립니다. **[백업](docs/operations.md#백업)**은 매일 DB 스냅샷과 세션·설정 번들, `jb restore`로 복구.
- **[현황판](docs/dashboard.md#현황판)**: 루프백에서만 열리는 읽기 전용 한 페이지 화면과 JSON API(없어도 Discord·CLI로 모든 핵심 기능이 동작). **[보안](docs/operations.md#보안-메모)**: 오너 외 입력 무시(등록한 피어 봇은 예외), 비밀 마스킹, 채팅에 남기지 않는 비밀 입력 `!secret`, 비밀 경로 업로드 차단, 킬스위치 `jb freeze`.
- **선택**(설정 키를 넣어야 켜짐, [설정 파일](docs/install.md#5-설정-파일-jabbuconfigjson)): [자동 머지](docs/delegation.md#레인-자동-머지) `taskAutoLand`, agy 대화 `agent`([차이](docs/usage.md#대화-에이전트-고르기)), `costCap`, 원격 실행 `dispatchHosts`·`dispatchPool`, `!council <질문>`(`council`), `morningBrief`, `wikiNotes`.

## 작동 방식

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/how-it-works-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/how-it-works-light.svg">
  <img src="docs/how-it-works-light.svg" width="100%" alt="Discord에서 들어온 오너 요청을 jabbu-pocket 데몬이 받아 판단·위임하고, omp RPC와 작업 레인이 일한 뒤, 검증 증거를 확인해 승인·머지로 끝내는 다섯 단계 흐름">
</picture>

데몬 하나가 수신·전달·승인·모니터·재시작을 맡고 대화방마다 omp 세션이 따로 돕니다. 메시지·답·승인·작업 진행은 메모리보다 먼저 SQLite 장부에 써서 재시작 뒤에도 복구하고, 검사 증거를 확인한 뒤에야 완료를 알립니다. 기본은 커밋·비공개 push·위임까지 스스로 하고 되돌리기 어려운 일만 묻습니다. 모듈 구조와 불변식은 [설계 코어](docs/architecture.md).

## 통제권은 사용자에게 있습니다

오너의 Discord 사용자 ID로 온 메시지만 처리하고(등록한 피어 봇의 채널 멘션은 받되 오너 권한은 없음), 설치만으로는 아무것도 켜지지 않습니다(서비스 등록, 자동 머지·모니터·현황판·오프사이트 백업은 각각 설정). 토큰·비밀 값은 로그·답변·카드·현황판에서 가리고 하위 프로세스 환경에서 걷어 내며, 밖으로 나가는 것은 오너가 고른 모델 공급자 호출과 켠 경우의 Discord·위키·메모리 임베딩 서버뿐이고 텔레메트리는 없습니다.

## 명령 한눈에

| 대화창에서 | 하는 일 |
| --- | --- |
| 아무 메시지 | omp에게 일을 시킴(작업 중이면 진행 중인 턴에 끼워 넣음) |
| `!followup <메시지>` | 지금 작업이 끝난 뒤 이어서 보냄 |
| `!model` | 이 대화방의 모델 보기·바꾸기(인자 없으면 목록) |
| `!status` | 컨텍스트·장부·게이트 요약 |
| `!new` | 새 대화 시작 |
| `!queue` · `!stop` | 대기열 보기, 진행 중인 턴과 대기 메시지 멈춤(세션 유지). 일반 대화에서 턴이 도는 중 메시지 전체가 `멈춰`·`그만`·`중지`·`중단`·`stop`이면 `!stop`과 같게 처리 |
| `!secret <이름>` | 토큰·API 키를 Discord 비공개 입력창으로 받아 서버의 비밀 폴더에 저장(채팅·로그에 값이 남지 않음). 인증번호가 필요하면 봇이 입력창 카드를 직접 띄움 |
| `!restart` | 모델 턴 없이 데몬 재시작 |
| `작업: <제목> @<경로>` | 작업 레인 열기 |
| `멈춰` · `계속` | 작업 레인 스레드의 일을 멈추거나 재개 |

전체는 [사용 설명서 › 명령](docs/usage.md#명령).

## 문서

[사용 설명서](docs/guide.md)가 주제별 목차입니다: [설치](docs/install.md)·[Discord 봇 만들기](docs/discord.md)·[사용](docs/usage.md)·[위임](docs/delegation.md)·[모니터](docs/monitors.md)·[운영](docs/operations.md)·[현황판](docs/dashboard.md).
설계는 [설계 코어](docs/architecture.md)·[화면 기능 지도](docs/feature-map.md)·[성능 측정](docs/measurements.md)·[변경 기록](CHANGELOG.md), 보안은 [보안 메모](docs/operations.md#보안-메모)·[취약점 보고](SECURITY.md), 기여는 [CONTRIBUTING.md](CONTRIBUTING.md).

설계와 운영 방식은 omp-superagent(워크플로·워커 운용), Cataly(릴리즈 설치본·재시작 점검), Gajaeway(단일 게이트웨이 대화·워커 조율)에서 아이디어를 얻었습니다.

## 라이선스

[MIT](LICENSE)
