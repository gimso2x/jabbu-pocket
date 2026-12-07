import { cutCodePointSafe } from "../channel/text";
import { AUTO_FOLLOWUP_MAX_CHARS } from "../core/mailbox-types";
import { redact } from "../redact";
import type { ApplyDeps, ApplyReceipt } from "./apply";
import { errorCode } from "./apply-lock";

/** Each report request is tried this many times while the daemon socket refuses connections. */
const REPORT_ATTEMPTS = 6;
const REPORT_RETRY_MS = 5_000;

const msg = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Socket-level failures (nothing listening yet); a daemon that answered, even with a refusal, is not one. */
const isConnectFailure = (error: unknown): boolean => {
	const code = errorCode(error);
	return code === "ECONNREFUSED" || code === "ENOENT" || /Failed to connect|ECONNREFUSED|ENOENT/.test(msg(error));
};

/**
 * The model-free apply report: one line with the outcome and the loaded commit, the failed steps, the code rollback
 * line of the model report, then the receipt path. Redacted: it is posted as is.
 */
function plainReportText(input: {
	status: ApplyReceipt["status"];
	head: string | undefined;
	steps: readonly { name: string; ok: boolean; detail: string }[];
	gates: ApplyReceipt["gates"];
	reverted: string;
	receiptPath: string;
}): string {
	const head = input.head?.slice(0, 7) ?? "(head unknown)";
	const failed = input.steps.filter((s) => !s.ok).map((s) => `${s.name}: ${s.detail}`);
	let first: string;
	if (input.status === "ok" || input.status === "already_applied") {
		const gates = input.gates;
		const health =
			gates === undefined || gates.open === 0
				? "gates 이상 없음"
				: `gates 열림 ${gates.open}/${gates.total} (${gates.opened.join(", ")})`;
		first = `✅ 재시작 ${input.status === "ok" ? "완료" : "이미 반영됨"} · ${head} · ${health}`;
	} else first = `⚠️ 재시작 ${input.status} · ${head}${failed.length > 0 ? ` · ${failed.join("; ")}` : ""}`;
	return redact(`${first}${input.reverted}\n영수증 ${input.receiptPath}`);
}

/**
 * Sends one request, retrying only while the daemon socket refuses connections (it may be restarting under someone
 * else's apply). A daemon that answered, even with a refusal, is not asked again.
 */
async function sendWithRetry(
	deps: Pick<ApplyDeps, "callDaemon" | "sleep">,
	request: unknown,
	[done, verb]: readonly [string, string],
): Promise<{ ok: boolean; detail: string }> {
	for (let attempt = 1; ; attempt += 1) {
		try {
			const response = await deps.callDaemon(request, 30_000);
			const ok = typeof response === "object" && response !== null && "ok" in response && response.ok === true;
			return {
				ok,
				detail: ok ? `${done} attempts=${attempt}` : `${verb} refused attempts=${attempt}: ${JSON.stringify(response)}`,
			};
		} catch (error) {
			if (isConnectFailure(error) && attempt < REPORT_ATTEMPTS) {
				await deps.sleep(REPORT_RETRY_MS);
				continue;
			}
			return { ok: false, detail: `${verb} failed attempts=${attempt}: ${msg(error)}` };
		}
	}
}

/**
 * I27/D19: with `--report-origin` the result line is always posted by code (daemon `notify`, idempotent by `stamp`),
 * so the report arrives even when the model is what is down. A failed apply, unless `reportPlain`, then also opens
 * the `[자동 후속]` turn (`inject`) to read the cause. The inject is sent even when the notify failed.
 */
export async function sendApplyReport(
	deps: Pick<ApplyDeps, "callDaemon" | "sleep">,
	input: {
		origin: string;
		thread: string | undefined;
		plain: boolean;
		stamp: string;
		reverted: string;
		receipt: ApplyReceipt;
	},
): Promise<{ ok: boolean; detail: string }> {
	const { origin, thread, stamp, reverted, receipt } = input;
	const { status, steps, receiptPath } = receipt;
	const notify = await sendWithRetry(
		deps,
		{
			op: "notify",
			origin,
			thread,
			stamp,
			text: plainReportText({ status, head: receipt.head, steps, gates: receipt.gates, reverted, receiptPath }),
		},
		["notified", "notify"],
	);
	if (input.plain || status === "ok" || status === "already_applied") return notify;
	const lead = `[자동 후속] apply 결과 ${status}`;
	const tail = `.${reverted} 영수증 ${receiptPath}를 읽고 증거와 함께 이 스레드에 짧게 보고해줘(새 수정·재시작 금지).`;
	const failed = steps
		.filter((s) => !s.ok)
		.map((s) => `${s.name}: ${s.detail}`)
		.join("; ");
	// The inject refuses a [자동 후속] text over the cap: the failed-step detail gives way in its middle (a restore command
	// sits at the end of a step's detail), the receipt path and the instruction do not.
	const room = Math.max(AUTO_FOLLOWUP_MAX_CHARS - lead.length - tail.length - " ()".length - 1, 0);
	const summary =
		failed.length > room
			? `${cutCodePointSafe(failed, Math.ceil(room / 2))}…${failed.slice(failed.length - Math.floor(room / 2))}`
			: failed;
	const inject = await sendWithRetry(
		deps,
		{
			op: "inject",
			origin,
			asOwner: true,
			text: `${lead}${summary ? ` (${summary})` : ""}${tail}`,
			thread,
		},
		["injected", "inject"],
	);
	return { ok: notify.ok && inject.ok, detail: `${notify.detail}; ${inject.detail}` };
}
