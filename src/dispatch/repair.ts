// `!repair`: 메인 세션이 멈췄거나 이상할 때 기본 OMP 격리 세션에서 한 번만 도는 제한 진단. 이 모듈은 데몬·세션·
// 장부를 읽지도 쓰지도 않는다(상태 글과 실행기만 주입받는다). 결과는 요청이 들어온 원래 스레드로만 돌려준다.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ISOLATION_OVERLAY_YAML, REVIEW_TOOLS } from "../lanes/review";
import type { Logger } from "../log";
import type { ProcessRunner } from "../omp/process-runner-types";
import { redactThenClip } from "../redact";
import { runOmpPrint } from "./omp";

/** 진단 하나의 상한: 모델 호출이 길어도 대화가 무한정 붙잡히지 않는다. */
export const REPAIR_TIMEOUT_MS = 300_000;
/** 스레드에 올리는 진단 본문의 상한. */
export const REPAIR_OUTPUT_MAX = 12_000;
const STATUS_MAX = 4_000;
const FOCUS_MAX = 500;
const ERROR_MAX = 500;

export const REPAIR_START_TEXT =
	"🩺 격리 진단을 시작했습니다. 메인 세션·HEAD·불확실 작업은 건드리지 않고, 같은 OMP 로그인으로 읽기 전용 진단만 돌립니다. 결과는 이 스레드에 올립니다(보통 1~3분).";
export const REPAIR_BUSY_TEXT = "이 대화방에서 이미 격리 진단이 돌고 있습니다. 끝난 뒤 다시 보내 주세요.";
const REPAIR_GUARD_TEXT = "메인 세션·HEAD·불확실 작업은 건드리지 않았습니다.";

/** 진단 결과를 원래 대화의 스레드에 남기는 자리(데몬은 `recordAnswer`로 잇는다). */
export interface RepairPost {
	originKey: string;
	threadRef: string;
	opRef: string;
	text: string;
}

export interface RepairDeps {
	/** 봇 홈: 임시 작업 디렉터리 `<homeDir>/repair/run-…`는 끝나면 지운다. */
	homeDir: string;
	/** 봇 본체가 쓰는 omp 실행 파일·프로필·모델: 진단도 같은 인증 경로를 쓴다. */
	ompBin: string;
	ompProfile?: string;
	model?: string;
	/** 봇 자식에게 주는 안전 바닥글(작업 트리 규칙·확장은 넣지 않는다). */
	systemPromptAppendix: string;
	/** 데몬이 읽기 전용으로 만든 상태 글. 이 서비스는 store·git에 접근하지 않는다. */
	statusText: () => string;
	post: (input: RepairPost) => void;
	inheritedEnv?: Record<string, string | undefined>;
	run?: ProcessRunner;
	now: () => number;
	log: Pick<Logger, "info" | "warn">;
}

/** 진단 프롬프트: 관찰과 추측을 가르고, 오너가 직접 할 다음 조치만 제안하게 한다. */
export function repairPrompt(status: string, focus: string): string {
	return [
		"# jabbu-pocket 제한 진단",
		"",
		"너는 지금 도는 jabbu-pocket 인스턴스의 상태를 진단하는 별도의 기본 OMP 세션이다. 메인 세션·레인 세션과 다른 프로세스이고, 아래 관찰은 데몬이 읽기 전용으로 모은 것이다.",
		"",
		"## 규칙",
		"- 읽기 전용 진단만 한다. 파일·프로세스·세션·장부·git 상태를 바꾸지 말고, 셸 명령이나 편집 도구를 쓰지 마라.",
		"- 비밀값·토큰·원문 로그·세션 JSONL을 읽거나 출력하지 마라. 관찰에 없는 사실은 추측이라고 표시하라.",
		"- 고칠 수 있다고 단정하지 말고, 오너가 직접 실행할 다음 조치만 제안하라.",
		"",
		"## 관찰된 상태",
		status.trim() === "" ? "(상태 없음)" : status.trim(),
		...(focus === "" ? [] : ["", "## 오너가 적은 초점", focus]),
		"",
		"## 답 형식",
		"첫 줄은 정확히 다음 중 하나다.",
		"- `HEALTHY` — 증명된 결함이 없다. 근거를 한 줄.",
		"- `REPAIR <id>` — 오너가 직접 할 제한된 다음 조치가 있다. id는 아래에서만 고른다.",
		"- `BLOCKED` — 근거가 모자라거나 이 진단으로는 풀 수 없다. 막힌 것과 다음 확인을 적는다.",
		"",
		"id: `restart_bot`(데몬 재시작: `!restart` 또는 `jabbu-pocket apply --detach`), `rotate_model`(`!model`로 모델을 바꾸거나 omp 재로그인 확인), `clear_quota_hold`(`jabbu-pocket quota lift`), `inspect_logs`(오너가 로그를 직접 확인).",
		"설명은 5줄 이내로, 관찰과 추측을 구분해 쓴다.",
	].join("\n");
}

