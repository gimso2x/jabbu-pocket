<div align="center">
<img src="docs/assets/jabbu-pocket-mascot.svg" alt="jabbu-pocket 마스코트: 공구를 든 짙은 캔버스 주머니" width="200">

<h1>jabbu-pocket</h1>

**Discord에서 부리는, 나만의 상주 코딩 에이전트**

대화, 승인, 위임, 모니터, 자가진단까지 한곳에서 다루는 에이전트 봇

[![License](https://img.shields.io/badge/license-MIT-white?style=flat-square&labelColor=black)](LICENSE)
[![Bun](https://img.shields.io/badge/bun-1.4.4%2B-f9f1e1?style=flat-square&labelColor=black&logo=bun)](https://bun.sh)
[![Agent](https://img.shields.io/badge/agent-omp%20%7C%20agy-58a6ff?style=flat-square&labelColor=black)](docs/usage.md#대화-에이전트-고르기)
[![Workers](https://img.shields.io/badge/workers-herdr%20%28선택%29-bc8cff?style=flat-square&labelColor=black)](https://github.com/herdrdev/herdr)
[![Discord](https://img.shields.io/badge/Discord-Gateway-5865F2?style=flat-square&labelColor=black&logo=discord)](https://discord.com/developers/docs/events/gateway)

[빠른 시작](#빠른-시작) · [핵심 기능](#핵심-기능) · [작동 방식](#작동-방식) · [통제권](#통제권은-사용자에게-있습니다) · [명령](#명령-한눈에) · [사용 설명서](docs/guide.md) · [설계 코어](docs/architecture.md)

</div>

---

jabbu-pocket는 Discord DM과 채널에서 받은 요청을 내 서버의 [omp](https://github.com/can1357/oh-my-pi)(oh-my-pi, 터미널에서 도는 AI 코딩 에이전트)에게 넘기고, 답을 같은 대화로 돌려보냅니다. 봇을 설치하고 명령할 수 있는 사람은 한 명이고, 이 사람을 오너라고 부릅니다. 대화를 맡을 에이전트는 omp(기본)·Antigravity CLI(agy) 가운데 고릅니다. 봇의 안내 문구와 문서는 한국어입니다.

이 봇으로 할 수 있는 일은 다음과 같습니다.

- 휴대폰에서 메시지 한 줄로 서버의 저장소를 고치고, 결과를 검사 증거와 함께 받습니다.
- 되돌릴 수 없는 일 앞에서만 버튼으로 승인을 묻고, 나머지는 끝까지 마친 뒤 보고합니다.
- 재시작이나 연결 끊김 뒤에도 메시지를 잃지 않고, 이상이 생기면 봇이 먼저 알립니다.

> omp 코드는 한 줄도 고치지 않습니다. jabbu-pocket는 그 위에 채팅(Discord)·장부(받은 메시지와 보낸 답을 모두 적는 SQLite DB)·승인·운영 계층을 얹습니다.

## 대화창에서는 이렇게 보입니다

```text
👤  배포 스크립트에서 타임아웃 나는 원인 찾아서 고쳐줘
🤖  ⏳ 작업 중 · 02:14 · 도구 12회
       📋 2/4 · 재시도 대기 원인 확인
       · bun test test/deploy.test.ts
🤖  ✅ 원인은 재시도 대기가 60초로 고정된 것이었습니다. 지수 백오프로 바꾸고 테스트 3개를 추가했습니다.
       바뀐 것 · scripts/deploy.ts  확인한 것 · bun test → 42 pass  남은 것 · main 머지

👤  머지하고 서버 재시작해
🤖  🔐 승인 요청 — 할 일: main 머지 후 서비스 재시작 · 영향: 약 10초 중단 · 되돌리기: 이전 커밋으로 재배포
       [ 승인 ]  [ 거부 ]                                   30분 안에 답이 없으면 거부로 처리합니다

👤  매일 아침 9시에 밤사이 에러 로그 요약해줘
🤖  모니터 '아침 에러 요약'을 등록했습니다 · 매일 09:00
       ⋯ 다음 날 아침, DM 최상위에
🤖  ⏰ 아침 에러 요약
       밤사이 에러 2건 — 결제 webhook 타임아웃 1건, 디스크 경고 1건 …
```

<sub>대화 내용은 예시입니다. 진행 상태 메시지, 승인 카드의 항목과 버튼, 모니터 알림 머리말은 실제 동작을 따릅니다. 승인 대기 시간(기본 30분)은 `approvalTimeoutMinutes`로 바꾸고 재시작합니다.</sub>

"이거 고쳐 줘" 한마디로도 돌아갑니다. 이루려는 목표("밤사이 결제가 새지 않는다")까지 적으면 봇이 그 목표를 먼저 잡고, 목표가 흐리면 짐작하지 않고 한 번 되묻습니다. 끝난 일은 `바뀐 것`·`확인한 것`·`남은 것`만 보고합니다([대화](docs/usage.md#대화), [답변 형식](docs/usage.md#페르소나와-답변-형식)).

## 빠른 시작

**필요한 것**

- systemd user 세션이 있는 Linux. WSL2는 `systemd=true`를 켭니다. systemd가 없는 컨테이너·VM은 [systemd 없는 호스트](docs/install.md#systemd-없는-호스트)를 봅니다.
- `git`, `curl`, [Bun](https://bun.sh) 1.4.4 이상(설치할 omp가 요구하는 버전이 더 높으면 그 버전). `~/.bun/bin`이 `PATH`에 있어야 `jb` 명령이 잡힙니다.
- bun 패키지로 설치하고 로그인한 omp.
- Discord 봇을 만들고 서버에 초대할 권한.

직접 손으로 할 일은 `omp login`(1단계), Discord 봇 만들기(3단계), 토큰 붙여넣기(4단계)입니다. 나머지는 명령을 그대로 실행하면 됩니다. 전체 조건은 [요구 사항](docs/install.md#요구-사항)에 있습니다.

> 설치를 AI 코딩 에이전트에게 맡기려면 [AI 에이전트에게 설치 맡기기](docs/install.md#ai-에이전트에게-설치-맡기기)의 프롬프트를 붙여넣습니다.

**1. omp 준비:** 봇을 돌릴 계정에서 실행합니다.

```sh
bun install -g @oh-my-pi/pi-coding-agent   # omp가 없을 때만
omp login                                  # 모델 공급자 하나 이상 로그인
omp models                                 # 모델이 하나 이상 보여야 합니다. 비어 있으면 봇의 모든 답이 실패합니다
```

**2. 릴리즈 설치:** 최신 안정 릴리즈를 `~/opt/jabbu`에 내려받고 의존성을 설치한 뒤 `jb` 명령을 연결합니다. `jb`는 `jabbu-pocket`의 짧은 이름입니다. 폴더는 `JABBU_DIR`, 태그는 `JABBU_TAG`로 바꿉니다. 손으로 설치하는 방법은 [설치 › 소스 받기](docs/install.md#1-소스-받기)에 있습니다.

```sh
curl -fsSL https://raw.githubusercontent.com/gimso2x/jabbu-pocket/main/install.sh | bash
```

이 폴더는 운영용입니다. `jb update`가 이 폴더를 새 릴리즈로 옮기므로 직접 고치지 않고, 개발·PR은 별도 clone에서 합니다.

**3. Discord 봇 만들기:** [Discord 봇 만들기](docs/discord.md)를 따라 봇을 만들고 **Message Content Intent**만 켠 뒤 서버에 초대합니다. 봇 토큰, Application ID, 내 사용자 ID를 준비합니다.

**4. 홈과 토큰 설정:** `init`으로 설치본 홈 `~/.jabbu`를 만들고 봇 토큰을 파일에 저장합니다.

```sh
jb init --platform discord --owner <Discord 사용자 ID> --app-id <Application ID>
umask 077
cat > ~/.jabbu/secrets/discord-bot-token   # 봇 토큰을 붙여넣고 Ctrl-D
```

**5. 점검하고 서비스로 띄우기:** `doctor`로 확인한 뒤 systemd 유닛을 켭니다.

```sh
jb doctor   # fail 줄이 없어야 합니다
jb units render
systemctl --user daemon-reload && systemctl --user enable --now jabbu jabbu-backup.timer jabbu-gc.timer
loginctl enable-linger "$USER"   # (선택) 로그아웃·재부팅 뒤에도 봇이 돌게
```

- 첫 설치에서는 `warn backup bundle`·`warn omp judge`·`warn supervisor`가 나와도 정상입니다. 경고는 점검 결과(종료 코드 0)에 들어가지 않습니다.
- 서비스를 켜고 데몬이 첫 백업을 마친 뒤(`journalctl --user -u jabbu`에 `boot_backup_done`) `jb doctor`를 다시 돌리면 `warn supervisor`와 `warn backup bundle`은 사라집니다. `warn omp judge`는 omp에 judge 역할이 비어 있으면 남습니다. omp의 `/models` → Roles → Judge에서 정하면 사라집니다.
- `doctor`의 `omp models` 줄이 `available=0`이면 봇을 돌리는 계정에서 `omp login`을 다시 실행합니다.
- 시간대는 서버 시간대를 따릅니다. 바꾸려면 `~/.jabbu/config.json`에 `"timezone": "Asia/Seoul"`처럼 IANA 이름을 넣고 봇을 재시작합니다.

봇에게 DM을 보내 👀와 답이 오면 설치가 끝난 것입니다. 설정 키 전체는 [설정 파일](docs/install.md#5-설정-파일-jabbuconfigjson)에 있습니다.

### 업데이트

```sh
jb update                  # 최신 안정 릴리즈로 올리고 반영(`apply`: 백업·진행 중인 턴 마무리 대기·재시작·실패 시 되돌리기)까지
jb update --tag v0.2.3     # 특정 릴리즈로(프리릴리즈 태그도 됩니다)
jb update --no-restart     # 재시작 없이 코드와 의존성만 반영
```

이미 최신이면 아무것도 바꾸지 않고 `이미 최신`으로 끝납니다. 커밋하지 않은 변경(추적 중인 파일만), main이 아닌 브랜치, 갈라진 main, 진행 중인 `apply`가 있으면 이유를 한 줄로 알리고 종료 코드 3으로 멈춥니다.

## 핵심 기능

| 기능 | 하는 일 |
| --- | --- |
| **[스레드마다 독립 세션](docs/usage.md#대화)** | DM·채널·스레드마다 따로 omp 세션을 엽니다. 작업 중 끼워 넣기, 줄 세우기(`!followup`), 첨부, 모델·thinking 전환, 세션 인계(`!handoff`)를 대화창에서 합니다 |
| **[승인 게이트](docs/usage.md#승인)** | 데이터 삭제·강제 push·키 변경·공개 게시처럼 되돌리기 어렵거나 밖으로 나가는 일 앞에서만 버튼 카드를 띄웁니다. 시간 초과와 중복 클릭은 거부·만료로 끝납니다 |
| **[질문 카드](docs/usage.md#질문-카드)** | omp가 선택지를 물으면 버튼 카드가 올라오고, 누르거나 답장하면 omp의 답이 됩니다 |
| **[작업 위임](docs/delegation.md#작업-위임)** | 긴 작업을 시키면 봇이 `[TASK]`(워크트리·브랜치·스펙 문서를 갖춘 위임 작업)로 떼어 워커에게 맡깁니다. 완료는 수락기준과 커밋·테스트 증거로 판정합니다 |
| **[작업 레인](docs/delegation.md#작업-레인)** | `작업: <제목> @<경로>`로 긴 일을 전용 스레드·워크트리·브랜치의 별도 세션에 맡깁니다(동시 4개). 봇이 검사를 다시 돌려 확인하면 `머지`·`폐기` 버튼이 올라옵니다 |
| **[피어 봇](docs/usage.md#피어-봇)** | 다른 공급자 모델을 쓰는 두 번째 봇을 같은 코드로 띄워, 같은 스레드에서 서로 멘션하며 교차 검토합니다 |
| **[모니터](docs/monitors.md#모니터)** | cron·지정 시각·스크립트 조건으로 에이전트를 깨웁니다. 변화가 없으면 조용히 넘어가고, 실패는 재시도 뒤 한 번만 알립니다 |
| **[잃지 않는 장부](docs/operations.md#재시작과-drain)** | 모든 수신·전달을 SQLite에 남깁니다. 꺼져 있던 동안의 메시지를 다시 읽어 오고, 재시작할 때는 진행 중인 턴이 끝나기를 기다립니다 |
| **[자가진단](docs/monitors.md#건강-게이트와-자가-보고)** | 오래된 백업, 끊긴 Discord 연결, 실패하는 턴 같은 21개 건강 게이트(설정에 따라 일부만 켜짐)를 5분마다 판정해 문제가 생기면 알리고 풀리면 회복도 알립니다 |
| **[현황판](docs/dashboard.md#현황판)** | 루프백(서버 자신)에서만 열리는 읽기 전용 웹 화면에 인박스·턴·승인 대기·레인·모니터·비용·게이트를 모아 줍니다 |
| **[백업과 복구](docs/operations.md#백업)** | 매일 DB 스냅샷과 세션·설정 번들을 남기고, `jb restore` 한 줄로 복구합니다 |
| **[보안](docs/operations.md#보안-메모)** | 오너 외 입력 무시, 비밀 값 마스킹, 비밀 경로 업로드 차단, 위임 위험 검사, 킬스위치(`jb freeze`)를 기본으로 켭니다 |

### 선택 기능

설정에 키를 넣어야 켜집니다. 조건과 예시는 [설정 파일](docs/install.md#5-설정-파일-jabbuconfigjson)에 있습니다.

- **[자동 머지](docs/delegation.md#task-자동-머지)** (`taskAutoLand`): 재실행 검사를 통과한 개인 저장소의 `[TASK]`·작업 레인을 봇이 직접 머지·push·정리합니다.
- **대화 에이전트 바꾸기** (`agent`): agy로 대화를 돌립니다. 지원 차이는 [대화 에이전트 고르기](docs/usage.md#대화-에이전트-고르기)에 있습니다.
- **비용 상한** (`costCap`): 턴·하루 상한에 닿으면 알립니다.
- **쿼터 게이트** (`quotaGate`): 한도를 넘긴 공급자로는 새 레인·`[TASK]`를 시작하지 않고, 초기화 전에 바닥날 속도면 미리 알립니다.
- **원격 실행** (`dispatchHosts`·`dispatchPool`): `[TASK]`를 ssh로 닿는 다른 호스트에 자동 배치합니다.
- **다중 모델 협의** (`council`): `!council <질문>`에 여러 모델이 독립 답변 → 익명 비판 → 종합으로 답합니다.
- **아침 브리핑** (`morningBrief`), **작업 결과 위키 노트** (`wikiNotes`), **agy 워커 시범** (`workerAgy`).

## 작동 방식

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/how-it-works-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/how-it-works-light.svg">
  <img src="docs/how-it-works-light.svg" width="100%" alt="Discord에서 들어온 오너 요청을 jabbu-pocket 데몬이 받아 판단·위임하고, omp RPC와 작업 레인이 일한 뒤, 검증 증거를 확인해 승인·머지로 끝내는 다섯 단계 흐름">
</picture>

데몬이 요청을 받아 일의 크기에 따라 omp 세션에 그대로 넘기거나 작업 레인·`[TASK]`로 떼어 냅니다. 검사 증거를 확인한 뒤에야 완료를 알립니다.

- **데몬은 하나, 대화방마다 omp 세션은 하나:** 수신·전달·승인·모니터·재시작은 프로세스 하나가 맡고, 대화방마다 자기 세션이 따로 돕니다. 한 대화의 맥락이 다른 대화로 새지 않습니다.
- **SQLite 장부 우선 기록:** 메시지·답·승인 상태·작업 진행을 메모리보다 먼저 장부에 씁니다. 그래서 재시작 뒤에도 놓친 메시지와 끊긴 턴을 복구하고, 승인을 두 번 눌러도 한 번만 반영합니다.
- **자동화 범위는 오너가 결정:** 기본은 커밋·비공개 push·위임까지 스스로 하고, 되돌리기 어려운 일에서만 묻습니다. 자동 머지는 설정으로 켜며, 켠 뒤에도 검사가 실패하면 멈춥니다.

모듈 구조와 코어 불변식은 [설계 코어](docs/architecture.md)에 있습니다.

## 통제권은 사용자에게 있습니다

봇은 오너의 계정, 서버, 권한 안에서만 움직입니다.

- **오너 전용:** 오너의 Discord 사용자 ID로 온 메시지만 처리합니다. 봇 권한은 오너가 초대한 서버와 오너가 만든 앱의 범위를 넘지 않습니다.
- **승인 기록:** 승인 카드의 결정은 장부에 남고, 답이 없으면 거부로 끝납니다.
- **설치만으로 켜지지 않음:** 서비스를 등록해야 봇이 뜨고, 자동 머지·모니터·현황판·오프사이트 백업은 각각 설정으로 켭니다. `jb freeze` 한 줄로 모든 작업 실행을 멈춥니다.
- **비밀은 밖으로 나가지 않음:** 토큰과 비밀 값은 로그·답변·카드·현황판에서 가리고, 하위 프로세스 환경에서 걷어 냅니다. 밖으로 나가는 것은 오너가 고른 모델 공급자 호출과, 켠 경우의 Discord·위키뿐입니다. 텔레메트리는 없습니다.

## 명령 한눈에

| 대화창에서 | 하는 일 |
| --- | --- |
| 아무 메시지 | omp에게 일을 시킵니다. 작업 중이면 진행 중인 턴에 끼워 넣습니다 |
| `!followup <메시지>` | 지금 작업이 끝난 뒤 이어서 보냅니다 |
| `!model` · `!thinking` · `!fast` | 대화방별 설정을 보거나 바꿉니다(인자 없이 보내면 드롭다운 피커) |
| `!status` · `!usage` | 대화 컨텍스트·장부·게이트 요약이나 사용량·비용을 봅니다 |
| `!new` · `!handoff` | 새 대화를 시작하거나, 최근 맥락을 실어 새 세션으로 넘깁니다 |
| `!queue` · `!stop` | 대기열을 보거나, 진행 중인 턴과 대기 메시지를 멈춥니다(세션은 유지) |
| `!restart` | 모델 턴 없이 데몬을 재시작하고 결과를 남깁니다 |
| `작업: <제목> @<경로>` | 작업 레인을 엽니다 |
| `멈춰` · `계속` | 작업 레인·`[TASK]` 스레드에서 그 일을 멈추거나 다시 돌립니다 |

전체 명령은 [사용 설명서 › 명령](docs/usage.md#명령)에 있습니다.

## 문서

| | |
| --- | --- |
| **시작하기** | [요구 사항](docs/install.md#요구-사항) · [설치](docs/install.md#설치) · [설정 파일](docs/install.md#5-설정-파일-jabbuconfigjson) · [서비스 등록](docs/install.md#7-서비스-등록) · [Discord 봇 만들기](docs/discord.md) |
| **쓰기** | [대화](docs/usage.md#대화) · [명령](docs/usage.md#명령) · [승인](docs/usage.md#승인) · [질문 카드](docs/usage.md#질문-카드) · [페르소나와 답변 형식](docs/usage.md#페르소나와-답변-형식) · [대화 에이전트](docs/usage.md#대화-에이전트-고르기) · [Discord](docs/usage.md#discord선택) |
| **맡기기** | [작업 위임](docs/delegation.md#작업-위임) · [`[TASK]` 상태 문서](docs/delegation.md#task-상태-문서) · [`[TASK]` 자동 머지](docs/delegation.md#task-자동-머지) · [작업 레인](docs/delegation.md#작업-레인) · [모니터](docs/monitors.md#모니터) |
| **운영** | [CLI](docs/operations.md#운영) · [현황판](docs/dashboard.md#현황판) · [봇 전용 omp](docs/operations.md#봇-전용-omp-프로필과-업데이트-시험) · [재시작과 drain](docs/operations.md#재시작과-drain) · [건강 게이트](docs/monitors.md#건강-게이트와-자가-보고) · [백업](docs/operations.md#백업) · [동결](docs/operations.md#동결킬스위치) |
| **설계** | [설계 코어](docs/architecture.md) · [화면 기능 지도](docs/feature-map.md) · [성능 측정](docs/measurements.md) · [변경 기록](CHANGELOG.md) |
| **보안** | [보안 메모](docs/operations.md#보안-메모) · [취약점 보고](SECURITY.md) |
| **기여** | [CONTRIBUTING.md](CONTRIBUTING.md) |

## 참고한 프로젝트

jabbu-pocket의 설계와 운영 방식은 아래 프로젝트들에서 아이디어를 얻었습니다.

- **omp-superagent (SA)** — 에이전트 워크플로·워커 운용 방식
- **Cataly** — 릴리즈 설치본 운영, 쿼터 페이싱, 재시작 점검 구조
- **Gajaeway** — 단일 게이트웨이 기반 대화·워커 조율 구조

## 라이선스

[MIT](LICENSE)
