<div align="center">
<img src="docs/assets/jabbu-pocket-mascot.svg" alt="jabbu-pocket 마스코트: 공구를 든 짙은 캔버스 주머니" width="200">

<h1>jabbu-pocket</h1>

**Discord에서 부리는, 나만의 상주 코딩 에이전트**

대화, 승인, 위임, 모니터, 자가진단까지 한곳에서 다루는 오너 전용 에이전트 봇

[![License](https://img.shields.io/badge/license-MIT-white?style=flat-square&labelColor=black)](LICENSE)
[![Bun](https://img.shields.io/badge/bun-1.4.4%2B-f9f1e1?style=flat-square&labelColor=black&logo=bun)](https://bun.sh)
[![Agent](https://img.shields.io/badge/agent-omp%20%7C%20agy%20%7C%20gjc-58a6ff?style=flat-square&labelColor=black)](docs/guide.md#대화-에이전트-고르기)
[![Workers](https://img.shields.io/badge/workers-herdr-bc8cff?style=flat-square&labelColor=black)](https://github.com/herdrdev/herdr)
[![Discord](https://img.shields.io/badge/Discord-Gateway-5865F2?style=flat-square&labelColor=black&logo=discord)](https://discord.com/developers/docs/events/gateway)

[빠른 시작](#빠른-시작) · [핵심 기능](#핵심-기능) · [작동 방식](#작동-방식) · [통제권](#통제권은-사용자에게-있습니다) · [명령](#명령-한눈에) · [사용 설명서](docs/guide.md) · [설계 코어](docs/architecture.md)

</div>

---

jabbu-pocket는 Discord DM과 채널에서 받은 요청을 내 서버의 [omp](https://github.com/can1357/oh-my-pi) 코딩 에이전트에게 넘기고, 답을 같은 스레드로 돌려줍니다. 대화를 맡을 에이전트는 omp(기본)·Antigravity CLI(agy)·Gajae Code(gjc) 가운데 고를 수 있습니다. 되돌릴 수 없는 일은 버튼으로 승인을 묻고, 긴 작업은 워커에게 맡겨 검사 증거로 완료를 판정하며, 재시작이나 연결 끊김 뒤에도 메시지를 잃지 않고 이상이 생기면 스스로 알립니다. 봇의 안내·알림 문구와 문서는 한국어입니다.

> omp는 한 줄도 고치지 않고, 그 위에 채팅(Discord)·장부·승인·운영 계층을 얹습니다.

## 목표부터 알려주세요

"이거 고쳐 줘" 한마디로도 돌아가지만, 이루려는 목표를 함께 주면 결과가 달라집니다.

> 밤마다 결제 webhook이 몇 건씩 빠집니다. 로그에서 원인을 찾아 고치고, 같은 일이 다시 생기면 바로 알 수 있게 감시까지 걸어 주세요.

- **의도 확인:** 문장에 적힌 동작("고쳐")보다 "밤사이 결제가 새지 않는다" 같은 최종 목표를 먼저 잡습니다. 목표가 흐리면 짐작으로 진행하지 않고 한 번 되묻습니다.
- **맥락 읽기:** 파일을 고치기 전에 저장소의 규칙 문서, 최근 커밋, 관련 테스트, 같은 대화의 지난 기록을 먼저 읽어 기존 방식과 어긋나지 않게 맞춥니다.
- **수락기준 검증:** 첫 턴에 세운 수락기준을 검사 명령으로 옮겨 두었다가 마지막에 직접 다시 돌립니다. 검사가 통과한 뒤에야 완료를 보고하며, 바뀐 것·확인한 것·남은 것을 함께 적습니다.

진행 중 되돌릴 수 없는 지점에 닿으면 멈춰서 승인을 묻고, 그렇지 않으면 끝까지 마친 뒤 보고합니다.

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

<sub>대화 내용은 예시입니다. 진행 상태 메시지, 승인 카드의 항목과 버튼, 모니터 알림 머리말은 실제 동작을 따릅니다.</sub>

## 빠른 시작

**필요한 것:** systemd user 세션이 있는 Linux(WSL2는 `systemd=true`, 없는 컨테이너·VM은 [systemd 없는 호스트](docs/guide.md#systemd-없는-호스트) 참고), [Bun](https://bun.sh) 1.4.4+(omp의 `engines.bun` 이상), bun 패키지로 설치해 로그인한 omp, Discord 봇을 만들 권한. 자세한 조건은 [요구 사항](docs/guide.md#요구-사항)에 있습니다. 사람이 직접 할 일은 `omp login`, Discord 봇 만들기, 토큰 붙여넣기 셋이고, 나머지는 각 명령의 종료 코드로 성공 여부를 확인합니다.

> AI 코딩 에이전트에게 설치를 맡기려면 [AI 에이전트에게 설치 맡기기](docs/guide.md#ai-에이전트에게-설치-맡기기)의 프롬프트를 붙여넣으세요.

**1. omp 준비:** 봇을 돌릴 계정에서 실행합니다. `bun install -g`로 설치한 omp와 단독 실행 파일 모두 쓸 수 있습니다.

```sh
bun install -g @oh-my-pi/pi-coding-agent   # omp가 없을 때만
omp login                                  # 모델 공급자 하나 이상 로그인(자격이 ~/.omp에 저장돼 서비스에서도 쓰임)
omp models                                 # 모델이 하나 이상 보여야 합니다. 비어 있으면 봇의 모든 답이 실패합니다
```

**2. 릴리즈 받기:** 저장소는 <https://github.com/gimso2x/jabbu-pocket>입니다. 운영 봇은 릴리즈 태그(`vX.Y.Z`)만 도는 체크아웃에서 돌립니다. 한 줄로 설치합니다(최신 안정 릴리즈를 `~/opt/jabbu`에 받고 의존성 설치·`jb` 연결까지, 폴더는 `JABBU_DIR`, 태그는 `JABBU_TAG`로 바꿈):

```sh
curl -fsSL https://raw.githubusercontent.com/gimso2x/jabbu-pocket/main/install.sh | bash
```

손으로 하려면 아래와 같습니다. 갓 clone한 main은 최신 태그보다 앞서 있을 수 있어, 첫 설치에서만 로컬 main을 최신 안정 릴리즈에 맞춥니다.

```sh
git clone https://github.com/gimso2x/jabbu-pocket.git ~/opt/jabbu && cd ~/opt/jabbu
git checkout -B main "$(git tag -l 'v*' --sort=-v:refname | grep -v -- - | head -1)"   # 최신 안정 릴리즈(프리릴리즈 제외)
bun install && bun test   # fail 0이면 됩니다. 실제 omp·gitleaks·root 전용 조건이 필요한 테스트 수십 개는 skip
bun link                  # 이후 'bun src/main.ts <명령>' 대신 'jabbu-pocket <명령>'과 짧은 이름 'jb <명령>'으로 씁니다(~/.bun/bin이 PATH에 있어야 함)
```

개발·PR은 이 폴더가 아닌 별도 clone에서 합니다. 이 폴더는 `jb update`가 옮기는 운영용이라 직접 고치면 업데이트가 막힙니다.

**3. Discord 봇 만들기:** [Discord 봇 만들기](docs/discord.md)를 따라 봇을 만들고 **Message Content Intent**만 켠 뒤 서버에 초대합니다. 봇 토큰, Application ID, 내 사용자 ID(개발자 모드 → 프로필 → *사용자 ID 복사*)를 준비합니다.

**4. 홈과 토큰 설정**

```sh
bun src/main.ts init --platform discord --owner <Discord 사용자 ID> --app-id <Application ID>
umask 077
cat > ~/.jabbu/secrets/discord-bot-token   # 봇 토큰 붙여넣고 Ctrl-D
```

**5. 점검하고 서비스로 띄우기**

```sh
bun src/main.ts doctor     # 모든 줄이 ok면 됩니다(첫 설치의 'warn backup bundle'·'warn omp judge'·'warn supervisor' 줄은 종료 코드에 들어가지 않고, 'warn supervisor'는 `units render` 뒤 `systemctl --user enable --now <유닛>`으로 서비스를 켜면 사라집니다)
bun src/main.ts units render
systemctl --user daemon-reload && systemctl --user enable --now jabbu jabbu-backup.timer jabbu-gc.timer
loginctl enable-linger "$USER"   # (선택) 로그아웃·재부팅 뒤에도 봇이 돌게
```

`doctor`의 `omp models` 줄이 `available=0`이면 1단계의 `omp login`을 봇을 돌리는 계정에서 다시 실행합니다. 첫 백업은 데몬이 처음 떠서 DB를 만들 때 스스로 만듭니다.

시간대는 기본으로 서버 시간대를 씁니다. 바꾸려면 `config.json`에 `"timezone": "Asia/Seoul"`처럼 IANA 이름을 넣습니다.

봇에게 DM을 보내 👀와 답이 오면 설치가 끝난 것입니다. 설정 키 전체는 [사용 설명서 › 설정 파일](docs/guide.md#5-설정-파일-jabbuconfigjson)에 있습니다.

### 업데이트

```sh
jb update                  # 최신 안정 릴리즈(vX.Y.Z)로 올리고 새 코드로 apply(백업·drain·재시작·되돌리기)까지
jb update --tag v0.2.3     # 특정 릴리즈로(프리릴리즈 태그도 지정하면 됩니다)
jb update --no-restart     # 코드 반영과 의존성 설치까지만(재시작 안 함)
```

이미 최신이면 아무것도 바꾸지 않고 `이미 최신`으로 끝납니다. 커밋하지 않은 tracked 변경이 있거나 main이 아닌 브랜치, 갈라진 main, 진행 중인 apply가 있으면 이유를 한 줄로 알리고 종료 코드 3으로 멈춥니다. 개발·PR은 이 설치 폴더가 아닌 별도 clone에서 합니다.

## 핵심 기능

<table>
<tr><td width="190"><b>스레드마다 독립 세션</b></td><td>DM·채널·스레드마다 컨텍스트가 섞이지 않는 omp 세션이 열립니다. 작업 중 끼워 넣기(steer)와 줄 세우기(<code>!followup</code>), 이미지·문서 첨부, 산출물 파일 업로드, 모델·thinking 전환, 컨텍스트 압축, 옛 세션 이어가기까지 Discord 대화창 안에서 처리합니다. 과거를 가리키는 말("저번에", "어제")에는 같은 대화 공간의 지난 기록을 찾아 붙입니다. 기본 대화 에이전트는 omp이며 Antigravity CLI(<code>"agent": "agy"</code>)나 Gajae Code(<code>"agent": "gjc"</code>)로 바꿀 수 있습니다. 어느 쪽이든 호스트 도구(파일 업로드·승인 카드·위임 등)는 그대로 쓰고, 차이는 <a href="docs/guide.md#대화-에이전트-고르기">대화 에이전트 고르기</a>에 표로 있습니다.</td></tr>
<tr><td><b>승인 게이트</b></td><td>승인 카드는 되돌리기 어렵거나 밖으로 나가는 일(데이터 삭제·강제 push·키 변경·남이 쓰는 서비스 반영·공개 게시) 앞에서만 띄웁니다. 커밋·비공개 저장소 push·재시작·위임처럼 되돌릴 수 있는 일은 묻지 않고 처리한 뒤 보고에 되돌리는 법을 적습니다. 카드에는 할 일·이유·영향·되돌릴 수 없는 이유가 정리되며, 외부 공개 작업은 <code>🌐 외부 공개</code> 카드로 따로 드러납니다. 승인 채널에 올린 카드는 요청 스레드에도 사본으로 뜨고, 시간 초과로 끝난 카드에는 <code>다시 요청</code> 버튼이 남습니다. 승인 내역은 SQLite 장부에 저장되며, 더블클릭·재시작·시간 초과 모두 안전한 쪽(거부·만료)으로 처리합니다.</td></tr>
<tr><td><b>질문 카드</b></td><td>omp가 선택지를 묻는 창(select·confirm·input·editor·<code>ask</code>)을 띄우면 그 스레드에 버튼 카드가 올라옵니다. 버튼을 누르거나 카드 스레드에 답장하면 그대로 omp의 답이 되고, 열린 질문이 하나뿐일 때는 같은 대화의 다음 일반 메시지가 답으로 전달됩니다. 마감까지 답이 없으면 omp와 같은 기본값으로 끝나며(<code>ask</code>는 추천 선택지, 없으면 첫 선택지로 자동 선택), 비밀값 입력 창은 채팅으로 받지 않고 바로 취소합니다. 자세한 내용은 <a href="docs/guide.md#질문-카드">질문 카드</a>를 참고하세요.</td></tr>
<tr><td><b>작업 위임</b></td><td><code>jabbu_dispatch</code>로 단발 실행(<code>omp -p</code>)하거나 <code>[TASK]</code>를 붙여 워크트리·브랜치·스펙·진행 문서를 한 번에 만듭니다. 로컬 <code>[TASK]</code>는 herdr 없이 데몬이 레인과 같은 Mailbox의 omp RPC 자식으로 돌리고(재시작 재개 포함), 원격(ssh) <code>[TASK]</code>도 <code>ssh-omp</code> 런타임이면 herdr 없이 실행합니다. 선택 설치인 <code>herdr</code>는 herdr 런타임 원격 호스트·보드·agy 폴백과 기존 행에만 필요합니다. 1분 스윕이 LLM 없이 수락기준과 커밋·테스트 증거를 대조해 Outcome을 판정하며, 위험한 지시는 내보내기 전에 걸러 승인을 받습니다.</td></tr>
<tr><td><b>작업 레인</b></td><td><code>작업: &lt;제목&gt; @&lt;경로&gt;</code>나 <code>jabbu_work_start</code>로 긴 일을 전용 스레드·worktree·브랜치(<code>lane/L-YYYYMMDD-NN</code>)를 가진 별도 omp 세션에 맡깁니다(동시 4개). 수락기준은 첫 턴의 할 일 목록에 등록되며, 레인은 커밋한 뒤 <code>jabbu_claim_done</code>을 불러야 닫히고 코어가 <code>[check: …]</code>를 직접 다시 돌려 확인합니다. 레인끼리와 오너 대화는 <b>레인 게시판</b>(<code>jabbu_board_post</code>·<code>jabbu_board_read</code>)으로 고치는 파일·인터페이스 변경·찾은 결함을 나누고, <code>mentions</code>로 다른 레인을 불러 깨울 수 있습니다. 닫히면 Outcome 카드의 <code>머지</code>·<code>폐기</code> 버튼으로 마무리합니다.</td></tr>
<tr><td><b>피어 봇·여러 설치본</b></td><td>같은 체크아웃에서 홈(<code>JABBU_HOME</code>)과 유닛만 나눠 두 번째 봇을 띄웁니다(<code>units render --instance</code>). 다른 공급자 모델을 쓰는 검증자 봇을 <code>channels.discord.peerBots</code>로 등록하면 같은 스레드에서 서로 멘션해 스펙·결과를 교차 검토하고, 핑퐁 상한(<code>peerHopLimit</code>)과 무응답 알림(<code>peerSilenceAlert</code>)이 폭주와 침묵을 막습니다. <code>apply</code>는 같은 체크아웃의 다른 설치본까지 차례로 반영합니다.</td></tr>
<tr><td><b>모니터</b></td><td>cron, 지정 시각, 스크립트 조건 세 가지 트리거로 에이전트를 깨웁니다. 변화가 없으면 조용히 넘어가고(<code>[SILENT]</code>, 해시 억제, wake gate), 실패하면 10분·1시간·4시간 간격으로 재시도한 뒤 인시던트로 묶어 한 번만 알립니다. cron에 스크립트(<code>command</code>)를 달면 모델 턴 없이 그 출력을 글자 그대로 올립니다(<code>deliver: "verbatim"</code>).</td></tr>
<tr><td><b>잃지 않는 장부</b></td><td>모든 수신·전달을 SQLite에 남깁니다. 꺼져 있던 동안의 메시지는 다시 읽어 오고(백필), 재시작으로 끊긴 턴은 세션 기록에서 답을 복구합니다. 재시작은 진행 중인 턴이 끝나기를 기다린 뒤(drain) 앞뒤로 스레드에 알립니다. 모델이 죽어 있어도 <code>!restart</code>는 턴 없이 데몬이 직접 재시작하고 결과를 봇 글로 남깁니다.</td></tr>
<tr><td><b>자가진단</b></td><td>백업 나이, 멈춘 턴, 끊긴 연결, 밀린 전달, 모니터 정지, 하루 비용 상한 경고 등 21개 건강 게이트를 5분마다 판정해 열리면 오너 DM으로, 닫히면 회복 알림으로 보냅니다(오프사이트·herdr·비용 상한·Discord 설정 시 생기는 4개, drain이 남았을 때의 <code>drain_orphaned</code>, 장부를 못 읽을 때의 <code>ledger_unreadable</code> 포함. 기본 설치에서는 15개가 보입니다). <code>jabbu-pocket gates</code>는 판정 가능한 게이트가 하나라도 열리면 exit 1을 반환하고, 하트비트·DB가 아직 없어 판정 근거가 없는 게이트(unknown)는 <code>--strict</code>에서 exit 1입니다.</td></tr>
<tr><td><b>현황판</b></td><td><code>jabbu-pocket dashboard</code>는 루프백에만 여는 읽기 전용 웹 현황판입니다. 에이전트 인박스(<code>내 차례 / 진행 중 / 읽을 것 / 확인함</code>, 워커 카드·<code>[TASK]</code>·확인 필요/진행 중 대화 포함), 턴 보드, 승인 대기, 흐름, 레인, 모니터, 알림, 시스템(건강 게이트·비용·리소스·워커 풀·한도·피어 상태 <code>dashboard.peerHomes</code>)을 한 화면에 모읍니다. <code>channels.web</code>을 켜면 인증된 오너 웹 대화(<code>?view=chat</code>)도 함께 쓰며, 워커 보드는 실시간으로, 나머지는 15초마다 갱신합니다. 레인·<code>[TASK]</code> 변경은 카드의 <code>변경 보기:</code> 링크로 열리는 <code>?diff=lane:&lt;이름&gt;</code>·<code>?diff=task:&lt;ID&gt;</code> 화면에서 머지 전에 훑을 수 있습니다. 헤드리스 <code>[TASK]</code>는 TASK 상세의 <code>작업 내역</code>에서 워커 세션 대화와 진행 중 턴을 보고, 웹 대화 인증(<code>channels.web</code>) 뒤에서 지시 넣기·멈춤·재개를 디스코드와 같은 방식으로 처리합니다. 턴 카드의 <code>대화</code> 탭은 그 스레드의 omp·<code>agy acp</code> 세션(사용자 글·모델 글·도구 호출과 결과)을 마스킹해 보여 줍니다. 턴이 도는 동안에는 대화 맨 아래 <code>생성 중</code> 블록에 모델이 쓰는 글·생각·준비 중인 도구·실행 중 도구의 부분 출력이 1초 안팎 지연으로 따라오며(현황판이 데몬 소켓에 겹치지 않게 1초마다 조회), 메시지가 끝나면 확정본으로 바뀝니다. 자체 인증이 없고 세션 내용까지 보이므로 외부에서 접속할 때는 Cloudflare Access 같은 앞단 인증 프록시 뒤에서만 엽니다.</td></tr>
<tr><td><b>백업과 복구</b></td><td>매일 DB 스냅샷(<code>quick_check</code> 통과분만)과 세션·설정 번들을 남기고, sha256으로 검증하는 오프사이트 복제를 지원합니다. 복구는 <code>jabbu-pocket restore</code> 한 줄로 끝납니다.</td></tr>
<tr><td><b>보안</b></td><td>오너 외 입력 무시, 실제 비밀 값까지 색인하는 두 겹 마스킹, 자식 프로세스 환경 정리, 비밀 경로 업로드 차단, 인용·첨부 속 인젝션 경고를 기본 적용합니다. 셸 표기 우회(<code>$'...'</code>·인용 분할·이스케이프)까지 환원하는 위임 위험 검사, 디스패치 감사 로그, 한 줄 킬스위치(<code>jabbu-pocket freeze</code>)도 함께 제공합니다.</td></tr>
</table>

### 더 쓰기

설정에 한 줄만 추가해 켤 수 있는 선택 기능입니다. 자세한 조건과 예시는 사용 설명서에 있습니다.

- **[`[TASK]`·작업 레인 자동 머지](docs/guide.md#task-자동-머지):** `taskAutoLand`를 켜면 개인 저장소의 `[TASK]`·작업 레인이 재실행 검사(`[check: …]`)까지 통과했을 때 봇이 직접 ff 머지·push·정리를 마칩니다. `review.confident` 밴드(예: L3)의 로컬 `[TASK]`는 레인과 같은 독립 리뷰 CLEAR(확신도 기준 이상) → 실행 QA PASS 뒤에만 머지하며, 서비스 반영은 여전히 승인을 받습니다. 로컬 `[TASK]`는 코어가 모델 없이 rebase·ff 머지·push·정리까지 처리하고, 판단이 필요한 경우만 모델 턴으로 넘깁니다([절차와 handoff 조건](docs/guide.md#task-자동-머지)).
- **[작업 결과 위키 노트](docs/guide.md#5-설정-파일-jabbuconfigjson):** `wikiNotes: { client, agentDir?, repos? }`(없으면 꺼짐, `reload`로 켜고 끔). `[TASK]`가 `done`이 되거나 작업 레인이 `landed`가 되면 목표·수락기준별 결과·커밋을 담은 노트 1건을, 레인·`[TASK]` 밖의 커밋한 대화 턴과 긴 답은 하루치 노트로 위키 클라이언트 outbox에 씁니다. 기준은 설정 표 `wikiNotes` 행에 있습니다.
- **[워커 omp 인자](docs/guide.md#5-설정-파일-jabbuconfigjson):** `workerOmpArgs`·`dispatchHosts.<h>.ompArgs`로 `[TASK]` 워커 omp에만 `--prewalk` 같은 인자를 붙입니다.
- **[agy 워커 시범](docs/guide.md#5-설정-파일-jabbuconfigjson):** `workerAgy: { model }`을 설정하면 `taskSpec.worker: "agy"`인 로컬 L0·L1 `[TASK]`(동시 1개, 품질 미검증)를 Antigravity CLI로 띄웁니다. 헤드리스 포트가 있으면 herdr 없이 print 모드로, 없으면 herdr로 실행합니다. 세션 한정 `--settings`로 워크트리만 신뢰하고 위험 명령을 거부하며, 한도에 걸리면 TASK를 blocked로 두고 카드를 한 번 보냅니다. 세부는 설정 표 `workerAgy` 행에 있습니다.
- **[비용 상한](docs/guide.md#5-설정-파일-jabbuconfigjson):** `costCap`은 턴·하루 상한 도달 시 알림만 보내며(턴은 상한의 3배에서만 중단), 현황판 비용 카드에서 확인할 수 있습니다.
- **[프로바이더별 쿼터 게이트](docs/guide.md#5-설정-파일-jabbuconfigjson):** `quotaGate`는 `omp usage --json` 기준으로 한도를 넘긴 프로바이더의 새 레인·`[TASK]` 시작을 보류합니다(`mode: "warn"`이면 경보·기록 전용). 공급자 한도 오류로 보류된 대기열도 실제 여유 회복이 확인되면 자동 해제하며, `jabbu-pocket quota status|lift|clear`나 `!usage-reset`으로 수동 제어합니다.
- **[자동 호스트 선택기·원격 ssh-omp](docs/guide.md#5-설정-파일-jabbuconfigjson):** `dispatchPool`·`dispatchHosts`로 `runtime: "ssh-omp"` 원격 노드와 로컬 여유 자원을 비교해 `host=auto`(또는 `defaultAuto: true`)로 `[TASK]`를 자동 배치합니다.
- **[첫 응답 타임아웃](docs/guide.md#5-설정-파일-jabbuconfigjson):** `turnTimeouts`로 첫 모델/도구 출력 전 침묵 한도(기본 60초·모니터 조기 중단 180초)를 정합니다.
- **[다중 모델 협의(`!council`)·아침 브리핑·오너 웹 대화](docs/guide.md#5-설정-파일-jabbuconfigjson):** `council`(2~4개 모델 독립 답변→익명 비판→종합, 실패 모델 `fallbacks` 재시도), `morningBrief`(모델 턴 없는 정기 요약), `channels.web`(Cloudflare Access·로컬 토큰+CSRF 인증 웹 대화)을 지원합니다.

## 작동 방식

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/how-it-works-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/how-it-works-light.svg">
  <img src="docs/how-it-works-light.svg" width="100%" alt="Discord에서 들어온 오너 요청을 jabbu-pocket 데몬이 받아 판단·위임하고, omp RPC와 작업 레인이 일한 뒤, 검증 증거를 확인해 승인·머지로 끝내는 다섯 단계 흐름">
</picture>

요청 하나는 다섯 단계를 거칩니다. 대화창에서 요청이 들어오면 데몬이 이를 읽고, 일의 크기에 따라 omp 세션에 그대로 넘기거나 작업 레인·`[TASK]`로 떼어 낸 뒤 검사 증거를 확인하고 나서야 완료를 알립니다.

핵심 설계 원칙입니다.

- **데몬은 하나, 대화방마다 omp 세션은 하나:** 수신·전달·승인·모니터·재시작을 맡는 프로세스는 하나뿐이고, 그 위에서 DM·채널·스레드마다 자기 omp 세션이 따로 돕니다. 한 대화의 맥락이 다른 대화로 새지 않고, 데몬을 다시 띄워도 세션은 이어집니다.
- **SQLite 장부 우선 기록:** 받은 메시지, 보낸 답, 승인 카드 상태, 작업 진행을 메모리보다 먼저 SQLite에 남깁니다. 덕분에 꺼져 있던 동안 온 메시지를 다시 읽어 오고, 재시작으로 끊긴 턴을 복구하며, 승인을 두 번 눌러도 한 번만 반영합니다.
- **자동화 범위는 오너가 결정:** 어디까지 자동으로 갈지는 오너가 정합니다. 기본은 커밋·비공개 push·위임까지 스스로 하고, 되돌리기 어렵거나 밖으로 나가는 일에서만 버튼을 띄웁니다. 자동 머지도 설정으로 켜는 선택이고, 켠 뒤에도 검사가 통과하지 못하면 멈춥니다.

## 통제권은 사용자에게 있습니다

이 봇은 내 계정, 내 서버, 내 권한 안에서만 움직입니다.

- **오너 전용 접근:** 허용한 사용자 ID의 메시지만 처리하고 나머지는 읽고 버립니다. 봇이 가진 권한은 내가 초대한 서버와 내가 만든 앱의 범위를 넘지 않으므로, 남의 워크스페이스나 저장소에는 손이 닿지 않습니다.
- **되돌릴 수 없는 일은 승인 버튼으로:** 데이터 삭제, 강제 push, 키·권한 변경, 공개 게시, 다른 사람이 쓰는 서비스 반영 같은 일은 승인 카드를 띄우고 답을 기다립니다. 답이 없으면 안전한 쪽(거부)으로 끝나고, 승인 기록은 장부에 남습니다. 커밋·비공개 push·오너 서비스 재시작·위임처럼 되돌릴 수 있는 일은 묻지 않고 처리한 뒤 보고에 되돌리는 법을 적습니다.
- **설치만으로 켜지지 않음:** 서비스를 등록하고 기동해야 봇이 뜨고, 자동 머지·모니터·대시보드·오프사이트 백업은 모두 설정으로 켜는 선택입니다. 끄고 싶으면 유닛을 내리거나 `jabbu-pocket freeze` 한 줄로 모든 작업 실행을 멈춥니다.
- **비밀은 밖으로 나가지 않음:** 토큰과 비밀 값은 로그·답변·승인 카드·대시보드에서 마스킹되고, 하위 프로세스 환경에서도 걷어 냅니다. 밖으로 보내는 것은 내가 고른 모델 공급자 호출과, 켠 경우의 Discord·위키뿐입니다. 사용 통계를 모아 보내는 텔레메트리는 없습니다.

## Discord(선택)

Discord에서 오너 한 명의 DM과 서버 채널 대화를 받습니다. 일반 대화와 `!` 명령(인자 없는 `!model`·`!thinking`·`!fast`·`!usage-reset`의 SelectMenu 드롭다운 피커 포함), 모바일 stacked 표 변환, 승인·질문·TASK 버튼, 파일 첨부와 업로드, 놓친 메시지 복구, DM 모니터, 서버 채널 스레드의 작업 레인, `inject`가 모두 동작합니다. 게이트·재시작 같은 데몬 알림은 오너의 가장 최근 1:1 대화로 가며 `!home`으로 바꿀 수 있습니다.

이미 설치한 봇에 Discord를 더할 때:

1. [Discord 봇 만들기](docs/discord.md)를 따라 봇을 만들고 **Message Content Intent**만 켠 뒤 초대합니다.
2. `umask 077; cat > ~/.jabbu/secrets/discord-bot-token`(0600, 한 줄)
3. `config.json`의 `channels`에 `"discord": { "ownerUserId": "…", "botTokenFile": "secrets/discord-bot-token", "applicationId": "…" }`를 더하고 재시작합니다(`reload`로는 반영되지 않음). `doctor`의 `ok discord …` 줄로 확인합니다.

키 전체와 동작은 [사용 설명서 › Discord](docs/guide.md#discord선택)에 있습니다.

## 명령 한눈에

| 대화창에서 | 하는 일 |
| --- | --- |
| 아무 메시지 | omp에게 일을 시킵니다. 작업 중이면 진행 중인 턴에 끼워 넣습니다 |
| `!followup <메시지>` | 끼워 넣지 않고 지금 작업이 끝난 뒤 이어서 보냅니다 |
| `!model` · `!thinking` · `!fast` | 대화방별 모델·thinking·fast 설정을 보거나 바꿉니다(인자 없이 보내면 SelectMenu 피커 표시) |
| `!status` | 대화 컨텍스트·장부·게이트 요약을 봅니다 |
| `!usage` · `!usage-reset` | 세션 사용량·비용을 보거나, 프로바이더 쿼터 보류·계정 차단을 해제합니다(인자 없이 보내면 SelectMenu 피커 표시) |
| `!home` | 데몬 알림을 받을 기본 대화를 지정합니다 |
| `!new` | 진행 중인 턴을 멈추고 새 대화를 시작합니다 |
| `!queue` | 진행 중인 작업과 대기열을 봅니다 |
| `!stop` | 진행 중인 턴과 같은 대화방의 대기 메시지만 멈추고 세션은 그대로 둡니다 |
| `!restart` | 모델 턴 없이 데몬을 직접 재시작(`apply --detach --report-plain`)하고 결과를 남깁니다 |
| `!council <질문>` | 설정한 여러 모델(`council.models`)이 독립 답변→익명 비판→종합으로 한 질문을 협의합니다 |
| `작업: <제목> @<경로>` | 그 저장소 옆 전용 worktree·브랜치(`lane/L-YYYYMMDD-NN`)에서 일하고 커밋으로 검증되는 작업 레인을 엽니다. 닫히면 `머지`·`폐기` 버튼 카드가 올라옵니다 |
| `멈춰` · `계속` (`!pause` · `!unpause`) | 작업 레인·`[TASK]` 스레드에서 그 일을 멈추거나 다시 돌립니다(레인은 ⏸·▶ 버튼도 됨) |

전체 명령은 [사용 설명서 › 명령](docs/guide.md#명령)에 있습니다. 위 표의 명령은 모두 `!` 형태로 씁니다.

개발 규칙: DB 마이그레이션(`src/store/db.ts`)은 더하기만 합니다(표·열·인덱스 추가만 허용하고, 열 삭제·이름 바꾸기·뜻 바꾸기는 금지. 아무 코드도 쓰지 않는 표를 통째로 지우는 것만 예외). 옛 코드는 더 새 장부를 열지 않으므로, `apply`가 코드를 되돌릴 때는 반영 직전 스냅샷으로 장부도 함께 되돌리며 그 사이에 쌓인 행은 잃을 수 있습니다.

## 문서

| | |
| --- | --- |
| **시작하기** | [요구 사항](docs/guide.md#요구-사항) · [설치](docs/guide.md#설치) · [설정 파일](docs/guide.md#5-설정-파일-jabbuconfigjson) · [서비스 등록](docs/guide.md#7-서비스-등록) · [AI 에이전트에게 설치 맡기기](docs/guide.md#ai-에이전트에게-설치-맡기기) · [Discord 봇 만들기](docs/discord.md) |
| **쓰기** | [대화](docs/guide.md#대화) · [명령](docs/guide.md#명령) · [승인](docs/guide.md#승인) · [질문 카드](docs/guide.md#질문-카드) · [페르소나와 답변 형식](docs/guide.md#페르소나와-답변-형식) · [대화 에이전트(omp·agy·gjc)](docs/guide.md#대화-에이전트-고르기) · [Discord](docs/guide.md#discord선택) |
| **맡기기** | [작업 위임](docs/guide.md#작업-위임) · [`[TASK]` 상태 문서](docs/guide.md#task-상태-문서) · [`[TASK]` 자동 머지](docs/guide.md#task-자동-머지) · [작업 레인](docs/guide.md#작업-레인) · [모니터](docs/guide.md#모니터) |
| **운영** | [CLI](docs/guide.md#운영) · [현황판(dashboard)](docs/guide.md#현황판) · [봇 전용 omp](docs/guide.md#봇-전용-omp-프로필과-업데이트-시험) · [재시작과 drain](docs/guide.md#재시작과-drain) · [건강 게이트](docs/guide.md#건강-게이트와-자가-보고) · [백업](docs/guide.md#백업) · [동결](docs/guide.md#동결킬스위치) |
| **설계** | [설계 코어](docs/architecture.md)(모듈 지도·코어 불변식·하지 않는 것) · [화면 기능 지도](docs/feature-map.md) · [성능 측정](docs/measurements.md) |
| **보안** | [보안 메모](docs/guide.md#보안-메모)(오너 게이트, 비밀 마스킹, 격리의 한계) · [취약점 보고](SECURITY.md) |
| **기여** | [CONTRIBUTING.md](CONTRIBUTING.md) |

## 라이선스

[MIT](LICENSE)