/** 대화방마다 하나의 진단만 돌린다. 끝난 결과는 `post`로 원래 스레드에 남는다. */
export class RepairService {
	readonly #deps: RepairDeps;
	readonly #running = new Map<string, Promise<void>>();
	readonly #abort = new AbortController();
	#seq = 0;

	constructor(deps: RepairDeps) {
		this.#deps = deps;
	}

	/** 시작 안내를 바로 돌려주고 진단은 백그라운드로 돌린다. 같은 대화방에 이미 하나가 돌면 시작하지 않는다. */
	request(originKey: string, threadRef: string, focus: string, opRef: string): Promise<string> {
		if (this.#running.has(originKey)) return Promise.resolve(REPAIR_BUSY_TEXT);
		const stamp = `${this.#deps.now().toString(36)}-${(this.#seq++).toString(36)}`;
		const run = this.#diagnose(originKey, threadRef, focus.trim(), `${opRef}:${stamp}`).catch((error: unknown) => {
			this.#deps.log.warn("repair_failed", { origin: originKey, error: String(error).slice(0, 200) });
		});
		const tracked = run.finally(() => this.#running.delete(originKey));
		this.#running.set(originKey, tracked);
		this.#deps.log.info("repair_started", { origin: originKey });
		return Promise.resolve(REPAIR_START_TEXT);
	}

	async #diagnose(originKey: string, threadRef: string, focus: string, opRef: string): Promise<void> {
		let work: string | undefined;
		try {
			const root = join(this.#deps.homeDir, "repair");
			mkdirSync(root, { recursive: true, mode: 0o700 });
			chmodSync(root, 0o700);
			work = mkdtempSync(join(root, "run-"));
			chmodSync(work, 0o700);
			const overlay = join(work, "overlay.yml");
			writeFileSync(overlay, ISOLATION_OVERLAY_YAML, { mode: 0o600 });
			chmodSync(overlay, 0o600);
			const cwd = join(work, "cwd");
			mkdirSync(cwd, { mode: 0o700 });
			chmodSync(cwd, 0o700);
			const result = await runOmpPrint({
				task: repairPrompt(redactThenClip(this.#deps.statusText(), STATUS_MAX), redactThenClip(focus, FOCUS_MAX)),
				cwd,
				isolation: { configPath: overlay },
				systemPromptAppendix: this.#deps.systemPromptAppendix,
				ompBin: this.#deps.ompBin,
				timeoutMs: REPAIR_TIMEOUT_MS,
				maxChars: REPAIR_OUTPUT_MAX,
				tools: REVIEW_TOOLS,
				inheritedEnv: this.#deps.inheritedEnv ?? process.env,
				...(this.#deps.ompProfile === undefined ? {} : { ompProfile: this.#deps.ompProfile }),
				...(this.#deps.model === undefined ? {} : { model: this.#deps.model }),
				...(this.#deps.run === undefined ? {} : { run: this.#deps.run }),
				signal: this.#abort.signal,
			});
			const text = result.ok
				? [
						"🩺 격리 진단 결과 (기본 OMP · 읽기 전용)",
						result.output.trim() === "" ? "(빈 진단)" : result.output.trim(),
						REPAIR_GUARD_TEXT,
					].join("\n\n")
				: [
						"⚠️ 격리 진단을 끝내지 못했습니다.",
						result.timedOut ? "시간 초과로 중단했습니다." : (result.failure ?? "알 수 없는 실패"),
						REPAIR_GUARD_TEXT,
					].join("\n\n");
			this.#post({ originKey, threadRef, opRef, text });
			this.#deps.log.info("repair_done", { origin: originKey, ok: result.ok });
		} catch (error) {
			this.#deps.log.warn("repair_failed", { origin: originKey, error: String(error).slice(0, 200) });
			this.#post({
				originKey,
				threadRef,
				opRef,
				text: ["⚠️ 격리 진단을 시작하지 못했습니다.", redactThenClip(String(error), ERROR_MAX), REPAIR_GUARD_TEXT].join(
					"\n\n",
				),
			});
		} finally {
			if (work !== undefined) {
				try {
					rmSync(work, { recursive: true, force: true });
				} catch (error) {
					this.#deps.log.warn("repair_cleanup_failed", { file: work, error: String(error).slice(0, 200) });
				}
			}
		}
	}

	/** `post` 실패(데몬 종료 중 등)가 진단 정리나 다른 대화방을 막지 않게 한다. */
	#post(input: RepairPost): void {
		try {
			this.#deps.post(input);
		} catch (error) {
			this.#deps.log.warn("repair_post_failed", { origin: input.originKey, error: String(error).slice(0, 200) });
		}
	}

	/** 데몬 종료: 돌고 있는 진단 자식을 끊는다. */
	stop(): void {
		this.#abort.abort();
	}

	/** 돌고 있는 진단이 모두 끝날 때까지(시험·종료 동기화용). */
	async idle(): Promise<void> {
		await Promise.all([...this.#running.values()]);
	}
}
