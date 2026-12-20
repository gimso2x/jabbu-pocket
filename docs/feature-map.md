# 현황판 API 기능 지도

[← README](../README.md) · [사용 설명서](guide.md) · [설계 코어](architecture.md)

루프백 현황판(`src/dashboard/`)은 읽기 전용 JSON API 서버입니다. 이 문서는 서버가 내는 경로의 지도이고, 응답의 의미는 [현황판](dashboard.md)에 있습니다. 경로를 더하거나 바꾸는 PR은 이 표와 `bun run ui-smoke`(`scripts/ui-smoke.ts`)의 대상 표를 같이 고칩니다.

## 스모크 대상

`scripts/ui-smoke.ts`는 브라우저 없는 API 스모크입니다. 임시 홈에 루프백 현황판 서버를 띄우고 이 표의 행마다 경로를 한 번씩 요청합니다. HTTP 상태가 400 이상이거나 요청 오류가 나면 실패이고, Chrome·스크린샷은 쓰지 않습니다. 결과는 `--out <폴더>`의 `summary.json`·`summary.md`에 항상 씁니다.

| 경로 | 종류 |
| --- | --- |
| `/` | api |
| `/healthz` | api |
| `/api/snapshot` | api |
| `/tern/omp?v=1&pane=0&session=%2Fx%2Fs.jsonl` | api |

## 현황판 (`jabbu-pocket dashboard`)

GET·HEAD만 받고 다른 메서드는 405이며 모르는 경로는 404입니다(`src/dashboard/server.ts`). `Host`가 루프백이거나 `allowedHosts`에 있는 값이 아니면 421입니다. `/tern/omp` 중계 페이지 말고는 HTML 화면이 없고, 웹 앱 매니페스트·아이콘·해시 붙은 정적 파일·`/favicon.ico`는 모두 404입니다.

### 라우트

경로는 모두 기준 경로(`/`) 아래 상대 경로입니다.

| 경로 | 내용 |
| --- | --- |
| `/` | API 색인 JSON `{ "ok": true, "mode": "api", "endpoints": ["healthz","api/snapshot","api/turn/:id/trace","api/job/trace","api/thread/conversation","api/thread/live","api/thread/live/events","api/monitor/detail","api/diff","tern/omp"] }`. 사용 기록에는 남기지 않음 |
| `/healthz` | 텍스트 `ok` |
| `/api/snapshot` | 스냅샷 JSON. `hidden=1`은 숨은 탭 같은 저빈도 폴링 표시입니다. ETag·304를 지원 |
| `/api/turn/<id>/trace`, `/api/job/trace?name=` | 턴·백그라운드 잡의 트레이스 |
| `/api/thread/conversation?origin=[&before=]` | 대화의 omp·agy 세션(마스킹) |
| `/api/thread/live?origin=`, `/api/thread/live/events?origin=` | 실행 중 턴 내용(한 번 읽기·이벤트 스트림) |
| `/api/monitor/detail?id=` | 모니터 상세 |
| `/api/diff?lane=` | 병합하려는 레인의 변경 |
| `/tern/omp?v=&pane=&session=[&host=]` | Tern 딥링크 중계 HTML(스크립트 없음, 잘못된 쿼리는 400) |

### 접두사

터널 접두(`/<접두사>/…`)가 붙어도 API는 접두 유무와 관계없이 같은 응답입니다(`src/dashboard/routes.ts`). 색인 `/`는 `/`와 한 단계 접두 `/<접두사>/`에서만 200이고, `/api/`·`/healthz/`처럼 예약 이름 뒤 슬래시나 두 단계 이상 경로는 404입니다.

### 응답 헤더·압축

- 색인 응답은 `cache-control: no-store`, `x-content-type-options: nosniff`, `referrer-policy: no-referrer`를 답니다.
- JSON은 `Accept-Encoding`이 gzip을 허용하고 1KB를 넘으면 gzip으로 보냅니다(SSE 제외).

### 주요 상태

- 스냅샷의 섹션을 읽지 못하면 그 섹션만 `{ ok: false, error }`입니다. DB가 없는 새 홈에서는 대부분의 섹션이 이 상태입니다.
- 스냅샷을 만들지 못하면 `/api/snapshot`이 500입니다.
