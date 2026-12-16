// tasks/lanes 경계(착지·게이트·[TASK] 스윕·QA 슬롯)를 첫 사용까지 미룬다: 이 묶음은 `tasks/*`와 `lanes/*`의 큰 모듈
// 그래프를 끌어오는데, [TASK]도 레인도 돌리지 않는 홈이 흔하다. `require`는 그 그래프를 부팅의 정적 import 작업에서
// 빼고, getter/메서드가 첫 접근에 만든다(`daemon-lanes.ts`의 `createLaneManager`와 같은 이유). 만든 적 없는 것은
// `stop()`에서 건너뛴다. 착지는 이 모듈이 `daemon.ts`보다 먼저 알 수 없으므로 deps로 받은 콜백만 쓴다.
import type { JabbuConfig } from "../config";
import type * as LandModule from "../lanes/land";
import type { LandLane } from "../lanes/land";
import type * as QaModule from "../lanes/qa";
import type { GateSlot } from "../lanes/qa";
import type { LaneReviewDeps } from "../lanes/review";
import type * as MissingModule from "../lanes/worktree-missing";
import type { LaneWorktreeMissingInfo } from "../lanes/worktree-missing";
import type { Logger } from "../log";
import type { ProcessRunner } from "../omp/process-runner-types";
import type { HerdrHealthProbe } from "../ops/herdr-health";
import type { TaskCheckRunner } from "../tasks/check-runner";
import type * as GateModule from "../tasks/gate";
import type { TaskGateHooks, TaskGateRunner } from "../tasks/gate";
import type * as HostModule from "../tasks/host";
import type { TaskHostOps } from "../tasks/host";
import type { TaskLandOutcome } from "../tasks/land";
import type { TaskRow } from "../tasks/ledger";
import type * as SweeperModule from "../tasks/sweeper";
import type { TaskSweeper } from "../tasks/sweeper";
import type { DaemonContext } from "./daemon-context";
import type * as ReviewerModule from "./daemon-reviewer";
import type { DaemonStore } from "./daemon-store";
import type * as TaskLandModule from "./daemon-task-land";
import type { DaemonTaskLanding } from "./daemon-task-land";
import type * as TaskSweepModule from "./daemon-task-sweep";

/** `createTaskSweep`가 만드는 것들. */
export interface TaskSweepBundle {
	herdrHealth: HerdrHealthProbe | undefined;
	checkRunner: TaskCheckRunner;
	remoteCheckRunner: TaskCheckRunner;
	taskSweeper: TaskSweeper;
}

/** 데몬이 tasks/lanes 경계에 넘기는 것들(모두 부팅 때 이미 있는 값·콜백). */
export interface TaskRuntimeDeps {
	store: DaemonStore;
	config: JabbuConfig;
	reviewerConfig: () => JabbuConfig;
	laneReviewRun: ProcessRunner | undefined;
	/** `DaemonOptions.landLane`: a test seam replacing the real lander. */
	landLane: LandLane | undefined;
	qaWorktreesDir: string;
	herdr: JabbuConfig["herdr"];
	herdrRun: ProcessRunner | undefined;
	requestTaskSweep: (taskId: string) => void;
	repoMatches: (row: TaskRow, repos: readonly string[]) => Promise<boolean>;
	autoLand: (row: TaskRow, gate?: TaskGateHooks) => Promise<TaskLandOutcome>;
	log: Logger;
	now: () => number;
}

let taskSweepMsValue: number | undefined;

/** `[TASK] 스윕` 주기(기본 60초). 상수 하나 때문에 `tasks/sweeper` 그래프를 부팅에 싣지 않는다. */
export function taskSweepMs(): number {
	if (taskSweepMsValue === undefined) {
		taskSweepMsValue = (require("../tasks/sweeper") as typeof SweeperModule).TASK_SWEEP_MS;
	}
	return taskSweepMsValue;
}

/** 첫 접근에 만드는 tasks/lanes 경계. */
export class LazyTaskRuntime {
	readonly #ctx: DaemonContext;
	readonly #deps: TaskRuntimeDeps;
	#landing: DaemonTaskLanding | undefined;
	#landingRef: DaemonTaskLanding | undefined;
	#lander: LandLane | undefined;
	#slot: GateSlot | undefined;
	#gates: TaskGateRunner | undefined;
	#sweep: TaskSweepBundle | undefined;
	#reviewer: Omit<LaneReviewDeps, "headOf" | "now"> | undefined;
	#localOps: TaskHostOps | undefined;

