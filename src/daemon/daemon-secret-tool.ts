// Host tool `jabbu_request_secret`: asks the owner for a secret through a Discord private-modal card. `save_as`
// stores it as `<homeDir>/secrets/<name>` (0600) and returns only the name and length; the one-time mode (no
// `save_as`, not in a work lane) hands the submitted value back, warning that it stays in the session log.
import type { ChannelPort, MessageRef } from "../channel/port";
import { cutCodePointSafe } from "../channel/text";
import { isLaneOrigin, LANE_ORIGIN_PREFIX } from "../core/origin-prefixes";
import { redact } from "../redact";
import type { ApprovalOrigin } from "../safety/approval";
import type { HostToolDef } from "../safety/host-tools";
import { approvalOf, type DaemonContext } from "./daemon-context";
import {
	botTokenSecretError,
	errorCode,
	inspectSecretTarget,
	secretNameError,
	secretOf,
	writeSecretFile,
} from "./daemon-secret";

const TITLE_MAX = 45;
const LABEL_MAX = 45;
const PROMPT_MAX = 400;
const EPHEMERAL_MAX_LENGTH = 256;
const DEFAULT_TTL_SECONDS = 300;
const MIN_TTL_SECONDS = 30;
const MAX_TTL_SECONDS = 900;
const EPHEMERAL_LOCK_PREFIX = ":ephemeral:";

const DESCRIPTION =
	"Discord 비공개 모달 버튼 카드로 오너에게 비밀값·OTP를 요청한다. API 키·토큰·비밀번호처럼 저장해야 하는 값은 반드시 `save_as`를 지정해 `secrets/<이름>`에 `0600`으로 저장한다(`save_as`로 저장된 파일은 에이전트가 직접 읽지 않는 런타임·설정용이며, 원문을 모델 컨텍스트에 넣으려고 `save_as`를 생략하지 말라). `save_as` 생략은 일회성 OTP·인증 코드처럼 즉시 입력해야 하는 값에만 쓰며(작업 레인 불가), 받은 값을 답변·로그에 되뇌지 말라.";

/** Clamps the modal wait to 30–900 seconds (default 300). */
function ttlSecondsOf(raw: unknown): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_TTL_SECONDS;
	return Math.min(MAX_TTL_SECONDS, Math.max(MIN_TTL_SECONDS, Math.floor(raw)));
}

/** One or two lines of the prompt, redacted and cut; never more than the card can show. */
function promptTextOf(raw: unknown): string {
	const text = typeof raw === "string" ? raw : "";
	const lines = text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line !== "")
		.slice(0, 2);
	return cutCodePointSafe(redact(lines.join(" ")).trim(), PROMPT_MAX);
}

/** How the card names the conversation the request came from (a work lane or a Discord channel/thread). */
function originLabel(originKey: string, channel: string, threadTs: string | undefined): string {
	if (isLaneOrigin(originKey)) return `작업 레인 ${originKey.slice(LANE_ORIGIN_PREFIX.length)}`;
	return threadTs === undefined ? `Discord 채널 ${channel}` : `Discord 채널 ${channel} / 스레드 ${threadTs}`;
}

function cardTextOf(args: {
	title: string;
	promptText: string;
	source: string;
	ephemeral: boolean;
	saveAs: string;
	overwrite: boolean;
}): string {
	const lines = [`🔒 ${args.title}`, `요청: ${args.promptText}`, `출처: ${args.source}`];
	if (args.ephemeral) {
		lines.push(
			"아래 버튼을 눌러 모달에서 값을 입력하세요. 비밀값을 채팅에 쓰지 마세요.",
			"⚠️ 일회성 코드 전용 — 세션 기록에 남으므로 API 키·비밀번호는 입력하지 마세요",
		);
	} else {
		lines.push(
			`저장 대상: secrets/${args.saveAs}`,
			"아래 버튼을 눌러 모달에서 값을 입력하세요. 비밀값을 채팅에 쓰지 마세요.",
			...(args.overwrite ? [`⚠️ 기존 secrets/${args.saveAs} 파일을 덮어씁니다`] : []),
		);
	}
	return lines.join("\n");
}

async function editCard(
	ctx: DaemonContext,
	port: ChannelPort,
	card: MessageRef | undefined,
	text: string,
): Promise<void> {
	if (card === undefined) return;
	try {
		await port.edit(card, { text, buttons: [] });
	} catch (error) {
		ctx.log.warn("secret_tool_card_edit_failed", { code: errorCode(error) });
	}
}

/**
 * The secret request tool of `originKey`'s Discord conversation (or Discord work lane): the card goes to `channel`
 * (in the lane's or the running turn's thread); the answer is `saved: ...` (never the value) or `submitted: <value>`
 * in the one-time mode. A lane may only store (`save_as`), never receive a one-time OTP.
 */
