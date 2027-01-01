import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { cutCodePointSafe } from "../channel/text";
import { LANE_RISKS, type LaneRisk } from "../lane-meta-deps";
import { LANE_MODEL_TIERS, type LaneModelTier, type LaneModelTiers } from "../model-tiers";
import { redact } from "../redact";
import { parseTierConfidence } from "./docs";
import { LaneInputError, MAX_BRIEF_CHARS } from "./manager-constants";
import { parseExternalPrInput } from "./pr";
import { parseLaneScope } from "./scope";
import { workflowChoice } from "./workflow";
import { parseLaneAcceptance, parseLaneRisk } from "./worktree";

/** The start reply's line for a lane `expectsCheck` asks a `[check: …]` of and that has none. */
export const NO_CHECK_NOTE =
	"⚠️ 봇이 다시 돌릴 검사([check: …])가 없습니다. 자동으로 머지되지 않으니 직접 확인하고 머지해야 합니다.";

/** A lane recorded at L2 or above is warned about when no criterion can be re-run; an unrated one is not. */
export const expectsCheck = (risk: LaneRisk | undefined): boolean =>
	risk !== undefined && LANE_RISKS.indexOf(risk) >= LANE_RISKS.indexOf("L2");

/** The real path of the project directory a start or a reservation names; `LaneInputError` when it is none. */
export function startDir(given: string): string {
	if (!isAbsolute(given)) throw new LaneInputError(`프로젝트 경로는 절대경로여야 합니다: ${given}`);
	try {
		const cwd = realpathSync(given);
		if (!statSync(cwd).isDirectory()) throw new Error("not a directory");
		return cwd;
	} catch {
		throw new LaneInputError(`프로젝트 경로가 디렉터리가 아니거나 없습니다: ${given}`);
	}
}

/**
 * `LaneManager.start`'s arguments, validated (`LaneInputError` on the first bad one); a reservation runs it too, so it
 * fails when stored. `tiers`: the configured lane model tiers. A `host` argument other than blank or "local" is refused.
 */
export function parseStartArgs(
	input: {
		brief?: unknown;
		risk?: unknown;
		acceptance?: unknown;
		scope?: unknown;
		model?: unknown;
		tierConfidence?: unknown;
		tierReason?: unknown;
		externalPr?: unknown;
		workflow?: unknown;
		host?: unknown;
	},
	tiers: LaneModelTiers | undefined,
) {
	const risk = parseLaneRisk(input.risk);
	if (!risk.ok) throw new LaneInputError(risk.problem);
	const acceptance = parseLaneAcceptance(input.acceptance);
	if (!acceptance.ok) throw new LaneInputError(acceptance.problem);
	const scope = parseLaneScope(input.scope);
	if (!scope.ok) throw new LaneInputError(scope.problem);
	const requestedTier = laneTier(input.model, tiers ?? {});
	const tierConfidence = parseTierConfidence(input.tierConfidence);
	if (tierConfidence === null) throw new LaneInputError("tierConfidence는 0 이상 1 이하의 숫자여야 합니다.");
	if (input.tierReason !== undefined && typeof input.tierReason !== "string")
		throw new LaneInputError("tierReason은 문자열이어야 합니다.");
	const externalPr = parseExternalPrInput(input.externalPr);
	if (!externalPr.ok) throw new LaneInputError(externalPr.problem);
	const workflow = workflowChoice(input.workflow);
	refuseRemoteHost(input.host);
	// Kept for the independent review: the spec it reads first. A cut one says so inside; the lane gets the whole brief.
	const fullBrief = redact(typeof input.brief === "string" ? input.brief.trim() : "");
	const briefCut = fullBrief.length > MAX_BRIEF_CHARS;
	const brief = briefCut
		? `${cutCodePointSafe(fullBrief, MAX_BRIEF_CHARS)}\n[브리프 ${fullBrief.length}자 중 앞 ${MAX_BRIEF_CHARS}자만 남김: 뒷부분은 이 리뷰에 없다]`
		: fullBrief;
	return {
		workflow,
		externalPrInput: externalPr.value,
		risk: risk.value,
		acceptance: acceptance.value,
		scope: scope.value,
		requestedTier,
		tierConfidence,
		tierReason: input.tierReason,
		brief,
		briefCut,
		fullBrief,
	};
}

/** Work lanes always run on this machine: a `host` that is not blank or "local" is refused (`remote_lane_removed`)
 * for a caller that still sends one. */
function refuseRemoteHost(value: unknown): void {
	if (value === undefined) return;
	if (typeof value !== "string") throw new LaneInputError("host는 문자열이어야 합니다.");
	const name = value.trim();
	if (/[\p{Cc}]/u.test(name)) throw new LaneInputError("host에 제어 문자를 쓸 수 없습니다.");
	if (name === "" || name.toLowerCase() === "local") return;
	throw new LaneInputError(`원격 레인은 제거되었습니다 (remote_lane_removed): host ${name}`);
}

/** The tier the starter asked for, checked against the configured ones; undefined when none was asked for. */
function laneTier(tier: unknown, tiers: LaneModelTiers): LaneModelTier | undefined {
	if (tier === undefined) return undefined;
	const configured = LANE_MODEL_TIERS.filter((name) => tiers[name] !== undefined);
	if (typeof tier === "string" && Object.hasOwn(tiers, tier) && tiers[tier as LaneModelTier] !== undefined) {
		return tier as LaneModelTier;
	}
	throw new LaneInputError(
		configured.length === 0
			? "레인 모델 등급이 설정돼 있지 않습니다(config lanes.models). model 없이 시작하세요."
			: `레인 모델 등급은 ${configured.join("·")} 중 하나입니다: ${String(tier)}`,
	);
}