	get #hostOps(): TaskHostOps {
		if (this.#localOps === undefined) {
			const { resolveTaskHost } = require("../tasks/host") as typeof HostModule;
			this.#localOps = resolveTaskHost(null, undefined);
		}
		return this.#localOps;
	}

	get reviewer(): Omit<LaneReviewDeps, "headOf" | "now"> {
		if (this.#reviewer === undefined) {
			const { reviewerDeps } = require("./daemon-reviewer") as typeof ReviewerModule;
			this.#reviewer = reviewerDeps(this.#deps.reviewerConfig, this.#deps.log, this.#deps.laneReviewRun);
		}
		return this.#reviewer;
	}

	constructor(ctx: DaemonContext, deps: TaskRuntimeDeps) {
		this.#ctx = ctx;
		this.#deps = deps;
	}

	get landing(): DaemonTaskLanding {
		if (this.#landing === undefined) {
			const { DaemonTaskLanding: Landing } = require("./daemon-task-land") as typeof TaskLandModule;
			this.#landing = new Landing(this.#ctx);
		}
		return this.#landing;
	}

	/** 코어 싱크·IPC가 들고 있는 고정 참조: 첫 메서드 호출에 착지를 만든다. */
	get landingRef(): DaemonTaskLanding {
		if (this.#landingRef === undefined) {
			this.#landingRef = new Proxy({} as DaemonTaskLanding, {
				get: (_target, prop) => {
					const landing = this.landing;
					const value = Reflect.get(landing, prop);
					return typeof value === "function" ? value.bind(landing) : value;
				},
			});
		}
		return this.#landingRef;
	}

	get lander(): LandLane {
		if (this.#lander === undefined) {
			const { createLaneLander } = require("../lanes/land") as typeof LandModule;
			this.#lander =
				this.#deps.landLane ?? createLaneLander({ removeWorktree: (input) => this.#hostOps.removeWorktree(input) });
		}
		return this.#lander;
	}

	/** 레인과 [TASK]가 함께 쓰는 QA 슬롯(한 번에 하나). */
	get qaSlot(): GateSlot {
		if (this.#slot === undefined) {
			this.#slot = (require("../lanes/qa") as typeof QaModule).createGateSlot();
		}
		return this.#slot;
	}

	get gates(): TaskGateRunner {
		if (this.#gates === undefined) {
			const { TaskGateRunner: Gate } = require("../tasks/gate") as typeof GateModule;
			this.#gates = new Gate({
				ledger: this.#deps.store.tasks,
				slot: this.qaSlot,
				reviewer: this.reviewer,
				qaWorktreesDir: this.#deps.qaWorktreesDir,
				headOf: (worktree) => this.#hostOps.headOf(worktree),
				now: this.#deps.now,
				log: this.#deps.log,
				land: (row) => this.landing.landAuto(row),
			});
		}
		return this.#gates;
	}

	get sweep(): TaskSweepBundle {
		if (this.#sweep === undefined) {
			const { createTaskSweep } = require("./daemon-task-sweep") as typeof TaskSweepModule;
			this.#sweep = createTaskSweep(this.#ctx, {
				store: this.#deps.store,
				config: this.#deps.config,
				herdr: this.#deps.herdr,
				herdrRun: this.#deps.herdrRun,
				requestTaskSweep: this.#deps.requestTaskSweep,
				repoMatches: this.#deps.repoMatches,
				autoLand: this.#deps.autoLand,
				landReady: () => this.landing.landReady(),
				pollTaskPrLand: (row) => this.landing.pollPrLand(row),
				retryPrLand: (row) => this.landing.retryPrLand(row),
			});
		}
		return this.#sweep;
	}

	get taskSweeper(): TaskSweeper {
		return this.sweep.taskSweeper;
	}

	get checkRunner(): TaskCheckRunner {
		return this.sweep.checkRunner;
	}

	get remoteCheckRunner(): TaskCheckRunner {
		return this.sweep.remoteCheckRunner;
	}

	get herdrHealth(): HerdrHealthProbe | undefined {
		return this.sweep.herdrHealth;
	}

	/** 레인 워크트리가 사라진 디스패치 실패의 안내(`worktree-missing`). */
	handleWorktreeMissing(
		info: LaneWorktreeMissingInfo,
	): Promise<{ notice?: string; suppressNotice?: boolean } | undefined> {
		const { handleLaneWorktreeMissing } = require("../lanes/worktree-missing") as typeof MissingModule;
		const { store, log } = this.#deps;
		return handleLaneWorktreeMissing({ store, channels: this.#ctx.channels, clock: this.#ctx.clock, log }, info);
	}

	/** SIGTERM: 만든 것만 멈춘다(안 만든 경계를 멈추려고 부팅 뒤 모듈 그래프를 읽지 않는다). */
	async stop(): Promise<void> {
		this.#landing?.stop();
		await this.#gates?.stop();
		await Promise.all([this.#sweep?.checkRunner.stop(), this.#sweep?.remoteCheckRunner.stop()]);
	}
}
