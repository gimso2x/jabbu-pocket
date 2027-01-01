#!/usr/bin/env bash
# jabbu-pocket 설치: 최신 안정 릴리즈를 받아 의존성을 설치하고 `jabbu-pocket`·`jb` 명령을 연결한다.
#   curl -fsSL https://raw.githubusercontent.com/gimso2x/jabbu-pocket/main/install.sh | bash
# 환경 변수(모두 선택):
#   JABBU_DIR       설치 폴더(기본 ~/opt/jabbu). 이미 있으면 덮어쓰지 않고 멈춘다 — 업데이트는 `jb update`.
#   JABBU_TAG       설치할 릴리즈 태그(기본: 최신 안정 vX.Y.Z, 프리릴리즈 제외)
#   JABBU_REPO_URL  받을 저장소(기본 https://github.com/gimso2x/jabbu-pocket.git)
#   JABBU_NO_LINK=1 `bun link`를 건너뛴다
#   JABBU_MEMORY_EMBEDDING  메모리 임베딩(선택): local(docker로 이 호스트에 서버), http(s)://…/v1(있는 서버에 연결), off.
#                   비우면 터미널에서 묻고(기본 아니요), 터미널이 없으면 건너뛴다. 나중에 `jb omp embedding setup`으로도 된다.
#   JABBU_MEMORY_EMBEDDING_KEY_FILE  http(s) 주소의 API 키 파일
set -euo pipefail

dir="${JABBU_DIR:-$HOME/opt/jabbu}"
repo_url="${JABBU_REPO_URL:-https://github.com/gimso2x/jabbu-pocket.git}"
embedding="${JABBU_MEMORY_EMBEDDING:-}"

fail() {
	echo "install: $*" >&2
	exit 1
}

case "$embedding" in
"" | off | local | http://* | https://*) ;;
*) fail "JABBU_MEMORY_EMBEDDING=$embedding 은(는) 모르는 값입니다(local, off, http(s)://…/v1)." ;;
esac

# bun 공식 설치기 바로 뒤의 같은 셸은 ~/.bashrc의 PATH를 아직 안 읽었다: 설치된 bun을 그대로 쓴다.
# 끝의 jb 안내는 이 스크립트를 부른 셸의 PATH(user_path)로 판단한다.
user_path="$PATH"
if ! command -v bun >/dev/null 2>&1 && [ -x "$HOME/.bun/bin/bun" ]; then
	export PATH="$HOME/.bun/bin:$PATH"
fi
missing=""
command -v git >/dev/null 2>&1 || missing="$missing
  git:  sudo apt-get install -y git   (Debian/Ubuntu; 다른 배포판은 그 패키지 관리자로)"
if ! command -v bun >/dev/null 2>&1; then
	command -v unzip >/dev/null 2>&1 || missing="$missing
  unzip(bun 설치기가 씀):  sudo apt-get install -y unzip"
	missing="$missing
  bun:  curl -fsSL https://bun.sh/install | bash && export PATH=\"\$HOME/.bun/bin:\$PATH\""
fi
[ -z "$missing" ] || fail "필요한 명령이 없습니다. 아래를 실행한 뒤 다시 실행하세요:$missing"
if [ -e "$dir" ] || [ -L "$dir" ]; then
	fail "$dir 이(가) 이미 있습니다. 업데이트는 그 폴더에서 'jb update', 새로 설치하려면 JABBU_DIR로 다른 폴더를 주세요."
fi

mkdir -p "$(dirname "$dir")"
# mkdir가 성공해야 이 실행이 만든 폴더다. bun install이 끝나기 전에 실패하면 그 폴더만 지워 다시 실행할 수 있게 한다.
mkdir "$dir"
case "$dir" in /*) made="$dir" ;; *) made="$PWD/$dir" ;; esac
trap 'rm -rf -- "$made"' EXIT
git clone -q "$repo_url" "$dir"
cd "$dir"
tag="${JABBU_TAG:-$(git tag -l 'v*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -1 || true)}"
[ -n "$tag" ] || fail "$repo_url 에 안정 릴리즈 태그(vX.Y.Z)가 없습니다."
git rev-parse -q --verify "refs/tags/$tag" >/dev/null || fail "릴리즈 태그 $tag 가 없습니다."
git checkout -q -B main "$tag"
bun install --frozen-lockfile
trap - EXIT
if [ "${JABBU_NO_LINK:-}" != 1 ]; then
	# bun link의 안내("To use jabbu-pocket in a project…")는 이 설치와 무관하다. 오류는 stderr로 그대로 나온다.
	bun link >/dev/null
fi

cat <<EOF

jabbu-pocket $tag 설치 완료: $dir
다음 단계(README 빠른 시작):
  1. omp login 후 omp models 에 모델이 보이는지 확인
  2. Discord 봇 만들기(docs/discord.md)
  3. jb init --platform discord --owner <Discord 사용자 ID> --app-id <Application ID>
     토큰은 ~/.jabbu/secrets/discord-bot-token 에 저장
  4. jb doctor && jb units render
업데이트: jb update
EOF
if [ "${JABBU_NO_LINK:-}" != 1 ] && ! (PATH="$user_path" && command -v jb >/dev/null 2>&1); then
	echo "주의: jb가 PATH에 없습니다. 이 셸에서: export PATH=\"\$HOME/.bun/bin:\$PATH\" (bun 설치기가 ~/.bashrc에도 넣었으면 새 셸은 그대로 됩니다)"
fi

# 메모리 임베딩(선택): 비었으면 터미널에서 묻는다. curl | bash는 stdin이 스크립트라 /dev/tty로 읽는다.
if [ -z "$embedding" ] && { exec 3</dev/tty; } 2>/dev/null; then
	printf '\n메모리 임베딩을 설치할까요? harrier-oss-v1-0.6b 모델(약 640MB)을 받아 docker로 이 호스트에 서버를 띄우고 봇의 omp 기억(mnemopi)에 연결합니다. [y/N] ' >/dev/tty
	answer=""
	read -r answer <&3 || true
	exec 3<&-
	case "$answer" in [yY]*) embedding=local ;; *) embedding=off ;; esac
fi
case "${embedding:-off}" in
off) echo "메모리 임베딩: 건너뜀(나중에: jb omp embedding setup --local 또는 --url <주소>)" ;;
*)
	command -v omp >/dev/null 2>&1 ||
		fail "메모리 임베딩에는 omp가 필요합니다(설치는 끝났습니다). omp를 설치한 뒤: jb omp embedding setup --local 또는 --url <주소>"
	if [ "$embedding" = local ]; then
		set -- --local
	else
		set -- --url "$embedding"
		[ -z "${JABBU_MEMORY_EMBEDDING_KEY_FILE:-}" ] || set -- "$@" --key-file "$JABBU_MEMORY_EMBEDDING_KEY_FILE"
	fi
	echo "메모리 임베딩 설정: jb omp embedding setup $*"
	bun --no-env-file --config=/dev/null src/main.ts omp embedding setup "$@" ||
		fail "메모리 임베딩 설정 실패(설치는 끝났습니다). 원인을 고친 뒤: jb omp embedding setup $*"
	;;
esac
