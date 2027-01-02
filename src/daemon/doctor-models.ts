// 설정에 적힌 모델 참조가 `omp models --json` 또는 `agy models` 목록에 실제로 있는지 확인해
// 은퇴·오타 모델을 `doctor`에서 조기에 경고한다(`doctor-repos.ts`와 같은 분리 패턴).
import { type JabbuConfig, OMP_THINKING_LEVELS } from "../config";
import { splitModel } from "../core/model-id";
import { killTree } from "../core/terminate-tree";
import { EFFORT_SUFFIX } from "../omp/agy-quota";
import type { DoctorReportFn, DoctorWarnFn } from "./runtime-types";

type ModelConfigSlice = Pick<
	JabbuConfig,
	"agent" | "model" | "lanes" | "council" | "taskAutoLand" | "presets" | "agyAccounts"
>;

const THINKING_SUFFIXES: ReadonlySet<string> = new Set(OMP_THINKING_LEVELS);

function isAgyModelRef(model: string): boolean {
	const { provider } = splitModel(model);
	return provider === undefined || provider === "agy";
}

function addModelRef(refs: Map<string, string[]>, model: string | undefined, field: string): void {
	if (model === undefined || model.trim() === "") return;
	const existing = refs.get(model);
	if (existing === undefined) {
		refs.set(model, [field]);
		return;
	}
	if (!existing.includes(field)) existing.push(field);
}

/**
 * `omp models --json` 목록과 대조할 설정 모델 참조를 `모델 ID → 참조 필드[]`로 모은다.
 * 최상위 `config.model`(`agent !== "agy"`)은 `omp-runtime.ts`가 이미 `ok/fail omp model:`로 검증하므로 제외한다.
 * `modelRoles.judge`는 채팅 목록에 없는 판정 전용 모델일 수 있어 `checkOmpJudgeModel`이 따로 본다.
 */
export function collectOmpConfigModels(config: ModelConfigSlice): Map<string, string[]> {
	const refs = new Map<string, string[]>();
	for (const [tier, model] of Object.entries(config.lanes?.models ?? {})) {
		if (typeof model === "string") addModelRef(refs, model, `lanes.models.${tier}`);
	}
	for (const model of config.council?.models ?? []) {
		addModelRef(refs, model, "council.models");
	}
	for (const [src, fallback] of Object.entries(config.council?.fallbacks ?? {})) {
		addModelRef(refs, fallback, `council.fallbacks.${src}`);
	}
	addModelRef(refs, config.council?.synthModel, "council.synthModel");
	addModelRef(refs, config.taskAutoLand?.review?.model, "taskAutoLand.review.model");
	for (const [name, preset] of Object.entries(config.presets ?? {})) {
		for (const [tier, model] of Object.entries(preset.laneModels ?? {})) {
			if (typeof model === "string") addModelRef(refs, model, `presets.${name}.laneModels.${tier}`);
		}
		if (preset.model !== undefined && !(config.agent === "agy" && isAgyModelRef(preset.model))) {
			addModelRef(refs, preset.model, `presets.${name}.model`);
		}
	}
	addModelRef(refs, config.agyAccounts?.fallbackModel, "agyAccounts.fallbackModel");
	if (config.agent === "agy" && config.model !== undefined && !isAgyModelRef(config.model)) {
		addModelRef(refs, config.model, "model");
	}
	return refs;
}

function isOmpModelListed(model: string, listed: ReadonlySet<string>): boolean {
	if (listed.has(model)) return true;
	const colon = model.lastIndexOf(":");
	if (colon <= 0) return false;
	const suffix = model.slice(colon + 1);
	return THINKING_SUFFIXES.has(suffix) && listed.has(model.slice(0, colon));
}

/** `omp models --json` 결과에 없는 설정 모델 참조를 `warn config model:`로 알린다. */
export function checkOmpConfigModels(config: ModelConfigSlice, listed: readonly string[], warn: DoctorWarnFn): void {
	if (listed.length === 0) return;
	const listedSet = new Set(listed);
	for (const [model, fields] of collectOmpConfigModels(config)) {
		if (!isOmpModelListed(model, listedSet)) {
			warn("config model", `${model} is not among the ${listed.length} models omp lists (check ${fields.join(", ")})`);
		}
	}
}

/**
 * `modelRoles.judge`가 omp에 실제로 있는지 본다. 판정 역할에는 채팅 모델도 판정 전용 모델도 올 수 있는데, 판정 전용
 * 모델은 기본 `omp models --json`에 나오지 않는다. 그래서 채팅 목록에 없을 때만 판정 목록을 더 읽는다.
 */
