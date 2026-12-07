import { cutCodePointSafe } from "../channel/text";
import { AUTO_FOLLOWUP_MAX_CHARS, AUTO_FOLLOWUP_PREFIX } from "../core/mailbox-types";
import { redact } from "../redact";
import type { DaemonContext } from "./daemon-context";
import { recordReportNotice } from "./daemon-notify";
import type { InjectRequest } from "./daemon-types";

/** The marker carries the text's first line, masked before it is cut (a secret cut short no longer matches its pattern). */
export function injectPreview(text: string): string {
	const firstLine = redact(
		text
			.split("\n")
			.find((line) => line.trim() !== "")
			?.replace(/\s+/g, " ")
			.trim() ?? "",
	);
	return firstLine.length > 120 ? `${cutCodePointSafe(firstLine, 120)}…` : firstLine;
}

/**
 * A `[자동 후속` text over `AUTO_FOLLOWUP_MAX_CHARS` is refused before any marker or ledger row (a cut one would run as a
 * partial instruction, D18). The detached watcher that sent it reads no rc, so code also posts one warning line in the
 * target conversation (a notice: no turn, I27).
 */
export function refuseLongAutoFollowup(ctx: DaemonContext, request: InjectRequest): void {
	const chars = request.text.length;
	if (chars <= AUTO_FOLLOWUP_MAX_CHARS || !request.text.trimStart().startsWith(AUTO_FOLLOWUP_PREFIX)) return;
	ctx.log.warn("inject_rejected", {
		origin: request.origin,
		thread: request.thread,
		chars,
		followupId: request.followupId,
	});
	const head = cutCodePointSafe(redact(request.text.trimStart()).replace(/\s+/g, " "), 80);
	recordReportNotice(ctx, {
		origin: request.origin,
		thread: request.thread,
		text: `⚠️ [자동 후속] 글이 ${AUTO_FOLLOWUP_MAX_CHARS}자를 넘어 받지 않았습니다(${chars}자). 첫 줄: ${head}`,
	});
	throw new Error(
		`[자동 후속] 글은 ${AUTO_FOLLOWUP_MAX_CHARS}자까지입니다(받은 글 ${chars}자). 자세한 결과는 파일에 쓰고 경로만 적으세요`,
	);
}
