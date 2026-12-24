import { notePrompt } from "./prompt-notes";
import { type RemoteHostDispatchInput, remoteHostDispatch } from "./remote-dispatch";
import { UnconfirmedWorkerError } from "./worker-unconfirmed";

/**
 * `remoteHostDispatch`, with an instruction whose arrival is unknown answered as that: it is recorded as sent, and the
 * caller is told to look before sending again, since a second one to the same name would run beside the first.
 */
export async function sshOmpDispatch(input: RemoteHostDispatchInput): Promise<string> {
	let suffix = "";
	try {
		return await remoteHostDispatch({
			...input,
			gateWork: async (...args) => {
				const gate = await input.gateWork(...args);
				suffix = gate.suffix;
				return gate;
			},
		});
	} catch (error) {
		if (!(error instanceof UnconfirmedWorkerError)) throw error;
		const { host, name = "", task = "", originKey, log } = input;
		const look = `jabbu_dispatch {host:"${host}", name:"${name}"}`;
		if (error.kind === "held")
			return `보내지 않았습니다: ${host}/${name}에 먼저 보낸 지시가 실행됐는지 아직 확인하지 않았습니다. 지금 보내면 두 지시가 모두 실행될 수 있습니다. task 없이 ${look} 로 상태를 먼저 보고 다시 보내세요.`;
		notePrompt(input, { host, agent: name, kind: error.kind, text: task, originKey });
		log.warn("dispatch_remote_unconfirmed", { host, agent: name, kind: error.kind, error: error.message });
		return `${host}/${name}에 지시가 닿았는지 확인하지 못했습니다(${error.message}). 그쪽에서 이미 실행됐거나 실행 중일 수 있으니 다시 보내지 말고, 먼저 task 없이 ${look} 로 확인하세요.${suffix}`;
	}
}
