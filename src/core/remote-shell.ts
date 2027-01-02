/**
 * 원격 셸에 넘길 한 단어·환경 줄을 만드는 순수 헬퍼. `src/dispatch/omp.ts`와 `src/ops/host-health.ts`가 여기서
 * 정의를 가져가 다시 내보내고, `src/omp/` 계층(원격 세션 읽기)은 계층 게이트 때문에 dispatch·ops를 import할 수
 * 없어 이 모듈을 직접 쓴다. 의존성이 없어 어느 계층에서나 안전하다.
 */

/** POSIX 한 단어 인용: 원격 로그인 셸(ssh가 argv를 공백으로 이어 붙인다)이 그대로 보게 만든다. */
export function remoteShellQuote(arg: string): string {
	return `'${arg.replaceAll("'", "'\\''")}'`;
}

/**
 * config `ompProfile`을 원격 셸에 세우는 줄: 상속된 `PI_CODING_AGENT_DIR`를 풀고 `OMP_PROFILE`을 내보낸다(omp가 그
 * 에이전트 디렉터리를 프로필보다 먼저 잡지 않게). 프로필이 없으면 빈 배열이다.
 */
export const profileExportLines = (ompProfile: string | undefined): string[] =>
	ompProfile === undefined ? [] : ["unset PI_CODING_AGENT_DIR", `export OMP_PROFILE=${remoteShellQuote(ompProfile)}`];

/** The ssh argv for running `bin args…` on a remote host. Every remote word is quoted; the only exception is a `--cwd` value of exactly `~`, left bare so the remote shell expands it (the `workDir ?? "~"` fallback). */
export function remoteSshArgv(sshTarget: string, bin: string, args: string[]): string[] {
	const remote = [remoteShellQuote(bin)];
	args.forEach((arg, index) => {
		remote.push(arg === "~" && args[index - 1] === "--cwd" ? arg : remoteShellQuote(arg));
	});
	return ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", sshTarget, ...remote];
}
