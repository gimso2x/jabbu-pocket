/**
 * 원격 셸에 넘길 한 단어를 만드는 순수 헬퍼. `src/dispatch/omp.ts`가 여기서 정의를 가져가 다시 내보낸다.
 * 의존성이 없어 어느 계층에서나 안전하다.
 */

/** POSIX 한 단어 인용: 원격 로그인 셸(ssh가 argv를 공백으로 이어 붙인다)이 그대로 보게 만든다. */
export function remoteShellQuote(arg: string): string {
	return `'${arg.replaceAll("'", "'\\''")}'`;
}