export async function checkOmpJudgeModel(
	judgeModel: string,
	chatModels: readonly string[],
	listJudgeModels: () => Promise<string[] | string>,
	warn: DoctorWarnFn,
): Promise<void> {
	const model = judgeModel.trim();
	if (isOmpModelListed(model, new Set(chatModels))) return;
	const judgeModels = await listJudgeModels();
	if (typeof judgeModels === "string") {
		warn("config model", `${model} 확인 불가 (judge models: ${judgeModels}) (check modelRoles.judge)`);
		return;
	}
	if (isOmpModelListed(model, new Set(judgeModels))) return;
	warn(
		"config model",
		`${model} is not among the ${chatModels.length} chat or ${judgeModels.length} judge models omp lists (check modelRoles.judge)`,
	);
}

/** `agy models` 출력의 첫 컬럼(모델 ID) 목록을 읽는다. 실패하면 원인 문자열을 돌려준다. */
export async function listAgyModels(agyExecutable: string, timeoutMs = 15_000): Promise<string[] | string> {
	let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
	try {
		proc = Bun.spawn([agyExecutable, "models"], {
			stdout: "pipe",
			stderr: "pipe",
			stdin: "ignore",
			detached: true,
		});
	} catch (error) {
		return `cannot run ${agyExecutable} (${(error as NodeJS.ErrnoException).code ?? String(error)})`;
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const timedOut = new Promise<"timeout">((resolve) => {
			timer = setTimeout(() => resolve("timeout"), timeoutMs);
		});
		const result = await Promise.race([
			Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]),
			timedOut,
		]);
		if (result === "timeout") {
			killTree(proc.pid, "SIGKILL");
			await proc.exited;
			return `timeout after ${timeoutMs / 1000}s`;
		}
		const [stdout, stderr, code] = result;
		if (code !== 0) {
			const first = stderr
				.slice(-4000)
				.split("\n")
				.map((line) => line.trim())
				.find((line) => line !== "");
			return first === undefined ? `agy models exited ${code}` : `agy models exited ${code}: ${first}`;
		}
		const ids: string[] = [];
		for (const line of stdout.split("\n")) {
			const trimmed = line.trim();
			if (trimmed === "") continue;
			const id = trimmed.split(/\s+/)[0];
			if (id !== undefined && id !== "") ids.push(id);
		}
		return ids.length > 0 ? ids : "unparsable output";
	} catch {
		return "unparsable output";
	} finally {
		clearTimeout(timer);
	}
}

function isAgyModelListed(configured: string, listed: readonly string[]): boolean {
	const id = splitModel(configured).model ?? configured;
	const bare = id.replace(EFFORT_SUFFIX, "");
	return listed.includes(id) || (bare !== id && listed.includes(bare));
}

/** `agy` 봇의 최상위 `model`과 `agy` 프리셋 모델을 `agy models` 목록과 대조한다. 대상이 없으면 호출하지 않는다. */
export async function checkAgyConfigModels(
	config: Pick<JabbuConfig, "configPath" | "agent" | "model" | "presets">,
	agyExecutable: string,
	report: DoctorReportFn,
	warn: DoctorWarnFn,
	timeoutMs = 15_000,
): Promise<void> {
	const topModel = config.model !== undefined && isAgyModelRef(config.model) ? config.model : undefined;
	const presetRefs = new Map<string, string[]>();
	for (const [name, preset] of Object.entries(config.presets ?? {})) {
		if (preset.model !== undefined && isAgyModelRef(preset.model)) {
			addModelRef(presetRefs, preset.model, `presets.${name}.model`);
		}
	}
	if (topModel === undefined && presetRefs.size === 0) return;
	const listed = await listAgyModels(agyExecutable, timeoutMs);
	if (typeof listed === "string") {
		if (topModel !== undefined) warn("agy model", `확인 불가 (${listed})`);
		else warn("config model", `agy 모델 목록 확인 불가 (${listed})`);
		return;
	}
	if (topModel !== undefined) {
		if (isAgyModelListed(topModel, listed)) report(true, "agy model", topModel);
		else
			warn(
				"agy model",
				`${topModel} is not among the ${listed.length} models agy lists (check "model" in ${config.configPath})`,
			);
	}
	for (const [model, fields] of presetRefs) {
		if (!isAgyModelListed(model, listed)) {
			warn("config model", `${model} is not among the ${listed.length} models agy lists (check ${fields.join(", ")})`);
		}
	}
}
