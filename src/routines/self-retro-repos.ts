// 자체회고 `## 저장소` 절: 설정된 repo마다 창 안 커밋 수와 Revert/hotfix 비율을 git으로 센다.
// repo 하나가 실패해도 다음 repo를 계속하고, 던지지 않고 줄로만 알린다.
import { basename } from "node:path";

const GIT_TIMEOUT_MS = 5000;

/** repo마다 한 줄, 이름은 `basename`만 쓴다(경로 전체를 찍지 않는다). */
export function reposSection(repos: readonly string[] | undefined, sinceMs: number): string {
	const lines = ["## 저장소"];
	if (repos === undefined || repos.length === 0) {
		lines.push("저장소 미설정(repos)");
		return lines.join("\n");
	}
	const iso = new Date(sinceMs).toISOString();
	for (const repo of repos) {
		const name = basename(repo);
		try {
			const log = Bun.spawnSync(["git", "-C", repo, "log", `--since=${iso}`, "--format=%h %s"], {
				stdout: "pipe",
				stderr: "pipe",
				timeout: GIT_TIMEOUT_MS,
			});
			if (log.exitCode !== 0) {
				lines.push(`${name}: 오류(exit ${log.exitCode})`);
				continue;
			}
			const commits = log.stdout
				.toString()
				.split("\n")
				.filter((line) => line.trim() !== "");
			const reverts = commits.filter((line) => /revert|hotfix/iu.test(line)).length;
			lines.push(`${name}: 커밋 ${commits.length} · Revert/hotfix ${reverts}`);
		} catch {
			lines.push(`${name}: 오류(실행 실패)`);
		}
	}
	return lines.join("\n");
}
