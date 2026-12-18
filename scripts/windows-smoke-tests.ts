// Windows 네이티브 스모크 테스트 실행기: POSIX·systemd·유닉스 소켓에 기대지 않는 핵심 테스트 묶음을 돌린다.
// 제외 사유:
// - test/origin-key.test.ts: readdirSync(..., { recursive: true }) 결과가 Windows에서 역슬래시를 돌려줘 "core/origin-key.ts" 단언과 어긋남
// - test/store.test.ts: line 100에서 연 readonly Database 핸들을 닫지 않아 afterEach의 rmSync가 Windows에서 EBUSY로 실패할 수 있음
export const WINDOWS_SMOKE_TESTS = [
	"test/agy-quota-bounds.test.ts",
	"test/channel-card.test.ts",
	"test/channel-shared.test.ts",
	"test/channel-text-edges.test.ts",
	"test/chat-commands.test.ts",
	"test/ci-workflow.test.ts",
	"test/cost-cap.test.ts",
	"test/delivery-platform.test.ts",
	"test/discord-card.test.ts",
	"test/discord-code-spans.test.ts",
	"test/discord-format.test.ts",
	"test/failure-kind.test.ts",
	"test/guard-code.test.ts",
	"test/monitor-cron.test.ts",
	"test/normalize.test.ts",
	"test/opref.test.ts",
	"test/redact.test.ts",
	"test/time.test.ts",
] as const;

// 시험·훅 하나의 상한. Bun 기본 5,000ms는 데몬을 띄우는 시험(opref·discord-format E2E)이 로컬에서도 절반을 쓰고,
// Windows 호스티드 러너가 느린 날엔 데몬 없는 동기 시험(validateCard)까지 파일 로드만으로 넘겨 실패했다.
// 같은 묶음을 셰드로 도는 test-wsl 잡과 같은 15,000ms보다 넉넉히, 잡 상한(15분) 안에서 끝나는 20,000ms로 둔다.
// 시험 쪽 상한은 두지 않는다. 상한을 올리는 이유는 느린 러너가 실패로 세어지는 것을 막는 것이고, 시험이 실제로 멈추면 20,000ms 뒤 여전히 실패한다.
export const WINDOWS_SMOKE_BUN_ARGS = ["test", "--parallel=3", "--timeout=20000"] as const;

if (import.meta.main) {
	const proc = Bun.spawnSync([process.execPath, ...WINDOWS_SMOKE_BUN_ARGS, ...WINDOWS_SMOKE_TESTS], {
		stdin: "inherit",
		stdout: "inherit",
		stderr: "inherit",
	});
	process.exit(proc.exitCode ?? 1);
}
