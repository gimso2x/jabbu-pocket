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
 * The model-free apply report: one line with the outcome and the loaded commit, the failed steps and the code
 * rollback line of the model report, a line naming the installed systemd units that differ from packaging/, then the
 * receipt path. Redacted: it is posted as is.
 */
function plainReportText(input: {
	status: ApplyReceipt["status"];
	head: string | undefined;
	steps: readonly { name: string; ok: boolean; detail: string }[];
	gates: ApplyReceipt["gates"];
	units: readonly string[];
	reverted: string;
	receiptPath: string;
}): string {
	const head = input.head?.slice(0, 7) ?? "(head unknown)";
	const failed = input.steps.filter((s) => !s.ok).map((s) => `${s.name}: ${s.detail}`);
	let first: string;
	if (input.status === "ok" || input.status === "already_applied") {
		const gates = input.gates;
		// Not read (verify failed, or an already-applied end that reads none) is not the same as read and all closed.
		const health =
			gates === undefined
				? "gates 확인 안 함"
				: [
						gates.open > 0 ? `gates 열림 ${gates.open}/${gates.total} (${gates.opened.join(", ")})` : "",
						gates.unknown === undefined
							? ""
							: `gates 확인 안 함 ${gates.unknown.length}/${gates.total} (${gates.unknown.join(", ")})`,
					]
						.filter((part) => part !== "")
						.join(" · ") || "gates 이상 없음";
		first = `✅ 재시작 ${input.status === "ok" ? "완료" : "이미 반영됨"} · ${head} · ${health}`;
	} else first = `⚠️ 재시작 ${input.status} · ${head}${failed.length > 0 ? ` · ${failed.join("; ")}` : ""}`;
	const units =
		input.units.length > 0
			? `\n⚠️ 설치 유닛이 저장소 판과 다름: ${input.units.join(", ")} (jabbu-pocket doctor의 warn units 줄대로 교체)`
			: "";
	return redact(`${first}${input.reverted}${units}\n영수증 ${input.receiptPath}`);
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

/** One model-free `notify` line (idempotent by `stamp`), retried while the daemon socket refuses connections. */
export function sendNotifyLine(
	deps: Pick<ApplyDeps, "callDaemon" | "sleep">,
	input: { origin: string; thread: string | undefined; stamp: string | undefined; text: string },
): Promise<{ ok: boolean; detail: string }> {
	return sendWithRetry(deps, { op: "notify", ...input }, ["notified", "notify"]);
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
	const notify = await sendNotifyLine(deps, {
		origin,
		thread,
		stamp,
		text: plainReportText({
			status,
			head: receipt.head,
			steps,
			gates: receipt.gates,
			units: receipt.doctor?.units ?? [],
			reverted,
			receiptPath,
		}),
	});
	if (input.plain || status === "ok" || status === "already_applied") return notify;
	const lead = `[자동 후속] apply 결과 ${status}`;
	const tail = `.${reverted} 영수증 ${receiptPath}를 읽고 증거와 함께 이 스레드에 짧게 보고해줘(새 수정·재시작 금지).`;
	const failed = steps
		.filter((s) => !s.ok)
		.map((s) => `${s.name}: ${s.detail}`)
		.join("; ");
	const inject = await sendWithRetry(
		deps,
		{
			op: "inject",
			origin,
			asOwner: true,
			text: `${lead}${failed ? ` (${failed})` : ""}${tail}`,
			thread,
		},
		["injected", "inject"],
	);
	return { ok: notify.ok && inject.ok, detail: `${notify.detail}; ${inject.detail}` };
}
