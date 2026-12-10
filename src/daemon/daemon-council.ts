// `!council`을 데몬에 잇는다: 읽기 전용 격리 `omp -p` 호출(모델마다 새 빈 cwd), 전달 장부 게시, 동결·쿼터·비용 관문.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CouncilService } from "../dispatch/council-run";
import { runOmpPrintJson } from "../dispatch/omp-json";
import { REVIEW_OVERLAY_YAML, REVIEW_TOOLS } from "../lanes/review";
import type { ProcessRunner } from "../omp/process-runner-types";
import { frozenMessage } from "../ops/freeze";
import { headlessFloorsPrompt } from "../safety/prompt";
import { ledgerDay } from "../turn/cost-cap";
import { usd } from "../turn/turn-cap";
import { type DaemonContext, startedStore } from "./daemon-context";

const COUNCIL_OUTPUT_MAX = 24_000;

/** Priced spend of every running turn (the ledger only sees settled turns); 0 without a router. */
function liveTurnSpend(ctx: DaemonContext): number {
	const router = ctx.router;
	if (router === undefined) return 0;
	let total = 0;
	// `busyOrigins` only lists origins that already have a mailbox, so `mailbox()` creates none here.
	for (const originKey of router.busyOrigins()) total += router.mailbox(originKey).state.liveCostUsd ?? 0;
	return total;
}

/** `!council`의 서비스: 설정은 호출 때마다 `ctx`에서 읽으므로 reload가 바로 반영된다. */
export function createCouncilService(ctx: DaemonContext, run?: ProcessRunner): CouncilService {
	const home = (): string => ctx.options.config.homeDir;
	const dir = (): string => join(home(), "council");
	/** `usage_daily` 쓰기가 실패한 협의 호출 비용(r71 F6): 다음 charge 때 다시 시도한다. 일시적인 DB
	 * 실패가 그 호출의 비용을 장부에서 영원히 빠뜨리지 않게 한다. charge 호출마다 대기분을 한 번씩만
	 * 시도하고 남은 것은 계속 대기하므로 무한 재시도가 없고, 쓴 기록은 목록에서 빠져 이중 기록도 없다. */
	const pendingCharges: Array<{ day: string; originKey: string; cost: number; calls: number }> = [];
	const charge = (originKey: string, cost: number, calls: number): void => {
		pendingCharges.push({ day: ledgerDay(ctx.clock.now(), ctx.options.config.timezone), originKey, cost, calls });
		for (const pending of pendingCharges.splice(0)) {
			try {
				startedStore(ctx).addDailyUsage(pending);
			} catch (error) {
				pendingCharges.push(pending);
				ctx.log.warn("usage_daily_failed", {
					origin: pending.originKey,
					cost: pending.cost,
					calls: pending.calls,
					error: String(error),
				});
			}
		}
	};
	return new CouncilService({
		config: () => ctx.options.config.council,
		call: async ({ model, task, timeoutMs, signal }) => {
			const config = ctx.options.config;
			// 호출마다 새 0700 작업 디렉터리와 격리 overlay: 작업 트리·사용자 규칙·확장이 협의 문맥이 되지 않는다.
			mkdirSync(dir(), { recursive: true, mode: 0o700 });
			const work = mkdtempSync(join(dir(), "run-"));
			try {
				chmodSync(work, 0o700);
				writeFileSync(join(work, "overlay.yml"), REVIEW_OVERLAY_YAML, { mode: 0o600 });
				mkdirSync(join(work, "cwd"), { mode: 0o700 });
				return await runOmpPrintJson({
					task,
					cwd: join(work, "cwd"),
					isolation: { configPath: join(work, "overlay.yml") },
					systemPromptAppendix: headlessFloorsPrompt(join(home(), "secrets"), undefined, config.promptLanguage),
					ompBin: config.ompExecutable,
					timeoutMs,
					maxChars: COUNCIL_OUTPUT_MAX,
					model,
					tools: REVIEW_TOOLS,
					inheritedEnv: process.env,
					...(config.ompProfile === undefined ? {} : { ompProfile: config.ompProfile }),
					...(signal === undefined ? {} : { signal }),
					...(run === undefined ? {} : { run }),
				});
			} finally {
				rmSync(work, { force: true, recursive: true });
			}
		},
		post: ({ originKey, threadRef, opRef, text }) =>
			void startedStore(ctx).recordAnswer({ originKey, opRef, threadRef, parts: [text] }),
		charge,
		frozenReason: () => {
			const state = ctx.frozen();
			return state === undefined ? undefined : frozenMessage(state);
		},
		quotaRefusal: (model, originKey) => ctx.quotaRefusal?.(model, originKey),
		noteQuotaError: (info) => ctx.onQuotaError?.(info),

		costRefusal: () => {
			const cap = ctx.options.config.costCap?.dailyUsd;
			if (cap === undefined) return undefined;
			// The ledger only holds settled turns: add the running turns' live spend, or a council could
			// start after the day's cap was already effectively reached.
			const day = ledgerDay(ctx.clock.now(), ctx.options.config.timezone);
			const booked = startedStore(ctx).dailyCost(day);
			const live = liveTurnSpend(ctx);
			// 아직 장부에 안 오른 오늘 대기분도 더한다: 재시도 전에 들어온 판정이 하루 합계를 과소평가하지 않게 한다.
			const pendingToday = pendingCharges.filter((p) => p.day === day).reduce((sum, p) => sum + p.cost, 0);
			const spent = booked + live + pendingToday;
			return spent >= cap
				? `오늘 비용이 하루 상한에 닿았습니다(${usd(spent)} / ${usd(cap)}${live > 0 ? `, 진행 중인 턴 ${usd(live)} 포함` : ""}).`
				: undefined;
		},
		saveReport: (stamp, report) => {
			try {
				mkdirSync(dir(), { recursive: true, mode: 0o700 });
				writeFileSync(join(dir(), `${stamp}.md`), report, { mode: 0o600 });
				return `council/${stamp}.md`;
			} catch (error) {
				ctx.log.warn("council_report_failed", { error: String(error) });
				return undefined;
			}
		},
		now: () => ctx.clock.now(),
		// 데몬은 로거를 이 서비스를 만든 뒤에 넣으므로 쓸 때 읽는다(만들 때 읽으면 undefined).
		get log() {
			return ctx.log;
		},
	});
}
