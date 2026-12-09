#!/usr/bin/env bash
# jabbu-pocket 설치: 최신 안정 릴리즈를 받아 의존성을 설치하고 `jabbu-pocket`·`jb` 명령을 연결한다.
#   curl -fsSL https://raw.githubusercontent.com/gimso2x/jabbu-pocket/main/install.sh | bash
# 환경 변수(모두 선택):
#   JABBU_DIR       설치 폴더(기본 ~/opt/jabbu). 이미 있으면 덮어쓰지 않고 멈춘다 — 업데이트는 `jb update`.
#   JABBU_TAG       설치할 릴리즈 태그(기본: 최신 안정 vX.Y.Z, 프리릴리즈 제외)
#   JABBU_REPO_URL  받을 저장소(기본 https://github.com/gimso2x/jabbu-pocket.git)
#   JABBU_NO_LINK=1 `bun link`를 건너뛴다
set -euo pipefail

dir="${JABBU_DIR:-$HOME/opt/jabbu}"
repo_url="${JABBU_REPO_URL:-https://github.com/gimso2x/jabbu-pocket.git}"

fail() {
	echo "install: $*" >&2
	exit 1
}

command -v git >/dev/null 2>&1 || fail "git이 없습니다. 먼저 설치하세요."
command -v bun >/dev/null 2>&1 || fail "bun이 없습니다. https://bun.sh 에서 설치한 뒤 다시 실행하세요."
if [ -e "$dir" ]; then
	fail "$dir 이(가) 이미 있습니다. 업데이트는 그 폴더에서 'jb update', 새로 설치하려면 JABBU_DIR로 다른 폴더를 주세요."
fi

mkdir -p "$(dirname "$dir")"
git clone -q "$repo_url" "$dir"
cd "$dir"
tag="${JABBU_TAG:-$(git tag -l 'v*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -1 || true)}"
[ -n "$tag" ] || fail "$repo_url 에 안정 릴리즈 태그(vX.Y.Z)가 없습니다."
git rev-parse -q --verify "refs/tags/$tag" >/dev/null || fail "릴리즈 태그 $tag 가 없습니다."
git checkout -q -B main "$tag"
bun install --frozen-lockfile
if [ "${JABBU_NO_LINK:-}" != 1 ]; then
	bun link
fi

cat <<EOF

jabbu-pocket $tag 설치 완료: $dir
다음 단계(README 빠른 시작 3~5단계):
  1. omp login 후 omp models 에 모델이 보이는지 확인
  2. Discord 봇 만들기(docs/discord.md)
  3. jb init --platform discord --owner <Discord 사용자 ID> --app-id <Application ID>
     토큰은 ~/.jabbu/secrets/discord-bot-token 에 저장
  4. jb doctor && jb units render
업데이트: jb update
EOF
