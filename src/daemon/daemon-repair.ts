// `!repair`을 데몬에 잇는다: 읽기 전용 상태 글과 봇 본체의 omp 실행 파일·프로필(원래 인증 경로), 결과 게시.
import { join } from "node:path";
import { RepairService } from "../dispatch/repair";
import type { ProcessRunner } from "../omp/process-runner-types";
import { headlessFloorsPrompt } from "../safety/prompt";
import { type DaemonContext, startedStore } from "./daemon-context";

/** `!repair`의 서비스. 상태 글은 호출 때마다 읽고, omp 실행 파일·프로필은 봇 설정 그대로 쓴다. */
export function createRepairService(ctx: DaemonContext, statusText: () => string, run?: ProcessRunner): RepairService {
	// 데몬 생성자는 이 서비스를 `#options`를 채우기 전에 만든다: 설정은 요청 때 읽는다(`daemon-council.ts`와 같다).
	return new RepairService({
		get homeDir() {
			return ctx.options.config.homeDir;
		},
		get ompBin() {
			return ctx.options.config.ompExecutable;
		},
		get ompProfile() {
			return ctx.options.config.ompProfile;
		},
		get model() {
			return ctx.options.config.model;
		},
		get systemPromptAppendix() {
			const config = ctx.options.config;
			return headlessFloorsPrompt(join(config.homeDir, "secrets"), undefined, config.promptLanguage);
		},
		statusText,
		post: ({ originKey, threadRef, opRef, text }) =>
			void startedStore(ctx).recordAnswer({ originKey, threadRef, opRef, parts: [text] }),
		inheritedEnv: process.env,
		now: () => ctx.clock.now(),
		log: ctx.log,
		...(run === undefined ? {} : { run }),
	});
}
