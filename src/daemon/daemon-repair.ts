// `!repair`을 데몬에 잇는다: 읽기 전용 상태 글과 봇 본체의 omp 실행 파일·프로필(원래 인증 경로), 결과 게시.
import { join } from "node:path";
import { RepairService } from "../dispatch/repair";
import type { ProcessRunner } from "../omp/process-runner-types";
import { headlessFloorsPrompt } from "../safety/prompt";
import { type DaemonContext, startedStore } from "./daemon-context";

/** `!repair`의 서비스. 상태 글은 호출 때마다 읽고, omp 실행 파일·프로필은 봇 설정 그대로 쓴다. */
export function createRepairService(ctx: DaemonContext, statusText: () => string, run?: ProcessRunner): RepairService {
	const config = ctx.options.config;
	return new RepairService({
		homeDir: config.homeDir,
		ompBin: config.ompExecutable,
		...(config.ompProfile === undefined ? {} : { ompProfile: config.ompProfile }),
		...(config.model === undefined ? {} : { model: config.model }),
		systemPromptAppendix: headlessFloorsPrompt(join(config.homeDir, "secrets"), undefined, config.promptLanguage),
		statusText,
		post: ({ originKey, threadRef, opRef, text }) =>
			void startedStore(ctx).recordAnswer({ originKey, threadRef, opRef, parts: [text] }),
		inheritedEnv: process.env,
		now: () => ctx.clock.now(),
		log: ctx.log,
		...(run === undefined ? {} : { run }),
	});
}
