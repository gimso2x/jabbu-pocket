import type { WebAuthState } from "./auth";
import { issueCsrfCookie } from "./auth";
import type { WebBotTarget } from "./bots";

const WEB_APPROVAL_LIVE = /^\/(?:.*\/)?api\/web\/approval\/([^/]+)$/;
const WEB_APPROVAL_OP = /^\/(?:.*\/)?api\/web\/approval\/([^/]+)\/(decide|reply)$/;

export interface ApprovalRouteDeps {
	jsonReply: (body: unknown, status: number, head: boolean, headers: Record<string, string>) => Response;
	forwardDaemonOp: (
		callDaemon: WebBotTarget["callDaemon"],
		payload: Record<string, unknown>,
		headers: Record<string, string>,
		onError?: (error: unknown) => void,
	) => Promise<Response>;
	onError?: ((error: unknown) => void) | undefined;
}

function decodeApprovalId(raw: string): string | undefined {
	try {
		return decodeURIComponent(raw);
	} catch {
		return undefined;
	}
}

export function routeWebApprovalPost(
	pathname: string,
	target: WebBotTarget,
	mainBot: WebBotTarget | undefined,
	body: Record<string, unknown>,
	headers: Record<string, string>,
	deps: ApprovalRouteDeps,
): Promise<Response> | Response | undefined {
	const m = WEB_APPROVAL_OP.exec(pathname);
	if (m === null) return undefined;
	if (target !== mainBot) return deps.jsonReply({ error: "invalid_bot" }, 400, false, headers);
	const id = decodeApprovalId(m[1] ?? "");
	if (id === undefined) return deps.jsonReply({ error: "invalid_approval_id" }, 400, false, headers);
	const payload =
		m[2] === "decide"
			? { op: "approval_decide", id, action: body.action }
			: { op: "approval_reply", id, text: body.text };
	return deps.forwardDaemonOp(target.callDaemon, payload, headers, deps.onError);
}

export function routeWebApprovalLive(
	request: Request,
	pathname: string,
	target: WebBotTarget,
	mainBot: WebBotTarget | undefined,
	head: boolean,
	auth: WebAuthState,
	headers: Record<string, string>,
	deps: ApprovalRouteDeps,
): Promise<Response> | Response | undefined {
	const m = WEB_APPROVAL_LIVE.exec(pathname);
	if (m === null) return undefined;
	if (target !== mainBot) return deps.jsonReply({ error: "invalid_bot" }, 400, head, headers);
	const id = decodeApprovalId(m[1] ?? "");
	if (id === undefined) return deps.jsonReply({ error: "invalid_approval_id" }, 400, head, headers);
	const csrf = issueCsrfCookie(request, auth);
	return deps.forwardDaemonOp(
		target.callDaemon,
		{ op: "approval_live", id },
		{ ...headers, "set-cookie": csrf.cookie, "x-jabbu-csrf": csrf.token },
		deps.onError,
	);
}
