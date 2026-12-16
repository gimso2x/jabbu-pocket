# jabbu-pocket 사용 설명서

[← README](../README.md)

주제별 문서의 목차다. 예전 이름에서 옮겨 오는 방법은 [CHANGELOG](../CHANGELOG.md)에 있다.

## 문서 지도

| 문서 | 이럴 때 읽습니다 | 들어 있는 것 |
| --- | --- | --- |
| [설치 안내](install.md) | 처음 설치할 때 | 요구 사항, 코어와 설치본, 설치 1~7단계, 한 호스트에 설치본 둘, systemd 없는 호스트, AI 에이전트에게 설치 맡기기 |
| [사용법](usage.md) | 봇과 대화할 때 | 대화, 채팅 명령, 비밀 요청, 승인, 질문 카드, 페르소나와 답변 형식, 컨텍스트맵과 스킬맵, 첫 실행 온보딩, 피어 봇, 대화 에이전트(omp·agy), Discord |
| [작업 위임](delegation.md) | 일을 맡길 때 | herdr, `jabbu_dispatch`, `[TASK]` 상태 문서와 자동 머지, PR 자동 인테이크, 작업 레인 |
| [모니터·정기 루틴·건강 게이트](monitors.md) | 정기 작업과 경보를 다룰 때 | 모니터, 건강 게이트와 자가 보고, 아침 브리핑, 내장 정기 루틴, 캐시 감시, 스킬 리뷰, 개선 후보 장부 |
| [운영 안내](operations.md) | 데몬을 돌리고 고칠 때 | CLI, 환경변수, 봇 전용 omp, 동결, 재시작과 drain, 새 버전 받기와 되돌리기, 설정 반영, 백필, 백업, 보안 메모 |
| [현황판](dashboard.md) | 상태를 눈으로 볼 때 | 루프백 읽기 전용 웹 현황판의 화면별 설명 |
| [Discord 봇 설정](discord.md) | Discord 봇을 만들 때 | 앱 만들기, 권한, 초대, 채널 설정 |
| [설계 코어](architecture.md) | 코드를 고칠 때 | 모듈 지도, 코어 불변식, 보호 구역, 동시 PR 규칙 |
| [기여 안내](../CONTRIBUTING.md) | PR을 보낼 때 | 개발 명령, 품질 지표와 야간 게이트, 증거 적는 법 |

## 기능 지도

| 영역 | 기능 | 자세히 |
| --- | --- | --- |
| 대화 | DM·채널·스레드마다 독립된 대화, 끼워 넣기(steer)·`!followup`, 첨부·파일 올리기, `card` 펜스 카드(embed), 진행 상태 메시지, 지난 대화 자동 회상, 인젝션 경고 | [대화](usage.md#대화) |
| Discord | 오너 한 명의 DM·서버 채널(멘션하면 스레드). `!` 명령·승인·질문·TASK 카드 버튼·파일·놓친 메시지 백필·`doctor` 점검·DM 모니터·스레드 작업 레인 | [Discord](usage.md#discord선택) |
| 대화 에이전트 | 기본 omp 대신 Antigravity CLI(`"agent": "agy"`)로 구동 | [대화 에이전트 고르기](usage.md#대화-에이전트-고르기) |
| 채팅 명령 | 모델·thinking 전환, 압축, 옛 세션 이어가기, 대기열, 새 대화, 사용량, `!stop`, 모델 없는 `!restart`, `!secret` 비밀 입력 | [명령](usage.md#명령) |
| 비용 상한 | 턴 상한(스레드 경고, 3배에서 중단), 하루 상한(`cost_cap` 게이트 알림만) | [설정](install.md#5-설정-파일-jabbuconfigjson) `costCap` |
| 승인 | 되돌릴 수 없거나 밖으로 나가는 작업 전 승인 버튼(외부 공개 `🌐` 카드, 영속 장부, escalation 채널, 다시 요청 버튼) | [승인](usage.md#승인) |
| 질문 카드 | omp 질문 창(select·confirm·input·editor·`ask`)을 스레드의 버튼·답장 카드로. 마감되면 omp와 같은 기본값 | [질문 카드](usage.md#질문-카드) |
| 페르소나·답변 형식 | `workspace/`의 `soul.md`·`owner.md`·`persona.md`, 역할별 `souls/<role>.md`를 시스템 프롬프트에 추가 | [페르소나와 답변 형식](usage.md#페르소나와-답변-형식) |
| 첫 실행 온보딩 | 첫 대화의 동의 질문 → 도구별 동의 → 읽기 전용 파악 → 오너 관찰지 초안. 거절하면 다시 묻지 않음 | [첫 실행 온보딩](usage.md#첫-실행-온보딩) |
| 완료 사본 | `✅ 완료`로 시작하는 답을 #log 채널에 사본으로 | [설정](install.md#5-설정-파일-jabbuconfigjson) `channels.discord.logChannelId` |
| 작업 위임 | `jabbu_dispatch`: 단발(`omp -p`)·장기(데몬 Mailbox 워커)·원격 호스트(`ssh-omp`·herdr). `[TASK]` 상태 문서와 1분 스윕, 개인 저장소 자동 머지(`taskAutoLand`), 같은 저장소 TASK 파일 겹침 알림 | [작업 위임](delegation.md#작업-위임) |
| 작업 레인 | `작업: <제목> @<경로>`로 레인 스레드. 레인마다 worktree·브랜치, 커밋과 `[check: …]` 재실행으로 검증, Outcome 카드의 `머지`·`폐기` 버튼, 코어가 ff 머지·push·정리 | [작업 레인](delegation.md#작업-레인) |
| 모니터 | cron·한 번·스크립트 조건 트리거, 채널 게시·사본, 모델 고정, 절차 파일, 턴 없이 그대로 전달(verbatim), 실패 재시도·인시던트 | [모니터](monitors.md#모니터) |
| 현황판 | 루프백 읽기 전용 웹 현황판: 인박스·턴 보드·TASK 흐름·모니터·승인 대기·알림·시스템 | [현황판](dashboard.md#현황판) |
| 신뢰성 | 재시작 뒤 대화 유지·답 복구, 백필, 멈춘 대기 메시지 재시도, 건강 게이트, drain 재시작, 재시작 없는 설정 반영, 캐시 미스 알림 | [운영](operations.md#운영) |
| 아침 브리핑 | `jabbu-pocket brief`와 정기 발송(`morningBrief`): 밤사이 결과·오너가 정할 일·열린 게이트를 모델 턴 없이 요약 | [아침 브리핑](monitors.md#아침-브리핑) |
| 내장 정기 루틴 | 관찰지 증류·자체회고·기억 교정을 cron으로 등록(opt-in). `routine` 명령으로 목록·수동 실행·단계 실행·교정 장부 관리 | [내장 정기 루틴](monitors.md#내장-정기-루틴) |
| 백업 | 매일 DB 사본 + 세션·설정 번들, 성공 도장, 보존 | [백업](operations.md#백업) |
| 학습 | `!distill`로 스킬 제안(근거·검증 짝 채택 게이트) → 승인 설치 → 개정 롤백 | [스킬 리뷰](monitors.md#스킬-리뷰) |
| 보안 | 오너 게이트, 두 겹 비밀 마스킹, 자식 환경 정리, 업로드 차단 목록 | [보안 메모](operations.md#보안-메모) |
