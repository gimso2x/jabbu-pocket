import type { OriginMailbox } from "../core/mailbox";
import { auditContext } from "../dispatch/audit";
import type { OmpDialogRequest, OmpDialogResponse } from "../omp/driver";
import type { HostToolDef } from "../safety/host-tools";
import type { Store } from "../store/db";

export const PEER_DISPATCH_DENIED = "피어 봇 턴에서는 jabbu_dispatch를 실행할 수 없습니다";
/** Peer turns never post approval cards that could block the mailbox waiting on a human. */
export const PEER_APPROVAL_DENIED =
	"피어 봇 턴에서는 jabbu_request_approval을 실행할 수 없습니다. 승인 없이 진행하지 말고, 건너뛴 작업과 이유를 최종 답변 끝에 적으세요.";
/** Autonomous turns (injected/cron/auto follow-ups, peer rows) never get a secret modal card. */
export const AUTONOMOUS_SECRET_DENIED =
	"오너가 보낸 글이 아닌 턴(자동 후속·피어 봇)에서는 jabbu_request_secret을 실행할 수 없습니다";

/** Whether the running turn (`mailbox.turnOpRef`) consists solely of peer/injected inbound rows. */
export function turnAutonomyOf(
	store: Pick<Store, "listInbound"> | undefined,
	mailbox: Pick<OriginMailbox, "turnOpRef"> | undefined,
	originKey: string,
): { autonomous: boolean; peer: boolean } {
	const opRef = mailbox?.turnOpRef;
	if (store === undefined || opRef === undefined) return { autonomous: false, peer: false };
	const rows = store.listInbound({ originKey, state: "dispatched" }).filter((row) => row.opRef === opRef);
	if (rows.length === 0 || !rows.every((row) => row.peerUserId !== null || row.injected)) {
		return { autonomous: false, peer: false };
	}
	return { autonomous: true, peer: rows.some((row) => row.peerUserId !== null) };
}

/** Refuses auto-selecting dialogs (`ask`/`form`) during autonomous (peer/injected) turns so timeout never picks defaults. */
export function isAutonomousDialogRefused(
	store: Pick<Store, "listInbound"> | undefined,
	mailbox: Pick<OriginMailbox, "turnOpRef"> | undefined,
	originKey: string,
	method: string,
): boolean {
	return (method === "ask" || method === "form") && turnAutonomyOf(store, mailbox, originKey).autonomous;
}

/** The free-text answer every question of a refused autonomous dialog gets. */
export const AUTONOMOUS_DIALOG_NOTICE =
	"[jabbu] 오너가 보낸 글이 아닌 턴(자동 후속·피어 봇)이라 카드를 띄우지 않았고 답도 없습니다. 아무 선택지도 고르지 말고, 이 질문은 최종 답변 끝에 글로 적은 뒤 턴을 끝내세요.";

/**
 * The answer to a refused autonomous `ask`/`form`: each question carries {@link AUTONOMOUS_DIALOG_NOTICE} as its
 * free-text ("Other") answer and selects nothing. omp hands that back to the model and the turn goes on; a `cancelled`
 * answer would make omp abort the whole turn instead.
 */
export function autonomousDialogAnswer(request: OmpDialogRequest): OmpDialogResponse | undefined {
	if (request.method === "ask")
		return {
			answers: request.questions.map((question) => ({
				id: question.id,
				selectedOptions: [],
				customInput: AUTONOMOUS_DIALOG_NOTICE,
			})),
		};
	if (request.method === "form")
		return {
			data: Object.fromEntries(
				request.form.fields.map((field) => [
					field.name,
					field.kind === "choice" && field.multi ? [AUTONOMOUS_DIALOG_NOTICE] : AUTONOMOUS_DIALOG_NOTICE,
				]),
			),
		};
	return undefined;
}

/** {@link autonomousDialogAnswer} when the running turn refuses `request` ({@link isAutonomousDialogRefused}), else undefined. */
export function autonomousDialogRefusal(
	store: Pick<Store, "listInbound"> | undefined,
	mailbox: Pick<OriginMailbox, "turnOpRef"> | undefined,
	originKey: string,
	request: OmpDialogRequest,
): OmpDialogResponse | undefined {
	return isAutonomousDialogRefused(store, mailbox, originKey, request.method)
		? autonomousDialogAnswer(request)
		: undefined;
}

/**
 * Runs one host tool call of `originKey`'s child. Inside the origin's mailbox (when it has one) the call rests stall
 * detection and counts as unfinished drain work. Every process call it makes, background ones it starts included, is
 * audited under the origin and the turn running now (`turn`, the opRef that turn's log lines carry).
 */
export function runHostTool<T>(
	mailbox: OriginMailbox | undefined,
	originKey: string,
	execute: () => Promise<T>,
	options?: { toolName?: string; store?: Pick<Store, "listInbound"> | undefined },
): Promise<T> {
	if (options?.toolName === "jabbu_dispatch" && turnAutonomyOf(options.store, mailbox, originKey).peer) {
		return Promise.reject(new Error(PEER_DISPATCH_DENIED));
	}
	if (options?.toolName === "jabbu_request_approval" && turnAutonomyOf(options.store, mailbox, originKey).peer) {
		return Promise.reject(new Error(PEER_APPROVAL_DENIED));
	}
	if (options?.toolName === "jabbu_request_secret" && turnAutonomyOf(options.store, mailbox, originKey).autonomous) {
		return Promise.reject(new Error(AUTONOMOUS_SECRET_DENIED));
	}
	const opRef = mailbox?.turnOpRef;
	const run = () => auditContext.run({ origin: originKey, ...(opRef === undefined ? {} : { turn: opRef }) }, execute);
	return mailbox ? mailbox.trackHostTool(run) : run();
}

/** Wraps every host tool of `originKey` with turn auditing, stall-pause tracking and peer dispatch/approval guards. */
export function wrapHostTools(
	tools: readonly HostToolDef[],
	mailbox: OriginMailbox | undefined,
	originKey: string,
	store: Pick<Store, "listInbound"> | undefined,
): HostToolDef[] {
	return tools.map((tool) => ({
		...tool,
		execute: (params, context) =>
			runHostTool(mailbox, originKey, () => tool.execute(params, context), { toolName: tool.name, store }),
	}));
}
