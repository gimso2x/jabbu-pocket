import type { OmpDialogAnswerer, OmpDialogRequest, OmpDialogResponse, OmpEvent } from "./driver";
import { DIALOG_METHODS, parseDialogRequest } from "./rpc-dialog";
import type { Frame } from "./rpc-frames";
import { isRecord } from "./type-guards";

/** omp's UI requests that expect no `extension_ui_response`; every other unknown method is cancelled. */
const NOTICE_METHODS: ReadonlySet<unknown> = new Set([
	"notify",
	"setStatus",
	"setTitle",
	"setWidget",
	"set_editor_text",
	"open_url",
]);

/**
 * omp's `extension_ui_request` dialogs and local slash commands, read from the decoded frames of one child.
 *
 * Owner dialogs (`DIALOG_METHODS`) go to `answer` when one is given; without it, or when it returns `undefined`,
 * throws, or the frame does not parse, the dialog is answered `cancelled` (fail-closed). omp's `method:"cancel"`
 * (its own timeout or an aborted turn) aborts the waiting answer, and nothing is written for that dialog afterwards.
 * A method that is neither an owner dialog nor a fire-and-forget notice (`NOTICE_METHODS`) — e.g. omp 19.1's HTML
 * `form` — is answered `cancelled` too, so a request kind jabbu does not know never leaves omp waiting for a reply.
 *
 * `localCommand` hears about a prompt omp handled as a local slash command: its `prompt` response says
 * `agentInvoked: false` and no `prompt_result` follows. The text is the `command_output` frames written since the
 * previous `prompt` response — omp writes a command's output before answering the prompt that ran it — joined by
 * newlines, falling back to `notify` messages emitted during that prompt when there is no `command_output`, or ""
 * when there were none.
 */
export class ExtensionUiTap {
	readonly #waiting = new Map<unknown, AbortController>();
	#output: string[] = [];
	/** `notify` messages of the running prompt; undefined between prompts. */
	#notices: string[] | undefined;

	constructor(
		private readonly emit: (event: OmpEvent) => void,
		private readonly reply: (frame: Frame) => void,
		private readonly answer?: OmpDialogAnswerer,
		private readonly localCommand?: (id: string, output: string) => void,
	) {}

	/** A prompt starts empty: output from one whose response never arrived is not the next local command's. */
	beginPrompt(): void {
		this.#output = [];
		this.#notices = [];
	}

	endPrompt(): void {
		this.#notices = undefined;
	}

	frame(frame: Frame): void {
		if (frame.type === "command_output" && typeof frame.text === "string") this.#output.push(frame.text);
		else if (frame.type === "response" && frame.command === "prompt") this.#promptAnswered(frame);
		else if (frame.type === "extension_ui_request") this.#request(frame);
	}

	#promptAnswered({ id, success, data }: Frame): void {
		const text = (this.#output.length > 0 ? this.#output : (this.#notices ?? [])).join("\n");
		this.#output = [];
		this.#notices = undefined;
		const local = success === true && isRecord(data) && data.agentInvoked === false;
		if (local && typeof id === "string") this.localCommand?.(id, text);
	}

	#request(frame: Frame): void {
		const { method, id, targetId, message } = frame;
		this.emit({ type: "extension_ui_request", method, id });
		if (method === "cancel" && typeof targetId === "string") {
			this.#waiting.get(targetId)?.abort();
			this.#waiting.delete(targetId);
			return;
		}
		if (method === "notify" && typeof message === "string" && message !== "") this.#notices?.push(message);
		if (typeof method !== "string" || NOTICE_METHODS.has(method)) return;
		const { answer } = this;
		const request = answer && parseDialogRequest(frame);
		const respond = (response: object) => this.reply({ type: "extension_ui_response", id, ...response });
		if (answer === undefined || request === undefined) {
			if (DIALOG_METHODS.has(method) || typeof id === "string") respond({ cancelled: true });
			return;
		}
		const controller = new AbortController();
		this.#waiting.set(id, controller);
		const { signal } = controller;
		void answerDialog(answer, request, signal).then((response) => {
			if (signal.aborted) return; // omp already settled it; a late answer must not land
			this.#waiting.delete(id);
			respond(response);
		});
	}

	/** An owner dialog is waiting for its answer: the session is paused on the owner, not silent. */
	get open(): boolean {
		return this.#waiting.size > 0;
	}

	/** The child is gone: nobody reads an answer anymore, so close the cards still waiting. */
	close(): void {
		this.#notices = undefined;
		for (const controller of this.#waiting.values()) controller.abort();
		this.#waiting.clear();
	}
}

/** The answerer's response, or `cancelled` when it has none or throws (fail-closed). */
async function answerDialog(
	answer: OmpDialogAnswerer,
	request: OmpDialogRequest,
	signal: AbortSignal,
): Promise<OmpDialogResponse> {
	try {
		return (await answer(request, signal)) ?? { cancelled: true };
	} catch {
		return { cancelled: true };
	}
}