export function buildSecretTool(
	ctx: DaemonContext,
	originKey: string,
	channel: string,
	threadTs: () => string | undefined,
	turnOpRef?: () => string | undefined,
): HostToolDef {
	return {
		name: "jabbu_request_secret",
		label: "Request secret from owner via modal",
		description: DESCRIPTION,
		parameters: {
			type: "object",
			properties: {
				title: { type: "string", description: "모달·카드 제목(1~45자)" },
				prompt: { type: "string", description: "왜 필요한지 오너에게 보여 줄 1~2줄 설명" },
				label: { type: "string", description: '모달 입력창 라벨(생략 시 save_as 또는 "비밀값")' },
				save_as: { type: "string", description: "<homeDir>/secrets/<이름>에 저장할 파일 이름" },
				ttl_seconds: { type: "number", description: "모달 대기 시간(초, 기본 300, 30~900)" },
			},
			required: ["title", "prompt"],
			additionalProperties: false,
		},
		execute: async (params, context) => {
			const route = ctx.channels.forConversation(channel);
			if (route === undefined || route.port.requestSecretModal === undefined) {
				return "unsupported: 이 대화에서는 비밀 입력 모달을 열 수 없습니다.";
			}
			const service = secretOf(ctx);
			const title =
				cutCodePointSafe(redact(typeof params.title === "string" ? params.title : "").trim(), TITLE_MAX) ||
				"비밀값 요청";
			const promptText = promptTextOf(params.prompt);
			if (promptText === "") return "invalid: prompt가 필요합니다.";
			const saveAs = typeof params.save_as === "string" ? params.save_as.trim() : "";
			const ephemeral = saveAs === "";
			if (ephemeral && isLaneOrigin(originKey)) {
				return "작업 레인에서는 일회성 비밀 모드를 쓸 수 없습니다; save_as를 지정하세요";
			}
			let overwrite = false;
			if (!ephemeral) {
				if (saveAs === "test") return "invalid: save_as에는 test를 쓸 수 없습니다.";
				const invalid = secretNameError(saveAs);
				if (invalid !== undefined) return `invalid: ${invalid}`;
				const reserved = botTokenSecretError(ctx, saveAs);
				if (reserved !== undefined) return `invalid: ${reserved}`;
				const target = inspectSecretTarget(ctx, saveAs);
				if (!target.ok) return `invalid: ${target.message}`;
				overwrite = target.overwrite;
			}
			const lockKey = ephemeral ? `${EPHEMERAL_LOCK_PREFIX}${originKey}` : saveAs;
			if (!service.tryAcquire(lockKey)) {
				return ephemeral
					? "busy: 이 대화에서 일회성 비밀 요청이 이미 진행 중입니다."
					: `busy: secrets/${saveAs} 비밀 입력이 이미 진행 중입니다.`;
			}
			try {
				const threadTsValue = threadTs();
				const opRef = turnOpRef?.();
				const origin: ApprovalOrigin = {
					originKey,
					channel,
					...(threadTsValue === undefined ? {} : { threadTs: threadTsValue }),
					...(opRef === undefined ? {} : { opRef }),
				};
				const rawLabel = typeof params.label === "string" ? params.label.trim() : "";
				const label =
					rawLabel === "" ? (ephemeral ? "비밀값" : saveAs) : cutCodePointSafe(redact(rawLabel), LABEL_MAX) || "비밀값";
				let card: MessageRef | undefined;
				const result = await approvalOf(ctx).requestSecret(
					origin,
					{
						title,
						label,
						placeholder: "비밀값을 입력하세요",
						ttlMs: ttlSecondsOf(params.ttl_seconds) * 1000,
						...(ephemeral ? { maxLength: EPHEMERAL_MAX_LENGTH } : {}),
					},
					{
						signal: context.signal,
						cardText: cardTextOf({
							title,
							promptText,
							source: originLabel(originKey, channel, threadTsValue),
							ephemeral,
							saveAs,
							overwrite,
						}),
						indexValue: ephemeral,
						trackDialog: true,
						onPosted: (ref) => {
							card = ref;
						},
					},
				);
				if (result === undefined) return "unsupported: 이 대화에서는 비밀 입력 모달을 열 수 없습니다.";
				if (!result.ok) {
					ctx.log.info("secret_tool_closed", { origin: originKey, reason: result.reason });
					if (result.reason === "expired") return "expired";
					return result.reason === "disposed" ? "cancelled (disposed)" : "cancelled";
				}
				const trimmed = result.value.trim();
				if (trimmed === "") return "empty";
				if (ephemeral) {
					ctx.log.info("secret_tool_submitted", { origin: originKey, chars: trimmed.length });
					return `submitted: ${trimmed}`;
				}
				try {
					writeSecretFile(ctx, saveAs, trimmed);
				} catch (error) {
					const code = errorCode(error);
					ctx.log.warn("secret_tool_save_failed", { origin: originKey, name: saveAs, code });
					await editCard(ctx, route.port, card, `❌ secrets/${saveAs} 저장 실패 (${code})`);
					return `save_failed: secrets/${saveAs} (${code})`;
				}
				ctx.log.info("secret_tool_saved", { origin: originKey, name: saveAs, chars: trimmed.length });
				await editCard(ctx, route.port, card, `✅ secrets/${saveAs} 저장 완료 (${trimmed.length}자, 0600)`);
				return `saved: secrets/${saveAs} (${trimmed.length} chars, mode 0600)`;
			} finally {
				service.release(lockKey);
			}
		},
	};
}
