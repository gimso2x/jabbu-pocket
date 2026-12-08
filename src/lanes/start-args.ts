import { cutCodePointSafe } from "../channel/text";
import type { JabbuConfig } from "../config";
import { LANE_MODEL_TIERS, type LaneModelTier, type LaneModelTiers } from "../model-tiers";
import { redact } from "../redact";
import { parseTierConfidence } from "../tasks/docs";
import { isSshOmpHost } from "../tasks/ssh-omp-runtime";
import { LaneInputError, MAX_BRIEF_CHARS } from "./manager-constants";
import { parseExternalPrInput } from "./pr";
import { parseLaneScope } from "./scope";
import { workflowChoice } from "./workflow";
import { parseLaneAcceptance, parseLaneRisk } from "./worktree";

/**
 * `LaneManager.start`'s arguments, validated (`LaneInputError` on the first bad one); a reservation runs it too, so it
 * fails when stored. `tiers`: the configured lane model tiers. `hosts`: the live `dispatchHosts` — a `host` argument
 * naming no entry is refused, a configured one at the 1단계 remote boundary below.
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
	hosts?: JabbuConfig["dispatchHosts"],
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
	const host = startHostOf(input.host);
	if (host !== undefined) refuseRemoteStart(hosts, host);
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

/** The lane's optional `dispatchHosts` host (`jabbu_work_start` `host`): `"local"` or blank is this machine. */
export const startHostOf = (value: unknown): string | undefined => {
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new LaneInputError("host는 문자열이어야 합니다.");
	const name = value.trim();
	if (/[\p{Cc}]/u.test(name)) throw new LaneInputError("host에 제어 문자를 쓸 수 없습니다.");
	// `refuseRemoteStart` accepts any case of "auto", but `laneHostPlan` only treats the lowercase keyword as
	// the auto pick — normalize here so "Auto"/"AUTO" do not reach the plan as an unknown explicit host.
	if (name.toLowerCase() === "auto") return "auto";
	return name === "" || name.toLowerCase() === "local" ? undefined : name;
};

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

/** The 3단계 remote-lane boundary: `host` must name a `dispatchHosts` entry whose runtime is `ssh-omp` (2단계's
 * transport); `"auto"` is the auto pick's keyword. Anything else is refused before any worktree, thread or registry
 * row is made. A registered `ssh-omp` host is vetted further by `laneHostPlan` (PR landing, repo mapping). */
export function refuseRemoteStart(hosts: JabbuConfig["dispatchHosts"] | undefined, host: string): void {
	if (host.toLowerCase() === "auto") return;
	if (hosts === undefined || !Object.hasOwn(hosts, host)) throw new LaneInputError(`알 수 없는 호스트: ${host}`);
	if (!isSshOmpHost(hosts[host]))
		throw new LaneInputError(`호스트(${host})는 ssh-omp 런타임이 아니어서 레인을 띄울 수 없습니다`);
}
