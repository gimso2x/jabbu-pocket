import type { DispatchHostConfig } from "../config-dispatch-hosts";
import type { ProcessRunner } from "../omp/process-runner-types";
import { redact } from "../redact";
import type { WorkerPromptInput } from "../store/db-rows";
import { OWNER_NAME_PATTERN } from "./omp";
import { notePrompt } from "./prompt-notes";
import { preflightedStart } from "./remote-preflight";
import { type SshOmpRow, sshOmpHostOptions, sshOmpRuntime } from "./ssh-omp-runtime";

export interface RemoteHostDispatchInput {
	host: string;
	hostEntry: DispatchHostConfig | undefined;
	knownHosts: readonly string[];
	name: string | undefined;
	givenCwd: string | undefined;
	task: string | undefined;
	workspaceDir: string;
	originKey: string;
	signal: AbortSignal;
	/** The bot's `ompProfile`: an ssh-omp host without its own profile runs under this one. */
	botOmpProfile?: string;
	extraForbiddenPaths?: readonly string[];
	run?: ProcessRunner;
	recordPrompt?: (input: WorkerPromptInput) => void;
	gateWork: (text: string, signal: AbortSignal, target?: string) => Promise<{ suffix: string }>;
	/** Clock of the start preflight's host health cache (tests); default wall clock. */
	now?: () => number;
	log: {
		info(event: string, fields?: Record<string, unknown>): void;
		warn(event: string, fields?: Record<string, unknown>): void;
	};
}

/** Handles `jabbu_dispatch { host, name, task? }` for an `ssh-omp` remote host. */
export async function remoteHostDispatch(input: RemoteHostDispatchInput): Promise<string> {
	const { host, hostEntry, knownHosts, name, givenCwd, task, originKey, signal, log } = input;
	if (hostEntry === undefined)
		throw new Error(`알 수 없는 호스트: ${host} (등록된 호스트: ${knownHosts.join(", ") || "없음"})`);
	if (name === undefined) throw new Error("원격 실행에는 name이 필요합니다");
	if (!OWNER_NAME_PATTERN.test(name)) throw new Error(`name은 소문자·숫자·-·_ 32자 이내여야 합니다: ${name}`);
	const cwd = givenCwd ?? hostEntry.workDir ?? "~";
	const sshRow: SshOmpRow = { agent: name, worktree: cwd, workerModel: null };
	const sshRt = sshOmpRuntime<SshOmpRow>(() =>
		sshOmpHostOptions(hostEntry, {
			...(input.run === undefined ? {} : { run: input.run }),
			...(input.botOmpProfile === undefined ? {} : { botOmpProfile: input.botOmpProfile }),
		}),
	);
	const noteDeps = { ...(input.recordPrompt === undefined ? {} : { recordPrompt: input.recordPrompt }), log };
	if (task === undefined || task === "") {
		const read = await sshRt.read(sshRow);
		if (!read.ok) return `읽기 실패: ${read.error ?? "unknown"}`;
		if (read.missing === true) return `그런 worker가 없습니다: ${host}/${name}`;
		return `▸ ${host}/${name} 최근 출력:\n${redact(read.output ?? "")}`;
	}
	const gate = await input.gateWork(task, signal, `worker ${host}/${name} (${cwd})`);
	const existing = await sshRt.exists(sshRow, givenCwd);
	if (!existing.ok) return `시작 실패: ${existing.error}`;
	if (existing.exists) {
		if (existing.otherCwd !== undefined)
			return `전달하지 않았습니다: ${host}/${name}의 작업 디렉터리는 ${existing.otherCwd}인데 요청한 cwd는 ${givenCwd}입니다. 그 디렉터리에서 이어가려면 cwd를 빼고 다시 보내고, 다른 디렉터리에서 일하려면 새 name을 쓰세요.`;
		const follow = await sshRt.prompt(sshRow, task);
		const check = `진행 확인: jabbu_dispatch {host:"${host}", name:"${name}"}`;
		if (follow.ok || follow.unconfirmed === true)
			notePrompt(noteDeps, { host, agent: name, kind: "followup", text: task, originKey });
		if (follow.ok === false && follow.unconfirmed === true) {
			log.warn("dispatch_remote_prompt_unconfirmed", { host, agent: name, error: follow.error });
			return `전달은 했지만 작업 시작이 확인되지 않았습니다(${follow.error.replace("agent prompt unconfirmed: ", "")}). ${check}${gate.suffix}`;
		}
		if (!follow.ok) return `전달 실패: ${follow.error ?? "unknown"}`;
		log.info("dispatch_remote_prompted", { host, agent: name });
		return `후속 지시를 ${host}/${name}에 전달했습니다. ${check}${gate.suffix}`;
	}
	const start = await preflightedStart({
		...{ host, entry: hostEntry, task, cwd, sshRt, sshRow },
		workspaceDir: input.workspaceDir,
		...(input.botOmpProfile === undefined ? {} : { botOmpProfile: input.botOmpProfile }),
		...(input.extraForbiddenPaths === undefined ? {} : { extraForbiddenPaths: input.extraForbiddenPaths }),
		run: input.run,
		now: input.now,
	});
	if (!start.ok) return start.error;
	notePrompt(noteDeps, { host, agent: name, kind: "start", text: task, originKey });
	log.info("dispatch_remote_started", { host, agent: name, cwd: start.cwd });
	return (
		[
			`${host}에서 ${name} 에이전트를 시작했습니다 (cwd ${start.cwd}, ssh-omp).`,
			`오너에게는 이 모양으로 접수를 알린다: 첫 줄 '\`${host}\`에서 \`${name}\`(<제목>)가 맡았습니다. 결정이 필요하거나 끝나면 이 스레드로 알려 드립니다.', 빈 줄 뒤 '[목표] <한 문장>'과 '[가정] <오너 대신 정한 해석, 없으면 없음>'. 그 밖의 과정은 쓰지 않는다.`,
			`후속 지시·진행 확인은 jabbu_dispatch {host:"${host}", name:"${name}"} 로.`,
		].join("\n") + gate.suffix
	);
}
